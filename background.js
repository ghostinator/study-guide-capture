import * as db from './lib/db.js';
import { getSettings, saveSettings } from './lib/settings.js';
import { ocr, describe, transcribe } from './lib/azure.js';
import { composeAlt } from './lib/alt.js';

const MAX_SIDE = 1600;

// ---------- setup ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'sg-image', title: 'Add image to study guide', contexts: ['image'] });
    chrome.contextMenus.create({ id: 'sg-text', title: 'Add selection to study guide', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'sg-screen', title: 'Capture slide now', contexts: ['page', 'frame', 'video'] });
  });
});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.alarms.get('sg-queue').then(a => { if (!a) chrome.alarms.create('sg-queue', { periodInMinutes: 1 }); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'sg-queue') processQueue(); });

async function updateBadge() {
  const s = await getSettings();
  await chrome.action.setBadgeText({ text: s.mode === 'all' ? 'ON' : s.mode === 'text' ? 'TXT' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
}
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.settings) updateBadge(); });
updateBadge();

(async () => {
  for (const e of await db.byStatus('processing')) { e.status = 'pending'; await db.put(e); }
  processQueue();
})();

// ---------- helpers ----------
const notify = () => chrome.runtime.sendMessage({ type: 'entries-changed' }).catch(() => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };

