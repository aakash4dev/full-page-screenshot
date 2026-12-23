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
  // A band only gets its colour once it has scrolled into view, a moment later.
  '/lazy': `<!doctype html><html><head><title>Lazy page</title><style>body{margin:0}</style></head><body>
    ${Array.from({ length: BANDS }, () => '<div class="b" style="height:100px;background:#fff"></div>').join('')}
    <script>
      const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) setTimeout(() => { e.target.style.background = 'rgb(0,128,0)'; }, 500); }));
      document.querySelectorAll('.b').forEach((b) => io.observe(b));
    </script></body></html>`,
  '/endless': `<!doctype html><html><head><title>Endless</title><style>body{margin:0}</style></head><body><div style="height:3000px"></div>
    <script>addEventListener('scroll', () => { const d = document.createElement('div'); d.style.height = '2000px'; document.body.append(d); });</script></body></html>`,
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
async function capture(page, mode = 'full', during = async () => {}) {
  await page.bringToFront();
  const sw = await worker();
  const url = page.url();
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);
  const reviewTarget = browser.waitForTarget((t) => t.url().includes('/review.html?id='), { timeout: 60000 });
  const res = await sw.evaluate((id, m) => globalThis.fps.startCapture(id, m), tabId, mode);
  assert.equal(res.started, true);
  await during(sw, tabId);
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

test('waits for content that loads on scroll', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/lazy`);
  const review = await capture(page);
  const ys = Array.from({ length: BANDS }, (_, i) => i * 100 + 50);
  const s = await sample(review, ys);
  ys.forEach((y, i) => assert.ok(near(s.at[i], [0, 128, 0]), `y=${y} is ${s.at[i]}, still not loaded`));
  await review.close();
  await page.close();
});

test('Stop keeps what an endless page has shown so far', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/endless`);
  const review = await capture(page, 'full', async (sw, tabId) => {
    await new Promise((r) => setTimeout(r, 1200));
    await sw.evaluate((id) => globalThis.fps.stopCapture(id), tabId);
  });
  assert.match(await review.$eval('#notice', (n) => n.textContent), /You stopped this capture/);
  await review.close();
  await page.close();
});

