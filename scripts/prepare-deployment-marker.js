#!/usr/bin/env node

const crypto = require('node:crypto');
const fs = require('node:fs');
const { atomicWriteFileSync } = require('./lib/atomic-file');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { canonicalFromHtml, modifiedDates } = require('./lib/deployment-live-verifier');
const { categoryFileFromKey, normalizeCategory } = require('./lib/categories');
const { warsawIso } = require('./lib/time');
const { checkNewsFallbackSync } = require('./news-deploy-sync-gate');
const { assertResolvedScope, classifyChangedFiles, collectChangedFiles, isArticlePath, isNewsPath, newsInScope, selectedFiles, withoutSitePrefix } = require('./lib/change-scope');

const PUBLICATION_STATE_DETAILS = path.join('.cache', 'deployment-publication-state.json');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function publicFingerprint(siteDir, files = null) {
  const required = files ? files.filter((file) => file.startsWith('_site/') && file !== '_site/deployment.json').map((file) => file.slice(6)).sort()
    : ['index.html', 'porady.html', 'sitemap.xml', 'llms.txt', 'llms-full.txt', 'assets/data/search-index.json'];
  const entries = required.map((relativePath) => {
    const absolutePath = path.join(siteDir, relativePath);
    if (!fs.existsSync(absolutePath)) {
      if (files) return `${relativePath}\0MISSING`;
      throw new Error(`Brak wymaganego pliku eksportu: ${relativePath}`);
    }
    return `${relativePath}\0${sha256(fs.readFileSync(absolutePath))}`;
  });
  return sha256(entries.join('\n'));
}

function readCachedNewsSnapshot(rootDir) {
  const markerPath = path.join(rootDir, 'deployment.json');
  if (!fs.existsSync(markerPath)) return null;
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (_error) {
    return null;
  }
  const fallback = marker?.news?.fallback;
  if (!fallback || !Array.isArray(marker?.news?.runtime_images)) return null;
  const snapshot = {
    fallback_path: fallback.path,
    fallback_sha256: fallback.sha256,
    runtime_images: marker.news.runtime_images,
  };
  normalizeNewsSnapshot(snapshot);
  return snapshot;
}

function gitPublicationPaths(rootDir) {
  const result = spawnSync('git', [
    'ls-files', '-z', '--cached', '--others', '--exclude-standard',
  ], { cwd: rootDir, encoding: null, maxBuffer: 50 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`Nie można ustalić plików publikacji z indeksu Git: ${String(result.stderr || result.stdout || '').trim()}`);
  }
  return new Set(result.stdout.toString('utf8').split('\0').filter(Boolean).map((file) => file.replace(/\\/g, '/')));
}

function publicationStateSnapshot(rootDir, selected = null) {
  const eligible = selected ? new Set(selected) : gitPublicationPaths(rootDir);
  const siteFiles = [...eligible]
    .filter((file) => file.startsWith('_site/') && file !== '_site/deployment.json')
    .filter((file) => {
      const absolute = path.join(rootDir, file);
      if (!fs.existsSync(absolute)) return false;
      if (fs.lstatSync(absolute).isSymbolicLink()) throw new Error(`Eksport publikacji zawiera niedozwolony symlink: ${file}`);
      return fs.statSync(absolute).isFile();
    });
  const files = [];
  for (const sitePath of siteFiles) {
    files.push({ path: sitePath, sha256: sha256(fs.readFileSync(path.join(rootDir, sitePath))) });
    const sourcePath = sitePath.slice('_site/'.length);
    const source = path.join(rootDir, sourcePath);
    if (eligible.has(sourcePath) && fs.existsSync(source) && fs.statSync(source).isFile()) {
      files.push({ path: sourcePath, sha256: sha256(fs.readFileSync(source)) });
    }
  }
  files.sort((left, right) => left.path.localeCompare(right.path, 'pl'));
  return {
    files,
    fingerprint: sha256(files.map((entry) => `${entry.path}\0${entry.sha256}`).join('\n')),
  };
}

