'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CONTRACT, imageInventoryHash, reviewEnvelope, technicalEvidenceIsClean, validateVisualReview } = require('./article-visual-review');
const { pageKind } = require('./publication-page-kind');
const { spawnSync } = require('node:child_process');
const { resolveWorkspaceProjectRoot } = require('./temp-workspace');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isSha256(value) {
  return /^[a-f0-9]{64}$/.test(String(value || ''));
}

function isInsideRoot(root, target) {
  const canonical = (value) => {
    const resolved = path.resolve(value);
    try {
      return fs.realpathSync.native(resolved);
    } catch (_error) {
      return resolved;
    }
  };
  const resolvedRoot = canonical(root);
  const resolvedTarget = canonical(target);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

function safeRelative(root, relative) {
  const value = String(relative || '').replace(/^\.\//, '');
  const absolute = path.resolve(root, value);
  if (!value || path.isAbsolute(value) || !isInsideRoot(root, absolute)) {
    throw new Error(`Niedozwolona ścieżka w raporcie podglądu: ${relative}`);
  }
  return absolute;
}

function validateCurrentFile(root, label, artifact, errors) {
  if (!artifact || typeof artifact !== 'object') {
    errors.push(`${label}: brak opisu artefaktu.`);
    return;
  }
  if (!isSha256(artifact.sha256)) errors.push(`${label}: brak poprawnego SHA-256.`);
  let file;
  try {
    file = safeRelative(root, artifact.file);
  } catch (error) {
    errors.push(error.message);
    return;
  }
  if (!fs.existsSync(file)) errors.push(`${label}: brak pliku ${artifact.file}.`);
  else if (isSha256(artifact.sha256) && sha256File(file) !== artifact.sha256) errors.push(`${label}: plik zmienił się po kontroli.`);
}

function validateLegacyReport(root, slug, report, errors) {
  if (![1, 2].includes(report.version)) errors.push(`Nieobsługiwana wersja raportu legacy: ${report.version}.`);
  if (report.status !== 'PREVIEW_READY') errors.push(`Raport legacy nie ma statusu PREVIEW_READY (${report.status || 'brak'}).`);
  const mappings = [
    ['HTML source', `${slug}.html`, report.html_sha256],
    ['HTML _site', `_site/${slug}.html`, report.site_html_sha256],
    ['PDF source', `assets/pdf/${slug}.pdf`, report.pdf_sha256],
    ['PDF _site', `_site/assets/pdf/${slug}.pdf`, report.site_pdf_sha256],
  ];
  for (const [label, relative, expected] of mappings) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) errors.push(`${label}: brak pliku.`);
    else if (!isSha256(expected) || sha256File(file) !== expected) errors.push(`${label}: raport legacy jest nieaktualny.`);
  }
}

