const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { minify } = require('terser');
const { withChromium } = require('../scripts/lib/playwright-lifecycle');
const { createManagedTempDir, disposeTempWorkspace } = require('../scripts/lib/temp-workspace');

const root = path.resolve(__dirname, '..');
const pages = ['index.html', 'o-mnie.html', 'polityka-prywatnosci.html', 'centrum-bialka-po-50.html', 'ferrytyna-norma-po-50.html', 'powrot-do-formy-po-50-kompletny-przewodnik.html'];

test('CMP: zgoda kontroluje Google i pojedynczy page_view', async () => {
  const dir = createManagedTempDir({ prefix: 'fitpo50-cmp-test-', type: 'cmp-test', projectRoot: root });
  try {
  const response = await fetch('https://www.googletagmanager.com/gtag/js?id=G-S21SKTVM7K', { signal: AbortSignal.timeout(30000) });
  assert.ok(response.ok, `Pobieranie gtag.js: HTTP ${response.status}`);
  const googleScript = Buffer.from(await response.arrayBuffer());
  assert.ok(googleScript.length > 1000, 'Pobrany gtag.js jest pusty lub niekompletny');
  process.env.FITPO50_GTAG_TEST_SCRIPT = path.join(dir, 'gtag.js');
  fs.writeFileSync(process.env.FITPO50_GTAG_TEST_SCRIPT, googleScript);
  const source = fs.readFileSync(path.join(root, 'dist/cmp.js'), 'utf8');
  const exported = fs.readFileSync(path.join(root, '_site/dist/cmp.js'), 'utf8');
  const expected = await minify(source, { compress: true, mangle: true });
  assert.equal(exported.trimEnd(), expected.code, 'Parytet zminimalizowanego CMP');
  await withChromium(chromium, async (browser) => {
    for (const file of pages) for (const scenario of ['brak', 'odrzucam', 'nowa', 'wczesniejsza', ...(file === 'index.html' ? ['tylko-analityka', 'tylko-marketing'] : [])]) {
      const context = await browser.newContext();
      const requests = [];
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.hostname === 'fitpo50.test') {
          const local = path.resolve(root, url.pathname === '/dist/cmp.js' ? '_site/dist/cmp.js' : `.${decodeURIComponent(url.pathname)}`);
          if (!local.startsWith(`${root}${path.sep}`) || !fs.existsSync(local) || !fs.statSync(local).isFile()) return route.abort();
          const type = local.endsWith('.html') ? 'text/html' : local.endsWith('.js') ? 'application/javascript' : local.endsWith('.css') ? 'text/css' : 'application/octet-stream';
          return route.fulfill({ status: 200, contentType: type, body: fs.readFileSync(local) });
        }
        if (/google-analytics|googletagmanager|googleadservices/.test(url.hostname)) {
          requests.push({ url: request.url(), body: request.postData() || '' });
          if (url.hostname === 'www.googletagmanager.com' && url.pathname === '/gtag/js') return route.fulfill({ status: 200, contentType: 'application/javascript', body: googleScript });
          return route.abort();
        }
        return route.abort();
      });
      if (['wczesniejsza', 'tylko-analityka', 'tylko-marketing'].includes(scenario)) await context.addInitScript((choice) => localStorage.setItem('fitpo50_cookie_consent_v1', JSON.stringify({ necessary: true, analytics: choice !== 'tylko-marketing', marketing: choice !== 'tylko-analityka', updatedAt: '2026-12-08T00:00:00Z' })), scenario);
      const page = await context.newPage();
      await page.goto(`https://fitpo50.test/${file}`, { waitUntil: 'load' });
      if (scenario === 'odrzucam' || scenario === 'nowa') await page.click(`[data-cmp-action="${scenario === 'nowa' ? 'accept' : 'reject'}"]`);
      await page.waitForTimeout(5000);
      const tags = requests.filter((r) => r.url.includes('/gtag/js'));
      const views = requests.filter((r) => { const url = new URL(r.url); return url.pathname.endsWith('/g/collect') && url.searchParams.get('tid') === 'G-S21SKTVM7K' && (url.searchParams.get('en') === 'page_view' || r.body.includes('en=page_view')); });
      if (scenario === 'brak' || scenario === 'odrzucam') assert.equal(requests.length, 0, `${file} ${scenario}: ${JSON.stringify(requests)}`);
      else { assert.equal(tags.length, 1, `${file} ${scenario}: tags ${tags.length}`); assert.equal(views.length, scenario === 'tylko-marketing' ? 0 : 1, `${file} ${scenario}: views ${views.length}, ${JSON.stringify(requests)}`); }
      if (scenario === 'tylko-analityka') assert.equal(requests.filter((r) => /googleadservices|[?&](?:tid|id)=AW-/.test(r.url)).length, 0, 'brak zgody marketingowej');
      console.log(`${file} ${scenario}: tag=${tags.length} page_view=${views.length} google=${requests.length}`);
      await context.close();
    }
  }, { timeoutMs: 180000 });
  } finally {
    delete process.env.FITPO50_GTAG_TEST_SCRIPT;
    disposeTempWorkspace(dir, { status: 'COMPLETED' });
  }
});
