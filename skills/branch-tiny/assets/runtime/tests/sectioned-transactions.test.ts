import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ArchiveAttachments, DocumentState, SectionedState, UploadJournal, UploadReceipt, createSectionedWorkspace, hash, loadSectionedWorkspace, loadStaticAssets, readSource, shareSectionedWorkspace, storageWorkspace } from '@branch/core';
import { buildSectionedSnapshot, buildSnapshot, Source } from '../packages/publisher/src/build';
import { FrozenPublication, PublicationJournal, PublicationReceipt, publishSectionedRelease, cancelPublication, completePublication } from '../packages/publisher/src/sectionedPublish';
import { preflightMigration, applyMigration, recoverMigration } from '../packages/publisher/src/migration';
import { SectionedDrive } from './sectioned-fixtures';

const source = (code = 'document.body.dataset.version="one"', image = true): Source => ({ format: 1, config: { appId: 'app', title: 'Test', entry: 'src/main.ts', apiVersion: 1 }, files: Object.fromEntries(Object.entries({ 'src/main.ts': code, 'src/index.html': '<div>App</div><!-- branch:script -->', ...(image ? { 'src/image.png': 'image bytes' } : {}) }).map(([name, text]) => [name, Buffer.from(text).toString('base64')])) });
function publicationJournal(): PublicationJournal { let receipt: PublicationReceipt | null = null, frozen: FrozenPublication | null = null; return { async read() { return receipt; }, async write(value) { receipt = value; }, async clear() { receipt = null; }, async freeze(value) { frozen = value; return hash('frozen'); }, async frozen() { if (!frozen) throw Error('Missing frozen build'); return frozen; } }; }
function uploadJournal(): UploadJournal { let receipt: UploadReceipt | null = null, bytes: Uint8Array | null = null; return { async read() { return receipt; }, async write(value) { receipt = value; }, async clear() { receipt = null; bytes = null; }, async writeArchive(_id, value) { bytes = value; }, async readArchive() { return bytes; } }; }
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

