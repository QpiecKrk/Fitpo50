const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { CONTRACT } = require('./article-visual-review');
const { articleOperationInHead } = require('./article-publication-state');
const { publishedAssetFiles } = require('./package-identity');

const SOURCE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'avif'];
const REQUIRED_VARIANTS = [...CONTRACT.required_variants];
const GENERIC_MEDIA_TEXT = /(grafika artykułu|grafika do artykułu|obraz sekcji|zdjęcie związane z tematem|nowoczesna grafika|ilustracja tematu)/iu;
const VERIFIED_REVIEW = 'VERIFIED';
const ALLOWED_EMBEDDED_TEXT = new Set(CONTRACT.embedded_text_kinds);

function stripTags(value) {
  return String(value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalize(value) {
  return stripTags(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function semanticTokens(value) {
  const stop = new Set(['oraz', 'jest', 'dla', 'przez', 'ktory', 'ktora', 'po', 'sie', 'jak', 'czy', 'ten', 'tej', 'bez', 'nad', 'pod', 'przy']);
  return [...new Set(normalize(value).split(' ').filter((token) => token.length >= 4 && !stop.has(token)).map((token) => token.length >= 7 ? token.slice(0, 7) : token))];
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function inspectImage(file, options = {}) {
  const identify = spawnSync('identify', ['-format', '%w %h', file], { encoding: 'utf8' });
  if (identify.error || identify.signal) {
    const error = new Error(`Nie można uruchomić odczytu obrazu ${path.basename(file)}: ${identify.error?.message || identify.signal}`);
    error.code = 'IMAGE_INSPECT_ENVIRONMENT_FAILURE';
    throw error;
  }
  if (identify.status !== 0) {
    throw new Error(`Nie można odczytać obrazu ${path.basename(file)}: ${String(identify.stderr || identify.stdout || '').trim()}`);
  }
  const match = String(identify.stdout || '').trim().match(/^(\d+)\s+(\d+)$/);
  if (!match) throw new Error(`Niepoprawne wymiary obrazu: ${path.basename(file)}.`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  const metadata = {
    width,
    height,
    aspect_ratio: Number((width / height).toFixed(4)),
    bytes: fs.statSync(file).size,
    sha256: sha256(file),
  };
  if (options.technicalOnly === true) return metadata;
  const signature = spawnSync('magick', [file, '-auto-orient', '-resize', '16x16!', '-colorspace', 'Gray', '-depth', '8', 'gray:-'], {
    encoding: null,
    maxBuffer: 1024 * 1024,
  });
  if (signature.status !== 0 || !Buffer.isBuffer(signature.stdout) || signature.stdout.length < 128) {
    throw new Error(`Nie można policzyć sygnatury wizualnej: ${path.basename(file)}.`);
  }
  return {
    ...metadata,
    perceptual_hash: signature.stdout.subarray(0, 256).toString('hex'),
  };
}

function parseRatio(value) {
  const match = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
  if (!match || Number(match[2]) === 0) return 0;
  return Number(match[1]) / Number(match[2]);
}

function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return Number.POSITIVE_INFINITY;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (!left.length || left.length !== right.length) return Number.POSITIVE_INFINITY;
  let total = 0;
  for (let index = 0; index < left.length; index += 1) {
    total += Math.abs(left[index] - right[index]);
  }
  return Number((total / left.length).toFixed(3));
}

function commandExists(command) {
  return spawnSync('which', [command], { stdio: 'ignore' }).status === 0;
}

function runConversion(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')}: ${String(result.stderr || result.stdout || 'błąd konwersji').trim()}`);
  }
}

function createVariant(sourceFile, targetFile, extension) {
  if (fs.existsSync(targetFile) && fs.statSync(targetFile).mtimeMs >= fs.statSync(sourceFile).mtimeMs) return false;
  const sourceExtension = path.extname(sourceFile).slice(1).toLowerCase();
  if (extension === 'jpg' && ['jpg', 'jpeg'].includes(sourceExtension)) {
    fs.copyFileSync(sourceFile, targetFile);
    return true;
  }
  if (extension === 'jpg') {
    if (!commandExists('magick')) throw new Error('Brak ImageMagick do utworzenia kontrolowanego fallbacku JPG.');
    runConversion('magick', [sourceFile, '-auto-orient', '-strip', '-quality', '88', targetFile]);
    return true;
  }
  const jpgFile = targetFile.replace(/\.(webp|avif)$/i, '.jpg');
  if (!fs.existsSync(jpgFile)) createVariant(sourceFile, jpgFile, 'jpg');
  if (extension === 'webp') {
    if (!commandExists('cwebp')) throw new Error('Brak cwebp do utworzenia WebP.');
    runConversion('cwebp', ['-quiet', '-q', '82', jpgFile, '-o', targetFile]);
    return true;
  }
  if (extension === 'avif') {
    if (!commandExists('avifenc')) throw new Error('Brak avifenc do utworzenia AVIF.');
    runConversion('avifenc', ['--speed', '6', '--min', '20', '--max', '32', jpgFile, targetFile]);
    return true;
  }
  throw new Error(`Nieobsługiwany wariant: ${extension}.`);
}

function exactFilesForBase(assetsDir, base) {
  const files = fs.readdirSync(assetsDir).filter((name) => fs.statSync(path.join(assetsDir, name)).isFile());
  return files.filter((name) => {
    const extension = path.extname(name).slice(1).toLowerCase();
    return SOURCE_EXTENSIONS.includes(extension) && name.slice(0, -(extension.length + 1)) === base;
  });
}

function selectSourceFile(prompt, assetsDir, errors) {
  const base = String(prompt.filename_base || '').trim();
  const declared = String(prompt.source_file || '').trim();
  if (declared) {
    if (declared !== path.basename(declared) || !declared.startsWith(`${base}.`)) {
      errors.push(`${base}: source_file musi być samą dokładną nazwą pliku z tego katalogu i zaczynać się od filename_base.`);
      return '';
    }
    const target = path.join(assetsDir, declared);
    if (!fs.existsSync(target)) errors.push(`${base}: brak zadeklarowanego source_file ${declared}.`);
    return fs.existsSync(target) ? declared : '';
  }
  const exact = exactFilesForBase(assetsDir, base);
  const preferred = exact.filter((name) => /\.(png|jpe?g)$/i.test(name));
  if (preferred.length === 1) return preferred[0];
  if (preferred.length > 1) {
    errors.push(`${base}: znaleziono kilka możliwych źródeł (${preferred.join(', ')}); podaj dokładne source_file.`);
    return '';
  }
  if (exact.length === 1) return exact[0];
  if (!exact.length) errors.push(`${base}: brak dokładnego pliku źródłowego w ${assetsDir}; wyszukiwanie fuzzy i fallback z innych katalogów są zabronione.`);
  else errors.push(`${base}: niejednoznaczne pliki (${exact.join(', ')}); podaj source_file.`);
  return '';
}

function promptMap(article) {
  const promptsV4 = Array.isArray(article.image_prompts_v4) ? article.image_prompts_v4 : [];
  return promptsV4.length ? promptsV4 : (Array.isArray(article.image_prompts) ? article.image_prompts : []);
}

function sectionRequiresPrimaryImage(section) {
  return requiresMainSectionContracts(section);
}

function requiredPlacements(article) {
  const sections = Array.isArray(article.sections) ? article.sections : [];
  return ['hero', ...sections
    .map((section, index) => (sectionRequiresPrimaryImage(section) ? `sekcja-${index + 1}` : ''))
    .filter(Boolean)];
}

function sectionIndexFromPlacement(placement) {
  const match = String(placement || '').match(/^sekcja-(\d+)(?:-obraz-(\d+))?$/);
  return match ? Number(match[1]) - 1 : -1;
}

function allowedPlacement(placement, sectionCount) {
  if (placement === 'hero') return true;
  const index = sectionIndexFromPlacement(placement);
  return index >= 0 && index < sectionCount;
}

function expectedPlacements(article) {
  const prompts = promptMap(article);
  const placements = prompts.map((prompt) => String(prompt?.section_ref || '').trim()).filter(Boolean);
  return placements.length ? placements : requiredPlacements(article);
}

function placementContext(article, placement) {
  if (placement === 'hero') return `${article.title || ''} ${article.lead || ''} ${article.primary_keyword || ''}`;
  const index = Number((placement.match(/(\d+)/) || [])[1] || 0) - 1;
  const section = article.sections?.[index] || {};
  return `${section.title || ''} ${(section.paragraphs_html || []).map(stripTags).join(' ')}`;
}

function normalizedUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    url.hash = '';
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch (_error) {
    return '';
  }
}

function validateExactDataReview(prompt, label, errors) {
  if (prompt.requires_exact_data_render !== true) return;
  const overlay = String(prompt.overlay_text_pl || '').trim();
  const evidence = Array.isArray(prompt.evidence_source_urls) ? prompt.evidence_source_urls : [];
  const embedded = prompt.visual_review?.embedded_text || {};
  if (!overlay) errors.push(`${label}: requires_exact_data_render=true wymaga dokładnego overlay_text_pl.`);
  if (!evidence.length) errors.push(`${label}: requires_exact_data_render=true wymaga evidence_source_urls.`);
  if (embedded.kind !== 'CONTENT') errors.push(`${label}: grafika danych wymaga visual_review.embedded_text.kind=CONTENT.`);
  const transcription = String(embedded.transcription || '').trim();
  if (overlay && transcription && normalize(overlay) !== normalize(transcription)) {
    errors.push(`${label}: transkrypcja tekstu grafiki nie odpowiada dokładnie zatwierdzonemu overlay_text_pl.`);
  }
  const reviewedEvidence = new Set((Array.isArray(embedded.evidence_urls) ? embedded.evidence_urls : []).map(normalizedUrl).filter(Boolean));
  for (const url of evidence.map(normalizedUrl).filter(Boolean)) {
    if (!reviewedEvidence.has(url)) errors.push(`${label}: kontrola grafiki danych nie potwierdza źródła ${url}.`);
  }
}

function validateDescriptiveFields(prompt, context, placement, errors, articleSourceUrls = new Set(), options = {}) {
  const base = String(prompt.filename_base || '').trim();
  const topic = String(prompt.topic || '').trim();
  const technique = String(prompt.technique || '').trim();
  const composition = String(prompt.composition || '').trim();
  const purpose = String(prompt.purpose || '').trim();
  const alt = String(prompt.alt_pl || '').trim();
  const caption = String(prompt.caption_pl || '').trim();
  const overlay = String(prompt.overlay_text_pl || '').trim();
  const seasonAndTime = String(prompt.season_and_time || '').trim();
  const mood = String(prompt.mood || '').trim();
  const evidenceUrls = Array.isArray(prompt.evidence_source_urls) ? prompt.evidence_source_urls : [];
  if (topic.length < 12) errors.push(`${base}: topic musi konkretnie opisywać temat obrazu (min. 12 znaków).`);
  if (technique.length < 4) errors.push(`${base}: brak konkretnej technique.`);
  if (composition.length < 8) errors.push(`${base}: brak opisu composition/kadru.`);
  if (purpose.length < 4) errors.push(`${base}: brak konkretnego purpose.`);
  if (alt.length < 25 || GENERIC_MEDIA_TEXT.test(alt)) errors.push(`${base}: alt_pl jest zbyt krótki albo generyczny.`);
  if (caption.length < 30 || GENERIC_MEDIA_TEXT.test(caption)) errors.push(`${base}: caption_pl jest zbyt krótki albo generyczny.`);
  if (normalize(alt) === normalize(caption)) errors.push(`${base}: alt_pl i caption_pl nie mogą być identyczne.`);
  if (prompt.season_and_time !== undefined && seasonAndTime.length < 4) errors.push(`${base}: season_and_time musi konkretnie opisywać porę albo jawnie wskazywać jej brak.`);
  if (prompt.mood !== undefined && mood.length < 4) errors.push(`${base}: mood musi konkretnie opisywać zamierzony nastrój.`);
  if (prompt.requires_exact_data_render !== undefined && typeof prompt.requires_exact_data_render !== 'boolean') {
    errors.push(`${base}: requires_exact_data_render musi być wartością true albo false.`);
  }
  if (prompt.evidence_source_urls !== undefined && !Array.isArray(prompt.evidence_source_urls)) {
    errors.push(`${base}: evidence_source_urls musi być listą URL-i.`);
  }
  evidenceUrls.forEach((url) => {
    const normalized = normalizedUrl(url);
    if (!normalized) errors.push(`${base}: evidence_source_urls zawiera niepoprawny URL.`);
    else if (!articleSourceUrls.has(normalized)) errors.push(`${base}: źródło obrazu nie występuje w sources[]: ${url}`);
  });
  if (prompt.requires_exact_data_render === true && !overlay) errors.push(`${base}: grafika wymagająca dokładnych danych musi mieć overlay_text_pl.`);
  const contextTokens = new Set(semanticTokens(context));
  const topicTokens = semanticTokens(`${topic} ${purpose} ${alt} ${caption}`);
  if (!topicTokens.some((token) => contextTokens.has(token))) {
    errors.push(`${base}: temat/alt/podpis nie mają semantycznego związku z ${placement}; obraz może być przypadkowy lub niezwiązany.`);
  }
  if (options.deferVisualReview === true) return;
  const review = prompt.visual_review || {};
  if (review.status !== VERIFIED_REVIEW || review.matches_topic !== true) {
    errors.push(`${base}: visual_review musi mieć status VERIFIED i matches_topic=true po rzeczywistym obejrzeniu pliku lokalnie.`);
  }
  if (String(review.reviewed_by || '').trim().length < 3 || !/^\d{4}-\d{2}-\d{2}/.test(String(review.reviewed_at || ''))) {
    errors.push(`${base}: visual_review wymaga reviewed_by i reviewed_at.`);
  }
  if (String(review.note || '').trim().length < 20) errors.push(`${base}: visual_review.note musi konkretnie opisać zgodność obrazu z sekcją.`);
  validateVisualReview(review, base, errors);
  validateExactDataReview(prompt, base, errors);
}

function validateVisualReview(review, label, errors) {
  if (review.no_misleading_text_or_logo !== true) {
    errors.push(`${label}: visual_review.no_misleading_text_or_logo musi być jawnie potwierdzone.`);
  }
  if (review.anatomy_and_equipment_plausible !== true) {
    errors.push(`${label}: visual_review.anatomy_and_equipment_plausible musi być jawnie potwierdzone.`);
  }
  const embedded = review.embedded_text && typeof review.embedded_text === 'object' ? review.embedded_text : {};
  const kind = String(embedded.kind || '').trim();
  if (!ALLOWED_EMBEDDED_TEXT.has(kind)) {
    errors.push(`${label}: visual_review.embedded_text.kind musi mieć wartość NONE, WATERMARK_ONLY, INCIDENTAL_ENVIRONMENT albo CONTENT.`);
    return;
  }
  if (kind === 'INCIDENTAL_ENVIRONMENT') {
    if (String(embedded.transcription || '').trim().length < 3) {
      errors.push(`${label}: czytelny napis środowiskowy wymaga krótkiej transkrypcji.`);
    }
    if (embedded.claims_or_numbers_present !== false) {
      errors.push(`${label}: napis środowiskowy nie może zawierać twierdzeń, liczb ani instrukcji wymagających dowodu.`);
    }
    return;
  }
  if (kind !== 'CONTENT') return;
  if (String(embedded.transcription || '').trim().length < 3) {
    errors.push(`${label}: obraz z tekstem treściowym wymaga transkrypcji widocznego tekstu.`);
  }
  if (![true, false].includes(embedded.claims_or_numbers_present)) {
    errors.push(`${label}: obraz z tekstem treściowym wymaga jawnej oceny claims_or_numbers_present.`);
  }
  if (embedded.matches_article_claims !== true) {
    errors.push(`${label}: tekst na obrazie musi być jawnie zgodny z treścią artykułu.`);
  }
  if (embedded.claims_or_numbers_present === true) {
    const evidence = embedded.evidence_urls;
    if (!Array.isArray(evidence) || !evidence.length || evidence.some((url) => !/^https?:\/\//.test(String(url)))) {
      errors.push(`${label}: tekst z twierdzeniem lub liczbą wymaga co najmniej jednego URL dowodu.`);
    }
  }
}

function validateDimensions(entry, placement, declaredRatio, errors, warnings = null) {
  const { width, height, aspect_ratio: ratio } = entry.source;
  const layout = placement === 'hero' ? CONTRACT.image_layout.hero : CONTRACT.image_layout.section;
  const minWidth = layout.min_width;
  const minHeight = layout.min_height;
  if (width < minWidth || height < minHeight) {
    errors.push(`${entry.filename_base}: za mały obraz ${width}x${height}; minimum dla ${placement} to ${minWidth}x${minHeight}.`);
  }
  const recommendedWidth = Number(layout.recommended_min_width || minWidth);
  const recommendedHeight = Number(layout.recommended_min_height || minHeight);
  if (warnings && width >= minWidth && height >= minHeight && (width < recommendedWidth || height < recommendedHeight)) {
    warnings.push(`${entry.filename_base}: obraz ${width}x${height} mieści się w bezpiecznym zakresie; zalecane jest co najmniej ${recommendedWidth}x${recommendedHeight}, ale drobna różnica nie blokuje publikacji.`);
  }
  const parsedRatio = parseRatio(declaredRatio);
  if (!parsedRatio) errors.push(`${entry.filename_base}: aspect_ratio musi mieć format np. 16:9.`);
  else if (Math.abs(parsedRatio - ratio) > 0.04) errors.push(`${entry.filename_base}: rzeczywista proporcja ${ratio} nie zgadza się z deklaracją ${declaredRatio}.`);
  if (ratio < layout.min_aspect_ratio || ratio > layout.max_aspect_ratio) {
    errors.push(`${entry.filename_base}: proporcja ${ratio} jest poza krajobrazowym zakresem ${layout.min_aspect_ratio}-${layout.max_aspect_ratio} obsługiwanym przez layout artykułu.`);
  }
}

function greatestCommonDivisor(left, right) {
  let a = Math.abs(Number(left) || 0);
  let b = Math.abs(Number(right) || 0);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

function exactRatioLabel(width, height) {
  const divisor = greatestCommonDivisor(width, height);
  return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
}

function validateVariantReviews(entry, errors) {
  for (const extension of REQUIRED_VARIANTS) {
    const variant = entry?.variants?.[extension];
    const review = entry?.visual_review?.variants?.[extension];
    const label = `media_manifest ${entry?.placement || 'UNKNOWN'} / ${extension}`;
    if (!review || typeof review !== 'object') {
      errors.push(`${label}: brak osobnego visual_review.`);
      continue;
    }
    if (review.status !== VERIFIED_REVIEW) errors.push(`${label}: visual_review.status musi mieć wartość VERIFIED.`);
    if (!variant?.sha256 || review.artifact_sha256 !== variant.sha256) errors.push(`${label}: artifact_sha256 nie zgadza się z konkretnym plikiem wariantu.`);
    if (review.matches_topic !== true) errors.push(`${label}: matches_topic musi być jawnie potwierdzone.`);
    if (String(review.reviewed_by || '').trim().length < 3 || !/^\d{4}-\d{2}-\d{2}/.test(String(review.reviewed_at || ''))) {
      errors.push(`${label}: review wymaga reviewed_by i reviewed_at.`);
    }
    if (String(review.note || '').trim().length < 20) errors.push(`${label}: note musi konkretnie opisać kontrolę tego formatu.`);
    validateVisualReview(review, label, errors);
    validateExactDataReview({ ...entry, visual_review: review }, label, errors);
  }
}

function operationFor(article, options = {}) {
  if (options.operation === 'CREATE' || options.operation === 'UPDATE') return options.operation;
  if (!article?.slug) return 'UPDATE';
  return articleOperationInHead(options.root || process.cwd(), article?.slug);
}

function validateManifestStructure(article, options = {}) {
  const errors = [];
  const technical = options.profile === 'technical';
  const manifest = article.media_manifest;
  if (!manifest || typeof manifest !== 'object') return { ok: false, errors: ['Brak media_manifest utworzonego lokalnie.'] };
  const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  const articleSourceUrls = new Set((Array.isArray(article.sources) ? article.sources : [])
    .map((source) => normalizedUrl(source?.url))
    .filter(Boolean));
  const operation = operationFor(article, options);
  if (operation === 'CREATE' && manifest.version !== 3) errors.push('media_manifest: nowy artykuł wymaga version=3 z osobnym review AVIF/WebP/JPG.');
  if (operation === 'UPDATE' && ![2, 3].includes(manifest.version)) errors.push('media_manifest: opublikowany artykuł wymaga version=2 albo version=3.');
  const expected = expectedPlacements(article);
  const required = requiredPlacements(article);
  if (entries.length !== expected.length) errors.push(`media_manifest.entries: wymagane ${expected.length}, jest ${entries.length}.`);
  expected.forEach((placement) => {
    if (entries.filter((entry) => entry.placement === placement).length !== 1) errors.push(`media_manifest: placement ${placement} musi wystąpić dokładnie raz.`);
  });
  required.forEach((placement) => {
    if (!expected.includes(placement)) errors.push(`media_manifest: brak wymaganego placement ${placement}.`);
  });
  if (!/^\d{4}-\d{2}-\d{2}T/.test(String(manifest.generated_at || ''))) errors.push('media_manifest: brak poprawnego generated_at.');
  entries.forEach((entry) => {
    if (entry?.published_asset !== undefined) {
      try {
        const published = publishedAssetFiles(entry, options.root || process.cwd());
        if (entry.filename_base !== published.base) errors.push('published_asset: manifest ma inną nazwę niż opublikowany plik.');
        for (const [extension, file] of Object.entries(published.files)) {
          if (sha256(file) !== entry.variants?.[extension]?.sha256) errors.push(`published_asset: zmieniony wariant ${published.base}.${extension}; walidacja unieważniona.`);
        }
      } catch (error) { errors.push(error.message); }
    }
    for (const field of technical ? ['filename_base', 'source_file', 'alt', 'caption'] : ['filename_base', 'topic', 'technique', 'composition', 'purpose', 'source_file', 'alt', 'caption']) {
      if (!String(entry?.[field] || '').trim()) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: brak ${field}.`);
    }
    if (!entry?.source?.sha256 || !entry?.source?.width || !entry?.source?.height) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: brak metadanych rzeczywistego źródła.`);
    else validateDimensions(entry, entry.placement, entry.aspect_ratio_declared, errors);
    REQUIRED_VARIANTS.forEach((extension) => {
      const variant = entry?.variants?.[extension];
      if (!variant?.file || !variant?.sha256 || !variant?.width || !variant?.height) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: niepełny wariant ${extension}.`);
      if (variant?.file !== `${entry.filename_base}.${extension}`) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: wariant ${extension} ma inną nazwę niż filename_base.`);
      if (variant?.width !== entry?.source?.width || variant?.height !== entry?.source?.height) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: wariant ${extension} ma inne wymiary niż źródło.`);
      if (!technical && hammingHex(entry?.source?.perceptual_hash, variant?.perceptual_hash) > 14) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: wariant ${extension} może przedstawiać inny obraz.`);
    });
    if (!technical && manifest.version !== 3) {
      if (entry?.visual_review?.status !== VERIFIED_REVIEW || entry?.visual_review?.matches_topic !== true) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: brak zatwierdzonej kontroli wizualnej.`);
      validateVisualReview(entry?.visual_review || {}, `media_manifest ${entry?.placement || 'UNKNOWN'}`, errors);
    }
    (Array.isArray(entry?.evidence_source_urls) && !technical ? entry.evidence_source_urls : []).forEach((url) => {
      if (!articleSourceUrls.has(normalizedUrl(url))) errors.push(`media_manifest ${entry?.placement || 'UNKNOWN'}: źródło obrazu nie występuje w sources[]: ${url}`);
    });
    if (!technical && manifest.version !== 3) validateExactDataReview(entry || {}, `media_manifest ${entry?.placement || 'UNKNOWN'}`, errors);
  });
  const hero = entries.find((entry) => entry.placement === 'hero');
  if (hero) {
    if (article.hero_image !== hero.filename_base) errors.push('hero_image nie zgadza się z hero w media_manifest.');
    if (article.hero_alt !== hero.alt) errors.push('hero_alt nie zgadza się z zatwierdzonym altem w media_manifest.');
    if (Number(article.hero_width) !== Number(hero.source?.width) || Number(article.hero_height) !== Number(hero.source?.height)) errors.push('Wymiary hero w JSON nie zgadzają się z media_manifest.');
  }
  entries.filter((entry) => entry.placement !== 'hero').forEach((entry) => {
    const index = sectionIndexFromPlacement(entry.placement);
    const section = article.sections?.[index] || {};
    const image = entry.placement === `sekcja-${index + 1}`
      ? (section.image || {})
      : (Array.isArray(section.images) ? section.images.find((item) => item?.placement === entry.placement) : null) || {};
    if (image.src !== `./assets/${entry.filename_base}.webp`) errors.push(`${entry.placement}: sections[].image.src nie zgadza się z media_manifest.`);
    if (image.alt !== entry.alt || image.caption !== entry.caption) errors.push(`${entry.placement}: alt lub podpis sekcji nie zgadza się z media_manifest.`);
    if (Number(image.width) !== Number(entry.source?.width) || Number(image.height) !== Number(entry.source?.height)) errors.push(`${entry.placement}: wymiary sekcji nie zgadzają się z media_manifest.`);
  });
  for (let left = 0; !technical && left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      if (entries[left]?.source?.sha256 === entries[right]?.source?.sha256) errors.push(`media_manifest: duplikat 1:1 ${entries[left].source_file} i ${entries[right].source_file}.`);
      else if (hammingHex(entries[left]?.source?.perceptual_hash, entries[right]?.source?.perceptual_hash) <= 3) errors.push(`media_manifest: niemal ten sam kadr ${entries[left].source_file} i ${entries[right].source_file}.`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function prepareArticleMedia(article, options = {}) {
  const assetsDir = path.resolve(options.assetsDir || '.');
  const mutate = options.mutate === true;
  const ensureVariants = options.ensureVariants === true;
  const technical = options.profile === 'technical';
  const imageInspector = options.inspectImage || ((file) => inspectImage(file, { technicalOnly: technical }));
  const errors = [];
  const warnings = [];
  const created = [];
  const operation = operationFor(article, options);
  const requiresVariantReview = technical || operation === 'CREATE';
  if (!fs.existsSync(assetsDir) || !fs.statSync(assetsDir).isDirectory()) {
    return { ok: false, errors: [`Brak jednego katalogu pakietu mediów: ${assetsDir}.`], warnings, entries: [], created };
  }
  const prompts = promptMap(article);
  const articleSourceUrls = new Set((Array.isArray(article.sources) ? article.sources : [])
    .map((source) => normalizedUrl(source?.url))
    .filter(Boolean));
  const required = requiredPlacements(article);
  const sectionCount = Array.isArray(article.sections) ? article.sections.length : 0;
  const byPlacement = new Map();
  prompts.forEach((prompt) => {
    const placement = String(prompt?.section_ref || '').trim();
    if (byPlacement.has(placement)) errors.push(`Powtórzony section_ref w image_prompts: ${placement || 'MISSING'}.`);
    byPlacement.set(placement, prompt || {});
  });
  required.forEach((placement) => {
    if (!byPlacement.has(placement)) errors.push(`Brak obrazu dla ${placement}.`);
  });
  [...byPlacement.keys()].filter((placement) => !allowedPlacement(placement, sectionCount)).forEach((placement) => errors.push(`Nadmiarowy lub nieznany section_ref: ${placement || 'MISSING'}.`));

  const expected = [
    'hero',
    ...Array.from({ length: sectionCount }, (_unused, index) => {
      const primary = `sekcja-${index + 1}`;
      const extras = [...byPlacement.keys()].filter((placement) => placement.startsWith(`${primary}-obraz-`));
      return [primary, ...extras];
    }).flat(),
  ];

  const entries = [];
  for (const placement of expected) {
    const prompt = byPlacement.get(placement);
    if (!prompt) continue;
    let published;
    try { published = publishedAssetFiles(prompt, options.root || process.cwd()); }
    catch (error) { errors.push(error.message); continue; }
    const base = published?.base || String(prompt.filename_base || '').trim();
    const imageDirectory = published ? path.dirname(published.files.jpg) : assetsDir;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(base)) {
      errors.push(`${placement}: filename_base musi być dokładną nazwą kebab-case bez rozszerzenia.`);
      continue;
    }
    if (!technical) validateDescriptiveFields(prompt, placementContext(article, placement), placement, errors, articleSourceUrls, { deferVisualReview: requiresVariantReview });
    const sourceName = published ? `${base}.jpg` : selectSourceFile(prompt, assetsDir, errors);
    if (!sourceName) continue;
    if (mutate && !published) prompt.source_file = sourceName;
    const sourcePath = path.join(imageDirectory, sourceName);
    let source;
    try {
      source = imageInspector(sourcePath);
    } catch (error) {
      errors.push(error.message || String(error));
      continue;
    }
    const declaredRatio = String(prompt.aspect_ratio || '').trim();
    const actualRatioLabel = exactRatioLabel(source.width, source.height);
    if (!technical && mutate && Math.abs(parseRatio(declaredRatio) - source.aspect_ratio) > 0.04) {
      warnings.push(`${base}: planowana proporcja ${declaredRatio || 'MISSING'} została zastąpiona rzeczywistą ${actualRatioLabel}; pliku nie przycięto.`);
      prompt.aspect_ratio = actualRatioLabel;
    }
    const entry = {
      placement,
      filename_base: base,
      ...(published ? { published_asset: published.published_asset } : {}),
      topic: String(prompt.topic || '').trim(),
      technique: String(prompt.technique || '').trim(),
      composition: String(prompt.composition || '').trim(),
      purpose: String(prompt.purpose || '').trim(),
      season_and_time: String(prompt.season_and_time || '').trim(),
      mood: String(prompt.mood || '').trim(),
      overlay_text_pl: String(prompt.overlay_text_pl || '').trim(),
      evidence_source_urls: Array.isArray(prompt.evidence_source_urls) ? [...prompt.evidence_source_urls] : [],
      requires_exact_data_render: prompt.requires_exact_data_render === true,
      source_file: sourceName,
      aspect_ratio_declared: String(prompt.aspect_ratio || actualRatioLabel).trim(),
      alt: String(prompt.alt_pl || '').trim(),
      caption: String(prompt.caption_pl || '').trim(),
      visual_review: prompt.visual_review || {},
      source,
      variants: {},
    };
    validateDimensions(entry, placement, entry.aspect_ratio_declared, errors, warnings);
    for (const extension of REQUIRED_VARIANTS) {
      const variantFile = `${base}.${extension}`;
      const variantPath = path.join(imageDirectory, variantFile);
      try {
        if (ensureVariants && !published) {
          if (createVariant(sourcePath, variantPath, extension)) created.push(variantFile);
        }
        if (!fs.existsSync(variantPath)) {
          errors.push(`${base}: brak wymaganego wariantu ${variantFile}.`);
          continue;
        }
        const variant = imageInspector(variantPath);
        entry.variants[extension] = { file: variantFile, ...variant };
        if (variant.width !== source.width || variant.height !== source.height) errors.push(`${base}: ${variantFile} ma inne wymiary niż źródło.`);
        if (!technical && hammingHex(source.perceptual_hash, variant.perceptual_hash) > 14) errors.push(`${base}: ${variantFile} nie przedstawia tego samego obrazu co source_file; możliwy ukryty fallback.`);
      } catch (error) {
        errors.push(error.message || String(error));
      }
    }
    // Grzegorz kontroluje wygląd dostarczonych obrazów. Pipeline zachowuje
    // komplet technicznych kontroli AVIF/WebP/JPG, ale nie dubluje review.
    entries.push(entry);
  }

  for (let left = 0; !technical && left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      const a = entries[left];
      const b = entries[right];
      if (a.source.sha256 === b.source.sha256) errors.push(`Duplikat 1:1: ${a.source_file} i ${b.source_file}. Hero i sekcje muszą mieć osobne obrazy.`);
      else if (hammingHex(a.source.perceptual_hash, b.source.perceptual_hash) <= 3) errors.push(`Duplikat wizualny lub niemal ten sam kadr: ${a.source_file} i ${b.source_file}.`);
    }
  }
  const techniques = entries.map((entry) => normalize(entry.technique)).filter(Boolean);
  const compositions = entries.map((entry) => normalize(entry.composition)).filter(Boolean);
  if (!technical && entries.length > 1 && new Set(techniques).size === 1) warnings.push('Wszystkie obrazy opisano tą samą techniką; spójna seria jest dozwolona, ale obejrzyj kadry pod kątem powtarzalności.');
  if (!technical && entries.length > 1 && new Set(compositions).size === 1) warnings.push('Wszystkie obrazy mają ten sam opis kadru; nie blokuje to spójnej serii, ale rzeczywisty review musi wykluczyć powtarzalne ujęcia.');

  const manifest = {
    version: requiresVariantReview ? 3 : 2,
    package_directory: path.basename(assetsDir),
    strict_single_directory: true,
    exact_filename_matching: true,
    generated_at: warsawIso(),
    required_variants: REQUIRED_VARIANTS,
    entries,
    diversity: {
      techniques: [...new Set(entries.map((entry) => entry.technique))],
      compositions: [...new Set(entries.map((entry) => entry.composition))],
    },
  };
  if (mutate) {
    article.media_manifest = manifest;
    const hero = entries.find((entry) => entry.placement === 'hero');
    if (hero) {
      article.hero_image = hero.filename_base;
      article.hero_alt = hero.alt;
      article.hero_width = hero.source.width;
      article.hero_height = hero.source.height;
    }
    (article.sections || []).forEach((section) => {
      section.images = [];
    });
    entries.filter((entry) => entry.placement !== 'hero').forEach((entry) => {
      const index = sectionIndexFromPlacement(entry.placement);
      if (!article.sections?.[index]) return;
      const image = {
        placement: entry.placement,
        src: `./assets/${entry.filename_base}.webp`,
        alt: entry.alt,
        caption: entry.caption,
        width: entry.source.width,
        height: entry.source.height,
      };
      if (entry.placement === `sekcja-${index + 1}`) article.sections[index].image = image;
      else article.sections[index].images.push(image);
    });
  }
  return { ok: errors.length === 0, errors, warnings, entries, manifest, created };
}

function createMediaReviewTemplate(article, options = {}) {
  const prepared = prepareArticleMedia(article, { ...options, mutate: false, ensureVariants: false, operation: 'CREATE', allowPendingReview: true });
  const template = {
    version: 1,
    slug: String(article?.slug || ''),
    status: 'AWAITING_MEDIA_REVIEW',
    images: prepared.entries.map((entry) => ({
      placement: entry.placement,
      variants: Object.fromEntries(REQUIRED_VARIANTS.map((extension) => [extension, {
        status: 'PENDING',
        artifact_sha256: entry.variants?.[extension]?.sha256 || '',
        matches_topic: false,
        no_misleading_text_or_logo: false,
        anatomy_and_equipment_plausible: false,
        embedded_text: entry.requires_exact_data_render
          ? {
            kind: 'CONTENT',
            transcription: '',
            claims_or_numbers_present: true,
            matches_article_claims: false,
            evidence_urls: [...entry.evidence_source_urls],
          }
          : { kind: 'NONE' },
        reviewed_by: '',
        reviewed_at: '',
        note: '',
      }])),
    })),
  };
  return { ...prepared, template };
}

function applyMediaReview(article, submission, options = {}) {
  const current = createMediaReviewTemplate(article, options);
  const errors = [...current.errors];
  if (submission?.version !== 1 || submission?.slug !== current.template.slug) errors.push('Media review ma inną wersję albo slug.');
  const submitted = new Map((Array.isArray(submission?.images) ? submission.images : []).map((image) => [image?.placement, image]));
  for (const expected of current.template.images) {
    const actual = submitted.get(expected.placement);
    if (!actual) {
      errors.push(`Media review ${expected.placement}: brak obrazu.`);
      continue;
    }
    const variantNames = Object.keys(actual.variants || {}).sort();
    if (JSON.stringify(variantNames) !== JSON.stringify([...REQUIRED_VARIANTS].sort())) {
      errors.push(`Media review ${expected.placement}: wymagane są dokładnie wpisy AVIF, WebP i JPG.`);
    }
    const entry = current.entries.find((item) => item.placement === expected.placement);
    entry.visual_review = { status: VERIFIED_REVIEW, variants: actual.variants || {} };
    validateVariantReviews(entry, errors);
  }
  if (submitted.size !== current.template.images.length) errors.push('Media review zawiera dodatkowy albo powtórzony placement.');
  if (errors.length) return { ok: false, errors, warnings: current.warnings };
  const promptByPlacement = new Map(promptMap(article).map((prompt) => [String(prompt.section_ref || '').trim(), prompt]));
  for (const expected of current.template.images) {
    const prompt = promptByPlacement.get(expected.placement);
    prompt.visual_review = { status: VERIFIED_REVIEW, variants: submitted.get(expected.placement).variants };
  }
  return { ok: true, errors: [], warnings: current.warnings };
}

module.exports = {
  REQUIRED_VARIANTS,
  applyMediaReview,
  createMediaReviewTemplate,
  createVariant,
  hammingHex,
  inspectImage,
  prepareArticleMedia,
  sectionRequiresPrimaryImage,
  validateManifestStructure,
};
const { requiresMainSectionContracts } = require('./article-section-contract');
const { warsawIso } = require('./time');