test('captures the visible part, header included', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/long`);
  await page.evaluate(() => window.scrollTo(0, 400));
  const vh = await page.evaluate(() => innerHeight);
  const review = await capture(page, 'visible');
  const s = await sample(review, [25, 155, vh - 20]);
  assert.equal(s.height, Math.round(vh * s.px));
  assert.ok(near(s.at[0], [255, 0, 0]));
  assert.ok(near(s.at[1], band(5)));
  assert.ok(near(s.at[2], [0, 0, 255]));
  assert.equal(await page.evaluate(() => scrollY), 400, 'the page did not move');
  await review.close();
  await page.close();
});

const drag = async (page, x1, y1, x2, y2) => {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 3 });
  await page.mouse.move(x2, y2, { steps: 3 });
  await page.mouse.up();
};

// Click a review page button and return the file it saves.
async function download(review, button) {
  await review.evaluate(() => {
    window.__saved = null;
    HTMLAnchorElement.prototype.click = function () { window.__saved = { name: this.download, href: this.href }; };
  });
  await review.click(button);
  await review.waitForFunction(() => window.__saved, { timeout: 30000 });
  return review.evaluate(async () => {
    const blob = await (await fetch(window.__saved.href)).blob();
    const out = { name: window.__saved.name, type: blob.type, size: blob.size };
    if (blob.type.startsWith('image/')) {
      const b = await createImageBitmap(blob);
      const c = new OffscreenCanvas(b.width, b.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(b, 0, 0);
      window.__px = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
      Object.assign(out, { width: b.width, height: b.height });
    } else {
      out.pages = ((await blob.text()).match(/\/Type \/Page\b/g) || []).length;
    }
    return out;
  });
}

test('captures a dragged area, then crops, redacts and exports it', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/long`);
  const review = await capture(page, 'area', async () => {
    await page.waitForSelector('#__fps-picker');
    await drag(page, 100, 100, 500, 400);
  });
  const s = await sample(review, [50, 150, 250], 200);
  assert.deepEqual([s.width, s.height], [400 * s.px, 300 * s.px]);
  assert.ok(near(s.at[0], band(1)) && near(s.at[1], band(2)) && near(s.at[2], band(3)), 'no selection overlay in the picture');
  assert.equal(await page.$('#__fps-picker'), null);

  await review.bringToFront();
  const box = await (await review.$('#shot')).boundingBox();
  const at = (x, y) => [box.x + (x / 400) * box.width, box.y + (y / 300) * box.height];
  const tool = (t) => review.click(`.tool[data-tool="${t}"]`);
  await tool('redact');
  await drag(review, ...at(100, 100), ...at(200, 200));
  await tool('arrow');
  await drag(review, ...at(20, 20), ...at(80, 80));
  await tool('text');
  await review.mouse.click(...at(220, 120));
  await review.keyboard.type('Hello');
  await review.keyboard.press('Enter');
  assert.equal(await review.$$eval('#overlay text', (n) => n.length), 1);
  await tool('crop');
  await drag(review, ...at(50, 50), ...at(350, 250));
  assert.equal(await review.$eval('#stage', (n) => n.className), 'fit', 'finishing a crop does not zoom');

  const png = await download(review, '#downloadBtn');
  assert.equal(png.type, 'image/png');
  assert.ok(Math.abs(png.width - 300 * s.px) <= 3 && Math.abs(png.height - 200 * s.px) <= 3, `${png.width}x${png.height}`);
  const px = (x, y) => review.evaluate((x, y) => window.__px(x, y), Math.round(x * s.px), Math.round(y * s.px));
  assert.ok(near(await px(100, 100), [0, 0, 0]), 'redacted pixels are gone from the file');
  assert.ok(near(await px(280, 100), band(2)), 'the rest is untouched');

  await review.select('#formatSel', 'webp');
  await review.waitForFunction(() => document.getElementById('downloadLabel').textContent === 'Download WebP');
  const webp = await download(review, '#downloadBtn');
  assert.equal(webp.type, 'image/webp');
  assert.match(webp.name, /\.webp$/);

  // Edits come back when the capture is opened again; undo still works.
  if (process.env.SHOTS) await review.screenshot({ path: `${process.env.SHOTS}/review.png` });
  await review.keyboard.down('Control'); await review.keyboard.press('z'); await review.keyboard.up('Control');
  await new Promise((r) => setTimeout(r, 300));
  await review.reload();
  await review.waitForSelector('body[data-ready="1"]');
  assert.equal(await review.$$eval('#overlay text, #overlay polygon, #overlay rect[fill="#000"]', (n) => n.length), 3);
  assert.doesNotMatch(await review.$eval('#meta', (n) => n.textContent), /after cropping/, 'the crop was undone');
  await review.close();
  await page.close();
});

test('Esc cancels picking an area', async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/long`);
  await page.bringToFront();
  const sw = await worker();
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, page.url());
  await sw.evaluate((id) => globalThis.fps.startCapture(id, 'area'), tabId);
  await page.waitForSelector('#__fps-picker');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('__fps-picker'));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(browser.targets().filter((t) => t.url().includes('/review.html')).length, 0);
  await page.close();
});

test('popup saves settings and A4 PDFs use them', async () => {
  const sw = await worker();
  const origin = await sw.evaluate(() => chrome.runtime.getURL(''));
  const popup = await browser.newPage();
  const errors = [];
  popup.on('pageerror', (e) => errors.push(e.message));
  await popup.setViewport({ width: 360, height: 560 });
  await popup.goto(`${origin}popup.html`);
  if (process.env.SHOTS) await popup.screenshot({ path: `${process.env.SHOTS}/popup-home.png` });
  await popup.click('[data-target="view-settings"]');
  await popup.select('#setting-pdf', 'a4');
  await popup.select('#setting-format', 'png');
  if (process.env.SHOTS) await popup.screenshot({ path: `${process.env.SHOTS}/popup-settings.png` });
  await popup.click('[data-target="view-history"]');
  await popup.waitForSelector('#history-list li');
  if (process.env.SHOTS) await popup.screenshot({ path: `${process.env.SHOTS}/popup-history.png` });
  const saved = await popup.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  assert.equal(saved.pdf, 'a4');
  assert.deepEqual(errors, []);
  await popup.close();

  const page = await browser.newPage();
  await page.goto(`${base}/long`);
  const review = await capture(page);
  const width = await review.$eval('#shot', (i) => i.naturalWidth);
  const height = await review.$eval('#shot', (i) => i.naturalHeight);
  const pdf = await download(review, '#downloadPdfBtn');
  assert.match(pdf.name, /\.pdf$/);
  assert.equal(pdf.pages, Math.ceil(height / Math.floor((width * 297) / 210)));
  await review.close();
  await page.close();
});
