import { getCapture, putCapture } from './lib/db.js';
import { outputScale, pdfPageSlices, a4PageSlices, fileName, cleanSettings, usableFormat, FORMATS } from './lib/plan.js';
import { EMPTY, FONT, rectFrom, arrowHead, drawShape, hasEdits, createHistory } from './lib/edits.js';

const $ = (id) => document.getElementById(id);
let record = null;
let image = null; // stitched PNG Blob
let settings = cleanSettings();
let edits = createHistory(EMPTY);

function notice(text, tone) {
  const n = $('notice');
  n.textContent = text;
  n.className = `w-full mb-4 px-4 py-3 rounded-xl text-sm ${tone === 'error' ? 'bg-red-50 text-red-700 border border-red-100' : 'bg-amber-50 text-amber-800 border border-amber-100'}`;
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The browser could not encode the image.'))), type, quality));
}

// Draw every screen at the offset it was captured from. Later screens are
// drawn first so that where two overlap, the earlier one (which still shows
// the page header) wins.
async function stitch(rec) {
  const first = await createImageBitmap(rec.frames[0].blob);
  const px = first.width / rec.viewport.w; // device pixels per CSS pixel
  first.close();
  const { clip } = rec;
  const fullW = Math.round(clip.w * px);
  const fullH = Math.round(rec.contentHeight * px);
  const scale = outputScale(fullW, fullH);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(fullW * scale));
  canvas.height = Math.max(1, Math.floor(fullH * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  for (let i = rec.frames.length - 1; i >= 0; i--) {
    // Decoded one at a time: a long page at once would need gigabytes.
    const b = await createImageBitmap(rec.frames[i].blob);
    const sx = Math.round(clip.x * px);
    const sy = Math.round(clip.y * px);
    const sw = Math.min(fullW, b.width - sx);
    const sh = Math.min(Math.round(clip.h * px), b.height - sy);
    const dy = Math.round(rec.frames[i].y * px * scale);
    ctx.drawImage(b, sx, sy, sw, sh, 0, dy, Math.round(sw * scale), Math.round(sh * scale));
    b.close();
  }
  return { canvas, scaled: scale < 1 };
}

async function makeThumb(canvas) {
  const w = 160;
  const h = Math.min(200, Math.round((canvas.height * w) / canvas.width));
  const t = document.createElement('canvas');
  t.width = w;
  t.height = h;
  const ctx = t.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, canvas.width, Math.round((h * canvas.width) / w), 0, 0, w, h);
  return toBlob(t, 'image/jpeg', 0.8);
}

// The image as it will be exported: cropped, with the annotations drawn in.
async function finalCanvas(background) {
  const { shapes, crop } = edits.state;
  const bmp = await createImageBitmap(image);
  const area = crop || { x: 0, y: 0, w: bmp.width, h: bmp.height };
  const c = document.createElement('canvas');
  c.width = area.w;
  c.height = area.h;
  const ctx = c.getContext('2d');
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, c.width, c.height);
  }
  ctx.translate(-area.x, -area.y);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  for (const s of shapes) drawShape(ctx, s);
  return c;
}

async function finalPng() {
  return hasEdits(edits.state) ? toBlob(await finalCanvas(), 'image/png') : image;
}

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

async function busy(btn, fn) {
  const label = btn.querySelector('span');
  const before = label.textContent;
  btn.disabled = true;
  label.textContent = 'Working…';
  try {
    await fn(label);
  } catch (e) {
    notice(e.message || String(e), 'error');
  } finally {
    btn.disabled = false;
    if (label.textContent === 'Working…') label.textContent = before;
  }
}

$('downloadBtn').addEventListener('click', () => busy($('downloadBtn'), async () => {
  const when = new Date(record.createdAt);
  const { crop } = edits.state;
  const format = usableFormat(settings.format, crop ? crop.w : record.width, crop ? crop.h : record.height);
  if (format !== settings.format) notice('This image is too long for WebP (16,383 px at most), so it was saved as PNG.');
  if (format === 'png') {
    save(await finalPng(), fileName(record.title, when, 'png'));
    return;
  }
  // JPEG has no transparency: paint a white background first.
  const canvas = await finalCanvas(format === 'jpg' ? '#fff' : null);
  save(await toBlob(canvas, FORMATS[format].mime, settings.quality / 100), fileName(record.title, when, format));
}));

