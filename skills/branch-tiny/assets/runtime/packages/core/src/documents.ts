import { z } from 'zod';
import { GoogleClient } from './google';
import { BranchError, Json, hash, jsonSchema, idSchema } from './model';
import { decodeDocument } from './state';
import type { DocumentStore, StoredDocument } from './documentStore';

export const DOCUMENT_LIMIT = 900_000;
export const DOCUMENT_WARNING = 720_000;
const headerSchema = z.object({ format: z.literal(2), kind: z.enum(['source', 'state']), appId: idSchema }).strict();
export type DocumentHeader = z.infer<typeof headerSchema>;
export type DocumentRecord = { key: string; value: Json };
const recordSchema = z.object({ key: z.string().min(1).max(1000), value: jsonSchema }).strict();
const end = JSON.stringify({ end: 'branch' });
// Google strips BMP private-use characters from insertText. Escape them inside
// JSON strings so fonts/icons and arbitrary state retain their original values.
const recordText = (record: DocumentRecord) => JSON.stringify(record).replace(/[\uE000-\uF8FF]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
export function documentSize(text: string) {
  if (text.length > DOCUMENT_LIMIT) throw new BranchError('TOO_LARGE', 'The document exceeds 900,000 UTF-16 units. Reduce source/data before saving.');
  return { units: text.length, warning: text.length >= DOCUMENT_WARNING };
}
export function encodeRecords(header: DocumentHeader, records: DocumentRecord[]) {
  headerSchema.parse(header);
  const seen = new Set<string>();
  for (const record of records) {
    recordSchema.parse(record);
    if (seen.has(record.key)) throw new BranchError('INVALID_DATA', 'Duplicate document section.');
    seen.add(record.key);
  }
  const text = [JSON.stringify(header), ...records.map(recordText), end].join('\n') + '\n';
  // Inserting text leaves Google Docs' mandatory final paragraph newline.
  documentSize(text + '\n'); return text;
}
export function decodeRecords(text: string, expected?: Pick<DocumentHeader, 'kind' | 'appId'>) {
  documentSize(text);
  const lines = text.replace(/\n{1,2}$/, '').split('\n');
  try {
    const header = headerSchema.parse(JSON.parse(lines.shift() ?? ''));
    if (lines.pop() !== end || (expected && (header.kind !== expected.kind || header.appId !== expected.appId))) throw new Error();
    const records = lines.map(line => {
      const record = recordSchema.parse(JSON.parse(line));
      // The writer computes new ranges from canonical records. Reject altered wrappers
      // rather than risk indexing a later section incorrectly.
      if (recordText(record) !== line) throw new Error();
      return record;
    });
    if (new Set(records.map(r => r.key)).size !== records.length) throw new Error();
    // Google Docs indices count UTF-16 code units, including record newlines.
    let index = 1 + JSON.stringify(JSON.parse(text.split('\n')[0])).length + 1;
    if (text.split('\n')[0] !== JSON.stringify(header)) throw new Error();
    const ranges = new Map<string, { start: number; end: number; text: string }>();
    records.forEach((record, i) => { const line = lines[i] + '\n'; ranges.set(record.key, { start: index, end: index + line.length, text: line }); index += line.length; });
    return { header, records, ranges, footerIndex: index };
  } catch { throw new BranchError('INVALID_DATA', 'The sectioned document is malformed, incomplete, duplicated, or belongs to another app. It has not been changed.'); }
}
type NamedRange = { namedRangeId?: string; ranges?: { startIndex?: number; endIndex?: number; tabId?: string }[] };
type NamedRanges = Record<string, { namedRanges?: NamedRange[] }>;
type GoogleDocument = Parameters<typeof decodeDocument>[0] & { namedRanges?: NamedRanges; tabs?: (NonNullable<Parameters<typeof decodeDocument>[0]['tabs']>[number] & { documentTab?: { body?: { content: any[] }; namedRanges?: NamedRanges } })[] };
// `derived`: computed from our own accepted write instead of read from Google.
// `ranged`: the named ranges are known to match the text.
export type RecordSnapshot = ReturnType<typeof decodeRecords> & { revision: string; tabId?: string; namedRanges: NamedRanges; derived?: boolean; ranged?: boolean };
const rangeName = (key: string) => `branch-${hash(key)}`;
export function recordRangeRequests(text: string, tabId?: string) {
  return [...decodeRecords(text).ranges].map(([key, range]) => ({ createNamedRange: { name: rangeName(key), range: { startIndex: range.start, endIndex: range.end - 1, ...(tabId ? { tabId } : {}) } } }));
}

export class SectionedDocument {
  // Local copy of the document at one revision: the last read, our own accepted
  // write, or the copy an earlier session stored. A write guarded by that
  // revision cannot apply to any other content, so it needs no read of its own.
  // The copy is a cache and is dropped whenever a write returns no revision receipt.
  private mirror?: RecordSnapshot;
  // Recent copies by revision. A rejected save is merged by section against the one it started from.
  private recent: RecordSnapshot[] = [];
  private restored = false;
  private restoring?: Promise<unknown>;
  private persisting: Promise<void> = Promise.resolve();
  constructor(readonly google: GoogleClient, readonly id: string, readonly expected: Pick<DocumentHeader, 'kind' | 'appId'>, private store?: DocumentStore) {}
  get cached(): RecordSnapshot | undefined { return this.mirror; }
  // A recent copy at this revision, including the one an earlier session stored. No request.
  async recall(revision: string): Promise<RecordSnapshot | undefined> {
    if (!this.recent.some(snapshot => snapshot.revision === revision)) await this.restore();
    return this.recent.find(snapshot => snapshot.revision === revision);
  }
  private keep(snapshot: RecordSnapshot) { this.mirror = snapshot; this.recent = [...this.recent.filter(old => old.revision !== snapshot.revision), snapshot].slice(-3); }
  private get path() { return `/docs/v1/documents/${encodeURIComponent(this.id)}?includeTabsContent=true`; }
  private decode(raw: GoogleDocument): RecordSnapshot {
    const doc = decodeDocument(raw, false);
    return { ...decodeRecords(doc.text, this.expected), revision: doc.revision, tabId: doc.tabId, namedRanges: raw.tabs?.[0].documentTab?.namedRanges ?? raw.namedRanges ?? {} };
  }
  private consistent(snapshot: RecordSnapshot) {
    return snapshot.records.every(record => {
      const range = snapshot.ranges.get(record.key)!, tracked = snapshot.namedRanges[rangeName(record.key)]?.namedRanges;
      return tracked?.length === 1 && !!tracked[0].namedRangeId && tracked[0].ranges?.length === 1
        && tracked[0].ranges[0].startIndex === range.start && tracked[0].ranges[0].endIndex === range.end - 1
        && !(snapshot.tabId && tracked[0].ranges[0].tabId && tracked[0].ranges[0].tabId !== snapshot.tabId);
    });
  }
  async read(): Promise<RecordSnapshot> {
    // Always the complete document. A field mask would drop the style data that
    // makes up most of a small read, but it could not be checked against live
    // Google, and a mask that omits a needed field would break every read.
    const epoch = this.store?.epoch?.();
    const raw = await this.google.request<GoogleDocument>(this.path);
    this.mirror = undefined;
    const snapshot = this.decode(raw);
    if (!snapshot.revision) return snapshot;
    snapshot.ranged = this.consistent(snapshot);
    this.keep(snapshot);
    // Only a copy that is ready to write from is stored.
    if (snapshot.ranged) this.persist(snapshot, epoch); else this.forget();
    return snapshot;
  }
  // The local copy when it is at this revision, including the one an earlier
  // session stored; otherwise a fresh read.
  async at(revision: string): Promise<RecordSnapshot> {
    if (this.mirror?.revision !== revision) await this.restore();
    return this.mirror?.revision === revision ? this.mirror : this.read();
  }
  // Loads the copy an earlier session stored, once, unless a newer copy is
  // already here. A write built from it is guarded by its revision like any other.
  private async restore(): Promise<void> {
    if (this.mirror || this.restored || !this.store) return;
    await (this.restoring ??= this.load(this.store).finally(() => { this.restored = true; this.restoring = undefined; }));
  }
  private async load(store: DocumentStore): Promise<RecordSnapshot | undefined> {
    try {
      const stored = await store.load();
      if (!stored) return undefined;
      if (stored.documentId !== this.id || !stored.revision) { await store.clear(); return undefined; }
      // Decoding rejects anything that is not canonical or belongs to another app.
      const decoded = decodeRecords([stored.header, ...stored.lines.map(line => line.text), end].join('\n') + '\n', this.expected);
      if (this.mirror) return undefined;
      const snapshot: RecordSnapshot = { ...decoded, revision: stored.revision, tabId: stored.tabId, namedRanges: {}, derived: stored.derived, ranged: true };
      this.keep(snapshot);
      return snapshot;
    } catch { try { await store.clear(); } catch { /* The store is only a cache. */ } return undefined; }
  }
  // Off the save path, in order, and never able to fail a read or a write.
  private persist(snapshot: RecordSnapshot, epoch?: number) {
    const store = this.store;
    if (!store) return;
    const document: StoredDocument = { documentId: this.id, revision: snapshot.revision, tabId: snapshot.tabId, derived: !!snapshot.derived, header: JSON.stringify(snapshot.header),
      lines: snapshot.records.map(record => ({ key: record.key, text: snapshot.ranges.get(record.key)!.text.slice(0, -1) })) };
    this.persisting = this.persisting.then(() => store.save(document, epoch)).catch(() => {});
  }
  private forget() { const store = this.store; if (store) this.persisting = this.persisting.then(() => store.clear()).catch(() => {}); }
  // Drops the copy in memory and in the store, for one that turned out to be unusable.
  discard() { this.mirror = undefined; this.forget(); }
  // Resolves when the local store has caught up with the copy in memory.
  settled(): Promise<void> { return this.persisting; }
  async initialize(records: DocumentRecord[]) {
    const raw = decodeDocument(await this.google.request<GoogleDocument>(`/docs/v1/documents/${encodeURIComponent(this.id)}?includeTabsContent=true`));
    if (raw.text.trim()) throw new BranchError('INVALID_DATA', 'Initialization requires an empty document.');
    const text = encodeRecords({ format: 2, ...this.expected }, records);
    const requests: unknown[] = [{ insertText: { location: { index: 1, ...(raw.tabId ? { tabId: raw.tabId } : {}) }, text } }];
    requests.push(...recordRangeRequests(text, raw.tabId));
    await this.batch(raw.revision, requests); return this.read();
  }
  async write(records: DocumentRecord[], expectedRevision: string, dispatch?: () => Promise<void>) {
    // Validation and size checks happen before a network mutation.
    encodeRecords({ format: 2, ...this.expected }, records);
    const current = await this.at(expectedRevision);
    if (!current.revision || current.revision !== expectedRevision) throw new BranchError('CONFLICT', 'The document changed. Review the latest data before saving your draft.');
    const incoming = new Map(records.map(r => [r.key, r]));
    const next = [...current.records.filter(r => incoming.has(r.key)).map(r => incoming.get(r.key)!), ...records.filter(r => !current.ranges.has(r.key))];
    const layout = decodeRecords(encodeRecords(current.header, next));
    const changed = new Set<string>();
    const edits: { index: number; requests: unknown[] }[] = [];
    const tab = current.tabId ? { tabId: current.tabId } : {};
    // Ranges read from Google were checked against the text when read. Ranges we
    // created ourselves at these positions are rechecked by the next read.
    if (!current.ranged) throw new BranchError('INVALID_DATA', 'A document section has missing or inconsistent named ranges.');
    for (const old of current.records) {
      const value = incoming.get(old.key);
      if (value && JSON.stringify(value.value) === JSON.stringify(old.value)) continue;
      changed.add(old.key);
      const range = current.ranges.get(old.key)!;
      // Deleting by name needs no range ID from a previous read.
      const requests: unknown[] = [{ deleteNamedRange: { name: rangeName(old.key) } },
        { deleteContentRange: { range: { startIndex: range.start, endIndex: range.end, ...tab } } }];
      if (value) requests.push({ insertText: { location: { index: range.start, ...tab }, text: recordText(value) + '\n' } });
      edits.push({ index: range.start, requests });
    }
    const added = next.filter(r => !current.ranges.has(r.key));
    if (added.length) edits.push({ index: current.footerIndex, requests: [{ insertText: { location: { index: current.footerIndex, ...tab }, text: added.map(r => recordText(r) + '\n').join('') } }] });
    added.forEach(r => changed.add(r.key));
    if (!edits.length) return { ...current, records: next };
    const requests = edits.sort((a, b) => b.index - a.index).flatMap(e => e.requests);
    for (const key of changed) {
      const range = layout.ranges.get(key);
      if (range) requests.push({ createNamedRange: { name: rangeName(key), range: { startIndex: range.start, endIndex: range.end - 1, ...tab } } });
    }
    const epoch = this.store?.epoch?.();
    await dispatch?.();
    let revision: string;
    // Rejected or unconfirmed: the document is no longer known to match the copy.
    try { revision = await this.batch(expectedRevision, requests); } catch (error) { this.mirror = undefined; throw error; }
    const saved: RecordSnapshot = { ...layout, revision, tabId: current.tabId, namedRanges: {}, derived: true, ranged: true };
    this.keep(saved); this.persist(saved, epoch);
    return saved;
  }
  async batch(revision: string, requests: unknown[]) {
    const result = await this.google.json<{ writeControl?: { requiredRevisionId?: unknown } }>(`/docs/v1/documents/${encodeURIComponent(this.id)}:batchUpdate`, 'POST', { writeControl: { requiredRevisionId: revision }, requests });
    const next = result?.writeControl?.requiredRevisionId;
    if (typeof next !== 'string' || !next || next.length > 1000) throw new BranchError('UNCERTAIN_WRITE', 'Google did not return a valid revision receipt. Refresh and review before another write.');
    return next;
  }
}
