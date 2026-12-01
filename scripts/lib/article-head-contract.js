const fs = require('fs');
const { POLICY, utils } = require('./article-policy');

function firstMatch(raw, regex) {
  const m = String(raw || '').match(regex);
  return m ? String(m[1] || '').trim() : '';
}

function firstTagAttribute(raw, tagName, selectorAttribute, selectorValue, targetAttribute) {
  const tagRx = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  const selectorRx = new RegExp(`\\b${selectorAttribute}\\s*=\\s*["']${selectorValue.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}["']`, 'i');
  const targetRx = new RegExp(`\\b${targetAttribute}\\s*=\\s*["']([^"']*)["']`, 'i');
  for (const match of String(raw || '').matchAll(tagRx)) {
    if (!selectorRx.test(match[0])) continue;
    return String(match[0].match(targetRx)?.[1] || '').trim();
  }
  return '';
}

function validateBlogPostingAuthor(author) {
  if (!author || typeof author !== 'object' || Array.isArray(author)) {
    return ['BlogPosting.author musi być pojedynczym obiektem Person albo zatwierdzoną Organization.'];
  }

  const authorType = String(author['@type'] || '').trim();
  const authorName = String(author.name || '');
  if (authorType === 'Organization') {
    return authorName === 'Redakcja FitPo50'
      ? []
      : ['BlogPosting.author typu Organization jest dozwolony wyłącznie dla dokładnej nazwy „Redakcja FitPo50”.'];
  }
  if (authorType !== 'Person') {
    return [`BlogPosting.author ma niedozwolony typ „${authorType || '(brak)'}” (wymagane Person albo zatwierdzona Organization).`];
  }
  if (!authorName.trim() || /fitpo50/i.test(authorName)) {
    return ['BlogPosting.author typu Person musi wskazywać realnego autora, nie nazwę serwisu.'];
  }
  return [];
}

function formatDisplayDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : '';
}

function outerArticleEnd(raw) {
  return String(raw || '').lastIndexOf('</article>');
}