$('downloadPdfBtn').addEventListener('click', () => busy($('downloadPdfBtn'), async () => {
  const { jsPDF } = window.jspdf;
  const c = await finalCanvas('#fff');
  const a4 = settings.pdf === 'a4';
  const slices = a4 ? a4PageSlices(c.width, c.height) : pdfPageSlices(c.width, c.height);
  const orient = (h) => (c.width > h ? 'landscape' : 'portrait');
  const pdf = a4
    ? new jsPDF({ unit: 'pt', format: 'a4', compress: true })
    : new jsPDF({ unit: 'px', format: [c.width, slices[0].h], orientation: orient(slices[0].h), hotfixes: ['px_scaling'], compress: true });
  const scale = a4 ? pdf.internal.pageSize.getWidth() / c.width : 1;
  const part = document.createElement('canvas');
  part.width = c.width;
  const ctx = part.getContext('2d');
  slices.forEach((s, i) => {
    if (i > 0) { if (a4) pdf.addPage(); else pdf.addPage([c.width, s.h], orient(s.h)); }
    part.height = s.h;
    ctx.drawImage(c, 0, s.y, c.width, s.h, 0, 0, c.width, s.h);
    pdf.addImage(part.toDataURL('image/jpeg', settings.quality / 100), 'JPEG', 0, 0, c.width * scale, s.h * scale);
  });
  save(pdf.output('blob'), fileName(record.title, new Date(record.createdAt), 'pdf'));
}));

$('copyBtn').addEventListener('click', () => busy($('copyBtn'), async (label) => {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': finalPng() })]);
  } catch (_) {
    throw new Error('Could not copy this image. Very long screenshots can be too big for the clipboard; download it instead.');
  }
  label.textContent = 'Copied';
  setTimeout(() => { label.textContent = 'Copy'; }, 1500);
}));

function paintFormat() {
  $('formatSel').value = settings.format;
  $('downloadLabel').textContent = `Download ${FORMATS[settings.format].label}`;
}

$('formatSel').addEventListener('change', async () => {
  const { settings: saved } = await chrome.storage.local.get('settings');
  settings = cleanSettings({ ...saved, format: $('formatSel').value });
  await chrome.storage.local.set({ settings });
  paintFormat();
});

// ---------- editor ----------
// Shapes are kept in image pixels and shown as SVG over the image, so editing
// stays light even on a very long screenshot. They are drawn into the pixels
// only when exporting.
const SVG = 'http://www.w3.org/2000/svg';
const LINE = [3, 6, 11];
const TEXT = [18, 28, 44];
let tool = 'view';
let color = '#dc2626';
let draft = null; // shape being drawn
let start = null;
let drewAt = 0; // the click that ends a drag must not toggle the zoom
const justDrew = () => performance.now() - drewAt < 300;

const unit = () => record.width / Math.max(1, record.clip ? record.clip.w : record.width); // image px per CSS px
const sizeOf = (table) => Math.max(1, Math.round(table[Number($('sizeSel').value)] * unit()));

function node(tag, attrs, text) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

