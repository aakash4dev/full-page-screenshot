import test from 'node:test';
import assert from 'node:assert/strict';
import { isCapturableUrl, nextScrollTop, outputScale, pdfPageSlices, fileName, a4PageSlices, cleanSettings, usableFormat, DEFAULT_SETTINGS, MAX_CANVAS_SIDE, MAX_CANVAS_AREA } from '../src/lib/plan.js';
import { EMPTY, rectFrom, arrowHead, hasEdits, createHistory } from '../src/lib/edits.js';

test('only normal web pages and files can be captured', () => {
  assert.ok(isCapturableUrl('https://example.com/a'));
  assert.ok(isCapturableUrl('http://localhost:3000'));
  assert.ok(isCapturableUrl('file:///home/me/page.html'));
  assert.ok(!isCapturableUrl('chrome://settings'));
  assert.ok(!isCapturableUrl('chrome-extension://abc/popup.html'));
  assert.ok(!isCapturableUrl('https://chromewebstore.google.com/detail/x'));
  assert.ok(!isCapturableUrl('https://chrome.google.com/webstore/devconsole'));
  assert.ok(!isCapturableUrl(''));
  assert.ok(!isCapturableUrl(undefined));
});

test('scroll plan covers the page once, ending exactly at the bottom', () => {
  const plan = (vh, total) => {
    const out = [0];
    for (let y = 0, n; (n = nextScrollTop(y, vh, total)) !== null; y = n) out.push(n);
    return out;
  };
  assert.deepEqual(plan(800, 800), [0], 'a page that fits is one screen');
  assert.deepEqual(plan(800, 500), [0]);
  assert.deepEqual(plan(800, 1600), [0, 800]);
  assert.deepEqual(plan(800, 2000), [0, 800, 1200], 'the last screen is pulled back, not past the end');
  // Every pixel row of the page is covered.
  for (const [vh, total] of [[700, 3000], [913, 10000], [1000, 1001]]) {
    const p = plan(vh, total);
    assert.equal(p.at(-1) + vh, total);
    for (let i = 1; i < p.length; i++) assert.ok(p[i] - p[i - 1] <= vh && p[i] > p[i - 1]);
  }
});

test('output is scaled down only past Chrome canvas limits', () => {
  assert.equal(outputScale(1920, 20000), 1);
  const s = outputScale(2560, 60000);
  assert.ok(s < 1);
  assert.ok(60000 * s <= MAX_CANVAS_SIDE);
  const a = outputScale(20000, 30000);
  assert.ok(20000 * a * 30000 * a <= MAX_CANVAS_AREA + 1);
});

test('PDF pages: one when it fits, otherwise equal pages under the limit', () => {
  assert.deepEqual(pdfPageSlices(1000, 5000), [{ y: 0, h: 5000 }]);
  const pages = pdfPageSlices(1000, 50000);
  assert.equal(pages.length, 3);
  assert.equal(pages.reduce((n, p) => n + p.h, 0), 50000);
  assert.ok(pages.every((p) => p.h <= 19200));
  assert.equal(pages[1].y, pages[0].h);
});

test('file names are safe and dated', () => {
  const d = new Date(2026, 11, 16, 9, 5, 3);
  assert.equal(fileName('My Page: Título?', d, 'png'), 'my-page-titulo-2026-12-16-090503.png');
  assert.equal(fileName('', d, 'pdf'), 'screenshot-2026-12-16-090503.pdf');
  assert.equal(fileName('日本語', d, 'jpg'), 'screenshot-2026-12-16-090503.jpg');
});

test('A4 pages keep the paper shape and cover the image once', () => {
  const pages = a4PageSlices(2100, 7000);
  assert.deepEqual(pages, [{ y: 0, h: 2970 }, { y: 2970, h: 2970 }, { y: 5940, h: 1060 }]);
  assert.equal(a4PageSlices(1000, 500).length, 1);
});

test('settings from older versions and bad values are cleaned', () => {
  assert.deepEqual(cleanSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(cleanSettings({ format: 'jpg', delay: 3 }), { ...DEFAULT_SETTINGS, format: 'jpg', delay: 3 });
  assert.deepEqual(cleanSettings({ format: 'toString', quality: 'x', delay: 99, maxScreens: 7, pdf: 1 }), { ...DEFAULT_SETTINGS, delay: 5 });
  assert.equal(cleanSettings({ maxScreens: '300' }).maxScreens, 300);
});

test('images too long for WebP are saved as PNG', () => {
  assert.equal(usableFormat('webp', 1000, 16383), 'webp');
  assert.equal(usableFormat('webp', 1000, 16384), 'png');
  assert.equal(usableFormat('jpg', 1000, 30000), 'jpg');
});

test('rectangles work in any drag direction and stay inside the image', () => {
  assert.deepEqual(rectFrom({ x: 50, y: 60 }, { x: 10, y: 20 }, 100, 100), { x: 10, y: 20, w: 40, h: 40 });
  assert.deepEqual(rectFrom({ x: -5, y: 90 }, { x: 40, y: 200 }, 100, 100), { x: 0, y: 90, w: 40, h: 10 });
});

test('an arrow points at where the drag ended', () => {
  const h = arrowHead({ x1: 0, y1: 0, x2: 100, y2: 0, size: 4 });
  assert.deepEqual(h.points[0], [100, 0]);
  assert.ok(h.end[0] < 100 && Math.abs(h.end[1]) < 1e-9);
});

test('undo and redo', () => {
  const h = createHistory();
  const a = { shapes: [{ type: 'box' }], crop: null };
  h.push(a);
  assert.ok(hasEdits(h.state));
  h.undo();
  assert.equal(h.state, EMPTY);
  assert.ok(h.canRedo && !h.canUndo);
  h.redo();
  assert.equal(h.state, a);
  h.undo();
  h.push({ shapes: [], crop: { x: 0, y: 0, w: 1, h: 1 } });
  assert.ok(!h.canRedo, 'a new edit drops what was undone');
});
