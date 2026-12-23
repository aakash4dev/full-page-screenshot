// Full Page Screenshot service worker: scrolls the page one screen at a time,
// captures each screen, saves the screens to IndexedDB and opens the review
// page, which stitches them together.
import { isCapturableUrl, nextScrollTop, cleanSettings, MODES, MIN_CAPTURE_INTERVAL_MS } from './lib/plan.js';
import { putCapture, prune } from './lib/db.js';

const busyTabs = new Map(); // tabId -> { mode, stop }
let lastCaptureAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return cleanSettings(settings);
}

function notify(msg) {
  chrome.runtime.sendMessage(msg).catch(() => { /* popup closed */ });
}

function setBadge(tabId, text, color) {
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (color) chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}

// ---------- functions that run inside the page ----------
// These are injected with chrome.scripting.executeScript, so each must be
// self-contained. They share state through window.__fps, which lives in the
// extension's isolated world and is invisible to the page's own scripts.

function preparePage() {
  const doc = document.documentElement;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const style = document.createElement('style');
  style.id = '__fps-style';
  style.textContent = `
    html { scroll-behavior: auto !important; scrollbar-width: none !important; }
    html::-webkit-scrollbar, body::-webkit-scrollbar, [data-fps-scroller]::-webkit-scrollbar { display: none !important; }
    [data-fps-scroller] { scrollbar-width: none !important; scroll-behavior: auto !important; }
    html[data-fps-phase="first"] [data-fps-fixed="bottom"],
    html[data-fps-phase="rest"] [data-fps-fixed] { visibility: hidden !important; }
    * { caret-color: transparent !important; }
  `;
  doc.appendChild(style);

  // Most pages scroll the window. Some apps keep the window still and scroll
  // a large inner element instead: capture that element.
  const root = document.scrollingElement || doc;
  let target = null;
  if (root.scrollHeight <= vh + 1) {
    let bestArea = 0;
    for (const el of document.querySelectorAll('body *')) {
      if (el.clientHeight < 100 || el.scrollHeight <= el.clientHeight + 1) continue;
      if (!/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY)) continue;
      const r = el.getBoundingClientRect();
      const area = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      if (area > bestArea) { bestArea = area; target = el; }
    }
    if (bestArea < vw * vh * 0.25) target = null;
  }

  const state = { target, startX: window.scrollX, startY: window.scrollY, startTop: target ? target.scrollTop : 0, stop: false };
  // Esc stops the capture and keeps what is captured so far.
  state.onKey = (e) => {
    if (e.key !== 'Escape' || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    state.stop = true;
  };
  window.addEventListener('keydown', state.onKey, true);
  window.__fps = state;
  let clip = { x: 0, y: 0, w: vw, h: vh };
  if (target) {
    target.setAttribute('data-fps-scroller', '');
    const r = target.getBoundingClientRect();
    clip = { x: r.left + target.clientLeft, y: r.top + target.clientTop, w: target.clientWidth, h: target.clientHeight };
  }
  return { viewport: { w: vw, h: vh }, clip, title: document.title };
}

// Scroll through the page once so images that load on scroll are there before
// the capture starts, then wait (briefly) for them to finish loading.
async function warmPage(maxScreens) {
  const s = window.__fps;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = s.target || document.scrollingElement || document.documentElement;
  const step = s.target ? s.target.clientHeight : window.innerHeight;
  const go = (top) => (s.target || window).scrollTo({ top, left: 0, behavior: 'instant' });
  for (let i = 0; i < maxScreens && !s.stop; i++) {
    go(i * step);
    await pause(100);
    if ((i + 1) * step >= root.scrollHeight) break;
  }
  const end = Date.now() + 4000;
  const bottom = root.scrollTop + step;
  const loading = () => [...document.images].some((img) => !img.complete && img.getClientRects().length
    && img.getBoundingClientRect().top + (s.target ? s.target.scrollTop : window.scrollY) < bottom + step);
  while (!s.stop && Date.now() < end && loading()) await pause(100);
  go(0);
  await pause(100);
}

function requestStop() {
  if (window.__fps) window.__fps.stop = true;
  const picker = document.getElementById('__fps-picker');
  if (picker) picker.dispatchEvent(new CustomEvent('fps-cancel'));
}

