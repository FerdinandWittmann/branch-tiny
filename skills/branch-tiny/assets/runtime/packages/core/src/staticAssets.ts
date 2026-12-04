import { AssetsDocument } from './assetsDocument';
import { ARCHIVE_LIMIT, hashBytes, readArchive } from './archives';
import { BranchError, HostAsset } from './model';
import { GoogleClient } from './google';
import { ReleaseV2, StorageManifest } from './storage';
import { ScopedCache } from './cache';

export const staticMimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'font/woff', 'font/woff2', 'font/ttf', 'font/otf']);
export function validateAssetContents(assets: HostAsset[]) {
  const content = new Map<string, HostAsset>(); let total = 0;
  for (const asset of assets) {
    if (!staticMimeTypes.has(asset.mimeType) || content.has(asset.sha256) || hashBytes(asset.bytes) !== asset.sha256) throw new BranchError('INTEGRITY', 'Invalid static asset bytes or MIME type.');
    total += asset.bytes.length; content.set(asset.sha256, asset);
  }
  if (total > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'Expanded static assets exceed 50 MiB.');
  return content;
}
export function validateStaticAssets(assets: HostAsset[], release: ReleaseV2) {
  const content = validateAssetContents(assets);
  if (content.size !== new Set(release.assets.map(asset => asset.sha256)).size) throw new BranchError('INTEGRITY', 'The cached asset set is incomplete.');
  for (const entry of release.assets) {
    const bytes = content.get(entry.sha256);
    if (!bytes || bytes.bytes.length !== entry.size || bytes.mimeType !== entry.mimeType) throw new BranchError('INTEGRITY', 'The selected release asset set differs from the cache.');
  }
  return assets;
}
export async function loadStaticAssets(google: GoogleClient, manifest: StorageManifest, onMissing?: (message: string) => void, cache?: ScopedCache) {
  const release = manifest.published;
  if (!release) throw new BranchError('NO_RELEASE', 'This app has no release.');
  if (manifest.format === 3) {
    const doc = new AssetsDocument(google, manifest.assetsDocId!, manifest.appId, { async read() { return null; }, async write() { throw new Error('Read only'); }, async clear() {} }, { async get() { return null; }, async set() {}, async exclusive(work) { return work(); } }, false, cache);
    const assets: HostAsset[] = [];
    for (const asset of new Map(release.assets.map(a => [a.sha256, a])).values()) {
      try { const content = await doc.readBytes(asset.objectIds![0], asset); assets.push({ sha256: asset.sha256, mimeType: asset.mimeType, bytes: content.bytes }); }
      catch(error) { if (!onMissing || !(error instanceof BranchError) || !['ASSET_LOST','ASSET_DAMAGED'].includes(error.code)) throw error; onMissing(`Asset ${asset.path} was lost or damaged. Reupload it through your AI chat.`); }
    }
    return onMissing ? [...validateAssetContents(assets).values()] : validateStaticAssets(assets, release);
  }
  const epoch = cache?.cache.epoch;
  let archive: ReturnType<typeof readArchive> | undefined;
  const assets: HostAsset[] = [];
  // Cache individual verified files. A changed ZIP/release can reuse unchanged
  // content, and the expanded archive is retained only during this load.
  for (const asset of new Map(release.assets.map(asset => [asset.sha256, asset])).values()) {
    const key = `content:${asset.sha256}:${asset.mimeType}:${asset.size}`;
    let bytes = await cache?.get(key);
    if (bytes && (bytes.length !== asset.size || hashBytes(bytes) !== asset.sha256)) bytes = null;
    if (!bytes) {
      archive ??= readArchive(await google.downloadBinary(manifest.staticFileId!), { kind: 'static', appId: manifest.appId });
      bytes = archive.contents.get(`assets/${asset.sha256}`);
      const descriptor = archive.catalogue.entries.find(entry => entry.path === `assets/${asset.sha256}`);
      if (!bytes || descriptor?.sha256 !== asset.sha256 || descriptor.size !== asset.size || descriptor.mimeType !== asset.mimeType) throw new BranchError('INTEGRITY', 'A selected static asset is missing or has a different catalogue.');
      await cache?.put(key,bytes,epoch);
    }
    assets.push({ sha256: asset.sha256, mimeType: asset.mimeType, bytes });
  }
  return validateStaticAssets(assets, release);
}
