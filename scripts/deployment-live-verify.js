#!/usr/bin/env node

const fs = require('node:fs');
const { atomicWriteFileSync } = require('./lib/atomic-file');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { canonicalFromHtml, heroAssetPaths, jpegDimensions, modifiedDates, sha256, verifyDeployment } = require('./lib/deployment-live-verifier');
const { assertPreparedPublicationState, extractLocalAssetPaths, publicFingerprint } = require('./prepare-deployment-marker');
const MAX_CONCURRENT_REQUESTS = 8;

async function forEachLimited(items, task) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_REQUESTS, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await task(items[index]);
    }
  }));
}

function parseArgs(argv) {
  const out = { baseUrl: 'https://fitpo50.pl', retries: 4, delayMs: 15000, timeoutMs: 20000 };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (token === '--reconcile-superseded') out.reconcileSuperseded = true;
    else if (token === '--base-url' && value) { out.baseUrl = value.replace(/\/$/, ''); index += 1; }
    else if (token === '--commit' && value) { out.commit = value; index += 1; }
    else if (token === '--retries' && value) { out.retries = Math.max(0, Number(value) || 0); index += 1; }
    else if (token === '--delay-ms' && value) { out.delayMs = Math.max(0, Number(value) || 0); index += 1; }
    else if (token === '--timeout-ms' && value) { out.timeoutMs = Math.max(1000, Number(value) || 20000); index += 1; }
  }
  return out;
}

function reconcileSupersededReport({ prior, oldMarker, currentCommit, remoteCommit, currentMarker, liveMarker, ancestor }) {
  if (!prior || !['CDN_REFRESH_PENDING', 'DEPLOYED', 'PUSHED'].includes(prior.status)) throw new Error('Raport nie jest oczekującym raportem wdrożenia.');
  if (!/^[a-f0-9]{40,64}$/i.test(prior.expected_commit || '') || !/^[a-f0-9]{40,64}$/i.test(currentCommit || '')) throw new Error('Brak prawidłowych identyfikatorów wydań.');
  if (prior.expected_commit === currentCommit || currentCommit !== remoteCommit || !ancestor) throw new Error('Nie potwierdzono, że nowszy commit zastąpił poprzedni na origin/main.');
  if (!prior.release_id || oldMarker?.release_id !== prior.release_id || !currentMarker?.release_id || currentMarker.release_id === prior.release_id) throw new Error('Markery nie potwierdzają dwóch różnych wydań.');
  if (JSON.stringify(liveMarker) !== JSON.stringify(currentMarker)) throw new Error('Serwer nie potwierdził obecnego markera.');
  return { version: 1, status: 'SUPERSEDED_UNVALIDATED', old_commit: prior.expected_commit, old_release_id: prior.release_id, current_commit: currentCommit, current_release_id: currentMarker.release_id, gsc_ready: false, input_cleanup_allowed: false, original: prior };
}

function saveSupersededReport(file, report) {
  const contents = `${JSON.stringify(report, null, 2)}\n`;
  try { fs.writeFileSync(file, contents, { encoding: 'utf8', flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST' || fs.readFileSync(file, 'utf8') !== contents) throw error;
  }
}

async function writeSupersededReport(args, marker) {
  if (args.baseUrl !== 'https://fitpo50.pl') throw new Error('Zamknięcie raportu wymaga potwierdzenia produkcji fitpo50.pl.');
  const reportDir = path.join('data', 'reports', 'local');
  const prior = JSON.parse(fs.readFileSync(path.join(reportDir, 'deployment-live-status.json'), 'utf8'));
  if (!/^[a-f0-9]{40,64}$/i.test(prior.expected_commit || '')) throw new Error('Nieprawidłowy commit starego raportu.');
  const currentCommit = git(['rev-parse', 'HEAD']);
  const remoteCommit = git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0] || '';
  const oldMarker = JSON.parse(git(['show', `${prior.expected_commit}:deployment.json`]));
  const committedMarker = JSON.parse(git(['show', `${currentCommit}:deployment.json`]));
  if (JSON.stringify(marker) !== JSON.stringify(committedMarker)) throw new Error('Lokalny marker nie odpowiada commitowi.');
  const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', prior.expected_commit, currentCommit], { encoding: 'utf8' });
  if (ancestry.error || (ancestry.status !== 0 && ancestry.status !== 1)) throw new Error('Nie udało się sprawdzić historii wydań.');
  const response = await fetchOne(`${args.baseUrl}/deployment.json`, args.timeoutMs);
  if (response.status !== 200) throw new Error(`Nie można odczytać bieżącego markera HTTP ${response.status}.`);
  if (git(['rev-parse', 'HEAD']) !== currentCommit || git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0] !== remoteCommit) throw new Error('Git zmienił się podczas sprawdzania raportu.');
  const report = reconcileSupersededReport({ prior, oldMarker, currentCommit, remoteCommit, currentMarker: marker, liveMarker: JSON.parse(response.body.toString('utf8')), ancestor: ancestry.status === 0 });
  const file = path.join(reportDir, `deployment-superseded-${prior.expected_commit}.json`);
  saveSupersededReport(file, report);
  console.log(`[${report.status}] Poprzedni raport zachowany; zapisano ${file}.`);
}

