import { z } from 'zod';
import { ARCHIVE_LIMIT, assetSchema, hashBytes, toBase64, fromBase64 } from './archives';
import { Attachment, attachmentSchema } from './attachments';
import { GoogleClient } from './google';
import { BranchError } from './model';
import { documentSize } from './documents';
import { ASSET_PART_BYTES, decodeAssetPart, decodeAssetParts, encodeAssetParts } from './assetCodec';
import { ScopedCache } from './cache';
import { cachedDocument } from './cachedDocuments';
import { inspectDirectImage } from './directImage';

export const assetObjectIdSchema = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_.-]+$/);
export const assetBlockSchema = z.object({ role: z.enum(['static', 'upload']), name: z.string().min(1).max(1000),
  mimeType: assetSchema.shape.mimeType, size: assetSchema.shape.size, sha256: assetSchema.shape.sha256,
  encoding: z.enum(['rgb-png-v1', 'image-v1']), part: z.number().int().nonnegative().max(66), count: z.number().int().min(1).max(67),
  verified: z.boolean().optional(),
  parent: assetObjectIdSchema.optional(), uploadKey: z.string().min(1).max(1000) }).strict().refine(block => block.encoding === 'rgb-png-v1' ? block.verified === undefined : block.role === 'upload' && block.part === 0 && block.count === 1 && !block.parent && ['image/jpeg','image/png'].includes(block.mimeType) && block.verified !== undefined, 'Invalid direct image metadata');
export type AssetBlock = z.infer<typeof assetBlockSchema>;
export type AssetRow = { block: AssetBlock; objectId?: string; contentUri?: string; start: number; end: number };
type Element = { textRun?: { content?: string }; inlineObjectElement?: { inlineObjectId?: string } };
type Body = { body?: { content?: { paragraph?: { elements?: Element[] } }[] }; inlineObjects?: Record<string, { inlineObjectProperties?: { embeddedObject?: { imageProperties?: { contentUri?: string } } } }> };
type Raw = Body & { revisionId?: string; tabs?: { tabProperties?: { tabId?: string }; childTabs?: unknown[]; documentTab?: Body }[] };
const canonical = (value: unknown) => JSON.stringify(value).replace(/[\uE000-\uF8FF]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
export const assetHeader = (appId: string) => canonical({ format: 3, kind: 'assets', appId });
const lost = (id: string) => new BranchError('ASSET_LOST', `Asset ${id} was lost. Reupload it through your AI chat and update its reference.`);

export async function readAssetsDocument(google: GoogleClient, id: string, appId: string) {
  const raw = await google.request<Raw>(`/docs/v1/documents/${encodeURIComponent(id)}?includeTabsContent=true`);
  if (raw.tabs && (raw.tabs.length !== 1 || raw.tabs[0].childTabs?.length)) throw new BranchError('INVALID_DATA', 'The Assets Doc must have one tab.');
  const body = raw.tabs?.[0].documentTab ?? raw, objects: string[] = [];
  const text = (body.body?.content ?? []).flatMap(p => p.paragraph?.elements ?? []).map(e => {
    if (e.inlineObjectElement?.inlineObjectId) { objects.push(e.inlineObjectElement.inlineObjectId); return `\u0000${objects.length - 1}\u0000`; }
    return e.textRun?.content ?? '';
  }).join('');
  const normalized = text.replace(/\u0000\d+\u0000/g, '\ufffc');
  const lines = text.split('\n');
  if (lines.shift() !== assetHeader(appId)) throw new BranchError('INVALID_DATA', 'The Assets Doc has a damaged header or belongs to another app.');
  const rows: AssetRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('{"asset":')) continue;
    const block = assetBlockSchema.parse(JSON.parse(lines[i]).asset);
    const match = lines[i + 1]?.match(/^\u0000(\d+)\u0000$/), objectId = match ? objects[Number(match[1])] : undefined;
    const contentUri = objectId ? body.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject?.imageProperties?.contentUri : undefined;
    const metadata = lines[i], start = 1 + normalized.indexOf(metadata);
    rows.push({ block, objectId, contentUri, start, end: start + metadata.length });
  }
  return { rows, revision: raw.revisionId ?? '', tabId: raw.tabs?.[0].tabProperties?.tabId, units: text.replace(/\u0000\d+\u0000/g, 'x').length };
}

