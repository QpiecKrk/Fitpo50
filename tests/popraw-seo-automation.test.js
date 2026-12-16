const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  buildDeploymentManifest,
  buildPatchedFiles,
  sha256,
  validatePatchManifest,
} = require('../scripts/lib/popraw-seo-approved-patches');
const { verifyLiveResponses } = require('../scripts/lib/popraw-seo-live-verifier');
const { buildGscAfterChangeQueue, buildSeoWorkHistory } = require('../scripts/growth-tool');

const ROOT = path.resolve(__dirname, '..');

test('SEO dziedziczy wyłącznie identyczne warianty i placement obrazów', () => {
  const { inheritedSeoImages } = require('../scripts/lib/article-visual-review');
  const image = { placement: 'hero', technical_status: 'PASS', variants: Object.fromEntries(['avif', 'webp', 'jpg'].map((ext) => [ext, { file: `assets/hero.${ext}`, sha256: 'a'.repeat(64) }])) };
  image.inventory_sha256 = require('../scripts/lib/article-visual-review').imageInventoryHash(image);
  const report = { version: 3, status: 'PREVIEW_READY', technical_review: { status: 'TECHNICAL_PASS', errors: [] }, errors: [], artifacts: { html_source: { sha256: 'x' }, html_site: { sha256: 'x' }, pdf_source: { sha256: 'y' }, pdf_site: { sha256: 'y' } }, images: [image], visual_review: { status: 'NOT_REQUIRED' } };
  const headHash = () => 'a'.repeat(64);
  assert.equal(inheritedSeoImages([image], [image], report, headHash)[0].status, 'inherited');
  assert.equal(inheritedSeoImages([image], [image], report, () => 'b'.repeat(64)), null);
  assert.equal(inheritedSeoImages([{ ...image, placement: 'nowy' }], [image], report, headHash), null);
});

test('SEO odrzuca z automatycznej ścieżki zmiany układu i tekst w tabeli', () => {
  const { seoTextOnlyOperation } = require('../scripts/lib/article-visual-review');
  assert.equal(seoTextOnlyOperation({ before: '<p>Stare <a href="x">słowa</a>.</p>', after: '<p>Nowe słowa.</p>' }, '<p>Stare <a href="x">słowa</a>.</p>'), true);
  assert.equal(seoTextOnlyOperation({ before: 'stare', after: 'nowe' }, '<table><tr><td>stare</td></tr></table>'), false);
  assert.equal(seoTextOnlyOperation({ before: '<p>stare</p>', after: '<div>nowe</div>' }, '<p>stare</p>'), false);
  assert.equal(seoTextOnlyOperation({ before: 'old-class', after: 'new-class' }, '<div class="old-class">tekst</div>'), false);
  assert.equal(seoTextOnlyOperation({ before: 'stary opis', after: 'nowy opis' }, '<meta name="description" content="stary opis">'), true);
  assert.equal(seoTextOnlyOperation({ before: 'old.jpg', after: 'new.jpg' }, '<meta property="og:image" content="old.jpg">'), false);
  assert.equal(seoTextOnlyOperation({ before: 'stare', after: 'nowe' }, '<script>stare</script>'), false);
  assert.equal(seoTextOnlyOperation({ before: 'stare', after: 'nowe' }, '<script type="application/ld+json">stare</script>'), true);
});

test('patch FAQ uses the shared GSC/PAA/autocomplete contract and rejects manual research', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-faq-'));
  const manifest = validManifest(root);
  const op = manifest.items[0].operations[0];
  const question = 'Jak poprawić sen?';
  op.after = `<h3>${question}</h3><p>Odpowiedź oparta na badaniu.</p>`;
  const entry = { question, query: question, impressions: 1, research_note: 'Pytanie zapisane w wynikach wyszukiwarki podczas researchu.', source_url: 'https://example.org/research', checked_at: new Date().toISOString().slice(0, 10), url_status: 'reachable', http_status: 200 };
  const errors = () => validatePatchManifest(manifest, root, ['BOOST 1']).errors;
  assert.ok(errors().some((error) => error.includes('pochodzenia')));
  for (const source_type of ['gsc', 'paa', 'autocomplete']) {
    op.faq_research = [{ ...entry, source_type }];
    if (source_type === 'autocomplete') Object.assign(op.faq_research[0], { source_url: `https://suggestqueries.google.com/complete/search?q=${encodeURIComponent(question)}`, intent_verified: true, verified_suggestion: question });
    assert.deepEqual(errors(), []);
  }
  op.faq_research = [{ ...entry, source_type: 'manual_research' }];
  assert.ok(errors().some((error) => error.includes('source_type')));
  op.faq_research = [{ ...entry, source_type: 'gsc', impressions: 'abc' }];
  assert.ok(errors().some((error) => error.includes('impressions')));
  op.faq_research = [{ ...entry, source_type: 'paa', research_note: '' }];
  assert.ok(errors().some((error) => error.includes('research_note')));
});

test('new claims and numbers require SOURCE basis with an HTTP URL', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-source-'));
  const manifest = validManifest(root);
  const op = manifest.items[0].operations[0];
  for (const after of ['<p>Ryzyko spada o 25%.</p>', '<p>Trening poprawia siłę mięśni.</p>']) {
    op.after = after;
    op.basis = [{ type: 'ARTICLE_FACT', value: 'Nieudokumentowane twierdzenie.' }];
    assert.ok(validatePatchManifest(manifest, root, ['BOOST 1']).errors.some((error) => error.includes('SOURCE')));
    op.basis = [{ type: 'SOURCE', value: 'https://example.org/study' }];
    assert.deepEqual(validatePatchManifest(manifest, root, ['BOOST 1']).errors, []);
  }
});

