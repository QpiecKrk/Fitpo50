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

test('source-only internal-link patch keeps the target unchanged and records exact file scope', () => {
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
        after: '<p>Akapit strony źródłowej prowadzi do <a href="target.html">konkretnego artykułu.</a></p>',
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
  assert.match(patched.contents.get('source.html'), /2026-08-25T12:00:00\+02:00/);
  const deployment = buildDeploymentManifest({ manifest, items: validation.items, contents: patched.contents, targetFiles: patched.targetFiles, iso: '2026-08-25T12:00:00+02:00' });
  assert.equal(deployment.targets[0].file, 'target.html');
  assert.equal(deployment.targets[0].source_pages[0].file, 'source.html');
  const manifestPath = path.join(root, 'source-only.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const beforeSource = fs.readFileSync(path.join(root, 'source.html'), 'utf8');
  const dryRun = spawnSync('node', [path.resolve(ROOT, 'scripts/popraw-seo-apply.js'), '--manifest', manifestPath, '--ids', 'ROKUJE 1', '--dry-run'], { cwd: root, encoding: 'utf8' });
  assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout);
  assert.match(dryRun.stdout, /DRY-RUN PASS/);
  assert.equal(fs.readFileSync(path.join(root, 'source.html'), 'utf8'), beforeSource);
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