async function sha256(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const textHash = async (prefix, t) => prefix + await sha256(new TextEncoder().encode(t.toLowerCase().replace(/\s+/g, ' ')));
async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(bin)}`;
}
const dataUrlToBlob = async u => (await fetch(u)).blob();
const isDup = async (hash, session) => (await db.findHash(hash)).some(e => e.session === session);

function base(msg, s, sender) {
  return {
    id: crypto.randomUUID(), session: s.session, createdAt: Date.now(),
    pageUrl: sender?.tab?.url || msg.pageUrl || '', pageTitle: sender?.tab?.title || msg.pageTitle || '',
    frameUrl: msg.pageUrl || '', context: msg.context || {}
  };
}

async function normalize(blob) {
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
  if (w < 50 || h < 50) { bmp.close(); throw new Error('Image is too small to analyze.'); }
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return { blob: await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 }), width: w, height: h };
}

async function fetchImage(src) {
  if (!src || src.startsWith('blob:')) throw new Error('Not fetchable');
  const r = await fetch(src, { credentials: 'include' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const b = await r.blob();
  if (/svg/.test(b.type) || (b.type && !b.type.startsWith('image/') && b.type !== 'application/octet-stream')) throw new Error('Unsupported ' + b.type);
  return b;
}

let lastShot = 0, shotChain = Promise.resolve();
function captureTab(windowId) {
  const p = shotChain.then(async () => {
    const wait = Math.max(0, 600 - (Date.now() - lastShot));
    if (wait) await sleep(wait);
    lastShot = Date.now();
    return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  });
  shotChain = p.catch(() => {});
  return p;
}

async function assertVisible(tab) {
  const [act] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (act?.id !== tab.id) throw new Error('Tab is not visible, so the screen could not be captured.');
}

async function cropFraction(blob, f) {
  const bmp = await createImageBitmap(blob);
  const clamp = v => Math.min(1, Math.max(0, v));
  const sx = Math.round(clamp(f.x) * bmp.width), sy = Math.round(clamp(f.y) * bmp.height);
  const sw = Math.min(bmp.width - sx, Math.round(clamp(f.w) * bmp.width)), sh = Math.min(bmp.height - sy, Math.round(clamp(f.h) * bmp.height));
  if (sw < 50 || sh < 50) { bmp.close(); return blob; }
  const c = new OffscreenCanvas(sw, sh);
  c.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  bmp.close();
  return c.convertToBlob({ type: 'image/png' });
}

async function captureRegion(tab) {
  await assertVisible(tab);
  const s = await getSettings();
  const blob = await dataUrlToBlob(await captureTab(tab.windowId));
  const region = s.regions?.[hostOf(tab.url)];
  return region ? cropFraction(blob, region) : blob;
}

async function cropFromTab(tab, rect, dpr) {
  await assertVisible(tab);
  const bmp = await createImageBitmap(await dataUrlToBlob(await captureTab(tab.windowId)));
  const sx = Math.max(0, Math.round(rect.x * dpr)), sy = Math.max(0, Math.round(rect.y * dpr));
  const sw = Math.min(bmp.width - sx, Math.round(rect.width * dpr)), sh = Math.min(bmp.height - sy, Math.round(rect.height * dpr));
  if (sw < 50 || sh < 50) { bmp.close(); throw new Error('Image is not visible on screen.'); }
  const c = new OffscreenCanvas(sw, sh);
  c.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  bmp.close();
  return c.convertToBlob({ type: 'image/png' });
}

// New images wait for review unless processing is set to automatic.
async function addImageEntry(fields, norm) {
  const s = await getSettings();
  const auto = s.processMode === 'auto';
  const e = {
    ...fields, type: 'image', imageDataUrl: await blobToDataUrl(norm.blob), width: norm.width, height: norm.height,
    status: auto ? 'pending' : 'captured', tasks: auto ? { ocr: true, alt: true } : null, ocrDone: false, altDone: false
  };
  await db.put(e); notify();
  if (auto) processQueue();
  return { ok: true, id: e.id };
}

// ---------- capture handlers ----------
const lastText = new Map();

async function handleText(msg, sender) {
  const s = await getSettings();
  const text = (msg.text || '').replace(/[ \t]+\n/g, '\n').trim();
  if (!text) return { ok: false };
  const hash = await textHash('t:', text);
  if (await isDup(hash, s.session)) return { dup: true };
  const key = sender?.tab?.id ?? 'none';
  const prev = lastText.get(key);
  if (prev && Date.now() - prev.t < 15000 && (text.includes(prev.text) || prev.text.includes(text))) {
    const e = await db.get(prev.id);
    if (e && e.session === s.session && e.type === 'text') {
      if (text.length > e.text.length) { e.text = text; e.hash = hash; await db.put(e); }
      lastText.set(key, { id: e.id, text: e.text, t: Date.now() });
      notify();
      return { ok: true, merged: true };
    }
  }
  const e = { ...base(msg, s, sender), type: 'text', kind: msg.kind || 'selection', text, hash, status: 'done' };
  await db.put(e);
  lastText.set(key, { id: e.id, text, t: Date.now() });
  notify();
  return { ok: true, id: e.id };
}

async function transcriptSeen(th, session) {
  if (await isDup(th, session)) return true;
  return (await db.bySession(session)).some(e => e.transcriptHash === th);
}

// Transcript changed. Save the narration. A slide screenshot is added only in automatic slide mode.
async function handleTranscript(msg, sender) {
  const s = await getSettings();
  const text = (msg.text || '').trim();
  if (!text) return { ok: false };
  const hash = await textHash('n:', text);
  if (await transcriptSeen(hash, s.session)) return { dup: true };
  const fields = { ...base(msg, s, sender), transcriptHash: hash };
  if (s.mode === 'all' && s.slideCapture === 'auto' && sender?.tab) {
    await sleep(s.slideDelayMs || 1500);
    try {
      const r = await addImageEntry({ ...fields, kind: 'slide', transcript: text, hash, srcUrl: '', pageAlt: '' }, await normalize(await captureRegionClean(sender.tab)));
      return { ...r, kind: 'slide' };
    } catch (err) {
      fields.note = String(err?.message || err);
    }
  }
  const e = { ...fields, type: 'text', kind: 'transcript', text, hash, status: 'done' };
  await db.put(e); notify();
  return { ok: true, id: e.id, kind: 'transcript' };
}

// Hide the floating button and toasts so they never end up in a screenshot.
async function captureRegionClean(tab) {
  await chrome.tabs.sendMessage(tab.id, { type: 'prep-capture' }).catch(() => {});
  await sleep(80);
  try { return await captureRegion(tab); }
  finally { chrome.tabs.sendMessage(tab.id, { type: 'done-capture' }).catch(() => {}); }
}

// Manual capture: the slide area right now, paired with whatever transcript is showing.
async function captureSlideNow(tab) {
  if (!tab) throw new Error('No active tab.');
  const s = await getSettings();
  let transcript = '';
  try { transcript = ((await chrome.tabs.sendMessage(tab.id, { type: 'get-transcript' }))?.text || '').trim(); } catch { /* no transcript on page */ }
  const norm = await normalize(await captureRegionClean(tab));
  const hash = 's:' + await sha256(await norm.blob.arrayBuffer());
  if (await isDup(hash, s.session)) return { dup: true };
  const fields = { ...base({}, s, { tab }), kind: transcript ? 'slide' : 'screenshot', srcUrl: '', pageAlt: '', hash };
  if (transcript) {
    const th = await textHash('n:', transcript);
    Object.assign(fields, { transcript, transcriptHash: th });
    // Fold the matching transcript-only entry into this slide so the narration is not listed twice.
    const loose = (await db.bySession(s.session)).find(e => e.type === 'text' && e.kind === 'transcript' && e.hash === th);
    if (loose) { fields.createdAt = loose.createdAt; await db.del(loose.id); }
  }
  const r = await addImageEntry(fields, norm);
  return { ...r, kind: fields.kind, transcript: !!transcript };
}

async function handleImage(msg, sender) {
  const s = await getSettings();
  const src = msg.srcUrl || '';
  const srcKey = /^https?:/i.test(src) ? 'u:' + src : null;
  if (srcKey && await isDup(srcKey, s.session)) return { dup: true };
  let norm = null;
  try { norm = await normalize(await fetchImage(src)); } catch { /* fall back to screenshot crop */ }
  if (!norm) {
    if (sender?.frameId !== 0 || !msg.rect || !sender?.tab) throw new Error('Could not read this image. Use Alt+Shift+S to capture the screen instead.');
    norm = await normalize(await cropFromTab(sender.tab, msg.rect, msg.dpr || 1));
  }
  const hash = srcKey || 'b:' + await sha256(await norm.blob.arrayBuffer());
  if (!srcKey && await isDup(hash, s.session)) return { dup: true };
  return addImageEntry({ ...base(msg, s, sender), kind: 'image', srcUrl: src.startsWith('data:') ? '' : src, pageAlt: msg.alt || '', hash }, norm);
}

// ---------- processing queue ----------
let running = false;
async function processQueue() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const pending = (await db.byStatus('pending')).sort((a, b) => a.createdAt - b.createdAt);
      if (!pending.length) break;
      for (const e of pending) await processEntry(e);
    }
  } finally { running = false; }
}

async function processEntry(queued) {
  const s = await getSettings();
  const e = await db.get(queued.id);
  if (!e || e.status !== 'pending') return;
  const tasks = e.tasks || { ocr: true, alt: true };
  e.status = 'processing'; e.attempts = (e.attempts || 0) + 1;
  await db.put(e); notify();
  const out = {};
  try {
    const useVision = !!(s.visionEndpoint && s.visionKey);
    const hadOcr = e.ocrDone ?? !!e.ocrText;
    const wantOcr = tasks.ocr || (tasks.alt && !hadOcr);
    let ocrText = e.ocrText || '';
    if (wantOcr) {
      if (useVision) ocrText = await ocr(s, await dataUrlToBlob(e.imageDataUrl));
      else if (!tasks.alt) ocrText = await transcribe(s, e.imageDataUrl);
      else ocrText = null; // no Vision resource: transcribe inside the alt text call
      if (ocrText !== null) Object.assign(out, { ocrText, ocrDone: true, ocrEdited: false });
    }
    if (tasks.alt) {
      const { data: r } = await describe(s, e.imageDataUrl, {
        ocrText: ocrText || '', needOcr: ocrText === null, ocrReviewed: !!e.ocrEdited && !wantOcr,
        pageTitle: e.pageTitle, transcript: e.transcript,
        heading: e.context?.heading, caption: e.context?.caption, pageAlt: e.pageAlt
      });
      if (ocrText === null) Object.assign(out, { ocrText: String(r.transcribed_text || ''), ocrDone: true, ocrEdited: false });
      const summary = String(r.alt_text || '').trim().slice(0, 250);
      Object.assign(out, {
        altSummary: summary,
        altText: composeAlt(summary, out.ocrText ?? (ocrText || '')),
        altEdited: false,
        description: String(r.description || ''),
        keyPoints: Array.isArray(r.key_points) ? r.key_points.map(String) : [],
        altDone: true
      });
    }
    Object.assign(out, { error: null, tasks: null });
  } catch (err) {
    Object.assign(out, { status: 'error', error: String(err?.message || err) });
  }
  // Merge into the latest copy so dashboard edits made during processing are kept.
  const cur = await db.get(e.id);
  if (!cur) return;
  Object.assign(cur, out);
  if (cur.status !== 'error') {
    const altDone = cur.altDone ?? !!cur.altText;
    const ocrDone = cur.ocrDone ?? !!cur.ocrText;
    cur.status = altDone ? 'done' : ocrDone ? 'ocr' : 'captured';
  }
  await db.put(cur); notify();
}

async function requeue(ids, tasks) {
  let n = 0;
  for (const id of ids) {
    const e = await db.get(id);
    if (!e || e.type !== 'image' || e.status === 'processing') continue;
    e.tasks = tasks || e.tasks || { ocr: !(e.ocrDone ?? !!e.ocrText), alt: true };
    e.status = 'pending'; e.error = null; e.attempts = 0;
    await db.put(e); n++;
  }
  notify(); processQueue();
  return { ok: true, count: n };
}

async function testAzure() {
  const s = await getSettings();
  const c = new OffscreenCanvas(420, 120);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, 420, 120);
  g.fillStyle = '#000'; g.font = 'bold 40px sans-serif'; g.fillText('Study Guide 123', 20, 75);
  const blob = await c.convertToBlob({ type: 'image/png' });
  const out = {};
  if (s.visionEndpoint && s.visionKey) {
    try { out.vision = 'OK. OCR read: ' + JSON.stringify(await ocr(s, blob)); } catch (e) { out.vision = 'FAILED. ' + e.message; }
  } else out.vision = 'Not configured. The OpenAI model will transcribe text instead.';
  try {
    const { data, route } = await describe({ ...s, aoaiRoute: '' }, await blobToDataUrl(blob), { needOcr: true });
    out.openai = `OK using the ${route} route. Alt text: ${data.alt_text}`;
  } catch (e) { out.openai = 'FAILED. ' + e.message; }
  return out;
}

// ---------- events ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handlers = {
    'capture-text': () => handleText(msg, sender),
    'capture-transcript': () => handleTranscript(msg, sender),
    'capture-image': () => handleImage(msg, sender),
    'capture-screen': async () => captureSlideNow((await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]),
    'capture-slide-now': async () => captureSlideNow(msg.tabId ? await chrome.tabs.get(msg.tabId) : sender.tab || (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]),
    'set-fab-pos': async () => { await saveSettings({ floatPos: msg.pos }); return { ok: true }; },
    'retry': () => requeue([msg.id]),
    'process': () => requeue(msg.ids || [], { ocr: !!msg.tasks?.ocr, alt: !!msg.tasks?.alt }),
    'retry-all': async () => {
      const s = await getSettings();
      return requeue((await db.byStatus('error')).filter(e => e.session === s.session).map(e => e.id));
    },
    'test-azure': () => testAzure(),
    'set-watcher': async () => {
      const s = await getSettings();
      await saveSettings({ watchers: { ...s.watchers, [msg.key]: msg.selector } });
      return { ok: true };
    },
    'set-region': async () => {
      const s = await getSettings();
      const host = hostOf(sender.tab?.url);
      if (!host) throw new Error('Unknown page.');
      await saveSettings({ regions: { ...s.regions, [host]: msg.rect } });
      return { ok: true };
    },
    'reset-picks': async () => {
      const s = await getSettings();
      const host = msg.host;
      const watchers = Object.fromEntries(Object.entries(s.watchers || {}).filter(([k]) => !k.startsWith(host + '|')));
      const regions = { ...s.regions }; delete regions[host];
      await saveSettings({ watchers, regions });
      return { ok: true };
    },
    'picker-done': async () => { if (sender.tab) await chrome.tabs.sendMessage(sender.tab.id, { type: 'stop-picker' }).catch(() => {}); return { ok: true }; }
  };
  const h = handlers[msg?.type];
  if (!h) return false;
  Promise.resolve().then(h).then(r => sendResponse(r ?? { ok: true }), e => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'sg-image') {
    chrome.tabs.sendMessage(tab.id, { type: 'capture-context-image' }, { frameId: info.frameId })
      .catch(() => handleImage({ srcUrl: info.srcUrl, pageUrl: info.pageUrl }, { tab, frameId: info.frameId }).catch(console.warn));
  } else if (info.menuItemId === 'sg-text') {
    handleText({ text: info.selectionText, pageUrl: info.pageUrl }, { tab }).catch(console.warn);
  } else if (info.menuItemId === 'sg-screen') {
    captureSlideNow(tab).catch(console.warn);
  }
});

chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd === 'capture-screen') {
    tab = tab || (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    captureSlideNow(tab).catch(console.warn);
  } else if (cmd === 'toggle-auto') {
    const s = await getSettings();
    await saveSettings(s.mode === 'off' ? { mode: s.lastMode || 'all' } : { mode: 'off', lastMode: s.mode });
  }
});
