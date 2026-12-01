const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  buildSafeRelatedDefaults,
  buildHtmlFromTemplate,
  buildScholarlyMentions,
  existingArticleDetails,
  normalizePayload,
  removeCategoryListing,
  singleTrailingNewline,
  upsertBlogPostingSchema,
  upsertPoradyListing,
} = require('../scripts/import-article');

function relatedUrls(options) {
  return buildSafeRelatedDefaults({
    data: {},
    currentSlug: 'testowy-artykul',
    currentCategory: { key: 'ruch', label: 'Ruch' },
    readingTime: '10 min',
    heroImage: 'testowy-hero',
    heroAlt: 'Testowy hero',
    metaDescription: 'Testowy opis.',
    title: 'Testowy artykuł',
    ...options,
  }).map((item) => item.url);
}

test('CREATE używa Person, UPDATE zachowuje Redakcję, a niespójny autor nie przechodzi', () => {
  const { validateArticleHeadContract } = require('../scripts/lib/article-head-contract');
  const root = path.resolve(__dirname, '..');
  const previousHtml = fs.readFileSync(path.join(root, 'powrot-do-formy-po-50-kompletny-przewodnik.html'), 'utf8');
  assert.deepEqual(validateArticleHeadContract(previousHtml, { profile: 'technical' }).errors, []);
  const previous = existingArticleDetails(previousHtml);
  const data = { slug: 'test-autora', title: 'Test autora', category: 'zdrowie', sections: [], sources: [] };
  const template = fs.readFileSync(path.join(root, 'article-template-bento.html'), 'utf8');
  const render = (options) => buildHtmlFromTemplate(template, normalizePayload(data, null, options));
  const updated = render({ existingArticle: previous });
  assert.match(updated, /<meta name="author" content="Redakcja FitPo50">/);
  assert.ok(updated.includes(previous.authorLine));
  const authorFrom = (html) => [...html.matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => JSON.parse(m[1])).find((n) => n['@type'] === 'BlogPosting').author;
  assert.deepEqual(authorFrom(updated), previous.author);
  const created = render({});
  assert.equal(authorFrom(created)['@type'], 'Person');
  assert.match(created, /<a href="\/o-mnie.html">Grzegorz Kupiec<\/a>/);
  const mismatch = previousHtml.replace('<p>Redakcja FitPo50</p>', '<p>Inny autor</p>');
  assert.ok(validateArticleHeadContract(mismatch, { profile: 'technical' }).errors.some((e) => e.includes('podpis')));
  assert.throws(() => existingArticleDetails(mismatch), /autora/);
  const mismatchMeta = previousHtml.replace('name="author" content="Redakcja FitPo50"', 'name="author" content="Inny autor"');
  assert.ok(validateArticleHeadContract(mismatchMeta, { profile: 'technical' }).errors.some((e) => e.includes('Meta author')));
});

test('UPDATE zachowuje datę publikacji, a CREATE zachowuje dotychczasową datę', () => {
  const html = '<body class="article-template article--zdrowie"><meta name="author" content="Redakcja FitPo50"><div class="article-byline"><p>Redakcja FitPo50</p></div><script type="application/ld+json">{"@type":"BlogPosting","author":{"@type":"Organization","name":"Redakcja FitPo50","url":"https://fitpo50.pl/"},"datePublished":"2026-04-27T08:00:00+02:00"}</script></body>';
  const previous = existingArticleDetails(html);
  const data = { slug: 'testowy', title: 'Test', category: 'mity', sections: [], sources: [] };
  const updated = normalizePayload(data, null, { existingArticle: previous });
  assert.equal(updated.datePublished, '2026-04-27T08:00:00+02:00');
  assert.equal(updated.dateModified.slice(0, 10), require('../scripts/lib/time').warsawIso().slice(0, 10));
  const created = normalizePayload(data, null);
  assert.equal(created.datePublished.slice(0, 10), require('../scripts/lib/time').warsawIso().slice(0, 10));
});

test('related_articles z JSON ustawia pierwsze karty Czytelni po lokalnej weryfikacji', () => {
  const urls = relatedUrls({
    data: {
      related_articles: [
        { url: 'czy-morsowanie-jest-zdrowe-po-50.html' },
        { href: 'peptydy-co-to-jest-rodzaje-bezpieczenstwo-po-50.html' },
      ],
    },
  });
  assert.deepEqual(urls.slice(0, 2), [
    'czy-morsowanie-jest-zdrowe-po-50.html',
    'peptydy-co-to-jest-rodzaje-bezpieczenstwo-po-50.html',
  ]);
});

test('related_articles odrzuca brakujący URL, kategorię i bieżący artykuł', () => {
  const currentSlug = 'spacer-po-jedzeniu-cukier-po-50';
  const urls = relatedUrls({
    currentSlug,
    title: 'Spacer po jedzeniu a cukier po 50',
    data: {
      related: [
        { url: 'nie-istnieje-lokalnie.html' },
        { url: 'ciekawe.html' },
        { url: `${currentSlug}.html` },
      ],
    },
  });
  assert.equal(urls.includes('nie-istnieje-lokalnie.html'), false);
  assert.equal(urls.includes('ciekawe.html'), false);
  assert.equal(urls.includes(`${currentSlug}.html`), false);
  assert.equal(urls.length, 3);
  assert.equal(new Set(urls).size, 3);
  urls.forEach((href) => assert.equal(fs.existsSync(path.resolve(__dirname, '..', href)), true));
});

