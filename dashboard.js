import * as db from './lib/db.js';
import { getSettings, saveSettings, DEFAULTS } from './lib/settings.js';
import { toMarkdown, toHtml, fileBase, download } from './lib/export.js';
import { composeAlt } from './lib/alt.js';

const $ = s => document.querySelector(s);
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
const btn = (label, fn, cls) => { const b = el('button', cls); b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); return b; };
const broadcast = () => chrome.runtime.sendMessage({ type: 'entries-changed' }).catch(() => {});

let settings, items = [], stale = false, refreshTimer;
const selected = new Set();
const cards = new Map();

const LABEL = { review: 'Not processed', ocr: 'OCR done', done: 'Alt text done', pending: 'Queued', processing: 'Processing…', error: 'Error', text: 'Text' };
const KIND = { slide: 'Slide', screenshot: 'Screen capture', image: 'Image', transcript: 'Transcript', selection: 'Selection', click: 'Text' };
function stateOf(it) {
  if (it.type === 'text') return 'text';
  if (['pending', 'processing', 'error'].includes(it.status)) return it.status;
  if (it.altDone ?? it.status === 'done') return 'done';
  if (it.ocrDone ?? it.status === 'ocr') return 'ocr';
  return 'review';
}
const busy = it => it.status === 'pending' || it.status === 'processing';
const isSettings = () => location.hash === '#settings';

// ---------- views ----------
function showView() {
  const s = isSettings();
  $('#settingsView').hidden = !s;
  $('#grid').hidden = s;
  $('#reviewBar').hidden = s;
  $('#summary').hidden = s;
  $('#tabReview').toggleAttribute('aria-current', !s);
  $('#tabSettings').toggleAttribute('aria-current', s);
  if (s) { $('#tabReview').removeAttribute('aria-current'); $('#tabSettings').setAttribute('aria-current', 'page'); fillSettings(); }
  else { $('#tabSettings').removeAttribute('aria-current'); $('#tabReview').setAttribute('aria-current', 'page'); }
}
addEventListener('hashchange', showView);

// ---------- review data ----------
async function load() {
  items = (await db.bySession(settings.session)).sort((a, b) => a.createdAt - b.createdAt);
  for (const id of [...selected]) if (!items.some(i => i.id === id)) selected.delete(id);
}
function visible() {
  const f = $('#filter').value;
  return items.filter(it => {
    if (f === 'all') return true;
    if (f === 'text') return it.type === 'text';
    return it.type === 'image' && stateOf(it) === f;
  });
}
const focusedInGrid = () => !!document.activeElement?.closest?.('#grid textarea');
async function full() { await load(); renderAll(); }

async function refresh() {
  await load();
  const vis = visible();
  const same = vis.length === cards.size && vis.every(it => cards.has(it.id));
  if (!same) {
    if (focusedInGrid()) { stale = true; updateBars(); return; }
    renderAll(); return;
  }
  for (const it of vis) {
    const c = cards.get(it.id);
    if (c.dataset.v === String(it.updatedAt || 0)) continue;
    if (c.contains(document.activeElement)) { stale = true; continue; }
    const n = card(it); c.replaceWith(n); cards.set(it.id, n);
  }
  updateBars();
}
const scheduleRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 150); };

// ---------- review rendering ----------
function renderAll() {
  const grid = $('#grid');
  grid.replaceChildren(); cards.clear();
  const vis = visible();
  if (!vis.length) {
    const p = el('p', 'empty');
    p.textContent = items.length ? 'Nothing matches this filter.' : 'Nothing captured in this session yet.';
    grid.append(p);
  }
  let lastPage = null;
  for (const it of vis) {
    if (it.pageUrl !== lastPage) {
      lastPage = it.pageUrl;
      const h = el('h2', 'pagehead'); const a = el('a');
      a.href = it.pageUrl || '#'; a.target = '_blank'; a.textContent = it.pageTitle || it.pageUrl || 'Unknown page';
      h.append(a); grid.append(h);
    }
    const c = card(it); cards.set(it.id, c); grid.append(c);
  }
  updateBars();
}