function shapeNodes(s) {
  const line = { stroke: s.color, 'stroke-width': s.size, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  const box = { x: s.x, y: s.y, width: s.w, height: s.h };
  switch (s.type) {
    case 'box': return [node('rect', { ...box, ...line })];
    case 'highlight': return [node('rect', { ...box, fill: s.color, opacity: 0.35 })];
    case 'redact': return [node('rect', { ...box, fill: '#000' })];
    case 'pen': return [node('polyline', { points: s.points.map((p) => p.join(',')).join(' '), ...line })];
    case 'text': return [node('text', { x: s.x, y: s.y, fill: s.color, style: `font:${FONT.replace('{}', s.size)}` }, s.text)];
    case 'arrow': {
      const h = arrowHead(s);
      return [
        node('line', { x1: s.x1, y1: s.y1, x2: h.end[0], y2: h.end[1], ...line }),
        node('polygon', { points: h.points.map((p) => p.join(',')).join(' '), fill: s.color }),
      ];
    }
    default: return [];
  }
}

function paintEdits() {
  const svg = $('overlay');
  const { shapes, crop } = edits.state;
  const w = record.width;
  const h = record.height;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.textContent = '';
  for (const s of draft && draft.type !== 'crop' ? [...shapes, draft] : shapes) svg.append(...shapeNodes(s));
  const c = draft && draft.type === 'crop' ? draft : crop;
  if (c) {
    svg.append(
      node('path', { d: `M0 0H${w}V${h}H0ZM${c.x} ${c.y}V${c.y + c.h}H${c.x + c.w}V${c.y}Z`, fill: '#0f172a', opacity: 0.6 }),
      node('rect', { x: c.x, y: c.y, width: c.w, height: c.h, fill: 'none', stroke: '#6366f1', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }),
    );
  }
  $('undoBtn').disabled = !edits.canUndo;
  $('redoBtn').disabled = !edits.canRedo;
  $('resetBtn').disabled = !hasEdits(edits.state);
  const size = crop || record;
  $('meta').textContent = `${crop ? crop.w : size.width} × ${crop ? crop.h : size.height} px${crop ? ' after cropping' : ''} · ${(image.size / 1048576).toFixed(1)} MB as captured · In View, click the image to switch between fit-to-width and full size.`;
}

let saving = Promise.resolve();
function commit() {
  paintEdits();
  record = { ...record, edits: edits.state };
  const rec = record;
  saving = saving.then(() => putCapture(rec)).catch((e) => notice(`Your edits could not be saved to History: ${e.message || e}`, 'error'));
}

function change(patch) {
  edits.push({ ...edits.state, ...patch });
  commit();
}
const addShape = (s) => change({ shapes: [...edits.state.shapes, s] });

function setTool(name) {
  closeText(true);
  tool = name;
  $('stage').dataset.tool = name;
  for (const b of document.querySelectorAll('[data-tool].tool')) b.setAttribute('aria-pressed', String(b.dataset.tool === name));
}

for (const b of document.querySelectorAll('[data-tool].tool')) b.addEventListener('click', () => setTool(b.dataset.tool));
for (const b of document.querySelectorAll('.swatch')) {
  b.addEventListener('click', () => {
    color = b.dataset.color;
    for (const o of document.querySelectorAll('.swatch')) o.setAttribute('aria-pressed', String(o === b));
  });
}
const undo = () => { edits.undo(); commit(); };
const redo = () => { edits.redo(); commit(); };
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('resetBtn').addEventListener('click', () => { edits.push(EMPTY); commit(); });

// Mouse position in image pixels.
function at(e) {
  const r = $('shot').getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * record.width, y: ((e.clientY - r.top) / r.height) * record.height };
}

function draw(p) {
  if (['box', 'highlight', 'redact', 'crop'].includes(tool)) {
    draft = { type: tool, ...rectFrom(start, p, record.width, record.height), color, size: sizeOf(LINE) };
  } else if (tool === 'arrow') {
    draft = { type: 'arrow', x1: start.x, y1: start.y, x2: p.x, y2: p.y, color, size: sizeOf(LINE) };
  } else if (tool === 'pen') {
    draft = { type: 'pen', points: [...(draft ? draft.points : [[start.x, start.y]]), [p.x, p.y]], color, size: sizeOf(LINE) };
  }
  paintEdits();
}

// ---------- text tool ----------
let textAt = null;
function openText(p) {
  const t = $('textInput');
  textAt = p;
  t.value = '';
  t.style.left = `${(p.x / record.width) * 100}%`;
  t.style.top = `${(p.y / record.height) * 100}%`;
  t.classList.remove('hidden');
  t.focus();
}
function closeText(keep) {
  const t = $('textInput');
  if (!textAt) return;
  const p = textAt;
  const text = t.value.trim();
  textAt = null;
  t.classList.add('hidden');
  const size = sizeOf(TEXT);
  if (keep && text) addShape({ type: 'text', x: p.x, y: p.y + size * 0.8, text, color, size });
}
$('textInput').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') closeText(true);
  if (e.key === 'Escape') closeText(false);
});
$('textInput').addEventListener('blur', () => closeText(true));

