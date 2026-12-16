const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pageKind } = require('./publication-page-kind');
const { validateFaqResearch } = require('./article-evidence');
const { warsawIso } = require('./time');
const { extractMetaModified, hasSubstantiveChange } = require('../date-modified-guard');

const ALLOWED_BASIS = new Set(['GSC_QUERY', 'SOURCE', 'ARTICLE_FACT', 'SAFETY_RULE', 'INTERNAL_LINK_MAP']);
const GENERIC_PATTERNS = [
  /w tym samym kontekście warto też sprawdzić/i,
  /ten temat pomaga lepiej ułożyć kolejny krok po 50/i,
  /warto pamiętać, że/i,
  /co działa i jak zacząć/i,
  /\b(?:todo|tbd|placeholder|wariant\s+\d+)\b/i,
  /\{\{/,
];

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeId(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function parseIds(value) {
  return [...new Set(String(value || '').split(',').map(normalizeId).filter(Boolean))];
}

function safeRelativeFile(value) {
  const normalized = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized || path.isAbsolute(normalized) || normalized.includes('..') || !normalized.endsWith('.html')) return '';
  if (normalized.startsWith('_site/')) return '';
  return normalized;
}

function normalizedPatchText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function validateBasis(basis, label, errors) {
  if (!Array.isArray(basis) || !basis.length) {
    errors.push(`${label}: brak basis[].`);
    return;
  }
  basis.forEach((item, index) => {
    if (!item || typeof item !== 'object' || !ALLOWED_BASIS.has(item.type) || String(item.value || '').trim().length < 8) {
      errors.push(`${label}.basis[${index}]: wymagane type i konkretna value.`);
    }
  });
}

function validateAfterText(after, label, errors) {
  if (typeof after !== 'string' || !after.trim()) {
    errors.push(`${label}: after musi być niepustym, zatwierdzonym tekstem.`);
    return;
  }
  const visibleText = after.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<[^>]*>/g, ' ');
  for (const pattern of GENERIC_PATTERNS) {
    if (pattern.test(visibleText)) errors.push(`${label}: wykryto generyczny tekst lub placeholder (${pattern}).`);
  }
}

function hrefTargets(html) {
  return [...String(html || '').matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)].flatMap((match) => {
    const href = match[1];
    if (href.startsWith('#')) return [];
    try {
      const url = new URL(href, 'https://fitpo50.pl/');
      if (!['fitpo50.pl', 'www.fitpo50.pl'].includes(url.hostname)) return [];
      return [decodeURIComponent(url.pathname).replace(/^\//, '') || 'index.html'];
    } catch (_) { return ['INVALID_URL']; }
  });
}

function validateOperationEvidence(operation, label, errors) {
  const text = (html) => {
    return String(html || '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  };
  const linkOnlySourcePage = String(operation.scope || '').trim() === 'source_page'
    && String(operation.before || '').split(String(operation.before || '')).length === 2
    && String(operation.after || '').includes(String(operation.before || ''))
    && /^\s*<p>\s*(?:Zobacz także|Czytaj także|Sprawdź także):\s*<a\b[^>]*href=["'][^"']+["'][^>]*>[^<]+<\/a>\.\s*<\/p>\s*$/i.test(
      String(operation.after || '').replace(String(operation.before || ''), ''),
    );
  const hasSource = (operation.basis || []).some((basis) => {
    if (basis.type !== 'SOURCE') return false;
    try { return ['https:', 'http:'].includes(new URL(basis.url || basis.value).protocol); } catch (_) { return false; }
  });
  const changedStructuredContent = /<script\b/i.test(String(operation.after)) && operation.after !== operation.before;
  if ((text(operation.after) !== text(operation.before) || changedStructuredContent) && !hasSource && !linkOnlySourcePage) {
    errors.push(`${label}: zmieniona treść wymaga SOURCE basis z URL; sama fraza GSC nie jest dowodem twierdzenia.`);
  }
  const after = String(operation.after || '');
  const questions = [...after.matchAll(/<(h3|summary)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map((match) => text(match[2])).filter((value) => value.endsWith('?'));
  for (const match of after.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (value) => {
        if (!value || typeof value !== 'object') return;
        if (value['@type'] === 'Question' && value.name) questions.push(value.name);
        Object.values(value).forEach((child) => Array.isArray(child) ? child.forEach(walk) : walk(child));
      };
      walk(JSON.parse(match[1]));
    } catch (_) { errors.push(`${label}: niepoprawny JSON-LD.`); }
  }
  const answerBlocks = operation.answer_blocks || [...new Set(questions)].map((question) => ({ question }));
  for (const question of questions) {
    if (!answerBlocks.some((block) => block.question === question)) errors.push(`${label}: FAQ HTML/schema nie ma odpowiednika w answer_blocks: ${question}`);
  }
  errors.push(...validateFaqResearch({ answer_blocks: answerBlocks, faq_research: operation.faq_research || [] },
    warsawIso().slice(0, 10)).map((error) => `${label}: ${error}`));
}

function localLinkAllowed(root, source, target, operation = {}) {
  const explicitMapBasis = (operation.basis || []).some((basis) => basis.type === 'INTERNAL_LINK_MAP'
    && String(basis.value || '').includes(source)
    && String(basis.value || '').includes(target));
  if (explicitMapBasis) return true;
  const file = path.join(root, 'data', 'crosslink-suggestions', source.replace(/\.html$/, '.json'));
  if (fs.existsSync(file)) {
    const map = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (map.slug === source.replace(/\.html$/, '') && (map.suggestions || []).some((item) => hrefTargets(`<a href="${item.href}"></a>`).includes(target))) return true;
  }
  const topology = path.join(root, 'data', 'reports', 'link-topology-report.json');
  if (!fs.existsSync(topology)) return false;
  return (JSON.parse(fs.readFileSync(topology, 'utf8')).weak_pages || []).some((item) =>
    item.target === target && (item.suggested_sources || []).some((entry) => entry.src === source));
}

function validatePatchManifest(manifest, root, selectedIds) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') return { errors: ['Manifest patchy nie jest obiektem.'], items: [] };
  if (manifest.version !== 1) errors.push('Manifest patchy wymaga version=1.');
  if (manifest.status !== 'AWAITING_USER_APPROVAL') errors.push('Manifest musi mieć status AWAITING_USER_APPROVAL.');
  if (!Array.isArray(manifest.items) || !manifest.items.length) errors.push('Manifest nie zawiera items[].');
  const ids = new Set(selectedIds || []);
  const allItems = Array.isArray(manifest.items) ? manifest.items : [];
  const byId = new Map();
  allItems.forEach((item, index) => {
    const id = normalizeId(item && item.id);
    if (!id) errors.push(`items[${index}]: brak ID.`);
    else if (byId.has(id)) errors.push(`Powtórzone ID w manifeście: ${id}.`);
    else byId.set(id, item);
  });
  ids.forEach((id) => {
    if (!byId.has(id)) errors.push(`Zatwierdzone ID nie istnieje w manifeście: ${id}.`);
  });
  const items = [...ids].map((id) => byId.get(id)).filter(Boolean);
  if (!items.length) errors.push('Nie wybrano żadnego poprawnego ID.');
  const touched = new Set();
  const targetOwners = new Map();
  for (const item of allItems) {
    const target = safeRelativeFile(item.file);
    if (targetOwners.has(target)) errors.push(`${target}: dwa zatwierdzone ID próbują zmienić ten sam target.`);
    targetOwners.set(target, normalizeId(item.id));
  }
  items.forEach((item) => {
    const id = normalizeId(item.id);
    if (!/^(BOOST|ROKUJE|NAPRAWA) \d+$/.test(id)) errors.push(`${id || 'MISSING'}: do wdrożenia dopuszczone są wyłącznie konkretne ID BOOST, ROKUJE albo NAPRAWA.`);
    const target = safeRelativeFile(item.file);
    if (!target) errors.push(`${id}: file musi wskazywać źródłowy plik HTML.`);
    if (!Array.isArray(item.operations) || !item.operations.length) errors.push(`${id}: brak konkretnych operations[].`);
    (item.operations || []).forEach((operation, index) => {
      const label = `${id}.operations[${index}]`;
      const file = safeRelativeFile(operation.file || target);
      const scope = String(operation.scope || '').trim();
      const sourcePageOperation = scope === 'source_page';
      if (!file) errors.push(`${label}: nieprawidłowy file.`);
      else touched.add(file);
      if (targetOwners.has(file) && targetOwners.get(file) !== id) errors.push(`${label}: operation.file ${file} należy do ${targetOwners.get(file)}, nie ${id}.`);
      if (scope && !['target', 'source_page'].includes(scope)) errors.push(`${label}: scope musi być target albo source_page.`);
      if (sourcePageOperation) {
        const operationTarget = safeRelativeFile(operation.target_file);
        if (!operationTarget || operationTarget !== target) errors.push(`${label}: source_page wymaga target_file równego item.file (${target || 'MISSING'}).`);
        if (file === target) errors.push(`${label}: source_page musi wskazywać inny plik niż docelowy artykuł.`);
        if (!hrefTargets(operation.after).includes(target)) errors.push(`${label}: source_page musi zawierać link do docelowego artykułu ${target}.`);
      } else if (scope === 'target' && file !== target) {
        errors.push(`${label}: scope=target musi wskazywać item.file ${target}.`);
      } else if (file !== target) {
        errors.push(`${label}: operacja na stronie źródłowej wymaga scope=source_page i target_file.`);
      }
      if (/<!doctype\s+html\b|<html\b/i.test(String(operation.before) + String(operation.after))) errors.push(`${label}: podmiana całego dokumentu jest zabroniona.`);
      if (operation.type !== 'replace_exact') errors.push(`${label}: dozwolone jest wyłącznie replace_exact.`);
      if (typeof operation.before !== 'string' || !operation.before) errors.push(`${label}: brak dokładnego before.`);
      if (normalizedPatchText(operation.before) === normalizedPatchText(operation.after)) errors.push(`${label}: before i after nie zawierają rzeczywistej różnicy.`);
      validateAfterText(operation.after, label, errors);
      validateBasis(operation.basis, label, errors);
      validateOperationEvidence(operation, label, errors);
      if (String(operation.reason || '').trim().length < 12) errors.push(`${label}: reason jest zbyt ogólny.`);
      hrefTargets(operation.after).forEach((href) => {
        if (!safeRelativeFile(href) || !fs.existsSync(path.join(root, href))) errors.push(`${label}: link prowadzi do nieistniejącego celu ${href}.`);
        if (!hrefTargets(operation.before).includes(href) && !localLinkAllowed(root, file, href, operation)) errors.push(`${label}: link ${file} -> ${href} nie pochodzi z mapy lokalnego pipeline'u.`);
      });
    });
    if (target && !(item.operations || []).some((operation) => safeRelativeFile(operation.file || target) === target)
      && !(item.operations || []).some((operation) => String(operation.scope || '').trim() === 'source_page')) {
      errors.push(`${id}: pakiet nie zawiera zmiany w artykule ${target} ani jawnego linkowania source_page do tego celu.`);
    }
  });
  const hashes = manifest.source_hashes;
  if (!hashes || typeof hashes !== 'object' || Array.isArray(hashes)) errors.push('Manifest wymaga source_hashes dla każdego zmienianego pliku.');
  touched.forEach((file) => {
    const abs = path.join(root, file);
    if (!fs.existsSync(abs)) errors.push(`Brak pliku źródłowego: ${file}.`);
    const expected = hashes && hashes[file];
    if (!/^[a-f0-9]{64}$/.test(String(expected || ''))) errors.push(`Brak prawidłowego source_hashes[${file}].`);
    else if (fs.existsSync(abs) && sha256(fs.readFileSync(abs)) !== expected) errors.push(`${file}: plik zmienił się od przygotowania patcha (SHA-256 mismatch).`);
  });
  return { errors, items, touched: [...touched] };
}

function replaceExactlyOnce(html, before, after, label) {
  const first = html.indexOf(before);
  if (first === -1) throw new Error(`${label}: fragment before nie występuje w pliku.`);
  if (html.indexOf(before, first + before.length) !== -1) throw new Error(`${label}: fragment before występuje więcej niż raz.`);
  return `${html.slice(0, first)}${after}${html.slice(first + before.length)}`;
}

function updateModified(html, iso, file) {
  let metaCount = 0;
  let schemaCount = 0;
  let bylineCount = 0;
  const date = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!date) throw new Error(`${file}: dateModified nie zawiera daty ISO.`);
  const displayDate = `${date[3]}.${date[2]}.${date[1]}`;
  const next = html
    .replace(/(<meta\s+property="article:modified_time"\s+content=")[^"]*(")/i, (_match, start, end) => {
      metaCount += 1;
      return `${start}${iso}${end}`;
    })
    .replace(/("dateModified"\s*:\s*")[^"]*(")/g, (_match, start, end) => {
      schemaCount += 1;
      return `${start}${iso}${end}`;
    })
    .replace(/(<div\b[^>]*\bclass=["'][^"']*\barticle-byline\b[^"']*["'][^>]*>[\s\S]*?<p\b[^>]*>\s*Aktualizacja:\s*)[^<]*(<\/p>[\s\S]*?<\/div>)/i, (_match, start, end) => {
      bylineCount += 1;
      return `${start}${displayDate}${end}`;
    });
  if (metaCount !== 1 || schemaCount < 1) throw new Error(`${file}: nie udało się jednoznacznie zaktualizować article:modified_time i dateModified.`);
  if (bylineCount > 1) throw new Error(`${file}: znaleziono więcej niż jeden podpis autora do aktualizacji.`);
  return next;
}

function buildPatchedFiles(manifest, items, root, iso) {
  const contents = new Map();
  const targetFiles = new Set();
  const changedFiles = new Set();
  items.forEach((item) => {
    const target = safeRelativeFile(item.file);
    targetFiles.add(target);
    item.operations.forEach((operation, index) => {
      const file = safeRelativeFile(operation.file || target);
      const current = contents.has(file) ? contents.get(file) : fs.readFileSync(path.join(root, file), 'utf8');
      contents.set(file, replaceExactlyOnce(current, operation.before, operation.after, `${normalizeId(item.id)}.operations[${index}]`));
      changedFiles.add(file);
    });
  });
  targetFiles.forEach((file) => {
    if (!contents.has(file)) contents.set(file, fs.readFileSync(path.join(root, file), 'utf8'));
  });
  const articleFiles = new Set();
  for (const file of changedFiles) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    if (pageKind(source) !== 'unsupported') articleFiles.add(file);
  }
  changedFiles.forEach((file) => {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const current = contents.has(file) ? contents.get(file) : fs.readFileSync(path.join(root, file), 'utf8');
    if (hasSubstantiveChange(source, current)) contents.set(file, updateModified(current, iso, file));
  });
  return {
    contents,
    targetFiles: [...targetFiles],
    changedFiles: [...changedFiles],
    articleFiles: [...articleFiles],
  };
}

function normalizedNeedle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function deploymentNeedle(operation, finalHtml) {
  // A whole-document replacement is subsequently enriched with dates and PDF
  // metadata. Verify that final document, rather than the intermediate draft.
  return normalizedNeedle(/^\s*<!doctype\s+html\b/i.test(operation.after)
    ? finalHtml : operation.after);
}

function buildDeploymentManifest({ manifest, items, contents, targetFiles, iso }) {
  const itemByTarget = new Map(items.map((item) => [safeRelativeFile(item.file), item]));
  return {
    version: 1,
    generated_at: iso,
    status: 'COMMITTED_LOCALLY_AWAITING_LIVE_DEPLOYMENT',
    source_report_generated_at: manifest.report_generated_at || '',
    approved_ids: items.map((item) => normalizeId(item.id)),
    targets: targetFiles.map((file) => {
      const item = itemByTarget.get(file);
      const supportFiles = [...new Set(item.operations.map((operation) => safeRelativeFile(operation.file || file)).filter((operationFile) => operationFile !== file))];
      const supportArticleFiles = supportFiles.filter((support) => pageKind(String(contents.get(support) || '')) !== 'unsupported');
      const needles = item.operations
        .filter((operation) => safeRelativeFile(operation.file || file) === file)
        .map((operation) => deploymentNeedle(operation, contents.get(file)))
        .filter(Boolean);
      return {
        id: normalizeId(item.id),
        file,
        url: `https://fitpo50.pl/${file}`,
        target_changed: item.operations.some((operation) => safeRelativeFile(operation.file || file) === file),
        date_modified: extractMetaModified(String(contents.get(file) || '')) || iso,
        content_needles: needles,
        expected_html_sha256: sha256(Buffer.from(contents.get(file), 'utf8')),
        pdf_url: `https://fitpo50.pl/assets/pdf/${file.replace(/\.html$/, '.pdf')}`,
        source_pages_for_recrawl: supportArticleFiles.map((support) => `https://fitpo50.pl/${support}`),
        source_pages: supportArticleFiles.map((support) => ({
          file: support,
          url: `https://fitpo50.pl/${support}`,
          date_modified: extractMetaModified(String(contents.get(support) || '')) || iso,
          expected_html_sha256: contents.has(support) ? sha256(Buffer.from(contents.get(support), 'utf8')) : '',
          pdf_url: `https://fitpo50.pl/assets/pdf/${support.replace(/\.html$/, '.pdf')}`,
          content_needles: item.operations
            .filter((operation) => safeRelativeFile(operation.file || file) === support)
            .map((operation) => deploymentNeedle(operation, contents.get(support)))
            .filter(Boolean),
        })),
      };
    }),
  };
}

module.exports = {
  buildDeploymentManifest,
  buildPatchedFiles,
  normalizeId,
  parseIds,
  replaceExactlyOnce,
  sha256,
  validatePatchManifest,
  warsawIso,
};
