(() => {
  if (window.__studyGuideCapture) return;
  window.__studyGuideCapture = true;

  const DEFAULTS = { mode: 'off', minTextChars: 25, minImagePx: 150, dwellMs: 1200, allowlist: '', unlockSelect: false, watchers: {}, regions: {}, floatButton: true, floatPos: null };
  const SKIP_SRC = /(logo|icon|sprite|avatar|emoji|spacer|pixel|badge|favicon|\/ads?\/)/i;
  const IS_TOP = window === window.top;
  const TOP_ORIGIN = IS_TOP ? location.origin : (location.ancestorOrigins?.[location.ancestorOrigins.length - 1] || '');
  const TOP_HOST = (() => { try { return new URL(TOP_ORIGIN).host; } catch { return ''; } })();
  const WATCH_KEY = `${TOP_HOST}|${location.origin}`;

  let S = { ...DEFAULTS };
  const observed = new WeakSet(), captured = new WeakSet(), timers = new Map();
  let lastText = '', lastCtxTarget = null, selTimer, scanTimer, picker = null, drawing = false;

  const onSettings = () => { applyUnlock(); scan(); applyFab(); };
  chrome.storage.local.get('settings').then(({ settings }) => { S = { ...DEFAULTS, ...(settings || {}) }; onSettings(); });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && c.settings) { S = { ...DEFAULTS, ...(c.settings.newValue || {}) }; onSettings(); }
  });

  function siteAllowed() {
    const list = String(S.allowlist || '').split(/[\n,]/).map(x => x.trim().toLowerCase()).filter(Boolean);
    if (!list.length) return true;
    const hosts = [location.hostname.toLowerCase(), TOP_HOST.split(':')[0].toLowerCase()];
    return list.some(d => hosts.some(h => h === d || h.endsWith('.' + d)));
  }
  const active = kind => S.mode !== 'off' && siteAllowed() && (kind === 'text' || S.mode === 'all');
  const page = () => ({ pageUrl: location.href, pageTitle: document.title });

  function send(msg) {
    try { return chrome.runtime.sendMessage(msg).catch(() => null); }
    catch { return Promise.resolve(null); }
  }

  function contextFor(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    if (!el) return {};
    const caption = el.closest('figure')?.querySelector('figcaption')?.innerText?.trim().slice(0, 300) || '';
    let h = null, cur = el, steps = 0;
    while (cur && !h && steps < 300) {
      let p = cur.previousElementSibling;
      while (p && !h && steps < 300) {
        if (/^H[1-4]$/.test(p.tagName)) h = p;
        else { const inner = p.querySelectorAll?.('h1,h2,h3,h4'); if (inner?.length) h = inner[inner.length - 1]; }
        p = p.previousElementSibling; steps++;
      }
      cur = cur.parentElement;
    }
    return { heading: h?.innerText?.trim().slice(0, 200) || '', caption };
  }

  // ---------- toast ----------
  let toastHost, toastTimer;
  function toast(text) {
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.style.cssText = 'all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;pointer-events:none';
      const sh = toastHost.attachShadow({ mode: 'open' });
      sh.innerHTML = '<style>.t{font:13px/1.3 system-ui,sans-serif;background:#1f2937;color:#fff;padding:8px 12px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,.25);opacity:0;transition:opacity .2s;max-width:360px}.t.on{opacity:.95}</style><div class="t"></div>';
      document.documentElement.appendChild(toastHost);
    }
    const el = toastHost.shadowRoot.querySelector('.t');
    el.textContent = text; el.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('on'), 1600);
  }
  const report = (r, label) => {
    if (!r) return;
    if (r.dup) toast('Already in study guide');
    else if (r.ok === false) toast(r.error ? 'Capture failed: ' + r.error.slice(0, 80) : 'Capture failed');
    else toast(r.merged ? 'Selection updated' : label);
  };

  // ---------- floating Capture slide button (top frame, sites with a slide area) ----------
  let fab = null, fabBusy = false, hideTimer;
  function setOverlaysHidden(h) {
    clearTimeout(hideTimer);
    [toastHost, fab].forEach(x => { if (x) x.style.visibility = h ? 'hidden' : ''; });
    if (h) hideTimer = setTimeout(() => setOverlaysHidden(false), 5000);
  }
  function applyFab() {
    const want = IS_TOP && S.floatButton && S.mode !== 'off' && siteAllowed() && !!S.regions?.[TOP_HOST];
    if (want && !fab) createFab();
    else if (!want && fab) { fab.remove(); fab = null; }
    if (fab) placeFab();
  }
  function placeFab() {
    const b = fab.shadowRoot.querySelector('button');
    const w = b.offsetWidth || 160, h = b.offsetHeight || 38, p = S.floatPos;
    let x = p ? p.x * innerWidth : innerWidth - w - 16;
    let y = p ? p.y * innerHeight : innerHeight - h - 80;
    x = Math.min(Math.max(4, x), innerWidth - w - 4);
    y = Math.min(Math.max(4, y), innerHeight - h - 4);
    fab.style.left = x + 'px'; fab.style.top = y + 'px';
  }
  function createFab() {
    fab = document.createElement('div');
    fab.style.cssText = 'all:initial;position:fixed;z-index:2147483646;left:0;top:0';
    const sh = fab.attachShadow({ mode: 'open' });
    sh.innerHTML = '<style>button{font:600 13px/1 system-ui,sans-serif;background:#2563eb;color:#fff;border:0;border-radius:999px;padding:10px 14px;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer;opacity:.9;touch-action:none;user-select:none}button:hover{opacity:1}button:focus-visible{outline:3px solid #facc15;outline-offset:2px}button:disabled{opacity:.5;cursor:wait}</style><button type="button" title="Capture slide now. Drag to move.">📸 Capture slide</button>';
    const b = sh.querySelector('button');
    let start = null, moved = false;
    b.addEventListener('pointerdown', e => {
      start = { x: e.clientX, y: e.clientY, l: parseFloat(fab.style.left) || 0, t: parseFloat(fab.style.top) || 0 };
      moved = false; b.setPointerCapture(e.pointerId);
    });
    b.addEventListener('pointermove', e => {
      if (!start) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      moved = true;
      fab.style.left = (start.l + dx) + 'px'; fab.style.top = (start.t + dy) + 'px';
    });
    b.addEventListener('pointerup', () => {
      if (!start) return;
      start = null;
      if (moved) send({ type: 'set-fab-pos', pos: { x: parseFloat(fab.style.left) / innerWidth, y: parseFloat(fab.style.top) / innerHeight } });
    });
    b.addEventListener('click', e => {
      e.stopPropagation();
      if (moved) { moved = false; return; }
      captureNow();
    });
    document.documentElement.appendChild(fab);
  }
  addEventListener('resize', () => { if (fab) placeFab(); });
  function captureNow() {
    if (fabBusy) return;
    fabBusy = true;
    const b = fab?.shadowRoot.querySelector('button');
    if (b) b.disabled = true;
    send({ type: 'capture-slide-now' }).then(r => {
      fabBusy = false;
      if (b) b.disabled = false;
      report(r, r?.transcript ? 'Slide captured with transcript' : 'Slide captured');
    });
  }

  // ---------- unlock selection ----------
  function applyUnlock() {
    let st = document.getElementById('__sgc_unlock');
    if (S.unlockSelect && siteAllowed()) {
      if (!st) {
        st = document.createElement('style'); st.id = '__sgc_unlock';
        st.textContent = '*{-webkit-user-select:text!important;user-select:text!important}';
        (document.head || document.documentElement).appendChild(st);
      }
    } else st?.remove();
  }
  ['selectstart', 'copy'].forEach(ev => window.addEventListener(ev, e => {
    if (S.unlockSelect && siteAllowed()) e.stopImmediatePropagation();
  }, true));

  // ---------- text selection ----------
  function onSelection() {
    if (!active('text') || picker || drawing) return;
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      const sel = getSelection();
      const text = sel?.toString().trim();
      if (!text || text.length < S.minTextChars || text === lastText) return;
      const a = document.activeElement;
      if (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return;
      lastText = text;
      send({ type: 'capture-text', text, context: contextFor(sel.anchorNode), ...page() }).then(r => report(r, 'Text captured'));
    }, 400);
  }
  document.addEventListener('mouseup', onSelection, true);
  document.addEventListener('keyup', e => { if (e.shiftKey || e.key === 'Shift') onSelection(); }, true);

  // ---------- transcript watcher ----------
  let autoCache = { el: null, t: 0 }, tCandidate = '', tLast = '';
  function autoTranscriptEl() {
    if (autoCache.el?.isConnected && Date.now() - autoCache.t < 5000) return autoCache.el;
    let best = null, len = 40;
    for (const c of document.querySelectorAll('[id*="transcript" i],[class*="transcript" i],[aria-label*="transcript" i]')) {
      if (c.matches('button,a,[role="tab"]') || !c.getClientRects().length) continue;
      const t = (c.innerText || '').trim();
      if (t.length > len) { best = c; len = t.length; }
    }
    autoCache = { el: best, t: Date.now() };
    return best;
  }
  function transcriptEl() {
    const sel = S.watchers?.[WATCH_KEY];
    if (sel) { try { return document.querySelector(sel); } catch { return null; } }
    return autoTranscriptEl();
  }
  setInterval(() => {
    if (!active('text') || document.hidden || picker || drawing) return;
    const el = transcriptEl();
    if (!el) return;
    const text = (el.innerText || el.textContent || '').trim();
    if (text.length < 15) return;
    if (text !== tCandidate) { tCandidate = text; return; }
    if (text === tLast) return;
    tLast = text;
    send({ type: 'capture-transcript', text: text.slice(0, 20000), ...page() })
      .then(r => report(r, r?.kind === 'slide' ? 'Slide and transcript captured' : 'Transcript captured'));
  }, 1000);

  // ---------- images ----------
  function eligible(img) {
    const r = img.getBoundingClientRect();
    const src = img.currentSrc || img.src || '';
    return r.width >= S.minImagePx && r.height >= S.minImagePx && src && !SKIP_SRC.test(src);
  }
  function captureImg(img, how) {
    if (captured.has(img)) return;
    if (how === 'auto' && (!active('images') || !eligible(img) || S.regions?.[TOP_HOST])) return;
    if (!img.complete || !img.naturalWidth) return;
    captured.add(img);
    const r = img.getBoundingClientRect();
    send({
      type: 'capture-image', srcUrl: img.currentSrc || img.src,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height }, dpr: devicePixelRatio,
      alt: img.alt || '', context: contextFor(img), ...page()
    }).then(r2 => { if (r2?.ok === false) captured.delete(img); report(r2, 'Image captured'); });
  }
  const io = new IntersectionObserver(entries => {
    for (const e of entries) {
      const img = e.target;
      const visible = e.isIntersecting && (e.intersectionRatio >= 0.6 || e.intersectionRect.height >= innerHeight * 0.5);
      if (visible && !timers.has(img)) timers.set(img, setTimeout(() => { timers.delete(img); captureImg(img, 'auto'); }, S.dwellMs));
      else if (!visible && timers.has(img)) { clearTimeout(timers.get(img)); timers.delete(img); }
    }
  }, { threshold: [0, 0.25, 0.5, 0.6, 0.75, 1] });
  function scan() {
    if (!active('images')) return;
    document.querySelectorAll('img').forEach(img => { if (!observed.has(img)) { observed.add(img); io.observe(img); } });
  }
  new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(scan, 500); })
    .observe(document.documentElement, { childList: true, subtree: true });

  // ---------- Alt+click ----------
  document.addEventListener('click', e => {
    if (!e.altKey || picker || drawing) return;
    e.preventDefault(); e.stopPropagation();
    const img = e.target.closest?.('img');
    if (img) { captured.delete(img); captureImg(img, 'manual'); return; }
    let el = e.target instanceof Element ? e.target : e.target.parentElement;
    for (let i = 0; el && i < 6 && (el.innerText || '').trim().length < S.minTextChars; i++) el = el.parentElement;
    const text = (el?.innerText || '').trim().slice(0, 20000);
    if (text) send({ type: 'capture-text', kind: 'click', text, context: contextFor(el), ...page() }).then(r => report(r, 'Text captured'));
  }, true);

  // ---------- region helpers ----------
  function sendRegionUp(rect) {
    if (IS_TOP) {
      const f = { x: rect.x / innerWidth, y: rect.y / innerHeight, w: rect.width / innerWidth, h: rect.height / innerHeight };
      send({ type: 'set-region', rect: f }).then(r => toast(r?.ok ? 'Slide area saved' : 'Could not save slide area'));
    } else window.parent.postMessage({ __sgcRect: rect }, '*');
  }
  window.addEventListener('message', e => {
    const rect = e.data?.__sgcRect;
    if (!rect) return;
    const fr = [...document.querySelectorAll('iframe,frame')].find(f => f.contentWindow === e.source);
    if (!fr) return;
    const b = fr.getBoundingClientRect();
    sendRegionUp({ x: rect.x + b.left + fr.clientLeft, y: rect.y + b.top + fr.clientTop, width: rect.width, height: rect.height });
  });

  // ---------- element picker ----------
  function cssPath(el) {
    const parts = [];
    while (el && el.nodeType === 1 && el !== document.documentElement) {
      if (el.id && !/\d{4,}/.test(el.id) && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        parts.unshift('#' + CSS.escape(el.id)); break;
      }
      let i = 1, sib = el;
      while ((sib = sib.previousElementSibling)) if (sib.tagName === el.tagName) i++;
      parts.unshift(`${el.tagName.toLowerCase()}:nth-of-type(${i})`);
      el = el.parentElement;
    }
    return parts.join(' > ');
  }
  function stopPicker() {
    if (!picker) return;
    const p = picker; picker = null;
    p.box.remove();
    window.removeEventListener('mousemove', p.move, true);
    window.removeEventListener('click', p.click, true);
    window.removeEventListener('keydown', p.key, true);
    ['mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach(ev => window.removeEventListener(ev, p.block, true));
  }
  function startPicker(target) {
    stopPicker();
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #f59e0b;background:rgba(245,158,11,.15);border-radius:4px;left:0;top:0;width:0;height:0';
    document.documentElement.appendChild(box);
    const block = e => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
    const show = el => {
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    };
    const move = e => {
      if (!(e.target instanceof Element) || !picker || picker.locked) return;
      picker.el = e.target; picker.stack = []; show(e.target);
    };
    const moveWrap = e => { if (picker?.locked && Math.abs(e.movementX) + Math.abs(e.movementY) > 12) picker.locked = false; move(e); };
    const click = e => {
      block(e);
      const el = picker.el || e.target;
      stopPicker();
      if (target === 'transcript') {
        send({ type: 'set-watcher', key: WATCH_KEY, selector: cssPath(el) })
          .then(r => toast(r?.ok ? 'Transcript source saved' : 'Could not save transcript source'));
        tLast = ''; tCandidate = '';
      } else {
        const r = el.getBoundingClientRect();
        sendRegionUp({ x: r.left, y: r.top, width: r.width, height: r.height });
      }
      send({ type: 'picker-done' });
    };
    const key = e => {
      if (e.key === 'Escape') { block(e); stopPicker(); send({ type: 'picker-done' }); }
      else if (e.key === 'ArrowUp' && picker.el?.parentElement && picker.el.parentElement !== document.documentElement) {
        block(e); picker.stack.push(picker.el); picker.el = picker.el.parentElement; picker.locked = true; show(picker.el);
      } else if (e.key === 'ArrowDown' && picker.stack.length) {
        block(e); picker.el = picker.stack.pop(); show(picker.el);
      } else if (e.key === 'Enter' && picker.el) click(e);
    };
    window.addEventListener('mousemove', moveWrap, true);
    window.addEventListener('click', click, true);
    window.addEventListener('keydown', key, true);
    ['mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach(ev => window.addEventListener(ev, block, true));
    picker = { box, move: moveWrap, click, key, block, el: null, stack: [], locked: false };
  }

  // ---------- draw slide area (top frame only, overlay covers iframes) ----------
  function startDraw() {
    stopPicker();
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.25)';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:3px solid #facc15;background:rgba(250,204,21,.12);pointer-events:none;display:none';
    const tip = document.createElement('div');
    tip.textContent = 'Drag a box around the slide area. Esc cancels.';
    tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);font:14px system-ui,sans-serif;background:#111827;color:#fff;padding:8px 12px;border-radius:8px;pointer-events:none';
    ov.append(box, tip);
    document.documentElement.appendChild(ov);
    let start = null;
    const rectOf = e => ({ x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), width: Math.abs(e.clientX - start.x), height: Math.abs(e.clientY - start.y) });
    const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(); } };
    const done = () => { ov.remove(); window.removeEventListener('keydown', key, true); drawing = false; send({ type: 'picker-done' }); };
    ov.addEventListener('mousedown', e => { e.preventDefault(); start = { x: e.clientX, y: e.clientY }; });
    ov.addEventListener('mousemove', e => {
      if (!start) return;
      const r = rectOf(e);
      Object.assign(box.style, { display: 'block', left: r.x + 'px', top: r.y + 'px', width: r.width + 'px', height: r.height + 'px' });
    });
    ov.addEventListener('mouseup', e => {
      if (!start) return;
      const r = rectOf(e);
      done();
      if (r.width < 40 || r.height < 40) { toast('Area too small. Try again.'); return; }
      sendRegionUp(r);
    });
    window.addEventListener('keydown', key, true);
    drawing = true;
  }

  document.addEventListener('contextmenu', e => { lastCtxTarget = e.target; }, true);
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'capture-context-image') {
      const img = lastCtxTarget?.closest?.('img');
      if (img) { captured.delete(img); captureImg(img, 'manual'); }
    } else if (msg.type === 'start-picker') startPicker(msg.target);
    else if (msg.type === 'start-draw') { if (IS_TOP && !drawing) startDraw(); }
    else if (msg.type === 'stop-picker') stopPicker();
    else if (msg.type === 'get-transcript') {
      const el = transcriptEl();
      const t = (el?.innerText || el?.textContent || '').trim();
      if (!el || !t) return false; // only the frame with a transcript answers
      sendResponse({ text: t.slice(0, 20000) });
      return false;
    }
    else if (msg.type === 'prep-capture') setOverlaysHidden(true);
    else if (msg.type === 'done-capture') setOverlaysHidden(false);
    else if (msg.type === 'transcript-status') {
      const el = transcriptEl();
      const t = (el?.innerText || '').trim();
      if (!el || !t) return false; // only the frame with a transcript answers
      sendResponse({ found: true, picked: !!S.watchers?.[WATCH_KEY], preview: t.replace(/\s+/g, ' ').slice(0, 90) });
      return false;
    } else return false;
    sendResponse({ ok: true, host: TOP_HOST });
    return false;
  });
})();