function verificationTargetsForMarker(baseUrl, marker, extraTargets = [], siteRoot = path.resolve('_site')) {
  const normalizedBase = String(baseUrl || '').replace(/\/$/, '');
  const targets = [{ url: `${normalizedBase}/deployment.json`, mode: 'marker' }];
  for (const target of [...(Array.isArray(marker?.verification_targets) ? marker.verification_targets : []), ...extraTargets]) {
    const relative = String(target?.path || '').replace(/^\/+/, '');
    if (!relative || relative.includes('..')) continue;
    if (targets.some((entry) => entry.url === `${normalizedBase}/${relative}`)) continue;
    const isCrosslinkReport = /^data\/crosslink-suggestions\/[^/]+\.json$/i.test(relative);
    const isProtectedTemplate = relative === 'article-template-bento.html';
    const localJpeg = /\.jpg$/i.test(relative) && path.join(siteRoot, relative);
    const localDimensions = localJpeg && fs.existsSync(localJpeg) ? jpegDimensions(fs.readFileSync(localJpeg)) : null;
    const markerDimensions = target?.mode === 'jpeg' && Number.isInteger(target.width) && Number.isInteger(target.height)
      ? { width: target.width, height: target.height }
      : null;
    const dimensions = localDimensions || markerDimensions;
    targets.push({
      url: `${normalizedBase}/${relative}`,
      mode: isProtectedTemplate ? 'protected' : (isCrosslinkReport ? 'reachable' : (dimensions ? 'jpeg' : target.mode)),
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : (!isProtectedTemplate && !isCrosslinkReport && target.sha256 ? { sha256: target.sha256 } : {})),
    });
  }
  return targets;
}

function articleHeroTargets(marker, siteRoot = path.resolve('_site')) {
  const root = path.resolve(siteRoot, '..');
  return (marker.articles || []).flatMap((article) => {
    const file = article.file || `${article.slug}.html`;
    const html = fs.readFileSync(path.join(siteRoot, file), 'utf8');
    const isTopicCenter = fs.existsSync(path.join(root, 'templates', 'topic-centers', file));
    return heroAssetPaths(html, { isTopicCenter }).map((asset) => ({ path: asset, mode: 'sha256', sha256: sha256(fs.readFileSync(path.join(siteRoot, asset))) }));
  });
}

