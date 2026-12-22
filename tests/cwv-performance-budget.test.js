const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { withChromium } = require('../scripts/lib/playwright-lifecycle');

const {
  installPerformanceObservers,
  measurePage,
} = require('../scripts/cwv-performance-budget');

test('CWV observers are installed once across multiple page measurements', async () => {
  const calls = {
    addInitScript: 0,
    goto: 0,
    evaluate: 0,
  };
  const page = {
    async addInitScript() {
      calls.addInitScript += 1;
    },
    async goto() {
      calls.goto += 1;
    },
    async evaluate() {
      calls.evaluate += 1;
      return { lcp: 100, cls: 0, tbt: 0 };
    },
    async waitForTimeout() {},
  };

  await installPerformanceObservers(page);
  await measurePage(page, 'http://127.0.0.1:3000/index.html');
  await measurePage(page, 'http://127.0.0.1:3000/porady.html');

  assert.equal(calls.addInitScript, 1);
  assert.equal(calls.goto, 2);
  assert.equal(calls.evaluate, 4);
});

test('CWV uwzględnia przesunięcie przed load i rozpoczyna nowy pomiar na kolejnej stronie', { timeout: 30000 }, async () => {
  await withChromium(chromium, async (browser) => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'fitpo50.test') return route.abort();
      if (url.pathname === '/slow.svg') {
        await new Promise((resolve) => setTimeout(resolve, 800));
        return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' });
      }
      const shift = url.pathname === '/shift';
      const html = shift
        ? '<!doctype html><style>body{margin:0}#spacer{height:0}#content{height:400px;background:blue}</style><div id="spacer"></div><div id="content"></div><img src="/slow.svg" width="1" height="1"><script>setTimeout(()=>{document.querySelector("#spacer").style.height="200px"},100);setTimeout(()=>{const end=performance.now()+160;while(performance.now()<end){}},250)</script>'
        : '<!doctype html><div>Bez przesunięcia</div>';
      return route.fulfill({ contentType: 'text/html', body: html });
    });
    await installPerformanceObservers(page);
    const shifted = await measurePage(page, 'http://fitpo50.test/shift');
    const stable = await measurePage(page, 'http://fitpo50.test/stable');
    assert.ok(shifted.cls > 0.1, `Brak wykrycia przesunięcia przed load: ${shifted.cls}`);
    assert.ok(shifted.tbt >= 100, `Brak wykrycia długiego zadania przed load: ${shifted.tbt}`);
    assert.equal(stable.cls, 0, 'Wynik poprzedniej strony nie może przechodzić na następną');
    await page.close();
  }, { timeoutMs: 25000, label: 'Pomiar CWV przed load' });
});