function updateBars() {
  const vis = visible();
  const imgs = items.filter(i => i.type === 'image');
  const n = st => imgs.filter(i => stateOf(i) === st).length;
  const q = n('pending') + n('processing');
  $('#summary').textContent = `${items.length} items · ${imgs.length} images · ${n('review')} not processed · ${n('ocr')} OCR only · ${n('done')} done${q ? ` · ${q} in queue` : ''}${n('error') ? ` · ${n('error')} errors` : ''}`;
  const selImgs = [...selected].filter(id => items.find(i => i.id === id)?.type === 'image').length;
  $('#selCount').textContent = `${selected.size} selected${selected.size !== selImgs ? `, ${selImgs} images` : ''}`;
  ['#bOcr', '#bAlt', '#bBoth'].forEach(b => { $(b).disabled = !selImgs; });
  $('#bDel').disabled = !selected.size;
  $('#selAll').checked = vis.length > 0 && vis.every(i => selected.has(i.id));
  $('#selAll').indeterminate = !$('#selAll').checked && vis.some(i => selected.has(i.id));
  for (const [id, c] of cards) c.classList.toggle('sel', selected.has(id));
}

function card(it) {
  const st = stateOf(it);
  const c = el('article', 'card');
  c.dataset.v = String(it.updatedAt || 0);

  const head = el('div', 'chead');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = selected.has(it.id); cb.setAttribute('aria-label', 'Select this item');
  cb.addEventListener('change', () => { cb.checked ? selected.add(it.id) : selected.delete(it.id); updateBars(); });
  const chip = el('span', `chip ${st}`); chip.textContent = LABEL[st];
  const meta = el('span', 'muted');
  meta.textContent = [KIND[it.kind] || '', it.context?.heading, new Date(it.createdAt).toLocaleString()].filter(Boolean).join(' · ');
  head.append(cb, chip, meta);
  c.append(head);

  const act = el('div', 'actions');
  if (it.type === 'text') {
    c.append(field(it, 'text', it.kind === 'transcript' ? 'Transcript, no slide captured' : 'Text', 6));
    if (it.note) { const p = el('p', 'err'); p.textContent = 'Slide not captured: ' + it.note; c.append(p); }
  } else {
    const img = el('img', 'thumb'); img.src = it.imageDataUrl; img.alt = it.altText || 'Captured image, alt text not generated';
    img.addEventListener('click', () => { $('#zoomImg').src = it.imageDataUrl; $('#zoomImg').alt = img.alt; $('#zoom').showModal(); });
    c.append(img);
    if (it.status === 'error') { const p = el('p', 'err'); p.textContent = it.error; c.append(p); }
    if (it.kind === 'slide') c.append(field(it, 'transcript', 'Transcript', 4));
    c.append(field(it, 'ocrText', 'Text in image (OCR)', 5, {
      onEdit: e => {
        e.ocrEdited = true;
        if (e.ocrText.trim()) e.ocrDone = true;
        if (e.status === 'captured' && e.ocrDone) e.status = 'ocr';
        if (e.altSummary && !e.altEdited) e.altText = composeAlt(e.altSummary, e.ocrText);
      }
    }));
    c.append(field(it, 'altText', 'Alt text · description and all text in image', 4, { counter: true, onEdit: e => { e.altEdited = true; } }));
    c.append(field(it, 'description', 'Description', 3));
    c.append(field(it, 'keyPoints', 'Key points, one per line', 3, { list: true }));
    const hasOcr = it.ocrDone ?? !!it.ocrText;
    const hasAlt = it.altDone ?? !!it.altText;
    const run = tasks => () => chrome.runtime.sendMessage({ type: 'process', ids: [it.id], tasks });
    const b1 = btn(hasOcr ? 'Re-run OCR' : 'Run OCR', run({ ocr: true, alt: false }));
    if (hasOcr && it.ocrEdited) b1.title = 'Replaces your edited OCR text';
    const b2 = btn(hasAlt ? 'Regenerate alt text' : 'Generate alt text', run({ ocr: false, alt: true }), hasOcr ? 'primary' : '');
    b2.title = hasOcr ? 'Uses the OCR text shown above' : 'Runs OCR first, then generates alt text';
    [b1, b2].forEach(b => { b.disabled = busy(it); });
    act.append(b1, b2);
    if (it.altSummary && it.altEdited) {
      act.append(btn('Sync alt with OCR', async () => {
        const e = await db.get(it.id); if (!e) return;
        e.altEdited = false; e.altText = composeAlt(e.altSummary, e.ocrText); await db.put(e); broadcast(); refresh();
      }));
    }
  }
  act.append(confirmBtn('Delete', async () => { await db.del(it.id); selected.delete(it.id); broadcast(); refresh(); }));
  c.append(act);
  return c;
}

function confirmBtn(label, fn, armedLabel = 'Click again') {
  let armed = null;
  const b = btn(label, async () => {
    if (!armed) { b.textContent = armedLabel; armed = setTimeout(() => { armed = null; b.textContent = label; }, 3000); return; }
    clearTimeout(armed); armed = null; b.textContent = label; await fn();
  }, 'danger');
  return b;
}

