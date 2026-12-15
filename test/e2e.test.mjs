// End-to-end test: loads the built extension into a real Chrome, captures
// test pages and checks the stitched image pixel by pixel.
//
//   npm run test:e2e          (uses /usr/bin/google-chrome, or set CHROME_PATH)
//
// The extension normally gets access to a tab when you click its icon
// (activeTab). A test can't click the toolbar, so it loads a copy of dist/
// that also has host access to every site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import puppeteer from 'puppeteer-core';

const BANDS = 30; // 100 px each
const band = (i) => [(i * 37) % 256, (i * 91 + 40) % 256, (i * 53 + 90) % 256];
const css = ([r, g, b]) => `rgb(${r},${g},${b})`;
const bandsHtml = Array.from({ length: BANDS }, (_, i) => `<div style="height:100px;background:${css(band(i))}"></div>`).join('');

const PAGES = {
  '/long': `<!doctype html><html><head><title>Long page</title><style>body{margin:0}</style></head><body>
    <header style="position:fixed;top:0;left:0;right:0;height:50px;background:rgb(255,0,0);z-index:9"></header>
    ${bandsHtml}
    <div style="position:fixed;bottom:0;left:0;right:0;height:40px;background:rgb(0,0,255);z-index:9"></div>
  </body></html>`,
  '/inner': `<!doctype html><html><head><title>Inner scroller</title><style>html,body{margin:0;height:100%;overflow:hidden}</style></head><body>
    <div id="scroller" style="position:absolute;top:60px;left:0;right:0;bottom:0;overflow:auto">${bandsHtml}</div>
    <div style="position:absolute;top:0;left:0;right:0;height:60px;background:rgb(255,0,0)"></div>
  </body></html>`,
};

let server, base, browser, extDir;

test.before(async () => {
  server = http.createServer((req, res) => {
    const body = PAGES[req.url];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body || 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  extDir = mkdtempSync(join(tmpdir(), 'fps-e2e-'));
  cpSync(new URL('../dist', import.meta.url), extDir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['<all_urls>'];
  writeFileSync(join(extDir, 'manifest.json'), JSON.stringify(manifest));

  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    headless: true,
    pipe: true,
    enableExtensions: [extDir],
    defaultViewport: null,
    args: ['--window-size=1000,700', '--no-first-run', '--no-default-browser-check'],
  });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) server.close();
  if (extDir) rmSync(extDir, { recursive: true, force: true });
});

async function worker() {
  const t = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'));
  return t.worker();
}

// Capture the page in `page` and return the review page once it is ready.
async function capture(page) {
  await page.bringToFront();
  const sw = await worker();
  const url = page.url();
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);
  const reviewTarget = browser.waitForTarget((t) => t.url().includes('/review.html?id='), { timeout: 60000 });
  const res = await sw.evaluate((id) => globalThis.fps.startCapture(id), tabId);
  assert.equal(res.started, true);
  const review = await (await reviewTarget).page();
  await review.waitForSelector('body[data-ready]', { timeout: 60000 });
  assert.equal(await review.evaluate(() => document.body.dataset.ready), '1', await review.evaluate(() => document.getElementById('notice').textContent));
  return review;
}

// Read the stitched image's size and the colour at given CSS-pixel rows.
async function sample(review, ys, x = 300) {
  return review.evaluate(async (ys, x) => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = window.devicePixelRatio;
    return {
      width: c.width,
      height: c.height,
      px,
      at: ys.map((y) => [...ctx.getImageData(Math.round(x * px), Math.round(y * px), 1, 1).data.slice(0, 3)]),
    };
  }, ys, x);
}

const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);

test('stitches a long page with no repeated header, gaps or overlap', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/long`);
  await page.evaluate(() => window.scrollTo(0, 400));

  for (let round = 1; round <= 2; round++) { // twice: a second capture on the same tab must work too
    const review = await capture(page);
    const ys = [25, 75, ...Array.from({ length: BANDS - 1 }, (_, i) => (i + 1) * 100 + 55), 2990];
    const s = await sample(review, ys);
    assert.equal(s.height, Math.round(BANDS * 100 * s.px), 'image is exactly as tall as the page');
    assert.ok(near(s.at[0], [255, 0, 0]), 'the fixed header is kept at the top');
    assert.ok(near(s.at[1], band(0)), 'below the header is the first band');
    ys.slice(2).forEach((y, i) => {
      const want = band(Math.floor(y / 100));
      assert.ok(near(s.at[i + 2], want), `round ${round}: y=${y} is ${s.at[i + 2]}, wanted ${want} (no repeated header or cookie bar)`);
    });
    await review.close();
  }

  // The page is left as it was.
  const after = await page.evaluate(() => ({ y: window.scrollY, style: !!document.getElementById('__fps-style'), marked: document.querySelectorAll('[data-fps-fixed]').length }));
  assert.deepEqual(after, { y: 400, style: false, marked: 0 });
  await page.close();
});

test('captures an app that scrolls an inner element instead of the page', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/inner`);
  const review = await capture(page);
  const ys = Array.from({ length: BANDS }, (_, i) => i * 100 + 50);
  const s = await sample(review, ys);
  assert.equal(s.height, Math.round(BANDS * 100 * s.px), 'image is as tall as the scrolled content');
  ys.forEach((y, i) => assert.ok(near(s.at[i], band(i)), `y=${y} is ${s.at[i]}, wanted ${band(i)}`));
  await review.close();
  await page.close();
});

test('refuses browser pages with a clear message', async () => {
  const page = await browser.newPage();
  await page.goto('chrome://version');
  const sw = await worker();
  await page.bringToFront();
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
  const err = await sw.evaluate((id) => globalThis.fps.startCapture(id).then(() => 'started', (e) => e.message), tabId);
  assert.match(err, /doesn't let extensions capture this page/);
  await page.close();
});
