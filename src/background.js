// Full Page Screenshot service worker: scrolls the page one screen at a time,
// captures each screen, saves the screens to IndexedDB and opens the review
// page, which stitches them together.
import { isCapturableUrl, nextScrollTop, MAX_FRAMES, MIN_CAPTURE_INTERVAL_MS } from './lib/plan.js';
import { putCapture, prune } from './lib/db.js';

const DEFAULT_SETTINGS = { format: 'png', delay: 0 };
const busyTabs = new Set();
let lastCaptureAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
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

  window.__fps = { target, startX: window.scrollX, startY: window.scrollY, startTop: target ? target.scrollTop : 0 };
  let clip = { x: 0, y: 0, w: vw, h: vh };
  if (target) {
    target.setAttribute('data-fps-scroller', '');
    const r = target.getBoundingClientRect();
    clip = { x: r.left + target.clientLeft, y: r.top + target.clientTop, w: target.clientWidth, h: target.clientHeight };
  }
  return { viewport: { w: vw, h: vh }, clip, title: document.title };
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
  return { top: s.target ? s.target.scrollTop : window.scrollY, scrollHeight: root.scrollHeight };
}

function restorePage() {
  const s = window.__fps;
  const doc = document.documentElement;
  const style = document.getElementById('__fps-style');
  if (style) style.remove();
  doc.removeAttribute('data-fps-phase');
  for (const el of document.querySelectorAll('[data-fps-fixed]')) el.removeAttribute('data-fps-fixed');
  if (!s) return;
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

async function runCapture(tab, settings) {
  for (let s = settings.delay; s > 0; s--) {
    setBadge(tab.id, String(s), '#4f46e5');
    await sleep(1000);
  }
  setBadge(tab.id, '…', '#4f46e5');
  const info = await inPage(tab.id, preparePage);
  const frames = [];
  let truncated = false;
  try {
    let top = 0;
    for (;;) {
      const pos = await inPage(tab.id, scrollPage, [top, frames.length === 0]);
      frames.push({ y: pos.top, blob: await captureScreen(tab) });
      notify({ type: 'progress', tabId: tab.id, frames: frames.length });
      const next = nextScrollTop(pos.top, info.clip.h, pos.scrollHeight);
      if (next === null) break;
      if (frames.length >= MAX_FRAMES) { truncated = true; break; }
      top = next;
    }
  } finally {
    await inPage(tab.id, restorePage).catch(() => {});
  }

  const id = crypto.randomUUID();
  await putCapture({
    id,
    url: tab.url,
    title: info.title || tab.title || '',
    createdAt: Date.now(),
    viewport: info.viewport,
    clip: info.clip,
    contentHeight: frames[frames.length - 1].y + info.clip.h,
    truncated,
    frames,
    image: null,
    thumb: null,
  });
  await prune();
  await chrome.tabs.create({ url: chrome.runtime.getURL(`review.html?id=${id}`), index: tab.index + 1, openerTabId: tab.id });
  notify({ type: 'done', tabId: tab.id });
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
async function startCapture(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!isCapturableUrl(tab.url)) throw new Error("Chrome doesn't let extensions capture this page. Try it on a normal website.");
  if (busyTabs.has(tabId)) throw new Error('This tab is already being captured.');
  busyTabs.add(tabId);
  await chrome.storage.session.remove('lastError');
  const settings = await getSettings();
  runCapture(tab, settings)
    .then(() => setBadge(tabId, ''))
    .catch(async (err) => {
      const message = friendly(err);
      setBadge(tabId, '!', '#dc2626');
      await chrome.storage.session.set({ lastError: { tabId, message, at: Date.now() } });
      notify({ type: 'error', tabId, message });
    })
    .finally(() => busyTabs.delete(tabId));
  return { started: true, delay: settings.delay };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.type !== 'capture' || sender.tab) return false;
  startCapture(msg.tabId).then(
    (result) => reply({ ok: true, ...result }),
    (err) => reply({ ok: false, error: friendly(err) }),
  );
  return true;
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'capture-page' || !tab) return;
  startCapture(tab.id).catch(async (err) => {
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
globalThis.fps = { startCapture };