function field(it, key, label, rows, o = {}) {
  const wrap = el('label', 'field');
  const span = el('span', 'flabel'); span.textContent = label;
  const ta = el('textarea'); ta.rows = rows; ta.dataset.key = key;
  ta.value = o.list ? (it[key] || []).join('\n') : (it[key] || '');
  wrap.append(span, ta);
  let cnt = null;
  if (o.counter) { cnt = el('span', 'count'); cnt.textContent = `${ta.value.length} characters`; wrap.append(cnt); }
  let t;
  ta.addEventListener('input', () => {
    if (cnt) cnt.textContent = `${ta.value.length} characters`;
    clearTimeout(t); t = setTimeout(() => save(it.id, key, ta.value, o), 600);
  });
  ta.addEventListener('blur', async () => {
    clearTimeout(t);
    await save(it.id, key, ta.value, o);
    if (stale && !focusedInGrid()) { stale = false; refresh(); }
  });
  return wrap;
}

async function save(id, key, value, o) {
  const e = await db.get(id);
  if (!e) return;
  const v = o.list ? value.split('\n').map(x => x.trim()).filter(Boolean) : value;
  if (JSON.stringify(e[key] ?? (o.list ? [] : '')) === JSON.stringify(v)) return;
  e[key] = v;
  o.onEdit?.(e);
  await db.put(e);
  const i = items.findIndex(x => x.id === id);
  if (i >= 0) items[i] = e;
  const c = cards.get(id);
  if (c) {
    c.dataset.v = String(e.updatedAt);
    if (key === 'ocrText') {
      const alt = c.querySelector('textarea[data-key="altText"]');
      if (alt && document.activeElement !== alt && alt.value !== (e.altText || '')) {
        alt.value = e.altText || '';
        const cnt = alt.parentElement.querySelector('.count');
        if (cnt) cnt.textContent = `${alt.value.length} characters`;
      }
    }
  }
  updateBars();
  broadcast();
}

// ---------- review controls ----------
async function fillSessions() {
  const list = [...new Set([...(await db.sessions()), settings.session])].sort();
  for (const sel of [$('#session'), $('#setSession')]) {
    sel.replaceChildren(...list.map(s => { const o = el('option'); o.value = o.textContent = s; return o; }));
    sel.value = settings.session;
  }
}
const switchSession = async name => { selected.clear(); settings = await saveSettings({ session: name }); await fillSessions(); full(); };
$('#session').addEventListener('change', e => switchSession(e.target.value));
$('#setSession').addEventListener('change', e => switchSession(e.target.value));
$('#filter').addEventListener('change', () => { selected.clear(); renderAll(); });
$('#selAll').addEventListener('change', e => {
  for (const it of visible()) e.target.checked ? selected.add(it.id) : selected.delete(it.id);
  for (const [id, c] of cards) { const cb = c.querySelector('.chead input'); if (cb) cb.checked = selected.has(id); }
  updateBars();
});
const bulk = tasks => async () => {
  const ids = [...selected].filter(id => items.find(i => i.id === id)?.type === 'image');
  if (!ids.length) return;
  const r = await chrome.runtime.sendMessage({ type: 'process', ids, tasks });
  $('#selCount').textContent = `Queued ${r?.count ?? 0} images`;
};
$('#bOcr').addEventListener('click', bulk({ ocr: true, alt: false }));
$('#bAlt').addEventListener('click', bulk({ ocr: false, alt: true }));
$('#bBoth').addEventListener('click', bulk({ ocr: true, alt: true }));
let delArmed = null;
$('#bDel').addEventListener('click', async () => {
  const b = $('#bDel');
  if (!delArmed) { b.textContent = `Delete ${selected.size}? Click again`; delArmed = setTimeout(() => { delArmed = null; b.textContent = 'Delete'; }, 3000); return; }
  clearTimeout(delArmed); delArmed = null; b.textContent = 'Delete';
  for (const id of [...selected]) await db.del(id);
  selected.clear(); broadcast(); full();
});
$('#md').addEventListener('click', () => download(`${fileBase(settings.session)}.md`, toMarkdown(settings.session, items), 'text/markdown'));
$('#html').addEventListener('click', () => download(`${fileBase(settings.session)}.html`, toHtml(settings.session, items), 'text/html'));

// ---------- settings ----------
const NUM = { minTextChars: [1, 1000], minImagePx: [50, 2000], dwellMs: [200, 20000], slideDelayMs: [300, 10000] };
let savedTimer;
function flashSaved(text = 'Saved') { $('#saveState').textContent = text; clearTimeout(savedTimer); savedTimer = setTimeout(() => { $('#saveState').textContent = ''; }, 1500); }

