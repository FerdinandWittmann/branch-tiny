import { describe, expect, it } from 'vitest';
import { encode, decode } from 'fast-png';
import { ASSET_PART_BYTES, AssetsDocument, DocumentUploadReceipt, TempImageStore, createSectionedWorkspace, decodeAssetPart, decodeAssetParts, encodeAssetParts, hashBytes, loadStaticAssets, readSource } from '@branch/core';
import { buildSectionedSnapshot } from '../packages/publisher/src/build';
import { FrozenPublication, PublicationJournal, PublicationReceipt, completePublication, publishSectionedRelease } from '../packages/publisher/src/sectionedPublish';
import { SectionedDrive } from './sectioned-fixtures';

function stores() {
  let receipt: DocumentUploadReceipt | null = null, id: string | null = null, busy = false;
  const temp: TempImageStore = { async get() { return id; }, async set(value) { id = value; }, async exclusive(work) { if (busy) throw new Error('busy'); busy = true; try { return await work(); } finally { busy = false; } } };
  return { temp, journal: { async read() { return receipt ? structuredClone(receipt) : null; }, async write(value: DocumentUploadReceipt) { receipt = structuredClone(value); }, async clear() { receipt = null; } } };
}
async function setup() {
  const drive = new SectionedDrive(), workspace = await createSectionedWorkspace(drive.client, 'Doc app', 'doc-app'), m = workspace.manifest.storage!, local = stores();
  const doc = new AssetsDocument(drive.client, m.assetsDocId!, m.appId, local.journal, local.temp);
  return { drive, workspace, m, doc, local };
}
const file = (name = 'font.woff2') => ({ name, mimeType: 'font/woff2', base64: Buffer.from([0,1,2,255,0,37]).toString('base64') });
function publicationJournal(): PublicationJournal {
  let receipt: PublicationReceipt | null = null, frozen: FrozenPublication;
  return { async read() { return receipt ? structuredClone(receipt) : null; }, async write(value) { receipt = structuredClone(value); }, async clear() { receipt = null; }, async freeze(value) { frozen = structuredClone(value); return 'frozen'; }, async frozen() { return structuredClone(frozen); }, temp: stores().temp };
}
const build = async (text = 'hello') => buildSectionedSnapshot({ format: 1, config: { apiVersion:1,appId:'doc-app',title:'Doc app',entry:'src/main.ts' }, files: { 'src/main.ts': Buffer.from(`import font from './font.woff2'; document.body.textContent=${JSON.stringify(text)}+font;`).toString('base64'), 'src/index.html':Buffer.from('<!-- branch:script -->').toString('base64'), 'src/font.woff2': file().base64 } });