function publicationStateFingerprint(rootDir) {
  return publicationStateSnapshot(rootDir).fingerprint;
}

function publicationStateDifferences(expectedFiles, actualFiles) {
  const expected = new Map((expectedFiles || []).map((entry) => [entry.path, entry.sha256]));
  const actual = new Map((actualFiles || []).map((entry) => [entry.path, entry.sha256]));
  return {
    missing: [...expected.keys()].filter((file) => !actual.has(file)).sort((a, b) => a.localeCompare(b, 'pl')),
    additional: [...actual.keys()].filter((file) => !expected.has(file)).sort((a, b) => a.localeCompare(b, 'pl')),
    changed: [...expected.keys()].filter((file) => actual.has(file) && actual.get(file) !== expected.get(file)).sort((a, b) => a.localeCompare(b, 'pl')),
  };
}

function publicationStateDetailsPath(rootDir) {
  return path.join(rootDir, PUBLICATION_STATE_DETAILS);
}

function readPublicationStateDetails(rootDir, fingerprint) {
  const file = publicationStateDetailsPath(rootDir);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed.publication_state_sha256 !== fingerprint || !Array.isArray(parsed.files)) return null;
    return parsed.files;
  } catch (_error) {
    return null;
  }
}

function assertPreparedPublicationState(rootDir, marker) {
  if (!marker?.prepared_from_head || !marker?.publication_state_sha256) {
    throw new Error('deployment.json nie jest powiązany z HEAD i pełnym stanem publikacji. Uruchom npm run deployment:prepare.');
  }
  const current = publicationStateSnapshot(rootDir, marker.release_files || null);
  if (current.fingerprint !== marker.publication_state_sha256) {
    const currentHead = gitLines(rootDir, ['rev-parse', 'HEAD'])[0] || 'UNKNOWN';
    const expectedFiles = readPublicationStateDetails(rootDir, marker.publication_state_sha256);
    const detail = expectedFiles
      ? (() => {
        const differences = publicationStateDifferences(expectedFiles, current.files);
        const format = (values) => (values.length ? values.join(', ') : '(brak)');
        return `; brakujące: ${format(differences.missing)}; dodatkowe: ${format(differences.additional)}; zmienione: ${format(differences.changed)}`;
      })()
      : '; szczegóły plików niedostępne w tym checkout (lokalny plik diagnostyczny nie jest publikowany)';
    throw new Error(`DEPLOYMENT_PREPARE_STALE: pliki publikacji zmieniły się po przygotowaniu markera (prepared_from_head=${marker.prepared_from_head}, current_head=${currentHead})${detail}. Uruchom ponownie prepush:local i deployment:prepare.`);
  }
  return true;
}

function gitLines(rootDir, args) {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  return result.status === 0 ? String(result.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean) : [];
}

function normalizeDeploymentPath(file) {
  return String(file || '').replace(/^.* -> /, '').replace(/^_site\//, '').replace(/\\/g, '/');
}

function changedDeploymentPaths(rootDir, options = {}) {
  const statusResult = spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: rootDir, encoding: 'utf8' });
  const status = statusResult.status === 0
    ? String(statusResult.stdout || '').split('\n').filter(Boolean).map((line) => line.slice(3).trim())
    : [];
  const ahead = gitLines(rootDir, ['diff', '--name-only', '--no-renames', 'origin/main...HEAD']);
  const boundary = gitLines(rootDir, ['log', '-1', '--format=%H', '--', 'deployment.json'])[0] || '';
  const sinceMarker = boundary ? gitLines(rootDir, ['diff', '--name-only', '--no-renames', boundary, '--']) : [];
  const historical = options.includeSinceMarker ? sinceMarker : [];
  return [...new Set([...status, ...ahead, ...historical].map(normalizeDeploymentPath).filter(Boolean))];
}

function blogPostingFiles(rootDir) {
  const siteDir = path.join(rootDir, '_site');
  if (!fs.existsSync(siteDir)) return [];
  return fs.readdirSync(siteDir)
    .filter((file) => /^[^/]+\.html$/i.test(file))
    .filter((file) => /"@type"\s*:\s*"BlogPosting"/.test(fs.readFileSync(path.join(siteDir, file), 'utf8')));
}