function fillSettings() {
  document.querySelectorAll('[data-setting]').forEach(inp => {
    if (inp === document.activeElement) return;
    const v = settings[inp.dataset.setting];
    if (inp.type === 'checkbox') inp.checked = !!v; else inp.value = v ?? '';
  });
  $('#routeInfo').textContent = settings.aoaiRoute ? `Working route: ${settings.aoaiRoute}.` : 'Route not detected yet.';
  renderSites();
  renderShortcuts();
}

document.querySelectorAll('[data-setting]').forEach(inp => inp.addEventListener('change', async () => {
  const k = inp.dataset.setting;
  let v;
  if (inp.type === 'checkbox') v = inp.checked;
  else if (NUM[k]) {
    const n = Number(inp.value), [lo, hi] = NUM[k];
    v = inp.value !== '' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : settings[k];
    inp.value = v;
  } else v = inp.value.trim();
  const patch = { [k]: v };
  if (k === 'aoaiEndpoint' && v !== settings.aoaiEndpoint) patch.aoaiRoute = '';
  if (k === 'mode' && v !== 'off') patch.lastMode = v;
  if (k === 'aoaiApiVersion' && !v) patch.aoaiApiVersion = DEFAULTS.aoaiApiVersion;
  settings = await saveSettings(patch);
  flashSaved();
}));

$('#resetFab').addEventListener('click', async () => { settings = await saveSettings({ floatPos: null }); flashSaved('Button position reset'); });
$('#resetRoute').addEventListener('click', async () => { settings = await saveSettings({ aoaiRoute: '' }); fillSettings(); flashSaved('Route will be detected on the next call'); });
$('#testBtn').addEventListener('click', async () => {
  $('#testOut').textContent = 'Testing…';
  const r = await chrome.runtime.sendMessage({ type: 'test-azure' });
  $('#testOut').textContent = r?.ok === false ? 'Error: ' + r.error : `Vision OCR: ${r.vision}\nAzure OpenAI: ${r.openai}`;
  settings = await getSettings(); fillSettings();
});

function renderSites() {
  const tb = $('#sitesBody');
  const hosts = new Set([...Object.keys(settings.regions || {}), ...Object.keys(settings.watchers || {}).map(k => k.split('|')[0])]);
  tb.replaceChildren();
  if (!hosts.size) {
    const tr = el('tr'); const td = el('td'); td.colSpan = 4; td.className = 'muted'; td.textContent = 'No sites set up yet.';
    tr.append(td); tb.append(tr); return;
  }
  for (const h of [...hosts].sort()) {
    const tr = el('tr');
    const r = settings.regions?.[h];
    const picked = Object.keys(settings.watchers || {}).some(k => k.startsWith(h + '|'));
    const cells = [h, r ? `${Math.round(r.w * 100)}% × ${Math.round(r.h * 100)}% of window` : 'Not set', picked ? 'Picked' : 'Auto-detect'];
    cells.forEach(t => { const td = el('td'); td.textContent = t; tr.append(td); });
    const td = el('td');
    td.append(confirmBtn('Remove', async () => { await chrome.runtime.sendMessage({ type: 'reset-picks', host: h }); settings = await getSettings(); renderSites(); }));
    tr.append(td); tb.append(tr);
  }
}

function renderShortcuts() {
  chrome.commands.getAll(cmds => {
    $('#shortcuts').replaceChildren(...cmds.filter(c => c.description).map(c => {
      const li = el('li'); li.textContent = `${c.description}: ${c.shortcut || 'not set'}`; return li;
    }));
  });
}
$('#editShortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

$('#createSession').addEventListener('click', async () => {
  const name = $('#newSession').value.trim();
  if (!name) { $('#newSession').focus(); return; }
  $('#newSession').value = '';
  await switchSession(name);
  flashSaved(`Switched to ${name}`);
});
$('#deleteSession').replaceWith(Object.assign(confirmBtn('Delete all captures in this session', async () => {
  await db.clearSession(settings.session); broadcast(); await fillSessions(); full(); flashSaved('Session captures deleted');
}, 'Click again to delete everything'), { id: 'deleteSession' }));

// ---------- live updates ----------
chrome.runtime.onMessage.addListener(m => { if (m.type === 'entries-changed') scheduleRefresh(); });
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local' || !c.settings) return;
  const prev = settings.session;
  settings = { ...settings, ...c.settings.newValue };
  if (isSettings()) fillSettings();
  if (prev !== settings.session) { selected.clear(); fillSessions().then(full); }
});

(async () => {
  settings = await getSettings();
  await fillSessions();
  showView();
  await full();
})();
