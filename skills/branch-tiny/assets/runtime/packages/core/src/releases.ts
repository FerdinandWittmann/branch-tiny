import { GoogleClient } from './google';
import { BranchError, Manifest, validateBundle } from './model';
import { assertChild } from './workspace';
import { readSource } from './storage';
import { ScopedCache } from './cache';

export async function downloadReleaseFile(google: GoogleClient, manifest: Manifest, kind: 'bundle' | 'source', cache?: ScopedCache) {
  const release = manifest.published;
  if (!release) throw new BranchError('INVALID_APP', 'This app has no published release.');
  if (manifest.storage) {
    const source = await readSource(google, manifest.storage.sourceDocId, cache);
    if (source.manifest.appId !== manifest.appId || source.manifest.published?.id !== release.id || source.manifest.published.sha256 !== release.sha256) throw new BranchError('INTEGRITY', 'The source release changed while it was being loaded.');
    if (kind === 'source') throw new BranchError('UNSUPPORTED', 'Restore sectioned source records together with their verified static assets.');
    return JSON.stringify(source.bundle);
  }
  const file = await google.metadata(kind === 'bundle' ? release.bundleFileId : release.sourceFileId);
  if (file.trashed || !file.parents?.[0]) throw new BranchError('INTEGRITY', 'The release file is unavailable or outside this workspace.');
  const folder = await assertChild(google, file.parents[0], manifest.releasesFolderId);
  if (folder.mimeType !== 'application/vnd.google-apps.folder') throw new BranchError('INTEGRITY', 'The release must be stored in a workspace release folder.');
  return google.download(file.id);
}

export async function loadPublishedBundle(google: GoogleClient, manifest: Manifest) {
  return validateBundle(await downloadReleaseFile(google, manifest, 'bundle'), manifest);
}