describe('sectioned publication and upload transactions', () => {
  it('opens and verifies ownership without reading a retired notification Doc', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    const source = await readSource(drive.client, workspace.manifestFileId);
    const { SectionedDocument, sourceRecords } = await import('@branch/core');
    await new SectionedDocument(drive.client, workspace.manifestFileId, { kind: 'source', appId: 'app' }).write(sourceRecords({ ...source.manifest, notificationDocId: 'unavailable-retired-registry' }, source.config, source.files, source.bundle), source.document.revision);
    await expect(loadSectionedWorkspace(drive.client, workspace.manifestFileId)).resolves.toMatchObject({ isOwner: true });
  });
  it('shares only exact file roles and distinguishes sharing denial from missing OAuth authorization', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2), m = workspace.manifest.storage!;
    await shareSectionedWorkspace(drive.client, workspace, 'invitee@example.com');
    for (const [id, role] of [[m.sourceDocId, 'reader'], [m.staticFileId!, 'reader'], [m.stateDocId, 'writer'], [m.imagesFileId!, 'writer']]) expect(drive.file(id).permissions.some(p => p.emailAddress === 'invitee@example.com' && p.role === role)).toBe(true);
    expect(drive.file(m.rootId).permissions).toHaveLength(1);
    drive.file(m.imagesFileId!).capabilities = { canEdit: false };
    await expect(loadSectionedWorkspace(drive.client, m.sourceDocId)).rejects.toMatchObject({ code: 'EDIT_ACCESS_REQUIRED' });
  });
  it('reconciles a lost final source commit from the frozen result without a second commit', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2), journal = publicationJournal();
    let writes = 0;
    drive.before = async operation => { if (operation === `doc:${workspace.manifestFileId}` && ++writes === 2) drive.lost.add(operation); };
    await expect(publishSectionedRelease(drive.client, workspace, await buildSectionedSnapshot(source()), () => true, journal)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    const receipt = (await journal.read(workspace.manifestFileId))!;
    await expect(publishSectionedRelease(drive.client, workspace, await buildSectionedSnapshot(source()), () => true, journal)).rejects.toMatchObject({ code: 'PUBLICATION_RECOVERY_REQUIRED' });
    const before = drive.mutations.length;
    expect((await completePublication(drive.client, workspace.manifestFileId, receipt.operationId, journal)).id).toBe(receipt.releaseId);
    expect(drive.mutations).toHaveLength(before);
  });
  it('cleans only recognized completed image history and reads back a lost deletion before review', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    const m = workspace.manifest.storage!, state = new SectionedState(drive.client, m.stateDocId, 'app'); let sequence = 0;
    const attachments = new ArchiveAttachments(drive.client, m.imagesFileId!, state, uploadJournal(), () => `history-${++sequence}`, async () => true);
    await attachments.write({ name: 'one', mimeType: 'image/png', base64: 'eA==' });
    await attachments.write({ name: 'two', mimeType: 'image/png', base64: 'eQ==' });
    const before = await attachments.inspectRecovery(), expired = before.coordination.history[0];
    drive.file(m.imagesFileId!).history.set('manual', new Uint8Array([1])); drive.lost.add(`delete:${expired.revision}`);
    await expect(attachments.cleanupHistory()).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    await expect(attachments.write({ name: 'three', mimeType: 'image/png', base64: 'eg==' })).rejects.toMatchObject({ code: 'BUSY' });
    const cleanup = (await attachments.inspectRecovery()).coordination.cleanup!;
    await attachments.reviewCleanup(cleanup.operationId, 'complete');
    expect(drive.file(m.imagesFileId!).history.has('manual')).toBe(true);
    expect(drive.file(m.imagesFileId!).history.has(before.coordination.committed.revision)).toBe(true);
    expect(drive.file(m.imagesFileId!).history.has(before.coordination.previous!.revision)).toBe(true);
    expect(drive.mutations.filter(call => call.operation === `delete:${expired.revision}`)).toHaveLength(1);
  });
  it('publishes atomically; code-only and state-only updates transfer zero archive bytes', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    await publishSectionedRelease(drive.client, workspace, await buildSectionedSnapshot(source()), () => true, publicationJournal());
    const current = await readSource(drive.client, workspace.manifestFileId);
    expect((await loadStaticAssets(drive.client, current.manifest))[0].bytes).toEqual(new TextEncoder().encode('image bytes'));
    drive.mutations = []; drive.downloads = [];
    await publishSectionedRelease(drive.client, storageWorkspace(current.manifest, true), await buildSectionedSnapshot(source('document.body.dataset.version="two"')), () => true, publicationJournal());
    const state = new SectionedState(drive.client, current.manifest.stateDocId, 'app'), before = await state.read();
    await state.patch({ set: { count: 2 } }, before.revision);
    expect(drive.mutations.filter(call => call.operation.startsWith('upload:'))).toEqual([]);
    expect(drive.downloads).toEqual([]);
    expect((await readSource(drive.client, workspace.manifestFileId)).bundle?.html).toContain('two');
  });
  it('blocks two publishers and keeps the current release usable after failed staging', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    await publishSectionedRelease(drive.client, workspace, await buildSectionedSnapshot(source()), () => true, publicationJournal());
    const current = await readSource(drive.client, workspace.manifestFileId), journal = publicationJournal();
    const changed = source(); changed.files['src/image.png'] = Buffer.from('new image').toString('base64');
    drive.reject.add(`upload:${current.manifest.staticFileId!}`);
    await expect(publishSectionedRelease(drive.client, storageWorkspace(current.manifest, true), await buildSectionedSnapshot(changed), () => true, journal)).rejects.toMatchObject({ code: 'CONFLICT' });
    const staged = await readSource(drive.client, workspace.manifestFileId);
    expect(staged.manifest.published?.id).toBe(current.manifest.published?.id);
    expect(await loadStaticAssets(drive.client, staged.manifest)).toHaveLength(1);
    await expect(publishSectionedRelease(drive.client, storageWorkspace(staged.manifest, true), await buildSectionedSnapshot(changed), () => true, publicationJournal())).rejects.toMatchObject({ code: 'OTHER_PUBLISHER' });
    await cancelPublication(drive.client, staged.manifest.sourceDocId, staged.manifest.publication!.operationId, journal);
    expect((await readSource(drive.client, workspace.manifestFileId)).manifest.publication).toBeNull();
  });
  it('retains pinned committed images and never repeats an upload with a lost receipt', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    const manifest = workspace.manifest.storage!, state = new SectionedState(drive.client, manifest.stateDocId, 'app'), journal = uploadJournal(); let sequence = 0;
    const attachments = new ArchiveAttachments(drive.client, manifest.imagesFileId!, state, journal, () => `op-${++sequence}`, async () => true);
    const original = { name: 'one.bin', mimeType: 'application/octet-stream', base64: Buffer.from('original').toString('base64') };
    const first = await attachments.write(original);
    drive.lost.add(`upload:${manifest.imagesFileId!}`);
    await expect(attachments.write({ ...original, name: 'two.bin' })).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(await attachments.read(first.id)).toEqual(original);
    const count = drive.mutations.filter(call => call.operation === `upload:${manifest.imagesFileId!}`).length;
    await expect(attachments.write(original)).rejects.toMatchObject({ code: 'UPLOAD_RECOVERY_REQUIRED' });
    expect(drive.mutations.filter(call => call.operation === `upload:${manifest.imagesFileId!}`)).toHaveLength(count);
    const recovery = await attachments.inspectRecovery();
    await attachments.recover(recovery.receipt!.operationId, 'complete', recovery.headRevision);
    expect(await attachments.list()).toHaveLength(2);
    expect(await journal.read()).toBeNull();
  });
  it('cancels another reviewed claim without allowing its late completion to publish', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    const manifest = workspace.manifest.storage!, state = new SectionedState(drive.client, manifest.stateDocId, 'app'); let sequence = 0;
    const make = () => new ArchiveAttachments(drive.client, manifest.imagesFileId!, state, uploadJournal(), () => `id-${++sequence}`, async () => true);
    const first = make(), second = make();
    let release!: () => void, started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), reached = new Promise<void>(resolve => { started = resolve; });
    drive.before = async op => { if (op === `upload:${manifest.imagesFileId!}`) { started(); await held; } };
    const file = { name: 'x.bin', mimeType: 'application/octet-stream', base64: 'eA==' };
    const uploading = first.write(file); await reached;
    await expect(second.write(file)).rejects.toMatchObject({ code: 'BUSY' });
    const observed = await second.inspectRecovery(); await second.recover(observed.coordination.claim!.operationId, 'cancel');
    release(); await expect(uploading).rejects.toMatchObject({ code: 'UPLOAD_RECOVERY_REQUIRED' });
    expect(await second.list()).toEqual([]);
    expect((await second.inspectRecovery()).coordination.committed.revision).not.toBe(drive.metadata(manifest.imagesFileId!).headRevisionId);
  });
  it('retains successful upload receipts until the surface acknowledges them', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Test', 'app', {}, 2);
    const m = workspace.manifest.storage!, journal = uploadJournal(); let sequence = 0;
    const files = new ArchiveAttachments(drive.client, m.imagesFileId!, new SectionedState(drive.client, m.stateDocId, 'app'), journal, () => `op-${++sequence}`, async () => true, () => new Date(), undefined, true);
    await files.writeMany([{ name: 'a', mimeType: 'image/png', base64: 'eA==' }, { name: 'b', mimeType: 'image/png', base64: 'eQ==' }]);
    expect((await journal.read())?.phase).toBe('published');
    await expect(files.write({ name: 'a', mimeType: 'image/png', base64: 'eA==' })).rejects.toMatchObject({ code: 'UPLOAD_RECOVERY_REQUIRED' });
    await files.recover((await journal.read())!.operationId, 'complete');
    expect(await files.list()).toHaveLength(2);
  });
});