function extractLocalAssetPaths(html) {
  const values = [];
  for (const tag of String(html || '').matchAll(/<(?:source|img)\b[^>]*>/gi)) {
    for (const attribute of tag[0].matchAll(/\b(?:src|srcset)\s*=\s*["']([^"']+)["']/gi)) {
      values.push(...attribute[1].split(',').map((entry) => entry.trim().split(/\s+/)[0]));
    }
  }
  return [...new Set(values
    .filter((value) => value && !/^(?:https?:|data:|\/\/)/i.test(value))
    .map((value) => value.replace(/^\.?\//, '').split(/[?#]/)[0])
    .filter(Boolean))];
}

function ownedArtifactPaths(rootDir, file) {
  const slug = path.basename(file, '.html');
  const html = fs.readFileSync(path.join(rootDir, '_site', file), 'utf8');
  const images = extractLocalAssetPaths(html);
  return new Set([file, `assets/pdf/${slug}.pdf`, ...images]);
}

function changedRootArticles(rootDir, selected = null) {
  const changed = new Set(selected ? selected.map(normalizeDeploymentPath) : changedDeploymentPaths(rootDir));
  return blogPostingFiles(rootDir)
    .filter((file) => [...ownedArtifactPaths(rootDir, file)].some((artifact) => changed.has(artifact)))
    .sort((a, b) => a.localeCompare(b, 'pl'));
}

// The last committed marker remains a release boundary even after origin/main
// advances. Do not use origin/main as the only completeness check.
function assertArticleInventoryComplete(rootDir, articles, selected = null) {
  if (selected) {
    const included = new Set(articles.map((article) => article.file));
    const missing = changedRootArticles(rootDir, selected).filter((file) => !included.has(file));
    if (missing.length) throw new Error(`DEPLOYMENT_ARTICLES_INCOMPLETE: ${missing.join(', ')}`);
    return;
  }
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`Kontrola kompletności markera: git ${args.join(' ')}: ${result.stderr || result.stdout}`);
    return String(result.stdout || '').trim();
  };
  const boundary = git(['log', '-1', '--format=%H', '--', 'deployment.json']);
  const changed = boundary
    ? git(['diff', '--name-only', '--no-renames', boundary, '--', '_site/*.html']).split('\n')
    : git(['ls-files', '--', '_site/*.html']).split('\n');
  changed.push(...git(['ls-files', '--others', '--exclude-standard', '--', '_site/*.html']).split('\n'));
  const included = new Set(articles.map((article) => article.file));
  const missing = [...new Set(changed)]
    .filter((file) => /^_site\/[^/]+\.html$/i.test(file))
    .filter((file) => fs.existsSync(path.join(rootDir, file)))
    .filter((file) => /"@type"\s*:\s*"BlogPosting"/.test(fs.readFileSync(path.join(rootDir, file), 'utf8')))
    .map((file) => file.slice('_site/'.length))
    .filter((file) => !included.has(file));
  const changedPaths = new Set(changedDeploymentPaths(rootDir, { includeSinceMarker: true }));
  for (const file of blogPostingFiles(rootDir)) {
    if (included.has(file)) continue;
    const changedArtifacts = [...ownedArtifactPaths(rootDir, file)].filter((artifact) => artifact !== file && changedPaths.has(artifact));
    if (changedArtifacts.length) missing.push(`${file} (artefakty: ${changedArtifacts.join(', ')})`);
  }
  if (missing.length) throw new Error(`DEPLOYMENT_ARTICLES_INCOMPLETE: zmienione BlogPosting w _site pominięte w articles: ${missing.join(', ')}. Marker przygotuj przed commitem i jednym pushem treści oraz markera.`);
}

