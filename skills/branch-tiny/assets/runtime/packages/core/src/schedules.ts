import { z } from 'zod';
import { Bundle, Json, BranchError, ScheduledFunction, StateRead, idSchema, jsonSchema, scheduledFunctionsSchema } from './model';
import { DocumentState } from './state';
import { mergeSections } from './sectionedState';
import { functionNetworkWorkerScript } from './functionNetworkWorker';
import { Connection, ConnectionDecision, approvedConnections, connectionOriginSchema } from './connections';

export const SCHEDULE_KEY = '__pocketSchedules';
const scheduleTag = '<script type="application/json" id="pocket-scheduled-functions">';
// Inert release metadata keeps API-v1 bundles usable by older runners.
export function encodeScheduledFunctions(functions: ScheduledFunction[]) {
  return scheduleTag + JSON.stringify(scheduledFunctionsSchema.parse(functions)).replace(/</g, '\\u003c') + '</script>';
}
export function readScheduledFunctions(bundle: Bundle): ScheduledFunction[] {
  if (!bundle.html.startsWith(scheduleTag)) return [];
  const end = bundle.html.indexOf('</script>', scheduleTag.length);
  if (end < 0) throw new BranchError('INVALID_APP', 'Scheduled function metadata is incomplete.');
  return scheduledFunctionsSchema.parse(JSON.parse(bundle.html.slice(scheduleTag.length, end)));
}
const time = z.number().int().nonnegative().safe();
const attemptSchema = z.object({ attemptId: idSchema, scheduledAt: time, startedAt: time, releaseId: idSchema }).strict();
const historySchema = attemptSchema.extend({ status: z.enum(['completed', 'skipped', 'cancelled']), finishedAt: time }).strict();
const jobSchema = z.object({ startsAt: z.string().datetime(), everyMinutes: z.number().int().positive(), nextAt: time,
  completed: z.number().int().nonnegative(), pending: attemptSchema.nullable(), history: z.array(historySchema).max(50),
}).strict();
const ledgerSchema = z.object({ format: z.literal(1), jobs: z.record(jobSchema) }).strict();
export type ScheduleJob = z.infer<typeof jobSchema>;
export type ScheduleAttempt = z.infer<typeof attemptSchema>;
export type ScheduleContext = { data: Record<string, Json>; scheduledAt: string; now: string; runId: string };
export type FunctionExecutor = (fn: ScheduledFunction, context: ScheduleContext) => Promise<unknown>;
// An intent journal records possibly committed work, never queued writes or automatic retries.
export interface ScheduleJournal {
  get(id: string): Promise<ScheduleAttempt | null>;
  set(id: string, attempt: ScheduleAttempt): Promise<void>;
  clear(id: string): Promise<void>;
}
function objectState(data: Json): Record<string, Json> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BranchError('INVALID_DATA', 'Scheduled functions require object state.');
  return data;
}
export function scheduleLedger(data: Json) {
  const value = objectState(data)[SCHEDULE_KEY];
  if (value === undefined) return { format: 1 as const, jobs: {} as Record<string, ScheduleJob> };
  const result = ledgerSchema.safeParse(value);
  if (!result.success) throw new BranchError('INVALID_DATA', 'The schedule history is invalid. It has not been reset.');
  return result.data;
}
export function scheduleJob(data: Json, fn: ScheduledFunction): ScheduleJob {
  const job = scheduleLedger(data).jobs[fn.id];
  if (job && (job.startsAt !== fn.startsAt || job.everyMinutes !== fn.everyMinutes)) throw new BranchError('SCHEDULE_CHANGED', `Keep the timing of ${fn.id}, or publish a new schedule ID.`);
  return job ?? { startsAt: fn.startsAt, everyMinutes: fn.everyMinutes, nextAt: Date.parse(fn.startsAt), completed: 0, pending: null, history: [] };
}
export function pendingRuns(job: ScheduleJob, now = Date.now()) { return Math.max(0, Math.floor((now - job.nextAt) / (job.everyMinutes * 60000)) + 1); }
function withJob(data: Json, id: string, job: ScheduleJob): Json {
  const ledger = scheduleLedger(data);
  return { ...objectState(data), [SCHEDULE_KEY]: ledgerSchema.parse({ ...ledger, jobs: { ...ledger.jobs, [id]: job } }) };
}
function finish(job: ScheduleJob, attempt: ScheduleAttempt, status: 'completed' | 'skipped' | 'cancelled', now: number): ScheduleJob {
  return { ...job, pending: null, nextAt: status === 'cancelled' ? job.nextAt : attempt.scheduledAt + job.everyMinutes * 60000,
    completed: job.completed + (status === 'completed' ? 1 : 0), history: [...job.history, { ...attempt, status, finishedAt: now }].slice(-50) };
}
export class ScheduleRunner {
  constructor(private state: Pick<DocumentState, 'read' | 'save' | 'saveScheduled'>, private journal: ScheduleJournal, private now = Date.now,
    private newId = () => `run-${Date.now()}-${Math.random().toString(36).slice(2)}`) {}
  async inspect(fn: ScheduledFunction) {
    const current = await this.state.read();
    const job = scheduleJob(current.data, fn);
    let local = await this.journal.get(fn.id);
    if (local && (job.nextAt > local.scheduledAt || job.history.some(h => h.attemptId === local!.attemptId))) {
      await this.journal.clear(fn.id); local = null;
    }
    const missed = pendingRuns(job, this.now());
    const nextAt = fn.catchUp === 'latest' && missed
      ? job.nextAt + (missed - 1) * job.everyMinutes * 60000 : job.nextAt;
    return { current, job, local, nextAt, due: fn.catchUp === 'latest' ? Math.min(1, missed) : missed };
  }
  async runOne(fn: ScheduledFunction, releaseId: string, execute: FunctionExecutor, active = () => true): Promise<'idle' | 'blocked' | 'completed'> {
    const { current, job, local, due } = await this.inspect(fn);
    if (local || job.pending) return 'blocked';
    if (!due || !active()) return 'idle';
    const now = this.now();
    if (now < job.nextAt) return 'idle';
    const scheduledAt = fn.catchUp === 'latest'
      ? job.nextAt + (pendingRuns(job, now) - 1) * job.everyMinutes * 60000
      : job.nextAt;
    const attempt = { attemptId: this.newId(), scheduledAt, startedAt: now, releaseId };
    // Persist intent before any request: a lost claim response must survive host restarts.
    await this.journal.set(fn.id, attempt);
    let claimed: StateRead;
    try {
      if (!active()) { await this.journal.clear(fn.id); return 'idle'; }
      claimed = await this.state.saveScheduled(withJob(current.data, fn.id, { ...job, pending: attempt }), current.revision);
    } catch (error) {
      if (error instanceof BranchError && error.code === 'CONFLICT') { await this.journal.clear(fn.id); return 'idle'; }
      throw error;
    }
    if (!active()) return 'blocked';
    const data = { ...objectState(claimed.data) }; delete data[SCHEDULE_KEY];
    const result = await execute(fn, { data, scheduledAt: new Date(attempt.scheduledAt).toISOString(), now: new Date(this.now()).toISOString(), runId: `${fn.id}:${attempt.scheduledAt}` });
    const patch = objectState(jsonSchema.parse(result));
    if (SCHEDULE_KEY in patch) throw new BranchError('INVALID_RESULT', 'Functions cannot alter the schedule history.');
    if (!active()) return 'blocked';
    // One conditional transaction applies the result AND checks off the occurrence.
    const mine = { ...objectState(claimed.data), ...patch };
    let next: Json = mine, revision = claimed.revision, claim = job;
    for (let rejected = 0; ; rejected++) {
      try { await this.state.saveScheduled(withJob(next, fn.id, finish(claim, attempt, 'completed', this.now())), revision); break; }
      catch (error) {
        // Someone saved while the function ran. A CONFLICT means this save was refused
        // and nothing was written, so the same result may be saved on the newer data.
        // The function is never run again, and an unconfirmed save is never repeated.
        if (!(error instanceof BranchError) || error.code !== 'CONFLICT' || rejected >= 2 || !active()) throw error;
        const fresh = await this.state.read(), held = scheduleJob(fresh.data, fn);
        // A review may have cancelled this claim meanwhile; its result no longer applies.
        if (held.pending?.attemptId !== attempt.attemptId) throw error;
        // Fields this function did not change keep their newer value. A field changed
        // on both sides is a real conflict, and the attempt stays for review.
        const merged = mergeSections(claimed.data, mine, fresh.data);
        if (merged === undefined) throw error;
        next = merged; revision = fresh.revision; claim = held;
      }
    }
    await this.journal.clear(fn.id);
    return 'completed';
  }
  async resolve(fn: ScheduledFunction, action: 'retry' | 'skip', expectedAttemptId: string) {
    const { current, job, local } = await this.inspect(fn);
    const attempt = job.pending ?? local;
    if (!attempt || attempt.attemptId !== expectedAttemptId) throw new BranchError('CONFLICT', 'The run changed. Refresh its history before reviewing it.');
    if (action === 'skip' && fn.catchUp !== 'latest') throw new BranchError('INVALID_ACTION', 'Every occurrence must run in order. Retry this run to continue.');
    if (this.now() - attempt.startedAt < 120000) throw new BranchError('BUSY', 'This run may still be active on a phone. Review it after two minutes.');
    // Explicit review invalidates the old claim. A late completion cannot pass revision control.
    await this.journal.set(fn.id, attempt);
    await this.state.saveScheduled(withJob(current.data, fn.id, finish(job, attempt, action === 'retry' ? 'cancelled' : 'skipped', this.now())), current.revision);
    await this.journal.clear(fn.id);
  }
}