$('stage').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !record || !image || e.target === $('textInput') || tool === 'view') return;
  e.preventDefault();
  if (tool === 'text') {
    if (textAt) closeText(true);
    else openText(at(e));
    return;
  }
  $('stage').setPointerCapture(e.pointerId);
  start = at(e);
});
$('stage').addEventListener('pointermove', (e) => { if (start) draw(at(e)); });
$('stage').addEventListener('pointerup', (e) => {
  if (!start) return;
  draw(at(e));
  const d = draft;
  draft = start = null;
  drewAt = performance.now();
  const tiny = 4 * unit();
  const big = d && (d.type === 'pen' ? d.points.length > 2
    : d.type === 'arrow' ? Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > tiny
      : d.w > tiny && d.h > tiny);
  if (!big) { paintEdits(); return; }
  if (d.type === 'crop') {
    change({ crop: { x: d.x, y: d.y, w: d.w, h: d.h } });
    setTool('view');
  } else {
    addShape(d);
  }
});
$('stage').addEventListener('pointercancel', () => { if (start) { draft = start = null; paintEdits(); } });

document.addEventListener('keydown', (e) => {
  if (!record || !image) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
  } else if (e.key === 'Escape') {
    if (start) { draft = start = null; paintEdits(); } else setTool('view');
  }
});

$('stage').addEventListener('click', () => {
  if (tool !== 'view' || justDrew()) return;
  const s = $('stage');
  const full = s.classList.contains('fit');
  s.classList.toggle('fit', !full);
  s.classList.toggle('full', full);
});

async function main() {
  const { settings: saved } = await chrome.storage.local.get('settings');
  settings = cleanSettings(saved);
  paintFormat();

  const id = new URLSearchParams(location.search).get('id');
  record = id ? await getCapture(id) : null;
  if (!record || (!record.image && !record.frames)) {
    $('loader').classList.add('hidden');
    notice('This screenshot is no longer stored. Only the 10 most recent screenshots are kept; capture the page again.', 'error');
    return;
  }

  document.title = `Screenshot: ${record.title || record.url}`;
  $('pageTitle').textContent = record.title || 'Untitled page';
  $('pageUrl').textContent = record.url;
  $('pageUrl').href = record.url;

  if (record.image) {
    image = record.image;
  } else {
    const { canvas, scaled } = await stitch(record);
    image = await toBlob(canvas, 'image/png');
    record = { ...record, image, thumb: await makeThumb(canvas), frames: null, width: canvas.width, height: canvas.height, scaled };
    await putCapture(record);
  }

  const warnings = [];
  if (record.scaled) warnings.push('This page is very long, so the image was scaled down to fit the largest size Chrome can draw.');
  if (record.truncated) warnings.push('The page kept growing as it scrolled (an endless feed), so the capture stopped at the screen limit. You can raise the limit in Settings.');
  if (record.stopped) warnings.push('You stopped this capture, so it ends where it had got to.');
  if (warnings.length) notice(warnings.join(' '));

  $('shot').src = URL.createObjectURL(image);
  await $('shot').decode().catch(() => {});
  $('loader').classList.add('hidden');
  $('stage').style.setProperty('--w', `${record.width}px`);
  $('frame').classList.remove('hidden');
  $('toolbar').classList.remove('hidden');
  $('meta').classList.remove('hidden');
  if (record.edits) edits = createHistory(record.edits);
  paintEdits();
  for (const b of ['downloadBtn', 'downloadPdfBtn', 'copyBtn']) $(b).disabled = false;
  document.body.dataset.ready = '1';
}

main().catch((e) => {
  $('loader').classList.add('hidden');
  notice(`Could not build the screenshot: ${e.message || e}`, 'error');
  document.body.dataset.ready = 'error';
});
