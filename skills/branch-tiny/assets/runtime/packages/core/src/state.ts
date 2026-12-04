import { GoogleClient } from './google';
import { Json, BranchError, StateRead, STATE_LIMIT, parseJson, serializeState, stateSchema } from './model';
import { ScopedCache } from './cache';
import { cachedDocument, clearDenied, isOffline } from './cachedDocuments';

type Element = { endIndex?: number; paragraph?: { elements?: { textRun?: { content: string }; [key: string]: unknown }[] }; sectionBreak?: unknown };
type Doc = { revisionId?: string; body?: { content: Element[] }; tabs?: { childTabs?: unknown[]; documentTab?: { body?: { content: Element[] } }; tabProperties?: { tabId: string } }[] };
export function decodeDocument(doc: Doc, requireRevision = true) {
  if (doc.tabs && (doc.tabs.length !== 1 || doc.tabs[0].childTabs?.length)) throw new BranchError('INVALID_DATA', 'The state document must contain exactly one plain-text tab.');
  const content = doc.tabs?.[0].documentTab?.body?.content ?? doc.body?.content;
  if (!content?.length || (requireRevision && !doc.revisionId)) throw new BranchError('ACCESS_DENIED', 'State needs edit access and a readable document revision.');
  let text = '';
  for (const block of content) {
    if (block.sectionBreak) continue;
    if (!block.paragraph) throw new BranchError('INVALID_DATA', 'The state document contains non-text content. It has not been changed.');
    for (const element of block.paragraph.elements ?? []) {
      if (!element.textRun) throw new BranchError('INVALID_DATA', 'The state document contains non-text content.');
      text += element.textRun.content;
    }
  }
  const endIndex = content.at(-1)?.endIndex;
  if (!endIndex || endIndex < 2) throw new BranchError('INVALID_DATA', 'The state document has an invalid body.');
  return { text, revision: doc.revisionId ?? '', endIndex: endIndex - 1, tabId: doc.tabs?.[0].tabProperties?.tabId };
}
export class DocumentState {
  offline = false;
  private legacyInitialView = true;
  constructor(private google: GoogleClient, readonly documentId: string, readonly cache?: ScopedCache) {}
  private async raw() { return decodeDocument(await this.google.request<Doc>(`/docs/v1/documents/${encodeURIComponent(this.documentId)}?includeTabsContent=true`)); }
  async read(): Promise<StateRead> {
    try { return await this.readFresh(); }
    catch (error) {
      await clearDenied(this.cache,error);
      const cached = isOffline(error) ? await this.cache?.json<{state:StateRead}>('state-v4') : null;
      if (!cached) throw error;
      this.offline = true; return { data: stateSchema.parse({format:1,data:cached.state.data}).data, revision: cached.state.revision };
    }
  }
  async view(): Promise<StateRead> {
    if (this.legacyInitialView) { this.legacyInitialView = false; const cached = await this.cache?.json<{state:StateRead}>('state-v4'); if (cached) return {data:stateSchema.parse({format:1,data:cached.state.data}).data,revision:cached.state.revision}; }
    return this.read();
  }
  async readFresh(): Promise<StateRead> {
    const epoch = this.cache?.cache.epoch;
    const state = await cachedDocument(this.google,this.documentId,this.cache,'legacy-state-read-v4',() => this.readOnline(),false,false);
    this.offline = false; await this.cache?.putJson('state-v4',{state,units:0},epoch); return state;
  }
  private async readOnline(): Promise<StateRead> {
    const doc = await this.raw();
    const parsed = stateSchema.safeParse(parseJson(doc.text, STATE_LIMIT));
    if (!parsed.success) throw new BranchError('INVALID_DATA', 'Shared state has an invalid format. It has not been changed.');
    return { data: parsed.data.data, revision: doc.revision };
  }
  async save(data: Json, revision: string): Promise<StateRead> {
    return this.write(data, revision, false);
  }
  // Trusted scheduler only; never exposed to generated apps through the bridge.
  async saveScheduled(data: Json, revision: string): Promise<StateRead> { return this.write(data, revision, true); }
  private async write(data: Json, revision: string, scheduled: boolean): Promise<StateRead> {
    const epoch = this.cache?.cache.epoch;
    serializeState(data);
    const current = await this.raw();
    // A preflight catches common conflicts; Google's requiredRevisionId closes the race after this read.
    if (current.revision !== revision) throw new BranchError('CONFLICT', 'Shared data changed. Review the latest state before saving your draft.');
    // Refuse to overwrite malformed documents even when a caller supplied their revision.
    const existing = stateSchema.parse(parseJson(current.text, STATE_LIMIT)).data;
    if (!scheduled) {
      const ledger = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing.__pocketSchedules : undefined;
      if (ledger !== undefined) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BranchError('INVALID_DATA', 'Apps with schedules must keep object state.');
        data = { ...data, __pocketSchedules: ledger };
      } else if (data && typeof data === 'object' && !Array.isArray(data) && '__pocketSchedules' in data) {
        throw new BranchError('INVALID_DATA', '__pocketSchedules is managed by the runner.');
      }
    }
    const text = serializeState(data);
    const requests: unknown[] = [];
    const tab = current.tabId ? { tabId: current.tabId } : {};
    if (current.endIndex > 1) requests.push({ deleteContentRange: { range: { startIndex: 1, endIndex: current.endIndex, ...tab } } });
    requests.push({ insertText: { location: { index: 1, ...tab }, text } });
    const response = await this.google.json<{ writeControl?: { requiredRevisionId?: unknown } } | null | undefined>(`/docs/v1/documents/${encodeURIComponent(this.documentId)}:batchUpdate`, 'POST', { writeControl: { requiredRevisionId: revision }, requests });
    const next = response?.writeControl?.requiredRevisionId;
    if (typeof next !== 'string' || !next || next.length > 1000) throw new BranchError('UNCERTAIN_WRITE', 'The save completed without a valid revision receipt. Refresh before making another change.');
    this.offline = false;
    await this.cache?.cache.remove(this.cache.identity,'legacy-state-read-v4');
    const state = { data, revision: next }; await this.cache?.putJson('state-v4',{state,units:0},epoch); return state;
  }
}