export function scheduledFunctionHtml(fn: ScheduledFunction, context: ScheduleContext, channel: string,
  connections: Connection[] = [], decisions: ConnectionDecision[] = [], nativeNetwork = false) {
  return deviceFunctionHtml(fn, context, channel, connections, decisions, nativeNetwork);
}
export function deviceFunctionHtml(fn: Pick<ScheduledFunction, 'code'>, context: unknown, channel: string,
  connections: Connection[] = [], decisions: ConnectionDecision[] = [], nativeNetwork = false) {
  const origins = [...new Set(approvedConnections(connections, decisions))].filter(origin => connectionOriginSchema.safeParse(origin).success);
  const safe = (s: string) => s.replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  // A dedicated Worker gives even an infinite loop a terminable execution boundary.
  // It has no window.app, tokens, Google access, files, or native capabilities.
  const worker = `${nativeNetwork ? functionNetworkWorkerScript : ""}\n${fn.code}\nself.onmessage=async function(event){if(event.data&&event.data.functionHttp)return;try{if(typeof PocketFunction.default!=='function')throw new Error('Export a default device function');const result=await PocketFunction.default(event.data);self.postMessage({result});}catch(e){self.postMessage({error:String(e&&e.message||e)});}};`;
  const script = `const send=m=>window.ReactNativeWebView.postMessage(JSON.stringify({channel:${safe(JSON.stringify(channel))},...m}));const worker=new Worker(URL.createObjectURL(new Blob([${safe(JSON.stringify(worker))}],{type:'text/javascript'})));let done=false;const end=m=>{if(done)return;done=true;worker.terminate();send(m)};window.__pocketReceive=m=>{if(!done&&m.functionHttp==='response')worker.postMessage(m)};worker.onmessage=e=>{if(${nativeNetwork}&&e.data&&['request','cancel'].includes(e.data.functionHttp)){send(e.data);return}end(e.data)};worker.onerror=()=>end({error:'Device function failed'});setTimeout(()=>end({error:'Device function exceeded 10 seconds'}),10000);worker.postMessage(${safe(JSON.stringify(context))});`;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src ${nativeNetwork ? "'none'" : origins.join(' ') || "'none'"}; img-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"></head><body><script>${script}</script></body></html>`;
}