export async function initializeAssetsDocument(google: GoogleClient, id: string, appId: string) {
  const raw = await google.request<Raw>(`/docs/v1/documents/${encodeURIComponent(id)}?includeTabsContent=true`);
  const body = raw.tabs?.[0].documentTab ?? raw;
  if ((body.body?.content ?? []).flatMap(p => p.paragraph?.elements ?? []).some(e => e.inlineObjectElement || e.textRun?.content?.trim()) || !raw.revisionId) throw new BranchError('INVALID_DATA', 'Assets initialization requires an empty writable Doc.');
  await google.json(`/docs/v1/documents/${encodeURIComponent(id)}:batchUpdate`, 'POST', { writeControl: { requiredRevisionId: raw.revisionId },
    requests: [{ insertText: { text: assetHeader(appId) + '\n', endOfSegmentLocation: { ...(raw.tabs?.[0].tabProperties?.tabId ? { tabId: raw.tabs[0].tabProperties.tabId } : {}) } } }] });
  return readAssetsDocument(google, id, appId);
}

export type DocumentUploadReceipt = { appId: string; operationId: string; phase: 'prepared' | 'uploading' | 'inserting' | 'published'; tempFileId?: string;
  pending?: AssetBlock; items: { name: string; mimeType: string; size: number; sha256: string; role: 'static' | 'upload'; objectIds: string[] }[] };
