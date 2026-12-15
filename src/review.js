import { getCapture, putCapture } from './lib/db.js';
import { outputScale, pdfPageSlices, fileName } from './lib/plan.js';

const $ = (id) => document.getElementById(id);
let record = null;
let image = null; // stitched PNG Blob
let settings = { format: 'png' };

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
  const bitmaps = await Promise.all(rec.frames.map((f) => createImageBitmap(f.blob)));
  const px = bitmaps[0].width / rec.viewport.w; // device pixels per CSS pixel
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
    const b = bitmaps[i];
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

async function canvasFromImage() {
  const bmp = await createImageBitmap(image);
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close();
  return c;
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
  if (settings.format === 'jpg') {
    const c = await canvasFromImage();
    // JPEG has no transparency: paint a white background first.
    const flat = document.createElement('canvas');
    flat.width = c.width;
    flat.height = c.height;
    const ctx = flat.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(c, 0, 0);
    save(await toBlob(flat, 'image/jpeg', 0.92), fileName(record.title, when, 'jpg'));
  } else {
    save(image, fileName(record.title, when, 'png'));
  }
}));

$('downloadPdfBtn').addEventListener('click', () => busy($('downloadPdfBtn'), async () => {
  const { jsPDF } = window.jspdf;
  const c = await canvasFromImage();
  const slices = pdfPageSlices(c.width, c.height);
  const orient = (h) => (c.width > h ? 'landscape' : 'portrait');
  const pdf = new jsPDF({ unit: 'px', format: [c.width, slices[0].h], orientation: orient(slices[0].h), hotfixes: ['px_scaling'], compress: true });
  const part = document.createElement('canvas');
  part.width = c.width;
  const ctx = part.getContext('2d');
  slices.forEach((s, i) => {
    if (i > 0) pdf.addPage([c.width, s.h], orient(s.h));
    part.height = s.h;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, part.width, part.height);
    ctx.drawImage(c, 0, s.y, c.width, s.h, 0, 0, c.width, s.h);
    pdf.addImage(part.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, c.width, s.h);
  });
  pdf.save(fileName(record.title, new Date(record.createdAt), 'pdf'));
}));

$('copyBtn').addEventListener('click', () => busy($('copyBtn'), async (label) => {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
  } catch (_) {
    throw new Error('Could not copy this image. Very long screenshots can be too big for the clipboard; download it instead.');
  }
  label.textContent = 'Copied';
  setTimeout(() => { label.textContent = 'Copy'; }, 1500);
}));

$('shot').addEventListener('click', () => {
  const s = $('shot');
  const full = s.classList.contains('fit');
  s.classList.toggle('fit', !full);
  s.classList.toggle('full', full);
});

async function main() {
  const { settings: saved } = await chrome.storage.local.get('settings');
  settings = { ...settings, ...(saved || {}) };
  $('downloadLabel').textContent = `Download ${settings.format === 'jpg' ? 'JPG' : 'PNG'}`;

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
  if (record.truncated) warnings.push('The page kept growing as it scrolled (an endless feed), so the capture stopped after 60 screens.');
  if (warnings.length) notice(warnings.join(' '));

  $('shot').src = URL.createObjectURL(image);
  await $('shot').decode().catch(() => {});
  $('loader').classList.add('hidden');
  $('frame').classList.remove('hidden');
  $('meta').classList.remove('hidden');
  $('meta').textContent = `${record.width} × ${record.height} px · ${(image.size / 1048576).toFixed(1)} MB · Click the image to switch between fit-to-width and full size.`;
  for (const b of ['downloadBtn', 'downloadPdfBtn', 'copyBtn']) $(b).disabled = false;
  document.body.dataset.ready = '1';
}

main().catch((e) => {
  $('loader').classList.add('hidden');
  notice(`Could not build the screenshot: ${e.message || e}`, 'error');
  document.body.dataset.ready = 'error';
});
