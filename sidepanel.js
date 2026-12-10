import * as db from './lib/db.js';
import { getSettings, saveSettings } from './lib/settings.js';

const $ = s => document.querySelector(s);
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
const btn = (label, fn, cls) => { const b = el('button', cls); b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); return b; };
const RECENT = 30;
let settings, renderTimer, lastHost = '';

const status = t => { $('#status').textContent = t; };
async function activeTab() { return (await chrome.tabs.query({ active: true, currentWindow: true }))[0]; }
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
const openDash = hash => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html' + (hash || '')) });

async function init() {
  settings = await getSettings();
  $('#mode').value = settings.mode;
  $('#unlock').checked = !!settings.unlockSelect;
  await fillSessions();
  await render();
  checkPage();
}

async function fillSessions() {
  const list = [...new Set([...(await db.sessions()), settings.session])].sort();
  $('#session').replaceChildren(...list.map(s => { const o = el('option'); o.value = o.textContent = s; return o; }));
  $('#session').value = settings.session;
}

// ---------- capture ----------
$('#snap').addEventListener('click', async () => {
  const t = await activeTab();
  if (!t) return;
  const b = $('#snap');
  b.disabled = true;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'capture-slide-now', tabId: t.id });
    if (r?.ok === false) status('Capture failed: ' + r.error);
    else if (r?.dup) status('That exact screen is already captured.');
    else status(r?.transcript ? 'Slide captured with transcript.' : 'Slide captured. No transcript found on this page.');
  } finally { b.disabled = false; }
});

// ---------- controls ----------
$('#mode').addEventListener('change', async e => {
  const mode = e.target.value;
  settings = await saveSettings(mode === 'off' ? { mode } : { mode, lastMode: mode });
});
$('#session').addEventListener('change', async e => { settings = await saveSettings({ session: e.target.value }); render(); });
$('#unlock').addEventListener('change', async e => { settings = await saveSettings({ unlockSelect: e.target.checked }); });
$('#dash').addEventListener('click', () => openDash(''));
$('#opts').addEventListener('click', () => openDash('#settings'));

// ---------- page setup ----------
async function sendToPage(msg, opts) {
  const t = await activeTab();
  if (!t) return false;
  try { await chrome.tabs.sendMessage(t.id, msg, opts); return true; }
  catch { status('Refresh the page so the extension can load on it, then try again.'); return false; }
}
$('#drawR').addEventListener('click', async () => { if (await sendToPage({ type: 'start-draw' }, { frameId: 0 })) status('Drag a box around the slide on the page. Esc cancels.'); });
$('#pickT').addEventListener('click', async () => { if (await sendToPage({ type: 'start-picker', target: 'transcript' })) status('Click the transcript text on the page. Arrow Up widens. Esc cancels.'); });
$('#check').addEventListener('click', () => checkPage(true));
let resetArmed = null;
$('#resetPicks').addEventListener('click', async () => {
  const b = $('#resetPicks');
  if (!resetArmed) { b.textContent = 'Click again to reset'; resetArmed = setTimeout(() => { resetArmed = null; b.textContent = 'Reset this site'; }, 3000); return; }
  clearTimeout(resetArmed); resetArmed = null; b.textContent = 'Reset this site';
  const host = hostOf((await activeTab())?.url);
  if (!host) return;
  await chrome.runtime.sendMessage({ type: 'reset-picks', host });
  status(`Slide area and transcript pick cleared for ${host}.`);
  checkPage(true);
});