function validateVisibleArticleByline(raw, blogPostingNode) {
  const errors = [];
  const meta = String(raw || '').match(/<p\b[^>]*\bclass=["'][^"']*\barticle-kicker-card__meta\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
  if (!meta) {
    errors.push('Brak article-kicker-card__meta.');
  } else if (!/^\s*<span\b[^>]*\bclass=["'][^"']*\barticle-kicker-card__category-pill\b[^"']*["'][^>]*>[\s\S]*?<\/span>\s*<span>[^<]+<\/span>\s*$/i.test(meta[1])) {
    errors.push('Nagłówek artykułu może zawierać tylko kategorię i czas czytania.');
  }

  const end = outerArticleEnd(raw);
  if (end < 0) {
    errors.push('Brak końca głównego article-content.');
    return errors;
  }
  const content = String(raw).slice(0, end);
  const byline = content.match(/<div\b[^>]*\bclass=["'][^"']*\barticle-byline\b[^"']*["'][^>]*>[\s\S]*?<\/div>\s*$/i);
  if (!byline) {
    errors.push('Brak widocznego podpisu autora i dat na końcu artykułu.');
    return errors;
  }
  const expected = [
    String(blogPostingNode?.author?.name || ''),
    `Opublikowano: ${formatDisplayDate(blogPostingNode?.datePublished)}`,
    `Aktualizacja: ${formatDisplayDate(blogPostingNode?.dateModified)}`,
  ];
  const lines = [...byline[0].matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => String(match[1]).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
  if (lines.length !== 3 || lines.some((line, index) => line !== expected[index])) {
    errors.push('Widoczny podpis autora i daty musi mieć trzy zgodne linie na końcu artykułu.');
  }
  return errors;
}

function validateArticleHeadContract(raw, opts = {}) {
  const errors = [];
  const warnings = [];
  const limits = {
    titleMax: POLICY.TITLE.MAX,
    descriptionMin: POLICY.WORDS.SEO_DESCRIPTION_MIN,
    descriptionMax: POLICY.WORDS.SEO_DESCRIPTION_MAX,
    ...opts,
  };

  const title = firstMatch(raw, /<title>([^<]+)<\/title>/i);
  const ogTitle = firstTagAttribute(raw, 'meta', 'property', 'og:title', 'content');
  const twitterTitle = firstTagAttribute(raw, 'meta', 'name', 'twitter:title', 'content');
  const ogImage = firstTagAttribute(raw, 'meta', 'property', 'og:image', 'content');
  const twitterImage = firstTagAttribute(raw, 'meta', 'name', 'twitter:image', 'content');
  if (!title) {
    errors.push('Brak tagu <title>.');
  } else {
    if (opts.profile !== 'technical' && title.length > limits.titleMax) {
      errors.push(`<title> przekracza ${limits.titleMax} znaków (jest ${title.length}).`);
    }
    if (/\s[–-]\s*\|\s*fitpo50\s*$/i.test(title)) {
      errors.push('<title> ma podwójny separator przed "| FitPo50" (np. "– |").');
    }
  }

  if (ogTitle && /przewodnik\s*[–-]\s*praktyczny\s+przewodnik/i.test(ogTitle)) {
    warnings.push('Duplikacja frazy w tytule (np. "przewodnik – praktyczny przewodnik").');
  }
  if (twitterTitle && /przewodnik\s*[–-]\s*praktyczny\s+przewodnik/i.test(twitterTitle)) {
    warnings.push('Duplikacja frazy w twitter:title (np. "przewodnik – praktyczny przewodnik").');
  }

  const titleBase = title.replace(/\s*\|\s*FitPo50\s*$/i, '').trim();
  if (titleBase && ogTitle && titleBase !== ogTitle) {
    warnings.push('Niespójny tytuł: <title> (bez "| FitPo50") != og:title.');
  }
  if (titleBase && twitterTitle && titleBase !== twitterTitle) {
    warnings.push('Niespójny tytuł: <title> (bez "| FitPo50") != twitter:title.');
  }

  if (ogImage && !/\.jpg(?:\?|#|$)/i.test(ogImage)) {
    warnings.push('og:image powinno wskazywać plik .jpg (kompatybilność social scraperów).');
  }
  if (twitterImage && !/\.jpg(?:\?|#|$)/i.test(twitterImage)) {
    warnings.push('twitter:image powinno wskazywać plik .jpg (kompatybilność social scraperów).');
  }

  const metaDescription = firstTagAttribute(raw, 'meta', 'name', 'description', 'content');
  const ogDescription = firstTagAttribute(raw, 'meta', 'property', 'og:description', 'content');
  const twitterDescription = firstTagAttribute(raw, 'meta', 'name', 'twitter:description', 'content');

  let schemaDescription = '';
  let blogPostingNode = null;
  let hasBreadcrumbList = false;
  const scripts = [...String(raw || '').matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const scriptMatch of scripts) {
    try {
      const parsed = JSON.parse(String(scriptMatch[1] || '').trim());
      const nodes = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const type = node['@type'];
        const isBreadcrumb = type === 'BreadcrumbList' || (Array.isArray(type) && type.includes('BreadcrumbList'));
        if (isBreadcrumb) hasBreadcrumbList = true;
        const isBlogPosting = type === 'BlogPosting' || (Array.isArray(type) && type.includes('BlogPosting'));
        if (!isBlogPosting) continue;
        if (!blogPostingNode) blogPostingNode = node;
        if (!schemaDescription) schemaDescription = String(node.description || '').trim();
      }
    } catch (_err) {
      // ignore invalid json-ld here; other validators handle it
    }
  }

  if (!metaDescription) {
    errors.push('Brak <meta name="description">.');
  } else {
    if (opts.profile !== 'technical' && (metaDescription.length < limits.descriptionMin || metaDescription.length > limits.descriptionMax)) {
      errors.push(`meta description poza zakresem ${limits.descriptionMin}-${limits.descriptionMax} znaków (jest ${metaDescription.length}).`);
    }
    if (opts.profile !== 'technical' && !/[.!?]$/.test(metaDescription)) {
      errors.push('meta description wygląda na urwany: powinien kończyć się ".", "!" lub "?".');
    }
  }

  if (!ogDescription) warnings.push('Brak og:description.');
  if (!twitterDescription) warnings.push('Brak twitter:description.');
  if (!schemaDescription) warnings.push('Brak BlogPosting.description w schema JSON-LD.');

  const articlePublishedTime = firstTagAttribute(raw, 'meta', 'property', 'article:published_time', 'content');
  const articleModifiedTime = firstTagAttribute(raw, 'meta', 'property', 'article:modified_time', 'content');
  if (!articlePublishedTime || !POLICY.PATTERNS.ISO_DATE_TZ.test(articlePublishedTime)) {
    errors.push('Brak lub niepoprawne article:published_time (wymagane pełne ISO 8601 z TZ).');
  }
  if (!articleModifiedTime || !POLICY.PATTERNS.ISO_DATE_TZ.test(articleModifiedTime)) {
    errors.push('Brak lub niepoprawne article:modified_time (wymagane pełne ISO 8601 z TZ).');
  }

  if (!blogPostingNode) {
    errors.push('Brak schema BlogPosting.');
  } else {
    errors.push(...validateBlogPostingAuthor(blogPostingNode.author));
    const authorName = String(blogPostingNode.author?.name || '');
    const metaAuthor = firstTagAttribute(raw, 'meta', 'name', 'author', 'content');
    const articleAuthor = firstTagAttribute(raw, 'meta', 'property', 'article:author', 'content');
    if (metaAuthor !== authorName || (articleAuthor && articleAuthor !== authorName)) {
      errors.push('Meta author i article:author muszą być zgodne z BlogPosting.author.name.');
    }
    if (blogPostingNode.author?.['@type'] === 'Person' && authorName === 'Grzegorz Kupiec') {
      if (blogPostingNode.author['@id'] !== 'https://fitpo50.pl/o-mnie.html#grzegorz-kupiec'
        || blogPostingNode.author.url !== 'https://fitpo50.pl/o-mnie.html') {
        errors.push('Autor Grzegorz Kupiec musi wskazywać właściwe @id i URL strony autora.');
      }
      const byline = String(raw).match(/<div\b[^>]*class="article-byline"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
      if (!/<a\b[^>]*href=["']\/o-mnie\.html["'][^>]*>\s*Grzegorz Kupiec\s*<\/a>/i.test(byline)) {
        errors.push('Podpis Grzegorz Kupiec musi linkować do /o-mnie.html.');
      }
    }
    const datePublished = String(blogPostingNode.datePublished || '').trim();
    const dateModified = String(blogPostingNode.dateModified || '').trim();
    if (!datePublished || !POLICY.PATTERNS.ISO_DATE_TZ.test(datePublished)) {
      errors.push('Brak lub niepoprawne BlogPosting.datePublished (wymagane pełne ISO 8601 z TZ).');
    }
    if (!dateModified || !POLICY.PATTERNS.ISO_DATE_TZ.test(dateModified)) {
      errors.push('Brak lub niepoprawne BlogPosting.dateModified (wymagane pełne ISO 8601 z TZ).');
    }
    if (/\barticle-template\b/i.test(raw) || /\barticle-kicker-card__meta\b/i.test(raw)) {
      errors.push(...validateVisibleArticleByline(raw, blogPostingNode));
    }
    const speakable = blogPostingNode.speakable && typeof blogPostingNode.speakable === 'object'
      ? blogPostingNode.speakable
      : null;
    const selectors = speakable
      ? (Array.isArray(speakable.cssSelector) ? speakable.cssSelector : [speakable.cssSelector]).filter(Boolean).map((s) => String(s).trim())
      : [];
    if (!selectors.length) {
      errors.push('Brak BlogPosting.speakable.cssSelector.');
    } else {
      const hasQuickAnswer = selectors.includes('#quick-answer') || selectors.includes('#quick-answer p');
      if (!hasQuickAnswer) errors.push('BlogPosting.speakable musi wskazywać #quick-answer lub #quick-answer p.');
    }
  }

  if (!hasBreadcrumbList) {
    errors.push('Brak schema BreadcrumbList.');
  }

  const normMeta = utils.strictNormalize(metaDescription);
  const normOg = utils.strictNormalize(ogDescription);
  const normTwitter = utils.strictNormalize(twitterDescription);
  const normSchema = utils.strictNormalize(schemaDescription);

  if (normMeta && normOg && normMeta !== normOg) {
    errors.push('Niespójny opis: meta description != og:description.');
  }
  if (normMeta && normTwitter && normMeta !== normTwitter) {
    errors.push('Niespójny opis: meta description != twitter:description.');
  }
  if (normMeta && normSchema && normMeta !== normSchema) {
    errors.push('Niespójny opis: meta description != BlogPosting.description.');
  }

  return { errors, warnings };
}

function validateArticleHeadFile(filePath, opts = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return validateArticleHeadContract(raw, opts);
}

module.exports = {
  firstMatch,
  firstTagAttribute,
  validateBlogPostingAuthor,
  validateVisibleArticleByline,
  validateArticleHeadContract,
  validateArticleHeadFile,
};