function verifyTargetedRelease({ expectedCommit, remoteCommit, marker, responses, baseUrl, extraTargets = [] }) {
  const errors = [];
  const checks = [];
  const targets = verificationTargetsForMarker(baseUrl, marker, extraTargets);
  const markerTarget = targets[0];
  const liveMarker = responses.get(markerTarget.url);
  const expectedMarker = Buffer.from(`${JSON.stringify(marker, null, 2)}\n`);
  const markerMatches = Boolean(liveMarker?.status === 200 && sha256(liveMarker.body) === sha256(expectedMarker));
  if (!expectedCommit || remoteCommit !== expectedCommit) errors.push(`origin/main=${remoteCommit || 'MISSING'}; oczekiwano ${expectedCommit || 'MISSING'}.`);
  if (!markerMatches) errors.push(`${markerTarget.url}: brak markera bieżącego wydania${liveMarker?.status === 0 && liveMarker.error ? ` (HTTP 0: ${liveMarker.error})` : ''}.`);
  checks.push({ type: 'RELEASE_MARKER', url: markerTarget.url, pass: markerMatches });
  for (const target of targets.slice(1)) {
    const response = responses.get(target.url);
    let pass = false;
    let jpegDetail = '';
    if (target.mode === 'sha256') pass = response?.status === 200 && sha256(response.body) === target.sha256;
    else if (target.mode === 'jpeg') {
      const dimensions = response?.status === 200 ? jpegDimensions(response.body) : null;
      const expectedHeight = target.width > 1600 ? Math.round(target.height * 1600 / target.width) : target.height;
      const expectedWidth = target.width > 1600 ? 1600 : target.width;
      pass = response?.status === 200
        && /^image\/jpeg(?:\s*;|$)/i.test(String(response.contentType || ''))
        && dimensions?.width === expectedWidth
        && dimensions?.height !== undefined
        && Math.abs(dimensions.height - expectedHeight) <= (target.width > 1600 ? 1 : 0);
      jpegDetail = `; oczekiwane ${expectedWidth}x${expectedHeight}${target.width > 1600 ? ' (wysokość ±1)' : ''}, otrzymane ${dimensions ? `${dimensions.width}x${dimensions.height}` : 'brak'}, content-type ${response?.contentType || 'brak'}`;
    }
    else if (target.mode === 'absent') pass = [404, 410].includes(response?.status);
    else if (target.mode === 'protected') pass = [401, 403].includes(response?.status);
    else if (target.mode === 'reachable') pass = Boolean(response && ((response.status >= 200 && response.status < 400) || [401, 403].includes(response.status)));
    if (!pass) errors.push(`${target.url}: cel ${target.mode || 'UNKNOWN'} nie odpowiada bieżącemu wydaniu (HTTP ${response?.status ?? 0}${response?.status === 0 && response.error ? `: ${response.error}` : ''}${jpegDetail}).`);
    checks.push({ type: `CHANGED_${String(target.mode || 'UNKNOWN').toUpperCase()}`, url: target.url, pass });
  }
  const pushed = Boolean(expectedCommit && remoteCommit === expectedCommit);
  return {
    version: 2,
    status: !pushed ? 'NOT_PUSHED' : (!markerMatches ? 'PUSHED' : (errors.length ? 'DEPLOYED' : 'LIVE_DEPLOYED_AND_VALIDATED')),
    expected_commit: expectedCommit,
    remote_commit: remoteCommit,
    release_id: marker?.release_id || '',
    checks,
    errors,
  };
}

function normalizeFinalResult(result) {
  return result?.status === 'DEPLOYED' ? { ...result, status: 'CDN_REFRESH_PENDING' } : result;
}

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(String(result.stderr || result.stdout || '').trim() || `git ${args.join(' ')} failed`);
  return String(result.stdout || '').trim();
}

function isPublicRootHtmlPath(file) {
  const normalized = String(file || '').replace(/\\/g, '/');
  return /^[^/]+\.html$/i.test(normalized);
}

function localArticlesForCommit(commit, baseUrl) {
  const result = spawnSync('git', ['diff', '--name-only', `${commit}^`, commit, '--', '*.html'], { encoding: 'utf8' });
  if (result.status !== 0) return [];
  return String(result.stdout || '').split('\n').map((value) => value.trim()).filter(isPublicRootHtmlPath).flatMap((file) => {
    if (!fs.existsSync(file)) return [];
    const html = fs.readFileSync(file, 'utf8');
    if (!/"@type"\s*:\s*"BlogPosting"/.test(html)) return [];
    const canonical = canonicalFromHtml(html);
    const dates = modifiedDates(html);
    if (!canonical || dates.length !== 1) throw new Error(`${file}: niejednoznaczny canonical lub dateModified.`);
    const slug = path.basename(file, '.html');
    const imagePaths = extractLocalAssetPaths(html)
      .map((value) => new URL(value, canonical).href);
    const exportedHtml = path.join('_site', file);
    const exportedPdf = path.join('_site', 'assets', 'pdf', `${slug}.pdf`);
    if (!fs.existsSync(exportedHtml)) throw new Error(`Brak ${exportedHtml}.`);
    if (!fs.existsSync(exportedPdf)) throw new Error(`Brak ${exportedPdf}.`);
    return [{
      url: canonical,
      dateModified: dates[0],
      pdfUrl: `${baseUrl}/assets/pdf/${slug}.pdf`,
      imageUrls: [...new Set(imagePaths)],
      expectedHtmlSha256: sha256(fs.readFileSync(exportedHtml)),
      expectedPdfSha256: sha256(fs.readFileSync(exportedPdf)),
    }];
  });
}

