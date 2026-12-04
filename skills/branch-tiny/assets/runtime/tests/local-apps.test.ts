import { describe, expect, it } from 'vitest';
import { LocalApps, LocalAppPackage, LocalStorageAdapter, ReleaseGate, createBridge, hashBytes, localWorkspace, parseLocalPackage, remapLocalFiles, uploadLocalApp, toBase64 } from '@branch/core';
import { SectionedDrive } from './sectioned-fixtures';

function fixture() {
  const files = new Map<string, string>(); let id = 0, tail: Promise<unknown> = Promise.resolve();
  const storage: LocalStorageAdapter = {
    async read(key) { return files.get(key) ?? null; }, async write(key, value) { files.set(key, value); }, async remove(key) { files.delete(key); },
    exclusive(work) { const next = tail.catch(() => {}).then(work); tail = next; return next; },
  };
  return { files, storage, local: new LocalApps(storage, () => `id-${++id}`) };
}
function app(): LocalAppPackage { return { format: 1, kind: 'branch-local-app', title: 'Local notes', config: { appId: 'local-notes', title: 'Local notes', entry: 'src/main.ts', apiVersion: 1 }, files: { 'src/main.ts': 'export {}', 'src/index.html': '<div>Notes</div><!-- branch:script -->' }, bundle: { format: 1, apiVersion: 1, appId: 'local-notes', releaseId: 'release-1', html: '<div>Notes</div>' }, assets: [], initialState: { count: 0 } }; }
const upload = { name: 'notes.txt', mimeType: 'text/plain', base64: toBase64(new TextEncoder().encode('hello')) };
function temp() { let id: string | null = null; return { async get() { return id; }, async set(value: string | null) { id = value; }, async exclusive<T>(work: () => Promise<T>) { return work(); } }; }