test('absolute internal links require an existing target and a local pipeline edge', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-link-'));
  const manifest = validManifest(root);
  manifest.items[0].operations[0].after = '<p><a href="https://fitpo50.pl/b.html#sekcja">Poradnik</a></p>';
  const errors = () => validatePatchManifest(manifest, root, ['BOOST 1']).errors;
  assert.ok(errors().some((error) => error.includes('nieistniejącego')));
  fs.writeFileSync(path.join(root, 'b.html'), articleHtml());
  assert.ok(errors().some((error) => error.includes('mapy lokalnego')));
  fs.mkdirSync(path.join(root, 'data/crosslink-suggestions'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/crosslink-suggestions/a.json'), JSON.stringify({ slug: 'a', suggestions: [{ href: 'b.html' }] }));
  assert.deepEqual(errors(), []);
});

test('whole document replacement and cross-owner operation.file are blocked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-owner-'));
  const manifest = validManifest(root);
  manifest.items[0].operations[0].after = '<!doctype html><html><body>Nowa strona</body></html>';
  assert.ok(validatePatchManifest(manifest, root, ['BOOST 1']).errors.some((error) => error.includes('całego dokumentu')));
  manifest.items[0].operations[0].after = '<p>Poprawiona treść.</p>';
  const second = structuredClone(manifest.items[0]);
  second.id = 'BOOST 2'; second.file = 'b.html';
  fs.writeFileSync(path.join(root, 'b.html'), articleHtml());
  manifest.source_hashes['b.html'] = sha256(fs.readFileSync(path.join(root, 'b.html')));
  manifest.items.push(second);
  manifest.items[0].operations.push({ ...second.operations[0], file: 'b.html' });
  for (const ids of [['BOOST 1', 'BOOST 2'], ['BOOST 2', 'BOOST 1']]) {
    assert.ok(validatePatchManifest(manifest, root, ids).errors.some((error) => error.includes('operation.file b.html należy do BOOST 2')));
  }
});

test('PR workflow runs Node tests and typecheck with read-only permissions', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/patch-contract-tests.yml'), 'utf8');
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /^\s*- run: node --test\s*$/m);
  assert.doesNotMatch(workflow, /node --test tests\//);
  assert.match(workflow, /npm run typecheck/);
  assert.doesNotMatch(workflow, /git push|deployment:|pull_request_target/);
});

function articleHtml(dateModified = '2026-08-01T08:00:00+02:00') {
  return `<html><head><meta property="article:modified_time" content="${dateModified}"><link rel="canonical" href="https://fitpo50.pl/a.html"><script type="application/ld+json">{"@type":"BlogPosting","dateModified":"${dateModified}"}</script></head><body><article class="article-content"><p>Stary konkretny akapit.</p></article></body></html>`;
}

test('patch SEO synchronizes the visible byline update date with dateModified', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-byline-'));
  const original = articleHtml().replace('</p></article>', '</p><div class="article-byline"><p>Redakcja FitPo50</p><p>Opublikowano: 01.08.2026</p><p>Aktualizacja: 01.08.2026</p></div></article>');
  fs.writeFileSync(path.join(root, 'a.html'), original);
  const manifest = {
    version: 1,
    status: 'AWAITING_USER_APPROVAL',
    source_hashes: { 'a.html': sha256(Buffer.from(original)) },
    items: [{
      id: 'BOOST 1',
      file: 'a.html',
      operations: [{
        type: 'replace_exact',
        before: '<p>Stary konkretny akapit.</p>',
        after: '<p>Nowy konkretny akapit z istniejącą podstawą.</p>',
        reason: 'Dopasowanie tytułu do istniejącej intencji GSC.',
        basis: [{ type: 'GSC_QUERY', value: 'konkretna fraza: 80 wyświetleń' }, { type: 'SOURCE', value: 'https://example.org/research' }],
      }],
    }],
  };
  const patched = buildPatchedFiles(manifest, manifest.items, root, '2026-11-20T12:00:00+01:00');
  assert.match(patched.contents.get('a.html'), /<p>Aktualizacja: 20\.11\.2026<\/p>/);
});

