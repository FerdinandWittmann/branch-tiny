import { z } from 'zod';
import { ARCHIVE_LIMIT, LARGE_UPLOAD, assetSchema, buildArchive, fromBase64, hashBytes, mimeTypeSchema, readArchive, toBase64 } from './archives';
import { BranchError, Json, idSchema } from './model';
import { GoogleClient } from './google';
import { SectionedState } from './sectionedState';
import { ScopedCache } from './cache';
import { cachedDocument } from './cachedDocuments';

export const attachmentSchema = z.object({ name: z.string().min(1).max(180), mimeType: mimeTypeSchema, base64: z.string().max(2 * 1024 * 1024).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/) }).strict();
export type Attachment = z.infer<typeof attachmentSchema>;
export const uploadOptionsSchema = z.object({ preserveOriginal: z.boolean().optional() }).strict();
export type UploadOptions = z.infer<typeof uploadOptionsSchema>;
export const imageEntrySchema = assetSchema.extend({ id: idSchema, name: z.string().min(1).max(180) }).strict();
const committedSchema = z.object({ revision: idSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/), operationId: idSchema, entries: z.array(imageEntrySchema).max(10_000) }).strict();
const claimSchema = z.object({ operationId: idSchema, baseRevision: idSchema, startedAt: z.string().datetime(), entries: z.array(imageEntrySchema).max(10_000), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const historySchema = committedSchema.omit({ entries: true });
export const uploadCoordinationSchema = z.object({ format: z.literal(2), committed: committedSchema, previous: committedSchema.nullable(), claim: claimSchema.nullable(),
  history: z.array(historySchema).max(10_000).default([]), cleanup: z.object({ operationId: idSchema, revisions: z.array(idSchema).max(10_000) }).strict().nullable().default(null) }).strict();
export type UploadReceipt = { appId: string; operationId: string; phase: 'prepared' | 'claimed' | 'uploading' | 'verified' | 'published'; session?: string; revision?: string };
export interface UploadJournal { read(): Promise<UploadReceipt | null>; write(receipt: UploadReceipt): Promise<void>; clear(): Promise<void>;
  readArchive?(operationId: string): Promise<Uint8Array | null>; writeArchive?(operationId: string, bytes: Uint8Array): Promise<void> }
export interface AttachmentCache { get(revision: string, sha256: string): Promise<Uint8Array | null>; put(revision: string, sha256: string, bytes: Uint8Array): Promise<void> }
export class ArchiveAttachments {
  private cached: { revision: string; sha256: string; archive: ReturnType<typeof readArchive> } | null = null;
  constructor(readonly google: GoogleClient, readonly fileId: string, readonly state: SectionedState, readonly journal: UploadJournal,
    readonly newId: () => string, readonly confirm: (bytes: number) => Promise<boolean>, readonly now: () => Date = () => new Date(), readonly cache?: AttachmentCache, readonly retainReceipt = false, readonly filesCache?: ScopedCache) {}
  private async coordination(viewing = false) {
    const scope = this.filesCache?.cache.scope({ ...this.filesCache.identity, document: this.state.documentId });
    const current = viewing ? await cachedDocument(this.google,this.state.documentId,scope,'upload-catalogue-v4',() => this.state.readSystem('uploads')) : await this.state.readSystem('uploads');
    const parsed = uploadCoordinationSchema.safeParse(current.value);
    if (!parsed.success) throw new BranchError('INVALID_DATA', 'The upload registry is missing or malformed.');
    const value = parsed.data;
    if (new Set(value.history.map(entry => entry.revision)).size !== value.history.length || value.cleanup && (new Set(value.cleanup.revisions).size !== value.cleanup.revisions.length || value.cleanup.revisions.some(id => !value.history.some(entry => entry.revision === id) || id === value.committed.revision || id === value.previous?.revision || id === value.claim?.baseRevision))) throw new BranchError('INVALID_DATA', 'Invalid archive cleanup history.');
    for (const archive of [value.committed, value.previous, value.claim].filter(Boolean)) {
      if (new Set(archive!.entries.map(entry => entry.id)).size !== archive!.entries.length
        || new Set(archive!.entries.map(entry => entry.path)).size !== archive!.entries.length
        || archive!.entries.some(entry => entry.path !== `attachments/${entry.id}`)) throw new BranchError('INVALID_DATA', 'The attachment catalogue has invalid or duplicate identities.');
    }
    return { ...current, value };
  }
  private async committed(archive: z.infer<typeof committedSchema>) {
    if (this.cached?.revision === archive.revision && this.cached.sha256 === archive.sha256) {
      if (this.cached.archive.catalogue.operationId !== archive.operationId || JSON.stringify(this.cached.archive.catalogue.entries) !== JSON.stringify(archive.entries.map(({ id: _id, name: _name, ...entry }) => entry))) throw new BranchError('INTEGRITY', 'The committed attachment catalogue changed without a new archive.');
      return this.cached.archive;
    }
    let bytes = await this.cache?.get(archive.revision, archive.sha256).catch(() => null);
    if (bytes && hashBytes(bytes) !== archive.sha256) bytes = null;
    bytes ??= await this.google.downloadBinary(this.fileId, archive.revision);
    if (hashBytes(bytes) !== archive.sha256) throw new BranchError('INTEGRITY', 'The committed attachment archive failed verification.');
    const decoded = readArchive(bytes, { kind: 'images', appId: this.state.appId });
    if (decoded.catalogue.operationId !== archive.operationId || JSON.stringify(decoded.catalogue.entries) !== JSON.stringify(archive.entries.map(({ id: _id, name: _name, ...entry }) => entry))) throw new BranchError('INTEGRITY', 'The committed attachment catalogue differs from shared state.');
    if (!this.filesCache) this.cached = { revision: archive.revision, sha256: archive.sha256, archive: decoded };
    await this.cache?.put(archive.revision, archive.sha256, bytes).catch(() => {});
    return decoded;
  }
  async list() { return (await this.coordination(true)).value.committed.entries.map(({ id, name }) => ({ id, name })); }
  async read(id: string): Promise<Attachment> {
    const epoch = this.filesCache?.cache.epoch;
    idSchema.parse(id);
    const { value } = await this.coordination(true);
    const entry = value.committed.entries.find(entry => entry.id === id);
    if (!entry) throw new BranchError('NOT_FOUND', 'This attachment is not in the committed catalogue.');
    const load = async () => (await this.committed(value.committed)).contents.get(entry.path)!;
    const bytes = this.filesCache ? await this.filesCache.load(`file:${id}:${entry.sha256}:${entry.mimeType}:${entry.size}`,load,entry.sha256,epoch) : await load();
    return { name: entry.name, mimeType: entry.mimeType, base64: toBase64(bytes) };
  }
  async write(file: Attachment) { return (await this.writeMany([file]))[0]; }
  async writeMany(input: Attachment[]) {
    const files = z.array(attachmentSchema).min(1).max(100).parse(input);
    if (await this.journal.read()) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'A local upload receipt needs explicit readback and review.');
    const current = await this.coordination();
    if (current.value.claim || current.value.cleanup) throw new BranchError('BUSY', 'Another upload or archive cleanup has an unresolved claim. It is not queued.');
    const archive = await this.committed(current.value.committed);
    const contents = new Map(archive.contents), entries = [...current.value.committed.entries];
    const uploaded = files.map(file => {
      const id = idSchema.parse(this.newId()), bytes = fromBase64(file.base64), path = `attachments/${id}`;
      if (contents.has(path)) throw new BranchError('INTEGRITY', 'An attachment ID was reused.');
      const entry = { id, name: file.name, path, sha256: hashBytes(bytes), size: bytes.length, mimeType: file.mimeType };
      contents.set(path, bytes); entries.push(entry); return { id, name: file.name };
    });
    const operationId = idSchema.parse(this.newId());
    const zip = buildArchive({ format: 2, appId: this.state.appId, kind: 'images', operationId, entries: entries.map(({ id: _id, name: _name, ...entry }) => entry) }, contents);
    if (zip.length > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'The replacement archive exceeds 50 MiB.');
    if (zip.length > LARGE_UPLOAD && !await this.confirm(zip.length)) throw new BranchError('UPLOAD_CANCELLED', 'The archive upload was cancelled before any mutation.');
    let receipt: UploadReceipt = { appId: this.state.appId, operationId, phase: 'prepared' };
    await this.journal.write(receipt);
    await this.journal.writeArchive?.(operationId, zip);
    const claim = { operationId, baseRevision: current.value.committed.revision, startedAt: this.now().toISOString(), entries, sha256: hashBytes(zip) };
    await this.state.saveSystem('uploads', { ...current.value, claim } as Json, current.revision);
    receipt = { ...receipt, phase: 'claimed' }; await this.journal.write(receipt);
    const saved = await this.google.uploadBinary(this.fileId, zip, { pinned: true, onSession: async session => { receipt = { ...receipt, phase: 'uploading', session }; await this.journal.write(receipt); } });
    const revision = saved.headRevisionId!;
    receipt = { ...receipt, phase: 'verified', revision }; await this.journal.write(receipt);
    const completed = { revision, sha256: claim.sha256, operationId, entries };
    await this.committed(completed);
    const observed = await this.coordination();
    if (observed.value.claim?.operationId !== operationId || observed.value.committed.revision !== claim.baseRevision) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'The upload claim changed. Review the observed state before completing it.');
    await this.state.saveSystem('uploads', this.completedValue(observed.value, completed) as Json, observed.revision);
    const readback = await this.coordination();
    if (readback.value.committed.operationId !== operationId || readback.value.claim) throw new BranchError('UNCERTAIN_WRITE', 'The archive publication was not confirmed by readback.');
    if (this.retainReceipt) await this.journal.write({ ...receipt, phase: 'published' }); else await this.journal.clear();
    return uploaded;
  }
  async inspectRecovery() {
    const [receipt, observed, head] = await Promise.all([this.journal.read(), this.coordination(), this.google.metadata(this.fileId)]);
    return { receipt, coordination: observed.value, stateRevision: observed.revision, headRevision: head.headRevisionId };
  }
  private completedValue(current: z.infer<typeof uploadCoordinationSchema>, completed: z.infer<typeof committedSchema>) {
    const expired = current.previous;
    const history = [...current.history];
    if (expired && !history.some(entry => entry.revision === expired.revision)) {
      const { entries: _entries, ...recognized } = expired; history.push(recognized);
    }
    return { ...current, committed: completed, previous: current.committed, claim: null, history };
  }
  // Explicit maintenance deletes only completed revisions recognized in shared
  // history. Manual revisions and current/previous/unresolved uploads are kept.
  async cleanupHistory() {
    if (await this.journal.read()) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Review the upload receipt before cleanup.');
    const observed = await this.coordination();
    if (observed.value.claim || observed.value.cleanup) throw new BranchError('BUSY', 'Resolve the current archive operation before cleanup.');
    const retained = new Set([observed.value.committed.revision, observed.value.previous?.revision]);
    const history = observed.value.history.filter(entry => !retained.has(entry.revision));
    if (!history.length) return 0;
    const present = new Set((await this.google.revisions(this.fileId)).map(entry => entry.id));
    for (const entry of history.filter(entry => present.has(entry.revision))) {
      const bytes = await this.google.downloadBinary(this.fileId, entry.revision);
      if (hashBytes(bytes) !== entry.sha256 || readArchive(bytes, { appId: this.state.appId, kind: 'images' }).catalogue.operationId !== entry.operationId) throw new BranchError('INTEGRITY', 'Cleanup history differs from its recognized archive.');
    }
    const cleanup = { operationId: idSchema.parse(this.newId()), revisions: history.map(entry => entry.revision) };
    await this.state.saveSystem('uploads', { ...observed.value, cleanup } as Json, observed.revision);
    for (const entry of history) if (present.has(entry.revision)) await this.google.deleteRevision(this.fileId, entry.revision);
    await this.reviewCleanup(cleanup.operationId, 'complete'); return history.length;
  }
  async reviewCleanup(operationId: string, action: 'complete' | 'cancel') {
    const observed = await this.coordination(), cleanup = observed.value.cleanup;
    if (cleanup?.operationId !== operationId) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'The matching cleanup claim was not observed.');
    const present = new Set((await this.google.revisions(this.fileId)).map(entry => entry.id));
    if (action === 'complete' && cleanup.revisions.some(id => present.has(id))) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Some revisions are still present. Cancel after review before explicitly starting another cleanup; no deletion is repeated.');
    await this.state.saveSystem('uploads', { ...observed.value, cleanup: null, history: observed.value.history.filter(entry => present.has(entry.revision)) } as Json, observed.revision);
  }
  // Explicit owner/participant review supplies the exact operation and revision;
  // neither a fresh invocation nor a late completion may steal another claim.
  async recover(operationId: string, action: 'complete' | 'cancel', revision?: string) {
    const observed = await this.coordination();
    if (!observed.value.claim) {
      if (observed.value.committed.operationId !== operationId) {
        const receipt = await this.journal.read();
        if (action !== 'cancel' || receipt?.operationId !== operationId || receipt.appId !== this.state.appId) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'No matching completed operation was observed.');
      }
      await this.committed(observed.value.committed); await this.journal.clear(); return;
    }
    const claim = observed.value.claim;
    if (claim.operationId !== operationId) throw new BranchError('BUSY', 'The observed claim belongs to another upload.');
    await this.committed(observed.value.committed);
    if (action === 'cancel') {
      await this.state.saveSystem('uploads', { ...observed.value, claim: null } as Json, observed.revision);
    } else {
      if (!revision) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Select the verified binary revision to complete the operation.');
      const completed = { revision, sha256: claim.sha256, operationId, entries: claim.entries };
      await this.committed(completed);
      await this.state.saveSystem('uploads', this.completedValue(observed.value, completed) as Json, observed.revision);
    }
    await this.journal.clear();
  }
  async resume(operationId: string) {
    const receipt = await this.journal.read(), observed = await this.coordination();
    if (receipt?.operationId !== operationId || receipt.appId !== this.state.appId || !receipt.session || observed.value.claim?.operationId !== operationId) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Resume needs the matching local receipt, shared claim, and original upload session.');
    const bytes = await this.journal.readArchive?.(operationId);
    if (!bytes || hashBytes(bytes) !== observed.value.claim.sha256) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'The original local archive is unavailable. Read back the uploaded revision or explicitly cancel; no new session is started.');
    const archive = readArchive(bytes, { kind: 'images', appId: this.state.appId });
    if (archive.catalogue.operationId !== operationId) throw new BranchError('INTEGRITY', 'The local archive belongs to another operation.');
    const file = await this.google.uploadBinary(this.fileId, bytes, { session: receipt.session, pinned: true });
    await this.journal.write({ ...receipt, phase: 'verified', revision: file.headRevisionId });
    await this.recover(operationId, 'complete', file.headRevisionId);
  }
}