function expectedBaseFiles(baseUrl) {
  const files = [
    ['/', 'index.html'],
    ['/porady.html', 'porady.html'],
    ['/sitemap.xml', 'sitemap.xml'],
    ['/llms.txt', 'llms.txt'],
    ['/llms-full.txt', 'llms-full.txt'],
    ['/assets/data/search-index.json', 'assets/data/search-index.json'],
  ];
  return files.map(([urlPath, localPath]) => ({ url: `${baseUrl}${urlPath}`, sha256: sha256(fs.readFileSync(path.join('_site', localPath))) }));
}

function newsUrlsFor(baseUrl, marker) {
  if (!require('./lib/change-scope').newsInScope(marker)) return [];
  if (Number(marker?.version || 0) < 3 || !marker?.news) return [];
  const paths = [marker.news.fallback?.path, ...(marker.news.runtime_images || []).map((entry) => entry?.path)]
    .filter(Boolean);
  return [...new Set(paths.map((relative) => `${baseUrl}/${String(relative).replace(/^\/+/, '')}`))];
}

function urlsFor(baseUrl, articles, newsUrls = []) {
  return [...new Set([
    `${baseUrl}/deployment.json`, `${baseUrl}/`, `${baseUrl}/porady.html`, `${baseUrl}/sitemap.xml`, `${baseUrl}/llms.txt`, `${baseUrl}/llms-full.txt`, `${baseUrl}/ads.txt`, `${baseUrl}/assets/data/search-index.json`,
    ...articles.flatMap((article) => [article.url, article.pdfUrl, ...(article.imageUrls || []), ...(article.listingUrls || [])]),
    ...newsUrls,
  ])];
}

async function fetchOne(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: 'no-store', headers: { 'cache-control': 'no-cache', 'user-agent': 'fitpo50-deployment-verifier/1.0' }, signal: controller.signal });
    return {
      status: response.status,
      contentType: response.headers?.get?.('content-type') || '',
      body: Buffer.from(await response.arrayBuffer()),
    };
  } finally { clearTimeout(timer); }
}

async function collect(urls, timeoutMs, options = {}) {
  const responses = new Map();
  const cacheBustedUrls = options.cacheBustedUrls || new Set();
  await forEachLimited(urls, async (url) => {
    const requestUrl = cacheBustedUrls.has(url) ? cacheBustUrl(url, options.releaseId) : url;
    try { responses.set(url, await fetchOne(requestUrl, timeoutMs)); }
    catch (error) { responses.set(url, { status: 0, body: Buffer.alloc(0), error: String(error.cause?.code || error.cause?.message || error.message || error) }); }
  });
  return responses;
}

function cacheBustUrl(url, releaseId) {
  const target = new URL(url);
  target.searchParams.set('__fitpo50_release', String(releaseId || Date.now()));
  return target.href;
}

