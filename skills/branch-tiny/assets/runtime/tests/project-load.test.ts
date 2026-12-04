import { describe, expect, it } from 'vitest';
import { BranchError, ProjectLoadError, ProjectLoadReport, createSectionedWorkspace, findSelectedSource, inspectSectionedProject, loadSectionedWorkspace, readSource, shareSectionedWorkspace, verifyStorageOwner } from '@branch/core';
import { buildSectionedSnapshot } from '../packages/publisher/src/build';
import { publishSectionedRelease, PublicationJournal } from '../packages/publisher/src/sectionedPublish';
import { SectionedDrive } from './sectioned-fixtures';

async function fixture() {
  const drive = new SectionedDrive();
  const workspace = await createSectionedWorkspace(drive.client, 'Roomies', 'app', { rent: 123, shopping: ['milk'] });
  return { drive, workspace, manifest: workspace.manifest.storage! };
}
const build = () => buildSectionedSnapshot({ format: 1, config: { appId: 'app', title: 'Roomies', entry: 'src/main.ts', apiVersion: 1 }, files: { 'src/main.ts': Buffer.from('document.body.textContent="Roomies"').toString('base64'), 'src/index.html': Buffer.from('<div></div><!-- branch:script -->').toString('base64') } });
const journal = (): PublicationJournal => ({ async read() { return null; }, async write() {}, async clear() {} });
async function rejected(work: Promise<unknown>) {
  try { await work; throw Error('Expected an inspection failure'); }
  catch (error) { expect(error).toBeInstanceOf(ProjectLoadError); return error as ProjectLoadError; }
}

describe('app file ownership and import diagnostics', () => {
  it('opens, publishes and invites with only the exact app files authorized', async () => {
    const { drive, workspace, manifest } = await fixture();
    drive.files.delete(manifest.rootId); // Simulate a folder outside drive.file access.
    expect((await loadSectionedWorkspace(drive.client, manifest.sourceDocId)).isOwner).toBe(true);
    await expect(verifyStorageOwner(drive.client, manifest)).resolves.toBeUndefined();
    await publishSectionedRelease(drive.client, workspace, await build(), () => true, journal());
    expect((await readSource(drive.client, manifest.sourceDocId)).manifest.published).not.toBeNull();
    await shareSectionedWorkspace(drive.client, workspace, 'friend@example.com');
    for (const id of [manifest.sourceDocId, manifest.stateDocId, manifest.assetsDocId!]) expect(drive.file(id).permissions.some(p => p.emailAddress === 'friend@example.com')).toBe(true);
  });
  it('blocks publication and invitations before mutation if a referenced file has another owner', async () => {
    const { drive, workspace, manifest } = await fixture();
    drive.file(manifest.stateDocId).owners = [{ permissionId: 'other' }];
    const before = drive.mutations.length;
    await expect(publishSectionedRelease(drive.client, workspace, await build(), () => true, journal())).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    await expect(shareSectionedWorkspace(drive.client, workspace, 'friend@example.com')).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    expect(drive.mutations).toHaveLength(before);
  });
  it('requires current file ownership rather than edit access or a trusted workspace flag', async () => {
    const { drive, workspace, manifest } = await fixture();
    for (const id of [manifest.sourceDocId, manifest.stateDocId, manifest.assetsDocId!]) drive.file(id).ownedByMe = false;
    expect((await inspectSectionedProject(drive.client, manifest.sourceDocId)).workspace.isOwner).toBe(false);
    const before = drive.mutations.length;
    await expect(publishSectionedRelease(drive.client, workspace, await build(), () => true, journal())).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    expect(drive.mutations).toHaveLength(before);
  });
  it('finds Source when Assets and State were returned first and explains direct wrong-file selection', async () => {
    const { drive, manifest } = await fixture();
    const reports: ProjectLoadReport[] = [];
    const found = await findSelectedSource(drive.client, [manifest.assetsDocId!, manifest.stateDocId, manifest.sourceDocId], report => reports.push(report));
    expect(found.source.manifest.sourceDocId).toBe(manifest.sourceDocId);
    expect(reports.at(-1)?.files.map(file => file.role)).toEqual(['assets', 'state', 'source']);
    const assets = drive.file(manifest.assetsDocId!);
    assets.images.set(assets.text.length - 1, { id: 'kix.orphan', bytes: new Uint8Array([1]) });
    await expect(readSource(drive.client, manifest.assetsDocId!)).rejects.toMatchObject({ code: 'INVALID_APP', message: expect.stringContaining('Assets Doc') });
  });
  it('rejects ambiguous multi-app selection without choosing an arbitrary Source', async () => {
    const { drive, manifest } = await fixture();
    const other = await createSectionedWorkspace(drive.client, 'Other', 'other');
    await expect(findSelectedSource(drive.client, [manifest.sourceDocId, other.manifestFileId])).rejects.toMatchObject({ code: 'INVALID_APP', message: expect.stringContaining('several apps') });
  });
  it('keeps successful Source and Assets results when State is malformed, without resetting data', async () => {
    const { drive, manifest } = await fixture();
    drive.file(manifest.stateDocId).text = drive.file(manifest.stateDocId).text.replace('{"end":"branch"}', '{}');
    const before = drive.mutations.length;
    const error = await rejected(inspectSectionedProject(drive.client, manifest.sourceDocId));
    expect(error.report.files.map(file => [file.role, file.status])).toEqual([['source', 'loaded'], ['state', 'error'], ['assets', 'loaded']]);
    expect(error.report.ready).toBe(false); expect(error.report.state).toBeUndefined();
    expect(drive.mutations).toHaveLength(before);
  });
  it('preserves the actual shared-data snapshot when Assets is malformed', async () => {
    const { drive, manifest } = await fixture();
    drive.file(manifest.assetsDocId!).text = 'broken assets\n';
    const before = drive.mutations.length;
    const error = await rejected(inspectSectionedProject(drive.client, manifest.sourceDocId));
    expect(error.report.files.map(file => [file.role, file.status])).toEqual([['source', 'loaded'], ['state', 'loaded'], ['assets', 'error']]);
    expect(error.report.state?.data).toEqual({ rent: 123, shopping: ['milk'] });
    expect(error.report.state?.revision).toBeTruthy(); expect(drive.mutations).toHaveLength(before);
  });
  it('reports only the missing exact file and retains the State that already loaded', async () => {
    const { drive, manifest } = await fixture();
    const metadata = drive.client.metadata.bind(drive.client);
    drive.client.metadata = async id => { if (id === manifest.assetsDocId) throw new BranchError('ACCESS_DENIED', 'Select Assets'); return metadata(id); };
    const error = await rejected(inspectSectionedProject(drive.client, manifest.sourceDocId));
    expect(error.missingFileIds).toEqual([manifest.assetsDocId]); expect(error.report.state?.data).toEqual({ rent: 123, shopping: ['milk'] });
    expect(error.report.files.find(file => file.role === 'assets')?.status).toBe('needs-access');
  });
  it('distinguishes readable State without edit permission from missing OAuth access', async () => {
    const { drive, manifest } = await fixture();
    drive.file(manifest.stateDocId).capabilities = { canEdit: false };
    const error = await rejected(inspectSectionedProject(drive.client, manifest.sourceDocId));
    expect(error.code).toBe('EDIT_ACCESS_REQUIRED'); expect(error.missingFileIds).toEqual([]);
    expect(error.report.state?.data).toEqual({ rent: 123, shopping: ['milk'] });
  });
});
