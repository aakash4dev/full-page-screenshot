// Pure helpers shared by the service worker, the review page and the tests.
// No chrome.* or DOM access in this file.

// Chrome refuses canvases taller or wider than this, or with more pixels than
// MAX_CANVAS_AREA: drawing into one silently produces a blank image.
export const MAX_CANVAS_SIDE = 32767;
export const MAX_CANVAS_AREA = 268435456;

// Stop after this many screens, so an endless feed can't capture forever.
// The user can raise it in Settings.
export const SCREEN_LIMITS = [60, 150, 300];

export const MODES = ['full', 'visible', 'area'];
export const FORMATS = {
  png: { mime: 'image/png', label: 'PNG' },
  jpg: { mime: 'image/jpeg', label: 'JPG' },
  webp: { mime: 'image/webp', label: 'WebP' },
};

// The WebP format can't hold more than this on a side.
export const MAX_WEBP_SIDE = 16383;

export const DEFAULT_SETTINGS = { format: 'png', quality: 92, delay: 0, lazy: true, maxScreens: 60, pdf: 'long' };

// Saved settings merged over the defaults, with anything unusable dropped.
export function cleanSettings(saved) {
  const s = { ...DEFAULT_SETTINGS, ...(saved || {}) };
  const num = (v, lo, hi, dflt) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : dflt);
  return {
    format: Object.hasOwn(FORMATS, s.format) ? s.format : DEFAULT_SETTINGS.format,
    quality: num(s.quality, 40, 100, DEFAULT_SETTINGS.quality),
    delay: num(s.delay, 0, 5, 0),
    lazy: s.lazy !== false,
    maxScreens: SCREEN_LIMITS.includes(Number(s.maxScreens)) ? Number(s.maxScreens) : DEFAULT_SETTINGS.maxScreens,
    pdf: s.pdf === 'a4' ? 'a4' : 'long',
  };
}

// WebP falls back to PNG when the image is too big for the format.
export function usableFormat(format, width, height) {
  return format === 'webp' && Math.max(width, height) > MAX_WEBP_SIDE ? 'png' : format;
}

// Chrome allows two captureVisibleTab calls per second per extension.
export const MIN_CAPTURE_INTERVAL_MS = 550;

// A PDF page can be at most 200 inches (14400 pt) on a side.
export const MAX_PDF_SIDE_PT = 14400;

// Pages Chrome never lets an extension read or capture.
export function isCapturableUrl(url) {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (!['http:', 'https:', 'file:'].includes(u.protocol)) return false;
  if (u.hostname === 'chromewebstore.google.com') return false;
  if (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return false;
  return true;
}

// Where to scroll next. Returns null when the last screen is captured.
// The final screen is pulled back so it ends exactly at the bottom; the
// stitcher draws every screen at its real offset, so the overlap is not
// duplicated.
export function nextScrollTop(current, viewportHeight, scrollHeight) {
  const max = Math.max(0, scrollHeight - viewportHeight);
  if (current >= max) return null;
  return Math.min(current + viewportHeight, max);
}

// How much to shrink the stitched image so the canvas stays within Chrome's
// limits. 1 means full resolution.
export function outputScale(width, height) {
  if (width <= 0 || height <= 0) return 1;
  const bySide = Math.min(MAX_CANVAS_SIDE / width, MAX_CANVAS_SIDE / height);
  const byArea = Math.sqrt(MAX_CANVAS_AREA / (width * height));
  return Math.min(1, bySide, byArea);
}

// Split an image of the given pixel height into PDF pages. One page when it
// fits, otherwise the fewest pages of equal height that do.
export function pdfPageSlices(width, height, maxPageHeight) {
  const limit = maxPageHeight || Math.round(MAX_PDF_SIDE_PT / 0.75); // px at 96 dpi
  const pages = Math.max(1, Math.ceil(height / limit));
  const each = Math.ceil(height / pages);
  const out = [];
  for (let y = 0; y < height; y += each) out.push({ y, h: Math.min(each, height - y) });
  return out;
}

// Split an image into A4 pages, each as wide as the image.
export function a4PageSlices(width, height) {
  const each = Math.max(1, Math.floor((width * 297) / 210));
  const out = [];
  for (let y = 0; y < height; y += each) out.push({ y, h: Math.min(each, height - y) });
  return out;
}

// "My page: title?" captured at 2026-12-16 10:05:03 -> my-page-title-2026-12-16-100503.png
export function fileName(title, date, ext) {
  const base = String(title || 'screenshot')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'screenshot';
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${base}-${stamp}.${ext}`;
}
