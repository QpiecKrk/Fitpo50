'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function publishedAssetFiles(prompt, root = process.cwd(), options = {}) {
  if (prompt?.published_asset === undefined) return null;
  const asset = prompt.published_asset;
  if (typeof asset !== 'string' || !/^assets\/[a-z0-9]+(?:-[a-z0-9]+)*\.jpg$/.test(asset)) {
    throw new Error('published_asset musi wskazywać dokładny plik assets/nazwa.jpg bez ścieżek nadrzędnych.');
  }
  const base = path.basename(asset, '.jpg');
  const directory = fs.realpathSync(path.join(root, 'assets'));
  const files = Object.fromEntries(['jpg', 'webp', 'avif'].map((extension) => {
    const file = path.join(root, 'assets', `${base}.${extension}`);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      if (!options.allowMissing) throw new Error(`published_asset: brak assets/${base}.${extension}.`);
    } else if (path.dirname(fs.realpathSync(file)) !== directory) throw new Error(`published_asset: plik poza assets: ${file}`);
    return [extension, file];
  }));
  return { base, files, published_asset: asset };
}

function articlePackageFileNames(article) {
  const names = new Set();
  const slug = String(article?.slug || '').trim();
  for (const prompt of Array.isArray(article?.image_prompts_v4) ? article.image_prompts_v4 : []) {
    if (prompt?.published_asset !== undefined) continue;
    const base = String(prompt?.filename_base || '').trim();
    const sourceFile = String(prompt?.source_file || '').trim();
    if (!slug || (base !== slug && !base.startsWith(`${slug}-`))) continue;
    if (sourceFile && sourceFile === path.basename(sourceFile)) names.add(sourceFile);
    if (!base || base !== path.basename(base)) continue;
    for (const extension of ['avif', 'webp', 'jpg']) names.add(`${base}.${extension}`);
  }
  return names;
}

function referencedPackageFiles(jsonFile, assetsDir, article) {
  const files = new Set([path.resolve(jsonFile)]);
  for (const name of articlePackageFileNames(article)) files.add(path.resolve(assetsDir, name));
  return [...files].sort((left, right) => left.localeCompare(right, 'pl'));
}

function ignoredPackageFiles(jsonFile, assetsDir, article) {
  const root = path.resolve(assetsDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  const referenced = new Set(referencedPackageFiles(jsonFile, root, article).map((file) => path.resolve(file)));
  const discovered = [];
  const visit = (directory) => fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) visit(target);
    else if (entry.isFile()) discovered.push(path.resolve(target));
  });
  visit(root);
  return discovered
    .filter((file) => !referenced.has(file))
    .map((file) => path.relative(root, file).replace(/\\/g, '/'))
    .sort((left, right) => left.localeCompare(right, 'pl'));
}

function packageIdentity(jsonFile, assetsDir, article, options = {}) {
  const root = path.resolve(assetsDir);
  const entries = referencedPackageFiles(jsonFile, root, article).map((file) => ({
    path: path.relative(root, file).replace(/\\/g, '/') || path.basename(file),
    sha256: fs.existsSync(file) && fs.statSync(file).isFile() ? sha256File(file) : null,
  }));
  for (const prompt of article?.image_prompts_v4 || []) {
    const published = publishedAssetFiles(prompt, options.root || process.cwd(), { allowMissing: true });
    if (!published) continue;
    for (const [extension, file] of Object.entries(published.files)) {
      entries.push({ path: `@published/assets/${published.base}.${extension}`, sha256: fs.existsSync(file) ? sha256File(file) : null });
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  const hash = crypto.createHash('sha256')
    .update(entries.map((entry) => `${entry.path}\0${entry.sha256 || 'MISSING'}`).join('\n'))
    .digest('hex');
  return { hash, entries, ignored_files: ignoredPackageFiles(jsonFile, root, article) };
}

module.exports = { articlePackageFileNames, ignoredPackageFiles, packageIdentity, publishedAssetFiles, referencedPackageFiles, sha256File };
