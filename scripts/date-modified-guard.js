#!/usr/bin/env node

const { spawnSync } = require('child_process');
const { firstTagAttribute } = require('./lib/article-head-contract');

function run(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8' });
}

function changedFiles() {
  const selected = require('./lib/change-scope').selectedFiles();
  if (selected) return selected;
  const diff = run('git', ['diff', '--name-only', 'origin/main...HEAD']);
  if (diff.status !== 0) {
    const msg = String(diff.stderr || diff.stdout || '').trim();
    throw new Error(`Nie udało się odczytać diff origin/main...HEAD: ${msg}`);
  }
  return String(diff.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function isArticleHtml(file) {
  const normalized = String(file || '').trim();
  if (!normalized.endsWith('.html')) return false;
  if (normalized.startsWith('_site/')) return false;
  const blocked = new Set([
    'article-template-bento.html',
    'index.html',
    'porady.html',
    'jedzenie.html',
    'zdrowie.html',
    'rusz-sie.html',
    'ciekawe.html',
    'o-mnie.html',
    'kontakt.html',
    'narzedzia.html',
    'polityka-prywatnosci.html',
  ]);
  return !blocked.has(normalized);
}

function getFileAtRef(ref, file) {
  const res = run('git', ['show', `${ref}:${file}`]);
  if (res.status !== 0) return '';
  return String(res.stdout || '');
}

const INLINE_TAGS = /<\/?(?:a|strong|em|b|i|span|sup|sub|abbr|mark|small|code)\b[^>]*>/gi;
const OMITTED_CLASSES = new Set([
  'article-byline',
  'share-article-section',
  'article-related-links',
  'article-crosslinks-auto',
  'topic-hub-backlink',
  'article-kicker-card__date',
  'pdf-hero-download',
]);

function tagTokens(value) {
  return /<\/?([a-z][\w:-]*)\b[^>]*>/gi;
}

function findClosingTag(value, tagName, fromIndex) {
  const expression = tagTokens(value);
  expression.lastIndex = fromIndex;
  let depth = 1;
  let token;
  while ((token = expression.exec(value))) {
    if (token[1].toLowerCase() !== tagName.toLowerCase()) continue;
    const rawTag = token[0];
    const closing = /^<\//.test(rawTag);
    const selfClosing = /\/\s*>$/.test(rawTag);
    if (closing) depth -= 1;
    else if (!selfClosing) depth += 1;
    if (depth === 0) return { start: token.index, end: expression.lastIndex };
  }
  return null;
}

function hasClass(attributeText, expected) {
  const match = String(attributeText || '').match(/\bclass\s*=\s*(["'])(.*?)\1/i);
  return match ? match[2].split(/\s+/).some((name) => expected.has(name)) : false;
}

function removeMatchingElements(value, predicate) {
  let output = String(value || '');
  const opening = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  let searchFrom = 0;
  while (searchFrom < output.length) {
    opening.lastIndex = searchFrom;
    let match = opening.exec(output);
    while (match && !predicate(match[1].toLowerCase(), match[2], match[0])) match = opening.exec(output);
    if (!match) break;
    const tagName = match[1].toLowerCase();
    const endOfOpen = opening.lastIndex;
    if (/\/\s*>$/.test(match[0])) {
      output = `${output.slice(0, match.index)} ${output.slice(endOfOpen)}`;
      searchFrom = match.index + 1;
      continue;
    }
    const closing = findClosingTag(output, tagName, endOfOpen);
    if (!closing) {
      searchFrom = endOfOpen;
      continue;
    }
    output = `${output.slice(0, match.index)} ${output.slice(closing.end)}`;
    searchFrom = match.index + 1;
  }
  return output;
}

function removeClassBlocksWithHeading(value, className, headingPattern) {
  let output = String(value || '');
  const opening = /<([a-z][\w:-]*)\b([^>]*)>/gi;
  const expectedClass = new Set([className]);
  let searchFrom = 0;
  while (searchFrom < output.length) {
    opening.lastIndex = searchFrom;
    let match = opening.exec(output);
    while (match && !hasClass(match[2], expectedClass)) match = opening.exec(output);
    if (!match) break;
    const endOfOpen = opening.lastIndex;
    const closing = findClosingTag(output, match[1], endOfOpen);
    if (!closing) {
      searchFrom = endOfOpen;
      continue;
    }
    const inner = output.slice(endOfOpen, closing.start);
    if (headingPattern.test(inner)) {
      output = `${output.slice(0, match.index)} ${output.slice(closing.end)}`;
      searchFrom = match.index + 1;
    } else {
      searchFrom = endOfOpen;
    }
  }
  return output;
}

function selectedContent(raw) {
  const source = String(raw || '');
  const articleOpening = /<article\b[^>]*>/i.exec(source);
  if (articleOpening) {
    const articleStart = articleOpening.index + articleOpening[0].length;
    const articleClosing = findClosingTag(source, 'article', articleStart);
    if (articleClosing) return source.slice(articleStart, articleClosing.start);
    const mainOpening = /<main\b[^>]*>/i.exec(source);
    const mainClosing = mainOpening && findClosingTag(source, 'main', mainOpening.index + mainOpening[0].length);
    if (mainClosing) {
      const articleSlice = source.slice(articleStart, mainClosing.start);
      const nestedArticles = [...articleSlice.matchAll(/<article\b[^>]*>/gi)].length;
      const lastClose = [...articleSlice.matchAll(/<\/article\s*>/gi)].at(-1);
      if (nestedArticles > 0 && lastClose) return source.slice(articleStart, articleStart + lastClose.index);
    }
  }
  for (const tagName of ['main', 'body']) {
    const opening = new RegExp(`<${tagName}\\b[^>]*>`, 'i').exec(source);
    if (!opening) continue;
    const closing = findClosingTag(source, tagName, opening.index + opening[0].length);
    if (closing) return source.slice(opening.index + opening[0].length, closing.start);
  }
  return '';
}

function visibleText(raw) {
  return String(raw || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, ' ')
    .replace(INLINE_TAGS, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function strippedDocument(raw, removeFigures) {
  let body = String(raw || '');
  body = body.replace(/<!--[\s\S]*?-->/g, ' ');
  body = body.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ');
  body = body.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');
  body = body.replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, ' ');
  body = body.replace(/<!--\s*PDF_DOWNLOAD_BUTTON_START\s*-->[\s\S]*?<!--\s*PDF_DOWNLOAD_BUTTON_END\s*-->/gi, ' ');
  body = removeClassBlocksWithHeading(body, 'sources-list', /<h[1-6]\b[^>]*>\s*Czytaj dalej w FitPo50\s*<\/h[1-6]\s*>/i);
  return removeMatchingElements(body, (tag, attributes) => (removeFigures && tag === 'figure')
    || tag === 'nav'
    || tag === 'footer'
    || hasClass(attributes, OMITTED_CLASSES));
}

function substantiveText(raw) {
  const body = selectedContent(strippedDocument(raw, true));
  return visibleText(body);
}

function captionCounts(raw) {
  const body = strippedDocument(raw, false);
  const counts = new Map();
  for (const match of body.matchAll(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption\s*>/gi)) {
    const caption = visibleText(match[1]);
    if (caption) counts.set(caption, (counts.get(caption) || 0) + 1);
  }
  return counts;
}

function captionsChanged(previousRaw, nextRaw) {
  const previous = captionCounts(previousRaw);
  const next = captionCounts(nextRaw);
  let removed = 0;
  let added = 0;
  for (const [caption, count] of previous) removed += Math.max(0, count - (next.get(caption) || 0));
  for (const [caption, count] of next) added += Math.max(0, count - (previous.get(caption) || 0));
  return removed > 0 && added > 0;
}

function extractMetaModified(raw) {
  return firstTagAttribute(String(raw || ''), 'meta', 'property', 'article:modified_time', 'content');
}

function extractSchemaModified(raw) {
  for (const m of String(raw || '').matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(String(m[1] || '').trim());
      const nodes = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const type = node['@type'];
        const isBlog = type === 'BlogPosting' || (Array.isArray(type) && type.includes('BlogPosting'));
        if (!isBlog) continue;
        return String(node.dateModified || '').trim();
      }
    } catch (_err) {
      continue;
    }
  }
  return '';
}

function hasSubstantiveChange(prevRaw, nextRaw) {
  return substantiveText(prevRaw) !== substantiveText(nextRaw) || captionsChanged(prevRaw, nextRaw);
}

function main() {
  const files = changedFiles().filter(isArticleHtml);
  if (!files.length) {
    console.log('[PASS] date-modified-guard - brak zmian w stronach artykułów.');
    return;
  }

  const errors = [];
  for (const file of files) {
    const prevRaw = getFileAtRef(process.env.FITPO50_PUSH_BASE || 'origin/main', file);
    const nextRaw = getFileAtRef('HEAD', file);
    if (!prevRaw || !nextRaw) continue;
    if (!hasSubstantiveChange(prevRaw, nextRaw)) continue;

    const prevMeta = extractMetaModified(prevRaw);
    const nextMeta = extractMetaModified(nextRaw);
    const prevSchema = extractSchemaModified(prevRaw);
    const nextSchema = extractSchemaModified(nextRaw);

    if (prevMeta === nextMeta) {
      errors.push(`${file}: zmieniono treść artykułu, ale article:modified_time nie został zaktualizowany.`);
    }
    if (prevSchema === nextSchema) {
      errors.push(`${file}: zmieniono treść artykułu, ale BlogPosting.dateModified nie został zaktualizowany.`);
    }
  }

  if (errors.length) {
    console.log('\n[FAIL] date-modified-guard');
    for (const err of errors) console.log(`- ${err}`);
    process.exit(1);
  }

  console.log(`[PASS] date-modified-guard - sprawdzono pliki: ${files.length}`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[FAIL] date-modified-guard -> ${err.message || err}`);
    process.exit(1);
  }
}

module.exports = {
  substantiveText,
  captionsChanged,
  extractMetaModified,
  extractSchemaModified,
  hasSubstantiveChange,
  isArticleHtml,
};
