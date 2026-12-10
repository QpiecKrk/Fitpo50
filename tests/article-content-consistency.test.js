const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { validateArticleContract } = require('../scripts/article-contract-check');
const { validateArticleHeadContract } = require('../scripts/lib/article-head-contract');
const { validateAnswerFirstParagraphs, validateArticleTables, validateQuestionHeadings, validateSourcesListMarkup, validateUnlinkedArticlePrompts } = require('../scripts/validate-article-standard');
const { extractMetaModified } = require('../scripts/date-modified-guard');
const { extractPreloadHeroHref } = require('../scripts/predeploy-gate');
const checkReport = (html) => {
  const run = spawnSync('python3', [path.join(__dirname, '../scripts/article-content-consistency.py'), '--stdin'], { input: html, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};
const check = (html) => checkReport(html).errors;
function fixture({ faq = 'Odpowiedź widoczna.', citation = 'https://example.org/source', links = true } = {}) {
 const bodyLinks = links ? [1,2,3,4].map(n => `<p><a href="article-${n}.html">Temat ${n}</a></p>`).join('') : '';
 const sections = [1,2,3,4,5,6].map(n => `<h2>Sekcja ${n}</h2><p>Konkretny opis sekcji.</p><figure><picture><source type="image/avif" srcset="./assets/section-${n}.avif"><source type="image/webp" srcset="./assets/section-${n}.webp"><img src="./assets/section-${n}.jpg" alt="Konkretny opis ilustracji numer ${n}" width="1200" height="675"></picture><figcaption>Konkretny podpis ilustracji numer ${n} związanej z sekcją.</figcaption></figure>`).join('');
 return `<script type="application/ld+json">${JSON.stringify({'@graph':[{'@type':'BlogPosting',citation:[citation]},{'@type':'FAQPage',mainEntity:[{'@type':'Question',name:'Pytanie?',acceptedAnswer:{'@type':'Answer',text:faq}}]}]})}</script><nav>${[1,2,3,4].map(n=>`<a href="menu-${n}.html">Menu</a>`).join('')}</nav><section class="article-intro-grid"><div class="article-hero"><picture><source type="image/avif" srcset="./assets/hero.avif"><source type="image/webp" srcset="./assets/hero.webp"><img src="./assets/hero.jpg" alt="Konkretny obraz główny artykułu" width="1200" height="675"></picture></div></section><article class="article-content">${bodyLinks}${sections}<section class="faq-section"><article class="faq-item"><h3>Pytanie?</h3><p>Odpowiedź widoczna.</p></article></section><h2 id="zrodla">Źródła</h2><ol><li><a href="https://example.org/source">Źródło</a></li></ol></article>`;
}
test('matching visible FAQ and citations pass, including @graph', () => assert.deepEqual(check(fixture()), []));
test('stale FAQ answer blocks even when the question is identical', () => assert.ok(check(fixture({faq:'Inna dawka leku.'})).some(e=>e.includes('FAQ'))));
test('citation must equal the visible bibliography', () => assert.ok(check(fixture({citation:'https://example.org/other'})).some(e=>e.includes('citation'))));
test('navigation cannot satisfy contextual linking and fewer than two links is only a warning', () => {
 const report = checkReport(fixture({links:false}));
 assert.deepEqual(report.errors, []);
 assert.ok(report.warnings.some(e=>e.includes('kontekst')));
});
test('search result URL is not a bibliographic source', () => assert.ok(check(fixture().replaceAll('https://example.org/source','https://pubmed.ncbi.nlm.nih.gov/?term=fascia')).some(e=>e.includes('wyszukiwania'))));
test('malformed JSON-LD fails closed', () => assert.ok(check(fixture()+'<script type="application/ld+json">{bad}</script>').some(e=>e.includes('JSON-LD'))));
test('duplicate FAQPage is reported explicitly even with identical answers', () => {
 const duplicate = '<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[]}</script>';
 assert.ok(check(fixture()+duplicate).some(e=>e.includes('więcej niż jeden FAQPage')));
});
test('article section count follows the topic instead of an arbitrary minimum', () => {
 const html = fixture().replace(/<h2>Sekcja 6<\/h2>[\s\S]*?<\/figure>/, '');
 assert.deepEqual(check(html), []);
});
test('article without any substantive H2 section is blocked', () => {
 const html = fixture().replace(/<h2>Sekcja \d<\/h2>[\s\S]*?<\/figure>/g, '');
 assert.ok(check(html).some(e=>e.includes('żadnej głównej sekcji')));
});
test('each substantive section requires its own complete picture and caption', () => {
 const html = fixture().replace('<source type="image/avif" srcset="./assets/section-3.avif">', '');
 const errors = check(html).join('\n');
  assert.match(errors, /Sekcja 3.*AVIF/);
});
test('a substantive section may contain an additional distinct reviewed image', () => {
 const extra = '<figure><picture><source type="image/avif" srcset="./assets/section-1-extra.avif"><source type="image/webp" srcset="./assets/section-1-extra.webp"><img src="./assets/section-1-extra.jpg" alt="Druga konkretna ilustracja uzupełniająca sekcję pierwszą" width="1200" height="675"></picture><figcaption>Drugi konkretny podpis ilustracji, która wnosi nową informację do sekcji.</figcaption></figure>';
 const html = fixture().replace('<figcaption>Konkretny podpis ilustracji numer 1 związanej z sekcją.</figcaption></figure>', '<figcaption>Konkretny podpis ilustracji numer 1 związanej z sekcją.</figcaption></figure>'+extra);
 assert.deepEqual(check(html), []);
});
test('legacy Q&A and reading helper headings are not treated as substantive sections', () => {
 const helpers = '<h2>Szybkie odpowiedzi (Q&A)?</h2><h2>Szybkie odpowiedzi (AEO)?</h2><div class="qa-grid"><h2>Cytaty do zapamiętania?</h2><h2>Cytaty do zapamiętania (GEO)?</h2><h2>W skrócie (AI)?</h2><h2>W skrócie (AIO)?</h2><h2>Czytaj też?</h2></div>';
 const html = fixture().replace('<section class="faq-section">', `${helpers}<section class="faq-section">`);
 assert.deepEqual(check(html), []);
});
test('utility section marker excludes a practical helper section from the primary image contract', () => {
 const utility = '<h2 data-section-role="utility">Plan na pierwszy tydzień po zmianie czasu</h2><p>Praktyczna lista działań na kolejne dni.</p>';
 const html = fixture().replace('<section class="faq-section">', `${utility}<section class="faq-section">`);
 assert.deepEqual(check(html), []);
});
test('HTML standard validator skips question and answer-first contracts only for marked utility headings', () => {
 const html = '<h2 data-section-role="utility">Plan praktyczny</h2><ul><li>Dzień pierwszy</li></ul><h2>Co zrobić najpierw?</h2><p>Najpierw zachowaj stałą porę pobudki, aby łagodnie ustabilizować rytm dnia po zmianie czasu.</p>';
 const errors = [];
 validateQuestionHeadings(html, errors);
 validateAnswerFirstParagraphs(html, errors);
 assert.deepEqual(errors, []);
});
test('invalid image dimensions are reported without crashing the validator', () => {
 const html = fixture().replace('width="1200" height="675"', 'width="undefined" height="675"');
 const errors = check(html);
 assert.ok(errors.some(e => e.includes('width/height')));
});
test('head validator accepts equivalent meta attributes in a different order', () => {
 const description = 'To jest poprawny opis artykułu, który ma odpowiednią długość, pełne zdanie i zachowuje spójność we wszystkich wymaganych polach metadanych serwisu.';
 const html = `<title>Poprawny tytuł artykułu | FitPo50</title>
 <meta content="${description}" name="description">
 <meta content="${description}" property="og:description">
 <meta content="${description}" name="twitter:description">
 <meta content="Tytuł" property="og:title"><meta content="Tytuł" name="twitter:title">
 <meta content="https://fitpo50.pl/assets/hero.jpg" property="og:image"><meta content="https://fitpo50.pl/assets/hero.jpg" name="twitter:image">
 <meta content="2026-09-30T10:00:00+02:00" property="article:published_time">
 <meta content="2026-09-30T11:00:00+02:00" property="article:modified_time">
 <meta content="Redakcja FitPo50" name="author">
 <meta content="Redakcja FitPo50" property="article:author">
 <script type="application/ld+json">${JSON.stringify({'@type':'BlogPosting',author:{'@type':'Organization',name:'Redakcja FitPo50'},description,datePublished:'2026-09-30T10:00:00+02:00',dateModified:'2026-09-30T11:00:00+02:00',speakable:{'@type':'SpeakableSpecification',cssSelector:['#quick-answer']}})}</script>
 <script type="application/ld+json">${JSON.stringify({'@type':'BreadcrumbList',itemListElement:[]})}</script>`;
 assert.deepEqual(validateArticleHeadContract(html).errors, []);
});
test('publication contract blocks tables without the responsive wrapper', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-table-contract-'));
 const file = path.join(dir, 'article.html');
 fs.writeFileSync(file, `${fixture()}<table><caption>Plan</caption></table>`);
 const errors = validateArticleContract(file).errors.join('\n');
 assert.match(errors, /Tabele bez kontenera \.article-table-wrap: 1\/1/);
});
test('main article validator blocks missing table wrapper and scope attributes', () => {
 const errors = [];
 validateArticleTables('<table><caption>Plan</caption><thead><tr><th>Dzień</th></tr></thead><tbody><tr><th>1</th></tr></tbody></table>', errors);
 const message = errors.join('\n');
 assert.match(message, /Tabele bez kontenera \.article-table-wrap: 1\/1/);
 assert.match(message, /thead bez scope=col/);
 assert.match(message, /tbody bez scope=row/);
});
test('main article validator accepts semantic table with reordered wrapper attributes', () => {
 const errors = [];
 validateArticleTables('<div role="region" class="card article-table-wrap" tabindex="0"><table><caption>Plan</caption><thead><tr><th data-kind="day" scope="col">Dzień</th></tr></thead><tbody><tr><th class="row" scope="row">1</th></tr></tbody></table></div>', errors);
 assert.deepEqual(errors, []);
});
test('sources-list class cannot be nested on a generic wrapper', () => {
 const errors = [];
 validateSourcesListMarkup('<div class="sources-list"><h2>Źródła</h2><ol class="sources-list"><li>Źródło</li></ol></div>', errors);
 assert.match(errors.join('\n'), /wyłącznie na elemencie <ol>/);
});
test('article prompt that promises another guide must contain a link', () => {
 const errors = [];
 validateUnlinkedArticlePrompts('<p>Zobacz nasz pełny artykuł o tym, jak zmniejszyć obwód pasa.</p>', errors);
 assert.match(errors.join('\n'), /nie zawiera linku/);

 const linkedErrors = [];
 validateUnlinkedArticlePrompts('<p>Zobacz nasz pełny artykuł o tym, <a href="jak-zmniejszyc-obwod-pasa.html">jak zmniejszyć obwód pasa</a>.</p>', linkedErrors);
 assert.deepEqual(linkedErrors, []);
});
test('article stylesheet wraps long source URLs on mobile', () => {
 const css = fs.readFileSync(path.join(__dirname, '../article.css'), 'utf8');
 assert.match(css, /\.sources-list a\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/s);
});
test('publication contract accepts quick-answer and key-takeaways with reordered attributes', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpo50-reordered-sections-'));
 const file = path.join(dir, 'article.html');
 const html = fixture()
   .replace('<article class="article-content">', '<article class="article-content"><section aria-label="Szybka odpowiedź" id="quick-answer" class="quick-answer reveal"><p>Odpowiedź.</p></section><section data-ai-summary="editorial" class="key-takeaways reveal"><p>Wnioski.</p></section>')
   .replace('<table><caption>Plan</caption></table>', '');
 fs.writeFileSync(file, html);
 const errors = validateArticleContract(file).errors.join('\n');
 assert.doesNotMatch(errors, /Brak sekcji (quick-answer|key-takeaways)/);
});
test('date-modified guard accepts reordered meta attributes', () => {
 assert.equal(extractMetaModified('<meta content="2026-09-30T14:30:00+02:00" property="article:modified_time">'), '2026-09-30T14:30:00+02:00');
});
test('predeploy hero contract accepts reordered preload attributes', () => {
 assert.equal(
   extractPreloadHeroHref('<link as="image" fetchpriority="high" href="./assets/hero.webp" rel="preload">'),
   './assets/hero.webp',
 );
});