async function warmCurrentRelease(urls, timeoutMs, releaseId) {
  await forEachLimited(urls, (url) => fetchOne(cacheBustUrl(url, releaseId), timeoutMs).catch(() => null));
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const marker = JSON.parse(fs.readFileSync('deployment.json', 'utf8'));
  if (args.reconcileSuperseded) return writeSupersededReport(args, marker);
  const fingerprint = publicFingerprint(path.join(process.cwd(), '_site'), marker.release_files || null);
  if (marker.public_fingerprint_sha256 !== fingerprint) throw new Error('deployment.json nie odpowiada bieżącemu eksportowi _site. Uruchom npm run deployment:prepare.');
  assertPreparedPublicationState(process.cwd(), marker);
  const expectedCommit = args.commit || git(['rev-parse', 'HEAD']);
  const articles = Array.isArray(marker.articles) && marker.version >= 2
    ? marker.articles.map((article) => ({
      url: article.url,
      dateModified: article.date_modified,
      pdfUrl: `${args.baseUrl}/${article.pdf_path}`,
      images: (article.images || []).map((image) => ({ url: `${args.baseUrl}/${image.path}`, expectedSha256: image.sha256 })),
      imageUrls: (article.images || []).map((image) => `${args.baseUrl}/${image.path}`),
      listingUrls: (article.listing_paths || []).map((file) => `${args.baseUrl}/${file}`),
      expectedHtmlSha256: article.html_sha256,
      expectedPdfSha256: article.pdf_sha256,
    }))
    : localArticlesForCommit(expectedCommit, args.baseUrl);
  const targeted = marker.version >= 4 && !((marker.change_scope || []).includes('full'));
  const extraTargets = targeted ? articleHeroTargets(marker) : [];
  const baseFiles = targeted ? [] : expectedBaseFiles(args.baseUrl);
  const newsUrls = newsUrlsFor(args.baseUrl, marker);
  const cacheBustedNewsUrls = new Set(newsUrls);
  let result;
  for (let attempt = 0; attempt <= args.retries; attempt += 1) {
    console.log(`[LIVE] Próba ${attempt + 1}/${args.retries + 1}.`);
    const remoteCommit = git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0] || '';
    const urls = targeted
      ? verificationTargetsForMarker(args.baseUrl, marker, extraTargets).map((target) => target.url)
      : urlsFor(args.baseUrl, articles, newsUrls);
    const responses = await collect(urls, args.timeoutMs, {
      cacheBustedUrls: cacheBustedNewsUrls,
      releaseId: marker.release_id,
    });
    result = targeted
      ? verifyTargetedRelease({ expectedCommit, remoteCommit, marker, responses, baseUrl: args.baseUrl, extraTargets })
      : verifyDeployment({
        expectedCommit,
        remoteCommit,
        marker,
        responses,
        baseUrl: args.baseUrl,
        baseFiles,
        articles,
        readLocalNewsFile: (imagePath) => fs.readFileSync(path.join('_site', imagePath)),
      });
    if (result.status === 'LIVE_DEPLOYED_AND_VALIDATED') break;
    if (attempt < args.retries) {
      if (result.status === 'DEPLOYED') {
        console.log(`[CACHE_PROPAGATING] Marker jest aktualny; odświeżam CDN dla wydania ${marker.release_id} i ponawiam kontrolę zwykłych URL-i.`);
        await warmCurrentRelease(urls, args.timeoutMs, marker.release_id);
      }
      await sleep(args.delayMs);
    }
  }
  const reportDir = path.join('data', 'reports', 'local');
  fs.mkdirSync(reportDir, { recursive: true });
  result = normalizeFinalResult(result);
  if (result.status === 'CDN_REFRESH_PENDING') {
    atomicWriteFileSync(path.join(reportDir, 'deployment-live-status.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    console.log(`[${result.status}] commit=${expectedCommit} release=${marker.release_id}`);
    if (result.errors.length) result.errors.forEach((error) => console.log(`[PENDING] ${error}`));
    console.log('[INFO] CDN jeszcze się odświeża; marker bieżącego wydania jest już aktualny.');
    return;
  }
  atomicWriteFileSync(path.join(reportDir, 'deployment-live-status.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(`[${result.status}] commit=${expectedCommit} release=${marker.release_id}`);
  if (result.errors.length) result.errors.forEach((error) => console.error(`[BLOCKER] ${error}`));
  if (result.status !== 'LIVE_DEPLOYED_AND_VALIDATED') process.exit(2);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[LIVE][FAIL] ${error.message || error}`);
    process.exit(1);
  });
}

module.exports = { articleHeroTargets, cacheBustUrl, collect, forEachLimited, isPublicRootHtmlPath, newsUrlsFor, normalizeFinalResult, parseArgs, reconcileSupersededReport, saveSupersededReport, verificationTargetsForMarker, verifyTargetedRelease };