test('patch SEO changes only title/meta without shifting article dates and reports the actual date', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-meta-only-'));
  const original = articleHtml()
    .replace('<head>', '<head><title>Stary tytuł</title><meta name="description" content="Stary opis.">')
    .replace('<article class="article-content">', '<article class="article-content"><div class="article-byline"><p>Aktualizacja: 01.08.2026</p></div>');
  fs.writeFileSync(path.join(root, 'a.html'), original);
  const manifest = {
    version: 1,
    status: 'AWAITING_USER_APPROVAL',
    source_hashes: { 'a.html': sha256(Buffer.from(original)) },
    items: [{ id: 'BOOST 1', file: 'a.html', operations: [{
      type: 'replace_exact',
      before: '<title>Stary tytuł</title>',
      after: '<title>Nowy tytuł</title>',
      reason: 'Dopasowanie tytułu do zapytania widocznego w GSC.',
      basis: [{ type: 'GSC_QUERY', value: 'zapytanie o tytuł: 80 wyświetleń' }, { type: 'SOURCE', value: 'https://example.org/research' }],
    }] }],
  };
  const iso = '2026-11-20T12:00:00+01:00';
  const patched = buildPatchedFiles(manifest, manifest.items, root, iso);
  const html = patched.contents.get('a.html');
  assert.match(html, /<title>Nowy tytuł<\/title>/);
  assert.equal((html.match(/2026-08-01T08:00:00\+02:00/g) || []).length, 2);
  assert.match(html, /Aktualizacja: 01\.08\.2026/);
  assert.doesNotMatch(html, /2026-11-20T12:00:00\+01:00/);
  const deployment = buildDeploymentManifest({ manifest, items: manifest.items, contents: patched.contents, targetFiles: patched.targetFiles, iso });
  assert.equal(deployment.targets[0].date_modified, '2026-08-01T08:00:00+02:00');
});

function validManifest(root) {
  const original = articleHtml();
  fs.writeFileSync(path.join(root, 'a.html'), original);
  return {
    version: 1,
    status: 'AWAITING_USER_APPROVAL',
    report_generated_at: '2026-08-25T10:00:00+02:00',
    source_hashes: { 'a.html': sha256(Buffer.from(original)) },
    items: [{
      id: 'BOOST 1',
      file: 'a.html',
      operations: [{
        type: 'replace_exact',
        before: '<p>Stary konkretny akapit.</p>',
        after: '<p>Nowy akapit odpowiada dokładnie na frazę „marsz japoński efekty” i podaje warunek bezpieczeństwa.</p>',
        reason: 'Dopasowanie odpowiedzi do ujawnionej intencji GSC.',
        basis: [{ type: 'GSC_QUERY', value: 'marsz japoński efekty: 120 wyświetleń, pozycja 11' }, { type: 'SOURCE', value: 'https://example.org/research' }],
      }],
    }],
  };
}

function npmCliFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-cli-'));
  const sourcePackage = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
    name: 'fitpo50-seo-cli-fixture',
    version: '1.0.0',
    private: true,
    scripts: {
      'popraw-seo:apply': sourcePackage.scripts['popraw-seo:apply'],
      'popraw-seo:apply:dry': sourcePackage.scripts['popraw-seo:apply:dry'],
    },
  }, null, 2)}\n`);
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'docs/skills'), path.join(root, 'docs/skills'), { recursive: true });
  return root;
}

function withoutLegacyNpmConfig() {
  const env = { ...process.env };
  delete env.npm_config_ids;
  delete env.npm_config_confirm;
  return env;
}

test('approved patch manifest rejects generic copy and stale source hashes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-patch-'));
  const manifest = validManifest(root);
  manifest.items[0].operations[0].after = '<p>W tym samym kontekście warto też sprawdzić ten temat.</p>';
  manifest.source_hashes['a.html'] = '0'.repeat(64);
  const result = validatePatchManifest(manifest, root, ['BOOST 1']);
  assert.ok(result.errors.some((error) => /generyczny/.test(error)));
  assert.ok(result.errors.some((error) => /SHA-256 mismatch/.test(error)));
});

test('approved patch is exact, content-specific and updates both modified dates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-patch-'));
  const manifest = validManifest(root);
  const validation = validatePatchManifest(manifest, root, ['BOOST 1']);
  assert.deepEqual(validation.errors, []);
  const patched = buildPatchedFiles(manifest, validation.items, root, '2026-08-25T12:00:00+02:00');
  const html = patched.contents.get('a.html');
  assert.match(html, /marsz japoński efekty/);
  assert.equal((html.match(/2026-08-25T12:00:00\+02:00/g) || []).length, 2);
});

test('patch validation distinguishes HTML attributes and external sources from placeholder copy and local targets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-patch-'));
  const manifest = validManifest(root);
  const op = manifest.items[0].operations[0];
  op.after = '<input placeholder="Szukaj"><p>Opis snu z <a href="https://www.cdc.gov/sleep/about/index.html">CDC</a>.</p>';
  assert.deepEqual(validatePatchManifest(manifest, root, ['BOOST 1']).errors, []);
  op.after += '<p>placeholder</p><a href="missing.html">Brakujący artykuł</a>';
  const errors = validatePatchManifest(manifest, root, ['BOOST 1']).errors;
  assert.ok(errors.some((error) => /generyczny/.test(error)));
  assert.ok(errors.some((error) => /missing.html/.test(error)));
});

test('dry-run accepts BOOST-1 alias and never writes the article', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-patch-'));
  const manifest = validManifest(root);
  const manifestPath = path.join(root, 'patches.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const before = fs.readFileSync(path.join(root, 'a.html'), 'utf8');
  const script = path.resolve(__dirname, '../scripts/popraw-seo-apply.js');
  const result = spawnSync('node', [script, '--manifest', manifestPath, '--ids', 'BOOST-1', '--dry-run'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(path.join(root, 'a.html'), 'utf8'), before);
  assert.match(result.stdout, /DRY-RUN PASS/);
});

test('npm CLI forwards ids and confirmation after -- without npm_config variables', () => {
  const root = npmCliFixture();
  const manifest = validManifest(root);
  const secondHtml = articleHtml().replaceAll('a.html', 'b.html');
  fs.writeFileSync(path.join(root, 'b.html'), secondHtml);
  manifest.source_hashes['b.html'] = sha256(Buffer.from(secondHtml));
  manifest.items.push({
    id: 'NAPRAWA 2',
    file: 'b.html',
    operations: [{
      type: 'replace_exact',
      before: '<p>Stary konkretny akapit.</p>',
      after: '<p>Nowy, konkretny opis odpowiada na udokumentowaną intencję i zachowuje warunek bezpieczeństwa.</p>',
      reason: 'Naprawa zatwierdzonej intencji testowej.',
      basis: [{ type: 'GSC_QUERY', value: 'zatwierdzona fraza testowa: 80 wyświetleń' }, { type: 'SOURCE', value: 'https://example.org/research' }],
    }],
  });
  const manifestPath = path.join(root, 'patches.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const beforeA = fs.readFileSync(path.join(root, 'a.html'), 'utf8');
  const beforeB = fs.readFileSync(path.join(root, 'b.html'), 'utf8');
  const env = withoutLegacyNpmConfig();

  const dryRun = spawnSync(
    'npm',
    ['run', 'popraw-seo:apply:dry', '--', '--manifest', manifestPath, '--ids', 'BOOST 1,NAPRAWA 2'],
    { cwd: root, encoding: 'utf8', env },
  );
  assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout);
  assert.match(dryRun.stdout, /DRY-RUN PASS.*BOOST 1, NAPRAWA 2/);
  assert.doesNotMatch(`${dryRun.stdout}\n${dryRun.stderr}`, /Unknown cli config|npm_config_ids|npm_config_confirm/i);
  assert.equal(fs.readFileSync(path.join(root, 'a.html'), 'utf8'), beforeA);
  assert.equal(fs.readFileSync(path.join(root, 'b.html'), 'utf8'), beforeB);

  const blockedManifest = path.join(root, 'blocked-manifest.json');
  fs.writeFileSync(blockedManifest, '{}');
  const confirmed = spawnSync(
    'npm',
    ['run', 'popraw-seo:apply', '--', '--manifest', blockedManifest, '--ids', 'BOOST 1,NAPRAWA 2', '--confirm', 'APPLY_APPROVED_SEO'],
    { cwd: root, encoding: 'utf8', env },
  );
  assert.notEqual(confirmed.status, 0);
  assert.doesNotMatch(`${confirmed.stdout}\n${confirmed.stderr}`, /Wdrożenie wymaga --confirm/);
  assert.match(`${confirmed.stdout}\n${confirmed.stderr}`, /Manifest patchy jest zablokowany/);
  assert.doesNotMatch(`${confirmed.stdout}\n${confirmed.stderr}`, /Unknown cli config|npm_config_ids|npm_config_confirm/i);

  const missingConfirmation = spawnSync(
    'npm',
    ['run', 'popraw-seo:apply', '--', '--manifest', blockedManifest, '--ids', 'BOOST 1,NAPRAWA 2'],
    { cwd: root, encoding: 'utf8', env },
  );
  assert.notEqual(missingConfirmation.status, 0);
  assert.match(`${missingConfirmation.stdout}\n${missingConfirmation.stderr}`, /Wdrożenie wymaga --confirm APPLY_APPROVED_SEO/);
});

test('a source article receiving a link also gets dateModified and PDF/live obligations', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-patch-'));
  const manifest = validManifest(root);
  const source = articleHtml().replaceAll('a.html', 'source.html').replace('Stary konkretny akapit.', 'Akapit strony źródłowej.');
  fs.writeFileSync(path.join(root, 'source.html'), source);
  manifest.source_hashes['source.html'] = sha256(Buffer.from(source));
  manifest.items[0].operations.push({
    type: 'replace_exact',
    scope: 'source_page',
    file: 'source.html',
    target_file: 'a.html',
    before: '<p>Akapit strony źródłowej.</p>',
    after: '<p>Akapit strony źródłowej prowadzi do <a href="a.html">konkretnego planu marszu interwałowego</a>.</p>',
    reason: 'Naturalne wsparcie głównego URL-a dla tej samej intencji.',
    basis: [{ type: 'INTERNAL_LINK_MAP', value: 'source.html wspiera właściciela intencji a.html' }, { type: 'SOURCE', value: 'https://example.org/research' }],
  });
  fs.mkdirSync(path.join(root, 'data/crosslink-suggestions'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/crosslink-suggestions/source.json'), JSON.stringify({ slug: 'source', suggestions: [{ href: 'a.html' }] }));
  const validation = validatePatchManifest(manifest, root, ['BOOST 1']);
  assert.deepEqual(validation.errors, []);
  const iso = '2026-08-25T12:00:00+02:00';
  const patched = buildPatchedFiles(manifest, validation.items, root, iso);
  assert.deepEqual(new Set(patched.articleFiles), new Set(['a.html', 'source.html']));
  assert.match(patched.contents.get('source.html'), /2026-08-25T12:00:00\+02:00/);
  const deployment = buildDeploymentManifest({ manifest, items: validation.items, contents: patched.contents, targetFiles: patched.targetFiles, iso });
  assert.equal(deployment.targets[0].source_pages[0].pdf_url, 'https://fitpo50.pl/assets/pdf/source.pdf');
});

test('source-only wrapper around existing link text keeps dateModified and records exact file scope', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-source-only-'));
  const target = articleHtml().replaceAll('a.html', 'target.html');
  const source = articleHtml().replaceAll('a.html', 'source.html').replace('Stary konkretny akapit.', 'Akapit strony źródłowej.');
  fs.writeFileSync(path.join(root, 'target.html'), target);
  fs.writeFileSync(path.join(root, 'source.html'), source);
  fs.mkdirSync(path.join(root, 'data/crosslink-suggestions'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/crosslink-suggestions/source.json'), JSON.stringify({ slug: 'source', suggestions: [{ href: 'target.html' }] }));
  const manifest = {
    version: 1,
    status: 'AWAITING_USER_APPROVAL',
    source_hashes: { 'source.html': sha256(Buffer.from(source)) },
    items: [{
      id: 'ROKUJE 1',
      file: 'target.html',
      operations: [{
        type: 'replace_exact',
        scope: 'source_page',
        file: 'source.html',
        target_file: 'target.html',
        before: '<p>Akapit strony źródłowej.</p>',
        after: '<p>Akapit strony <a href="target.html">źródłowej.</a></p>',
        reason: 'Naturalne linkowanie ze wskazanej strony źródłowej do celu.',
        basis: [
          { type: 'INTERNAL_LINK_MAP', value: 'source.html wspiera właściciela intencji target.html' },
          { type: 'SOURCE', value: 'https://example.org/research' },
        ],
      }],
    }],
  };
  const validation = validatePatchManifest(manifest, root, ['ROKUJE 1']);
  assert.deepEqual(validation.errors, []);
  const patched = buildPatchedFiles(manifest, validation.items, root, '2026-08-25T12:00:00+02:00');
  assert.deepEqual(patched.targetFiles, ['target.html']);
  assert.deepEqual(patched.changedFiles, ['source.html']);
  assert.deepEqual(patched.articleFiles, ['source.html']);
  assert.equal(patched.contents.get('target.html'), target);
  assert.equal((patched.contents.get('source.html').match(/2026-08-01T08:00:00\+02:00/g) || []).length, 2);
  assert.doesNotMatch(patched.contents.get('source.html'), /2026-08-25T12:00:00\+02:00/);
  const deployment = buildDeploymentManifest({ manifest, items: validation.items, contents: patched.contents, targetFiles: patched.targetFiles, iso: '2026-08-25T12:00:00+02:00' });
  assert.equal(deployment.targets[0].file, 'target.html');
  assert.equal(deployment.targets[0].source_pages[0].file, 'source.html');
  assert.equal(deployment.targets[0].source_pages[0].date_modified, '2026-08-01T08:00:00+02:00');
  const manifestPath = path.join(root, 'source-only.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const beforeSource = fs.readFileSync(path.join(root, 'source.html'), 'utf8');
  const dryRun = spawnSync('node', [path.resolve(ROOT, 'scripts/popraw-seo-apply.js'), '--manifest', manifestPath, '--ids', 'ROKUJE 1', '--dry-run'], { cwd: root, encoding: 'utf8' });
  assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout);
  assert.match(dryRun.stdout, /DRY-RUN PASS/);
  assert.equal(fs.readFileSync(path.join(root, 'source.html'), 'utf8'), beforeSource);
});

test('title-only SEO change creates a growth event and GSC queue item; missing fingerprint only initializes history', () => {
  const atBaseline = '2026-08-24T12:00:00+02:00';
  const atTitleChange = '2026-08-25T12:00:00+02:00';
  const baseArticle = {
    file: 'a.html', url: 'https://fitpo50.pl/a.html', date_modified: '2026-08-01T08:00:00+02:00',
    title: 'Pierwotny tytuł', meta_description: 'Pierwotny opis.', gsc: { clicks: 1, impressions: 40, ctr: 2.5, position: 12 },
  };
  const baseline = buildSeoWorkHistory([baseArticle], atBaseline, null, 28);
  const changedArticle = { ...baseArticle, title: 'Nowy tytuł' };
  const changed = buildSeoWorkHistory([changedArticle], atTitleChange, baseline, 28);
  const item = changed.urls[0];
  assert.equal(item.change_detected_this_run, true);
  assert.equal(item.change_events.at(-1).status, 'DEPLOYMENT_CHANGE_DETECTED');
  assert.equal(item.date_modified, baseArticle.date_modified);
  assert.equal(item.age_days, 0);
  assert.match(item.checkpoints.day_7, /^2026-09-01/);
  const queue = buildGscAfterChangeQueue({ boost: [{ id: 'BOOST 1', file: 'a.html', url: baseArticle.url, gsc_submit_after_change: [baseArticle.url] }] }, changed, null, () => ({ status: 'COMMITTED_LOCALLY', checks: { all: true } }));
  assert.equal(queue.status, 'AWAITING_LIVE_DEPLOYMENT');
  assert.deepEqual(queue.items[0].planned_submit_urls, [baseArticle.url]);

  const unchanged = buildSeoWorkHistory([changedArticle], '2026-08-26T12:00:00+02:00', changed, 28);
  assert.equal(unchanged.urls[0].change_detected_this_run, false);
  assert.equal(unchanged.urls[0].change_events.filter((event) => event.status === 'DEPLOYMENT_CHANGE_DETECTED').length, 1);

  const legacy = { urls: [{ file: 'a.html', date_modified: baseArticle.date_modified, baseline: { impressions: 10 }, snapshots: [], change_events: [] }] };
  const initialized = buildSeoWorkHistory([changedArticle], atTitleChange, legacy, 28);
  assert.equal(initialized.urls[0].change_detected_this_run, false);
  assert.equal(initialized.urls[0].seo_fingerprint.length, 64);
  assert.deepEqual(initialized.urls[0].change_events, []);
});

test('historical date rollback with unchanged SEO fingerprint preserves growth baseline; a forward date still creates an event', () => {
  const article = {
    file: 'a.html', url: 'https://fitpo50.pl/a.html', date_modified: '2026-08-01T08:00:00+02:00',
    title: 'Tytuł', meta_description: 'Opis.', gsc: { clicks: 2, impressions: 50, ctr: 4, position: 11 },
  };
  const generatedAt = '2026-08-24T12:00:00+02:00';
  const baseline = buildSeoWorkHistory([article], generatedAt, null, 28).urls[0];
  const corrected = buildSeoWorkHistory(
    [{ ...article, date_modified: '2026-07-20T08:00:00+02:00' }],
    '2026-08-25T12:00:00+02:00',
    { urls: [baseline] },
    28,
  ).urls[0];

  assert.equal(corrected.change_detected_this_run, false);
  assert.equal(corrected.date_modified, '2026-07-20T08:00:00+02:00');
  assert.equal(corrected.tracking_date_modified, article.date_modified);
  assert.deepEqual(corrected.baseline, baseline.baseline);
  assert.deepEqual(corrected.checkpoints, baseline.checkpoints);
  assert.equal(corrected.change_events.filter((event) => event.status === 'DEPLOYMENT_CHANGE_DETECTED').length, 0);

  const afterCorrection = buildSeoWorkHistory(
    [{ ...article, date_modified: '2026-07-20T08:00:00+02:00' }],
    '2026-08-26T12:00:00+02:00',
    { urls: [corrected] },
    28,
  ).urls[0];
  assert.equal(afterCorrection.change_detected_this_run, false);
  assert.equal(afterCorrection.tracking_date_modified, article.date_modified);
  assert.equal(afterCorrection.age_days, corrected.age_days + 1);
  assert.deepEqual(afterCorrection.baseline, baseline.baseline);
  assert.deepEqual(afterCorrection.checkpoints, baseline.checkpoints);

  const forward = buildSeoWorkHistory(
    [{ ...article, date_modified: '2026-08-10T08:00:00+02:00' }],
    '2026-08-25T12:00:00+02:00',
    { urls: [baseline] },
    28,
  ).urls[0];
  assert.equal(forward.change_detected_this_run, true);
  assert.equal(forward.change_events.at(-1).status, 'DEPLOYMENT_CHANGE_DETECTED');
});

test('legacy growth history without fingerprint preserves unchanged and corrected waves while detecting forward dates', () => {
  const baseline = { clicks: 4, impressions: 90, ctr: 4.4, position: 9.2 };
  const snapshot = { generated_at: '2026-11-20T07:54:44+01:00', gsc: baseline };
  const checkpoints = { day_7: '2026-10-06', day_14: '2026-10-13', day_28: '2026-10-27' };
  const previous = {
    file: 'a.html', url: 'https://fitpo50.pl/a.html', date_modified: '2026-09-29T18:45:00+02:00',
    baseline, current: baseline, snapshots: [snapshot], checkpoints, change_events: [],
  };
  const article = {
    file: 'a.html', url: previous.url, date_modified: previous.date_modified,
    title: 'Tytuł', meta_description: 'Opis.', gsc: { clicks: 8, impressions: 120, ctr: 6.7, position: 8.1 },
  };
  const run = (item, history, at) => buildSeoWorkHistory([item], at, history, 28).urls[0];

  const unchanged = run(article, { generated_at: '2026-11-20T07:54:44+01:00', urls: [previous] }, '2026-11-21T12:00:00+01:00');
  assert.equal(unchanged.change_detected_this_run, false);
  assert.deepEqual(unchanged.baseline, baseline);
  assert.equal(unchanged.tracking_date_modified, previous.date_modified);
  assert.deepEqual(unchanged.snapshots[0], snapshot);
  assert.equal(unchanged.seo_fingerprint.length, 64);

  const correctedArticle = { ...article, date_modified: '2026-08-24T18:00:00+02:00' };
  const corrected = run(correctedArticle, { generated_at: '2026-11-20T07:54:44+01:00', urls: [previous] }, '2026-11-21T12:00:00+01:00');
  assert.equal(corrected.change_detected_this_run, false);
  assert.deepEqual(corrected.baseline, baseline);
  assert.deepEqual(corrected.checkpoints, checkpoints);
  assert.equal(corrected.tracking_date_modified, previous.date_modified);
  assert.deepEqual(corrected.snapshots[0], snapshot);
  const correctedAgain = run(correctedArticle, { urls: [corrected] }, '2026-11-22T12:00:00+01:00');
  assert.equal(correctedAgain.change_detected_this_run, false);
  assert.deepEqual(correctedAgain.baseline, baseline);
  assert.deepEqual(correctedAgain.checkpoints, checkpoints);
  assert.equal(correctedAgain.tracking_date_modified, previous.date_modified);

  const forwardArticle = { ...article, date_modified: '2026-10-05T18:00:00+02:00' };
  const forward = run(forwardArticle, { urls: [previous] }, '2026-11-21T12:00:00+01:00');
  assert.equal(forward.change_detected_this_run, true);
  assert.equal(forward.change_events.at(-1).status, 'DEPLOYMENT_CHANGE_DETECTED');
});

test('source-page link-only patch accepts an explicit internal map without SOURCE basis', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-link-only-'));
  const target = articleHtml().replaceAll('a.html', 'target.html');
  const source = articleHtml().replaceAll('a.html', 'source.html').replace('<p>Stary konkretny akapit.</p>', '<p>Istniejący akapit źródłowy.</p>');
  fs.writeFileSync(path.join(root, 'target.html'), target);
  fs.writeFileSync(path.join(root, 'source.html'), source);
  const manifest = {
    version: 1,
    status: 'AWAITING_USER_APPROVAL',
    source_hashes: { 'source.html': sha256(Buffer.from(source)) },
    items: [{
      id: 'ROKUJE 1',
      file: 'target.html',
      operations: [{
        type: 'replace_exact',
        scope: 'source_page',
        file: 'source.html',
        target_file: 'target.html',
        before: '<p>Istniejący akapit źródłowy.</p>',
        after: '<p>Istniejący akapit źródłowy.</p><p>Zobacz także: <a href="target.html">Docelowy artykuł</a>.</p>',
        reason: 'Linkowanie kontekstowe do zatwierdzonego artykułu docelowego.',
        basis: [
          { type: 'GSC_QUERY', value: 'zatwierdzona fraza: 80 wyświetleń' },
          { type: 'INTERNAL_LINK_MAP', value: 'source.html -> target.html: lokalna mapa intencji' },
        ],
      }],
    }],
  };
  assert.deepEqual(validatePatchManifest(manifest, root, ['ROKUJE 1']).errors, []);
  manifest.items[0].operations[0].after = '<p>Istniejący akapit źródłowy.</p><p>Nowe twierdzenie medyczne bez źródła.</p><p>Zobacz także: <a href="target.html">Docelowy artykuł</a>.</p>';
  assert.ok(validatePatchManifest(manifest, root, ['ROKUJE 1']).errors.some((error) => error.includes('SOURCE')));
});

test('GSC list remains empty until live HTML, canonical, sitemap and PDF all match', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-seo-patch-'));
  const manifest = validManifest(root);
  const validation = validatePatchManifest(manifest, root, ['BOOST 1']);
  const iso = '2026-08-25T12:00:00+02:00';
  const patched = buildPatchedFiles(manifest, validation.items, root, iso);
  const deployment = buildDeploymentManifest({ manifest, items: validation.items, contents: patched.contents, targetFiles: patched.targetFiles, iso });
  const incomplete = verifyLiveResponses(deployment, new Map());
  assert.equal(incomplete.status, 'LIVE_DEPLOYMENT_INCOMPLETE');
  assert.deepEqual(incomplete.gsc_url_inspection, []);

  const html = patched.contents.get('a.html');
  const responses = new Map([
    ['https://fitpo50.pl/a.html', { status: 200, body: Buffer.from(html) }],
    ['https://fitpo50.pl/assets/pdf/a.pdf', { status: 200, body: Buffer.from('%PDF-1.7 test') }],
    ['https://fitpo50.pl/sitemap.xml', { status: 200, body: Buffer.from('<urlset><url><loc>https://fitpo50.pl/a.html</loc><lastmod>2026-08-25</lastmod></url></urlset>') }],
  ]);
  const ready = verifyLiveResponses(deployment, responses);
  assert.equal(ready.status, 'LIVE_DEPLOYED_AND_VALIDATED');
  assert.deepEqual(ready.gsc_url_inspection, ['https://fitpo50.pl/a.html']);
  assert.deepEqual(ready.errors, []);

  deployment.targets[0].content_needles = ['Roboczy fragment sprzed końcowej normalizacji HTML.'];
  const exactHtmlWins = verifyLiveResponses(deployment, responses);
  assert.equal(exactHtmlWins.status, 'LIVE_DEPLOYED_AND_VALIDATED');
  assert.equal(exactHtmlWins.checks.find((check) => check.type === 'HTML').exact_hash, true);

  deployment.targets[0].expected_html_sha256 = sha256(Buffer.from(`${html}\n`));
  const staleHtml = verifyLiveResponses(deployment, responses);
  assert.equal(staleHtml.status, 'LIVE_DEPLOYMENT_INCOMPLETE');
  assert.ok(staleHtml.errors.some((error) => error.includes('brak zatwierdzonego fragmentu')));
  deployment.targets[0].expected_html_sha256 = sha256(Buffer.from(html));
  deployment.targets[0].expected_pdf_sha256 = sha256(Buffer.from('%PDF-1.7 new edition'));
  const stalePdf = verifyLiveResponses(deployment, responses);
  assert.equal(stalePdf.status, 'LIVE_DEPLOYMENT_INCOMPLETE');
  assert.deepEqual(stalePdf.gsc_url_inspection, []);
  assert.ok(stalePdf.errors.some((error) => error.includes('PDF nie odpowiada')));
});

test('source-only link patch validates the changed source, not the unchanged target', () => {
  const dateModified = '2026-08-25T12:00:00+02:00';
  const targetUrl = 'https://fitpo50.pl/target.html';
  const sourceUrl = 'https://fitpo50.pl/source.html';
  const targetHtml = `<html><head><link rel="canonical" href="${targetUrl}"><script type="application/ld+json">{"dateModified":"2026-08-17T10:00:00+02:00"}</script></head><body>Stary cel</body></html>`;
  const sourceHtml = `<html><head><meta property="article:modified_time" content="${dateModified}"><link rel="canonical" href="${sourceUrl}"><script type="application/ld+json">{"dateModified":"${dateModified}"}</script></head><body><a href="target.html">Cel</a></body></html>`;
  const manifest = {
    status: 'COMMITTED_LOCALLY_AWAITING_LIVE_DEPLOYMENT',
    approved_ids: ['ROKUJE 1'],
    targets: [{
      id: 'ROKUJE 1',
      file: 'target.html',
      url: targetUrl,
      target_changed: false,
      date_modified: dateModified,
      content_needles: [],
      expected_html_sha256: sha256(Buffer.from(targetHtml)),
      pdf_url: 'https://fitpo50.pl/assets/pdf/target.pdf',
      expected_pdf_sha256: sha256(Buffer.from('%PDF-1.7 target')),
      source_pages_for_recrawl: [sourceUrl],
      source_pages: [{
        file: 'source.html',
        url: sourceUrl,
        date_modified: dateModified,
        expected_html_sha256: sha256(Buffer.from(sourceHtml)),
        pdf_url: 'https://fitpo50.pl/assets/pdf/source.pdf',
        expected_pdf_sha256: sha256(Buffer.from('%PDF-1.7 source')),
        content_needles: ['<a href="target.html">Cel</a>'],
      }],
    }],
  };
  const responses = new Map([
    ['https://fitpo50.pl/sitemap.xml', { status: 200, body: Buffer.from(`<urlset><url><loc>${sourceUrl}</loc><lastmod>2026-08-25</lastmod></url></urlset>`) }],
    [targetUrl, { status: 200, body: Buffer.from(targetHtml) }],
    [sourceUrl, { status: 200, body: Buffer.from(sourceHtml) }],
    ['https://fitpo50.pl/assets/pdf/source.pdf', { status: 200, body: Buffer.from('%PDF-1.7 source') }],
  ]);
  const result = verifyLiveResponses(manifest, responses);
  assert.equal(result.status, 'LIVE_DEPLOYED_AND_VALIDATED');
  assert.deepEqual(result.gsc_url_inspection, [sourceUrl]);
  assert.deepEqual(result.source_pages_for_recrawl, [sourceUrl]);
  assert.deepEqual(result.errors, []);
});

test('sitemap lastmod belongs to the matching URL rather than an earlier entry', () => {
  const { sitemapLastmod } = require('../scripts/lib/popraw-seo-live-verifier');
  const xml = '<urlset><url><loc>https://fitpo50.pl/</loc><lastmod>2026-01-01</lastmod></url><url><loc>https://fitpo50.pl/center.html</loc><lastmod>2026-09-05</lastmod></url></urlset>';
  assert.equal(sitemapLastmod(xml, 'https://fitpo50.pl/center.html'), '2026-09-05');
  assert.equal(sitemapLastmod(xml, 'https://fitpo50.pl/missing.html'), '');
});

test('live GSC queue contains every approved target URL', () => {
  const dateModified = '2026-09-16T09:22:06+02:00';
  const targets = Array.from({ length: 4 }, (_, index) => {
    const number = index + 1;
    const url = `https://fitpo50.pl/test-${number}.html`;
    const html = `<html><head><meta property="article:modified_time" content="${dateModified}"><link rel="canonical" href="${url}"><script type="application/ld+json">{"dateModified":"${dateModified}"}</script></head><body>Treść ${number}</body></html>`;
    return {
      file: `test-${number}.html`,
      url,
      date_modified: dateModified,
      content_needles: [`Treść ${number}`],
      expected_html_sha256: sha256(Buffer.from(html)),
      pdf_url: `https://fitpo50.pl/assets/pdf/test-${number}.pdf`,
      expected_pdf_sha256: sha256(Buffer.from('%PDF-1.7 test')),
      html,
    };
  });
  const manifest = {
    status: 'COMMITTED_LOCALLY_AWAITING_LIVE_DEPLOYMENT',
    approved_ids: ['ROKUJE 1', 'ROKUJE 2', 'ROKUJE 3', 'ROKUJE 4'],
    targets: targets.map(({ html, ...target }) => target),
  };
  const sitemap = `<urlset>${targets.map((target) => `<url><loc>${target.url}</loc><lastmod>2026-09-16</lastmod></url>`).join('')}</urlset>`;
  const responses = new Map([['https://fitpo50.pl/sitemap.xml', { status: 200, body: Buffer.from(sitemap) }]]);
  for (const target of targets) {
    responses.set(target.url, { status: 200, body: Buffer.from(target.html) });
    responses.set(target.pdf_url, { status: 200, body: Buffer.from('%PDF-1.7 test') });
  }
  const result = verifyLiveResponses(manifest, responses);
  assert.equal(result.status, 'LIVE_DEPLOYED_AND_VALIDATED');
  assert.deepEqual(result.gsc_url_inspection, targets.map((target) => target.url));
});
