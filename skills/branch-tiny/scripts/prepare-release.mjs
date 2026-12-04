#!/usr/bin/env node
// Local-only preparation: no Google access and no manifest/state mutations.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, realpath, writeFile } from 'node:fs/promises';

const [repoInput, appInput, ...extra] = process.argv.slice(2);
if (!repoInput || !appInput || extra.length) {
  console.error('Usage (from repository root): node --import tsx prepare-release.mjs REPO_DIR APP_DIR');
  process.exit(1);
}
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error('Node 22.13+ is required.');
const repo = await realpath(repoInput);
const app = await realpath(appInput);
const { snapshot, buildSectionedSnapshot } = await import(pathToFileURL(path.join(repo, 'packages/publisher/src/build.ts')).href);
const { hashBytes } = await import(pathToFileURL(path.join(repo, 'packages/core/src/archives.ts')).href);
const { encodeAssetParts } = await import(pathToFileURL(path.join(repo, 'packages/core/src/assetCodec.ts')).href);
const { hash } = await import(pathToFileURL(path.join(repo, 'packages/core/src/model.ts')).href);
const built = await buildSectionedSnapshot(await snapshot(app, 50 * 1024 * 1024));
const staging = path.join(app, '.branch', 'staged');
await mkdir(staging, { recursive: true });
// Refuse redirected output outside the app (e.g. a symlinked .branch directory).
const actualStaging = await realpath(staging);
const relative = path.relative(app, actualStaging);
if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
  throw new Error('The app staging directory resolves outside the project.');
}
const output = path.join(actualStaging, built.bundle.releaseId);
await mkdir(output); // Exclusive: a previous prepared release is never overwritten.
const buildPath = path.join(output, 'build.json');
const assetParts = [];
const bundlePath = path.join(output, 'bundle.json');
const sourcePath = path.join(output, 'source.json');
const { assetContents, sourceText: _sourceText, sourceHash: _sourceHash, ...frozen } = built;
const unique = [...new Map(built.assets.map(asset => [asset.sha256, asset])).values()];
for (const asset of unique) {
  const images = encodeAssetParts(assetContents.get(asset.sha256));
  const parts = [];
  for (const [index, bytes] of images.entries()) { const file = path.join(output, `${asset.sha256}-${index}.png`); await writeFile(file, bytes, {flag:'wx'}); parts.push({ file, pngSha256: hashBytes(bytes) }); }
  assetParts.push({ ...asset, parts });
}
await writeFile(buildPath, JSON.stringify(frozen), { flag: 'wx' });
await writeFile(bundlePath, built.bundleText, { flag: 'wx' });
await writeFile(sourcePath, JSON.stringify({ format: 3, config: built.config, files: built.textFiles, assets: built.assets }), { flag: 'wx' });
const receipt = {
  format: 3, buildPath, assetParts,
  appId: built.bundle.appId,
  releaseId: built.bundle.releaseId,
  title: built.title,
  primaryColor: built.primaryColor,
  ...(built.icon ? { icon: built.icon } : {}),
  bundlePath,
  sourcePath,
  sha256: hash(built.bundleText),
  sourceSha256: built.sourceDigest,
  bundleBytes: Buffer.byteLength(built.bundleText),
  sourceBytes: Buffer.byteLength(JSON.stringify(built.textFiles)),
  sourceDocumentUnits: built.sourceDocumentUnits,
  ...(built.sourceDocumentUnits >= 720_000 ? { warning: 'Source document is near its 900,000 UTF-16-unit limit.' } : {}),
  published: false,
};
await writeFile(path.join(output, 'prepared.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(receipt, null, 2));
