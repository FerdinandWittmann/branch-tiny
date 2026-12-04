import { describe, expect, it, vi } from 'vitest';
import { encode } from 'fast-png';
import { AssetsDocument, ArchiveAttachments, BranchError, CacheEntry, CacheStorage, DocumentUploadReceipt, SectionedState, SharedCache, createBridge, createSectionedWorkspace, hashBytes, buildArchive, enableDirectImageUploads, ReleaseGate, readSource, loadStaticAssets } from '@branch/core';
import { SectionedDrive } from './sectioned-fixtures';

export function memoryStorage(): CacheStorage & { entries: Map<string,CacheEntry>; contents: Map<string,Uint8Array> } {
  const entries = new Map<string,CacheEntry>(), contents = new Map<string,Uint8Array>();
  return { entries, contents, async list() { return [...entries.values()].map(e => structuredClone(e)); }, async read(id) { return contents.get(id)?.slice() ?? null; },
    async write(entry,bytes) { entries.set(entry.id,structuredClone(entry)); contents.set(entry.id,bytes.slice()); }, async touch(entry) { if (entries.has(entry.id)) entries.set(entry.id,structuredClone(entry)); }, async remove(id) { entries.delete(id); contents.delete(id); } };
}
const identity = { account: 'alice', app: 'app', document: 'assets' };
const png = () => new Uint8Array(encode({ width: 2, height: 2, channels: 4, depth: 8, data: new Uint8Array([255,0,0,0, 0,255,0,128, 0,0,255,255, 255,255,255,255]) }));
function localStores() {
  let receipt: DocumentUploadReceipt | null = null, id: string | null = null;
  return { journal: { async read() { return receipt ? structuredClone(receipt) : null; }, async write(value: DocumentUploadReceipt) { receipt = structuredClone(value); }, async clear() { receipt = null; } },
    temp: { async get() { return id; }, async set(value: string | null) { id = value; }, async exclusive<T>(work: () => Promise<T>) { return work(); } } };
}
async function setup(direct = false) {
  const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client,'App','app'), m = workspace.manifest.storage!;
  const storage = memoryStorage(), cache = new SharedCache(storage), stores = localStores();
  const create = (manager = cache, enabled = direct) => new AssetsDocument(drive.client,m.assetsDocId!,m.appId,stores.journal,stores.temp,false,manager.scope({ ...identity,document: m.assetsDocId! }),enabled);
  return { drive,workspace,m,storage,cache,stores,create,doc: create() };
}
describe('shared verified cache', () => {
  it('persists across cache instances, isolates every scope, and protects bytes and parsed objects from caller mutations', async () => {
    const storage = memoryStorage(), cache = new SharedCache(storage), scoped = cache.scope(identity);
    await scoped.put('file',new Uint8Array([1,2,3])); (await scoped.get('file'))![0] = 99;
    await scoped.putJson('state',{ items: ['one'] }); (await scoped.json<{items:string[]}>('state'))!.items.push('two');
    expect(await scoped.get('file')).toEqual(new Uint8Array([1,2,3])); expect(await scoped.json('state')).toEqual({ items: ['one'] });
    const restarted = new SharedCache(storage); expect(await restarted.scope(identity).get('file')).toEqual(new Uint8Array([1,2,3]));
    for (const change of [{account:'bob'},{app:'other'},{document:'other'}]) expect(await restarted.scope({...identity,...change}).get('file')).toBeNull();
  });
  it('shares one loader for simultaneous requests, and retries a failed load', async () => {
    const cache = new SharedCache(memoryStorage()).scope(identity), load = vi.fn(async () => new Uint8Array([4]));
    expect(await Promise.all(Array.from({length:10},() => cache.load('same',load)))).toHaveLength(10); expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.load('failed',async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(await cache.load('failed',load)).toEqual(new Uint8Array([4]));
  });
  it('evicts the least recently used entry across apps and bounds resident memory including parsed copies', async () => {
    let time = 0; const storage = memoryStorage(), cache = new SharedCache(storage,9,8,() => ++time), a = cache.scope(identity), b = cache.scope({...identity,app:'b'});
    await a.put('old',new Uint8Array(3)); await b.put('next',new Uint8Array(3)); await a.put('recent',new Uint8Array(3));
    await a.get('old'); await b.put('fourth',new Uint8Array(3));
    expect(await b.get('next')).toBeNull(); expect(await a.get('old')).not.toBeNull();
    expect((await cache.usage()).bytes).toBe(9); expect((await cache.usage()).memoryBytes).toBeLessThanOrEqual(8);
  });
  it('rejects damaged disk entries and checksum mismatches, then reloads verified contents', async () => {
    const storage = memoryStorage(), cache = new SharedCache(storage), a = cache.scope(identity), bytes = new Uint8Array([1]);
    await a.put('file',bytes); storage.contents.set(cache.id(identity,'file'),new Uint8Array([2])); cache.dropMemory();
    const load = vi.fn(async () => bytes); expect(await a.load('file',load,hashBytes(bytes))).toEqual(bytes); expect(load).toHaveBeenCalledOnce(); expect(cache.metrics.corruptions).toBe(1);
    await expect(a.load('bad',async () => new Uint8Array([9]),hashBytes(bytes))).rejects.toThrow('checksum'); expect(await a.get('bad')).toBeNull();
  });
  it('does not repopulate cleared content when an old request finishes', async () => {
    const cache = new SharedCache(memoryStorage()), a = cache.scope(identity); let finish!: (bytes:Uint8Array) => void;
    const load = a.load('file',() => new Promise(resolve => { finish = resolve; }));
    while (!finish) await new Promise(resolve => setTimeout(resolve,0));
    await cache.clear({account:'alice'}); finish(new Uint8Array([1])); await load;
    expect(await a.get('file')).toBeNull();
  });
  it('keeps online and memory loading usable when persistence fails', async () => {
    const storage = memoryStorage(); storage.list = async () => { throw new Error('storage'); }; storage.write = async () => { throw new Error('full'); };
    const cache = new SharedCache(storage).scope(identity), load = vi.fn(async () => new Uint8Array([1]));
    await cache.load('file',load); await cache.load('file',load); expect(load).toHaveBeenCalledOnce();
  });
});
describe('cached app documents and attachments', () => {
  it('downloads and decodes an encoded multipart file once across concurrent reads, restarts and document revisions', async () => {
    const { drive,doc,create,storage,m } = await setup(); const bytes = new Uint8Array(900_000).map((_,i) => i % 251);
    const [uploaded] = await doc.writeAssets([{ name:'report.pdf',mimeType:'application/pdf',bytes,role:'upload' }]); drive.imageDownloads = [];
    for (const entry of await storage.list()) if (entry.key.startsWith('file:')) await storage.remove(entry.id);
    const readers = create(new SharedCache(storage)); await Promise.all(Array.from({length:8},() => readers.readBytes(uploaded.id)));
    expect(drive.imageDownloads).toHaveLength(2); expect(readers.metrics.containerDecodes).toBe(2);
    drive.imageDownloads = []; expect(Buffer.from((await readers.readBytes(uploaded.id)).bytes).equals(Buffer.from(bytes))).toBe(true); expect(drive.imageDownloads).toHaveLength(0);
    await readers.write({ name:'other.txt',mimeType:'text/plain',base64:'YQ==' }); drive.imageDownloads = [];
    expect(Buffer.from((await create(new SharedCache(storage)).readBytes(uploaded.id)).bytes).equals(Buffer.from(bytes))).toBe(true); expect(drive.imageDownloads).toHaveLength(0);
    expect([...storage.contents.values()].some(value => value.length === bytes.length && hashBytes(value) === hashBytes(bytes))).toBe(true);
    expect(m.assetsDocId).toBeTruthy();
  },15_000);
  it('loads a catalogue without payloads, refreshes it on changes, and reads previously verified bytes offline', async () => {
    const { drive,doc,create } = await setup(); const uploaded = await doc.write({name:'one.txt',mimeType:'text/plain',base64:'YQ=='});
    drive.imageDownloads = []; const request = vi.spyOn(drive.client,'request');
    await doc.list(); request.mockClear(); await doc.list(); expect(request).not.toHaveBeenCalled(); expect(drive.imageDownloads).toHaveLength(0);
    vi.spyOn(drive.client,'metadata').mockRejectedValue(new BranchError('OFFLINE','Offline'));
    expect(await create().read(uploaded.id)).toEqual({name:'one.txt',mimeType:'text/plain',base64:'YQ=='}); expect(drive.imageDownloads).toHaveLength(0);
    await expect(doc.write({name:'offline.txt',mimeType:'text/plain',base64:'Yg=='})).rejects.toThrow();
  });
  it('keeps State available for viewing but saves read Google freshly; reconnect refreshes parsed state', async () => {
    const { drive,m,cache } = await setup(), scoped = cache.scope({...identity,document:m.stateDocId});
    const state = new SectionedState(drive.client,m.stateDocId,m.appId,'state',scoped); const first = await state.read();
    const request = vi.spyOn(drive.client,'request'); request.mockClear(); await state.read(); expect(request).not.toHaveBeenCalled();
    request.mockRejectedValue(new BranchError('OFFLINE','Offline'));
    vi.spyOn(drive.client,'metadata').mockRejectedValue(new BranchError('OFFLINE','Offline'));
    expect(await state.read()).toEqual(first); expect(state.offline).toBe(true);
    const writes = drive.mutations.length; await expect(state.save({offline:true},first.revision)).rejects.toMatchObject({code:'OFFLINE'}); expect(drive.mutations).toHaveLength(writes);
    request.mockRestore(); vi.mocked(drive.client.metadata).mockRestore();
    const fresh = await new SectionedState(drive.client,m.stateDocId,m.appId).read(); await new SectionedState(drive.client,m.stateDocId,m.appId).save({online:true},fresh.revision);
    expect((await state.read()).data).toEqual({online:true}); expect(state.offline).toBe(false);
    await expect(state.save({stale:true},first.revision)).rejects.toMatchObject({code:'CONFLICT'});
  });
  it('clears all documents of only the affected app on confirmed permission loss', async () => {
    const { drive,doc,m,cache } = await setup(); await doc.write({name:'one.txt',mimeType:'text/plain',base64:'YQ=='});
    await cache.scope({...identity,app:'other'}).put('file',new Uint8Array([2])); await cache.scope({...identity,account:'bob'}).put('file',new Uint8Array([3]));
    vi.spyOn(drive.client,'metadata').mockRejectedValue(new BranchError('ACCESS_DENIED','Revoked',403));
    await expect(doc.list()).rejects.toMatchObject({code:'ACCESS_DENIED'}); expect((await cache.usage({account:'alice',app:m.appId})).entries).toBe(0);
    expect((await cache.usage({app:'other'})).entries).toBe(1); expect((await cache.usage({account:'bob'})).entries).toBe(1);
  });
  it('rejects writes while permitting cached file reads in an authenticated viewing session', async () => {
    const { drive,doc,workspace } = await setup(); const uploaded = await doc.write({name:'one.txt',mimeType:'text/plain',base64:'YQ=='});
    const bridge = createBridge({ channel:'test-cache-channel',google:drive.client,workspace,gate:new ReleaseGate(() => {}),session:{email:'a',name:'a'},state:new SectionedState(drive.client,workspace.manifest.stateDocId,workspace.manifest.appId),attachments:doc,readOnly:true,allowCachedFiles:true,onState:() => {} });
    const call = (method:string,args?:unknown) => bridge.handle(JSON.stringify({channel:'test-cache-channel',id:'1',method,args}));
    expect((await call('files.read',uploaded.id))?.result).toEqual({name:'one.txt',mimeType:'text/plain',base64:'YQ=='});
    for (const method of ['state.save','state.patch','files.write','files.begin','files.commit']) expect((await call(method))?.error?.code).toBe('READ_ONLY');
  });
  it('keeps legacy attachment catalogues and verified original bytes available offline, with fresh writes', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client,'Legacy','app',{},2), m = workspace.manifest.storage!;
    const cache = new SharedCache(memoryStorage()), scoped = cache.scope({...identity,document:m.imagesFileId!});
    const state = new SectionedState(drive.client,m.stateDocId,m.appId); let sequence = 0;
    const journal = { async read() { return null; }, async write() {}, async clear() {} };
    const attachments = new ArchiveAttachments(drive.client,m.imagesFileId!,state,journal,() => `file-${++sequence}`,async () => true,undefined,undefined,false,scoped);
    const file = {name:'legacy.pdf',mimeType:'application/pdf',base64:'YQ=='};
    const uploaded = await attachments.write(file); await attachments.read(uploaded.id);
    vi.spyOn(drive.client,'metadata').mockRejectedValue(new BranchError('OFFLINE','Offline'));
    vi.spyOn(drive.client,'request').mockRejectedValue(new BranchError('OFFLINE','Offline'));
    expect(await attachments.list()).toEqual([uploaded]); expect(await attachments.read(uploaded.id)).toEqual(file);
    const before = drive.mutations.length; await expect(attachments.write(file)).rejects.toMatchObject({code:'OFFLINE'}); expect(drive.mutations).toHaveLength(before);
  });
  it('reuses legacy static files across releases and new cache instances without downloading the ZIP again', async () => {
    const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client,'Legacy','app',{},2), m = workspace.manifest.storage!;
    const bytes = new TextEncoder().encode('font bytes'), sha256 = hashBytes(bytes), path = `assets/${sha256}`;
    const entry = {path,size:bytes.length,sha256,mimeType:'font/woff2'};
    await drive.client.uploadBinary(m.staticFileId!,buildArchive({format:2,kind:'static',appId:m.appId,operationId:'static',entries:[entry]},new Map([[path,bytes]])));
    const release = {id:'one',sha256:'0'.repeat(64),sourceSha256:'0'.repeat(64),createdAt:new Date().toISOString(),assets:[{...entry,path:'src/font.woff2'}],assetSetHash:'0'.repeat(64)};
    const storage = memoryStorage(), scoped = new SharedCache(storage).scope({...identity,document:m.staticFileId!});
    expect((await loadStaticAssets(drive.client,{...m,published:release},undefined,scoped))[0].bytes).toEqual(bytes);
    drive.downloads = [];
    expect((await loadStaticAssets(drive.client,{...m,published:{...release,id:'two'}},undefined,new SharedCache(storage).scope(scoped.identity)))[0].bytes).toEqual(bytes);
    expect(drive.downloads).toHaveLength(0);
  });
  it('can discard an incomplete selection offline without queueing or replaying its upload', async () => {
    const {drive,doc,workspace} = await setup(); let offline = false;
    const bridge = createBridge({channel:'offline-selection-test',google:drive.client,workspace,gate:new ReleaseGate(() => {}),session:{email:'a',name:'a'},state:new SectionedState(drive.client,workspace.manifest.stateDocId,workspace.manifest.appId),attachments:doc,get readOnly() {return offline;},allowCachedFiles:true,onState:() => {}});
    const call = (method:string,args?:unknown) => bridge.handle(JSON.stringify({channel:'offline-selection-test',id:'1',method,args}));
    const selection = [{name:'discard.txt',mimeType:'text/plain',length:4}];
    const stage = (await call('files.begin',selection))!.result as {id:string};
    await call('files.append',{id:stage.id,index:0,offset:0,base64:'YQ=='}); const before = drive.mutations.length;
    offline = true; expect((await call('files.commit',stage.id))!.error?.code).toBe('READ_ONLY');
    expect((await call('files.abort',stage.id))!.result).toBe(true); expect(drive.mutations).toHaveLength(before);
    offline = false; expect((await call('files.begin',selection))!.error).toBeUndefined(); expect(await doc.list()).toEqual([]);
  });
  it('reuses validated Source by document version', async () => {
    const { drive,m,cache } = await setup(), scoped = cache.scope({...identity,document:m.sourceDocId});
    await readSource(drive.client,m.sourceDocId,scoped); const request = vi.spyOn(drive.client,'request');
    await readSource(drive.client,m.sourceDocId,scoped); expect(request).not.toHaveBeenCalled();
  });
});
describe('direct photo storage', () => {
  it('conditionally opts in only an exactly verified owner’s app and preserves Source content', async () => {
    const {drive,m} = await setup(); const before = await readSource(drive.client,m.sourceDocId);
    expect((await enableDirectImageUploads(drive.client,m.sourceDocId)).requiredRunnerVersion).toBe(4);
    const after = await readSource(drive.client,m.sourceDocId);
    expect(after.config).toEqual(before.config); expect(after.files).toEqual(before.files); expect(after.bundle).toEqual(before.bundle);
    const mutations = drive.mutations.length; await enableDirectImageUploads(drive.client,m.sourceDocId); expect(drive.mutations).toHaveLength(mutations);
    drive.file(m.assetsDocId!).owners = [{permissionId:'another-owner',emailAddress:'another@example.com'}];
    await expect(enableDirectImageUploads(drive.client,m.sourceDocId)).rejects.toThrow(); expect(drive.mutations).toHaveLength(mutations);
  });
  it('stores a transparent PNG directly only when enabled, records Google’s actual bytes, and performs no container decode on reads', async () => {
    const { drive,doc,create } = await setup(true), bytes = png();
    const transformed = new Uint8Array(encode({width:1,height:1,channels:4,depth:8,data:new Uint8Array([50,90,150,128])}));
    drive.imageTransform = () => transformed;
    const uploaded = await doc.write({name:'photo.png',mimeType:'image/png',base64:Buffer.from(bytes).toString('base64')});
    const row = (await doc.snapshot(true)).rows[0]; expect(row.block).toMatchObject({encoding:'image-v1',verified:true,size:transformed.length,sha256:hashBytes(transformed),count:1});
    drive.imageDownloads = []; expect((await create().readBytes(uploaded.id)).bytes).toEqual(transformed); expect(drive.imageDownloads).toHaveLength(0);
  });
  it.each([['gate disabled',false,false],['preserve original',true,true]])('keeps PNG original bytes exact for %s', async (_label,direct,preserveOriginal) => {
    const { doc } = await setup(direct), bytes = png();
    const uploaded = await doc.write({name:'photo.png',mimeType:'image/png',base64:Buffer.from(bytes).toString('base64')},{preserveOriginal});
    expect((await doc.snapshot(true)).rows[0].block.encoding).toBe('rgb-png-v1'); expect((await doc.readBytes(uploaded.id)).bytes).toEqual(bytes);
  });
  it('keeps bundled PNGs exact even when direct uploads are enabled', async () => {
    const { doc,m,drive,cache } = await setup(true), bytes = png(); const [uploaded] = await doc.writeAssets([{name:'src/logo.png',mimeType:'image/png',bytes,role:'static'}]);
    expect((await doc.snapshot(true)).rows[0].block.encoding).toBe('rgb-png-v1');
    const release = { id:'release',sha256:'0'.repeat(64),sourceSha256:'0'.repeat(64),createdAt:new Date().toISOString(),assetSetHash:'0'.repeat(64),assets:[{path:'src/logo.png',size:bytes.length,sha256:hashBytes(bytes),mimeType:'image/png',objectIds:uploaded.objectIds}] };
    drive.imageDownloads = []; const assets = await loadStaticAssets(drive.client,{...m,published:release},undefined,cache.scope({...identity,document:m.assetsDocId!}));
    expect(assets[0].bytes).toEqual(bytes); expect(drive.imageDownloads).toHaveLength(0);
  });
  it('stores JPEGs directly and records a Google conversion to PNG as the actual stored format', async () => {
    const {drive,doc} = await setup(true), jpeg = Uint8Array.from(Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AMOv/9k=','base64'));
    const uploaded = await doc.write({name:'photo.jpg',mimeType:'image/jpeg',base64:Buffer.from(jpeg).toString('base64')});
    expect((await doc.readBytes(uploaded.id)).bytes).toEqual(jpeg); expect((await doc.snapshot(true)).rows[0].block).toMatchObject({encoding:'image-v1',mimeType:'image/jpeg'});
    drive.imageTransform = () => png();
    const changed = await doc.write({name:'converted.jpg',mimeType:'image/jpeg',base64:Buffer.from(jpeg).toString('base64')});
    expect((await doc.readBytes(changed.id)).mimeType).toBe('image/png'); expect(doc.metrics.containerDecodes).toBe(0);
  });
  it('validates image headers before preparing a receipt or mutating Google', async () => {
    const { drive,doc,stores } = await setup(true), before = drive.mutations.length;
    await expect(doc.write({name:'broken.jpg',mimeType:'image/jpeg',base64:'/9j/////'})).rejects.toBeInstanceOf(BranchError);
    expect(await stores.journal.read()).toBeNull(); expect(drive.mutations).toHaveLength(before);
    const uploaded = await doc.write({name:'valid.png',mimeType:'image/png',base64:Buffer.from(png()).toString('base64')}); expect(uploaded.id).toBeTruthy();
  });
  it('carries exact preservation through the chunked API and keeps existing single-file calls compatible', async () => {
    const { drive,doc,workspace } = await setup(true);
    const bridge = createBridge({channel:'upload-options-test',google:drive.client,workspace,gate:new ReleaseGate(() => {}),session:{email:'a',name:'a'},state:new SectionedState(drive.client,workspace.manifest.stateDocId,workspace.manifest.appId),attachments:doc,onState:() => {}});
    const call = (method:string,args?:unknown) => bridge.handle(JSON.stringify({channel:'upload-options-test',id:'1',method,args}));
    const base64 = Buffer.from(png()).toString('base64');
    const stage = (await call('files.begin',{files:[{name:'original.png',mimeType:'image/png',length:base64.length}],options:{preserveOriginal:true}}))!.result as {id:string};
    expect((await call('files.append',{id:stage.id,index:0,offset:0,base64}))!.error).toBeUndefined();
    expect((await call('files.commit',stage.id))!.error).toBeUndefined();
    expect((await doc.snapshot(true)).rows[0].block.encoding).toBe('rgb-png-v1');
    expect((await call('files.write',{name:'photo.png',mimeType:'image/png',base64}))!.error).toBeUndefined();
    expect((await doc.snapshot(true)).rows.at(-1)!.block.encoding).toBe('image-v1');
  });
  it('hides unverified images and requires explicit recovery after a lost insert receipt', async () => {
    const { drive,doc,m,stores } = await setup(true); drive.lost.add(`doc:${m.assetsDocId}`);
    await expect(doc.write({name:'photo.png',mimeType:'image/png',base64:Buffer.from(png()).toString('base64')})).rejects.toMatchObject({code:'UNCERTAIN_WRITE'});
    expect(await doc.list()).toEqual([]); const receipt = await stores.journal.read(); expect(receipt?.pending?.encoding).toBe('image-v1');
    await doc.recover(receipt!.operationId,'complete'); expect(await doc.list()).toHaveLength(1); expect((await doc.snapshot(true)).rows[0].block.verified).toBe(true);
  });
});