describe('device app storage', () => {
  it('persists state and attachments across repository instances without Google', async () => {
    const { local, storage } = fixture(); const record = await local.import(app());
    await local.save('local-notes', { count: 8 }, record.state.revision);
    const file = await local.attachments('local-notes').write(upload);
    const reopened = new LocalApps(storage, () => 'new-id');
    expect((await reopened.read('local-notes')).state.data).toEqual({ count: 8 });
    expect(await reopened.attachments('local-notes').read(file.id)).toEqual(upload);
    expect(await reopened.list()).toMatchObject([{ appId: 'local-notes', storageLocation: 'local' }]);
  });
  it('preserves saved data and files when importing an updated release', async () => {
    const { local } = fixture(); const record = await local.import(app());
    await local.save('local-notes', { count: 3 }, record.state.revision); await local.attachments('local-notes').write(upload);
    const updated = app(); updated.bundle.releaseId = 'release-2'; updated.initialState = { count: 999 };
    const result = await local.import(updated);
    expect(result.state.data).toEqual({ count: 3 }); expect(result.attachments).toHaveLength(1); expect(result.app.bundle.releaseId).toBe('release-2');
  });
  it('browses app titles and icons without reading large source or attachment payloads', async () => {
    const { local, storage } = fixture(); await local.import(app());
    const original = storage.read; storage.read = async key => { if (key !== 'index') throw new Error('payload should not load in the app list'); return original(key); };
    expect(await local.list()).toMatchObject([{ title: 'Local notes' }]);
  });
  it('preserves device appearance on code updates and applies explicit authored color changes', async () => {
    const { local } = fixture(); await local.import(app());
    await local.import({ ...app(), primaryColor: '#123456' }, false);
    const updated = app(); updated.bundle.releaseId = 'release-2';
    expect((await local.import(updated)).app.primaryColor).toBe('#123456');
    (updated.config as Record<string, unknown>).primaryColor = '#abcdef'; updated.primaryColor = '#abcdef';
    expect((await local.import(updated)).app.primaryColor).toBe('#abcdef');
  });
  it('preserves runner schedule history during ordinary app saves', async () => {
    const { local } = fixture(), record = await local.import(app());
    const scheduled = await local.state('local-notes').saveScheduled({ count: 1, __pocketSchedules: { example: true } }, record.state.revision);
    expect((await local.save('local-notes', { count: 2 }, scheduled.revision)).data).toEqual({ count: 2, __pocketSchedules: { example: true } });
  });
  it('serializes racing writes and rejects a stale revision', async () => {
    const { local } = fixture(), record = await local.import(app());
    const writes = await Promise.allSettled([local.save('local-notes', { count: 1 }, record.state.revision), local.save('local-notes', { count: 2 }, record.state.revision)]);
    expect(writes.map(value => value.status)).toEqual(['fulfilled', 'rejected']);
    expect((writes[1] as PromiseRejectedResult).reason.code).toBe('CONFLICT'); expect((await local.read('local-notes')).state.data).toEqual({ count: 1 });
  });
  it('keeps the previous saved data when the durable write fails', async () => {
    const { local, storage } = fixture(), record = await local.import(app());
    storage.write = async () => { throw new Error('disk full'); };
    await expect(local.save('local-notes', { count: 42 }, record.state.revision)).rejects.toThrow('disk full');
    expect((await local.read('local-notes')).state).toEqual(record.state);
  });
  it('rejects oversized state before a mutation', async () => {
    const { local } = fixture(), record = await local.import(app());
    await expect(local.save('local-notes', 'x'.repeat(256 * 1024), record.state.revision)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect((await local.read('local-notes')).state).toEqual(record.state);
  });
  it('validates static bytes and refuses path traversal and mismatched identities', () => {
    const input = app(), bytes = new Uint8Array([1, 2, 3]); input.assets = [{ path: 'src/icon.png', sha256: hashBytes(bytes), size: 3, mimeType: 'image/png', base64: toBase64(bytes) }];
    expect(parseLocalPackage(JSON.stringify(input)).assets).toHaveLength(1);
    input.assets[0].base64 = toBase64(new Uint8Array([4, 5, 6])); expect(() => parseLocalPackage(JSON.stringify(input))).toThrow('byte check');
    input.assets = []; input.files['src/../credentials.json'] = '{}'; expect(() => parseLocalPackage(JSON.stringify(input))).toThrow();
    delete input.files['src/../credentials.json']; input.bundle.appId = 'another-app'; expect(() => parseLocalPackage(JSON.stringify(input))).toThrow('different apps');
  });
  it('keeps attachments isolated between local apps', async () => {
    const { local } = fixture(); await local.import(app()); const other = app(); other.bundle.appId = 'other'; (other.config as Record<string, unknown>).appId = 'other'; await local.import(other);
    const file = await local.attachments('local-notes').write(upload);
    await expect(local.attachments('other').read(file.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('deletes app data and files only for the requested app', async () => {
    const { local } = fixture(); await local.import(app()); await local.attachments('local-notes').write(upload); await local.remove('local-notes');
    expect(await local.list()).toEqual([]); await expect(local.read('local-notes')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('routes all API-v1 state and file operations to local stores', async () => {
    const { local } = fixture(), record = await local.import(app());
    const channel = 'local-bridge-test-channel'; const bridge = createBridge({ channel, workspace: localWorkspace(record.app), gate: new ReleaseGate(() => {}), state: local.state('local-notes'), attachments: local.attachments('local-notes'), session: { name: 'Device', email: '' }, onState() {} });
    const call = (method: string, args?: unknown) => bridge.handle(JSON.stringify({ channel, id: 'call', method, args }));
    expect((await call('state.patch', { patch: { set: { count: 7 }, remove: [] }, revision: record.state.revision }))?.result).toMatchObject({ data: { count: 7 } });
    const written = await call('files.write', upload); expect(written?.error).toBeUndefined();
    const file = (written?.result as { files: { id: string } }).files;
    expect((await call('files.read', file.id))?.result).toEqual(upload); expect((await call('files.list'))?.result).toHaveLength(1);
    expect((await call('files.writeMany', [upload, upload]))?.error).toBeUndefined(); expect((await call('files.list'))?.result).toHaveLength(3);
  });
});

describe('private local-to-Drive upload', () => {
  it('uploads source, assets, data and files, remaps file references and leaves sharing private', async () => {
    const { local } = fixture(), input = app(), bytes = new Uint8Array([1, 2, 3]);
    input.assets = [{ path: 'src/icon.png', sha256: hashBytes(bytes), size: bytes.length, mimeType: 'image/png', base64: toBase64(bytes) }];
    const record = await local.import(input), file = await local.attachments('local-notes').write(upload);
    await local.save('local-notes', { fileId: file.id }, record.state.revision);
    const drive = new SectionedDrive(), workspace = await uploadLocalApp(drive.client, local, 'local-notes', 'owner', temp());
    expect(workspace.manifest.appId).toBe('local-notes'); expect(workspace.manifest.published?.id).toBe('release-1');
    const { SectionedState, AssetsDocument, readSource } = await import('@branch/core');
    const state = await new SectionedState(drive.client, workspace.manifest.stateDocId, 'local-notes').read();
    const id = (state.data as { fileId: string }).fileId; expect(id).not.toBe(file.id);
    const assets = new AssetsDocument(drive.client, workspace.manifest.storage!.assetsDocId!, 'local-notes', { async read() { return null; }, async write() {}, async clear() {} }, temp());
    expect(await assets.read(id)).toEqual(upload);
    expect((await readSource(drive.client, workspace.manifestFileId)).files).toEqual(input.files);
    for (const file of drive.files.values()) expect(file.permissions.some(p => p.type === 'anyone')).toBe(false);
    expect((await local.read('local-notes')).attachments).toHaveLength(1);
    const count = drive.files.size;
    await uploadLocalApp(drive.client, local, 'local-notes', 'owner', temp()); expect(drive.files.size).toBe(count);
  });
  it('retains local data and prevents duplicate workspaces after interrupted creation', async () => {
    const { local } = fixture(); await local.import(app()); const drive = new SectionedDrive();
    drive.client.createFolder = async () => { throw new Error('network stopped'); };
    await expect(uploadLocalApp(drive.client, local, 'local-notes', 'owner', temp())).rejects.toThrow('network stopped');
    expect((await local.read('local-notes')).state.data).toEqual({ count: 0 });
    await expect(uploadLocalApp(drive.client, local, 'local-notes', 'owner', temp())).rejects.toMatchObject({ code: 'UPLOAD_RECOVERY_REQUIRED' });
  });
  it('recovers an accepted source commit by readback without duplicating files', async () => {
    const { local } = fixture(); await local.import(app()); const drive = new SectionedDrive(); let sourceWrites = 0;
    drive.before = async operation => { if (operation === 'doc:file-2' && ++sourceWrites === 2) drive.lost.add(operation); };
    await expect(uploadLocalApp(drive.client, local, 'local-notes', 'owner', temp())).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    const count = drive.files.size;
    const result = await uploadLocalApp(drive.client, local, 'local-notes', 'owner', temp());
    expect(result.manifest.published?.id).toBe('release-1'); expect(drive.files.size).toBe(count);
  });
  it('recovers a lost image-insertion reply without inserting the image again', async () => {
    const { local } = fixture(); await local.import(app()); await local.attachments('local-notes').write(upload);
    const drive = new SectionedDrive(); let writes = 0;
    drive.before = async operation => { if (operation === 'doc:file-4' && ++writes === 2) drive.lost.add(operation); };
    const image = temp();
    await expect(uploadLocalApp(drive.client, local, 'local-notes', 'owner', image)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    const insertions = drive.mutations.filter(m => m.operation === 'doc:file-4').length;
    await uploadLocalApp(drive.client, local, 'local-notes', 'owner', image);
    expect(drive.mutations.filter(m => m.operation === 'doc:file-4')).toHaveLength(insertions);
  });
  it('rewrites nested file references and record keys while preserving unrelated text', () => {
    expect(remapLocalFiles({ local1: ['local1', { id: 'local1' }], text: 'look at local1' }, { local1: ['google-image-id'] })).toEqual({ 'google-image-id': ['google-image-id', { id: 'google-image-id' }], text: 'look at local1' });
  });
});