function validateV3Report(root, report, options, errors) {
  if (report.technical_review?.status !== CONTRACT.technical_status) errors.push(`Kontrola techniczna nie ma statusu ${CONTRACT.technical_status}.`);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(String(report.generated_at || ''))) errors.push('Raport nie ma poprawnego generated_at.');
  if (!Array.isArray(report.technical_review?.errors)) errors.push('Kontrola techniczna nie ma jawnej tablicy errors.');
  else if (report.technical_review.errors.length) errors.push(`Kontrola techniczna zawiera ${report.technical_review.errors.length} błędów.`);
  if (!Array.isArray(report.errors)) errors.push('Raport nie ma jawnej tablicy errors.');
  else if (report.errors.length) errors.push(`Raport zawiera ${report.errors.length} błędów technicznych.`);

  validateCurrentFile(root, 'HTML source', report.artifacts?.html_source, errors);
  validateCurrentFile(root, 'HTML _site', report.artifacts?.html_site, errors);
  validateCurrentFile(root, 'PDF source', report.artifacts?.pdf_source, errors);
  validateCurrentFile(root, 'PDF _site', report.artifacts?.pdf_site, errors);
  if (report.artifacts?.html_source?.sha256 !== report.artifacts?.html_site?.sha256) errors.push('HTML source i _site nie są identyczne 1:1.');
  if (report.artifacts?.pdf_source?.sha256 !== report.artifacts?.pdf_site?.sha256) errors.push('PDF source i _site nie są identyczne 1:1.');
  if (!technicalEvidenceIsClean(report)) errors.push('TECHNICAL_PASS nie ma kompletnego, czystego dowodu technicznego.');

  for (const [name, width] of [['desktop', 1440], ['mobile', 390]]) {
    const view = report.views?.[name];
    if (!view || view.technical_status !== 'PASS') errors.push(`${name}: kontrola techniczna widoku nie ma statusu PASS.`);
    if (Number(view?.viewport?.width) !== width) errors.push(`${name}: wymagany viewport ${width}px.`);
    if (!isSha256(view?.screenshot_sha256)) errors.push(`${name}: brak hasha pełnego zrzutu.`);
    if (options.requireRenderFiles === true) validateCurrentFile(root, `${name}: pełny zrzut`, { file: view?.screenshot_file, sha256: view?.screenshot_sha256 }, errors);
  }

  const images = Array.isArray(report.images) ? report.images : [];
  if (report.seo_inheritance?.status === 'inherited') {
    const scope = report.seo_inheritance;
    const commit = String(scope.source || '').match(/^HEAD:([a-f0-9]{40,64})$/)?.[1];
    if (!commit || !Array.isArray(scope.images) || scope.images.length !== images.length || !Array.isArray(scope.operations) || !scope.operations.length) errors.push('SEO: brak kompletnego dowodu dziedziczenia.');
    else {
      const sourceRoot = resolveWorkspaceProjectRoot(root);
      for (const image of images) {
        const inherited = scope.images.find((item) => item.placement === image.placement);
        if (inherited?.status !== 'inherited' || !['VERIFIED', 'NOT_REQUIRED'].includes(inherited.previous_status)) { errors.push(`SEO ${image.placement}: brak wcześniejszego statusu.`); continue; }
        for (const ext of CONTRACT.required_variants) {
          const variant = image.variants?.[ext];
          const prior = inherited.variants?.[ext];
          const result = spawnSync('git', ['show', `${commit}:${variant?.file || ''}`], { cwd: sourceRoot, encoding: null, maxBuffer: 40 * 1024 * 1024 });
          const hash = result.status === 0 ? crypto.createHash('sha256').update(result.stdout).digest('hex') : '';
          if (!variant || prior?.file !== variant.file || prior?.sha256 !== variant.sha256 || hash !== variant.sha256) errors.push(`SEO ${image.placement}/${ext}: zmieniony wariant względem HEAD.`);
        }
      }
      const source = spawnSync('git', ['show', `${commit}:${report.slug}.html`], { cwd: sourceRoot, encoding: 'utf8', maxBuffer: 40 * 1024 * 1024 });
      const { seoTextOnlyOperation, inheritedSeoImages } = require('./article-visual-review');
      if (source.status !== 0 || !scope.operations.every((operation) => seoTextOnlyOperation(operation, source.stdout))) errors.push('SEO: zmiana nie jest wyłącznie tekstowa.');
      const previous = spawnSync('git', ['show', `${commit}:data/reports/article-preview/${report.slug}.json`], { cwd: sourceRoot, encoding: 'utf8', maxBuffer: 40 * 1024 * 1024 });
      try {
        const old = previous.status === 0 ? JSON.parse(previous.stdout) : null;
        const expected = inheritedSeoImages(images, old?.images, old, (file) => {
          const result = spawnSync('git', ['show', `${commit}:${file}`], { cwd: sourceRoot, encoding: null, maxBuffer: 40 * 1024 * 1024 });
          return result.status === 0 ? crypto.createHash('sha256').update(result.stdout).digest('hex') : '';
        });
        if (!expected || JSON.stringify(expected) !== JSON.stringify(scope.images)) errors.push('SEO: status dziedziczenia nie odpowiada raportowi z HEAD.');
      } catch (_error) { errors.push('SEO: nie można zweryfikować raportu źródłowego.'); }
    }
  }
  let allowsEmptyImageInventory = false;
  try {
    const htmlSource = safeRelative(root, report.artifacts?.html_source?.file);
    allowsEmptyImageInventory = fs.existsSync(htmlSource)
      && pageKind(fs.readFileSync(htmlSource, 'utf8')) === 'topic_center';
  } catch (_error) {
    allowsEmptyImageInventory = false;
  }
  if (!images.length && !allowsEmptyImageInventory) errors.push('Raport nie zawiera kanonicznego inventory obrazów.');
  const placements = new Set();
  const variantFiles = new Map();
  for (const image of images) {
    const label = `Obraz ${image?.placement || 'UNKNOWN'}`;
    if (!image?.placement || placements.has(image.placement)) errors.push(`${label}: placement jest pusty albo powtórzony.`);
    placements.add(image?.placement);
    if (image?.technical_status !== 'PASS') errors.push(`${label}: kontrola techniczna nie ma statusu PASS.`);
    if (!isSha256(image?.inventory_sha256) || image.inventory_sha256 !== imageInventoryHash(image)) errors.push(`${label}: inventory_sha256 nie odpowiada plikom i kontekstowi obrazu.`);
    for (const extension of CONTRACT.required_variants) {
      const variant = image?.variants?.[extension];
      validateCurrentFile(root, `${label} / ${extension}`, variant, errors);
      const key = `${extension}:${variant?.file || ''}`;
      if (variant?.file && variantFiles.has(key)) errors.push(`${label}: ten sam wariant jest użyty ponownie w ${variantFiles.get(key)}.`);
      else if (variant?.file) variantFiles.set(key, image.placement);
    }
  }

  const pdf = report.pdf;
  const pages = Array.isArray(pdf?.page_reviews) ? pdf.page_reviews : [];
  if (!Number.isInteger(pdf?.pages) || pdf.pages < 1) errors.push('PDF: brak poprawnej liczby stron.');
  if (pages.length !== pdf?.pages) errors.push(`PDF: raport obejmuje ${pages.length}/${pdf?.pages || 0} stron.`);
  pages.forEach((page, index) => {
    if (page.page !== index + 1) errors.push(`PDF: brak ciągłej kontroli strony ${index + 1}.`);
    if (page.technical_status !== 'PASS') errors.push(`PDF strona ${index + 1}: kontrola techniczna nie ma statusu PASS.`);
    if (!isSha256(page.sha256)) errors.push(`PDF strona ${index + 1}: brak hasha renderu.`);
    if (options.requireRenderFiles === true) validateCurrentFile(root, `PDF strona ${index + 1}`, page, errors);
  });

  if (options.requireReady !== false) {
    if (report.seo_inheritance?.status === 'review_required' && report.visual_review?.status !== CONTRACT.verified_status) errors.push('SEO: zmiana wymaga przeglądu wizualnego.');
    if (report.status !== CONTRACT.ready_status) errors.push(`Raport nie ma statusu ${CONTRACT.ready_status} (${report.status || 'brak'}).`);
    const visualReviewVerified = report.visual_review?.status === CONTRACT.verified_status;
    const visualReviewAttempted = visualReviewVerified
      || Boolean(report.visual_review?.reviewed_by)
      || Object.keys(report.visual_review?.views || {}).length > 0
      || (report.visual_review?.images || []).length > 0
      || (report.visual_review?.pdf_pages || []).length > 0;
    if (allowsEmptyImageInventory || visualReviewAttempted) {
      if (!visualReviewVerified) errors.push(`Raport nie ma statusu ${CONTRACT.verified_status}.`);
      const review = reviewEnvelope(report);
      errors.push(...validateVisualReview(report, review).errors);
    } else if (report.visual_review?.status !== 'NOT_REQUIRED') {
      errors.push('Standardowy artykuł po TECHNICAL_PASS musi mieć visual_review.status=NOT_REQUIRED.');
    }
  } else if (![CONTRACT.pending_status, CONTRACT.ready_status].includes(report.status)) {
    errors.push(`Raport techniczny ma niepoprawny status ${report.status || 'brak'}.`);
  }
}

function validatePreviewReport(root, slug, options = {}) {
  const errors = [];
  const reportPath = options.reportPath ? path.resolve(options.reportPath) : path.join(root, 'data', 'reports', 'article-preview', `${slug}.json`);
  if (!isInsideRoot(root, reportPath)) return { ok: false, errors: [`Raport podglądu jest poza zarządzanym rootem: ${reportPath}.`] };
  if (!fs.existsSync(reportPath)) return { ok: false, errors: [`Brak raportu preview: ${reportPath}.`] };
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (error) {
    return { ok: false, errors: [`Nie można odczytać raportu preview: ${error.message || error}.`] };
  }
  if (report.slug !== slug) errors.push('Slug raportu podglądu nie zgadza się z artykułem.');
  if (report.version === CONTRACT.version) validateV3Report(root, report, options, errors);
  else if (options.allowLegacy === true && [1, 2].includes(report.version)) validateLegacyReport(root, slug, report, errors);
  else errors.push(`Raport podglądu musi mieć version=${CONTRACT.version}; wersje 1/2 są wyłącznie zamrożonym legacy.`);
  return { ok: errors.length === 0, errors, report, reportPath };
}

module.exports = { isInsideRoot, isSha256, safeRelative, sha256File, validatePreviewReport };
