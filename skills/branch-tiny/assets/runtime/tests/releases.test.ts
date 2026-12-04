import { describe, expect, it, vi } from 'vitest';
import { Bundle, downloadReleaseFile, hash, loadPublishedBundle } from '@branch/core';
import { FakeDrive } from './helpers';

function published() {
  const drive = new FakeDrive();
  const bundle: Bundle = { format: 1, apiVersion: 1, appId: 'test-app', releaseId: 'one', html: '<p>App</p>' };
  const text = JSON.stringify(bundle);
  drive.files.set('one', { id: 'one', name: 'one', mimeType: 'application/vnd.google-apps.folder', parents: ['releases'], ownedByMe: true });
  for (const id of ['bundle', 'source']) drive.files.set(id, { id, name: `${id}.json`, mimeType: 'application/json', parents: ['one'], ownedByMe: true, content: id === 'bundle' ? text : '{"files":{}}' });
  drive.workspace.manifest.published = { id: 'one', bundleFileId: 'bundle', sourceFileId: 'source', sha256: hash(text), sourceSha256: hash('{"files":{}}'), createdAt: '2026-09-29T00:00:00.000Z' };
  return { drive, bundle };
}

describe('published release loading', () => {
  it('shares confinement checks for published bundles and source snapshots', async () => {
    const { drive, bundle } = published();
    await expect(loadPublishedBundle(drive.client, drive.workspace.manifest)).resolves.toEqual(bundle);
    await expect(downloadReleaseFile(drive.client, drive.workspace.manifest, 'source')).resolves.toBe('{"files":{}}');
    expect(drive.calls.every(call => call.method === 'GET')).toBe(true);
  });
  it('rejects an unpublished app before making network requests', async () => {
    const drive = new FakeDrive();
    await expect(loadPublishedBundle(drive.client, drive.workspace.manifest)).rejects.toMatchObject({ code: 'INVALID_APP' });
    expect(drive.calls).toHaveLength(0);
  });
  it.each(['trashed-file', 'missing-parent', 'foreign-folder', 'trashed-folder', 'not-a-folder'])('rejects unavailable or unconfined release files before downloading: %s', async fault => {
    const { drive } = published();
    const file = drive.files.get('bundle')!; const folder = drive.files.get('one')!;
    if (fault === 'trashed-file') file.trashed = true;
    if (fault === 'missing-parent') file.parents = [];
    if (fault === 'foreign-folder') folder.parents = ['other-workspace'];
    if (fault === 'trashed-folder') folder.trashed = true;
    if (fault === 'not-a-folder') folder.mimeType = 'application/json';
    const download = vi.spyOn(drive.client, 'download');
    await expect(loadPublishedBundle(drive.client, drive.workspace.manifest)).rejects.toThrow();
    expect(drive.calls.every(call => call.method === 'GET')).toBe(true);
    expect(download).not.toHaveBeenCalled();
  });
  it('checks integrity after confinement, including app and release identity', async () => {
    for (const fault of ['content', 'app', 'release']) {
      const { drive } = published();
      if (fault === 'content') drive.files.get('bundle')!.content += ' ';
      if (fault === 'app') drive.workspace.manifest.appId = 'another-app';
      if (fault === 'release') drive.workspace.manifest.published!.id = 'another-release';
      await expect(loadPublishedBundle(drive.client, drive.workspace.manifest)).rejects.toMatchObject({ code: 'INTEGRITY' });
    }
  });
});