async function legacy() {
  const drive = new SectionedDrive(), built = await buildSnapshot(source('document.body.dataset.version="old"', false));
  drive.add('Test', 'application/vnd.google-apps.folder', undefined, 'root');
  drive.add('data', 'application/vnd.google-apps.folder', 'root', 'data'); drive.add('files', 'application/vnd.google-apps.folder', 'data', 'files'); drive.add('releases', 'application/vnd.google-apps.folder', 'root', 'releases');
  drive.add('State', 'application/vnd.google-apps.document', 'data', 'state'); drive.file('state').text = JSON.stringify({ format: 1, data: { count: 7 } }) + '\n';
  drive.add('release', 'application/vnd.google-apps.folder', 'releases', 'release-folder');
  drive.add('source.json', 'application/json', 'release-folder', 'source'); drive.file('source').content = built.sourceText;
  drive.add('bundle.json', 'application/json', 'release-folder', 'bundle'); drive.file('bundle').content = built.bundleText;
  const manifest = { format: 1, apiVersion: 1, appId: 'app', title: 'Test', rootId: 'root', dataFolderId: 'data', filesFolderId: 'files', releasesFolderId: 'releases', stateDocId: 'state', published: { id: built.bundle.releaseId, bundleFileId: 'bundle', sourceFileId: 'source', sha256: hash(built.bundleText), sourceSha256: hash(built.sourceText), createdAt: new Date().toISOString() } };
  drive.add('pocket.json', 'application/json', 'root', 'manifest'); drive.file('manifest').content = JSON.stringify(manifest);
  const directory = await mkdtemp(path.join(tmpdir(), 'branch-migration-test-')); directories.push(directory);
  const report = await preflightMigration(drive.client, 'root', path.join(directory, 'receipt'));
  return { drive, directory: path.join(directory, 'receipt'), report };
}
describe('owner migration', () => {
  it('preflights without Google writes and preserves data while blocking legacy writers', async () => {
    const { drive, directory, report } = await legacy();
    expect(drive.mutations).toEqual([]);
    await expect(applyMigration(drive.client, directory, false)).rejects.toMatchObject({ code: 'MIGRATION_REVIEW_REQUIRED' });
    const receipt = await applyMigration(drive.client, directory, true);
    expect(receipt.status).toBe('complete'); expect(report.receipt.appId).toBe('app');
    expect((await new SectionedState(drive.client, 'state', 'app').read()).data).toEqual({ count: 7 });
    await expect(new DocumentState(drive.client, 'state').save({ count: 99 }, String(drive.file('state').revision))).rejects.toThrow();
    expect((await readSource(drive.client, receipt.sourceDocId!)).manifest.stateDocId).toBe('state');
    expect(JSON.parse(drive.file('manifest').content).migrated).toBe(true);
    expect(drive.files.has('source')).toBe(true); expect(drive.files.has('bundle')).toBe(true);
  });
  it('recovers a committed cutover with a lost receipt without rolling data back', async () => {
    const { drive, directory } = await legacy(); drive.lost.add('doc:state');
    await expect(applyMigration(drive.client, directory, true)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    await expect(applyMigration(drive.client, directory, true)).rejects.toMatchObject({ code: 'MIGRATION_RECOVERY_REQUIRED' });
    const writes = drive.mutations.filter(mutation => mutation.operation === 'doc:state').length;
    await recoverMigration(drive.client, directory);
    expect((await applyMigration(drive.client, directory, true)).status).toBe('complete');
    expect(drive.mutations.filter(mutation => mutation.operation === 'doc:state')).toHaveLength(writes);
  });
  it('refuses stale preflight data before creating replacement files', async () => {
    const { drive, directory } = await legacy(); drive.file('state').revision++;
    await expect(applyMigration(drive.client, directory, true)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(drive.mutations).toEqual([]);
  });
});
