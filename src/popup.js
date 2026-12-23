import { listCaptures, deleteCapture, clearCaptures } from './lib/db.js';
import { cleanSettings } from './lib/plan.js';

const $ = (id) => document.getElementById(id);
let settings = cleanSettings();
let tabId = null;

// ---------- navigation ----------
function show(view) {
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('hidden', v.id !== view);
  for (const b of document.querySelectorAll('.nav-btn')) {
    const on = b.dataset.target === view;
    b.classList.toggle('active', on);
    b.setAttribute('aria-current', on ? 'page' : 'false');
  }
  if (view === 'view-history') renderHistory();
}
for (const b of document.querySelectorAll('.nav-btn')) b.addEventListener('click', () => show(b.dataset.target));

// ---------- settings ----------
function paintSliders() {
  $('delay-val').textContent = `${settings.delay}s`;
  $('setting-delay').style.setProperty('--fill', `${(settings.delay / 5) * 100}%`);
  $('quality-val').textContent = settings.quality;
  $('setting-quality').style.setProperty('--fill', `${((settings.quality - 40) / 60) * 100}%`);
}

const FIELDS = ['format', 'quality', 'delay', 'pdf', 'maxScreens'];

async function loadSettings() {
  const { settings: saved } = await chrome.storage.local.get('settings');
  settings = cleanSettings(saved);
  for (const f of FIELDS) $(`setting-${f}`).value = settings[f];
  $('setting-lazy').checked = settings.lazy;
  paintSliders();
}

function saveSettings() {
  const next = { lazy: $('setting-lazy').checked };
  for (const f of FIELDS) next[f] = $(`setting-${f}`).value;
  settings = cleanSettings(next);
  paintSliders();
  chrome.storage.local.set({ settings });
}

for (const f of [...FIELDS, 'lazy']) $(`setting-${f}`).addEventListener('input', saveSettings);
$('editShortcut').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

async function loadShortcut() {
  const names = { 'capture-page': 'Full page', 'capture-visible': 'Visible part', 'capture-area': 'Select area' };
  const cmds = (await chrome.commands.getAll()).filter((c) => names[c.name]);
  $('shortcut-setting').textContent = cmds.map((c) => `${names[c.name]}: ${c.shortcut || 'not set'}`).join('\n');
  const main = cmds.find((c) => c.name === 'capture-page');
  $('shortcut').textContent = main && main.shortcut ? `Shortcut: ${main.shortcut}` : '';
}

// ---------- history ----------
function relTime(ms) {
  const d = new Date(ms);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

async function renderHistory() {
  const list = $('history-list');
  const all = await listCaptures();
  const q = $('history-search').value.trim().toLowerCase();
  const items = q ? all.filter((i) => `${i.title || ''} ${i.url}`.toLowerCase().includes(q)) : all;
  list.textContent = '';
  $('history-search').classList.toggle('hidden', all.length < 4);
  if (q && !items.length) list.appendChild(el('li', 'text-center text-sm text-slate-400 py-8', 'Nothing matches.'));
  $('history-empty').classList.toggle('hidden', all.length > 0);
  $('clearHistory').classList.toggle('hidden', all.length === 0);

  for (const item of items) {
    const li = el('li', 'bg-white/80 p-3 rounded-2xl border border-white shadow-sm ring-1 ring-slate-100 flex gap-3 items-center group hover:ring-indigo-100 hover:shadow-md transition-all');
    const hasImage = Boolean(item.image || item.frames);

    const thumbBox = el('div', 'w-14 h-14 shrink-0 rounded-lg bg-slate-100 overflow-hidden border border-slate-100');
    if (item.thumb) {
      const img = el('img', 'w-full h-full object-cover object-top');
      img.alt = '';
      img.src = URL.createObjectURL(item.thumb);
      thumbBox.appendChild(img);
    }

    const text = el('div', 'min-w-0 flex-1');
    const title = el('p', 'font-bold text-slate-800 text-sm truncate', item.title || 'Untitled page');
    title.title = item.title || '';
    const meta = el('p', 'text-[10px] text-slate-400 font-medium mt-0.5', relTime(item.createdAt));
    const link = el('a', 'block text-[10px] text-indigo-500 truncate font-semibold mt-1 hover:underline', item.url);
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener';
    text.append(title, meta, link);

    const actions = el('div', 'flex flex-col gap-1 shrink-0');
    if (hasImage) {
      const open = el('button', 'text-[11px] font-bold text-indigo-600 hover:bg-indigo-50 px-2 py-1 rounded-lg', 'Open');
      open.addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL(`review.html?id=${item.id}`) }));
      actions.appendChild(open);
    }
    const del = el('button', 'text-[11px] font-semibold text-slate-400 hover:text-red-600 hover:bg-red-50 px-2 py-1 rounded-lg', 'Delete');
    del.setAttribute('aria-label', `Delete ${item.title || 'capture'}`);
    del.addEventListener('click', async () => { await deleteCapture(item.id); renderHistory(); });
    actions.appendChild(del);

    li.append(thumbBox, text, actions);
    list.appendChild(li);
  }
}