async function checkPage(showDetail) {
  const t = await activeTab();
  const host = hostOf(t?.url);
  if (!host) { $('#setupSummary').textContent = ''; $('#pageStatus').textContent = ''; return; }
  const s = await getSettings();
  const reg = s.regions?.[host];
  let st = null;
  try { st = await chrome.tabs.sendMessage(t.id, { type: 'transcript-status' }); } catch { /* no frame answered */ }
  $('#setupSummary').textContent = `· Slide area ${reg ? '✓' : '✗'} · Transcript ${st?.found ? '✓' : '✗'}`;
  if (host !== lastHost) { $('#setup').open = !reg; lastHost = host; }
  const lines = [
    reg ? `Slide area set for ${host}.` : `No slide area for ${host}. Captures use the whole window.`,
    st?.found ? `Transcript ${st.picked ? 'picked' : 'auto-detected'}: "${st.preview}…"` : 'Transcript not found. Open the Transcript tab in the player, or use Pick transcript.'
  ];
  if (s.mode === 'off') lines.push('Auto-capture is Off.');
  $('#pageStatus').textContent = showDetail || $('#pageStatus').textContent ? lines.join('\n') : '';
}
chrome.tabs.onActivated.addListener(() => checkPage());
chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (info.status === 'complete' && tab.active) checkPage(); });

// ---------- live updates ----------
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local' || !c.settings) return;
  const prev = settings.session;
  settings = { ...settings, ...c.settings.newValue };
  $('#mode').value = settings.mode;
  $('#unlock').checked = !!settings.unlockSelect;
  checkPage();
  if (prev !== settings.session) { fillSessions(); render(); }
});
chrome.runtime.onMessage.addListener(m => { if (m.type === 'entries-changed') { clearTimeout(renderTimer); renderTimer = setTimeout(() => { fillSessions(); render(); }, 200); } });

// ---------- recent captures ----------
const KIND = { slide: 'Slide', screenshot: 'Screen', image: 'Image', transcript: 'Transcript', selection: 'Selection', click: 'Text' };
function stateOf(it) {
  if (it.type === 'text') return '';
  if (['pending', 'processing', 'error'].includes(it.status)) return it.status;
  if (it.altDone ?? it.status === 'done') return 'done';
  if (it.ocrDone ?? it.status === 'ocr') return 'ocr';
  return 'review';
}
const LABEL = { review: 'Not processed', ocr: 'OCR done', done: 'Alt text done', pending: 'Queued', processing: 'Processing…', error: 'Error' };

async function render() {
  const all = (await db.bySession(settings.session)).sort((a, b) => b.createdAt - a.createdAt);
  const imgs = all.filter(i => i.type === 'image');
  const waiting = imgs.filter(i => stateOf(i) === 'review').length;
  const errs = imgs.filter(i => i.status === 'error').length;
  if (!$('#status').dataset.locked) status(`${all.length} items · ${imgs.length} images${waiting ? ` · ${waiting} awaiting review` : ''}${errs ? ` · ${errs} errors` : ''}`);
  const root = $('#list');
  root.replaceChildren();
  if (!all.length) {
    const p = el('p', 'empty');
    p.textContent = 'Nothing captured yet. Set up the page, turn on auto-capture, and click Capture slide now when a slide looks right.';
    root.append(p);
    return;
  }
  for (const it of all.slice(0, RECENT)) root.append(card(it));
  if (all.length > RECENT) { const p = el('p', 'empty'); p.textContent = `Showing the latest ${RECENT}. Open the dashboard for everything.`; root.append(p); }
}

function card(it) {
  const c = el('article', 'card');
  const meta = el('div', 'meta');
  const st = stateOf(it);
  if (st) { const chip = el('span', `chip ${st}`); chip.textContent = LABEL[st]; meta.append(chip); }
  const m = el('span'); m.textContent = [KIND[it.kind] || '', new Date(it.createdAt).toLocaleTimeString()].filter(Boolean).join(' · ');
  meta.append(m); c.append(meta);
  if (it.type === 'image') { const img = el('img'); img.src = it.imageDataUrl; img.alt = it.altText || 'Captured image'; c.append(img); }
  const text = it.type === 'text' ? it.text : it.transcript;
  if (text) { const p = el('p', 'snippet'); p.textContent = text; c.append(p); }
  if (it.status === 'error') { const p = el('p', 'err'); p.textContent = it.error; c.append(p); }
  const act = el('div', 'actions');
  act.append(btn('Delete', async () => { await db.del(it.id); chrome.runtime.sendMessage({ type: 'entries-changed' }).catch(() => {}); render(); }, 'danger'));
  c.append(act);
  return c;
}

init();
