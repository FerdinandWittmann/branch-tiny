import { BranchError, Json, StateRead, hash } from './model';
import { DocumentState } from './state';
import { SectionedState, StateOperation, mergeSections, operationKey, recordsState, statePatchSchema } from './sectionedState';
import type { MutationJournal, MutationReceipt } from './runtime';

// `ms` is how long a confirmed save took on this device, from request to receipt.
export type StateOperationNotice = { status: 'saved' | 'failed' | 'checking'; message: string; recovered?: boolean; code?: string; ms?: number };
type Store = Pick<DocumentState, 'read' | 'save'> & Partial<Pick<SectionedState, 'patch'>>;
const id = () => hash(`${Date.now()}:${Math.random()}:${Math.random()}`).slice(0, 32);
// A rejected HTTP request or a local preflight failure cannot have committed.
const rejected = (error: unknown) => error instanceof BranchError && !['UNCERTAIN_WRITE', 'UNCERTAIN_RESPONSE', 'SAVE_PENDING'].includes(error.code);
const comparable = (data: Json): string => JSON.stringify(data, function(key, value) {
  if (['__pocketSchedules', '__branchUploads'].includes(key)) return undefined;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value;
});

// One marker per device/app actor. Other devices and scheduled functions preserve
// it. The actor never replaces its marker until its own pending operation settles.
// This bounds storage by devices rather than number of saves, without losing the
// proof for a device that was offline while other devices continued writing.
export class StateOperations {
  private busy = false;
  private recovery?: Promise<{ status: 'saved' | 'failed'; current: StateRead } | null>;
  private actorId = id();
  private actorRead?: Promise<string>;
  private refreshing?: Promise<StateRead>;
  private lastNotice = '';
  // `onSaved` receives the state a confirmed save started from and the state it produced.
  constructor(private state: Store, private journal?: MutationJournal, private onNotice?: (notice: StateOperationNotice) => void,
    private onSaved?: (change: { before: Json; after: Json }) => void) {}
  private notice(notice: StateOperationNotice) {
    const key = JSON.stringify(notice);
    if (key !== this.lastNotice) { this.lastNotice = key; this.onNotice?.(notice); }
  }
  private async clear() { await this.journal?.clear(); }
  // The durable actor ID never changes for a device and app; read it once.
  private actor(): Promise<string> {
    if (!this.journal?.actor) return Promise.resolve(this.actorId);
    return this.actorRead ??= this.journal.actor().catch(error => { this.actorRead = undefined; throw error; });
  }
  async read(): Promise<StateRead> {
    if (!this.busy) await this.resolve();
    return this.state.read();
  }
  // Polling read. The device cache answers after one metadata request while the
  // document is unchanged. Callers that ask at the same moment share the work.
  refresh(): Promise<StateRead> {
    return this.refreshing ??= this.read().finally(() => { this.refreshing = undefined; });
  }
  private resolve(locked = false) {
    if (!this.recovery) this.recovery = (locked || !this.journal?.exclusive ? this.reconcile() : this.journal.exclusive(() => this.reconcile())).finally(() => { this.recovery = undefined; });
    return this.recovery;
  }
  private async reconcile(): Promise<{ status: 'saved' | 'failed'; current: StateRead } | null> {
    const receipt = await this.journal?.read();
    if (!receipt) return null;
    if (receipt.phase === 'prepared') { await this.clear(); this.notice({ status: 'failed', message: 'The previous save stopped before it was sent. You can continue.', recovered: true }); return null; }
    this.notice({ status: 'checking', message: 'Checking the result of the previous save…', recovered: true });
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = this.state instanceof SectionedState ? await this.state.document.read() : null;
        const current = snapshot ? { data: recordsState(snapshot.records).data, revision: snapshot.revision } : await this.state.read();
        const operation = receipt.operationId && receipt.actorId ? { actorId: receipt.actorId, operationId: receipt.operationId, proposalHash: receipt.draftHash } : null;
        const marker = operation && snapshot ? snapshot.records.find(r => r.key === operationKey(operation.actorId))?.value as Record<string, Json> | undefined : undefined;
        if (marker?.operationId === operation?.operationId && marker?.proposalHash === receipt.draftHash) {
          const status = marker.status === 'committed' ? 'saved' : marker.status === 'cancelled' ? 'failed' : null;
          if (!status) throw new BranchError('SAVE_PENDING', 'The previous save record could not be verified.');
          await this.clear();
          this.notice({ status, message: status === 'saved' ? 'Your previous change was saved.' : 'The previous change was not saved. You can continue.', recovered: true });
          return { status, current };
        }
        // Upgrade old receipts automatically. No old proposal is ever replayed.
        // A matching value is already reflected in shared state; a different
        // revision fences a late request that still requires the old revision.
        if (!operation) {
          const proposal = receipt.draft as { data?: Json } | undefined;
          if (proposal?.data !== undefined && comparable(proposal.data) === comparable(current.data)) {
            await this.clear(); this.notice({ status: 'saved', message: 'The earlier change is already reflected in shared data.', recovered: true });
            return { status: 'saved', current };
          }
          if (current.revision !== receipt.revision) {
            await this.clear(); this.notice({ status: 'failed', message: 'The earlier proposal is not the current shared data. You can continue.', recovered: true });
            return { status: 'failed', current };
          }
        }
        try {
          if (this.state instanceof SectionedState) {
            // A conditional cancellation changes the revision without changing
            // app data. Either the original write wins and is observed next,
            // or this fence wins and the original write can no longer commit.
            await this.state.cancelOperation(operation ?? { actorId: id(), operationId: id(), proposalHash: receipt.draftHash }, current.revision);
          } else {
            // Legacy documents always perform a conditional whole-text write.
            // This writes the observed value, never the unresolved proposal.
            await this.state.save(current.data, current.revision);
          }
          await this.clear();
          this.notice({ status: 'failed', message: 'The change was not saved. You can continue.', recovered: true });
          return { status: 'failed', current: await this.state.read() };
        } catch (error) {
          if (error instanceof BranchError && ['CONFLICT', 'UNCERTAIN_WRITE'].includes(error.code)) continue;
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof BranchError && error.code === 'SAVE_PENDING') throw error;
      // Read failures cannot prove whether a sent write committed. Keep only
      // this operation for automatic readback, never an offline write queue.
    }
    this.notice({ status: 'checking', message: 'Still checking the save. It will resolve automatically when Google can be reached.', recovered: true });
    throw new BranchError('SAVE_PENDING', 'Still checking whether Google saved this change. Branch will check automatically; no review or unlock is needed.');
  }
  async patch(input: unknown, revision: string) {
    const patch = statePatchSchema.parse(input);
    const current = this.state instanceof SectionedState ? await this.state.at(revision) : await this.read();
    if (current.revision !== revision) throw new BranchError('CONFLICT', 'Shared data changed.');
    if (!current.data || typeof current.data !== 'object' || Array.isArray(current.data)) throw new BranchError('INVALID_DATA', 'Partial updates require object state.');
    const data = { ...current.data, ...patch.set }; patch.remove.forEach(key => { delete data[key]; });
    return this.save(data, revision, { merge: true });
  }
  // `merge`: a value-based save that Google rejects is merged by top-level field
  // with what someone else wrote. Update intents must not use it: they are
  // applied again as functions, which also covers values computed from other fields.
  async save(data: Json, revision: string, options: { merge?: boolean } = {}): Promise<StateRead> {
    if (this.busy) throw new BranchError('BUSY', 'Another save is still in progress.');
    this.busy = true;
    try {
      const work = () => options.merge ? this.saveMerging(data, revision) : this.saveLocked(data, revision);
      return await (this.journal?.exclusive ? this.journal.exclusive(work) : work());
    } finally { this.busy = false; }
  }
  private async saveMerging(data: Json, revision: string): Promise<StateRead> {
    const state = this.state;
    // What the caller started from, when the local copy still has that revision.
    const base = state instanceof SectionedState ? await state.recall(revision) : undefined;
    try { return await this.saveLocked(data, revision); }
    catch (error) {
      if (!base || !(state instanceof SectionedState) || !(error instanceof BranchError) || error.code !== 'CONFLICT') throw error;
      // The revision rejection wrote nothing. Each attempt is a new operation with its own marker.
      let rejection = error;
      for (let attempt = 0; attempt < 2; attempt++) {
        const latest = await state.read(), merged = mergeSections(base.data, data, latest.data);
        if (merged === undefined) throw rejection;
        try { return await this.saveLocked(merged, latest.revision); }
        catch (again) { if (!(again instanceof BranchError) || again.code !== 'CONFLICT') throw again; rejection = again; }
      }
      throw rejection;
    }
  }
  private async saveLocked(data: Json, revision: string): Promise<StateRead> {
    let sent = false;
    const started = Date.now();
    await this.resolve(true);
    const operation: StateOperation = { actorId: await this.actor(), operationId: id(), proposalHash: hash(JSON.stringify({ data, revision })) };
    // One local write per save, immediately before the request. Nothing can
    // reach Google earlier, so an earlier record would have nothing to recover.
    // Sectioned state is resolved through its marker and needs no copy of the proposal.
    const receipt: MutationReceipt = { ...(this.state instanceof SectionedState ? operation : { draft: { data, revision } }), revision, draftHash: operation.proposalHash, method: 'state.save', startedAt: new Date().toISOString(), phase: 'sent' };
    const dispatch = async () => { await this.journal?.write(receipt); sent = true; };
    let result: StateRead;
    try {
      if (this.state instanceof SectionedState) result = await this.state.saveOperation(data, revision, operation, dispatch);
      else { await dispatch(); result = await this.state.save(data, revision); }
    } catch (error) {
      if (!sent || rejected(error)) {
        if (sent) await this.clear();
        this.notice({ status: 'failed', message: error instanceof Error ? error.message : 'The change could not be saved. You can continue.', code: error instanceof BranchError ? error.code : undefined });
        throw error;
      }
      if (!this.journal) throw error;
      const resolved = await this.resolve(true);
      if (resolved?.status === 'saved') return resolved.current;
      throw new BranchError('SAVE_FAILED', 'The change was not saved. You can continue.');
    }
    // A cleanup failure cannot turn a confirmed Google write into a failure.
    // Its marker remains available for automatic reconciliation next time.
    try { await this.clear(); } catch { /* confirmed; clean up on the next read */ }
    this.notice({ status: 'saved', message: 'Saved', ms: Date.now() - started });
    if (this.onSaved && this.state instanceof SectionedState) {
      // Reporting can never fail or delay the result of a confirmed save.
      try { const base = await this.state.recall(revision); if (base) this.onSaved({ before: base.data, after: result.data }); } catch { /* Only a notification is missed. */ }
    }
    return result;
  }
}