function describePage() {
  return { viewport: { w: window.innerWidth, h: window.innerHeight }, title: document.title };
}

// Dim the page and let the user drag a rectangle. Resolves to the rectangle in
// CSS pixels, or null if they press Esc.
function pickArea() {
  return new Promise((resolve) => {
    const old = document.getElementById('__fps-picker');
    if (old) old.dispatchEvent(new CustomEvent('fps-cancel'));
    const host = document.createElement('div');
    host.id = '__fps-picker';
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;cursor:crosshair;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>
      .dim{position:fixed;inset:0;background:rgba(15,23,42,.45)}
      .box{position:fixed;display:none;border:2px solid #6366f1;box-shadow:0 0 0 99999px rgba(15,23,42,.45);box-sizing:border-box}
      .tip{position:fixed;top:16px;left:50%;transform:translateX(-50%);font:600 13px system-ui,sans-serif;color:#fff;background:#1e1b4b;padding:8px 14px;border-radius:999px;white-space:nowrap}
      .size{position:fixed;display:none;font:600 11px system-ui,sans-serif;color:#fff;background:#4f46e5;padding:2px 6px;border-radius:4px}
    </style><div class="dim"></div><div class="box"></div><div class="size"></div><div class="tip">Drag to select an area. Esc to cancel.</div>`;
    const $ = (c) => shadow.querySelector(c);
    let from = null;
    const rect = (e) => {
      const cx = Math.min(Math.max(e.clientX, 0), window.innerWidth);
      const cy = Math.min(Math.max(e.clientY, 0), window.innerHeight);
      return { x: Math.min(from.x, cx), y: Math.min(from.y, cy), w: Math.abs(cx - from.x), h: Math.abs(cy - from.y) };
    };
    const finish = (value) => {
      window.removeEventListener('keydown', onKey, true);
      host.remove();
      // Let the page repaint without the overlay before the capture.
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => resolve(value), 50)));
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(null);
    };
    host.addEventListener('fps-cancel', () => finish(null));
    host.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      host.setPointerCapture(e.pointerId);
      from = { x: e.clientX, y: e.clientY };
      $('.dim').style.display = 'none';
      $('.tip').style.display = 'none';
      $('.box').style.display = $('.size').style.display = 'block';
    });
    host.addEventListener('pointermove', (e) => {
      if (!from) return;
      const r = rect(e);
      Object.assign($('.box').style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
      $('.size').textContent = `${Math.round(r.w)} × ${Math.round(r.h)}`;
      Object.assign($('.size').style, { left: `${r.x}px`, top: `${Math.max(0, r.y - 22)}px` });
    });
    host.addEventListener('pointerup', (e) => {
      if (!from) return;
      const r = rect(e);
      from = null;
      if (r.w >= 5 && r.h >= 5) { finish(r); return; }
      // A click without a drag: start over.
      $('.box').style.display = $('.size').style.display = 'none';
      $('.dim').style.display = $('.tip').style.display = 'block';
    });
    window.addEventListener('keydown', onKey, true);
    document.documentElement.appendChild(host);
  });
}

async function scrollPage(top, first) {
  const s = window.__fps;
  const doc = document.documentElement;
  if (s.target) s.target.scrollTo({ top, left: 0, behavior: 'instant' });
  else window.scrollTo({ top, left: 0, behavior: 'instant' });

  // Fixed and sticky elements (headers, cookie bars, chat buttons) would
  // repeat on every screen. Keep top ones on the first screen only and hide
  // bottom ones everywhere. Some headers only become fixed after scrolling,
  // so look again on every screen.
  for (const el of document.querySelectorAll('body *')) {
    if (el.hasAttribute('data-fps-fixed') || el === s.target) continue;
    const pos = getComputedStyle(el).position;
    if (pos !== 'fixed' && pos !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    el.setAttribute('data-fps-fixed', r.top >= window.innerHeight / 2 ? 'bottom' : 'top');
  }
  doc.setAttribute('data-fps-phase', first ? 'first' : 'rest');

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 80));
  const root = s.target || document.scrollingElement || doc;
  return { top: s.target ? s.target.scrollTop : window.scrollY, scrollHeight: root.scrollHeight, stop: s.stop };
}

function restorePage() {
  const s = window.__fps;
  const doc = document.documentElement;
  const style = document.getElementById('__fps-style');
  if (style) style.remove();
  doc.removeAttribute('data-fps-phase');
  for (const el of document.querySelectorAll('[data-fps-fixed]')) el.removeAttribute('data-fps-fixed');
  if (!s) return;
  window.removeEventListener('keydown', s.onKey, true);
  if (s.target) {
    s.target.removeAttribute('data-fps-scroller');
    s.target.scrollTo({ top: s.startTop, behavior: 'instant' });
  }
  window.scrollTo({ left: s.startX, top: s.startY, behavior: 'instant' });
  delete window.__fps;
}

// ---------- capture ----------
async function inPage(tabId, func, args) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] });
  return res && res.result;
}

async function captureScreen(tab) {
  // captureVisibleTab captures whatever tab is showing, so make sure it is
  // still the one we are scrolling.
  const now = await chrome.tabs.get(tab.id);
  if (!now.active) throw new Error('The capture stopped because you switched tabs. Stay on the page until it finishes.');
  const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  for (let attempt = 0; ; attempt++) {
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      lastCaptureAt = Date.now();
      return await (await fetch(dataUrl)).blob();
    } catch (e) {
      if (attempt < 3 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(e.message)) { await sleep(600); continue; }
      throw e;
    }
  }
}

// Scroll through the whole page. Returns the screens and where they go.
async function captureFull(tab, settings, job) {
  const info = await inPage(tab.id, preparePage);
  const frames = [];
  let truncated = false;
  let stopped = false;
  try {
    if (settings.lazy) {
      notify({ type: 'progress', tabId: tab.id, frames: 0 });
      await inPage(tab.id, warmPage, [settings.maxScreens]);
    }
    let top = 0;
    for (;;) {
      const pos = await inPage(tab.id, scrollPage, [top, frames.length === 0]);
      frames.push({ y: pos.top, blob: await captureScreen(tab) });
      setBadge(tab.id, String(frames.length), '#4f46e5');
      notify({ type: 'progress', tabId: tab.id, frames: frames.length });
      const next = nextScrollTop(pos.top, info.clip.h, pos.scrollHeight);
      if (next === null) break;
      if (pos.stop || job.stop) { stopped = true; break; }
      if (frames.length >= settings.maxScreens) { truncated = true; break; }
      top = next;
    }
  } finally {
    await inPage(tab.id, restorePage).catch(() => {});
  }
  return { ...info, frames, truncated, stopped, contentHeight: frames[frames.length - 1].y + info.clip.h };
}

async function captureVisible(tab) {
  const info = await inPage(tab.id, describePage);
  const clip = { x: 0, y: 0, ...info.viewport };
  return { ...info, clip, frames: [{ y: 0, blob: await captureScreen(tab) }], contentHeight: clip.h };
}

async function captureArea(tab) {
  const info = await inPage(tab.id, describePage);
  const clip = await inPage(tab.id, pickArea);
  if (!clip) return null;
  return { ...info, clip, frames: [{ y: 0, blob: await captureScreen(tab) }], contentHeight: clip.h };
}

// Returns the new capture's id, or null if the user cancelled.
async function runCapture(tab, settings, job) {
  for (let s = settings.delay; s > 0; s--) {
    if (job.stop) return null;
    setBadge(tab.id, String(s), '#4f46e5');
    await sleep(1000);
  }
  if (job.stop) return null;
  setBadge(tab.id, '…', '#4f46e5');
  const run = { full: captureFull, visible: captureVisible, area: captureArea }[job.mode];
  const shot = await run(tab, settings, job);
  if (!shot) return null;

  const id = crypto.randomUUID();
  await putCapture({
    id,
    url: tab.url,
    title: shot.title || tab.title || '',
    createdAt: Date.now(),
    mode: job.mode,
    viewport: shot.viewport,
    clip: shot.clip,
    contentHeight: shot.contentHeight,
    truncated: Boolean(shot.truncated),
    stopped: Boolean(shot.stopped),
    frames: shot.frames,
    image: null,
    thumb: null,
  });
  await prune();
  await chrome.tabs.create({ url: chrome.runtime.getURL(`review.html?id=${id}`), index: tab.index + 1, openerTabId: tab.id });
  return id;
}

function friendly(err) {
  const m = (err && err.message) || String(err);
  if (/Cannot access contents of url "file:|file:\/\//i.test(m)) return 'To capture local files, turn on "Allow access to file URLs" for this extension in chrome://extensions.';
  if (/Cannot access|cannot be scripted|The extensions gallery/i.test(m)) return "Chrome doesn't let extensions capture this page.";
  if (/activeTab|permission/i.test(m)) return 'Click the extension icon on the page first, then capture.';
  return m;
}

// Starts a capture and returns as soon as it is under way. Errors that happen
// later are shown on the toolbar badge and kept for the popup.
async function startCapture(tabId, mode = 'full') {
  if (!MODES.includes(mode)) throw new Error(`Unknown capture mode "${mode}".`);
  const tab = await chrome.tabs.get(tabId);
  if (!isCapturableUrl(tab.url)) throw new Error("Chrome doesn't let extensions capture this page. Try it on a normal website.");
  if (busyTabs.has(tabId)) throw new Error('This tab is already being captured.');
  const job = { mode, stop: false };
  busyTabs.set(tabId, job);
  // Chrome stops a service worker after 30 idle seconds, which would lose a
  // capture that is waiting for the user to pick an area.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  const release = () => { clearInterval(keepAlive); busyTabs.delete(tabId); };
  let settings;
  try {
    await chrome.storage.session.remove('lastError');
    settings = await getSettings();
  } catch (e) {
    release();
    throw e;
  }
  runCapture(tab, settings, job)
    .finally(release)
    .then((id) => {
      setBadge(tabId, '');
      notify({ type: id ? 'done' : 'cancelled', tabId });
    })
    .catch(async (err) => {
      const message = friendly(err);
      setBadge(tabId, '!', '#dc2626');
      await chrome.storage.session.set({ lastError: { tabId, message, at: Date.now() } });
      notify({ type: 'error', tabId, message });
    });
  return { started: true, delay: settings.delay };
}

function stopCapture(tabId) {
  const job = busyTabs.get(tabId);
  if (!job) return;
  job.stop = true;
  chrome.scripting.executeScript({ target: { tabId }, func: requestStop }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || sender.tab) return false;
  if (msg.type === 'status') {
    const job = busyTabs.get(msg.tabId);
    reply({ busy: Boolean(job), mode: job && job.mode });
    return false;
  }
  if (msg.type === 'stop') {
    stopCapture(msg.tabId);
    reply({ ok: true });
    return false;
  }
  if (msg.type !== 'capture') return false;
  startCapture(msg.tabId, msg.mode).then(
    (result) => reply({ ok: true, ...result }),
    (err) => reply({ ok: false, error: friendly(err) }),
  );
  return true;
});

const COMMANDS = { 'capture-page': 'full', 'capture-visible': 'visible', 'capture-area': 'area' };
chrome.commands.onCommand.addListener((command, tab) => {
  const mode = COMMANDS[command];
  if (!mode || !tab) return;
  startCapture(tab.id, mode).catch(async (err) => {
    setBadge(tab.id, '!', '#dc2626');
    await chrome.storage.session.set({ lastError: { tabId: tab.id, message: friendly(err), at: Date.now() } });
  });
});

// Versions before 1.1 kept a URL-only history in chrome.storage.local and
// could leave screen data behind there. Move the history over and clean up.
chrome.runtime.onInstalled.addListener(async () => {
  const { captureHistory } = await chrome.storage.local.get('captureHistory');
  if (Array.isArray(captureHistory)) {
    for (const h of captureHistory) {
      if (!h || !h.url) continue;
      await putCapture({ id: crypto.randomUUID(), url: h.url, title: h.title || '', createdAt: h.timestamp || Date.now(), image: null, frames: null, thumb: null });
    }
    await prune();
  }
  await chrome.storage.local.remove(['captureHistory', 'capturedChunks']);
});

// Handle for the end-to-end test, which drives captures without a click.
globalThis.fps = { startCapture, stopCapture };
