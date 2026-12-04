import { expect, it } from 'vitest';
import { BranchError, SectionedDocument, appAppearance, createSectionedWorkspace, loadSectionedWorkspace, readSource, requiredFiles, saveAppAppearance, sourceRecords, storageWorkspace } from '@branch/core';
import { SectionedDrive } from './sectioned-fixtures';
import { buildSectionedSnapshot, type Source } from '../packages/publisher/src/build';
import { publishSectionedRelease, type PublicationJournal, type PublicationReceipt } from '../packages/publisher/src/sectionedPublish';

const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const appearance = { icon, primaryColor: '#123ABC' };
const input = (code = 'document.body.dataset.version="one"'): Source => ({ format: 1, config: { appId: 'flowers', title: 'Blumenbuch', entry: 'src/main.ts', apiVersion: 1 }, files: Object.fromEntries(Object.entries({ 'src/main.ts': code, 'src/index.html': '<h1>Flowers</h1><!-- branch:script -->' }).map(([key, value]) => [key, Buffer.from(value).toString('base64')])) });
function journal(): PublicationJournal {
  let receipt: PublicationReceipt | null = null;
  return { async read() { return receipt; }, async write(value) { receipt = value; }, async clear() { receipt = null; } };
}
async function fixture(format: 2 | 3 = 3) {
  const drive = new SectionedDrive();
  const workspace = await createSectionedWorkspace(drive.client, 'Blumenbuch', 'flowers', { entries: ['kept'] }, format);
  await publishSectionedRelease(drive.client, workspace, await buildSectionedSnapshot(input()), () => true, journal());
  drive.mutations = [];
  return { drive, workspace: await loadSectionedWorkspace(drive.client, workspace.manifestFileId) };
}
it.each([2, 3] as const)('shares appearance through one Source-only write in storage %i', async format => {
  const { drive, workspace } = await fixture(format), before = await readSource(drive.client, workspace.manifestFileId);
  const otherFiles = requiredFiles(before.manifest).filter(id => id !== workspace.manifestFileId).map(id => [id, drive.file(id).text]);
  await saveAppAppearance(drive.client, workspace, appearance);
  const reopened = await loadSectionedWorkspace(drive.client, workspace.manifestFileId), after = await readSource(drive.client, workspace.manifestFileId);
  expect(appAppearance(reopened.manifest)).toEqual(appearance);
  expect(after.manifest.published).toEqual(before.manifest.published);
  expect(after.config).toEqual(before.config); expect(after.files).toEqual(before.files); expect(after.bundle).toEqual(before.bundle);
  expect(otherFiles.map(([id]) => [id, drive.file(id).text])).toEqual(otherFiles);
  expect(drive.mutations.map(call => call.operation)).toEqual([`doc:${workspace.manifestFileId}`]);
  const reset = await saveAppAppearance(drive.client, reopened, { icon: null });
  expect(reset.manifest.icon).toBeUndefined();
});
it('requires fresh matching ownership of every referenced file', async () => {
  const { drive, workspace } = await fixture();
  drive.file(workspace.manifest.storage!.assetsDocId!).ownedByMe = false;
  await expect(saveAppAppearance(drive.client, workspace, appearance)).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
  expect(drive.mutations).toEqual([]);
});
it('does not replace a newer appearance with an old settings draft', async () => {
  const { drive, workspace } = await fixture();
  const current = await saveAppAppearance(drive.client, workspace, appearance);
  drive.mutations = [];
  await expect(saveAppAppearance(drive.client, workspace, { primaryColor: '#456DEF' })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(saveAppAppearance(drive.client, current, { primaryColor: '#456DEF' }, appAppearance(workspace.manifest))).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(drive.mutations).toEqual([]);
  expect(appAppearance((await loadSectionedWorkspace(drive.client, workspace.manifestFileId)).manifest)).toEqual(appearance);
});
it('reads back a committed save with a lost reply without sending another write', async () => {
  const { drive, workspace } = await fixture();
  drive.lost.add(`doc:${workspace.manifestFileId}`);
  expect(appAppearance((await saveAppAppearance(drive.client, workspace, appearance)).manifest)).toEqual(appearance);
  expect(drive.mutations).toHaveLength(1);
});
it('keeps an unconfirmed result uncertain and never retries the mutation', async () => {
  const { drive, workspace } = await fixture();
  const request = drive.client.request.bind(drive.client);
  drive.client.request = async (...args) => { if (drive.mutations.length) throw new BranchError('OFFLINE', 'Offline'); return request(...args); };
  drive.lost.add(`doc:${workspace.manifestFileId}`);
  await expect(saveAppAppearance(drive.client, workspace, appearance)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
  expect(drive.mutations).toHaveLength(1);
});
it('does not retry a rejected conditional save', async () => {
  const { drive, workspace } = await fixture();
  drive.reject.add(`doc:${workspace.manifestFileId}`);
  await expect(saveAppAppearance(drive.client, workspace, appearance)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(drive.mutations).toHaveLength(1);
  expect((await readSource(drive.client, workspace.manifestFileId)).manifest.icon).toBeUndefined();
});
it('leaves publication claims and changed file references untouched', async () => {
  const { drive, workspace } = await fixture();
  const current = await readSource(drive.client, workspace.manifestFileId);
  const claim = { operationId: 'publishing', releaseId: 'next', baseReleaseId: current.manifest.published!.id, startedAt: new Date().toISOString() };
  await new SectionedDocument(drive.client, workspace.manifestFileId, { kind: 'source', appId: 'flowers' }).write(sourceRecords({ ...current.manifest, publication: claim }, current.config, current.files, current.bundle), current.document.revision);
  drive.mutations = [];
  await expect(saveAppAppearance(drive.client, workspace, appearance)).rejects.toMatchObject({ code: 'BUSY' });
  const wrong = structuredClone(workspace); wrong.manifest.storage!.stateDocId = 'wrong-state';
  await expect(saveAppAppearance(drive.client, wrong, appearance)).rejects.toMatchObject({ code: 'INTEGRITY' });
  expect(drive.mutations).toEqual([]);
});
it.each([2, 3] as const)('preserves shared appearance in a storage-%i code update, while honoring explicit authored changes', async format => {
  const { drive, workspace } = await fixture(format);
  const saved = await saveAppAppearance(drive.client, workspace, appearance);
  await publishSectionedRelease(drive.client, saved, await buildSectionedSnapshot(input('document.body.dataset.version="two"')), () => true, journal());
  const published = await readSource(drive.client, workspace.manifestFileId);
  expect(appAppearance(published.manifest)).toEqual(appearance);
  const authored = input(); authored.config.primaryColor = '#456DEF'; authored.config.icon = 'src/icon.png'; authored.files['src/icon.png'] = icon.split(',')[1];
  await publishSectionedRelease(drive.client, storageWorkspace(published.manifest, true), await buildSectionedSnapshot(authored), () => true, journal());
  expect((await readSource(drive.client, workspace.manifestFileId)).manifest).toMatchObject({ primaryColor: '#456DEF', icon });
  const latest = await loadSectionedWorkspace(drive.client, workspace.manifestFileId);
  await saveAppAppearance(drive.client, latest, { primaryColor: '#654321', icon: null });
  await publishSectionedRelease(drive.client, latest, await buildSectionedSnapshot(authored), () => true, journal());
  expect(appAppearance((await readSource(drive.client, workspace.manifestFileId)).manifest)).toEqual({ primaryColor: '#654321', icon: null });
});