function articleDeploymentEntry(rootDir, file) {
  const htmlPath = path.join(rootDir, '_site', file);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const canonical = canonicalFromHtml(html);
  const dates = modifiedDates(html);
  if (!canonical || dates.length !== 1) throw new Error(`${file}: marker wymaga jednego canonical i dateModified.`);
  const slug = path.basename(file, '.html');
  const pdfRelative = path.join('assets', 'pdf', `${slug}.pdf`);
  const pdfPath = path.join(rootDir, '_site', pdfRelative);
  if (!fs.existsSync(pdfPath)) throw new Error(`${file}: brak PDF w _site.`);
  const imagePaths = extractLocalAssetPaths(html)
    .filter((value) => fs.existsSync(path.join(rootDir, '_site', value)));
  const section = html.match(/<meta\b(?=[^>]*\bproperty=["']article:section["'])(?=[^>]*\bcontent=["']([^"']+)["'])[^>]*>/i)?.[1] || 'ciekawe';
  const categoryFile = categoryFileFromKey(normalizeCategory(section).key);
  const isTopicCenter = fs.existsSync(path.join(rootDir, 'templates', 'topic-centers', file));
  const listingCandidates = ['index.html', 'porady.html', categoryFile, 'assets/data/search-index.json'];
  const listingPaths = listingCandidates.filter((relativePath) => {
    const listing = path.join(rootDir, '_site', relativePath);
    return fs.existsSync(listing) && fs.readFileSync(listing, 'utf8').includes(file);
  });
  const requiredListings = isTopicCenter
    ? ['assets/data/search-index.json']
    : ['porady.html', categoryFile, 'assets/data/search-index.json'];
  for (const requiredListing of requiredListings) {
    if (!listingPaths.includes(requiredListing)) throw new Error(`${file}: eksport nie zawiera artykułu w ${requiredListing}.`);
  }
  return {
    file,
    slug,
    url: canonical,
    date_modified: dates[0],
    html_sha256: sha256(fs.readFileSync(htmlPath)),
    pdf_path: pdfRelative.replace(/\\/g, '/'),
    pdf_sha256: sha256(fs.readFileSync(pdfPath)),
    images: [...new Set(imagePaths)].sort().map((relativePath) => ({ path: relativePath, sha256: sha256(fs.readFileSync(path.join(rootDir, '_site', relativePath))) })),
    listing_paths: listingPaths,
  };
}

function normalizeNewsSnapshot(snapshot) {
  const fallbackPath = String(snapshot?.fallback_path || '').trim().replace(/\\/g, '/');
  const fallbackSha256 = String(snapshot?.fallback_sha256 || '').trim().toLowerCase();
  if (fallbackPath !== 'assets/data/news-fallback.json') {
    throw new Error('NEWS_SNAPSHOT_INVALID: brak prawidłowego fallback_path assets/data/news-fallback.json.');
  }
  if (!/^[a-f0-9]{64}$/.test(fallbackSha256)) {
    throw new Error('NEWS_SNAPSHOT_INVALID: brak prawidłowego fallback_sha256 w wyniku bramki NEWS.');
  }
  if (!Array.isArray(snapshot?.runtime_images)) {
    throw new Error('NEWS_SNAPSHOT_INVALID: runtime_images musi być tablicą.');
  }
  const runtimeImages = snapshot.runtime_images.map((entry) => {
    const imagePath = String(entry?.path || '').trim().replace(/\\/g, '/');
    const imageSha256 = String(entry?.sha256 || '').trim().toLowerCase();
    if (!/^assets\/news\/[A-Za-z0-9_-]+\.(?:avif|webp|jpg)$/i.test(imagePath)) {
      throw new Error(`NEWS_SNAPSHOT_INVALID: niedozwolona ścieżka obrazu ${imagePath || '(brak)'}.`);
    }
    if (!/^[a-f0-9]{64}$/.test(imageSha256)) {
      throw new Error(`NEWS_SNAPSHOT_INVALID: brak prawidłowego SHA-256 dla ${imagePath}.`);
    }
    return { path: imagePath, sha256: imageSha256 };
  }).sort((left, right) => left.path.localeCompare(right.path, 'pl'));
  if (new Set(runtimeImages.map((entry) => entry.path)).size !== runtimeImages.length) {
    throw new Error('NEWS_SNAPSHOT_INVALID: runtime_images zawiera zduplikowane ścieżki.');
  }
  return {
    fallback: { path: fallbackPath, sha256: fallbackSha256 },
    runtime_images: runtimeImages,
  };
}

function deploymentVerificationTargets(rootDir, changedFiles) {
  const targets = new Map();
  for (const original of changedFiles || []) {
    const relative = withoutSitePrefix(original);
    if (!relative || ['deployment.json', 'data/news-live.json'].includes(relative)) continue;
    const exported = path.join(rootDir, '_site', relative);
    const source = path.join(rootDir, relative);
    const minifiedPublicAsset = /^(?:dist\/.*\.js|style\.css|article\.css)$/i.test(relative);
    const isPublic = fs.existsSync(exported)
      || minifiedPublicAsset
      || relative.startsWith('admin/')
      || isArticlePath(relative)
      || isNewsPath(relative)
      || relative === 'ads.txt';
    if (!isPublic) continue;
    if (relative === 'article-template-bento.html') {
      targets.set(relative, { path: relative, mode: 'protected' });
      continue;
    }
    if (!fs.existsSync(exported) && !fs.existsSync(source)) {
      targets.set(relative, { path: relative, mode: 'absent' });
      continue;
    }
    if (/\.php$/i.test(relative)) {
      targets.set(relative, { path: relative, mode: 'reachable' });
      continue;
    }
    // Raport pomocniczy importera jest celowo chroniony na produkcji (HTTP 403),
    // więc potwierdzamy tylko osiągalność chronionej ścieżki, nie jej zawartość.
    if (/^data\/crosslink-suggestions\/[^/]+\.json$/i.test(relative)) {
      targets.set(relative, { path: relative, mode: 'reachable' });
      continue;
    }
    let local = fs.existsSync(exported) ? exported : source;
    // Hostinger wdraża pliki źródłowe; te pliki eksport dodatkowo minifikuje.
    if (minifiedPublicAsset) {
      if (!fs.existsSync(source)) throw new Error(`${relative}: brak pliku źródłowego wdrażanego na serwer.`);
      if (!(changedFiles || []).includes(relative)) {
        const committed = spawnSync('git', ['show', `HEAD:${relative}`], { cwd: rootDir, encoding: null, maxBuffer: 20 * 1024 * 1024 });
        if (committed.status !== 0 || !Buffer.from(committed.stdout).equals(fs.readFileSync(source))) {
          throw new Error(`${relative}: wersja źródłowa jest zmieniona poza zakresem wydania.`);
        }
      }
      local = source;
    }
    targets.set(relative, { path: relative, mode: 'sha256', sha256: sha256(fs.readFileSync(local)) });
  }
  return [...targets.values()].sort((left, right) => left.path.localeCompare(right.path, 'pl'));
}

function prepareDeploymentMarker(rootDir, options = {}) {
  const siteDir = path.join(rootDir, '_site');
  if (!fs.existsSync(siteDir)) throw new Error('Brak katalogu _site. Najpierw wykonaj eksport.');
  const releaseFiles = Array.isArray(options.changedFiles) ? selectedFiles(['--files-json', JSON.stringify(options.changedFiles)], {}) : null;
  const articles = changedRootArticles(rootDir, releaseFiles).map((file) => articleDeploymentEntry(rootDir, file));
  assertArticleInventoryComplete(rootDir, articles, releaseFiles);
  const publicationState = publicationStateSnapshot(rootDir, releaseFiles);
  const news = normalizeNewsSnapshot(options.newsSnapshot);
  let changedFiles = options.changedFiles;
  if (!changedFiles) {
    try { changedFiles = collectChangedFiles(rootDir); }
    catch (_error) { changedFiles = changedDeploymentPaths(rootDir); }
  }
  const changeClassification = assertResolvedScope(classifyChangedFiles(changedFiles));
  const marker = {
    version: 4,
    release_id: options.releaseId || crypto.randomUUID(),
    prepared_at: options.preparedAt || warsawIso(),
    prepared_from_head: gitLines(rootDir, ['rev-parse', 'HEAD'])[0] || '',
    publication_state_sha256: publicationState.fingerprint,
    public_fingerprint_sha256: publicFingerprint(siteDir, releaseFiles),
    ...(releaseFiles ? { release_files: releaseFiles, release_file_hashes: Object.fromEntries(releaseFiles.filter((file) => !['deployment.json', '_site/deployment.json'].includes(file)).map((file) => [file, fs.existsSync(path.join(rootDir, file)) ? sha256(fs.readFileSync(path.join(rootDir, file))) : null])) } : {}),
    change_scope: changeClassification.scopes,
    verification_targets: deploymentVerificationTargets(rootDir, changedFiles),
    news,
    articles,
  };
  fs.mkdirSync(path.dirname(publicationStateDetailsPath(rootDir)), { recursive: true });
  atomicWriteFileSync(publicationStateDetailsPath(rootDir), `${JSON.stringify({
    publication_state_sha256: publicationState.fingerprint,
    files: publicationState.files,
  }, null, 2)}\n`, 'utf8');
  const serialized = `${JSON.stringify(marker, null, 2)}\n`;
  atomicWriteFileSync(path.join(rootDir, 'deployment.json'), serialized, 'utf8');
  atomicWriteFileSync(path.join(siteDir, 'deployment.json'), serialized, 'utf8');
  return marker;
}

function runDeploymentPrepare(rootDir, options = {}) {
  const newsSyncCheck = options.newsSyncCheck || checkNewsFallbackSync;
  const markerPrepare = options.markerPrepare || prepareDeploymentMarker;
  const markerOptions = { ...(options.markerOptions || {}) };
  let changedFiles = markerOptions.changedFiles;
  if (!Array.isArray(changedFiles)) {
    try {
      changedFiles = collectChangedFiles(rootDir);
    } catch (_error) {
      changedFiles = null;
    }
  }
  const classification = Array.isArray(changedFiles)
    ? assertResolvedScope(classifyChangedFiles(changedFiles))
    : { full: true, scopes: ['full'] };
  const requiresNews = newsInScope(classification);
  const newsSnapshot = requiresNews ? newsSyncCheck({ root: rootDir }) : readCachedNewsSnapshot(rootDir);
  if (!newsSnapshot) throw new Error('NEWS_SNAPSHOT_MISSING: brak zapisanego snapshotu NEWS. Zakres bez NEWS nie uruchamia połączenia FTPS; przywróć ostatni marker wydania.');
  normalizeNewsSnapshot(newsSnapshot);
  return markerPrepare(rootDir, { ...markerOptions, ...(Array.isArray(changedFiles) ? { changedFiles } : {}), newsSnapshot });
}

if (require.main === module) {
  try {
    const files = selectedFiles();
    const marker = runDeploymentPrepare(process.cwd(), files ? { markerOptions: { changedFiles: files } } : {});
    console.log(`[DEPLOYMENT PREPARED] ${marker.release_id}`);
    console.log('Marker: deployment.json oraz _site/deployment.json');
  } catch (error) {
    console.error(`[DEPLOYMENT PREPARE][FAIL] ${error.message || error}`);
    process.exit(error && Number.isInteger(error.exitCode) ? error.exitCode : 1);
  }
}

module.exports = {
  articleDeploymentEntry,
  assertPreparedPublicationState,
  changedDeploymentPaths,
  changedRootArticles,
  deploymentVerificationTargets,
  extractLocalAssetPaths,
  prepareDeploymentMarker,
  normalizeNewsSnapshot,
  runDeploymentPrepare,
  publicationStateFingerprint,
  publicationStateDifferences,
  publicationStateSnapshot,
  publicationStateDetailsPath,
  readPublicationStateDetails,
  readCachedNewsSnapshot,
  publicFingerprint,
  sha256,
};
