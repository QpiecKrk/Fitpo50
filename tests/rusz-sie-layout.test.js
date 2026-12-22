'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { withChromium } = require('../scripts/lib/playwright-lifecycle');

const root = path.resolve(__dirname, '..');

for (const category of ['ruch', 'jedzenie', 'zdrowie', 'ciekawe']) {
test(`Kategoria ${category}: karuzela nie rozszerza układu i pozostaje sprawna`, { timeout: 60000 }, async () => {
  await withChromium(chromium, async (browser) => {
    for (const siteRoot of [root, path.join(root, '_site')]) {
      for (const width of [1280, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 720 } });
        let releaseApp;
        const appGate = new Promise((resolve) => { releaseApp = resolve; });
        try {
          await page.route('**/*', async (route) => {
            const url = new URL(route.request().url());
            if (url.hostname !== 'fitpo50.test') return route.abort();
            const file = path.resolve(siteRoot, `.${decodeURIComponent(url.pathname)}`);
            if (!file.startsWith(`${siteRoot}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
            if (url.pathname === '/dist/app.js') await appGate;
            const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.avif': 'image/avif', '.webp': 'image/webp', '.png': 'image/png' };
            return route.fulfill({ status: 200, contentType: mime[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
          });
          const filename = category === 'ruch' ? 'rusz-sie' : category;
          await page.goto(`http://fitpo50.test/${filename}.html`, { waitUntil: 'commit' });
          await page.waitForSelector(`[data-carousel-nav="${category}"]`, { state: 'attached' });
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const before = await page.evaluate(() => ({
            main: document.querySelector('main').getBoundingClientRect().width,
            section: document.querySelector('.subpage-content').getBoundingClientRect().width,
          }));
          assert.ok(before.section <= before.main + 1, `${siteRoot} ${category} ${width}px: dział rozszerza się przed uruchomieniem karuzeli (${before.section} > ${before.main})`);
          releaseApp();
          await page.waitForLoadState('load');
          const after = await page.evaluate(() => document.querySelector('.subpage-content').getBoundingClientRect().width);
          assert.ok(Math.abs(after - before.section) <= 1, `${siteRoot} ${width}px: szerokość zmieniła się po uruchomieniu karuzeli`);
          const indicator = page.locator(`[data-carousel-nav="${category}"] [data-carousel-indicator]`);
          await assert.doesNotReject(() => indicator.waitFor({ state: 'visible' }));
          assert.match(await indicator.textContent(), /Strona 1 z [2-9]/);
          await page.locator(`[data-carousel-nav="${category}"] [data-carousel-next]`).click();
          assert.match(await indicator.textContent(), /Strona 2 z /);
        } finally {
          releaseApp();
          await page.close();
        }
      }
    }
  }, { timeoutMs: 55000, label: `Stabilność karuzeli ${category}` });
});
}