describe('lossless Assets Doc codec', () => {
  it.each([0,1,131752,ASSET_PART_BYTES+13])('preserves %i original bytes across small PNG parts', size => {
    const bytes = Uint8Array.from({length:size}, (_,i) => i*71%256), images = encodeAssetParts(bytes);
    expect(Buffer.from(decodeAssetParts(images,{size,sha256:hashBytes(bytes)})).equals(Buffer.from(bytes))).toBe(true);
    expect(images.every(p => new DataView(p.buffer,p.byteOffset,p.byteLength).getUint32(16) <= 512)).toBe(true);
  });
  it('rejects changed pixels, oversized dimensions, reordered and incomplete parts', () => {
    const bytes = new Uint8Array(ASSET_PART_BYTES+1), parts = encodeAssetParts(bytes), expected = {size:bytes.length,sha256:hashBytes(bytes)};
    expect(() => decodeAssetParts([...parts].reverse(),expected)).toThrow();
    expect(() => decodeAssetParts(parts.slice(0,1),expected)).toThrow();
    const damaged = parts[0].slice(); damaged[damaged.length-5] ^= 1; expect(() => decodeAssetPart(damaged)).toThrow();
    const large = parts[0].slice(); new DataView(large.buffer).setUint32(16,1000000); expect(() => decodeAssetPart(large)).toThrow();
  });
  it('accepts lossless RGB to RGBA re-encoding', () => {
    // PNG compression bytes are not the file identity; verified pixel payload is.
    const input = new Uint8Array([1,2,3]), png = encodeAssetParts(input)[0];
    const rgb = decode(png), rgba = new Uint8Array(rgb.width*rgb.height*4); for(let i=0;i<rgb.width*rgb.height;i++){ rgba.set(rgb.data.subarray(i*3,i*3+3),i*4); rgba[i*4+3]=255; }
    const reencoded = new Uint8Array(encode({width:rgb.width,height:rgb.height,channels:4,depth:8,data:rgba}));
    expect(decodeAssetParts([reencoded],{size:3,sha256:hashBytes(input)})).toEqual(input);
  });
});
describe('Assets Doc imports', () => {
  it('creates only Docs and uses native IDs, with one reusable private temporary image', async () => {
    const {drive,m,doc,local} = await setup();
    expect(m.format).toBe(3); expect(m.staticFileId).toBeUndefined(); expect(m.imagesFileId).toBeUndefined();
    const a = await doc.write(file()), tempId = await local.temp.get(), b = await doc.write(file('second.woff2'));
    expect(a.id).toMatch(/^kix\./); expect(b.id).not.toBe(a.id); expect(await local.temp.get()).toBe(tempId);
    expect(await doc.read(a.id)).toEqual(file()); expect((await doc.list()).map(f=>f.id)).toEqual([a.id,b.id]);
    expect((await drive.client.permissions(tempId!)).some(p=>p.type==='anyone')).toBe(false);
    expect(drive.files.size).toBe(5);
  });
  it('stores a multipart file with native parent IDs and preserves duplicate names', async () => {
    const {doc} = await setup(), bytes = new Uint8Array(ASSET_PART_BYTES+1);
    const [a] = await doc.writeAssets([{name:'blob.bin',mimeType:'application/octet-stream',bytes,role:'upload'}]);
    expect(a.objectIds).toHaveLength(2); expect(Buffer.from((await doc.readBytes(a.id)).bytes).equals(Buffer.from(bytes))).toBe(true);
    const b = await doc.write(file('blob.bin')); expect(b.id).not.toBe(a.id);
  });
  it('blocks reuse after a lost import response; explicit readback resolves it without another insertion', async () => {
    const {drive,m,doc,local} = await setup(); drive.lost.add(`doc:${m.assetsDocId}`);
    await expect(doc.write(file())).rejects.toMatchObject({code:'UNCERTAIN_WRITE'});
    const tempId = await local.temp.get(), before = drive.mutations.length;
    await expect(doc.write(file())).rejects.toMatchObject({code:'UPLOAD_RECOVERY_REQUIRED'}); expect(drive.mutations.length).toBe(before);
    const receipt = (await local.journal.read())!; await doc.recover(receipt.operationId,'complete');
    expect(await local.journal.read()).toBeNull(); expect(await doc.list()).toHaveLength(1); expect(await local.temp.get()).toBe(tempId);
  });
  it('rotates a temporary image after uncertain cancellation and leaves the orphan intact', async () => {
    const {drive,m,doc,local} = await setup(); drive.lost.add(`doc:${m.assetsDocId}`);
    await expect(doc.write(file())).rejects.toThrow(); await doc.recover((await local.journal.read())!.operationId,'cancel');
    expect(await local.temp.get()).toBeNull(); expect(await doc.list()).toHaveLength(1);
    await doc.write(file()); expect(await doc.list()).toHaveLength(2);
  });
  it('concurrent different users append independently while a shared temporary image fails busy', async () => {
    const {drive,m,doc,local} = await setup(), other = stores(), doc2 = new AssetsDocument(drive.client,m.assetsDocId!,m.appId,other.journal,other.temp);
    const [a,b] = await Promise.all([doc.write(file()),doc2.write(file('other'))]); expect(a.id).not.toBe(b.id); expect(await doc.list()).toHaveLength(2);
    await local.temp.exclusive(async()=>{ await expect(doc.write(file())).rejects.toThrow('busy'); });
  });
  it('warns for deleted images and rejects video before creating a temporary file', async () => {
    const {drive,m,doc,local} = await setup(), a = await doc.write(file());
    drive.file(m.assetsDocId!).images.clear(); await expect(doc.read(a.id)).rejects.toMatchObject({code:'ASSET_LOST'});
    await expect(doc.write({name:'x.mp4',mimeType:'video/mp4',base64:'AA=='})).rejects.toMatchObject({code:'UNSUPPORTED_ASSET'});
    expect(await local.journal.read()).toBeNull();
  });
});
describe('document publication', () => {
  it('verifies assets before moving Source, preserves State, and skips uploads on code-only edits', async () => {
    const {drive,workspace,m} = await setup(), journal = publicationJournal(), state = drive.file(m.stateDocId).text;
    await publishSectionedRelease(drive.client,workspace,await build(),()=>true,journal);
    const first = await readSource(drive.client,m.sourceDocId); expect(first.manifest.published!.assets[0].objectIds![0]).toMatch(/^kix\./);
    expect(await loadStaticAssets(drive.client,first.manifest)).toHaveLength(1); const uploads = drive.mutations.filter(m=>m.operation.startsWith('upload:')).length;
    await publishSectionedRelease(drive.client,workspace,await build('changed'),()=>true,journal);
    const second = await readSource(drive.client,m.sourceDocId); expect(second.manifest.previous?.id).toBe(first.manifest.published?.id);
    expect(drive.mutations.filter(m=>m.operation.startsWith('upload:'))).toHaveLength(uploads); expect(drive.file(m.stateDocId).text).toBe(state);
  });
  it('recovers an uncertain asset import against the frozen source without inserting twice', async () => {
    const {drive,workspace,m} = await setup(), journal = publicationJournal(); drive.lost.add(`doc:${m.assetsDocId}`);
    await expect(publishSectionedRelease(drive.client,workspace,await build(),()=>true,journal)).rejects.toMatchObject({code:'UNCERTAIN_WRITE'});
    expect((await readSource(drive.client,m.sourceDocId)).manifest.published).toBeNull(); const count = drive.file(m.assetsDocId!).images.size;
    const receipt = (await journal.read(m.sourceDocId))!; await completePublication(drive.client,m.sourceDocId,receipt.operationId,journal);
    expect(drive.file(m.assetsDocId!).images.size).toBe(count); expect((await readSource(drive.client,m.sourceDocId)).manifest.published).not.toBeNull();
  });
});