test('karty Czytelni zawsze zawierają trzy różne, istniejące artykuły', () => {
  const urls = relatedUrls({
    currentSlug: 'testowy-artykul-z-treningiem',
    data: {
      related: [
        { url: 'ciekawe.html' },
        { url: 'nie-istnieje-lokalnie.html' },
      ],
    },
  });
  assert.equal(urls.length, 3);
  assert.equal(new Set(urls).size, 3);
  urls.forEach((href) => assert.equal(fs.existsSync(path.resolve(__dirname, '..', href)), true));
});

test('artykuł z inną kategorią i wspólnymi słowami wyprzedza tę samą kategorię bez wspólnych słów', () => {
  const urls = relatedUrls({
    currentSlug: 'nowy-testowy-artykul',
    currentCategory: { key: 'ruch', label: 'Ruch' },
    title: 'Szczepionki mRNA COVID a rak po 50',
  });
  assert.equal(urls[0], 'szczepionki-mrna-covid-a-rak.html');
  assert.ok(urls.indexOf('szczepionki-mrna-covid-a-rak.html') < urls.indexOf('spacer-po-jedzeniu-cukier-po-50.html'));
});

test('przy braku wspólnych słów cele internal_link_plan wyprzedzają kandydatów kategorii', () => {
  const urls = relatedUrls({
    currentSlug: 'nowy-testowy-artykul',
    currentCategory: { key: 'ruch', label: 'Ruch' },
    title: 'Qzxv plmnr',
    data: {
      internal_link_plan: [{ target: 'sen-po-50.html' }],
    },
  });
  assert.equal(urls[0], 'sen-po-50.html');
});

test('UPDATE usuwa kartę starej kategorii i aktualizuje kartę porad bez duplikatu', () => {
  const card = '<a href="testowy.html" class="article-index-card reveal" data-article-item data-category="zdrowie" data-order="3"><span class="article-index-card__label">Zdrowie</span></a>';
  const html = `<div class="articles-grid-preview carousel-track">${card}</div>`;
  assert.doesNotMatch(removeCategoryListing(html, 'testowy.html'), /href="testowy.html"/);
  const ctx = { href: 'testowy.html', categoryKey: 'mity', categoryLabel: 'Mity', title: 'Nowy tytuł', readTime: '11 min czytania', excerpt: 'Opis', searchText: 'opis' };
  const updated = upsertPoradyListing(html, ctx);
  assert.equal((updated.match(/href="testowy.html"/g) || []).length, 1);
  assert.match(updated, /data-category="mity"/);
  assert.match(updated, /article-index-card__label">Mity/);
});

test('source with only a publication year never gets an invented January 1 date', () => {
  const [mention] = buildScholarlyMentions([{ label: 'Badanie kohortowe 2024', url: 'https://example.org/study', publication_year: 2024, publication_date: null }]);
  assert.equal(mention.datePublished, '2024');
  assert.notEqual(mention.datePublished, '2024-01-01');
});

test('importer przekazuje rzeczywiste wymiary hero do HTML', () => {
  const payload = normalizePayload({
    title: 'Jak wygląda porcja białka?',
    slug: 'porcja-bialka',
    category: 'jedzenie',
    lead: 'Praktyczne porcje produktów pokazane na talerzu.',
    hero_image: 'porcja-bialka-hero',
    hero_alt: 'Porcje produktów białkowych na stole',
    hero_width: 1080,
    hero_height: 589,
    sources: [],
    sections: [],
  });
  assert.equal(payload.heroWidth, 1080);
  assert.equal(payload.heroHeight, 589);
});

test('importer przenosi zatwierdzony internal_link_plan do walidacji finalnego HTML', () => {
  const plan = [{ target: 'sen-po-50.html', anchor: 'dobry sen', location: 'sections[0].paragraphs_html[0]' }];
  const payload = normalizePayload({
    title: 'Zmiana czasu a sen',
    slug: 'zmiana-czasu-a-sen',
    category: 'ciekawe',
    lead: 'Zmiana czasu może chwilowo wpływać na sen.',
    hero_image: 'zmiana-czasu-hero',
    sections: [],
    sources: [],
    internal_link_plan: plan,
  });
  assert.deepEqual(payload.internalLinkPlan, plan);
});

test('etykiety akcji artykułu nie schodzą poniżej 10 px', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'article.css'), 'utf8');
  assert.match(css, /pdf-hero-download__eyebrow[\s\S]*?font-size:\s*clamp\(0\.625rem,/);
  assert.match(css, /pdf-hero-download__badge::after[\s\S]*?font-size:\s*0\.625rem/);
  assert.doesNotMatch(css, /pdf-hero-download__badge\s*\{[\s\S]*?font-size:\s*0\s*;/);
});

test('wpis llms kończy się dokładnie jednym znakiem nowej linii', () => {
  assert.equal(singleTrailingNewline('wpis\n\n'), 'wpis\n');
  assert.equal(singleTrailingNewline('wpis'), 'wpis\n');
});

test('BlogPosting.citation zachowuje wszystkie źródła także powyżej 12 pozycji', () => {
  const citations = Array.from({ length: 13 }, (_unused, index) => `https://example.org/source-${index + 1}`);
  const html = `<script type="application/ld+json">${JSON.stringify({ '@type': 'BlogPosting', headline: 'Artykuł testowy' })}</script>`;
  const result = upsertBlogPostingSchema(html, {
    wordCount: 100,
    timeRequired: 'PT1M',
    hasKeyTakeaways: false,
    about: [],
    mentions: [],
    citations,
  });
  const schema = JSON.parse(result.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual(schema.citation, citations);
});
