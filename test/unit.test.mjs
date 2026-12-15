import test from 'node:test';
import assert from 'node:assert/strict';
import { isCapturableUrl, nextScrollTop, outputScale, pdfPageSlices, fileName, MAX_CANVAS_SIDE, MAX_CANVAS_AREA } from '../src/lib/plan.js';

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
