import { z } from 'zod';
import { DocumentState } from './state';
import { SectionedDocument, DocumentRecord, RecordSnapshot, encodeRecords, recordRangeRequests } from './documents';
import { cacheDocumentStore } from './documentStore';
import { decodeDocument } from './state';
import { GoogleClient } from './google';
import { BranchError, Json, StateRead, jsonSchema, stateSchema, parseJson, STATE_LIMIT } from './model';
import { ScopedCache } from './cache';
import { cachedDocument, clearDenied, isOffline } from './cachedDocuments';

export type StateOperation = { actorId: string; operationId: string; proposalHash: string };
export const operationKey = (actorId: string) => `system:stateWrite:${actorId}`;

const forbidden = (key: string) => ['__pocketSchedules', '__branchUploads', '__proto__', 'prototype', 'constructor'].includes(key);
export const statePatchSchema = z.object({ set: z.record(jsonSchema).default({}), remove: z.array(z.string()).default([]) }).strict().superRefine((patch, ctx) => {
  const keys = [...Object.keys(patch.set), ...patch.remove];
  if (new Set(keys).size !== keys.length || keys.some(forbidden)) ctx.addIssue({ code: 'custom', message: 'Patch keys overlap or address runner-owned fields.' });
});
export type StatePatch = z.input<typeof statePatchSchema>;
export function stateRecords(data: Json, system: DocumentRecord[] = []): DocumentRecord[] {
  jsonSchema.parse(data);
  return [...(data && typeof data === 'object' && !Array.isArray(data)
    ? [{ key: 'shape', value: 'object' as Json }, ...Object.entries(data).map(([key, value]) => ({ key: `data:${key}`, value }))]
    : [{ key: 'shape', value: 'value' as Json }, { key: 'value', value: data }]), ...system];
}
// Three-way merge by top-level field, for a save Google rejected because someone
// else wrote first. `base` is what the caller started from, `mine` what it wanted
// to save, `theirs` what Google holds now. Fields the caller did not change keep
// their newer value. Returns undefined when a field the caller changed was also
// changed to something else, which is a real conflict. Runner-owned fields are
// never the caller's to change.
export function mergeSections(base: Json, mine: Json, theirs: Json): Json | undefined {
  const fields = (value: Json): value is { [key: string]: Json } => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!fields(base) || !fields(mine) || !fields(theirs)) return undefined;
  const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);
  const merged: { [key: string]: Json } = { ...theirs };
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (['__pocketSchedules', '__branchUploads'].includes(key) || same(base[key], mine[key])) continue;
    if (!same(theirs[key], base[key]) && !same(theirs[key], mine[key])) return undefined;
    if (key in mine) merged[key] = mine[key]; else delete merged[key];
  }
  return merged;
}
export function recordsState(records: DocumentRecord[]) {
  const shape = records.find(r => r.key === 'shape')?.value;
  const system = records.filter(r => r.key.startsWith('system:'));
  if (shape === 'value' && records.length === system.length + 2 && records.some(r => r.key === 'value')) return { data: records.find(r => r.key === 'value')!.value, system };
  if (shape !== 'object' || records.some(r => r.key !== 'shape' && !r.key.startsWith('data:') && !r.key.startsWith('system:'))) throw new BranchError('INVALID_DATA', 'Invalid sectioned state shape.');
  return { data: jsonSchema.parse(Object.fromEntries(records.filter(r => r.key.startsWith('data:')).map(r => [r.key.slice(5), r.value]))), system };
}
export class SectionedState extends DocumentState {
  readonly document: SectionedDocument;
  documentUnits = 0;
  private initialView = true;
  // The device cache keeps the last state, for showing an app at once and for
  // viewing offline, and the copy of the document that saves are built from.
  constructor(google: GoogleClient, documentId: string, readonly appId: string, kind: 'state' = 'state', readonly cache?: ScopedCache) {
    super(google, documentId, cache);
    this.document = new SectionedDocument(google, documentId, { kind, appId }, cache ? cacheDocumentStore(cache, 'state-copy-v1') : undefined);
  }
  async read(): Promise<StateRead> {
    try { return await this.readFresh(); }
    catch (error) {
      await clearDenied(this.cache, error);
      if (isOffline(error)) { const cached = await this.viewSnapshot(); if (cached) { this.offline = true; return cached; } }
      throw error;
    }
  }
  private async viewSnapshot() {
    const cached = await this.cache?.json<{ state: StateRead; units: number }>('state-v4');
    if (!cached || typeof cached.state?.revision !== 'string' || !cached.state.revision) return null;
    this.documentUnits = cached.units;
    return { data: jsonSchema.parse(cached.state.data), revision: cached.state.revision };
  }
  async view(): Promise<StateRead> {
    if (this.initialView) { this.initialView = false; const cached = await this.viewSnapshot(); if (cached) return cached; }
    return this.read();
  }
  // Polling. One Drive metadata request while the document's version is unchanged;
  // the document itself is read only after a change, including our own save.
  async readFresh(): Promise<StateRead> {
    const epoch = this.cache?.cache.epoch;
    const snapshot = await cachedDocument(this.document.google, this.documentId, this.cache, 'state-read-v4', async () => {
      const current = await this.document.read();
      return { state: { data: recordsState(current.records).data, revision: current.revision }, units: encodeRecords(current.header,current.records).length + 1 };
    }, false, false);
    this.documentUnits = snapshot.units;
    this.offline = false;
    await this.cache?.putJson('state-v4',snapshot,epoch);
    return snapshot.state;
  }
  private adopt(current: RecordSnapshot): StateRead {
    this.documentUnits = encodeRecords(current.header, current.records).length + 1;
    if (!current.revision) throw new BranchError('ACCESS_DENIED', 'Shared saves need document edit access.');
    return { data: recordsState(current.records).data, revision: current.revision };
  }
  // The state at this revision without a request when the local copy is at it.
  async at(revision: string): Promise<StateRead> { return this.adopt(await this.document.at(revision)); }
  // The state at a recent revision, if the local copy still has it. No request.
  async recall(revision: string): Promise<StateRead | undefined> {
    const snapshot = await this.document.recall(revision);
    return snapshot ? { data: recordsState(snapshot.records).data, revision } : undefined;
  }
  async initialize(data: Json) { await this.document.initialize(stateRecords(data)); return this.read(); }
  // Migration only: one conditional replacement preserves the legacy value and
  // installs a representation that an already-open API-v1 writer cannot parse.
  async convertLegacy(data: Json, revision: string, system: DocumentRecord[] = []) {
    const records = stateRecords(data, system);
    const text = encodeRecords({ format: 2, ...this.document.expected }, records);
    const raw = decodeDocument(await this.document.google.request<Parameters<typeof decodeDocument>[0]>(`/docs/v1/documents/${encodeURIComponent(this.documentId)}?includeTabsContent=true`));
    if (raw.revision !== revision) throw new BranchError('CONFLICT', 'Legacy data changed after preflight. Read it again before cutover.');
    const existing = stateSchema.parse(parseJson(raw.text, STATE_LIMIT)).data;
    if (JSON.stringify(existing) !== JSON.stringify(data)) throw new BranchError('INTEGRITY', 'Migration must preserve the exact legacy data value.');
    const tab = raw.tabId ? { tabId: raw.tabId } : {};
    const requests: unknown[] = [];
    if (raw.endIndex > 1) requests.push({ deleteContentRange: { range: { startIndex: 1, endIndex: raw.endIndex, ...tab } } });
    requests.push({ insertText: { location: { index: 1, ...tab }, text } }, ...recordRangeRequests(text, raw.tabId));
    await this.document.batch(revision, requests);
    const observed = await this.document.read();
    if (JSON.stringify(observed.records) !== JSON.stringify(records)) throw new BranchError('UNCERTAIN_WRITE', 'Converted data did not match the migration receipt. Review before continuing.');
    return observed;
  }
  async save(data: Json, revision: string) { return this.writeSections(data, revision, false); }
  async saveOperation(data: Json, revision: string, operation: StateOperation, dispatch: () => Promise<void>) {
    return this.writeSections(data, revision, false, operation, dispatch);
  }
  async cancelOperation(operation: StateOperation, revision: string) {
    // The caller has just read this revision; Google rejects the fence if it moved since.
    const current = await this.document.at(revision);
    if (current.revision !== revision) throw new BranchError('CONFLICT', 'State changed while checking a save.');
    const key = operationKey(operation.actorId);
    return this.document.write([...current.records.filter(r => r.key !== key), { key, value: { ...operation, status: 'cancelled' } }], revision);
  }
  async saveScheduled(data: Json, revision: string) { return this.writeSections(data, revision, true); }
  async patch(input: StatePatch, revision: string) {
    const patch = statePatchSchema.parse(input);
    const current = await this.at(revision);
    if (current.revision !== revision) throw new BranchError('CONFLICT', 'Shared data changed. Review before saving.');
    if (!current.data || typeof current.data !== 'object' || Array.isArray(current.data)) throw new BranchError('INVALID_DATA', 'Partial updates require object state.');
    const data = { ...current.data, ...patch.set }; patch.remove.forEach(key => { delete data[key]; });
    return this.save(data, revision);
  }
  private async writeSections(data: Json, revision: string, scheduled: boolean, operation?: StateOperation, dispatch?: () => Promise<void>): Promise<StateRead> {
    const epoch = this.cache?.cache.epoch;
    encodeRecords({ format: 2, ...this.document.expected }, stateRecords(data));
    // The last read fell back to the device cache. Nothing is sent until a read succeeds again.
    if (this.offline) throw new BranchError('OFFLINE', 'Google could not be reached. This change was not sent.');
    // No read when the local copy is at this revision. requiredRevisionId rejects
    // the write if Google's document is at any other revision.
    const current = await this.document.at(revision);
    if (current.revision !== revision) throw new BranchError('CONFLICT', 'Shared data changed. Your draft is preserved.');
    const old = recordsState(current.records);
    if (!scheduled) {
      const ledger = old.data && typeof old.data === 'object' && !Array.isArray(old.data) ? old.data.__pocketSchedules : undefined;
      if (ledger !== undefined) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BranchError('INVALID_DATA', 'Apps with schedules require object state.');
        data = { ...data, __pocketSchedules: ledger };
      } else if (data && typeof data === 'object' && !Array.isArray(data) && '__pocketSchedules' in data) throw new BranchError('INVALID_DATA', 'Schedule history is runner-owned.');
      if (data && typeof data === 'object' && !Array.isArray(data) && '__branchUploads' in data) throw new BranchError('INVALID_DATA', 'Upload coordination is runner-owned.');
    }
    const system = operation ? [...old.system.filter(r => r.key !== operationKey(operation.actorId)),
      { key: operationKey(operation.actorId), value: { ...operation, status: 'committed' } as Json }] : old.system;
    const saved = await this.document.write(stateRecords(data, system), revision, dispatch);
    await this.cache?.cache.remove(this.cache.identity, 'state-read-v4');
    this.documentUnits = encodeRecords(saved.header, saved.records).length + 1;
    this.offline = false;
    const state = { data, revision: saved.revision };
    await this.cache?.putJson('state-v4', { state, units: this.documentUnits },epoch);
    return state;
  }
  // Host-only coordination records never enter generated app state or release source.
  async readSystem(key: string) {
    const current = await this.document.read(); recordsState(current.records);
    return { value: current.records.find(r => r.key === `system:${key}`)?.value ?? null, revision: current.revision };
  }
  async saveSystem(key: string, value: Json, revision: string) {
    if (!/^[a-z][a-zA-Z0-9_-]{0,50}$/.test(key)) throw new BranchError('INVALID_REQUEST', 'Invalid system record.');
    const current = await this.document.at(revision); recordsState(current.records);
    const next = [...current.records.filter(r => r.key !== `system:${key}`), { key: `system:${key}`, value }];
    return this.document.write(next, revision);
  }
}