$('history-search').addEventListener('input', renderHistory);
$('clearHistory').addEventListener('click', async () => {
  if ($('clearHistory').dataset.confirm !== '1') {
    $('clearHistory').dataset.confirm = '1';
    $('clearHistory').textContent = 'Click again to delete all';
    setTimeout(() => { $('clearHistory').dataset.confirm = ''; $('clearHistory').textContent = 'Clear all'; }, 3000);
    return;
  }
  await clearCaptures();
  $('clearHistory').dataset.confirm = '';
  $('clearHistory').textContent = 'Clear all';
  renderHistory();
});

// ---------- capture ----------
function setBusy(busy, label) {
  $('captureBtn').disabled = busy;
  $('spinner').classList.toggle('hidden', !busy);
  $('cameraIcon').classList.toggle('hidden', busy);
  $('btnText').textContent = label || 'Capture full page';
  $('otherModes').classList.toggle('hidden', busy);
  $('stopBtn').classList.toggle('hidden', !busy);
}

function setStatus(text, tone) {
  const s = $('status');
  s.textContent = text || '';
  s.className = `min-h-[2rem] text-xs font-semibold text-center ${tone === 'error' ? 'text-red-600' : tone === 'ok' ? 'text-emerald-600' : 'text-indigo-600'}`;
}

async function capture(mode) {
  setBusy(true, 'Starting…');
  setStatus('');
  const res = await chrome.runtime.sendMessage({ type: 'capture', tabId, mode });
  if (!res || !res.ok) {
    setBusy(false);
    setStatus((res && res.error) || 'Something went wrong. Reload the page and try again.', 'error');
    return;
  }
  if (res.delay > 0 || mode !== 'full') {
    // Close so the page can be used: to open a menu while the countdown shows
    // on the toolbar icon, or to drag out an area.
    window.close();
    return;
  }
  setBusy(true, 'Capturing…');
  setStatus('Scrolling through the page. Stay on this tab.');
}

$('captureBtn').addEventListener('click', () => capture('full'));
for (const b of document.querySelectorAll('.mode-btn')) b.addEventListener('click', () => capture(b.dataset.mode));
$('stopBtn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'stop', tabId });
  setStatus('Stopping…');
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.tabId !== tabId) return;
  if (msg.type === 'progress') setStatus(msg.frames ? `Captured ${msg.frames} screen${msg.frames === 1 ? '' : 's'}…` : 'Loading the page\'s images…');
  if (msg.type === 'cancelled') { setBusy(false); setStatus('Capture cancelled.'); }
  if (msg.type === 'done') { setBusy(false); setStatus('Done. Opening your screenshot…', 'ok'); }
  if (msg.type === 'error') { setBusy(false); setStatus(msg.message, 'error'); }
});

// ---------- start ----------
(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : null;
  $('version').textContent = `Version ${chrome.runtime.getManifest().version}`;
  await loadSettings();
  await loadShortcut();
  const status = await chrome.runtime.sendMessage({ type: 'status', tabId }).catch(() => null);
  if (status && status.busy) setBusy(true, 'Capturing…');
  const { lastError } = await chrome.storage.session.get('lastError');
  if (lastError && lastError.tabId === tabId && Date.now() - lastError.at < 10 * 60 * 1000) {
    setStatus(`Last capture failed: ${lastError.message}`, 'error');
    chrome.storage.session.remove('lastError');
    chrome.action.setBadgeText({ tabId, text: '' });
  }
})();