export interface DocumentUploadJournal { read(): Promise<DocumentUploadReceipt | null>; write(value: DocumentUploadReceipt): Promise<void>; clear(): Promise<void> }
export interface TempImageStore { get(): Promise<string | null>; set(id: string | null): Promise<void>; exclusive<T>(work: () => Promise<T>): Promise<T> }
export class AssetsDocument {
  readonly metrics = { payloadDownloads: 0, containerDecodes: 0 };
  constructor(readonly google: GoogleClient, readonly fileId: string, readonly appId: string, readonly journal: DocumentUploadJournal,
    readonly temp: TempImageStore, readonly retainReceipt = false, readonly cache?: ScopedCache, readonly directImages: boolean | (() => boolean) = false) {}
  async snapshot(fresh = false) { return cachedDocument(this.google, this.fileId, this.cache, 'catalogue-v4', () => readAssetsDocument(this.google, this.fileId, this.appId), fresh); }
  async list() {
    const { rows } = await this.snapshot();
    return rows.filter(r => r.block.role === 'upload' && r.block.verified !== false && r.block.part === 0 && r.objectId && this.parts(rows, r.objectId).length === r.block.count).map(r => ({ id: r.objectId!, name: r.block.name }));
  }
  private parts(rows: AssetRow[], id: string) {
    return rows.filter(r => r.objectId === id && r.block.part === 0 || r.block.parent === id).sort((a, b) => a.block.part - b.block.part);
  }
  async readBytes(id: string, expected?: { size: number; sha256: string; mimeType: string; objectIds?: string[] }, epoch = this.cache?.cache.epoch) {
    assetObjectIdSchema.parse(id); const rows = this.parts((await this.snapshot()).rows, id), first = rows[0]?.block;
    if (!first || first.verified === false || rows.length !== first.count || rows.some((r, i) => !r.objectId || !r.contentUri || r.block.part !== i || r.block.encoding !== first.encoding)) throw lost(id);
    if (rows.some(r => r.block.sha256 !== first.sha256 || r.block.mimeType !== first.mimeType || r.block.size !== first.size || r.block.count !== first.count)
      || expected && (expected.sha256 !== first.sha256 || expected.size !== first.size || expected.mimeType !== first.mimeType || expected.objectIds && JSON.stringify(expected.objectIds) !== JSON.stringify(rows.map(r => r.objectId)))) throw new BranchError('ASSET_DAMAGED', `Asset ${id} has inconsistent metadata. Reupload it through your AI chat.`);
    const load = async () => {
      // Content URIs expire. Fetch a fresh catalogue only when a payload is
      // actually needed, so a persistent hit remains usable offline.
      const freshRows = this.cache ? this.parts((await this.snapshot(true)).rows, id) : rows;
      if (freshRows.length !== rows.length || freshRows.some((r,i) => r.objectId !== rows[i].objectId || r.block.sha256 !== first.sha256 || r.block.encoding !== first.encoding)) throw lost(id);
      const images: Uint8Array[] = [];
      for (const row of freshRows) { if (!row.contentUri) throw lost(id); images.push(await this.google.downloadDocumentImage(row.contentUri,first.encoding === 'image-v1' ? Math.max(2 * 1024 * 1024,first.size) : 2 * 1024 * 1024)); this.metrics.payloadDownloads++; }
      if (first.encoding === 'rgb-png-v1') this.metrics.containerDecodes += images.length;
      const bytes = first.encoding === 'image-v1' ? images[0] : decodeAssetParts(images, first);
      if (bytes.length !== first.size || hashBytes(bytes) !== first.sha256 || first.encoding === 'image-v1' && inspectDirectImage(bytes).mimeType !== first.mimeType) throw new BranchError('ASSET_DAMAGED', 'The stored file failed checksum or format verification.');
      return bytes;
    };
    const bytes = this.cache ? await this.cache.load(`file:${id}:${first.sha256}:${first.mimeType}:${first.size}`, load, first.sha256, epoch) : await load();
    return { bytes, name: first.name, mimeType: first.mimeType };
  }
  async read(id: string): Promise<Attachment> { const file = await this.readBytes(id); return { name: file.name, mimeType: file.mimeType, base64: toBase64(file.bytes) }; }
  async write(file: Attachment, options?: { preserveOriginal?: boolean }) { return (await this.writeMany([file], options))[0]; }
  async writeMany(files: Attachment[], options?: { preserveOriginal?: boolean }) {
    return this.writeAssets(z.array(attachmentSchema).min(1).max(100).parse(files).map(f => ({ ...f, bytes: fromBase64(f.base64), role: 'upload' as const, preserveOriginal: options?.preserveOriginal })));
  }
  async writeAssets(files: { name: string; mimeType: string; bytes: Uint8Array; role: 'static' | 'upload'; preserveOriginal?: boolean }[]) {
    const epoch = this.cache?.cache.epoch;
    if (!files.length || files.length > 100 || files.reduce((n, f) => n + f.bytes.length, 0) > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'The asset selection exceeds its limit.');
    const directUploads = files.map(f => (typeof this.directImages === 'function' ? this.directImages() : this.directImages) && f.role === 'upload' && !f.preserveOriginal && ['image/png','image/jpeg'].includes(f.mimeType));
    const items = files.map((f,index) => {
      if (directUploads[index] && inspectDirectImage(f.bytes).mimeType !== f.mimeType) throw new BranchError('INVALID_DATA', 'The image format does not match its MIME type.');
      if (/^video\//i.test(f.mimeType) || /\.(mp4|mov|webm|avi|mkv|m4v)$/i.test(f.name)) throw new BranchError('UNSUPPORTED_ASSET', 'Video files are not supported in the Assets Doc.');
      assetBlockSchema.parse({ role: f.role, name: f.name, mimeType: f.mimeType, size: f.bytes.length, sha256: hashBytes(f.bytes), encoding: 'rgb-png-v1', part: 0, count: Math.max(1, Math.ceil(f.bytes.length / ASSET_PART_BYTES)), uploadKey: 'preflight' });
      return { name: f.name, mimeType: f.mimeType, size: f.bytes.length, sha256: hashBytes(f.bytes), role: f.role, objectIds: [] as string[] };
    });
    return this.temp.exclusive(async () => {
      if (await this.journal.read()) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Read back and review the earlier upload before reusing your temporary image.');
      // The operation receipt is private, not an asset UUID or Drive catalogue.
      let receipt: DocumentUploadReceipt = { appId: this.appId, operationId: `${Date.now()}-${this.fileId}`, phase: 'prepared', items };
      const before = await this.snapshot(true); let added = 0;
      for (const item of items) { const count = Math.max(1, Math.ceil(item.size / ASSET_PART_BYTES)); for (let part=0; part<count; part++) { const {objectIds: _ids, ...metadata} = item; added += canonical({asset:{...metadata,encoding:'rgb-png-v1',part,count,parent:part ? 'x'.repeat(200) : undefined,uploadKey:'x'.repeat(1000)}}).length + 3; } }
      documentSize('x'.repeat(before.units + added));
      await this.journal.write(receipt);
      let tempId = await this.temp.get();
      if (!tempId) { tempId = (await this.google.createTemporaryImage()).id; await this.temp.set(tempId); }
      receipt = { ...receipt, tempFileId: tempId }; await this.journal.write(receipt);
      const metadata = await this.google.metadata(tempId);
      if (!metadata.ownedByMe || metadata.trashed || metadata.mimeType.startsWith('application/vnd.google-apps.')) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Your temporary upload image is unavailable or belongs to another account.');
      for (let item = 0; item < files.length; item++) {
        const direct = directUploads[item];
        const parts = direct ? [files[item].bytes] : encodeAssetParts(files[item].bytes);
        for (let part = 0; part < parts.length; part++) {
          receipt = { ...receipt, phase: 'uploading', pending: undefined }; await this.journal.write(receipt);
          await this.google.uploadTemporaryImage(tempId, parts[part], direct ? files[item].mimeType : 'image/png');
          if (hashBytes(await this.google.downloadBinary(tempId)) !== hashBytes(parts[part])) throw new BranchError('INTEGRITY', 'The temporary image failed byte verification.');
          if (!(await this.google.permissions(tempId)).some(p => p.type === 'anyone' && p.role === 'reader')) await this.google.makeTemporaryImagePublic(tempId);
          const temp = await this.google.metadata(tempId);
          if (!temp.webContentLink || !temp.version || temp.webContentLink.length > 2048 || !temp.webContentLink.startsWith('https://')) throw new BranchError('UPLOADS_UNAVAILABLE', 'Drive did not provide a public image download URL and version.');
          const block: AssetBlock = { ...items[item], objectIds: undefined, encoding: direct ? 'image-v1' : 'rgb-png-v1', ...(direct ? { verified: false } : {}), part, count: parts.length,
            ...(part ? { parent: items[item].objectIds[0] } : {}), uploadKey: `${tempId}:${temp.version}` } as unknown as AssetBlock;
          delete (block as AssetBlock & { objectIds?: unknown }).objectIds;
          const current = await this.snapshot(true);
          documentSize('x'.repeat(current.units) + canonical({ asset: block }) + '\nx\n');
          if (!current.revision) throw new BranchError('INVALID_DATA', 'The Assets Doc has no writable revision.');
          receipt = { ...receipt, phase: 'inserting', pending: block }; await this.journal.write(receipt);
          const endOfSegmentLocation = current.tabId ? { tabId: current.tabId } : {};
          const reply = await this.google.json<{ replies?: { insertInlineImage?: { objectId?: string } }[] }>(`/docs/v1/documents/${encodeURIComponent(this.fileId)}:batchUpdate`, 'POST', {
            writeControl: { targetRevisionId: current.revision }, requests: [{ insertText: { text: canonical({ asset: block }) + '\n', endOfSegmentLocation } },
              { insertInlineImage: { uri: temp.webContentLink, endOfSegmentLocation } }, { insertText: { text: '\n', endOfSegmentLocation } }],
          });
          const objectId = reply?.replies?.[1]?.insertInlineImage?.objectId;
          const row = (await this.snapshot(true)).rows.find(r => r.block.uploadKey === block.uploadKey);
          if (!objectId || row?.objectId !== objectId || !row.contentUri) throw new BranchError('UNCERTAIN_WRITE', 'Read back the stored image before reusing your temporary upload.');
          if (direct) {
            const verified = await this.verifyDirect(row,epoch);
            items[item].size = verified.size; items[item].sha256 = verified.sha256; items[item].mimeType = verified.mimeType;
          } else {
            const storedPart = decodeAssetPart(await this.google.downloadDocumentImage(row.contentUri));
            if (hashBytes(storedPart.bytes) !== hashBytes(decodeAssetPart(parts[part]).bytes) || storedPart.index !== part || storedPart.count !== parts.length) throw new BranchError('UNCERTAIN_WRITE', 'The stored image part needs review.');
          }
          items[item].objectIds.push(objectId);
          receipt = { ...receipt, phase: 'prepared', pending: undefined, items }; await this.journal.write(receipt);
        }
        await this.readBytes(items[item].objectIds[0], items[item],epoch);
      }
      await this.hideTemporaryImage(tempId);
      receipt = { ...receipt, phase: 'published' }; await this.journal.write(receipt);
      if (!this.retainReceipt) await this.journal.clear();
      return items.map(f => ({ id: f.objectIds[0], name: f.name, objectIds: f.objectIds }));
    });
  }
  private async verifyDirect(row: AssetRow, epoch = this.cache?.cache.epoch) {
    if (!row.contentUri || !row.objectId) throw lost(row.objectId ?? 'pending');
    const bytes = await this.google.downloadDocumentImage(row.contentUri,ARCHIVE_LIMIT), image = inspectDirectImage(bytes);
    const block: AssetBlock = { ...row.block, size: bytes.length, sha256: hashBytes(bytes), mimeType: image.mimeType, verified: true };
    assetBlockSchema.parse(block);
    if (!row.block.verified) {
      const current = await this.snapshot(true), latest = current.rows.find(r => r.objectId === row.objectId && r.block.uploadKey === row.block.uploadKey);
      if (!latest || latest.block.verified) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'The direct image metadata changed during verification.');
      const tab = current.tabId ? { tabId: current.tabId } : {};
      await this.google.json(`/docs/v1/documents/${encodeURIComponent(this.fileId)}:batchUpdate`, 'POST', { writeControl: { requiredRevisionId: current.revision }, requests: [
        { deleteContentRange: { range: { startIndex: latest.start, endIndex: latest.end, ...tab } } },
        { insertText: { text: canonical({ asset: block }), location: { index: latest.start, ...tab } } },
      ] });
      const observed = (await this.snapshot(true)).rows.find(r => r.objectId === row.objectId);
      if (!observed || JSON.stringify(observed.block) !== JSON.stringify(block)) throw new BranchError('UNCERTAIN_WRITE', 'The direct image verification receipt needs review.');
    } else if (row.block.sha256 !== block.sha256 || row.block.size !== block.size || row.block.mimeType !== block.mimeType) throw new BranchError('ASSET_DAMAGED', 'Stored direct image failed verification.');
    await this.cache?.put(`file:${row.objectId}:${block.sha256}:${block.mimeType}:${block.size}`, bytes,epoch);
    return block;
  }
  private async hideTemporaryImage(id: string) {
    for (const p of await this.google.permissions(id)) if (p.type === 'anyone' && !p.permissionDetails?.some(d => d.inherited)) await this.google.revoke(id, p.id);
  }
  async inspectRecovery() {
    const [receipt, current] = await Promise.all([this.journal.read(), this.snapshot(true)]);
    return { receipt, rows: current.rows, documentUnits: current.units };
  }
  async recover(operationId: string, action: 'complete' | 'cancel', _revision?: string) {
    return this.temp.exclusive(async () => {
      const review = await this.inspectRecovery(), receipt = review.receipt;
      if (!receipt || receipt.appId !== this.appId || receipt.operationId !== operationId) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'No matching local upload receipt was found.');
      if (receipt.pending) {
        const found = review.rows.filter(r => r.block.uploadKey === receipt.pending!.uploadKey);
        if (found.length === 1 && found[0].objectId) {
          const item = receipt.items.find(i => i.sha256 === receipt.pending!.sha256 && i.name === receipt.pending!.name && i.objectIds.length === receipt.pending!.part);
          if (item) {
            if (receipt.pending.encoding === 'image-v1' && action === 'complete') {
              const block = await this.verifyDirect(found[0]); item.sha256 = block.sha256; item.size = block.size; item.mimeType = block.mimeType;
            }
            item.objectIds.push(found[0].objectId);
          }
        }
      }
      if (action === 'complete') {
        for (const item of receipt.items) { if (!item.objectIds.length) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Some assets were not imported. Cancel after review and explicitly upload them again.'); await this.readBytes(item.objectIds[0], item); }
      }
      if (receipt.tempFileId) await this.hideTemporaryImage(receipt.tempFileId);
      if (action === 'cancel' && ['inserting', 'uploading'].includes(receipt.phase)) await this.temp.set(null);
      await this.journal.clear();
    });
  }
}
