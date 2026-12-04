import { assetObjectIdSchema } from './assetsDocument';
import { z } from 'zod';
import { Bundle, BranchError, HostAsset, Json, StateRead, Workspace, idSchema, jsonSchema } from './model';
import { ARCHIVE_LIMIT, toBase64 } from './archives';
import { GoogleClient } from './google';
import { DocumentState } from './state';
import { SectionedState, statePatchSchema } from './sectionedState';
import { StateOperations, StateOperationNotice } from './stateOperations';
import { Attachment, UploadOptions, uploadOptionsSchema, attachmentSchema } from './attachments';
import { assertChild } from './workspace';
import { connectionOriginSchema } from './connections';

export class ReleaseGate {
  active: Bundle | null = null;
  previous: Bundle | null = null;
  pending: Bundle | null = null;
  dirty = false;
  saving = false;
  paused = false;
  private rollbackPending = false;
  constructor(private changed: () => void, private canActivate: (bundle: Bundle) => boolean = () => true) {}
  reviewPermissions() { this.apply(); }
  receive(bundle: Bundle) {
    if (this.paused) return;
    if (bundle.releaseId === this.active?.releaseId) {
      if (this.pending) { this.pending = null; this.changed(); }
      return;
    }
    this.rollbackPending = false;
    this.pending = bundle; this.apply();
  }
  resume() {
    this.paused = false;
    if (this.rollbackPending) this.pending = null;
    this.rollbackPending = false;
    this.apply();
  }
  setDirty(value: boolean) { if (this.dirty === value) return; this.dirty = value; this.apply(); }
  setSaving(value: boolean) { if (this.saving === value) return; this.saving = value; this.apply(); }
  private apply() {
    if (this.pending && (!this.paused || this.rollbackPending) && !this.dirty && !this.saving && this.canActivate(this.pending)) {
      this.previous = this.active; this.active = this.pending; this.pending = null;
      this.rollbackPending = false;
    }
    this.changed();
  }
  rollback() {
    if (this.dirty || this.saving) throw new BranchError('BUSY', 'Changes must finish saving before changing versions.');
    if (this.previous) { this.paused = true; this.rollbackPending = true; this.pending = this.previous; this.apply(); }
  }
}

export const bridgeRequestSchema = z.object({
  channel: z.string().min(16).max(200), id: z.string().max(100),
  method: z.enum(['functions.call', 'state.read', 'state.save', 'state.patch', 'state.apply', 'state.dropped', 'state.ack', 'assets.read', 'files.list', 'files.read', 'files.write', 'files.writeMany', 'files.begin', 'files.append', 'files.commit', 'files.abort', 'files.ack', 'session', 'dirty', 'ready']),
  args: z.unknown().optional(),
}).strict();
export type BridgeResponse = { id: string; result?: unknown; error?: { code: string; message: string } };
export type MutationReceipt = { actorId?: string; operationId?: string; phase?: 'prepared' | 'sent' | 'confirmed'; revision: string; draftHash: string; draft?: Json; method: string; startedAt: string; committedRevision?: string };
export interface MutationJournal { exclusive?<T>(work: () => Promise<T>): Promise<T>; actor?(): Promise<string>; read(): Promise<MutationReceipt | null>; write(receipt: MutationReceipt): Promise<void>; clear(): Promise<void> }
export function createBridge(options: {
  channel: string; google?: GoogleClient; workspace: Workspace;
  gate: ReleaseGate; session: { email: string; name: string };
  state?: Pick<DocumentState, 'read' | 'save'> & Partial<Pick<SectionedState, 'patch'>>;
  attachments?: { list(): Promise<{ id: string; name: string }[]>; read(id: string): Promise<Attachment>; write(file: Attachment, options?: UploadOptions): Promise<{id:string;name:string}>; writeMany(files: Attachment[], options?: UploadOptions): Promise<{id:string;name:string}[]>; recover(id:string, action:'complete'|'cancel'): Promise<void> } & { journal: { read(): Promise<{ phase: string; operationId: string } | null> } };
  assets?: HostAsset[];
  mutationJournal?: MutationJournal;
  readOnly?: boolean;
  busy?: boolean;
  allowCachedFiles?: boolean;
  viewState?: () => Promise<StateRead>;
  executeFunction?: (id: string, input: Json) => Promise<Json>;
  onState: (state: StateRead) => void;
  onError?: (error: unknown) => void;
  onOperation?: (notice: StateOperationNotice) => void;
  // A save from the app was confirmed. Used for app-event notifications; sectioned state only.
  onSaved?: (change: { before: Json; after: Json }) => void;
  // The SDK gave up on optimistic changes and returned the view to the last saved state.
  onDropped?: (dropped: { count: number; code: string }) => void;
  // False only when the device is known to have no connection. A save is then
  // refused before anything is sent, which is a definite failure, not an unknown one.
  online?: () => boolean;
}) {
  if (!options.state && !options.google) throw new Error('The app needs a state reader.');
  const rawState = options.state ?? (options.workspace.manifest.storage
    ? new SectionedState(options.google!, options.workspace.manifest.stateDocId, options.workspace.manifest.appId)
    : new DocumentState(options.google!, options.workspace.manifest.stateDocId));
  const operations = new StateOperations(rawState, options.mutationJournal, options.onOperation, options.onSaved);
  const state = operations;
  const google = () => {
    if (!options.google) throw new BranchError('READ_ONLY', 'Connect Google Drive with edit access to use this feature.');
    return options.google;
  };
  let saving = false;
  let calling = false;
  let uploading = false;
  async function upload<T>(work: () => Promise<T>): Promise<T> {
    if (uploading) throw new BranchError('BUSY', 'Another archive upload is still running.');
    uploading = true; options.gate.setSaving(true);
    try { return await work(); }
    catch (error) { if (error instanceof BranchError && ['UNCERTAIN_WRITE', 'UPLOAD_RECOVERY_REQUIRED'].includes(error.code)) options.gate.setDirty(true); throw error; }
    finally { uploading = false; options.gate.setSaving(saving); }
  }
  let disposed = false;
  // The app's first read may be answered from the device cache.
  let viewed = false;
  // A read started before or during a save must not broadcast older state after its receipt.
  let stateGeneration = 0;
  let stageSequence = 0;
  type StagedFile = { name: string; mimeType: string; length: number; chunks: string[]; offset: number };
  let uploadStage: { id: string; files: StagedFile[]; touched: number; options?: UploadOptions } | null = null;
  const uploadResult = async (files: { id: string; name: string }[], single: boolean) => {
    const receipt = await options.attachments?.journal.read();
    return { files: single ? files[0] : files, operationId: receipt?.phase === 'published' ? receipt.operationId : null };
  };
  return {
    dispose() { disposed = true; uploadStage = null; },
    // Polling. The device cache answers after one metadata request while nothing changed.
    readState() { return state.refresh(); },
    async handle(raw: string): Promise<BridgeResponse | null> {
      if (disposed || raw.length > 3 * 1024 * 1024) return null;
      let request: z.infer<typeof bridgeRequestSchema>;
      try { request = bridgeRequestSchema.parse(JSON.parse(raw)); } catch { return null; }
      if (request.channel !== options.channel) return null;
      const { id, method, args } = request;
      try {
        // The trusted host chooses this mode. App code cannot upgrade it through
        // its session, bridge arguments, dirty flag, or a function preview.
        // A foreground scheduler owns this app's mutation lease. Keep reads and
        // draft notifications alive while rejecting overlapping writes/functions.
        if (options.busy && ['state.save', 'state.patch', 'state.apply', 'functions.call', 'files.write', 'files.writeMany', 'files.begin', 'files.append', 'files.commit', 'files.abort', 'files.ack'].includes(method)) {
          throw new BranchError('BUSY', 'Wait for the current automatic function to finish.');
        }
        if (options.readOnly && ['state.save', 'state.patch', 'state.apply', 'state.ack', ...(!options.allowCachedFiles ? ['files.list', 'files.read', 'files.abort'] : []), 'files.write', 'files.writeMany', 'files.begin', 'files.append', 'files.commit', 'files.ack'].includes(method)) {
          throw new BranchError('READ_ONLY', options.allowCachedFiles ? 'Reconnect to Google and wait for access to be checked before saving. This change was not sent.' : 'This app is read-only. Ask the owner for edit access to save changes or use attachments.');
        }
        if (calling && ['state.save', 'state.patch', 'state.apply', 'files.write', 'files.writeMany', 'files.begin', 'files.commit'].includes(method)) {
          throw new BranchError('BUSY', 'Wait for the current device function to finish before saving.');
        }
        let result: unknown;
        switch (method) {
          case 'functions.call': {
            const input = z.object({ id: idSchema, input: jsonSchema }).strict().parse(args);
            if (!options.executeFunction) throw new BranchError('FUNCTIONS_UNAVAILABLE', 'This runner does not support on-demand function calls.');
            if (calling || saving || uploading || options.gate.saving) throw new BranchError('BUSY', 'Wait for the current function or save to finish.');
            calling = true; options.gate.setSaving(true);
            try { result = jsonSchema.parse(await options.executeFunction(input.id, input.input)); }
            finally { calling = false; options.gate.setSaving(saving || uploading); }
            break;
          }
          case 'assets.read': {
            const input = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), offset: z.number().int().nonnegative() }).strict().parse(args);
            const asset = options.assets?.find(asset => asset.sha256 === input.sha256);
            if (!asset || input.offset > asset.bytes.length) throw new BranchError('ACCESS_DENIED', 'This asset is not in the selected release catalogue.');
            result = { base64: toBase64(asset.bytes.subarray(input.offset, input.offset + 256 * 1024)), size: asset.bytes.length }; break;
          }
          case 'ready': result = true; break;
          case 'dirty': { const dirty = z.boolean().parse(args); if (!options.readOnly) options.gate.setDirty(dirty); result = true; break; }
          case 'session': result = { ...options.session, isOwner: !options.readOnly && options.workspace.isOwner, appId: options.workspace.manifest.appId, ...(options.readOnly ? { access: options.allowCachedFiles ? 'viewing' : 'read-only' } : {}) }; break;
          case 'state.read': {
            const generation = ++stateGeneration;
            if (options.viewState && !viewed) {
              // The view an earlier session cached is shown at once. Google's answer follows as a state event.
              viewed = true;
              const shown = await options.viewState();
              result = shown;
              void state.refresh().then(fresh => { if (!disposed && !saving && generation === stateGeneration && fresh.revision !== shown.revision) options.onState(fresh); },
                error => { if (!disposed) options.onError?.(error); });
            } else result = await state.refresh();
            if (!disposed && !saving && generation === stateGeneration) options.onState(result as StateRead);
            break;
          }
          case 'state.dropped': {
            options.onDropped?.(z.object({ count: z.number().int().min(1).max(999), code: z.string().min(1).max(60).regex(/^[A-Z_]+$/) }).strict().parse(args));
            result = true; break;
          }
          // Kept for API-v1 clients. Saves settle their own recovery records now.
          case 'state.ack': result = true; break;
          // state.apply is a save from the SDK's optimistic queue. The SDK owns its
          // retries and reports a final failure itself through state.dropped.
          case 'state.patch':
          case 'state.apply':
          case 'state.save': {
            if (saving || options.gate.saving) throw new BranchError('BUSY', 'Another save is still in progress.');
            if (options.online?.() === false) throw new BranchError('OFFLINE', 'You are offline. This change was not saved.');
            const input = method !== 'state.patch' ? z.object({ data: jsonSchema, revision: z.string().min(1).max(1000) }).strict().parse(args)
              : z.object({ patch: statePatchSchema, revision: z.string().min(1).max(1000) }).strict().parse(args);
            saving = true; stateGeneration++; options.gate.setSaving(true);
            try {
              // A direct snapshot merges by field after a rejection. The SDK's queue applies its functions again instead.
              result = 'data' in input ? await state.save(input.data, input.revision, { merge: method === 'state.save' }) : await state.patch(input.patch, input.revision);
              if (!disposed) options.onState(result as StateRead);
            } finally {
              saving = false; stateGeneration++; options.gate.setDirty(false); options.gate.setSaving(uploading);
            }
            break;
          }
          case 'files.list': {
            if (options.attachments || options.workspace.manifest.storage) {
              if (!options.attachments) throw new BranchError('UPLOADS_UNAVAILABLE', 'The archive attachment store is not configured.');
              result = await options.attachments.list();
            } else result = (await google().children(options.workspace.manifest.filesFolderId)).map(f => ({ id: f.id, name: f.name }));
            break;
          }
          case 'files.read': {
            const fileId = assetObjectIdSchema.parse(args);
            if (options.attachments || options.workspace.manifest.storage) {
              if (!options.attachments) throw new BranchError('UPLOADS_UNAVAILABLE', 'The archive attachment store is not configured.');
              result = await options.attachments.read(fileId); break;
            }
            await assertChild(google(), fileId, options.workspace.manifest.filesFolderId);
            result = attachmentSchema.parse(JSON.parse(await google().download(fileId)));
            break;
          }
          case 'files.writeMany':
          case 'files.write': {
            const input = args as { file?: unknown; files?: unknown; options?: unknown } | undefined;
            const settings = input?.options === undefined ? undefined : uploadOptionsSchema.parse(input.options);
            if (options.attachments || options.workspace.manifest.storage) {
              if (!options.attachments) throw new BranchError('UPLOADS_UNAVAILABLE', 'The archive attachment store is not configured.');
              const files = await upload(() => method === 'files.write' ? options.attachments!.write(attachmentSchema.parse(input?.file ?? args), settings).then(file => [file]) : options.attachments!.writeMany(z.array(attachmentSchema).parse(input?.files ?? args), settings));
              result = await uploadResult(files, method === 'files.write');
              break;
            }
            if (method === 'files.writeMany') throw new BranchError('MIGRATION_REQUIRED', 'Batch uploads require sectioned storage.');
            const file = attachmentSchema.parse(input?.file ?? args);
            const uploaded = await google().createText(file.name, options.workspace.manifest.filesFolderId, JSON.stringify(file));
            result = { id: uploaded.id, name: file.name }; break;
          }
          case 'files.begin': {
            if (uploading) throw new BranchError('BUSY', 'Another archive upload is still running.');
            if (!options.attachments) throw new BranchError('UPLOADS_UNAVAILABLE', 'Batch uploads need the archive attachment store.');
            if (uploadStage && Date.now() - uploadStage.touched < 600_000) throw new BranchError('BUSY', 'Another selection is being transferred.');
            const selection = args as { files?: unknown; options?: unknown } | undefined;
            const settings = selection?.options === undefined ? undefined : uploadOptionsSchema.parse(selection.options);
            const input = z.array(z.object({ name: attachmentSchema.shape.name, mimeType: attachmentSchema.shape.mimeType, length: z.number().int().min(0).max(2 * 1024 * 1024) }).strict()).min(1).max(100).parse(selection?.files ?? args);
            if (input.reduce((total, file) => total + Math.ceil(file.length / 4) * 3, 0) > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'The selection exceeds 50 MiB.');
            if (await options.attachments.journal.read()) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Review the earlier upload receipt before another selection.');
            uploadStage = { id: `selection-${Date.now()}-${++stageSequence}`, touched: Date.now(), options: settings, files: input.map(file => ({ ...file, chunks: [], offset: 0 })) };
            result = { id: uploadStage.id }; break;
          }
          case 'files.append': {
            const input = z.object({ id: idSchema, index: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), base64: z.string().max(256 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict().parse(args);
            const stage = uploadStage, file = stage?.files[input.index];
            if (!stage || stage.id !== input.id || !file || Date.now() - stage.touched >= 600_000 || input.offset !== file.offset || !input.base64.length || file.offset + input.base64.length > file.length) throw new BranchError('INVALID_REQUEST', 'The selection transfer is missing, expired or out of order.');
            file.chunks.push(input.base64); file.offset += input.base64.length; stage.touched = Date.now(); result = true; break;
          }
          case 'files.abort': {
            const stageId = idSchema.parse(args);
            if (uploadStage?.id === stageId) uploadStage = null;
            result = true; break;
          }
          case 'files.commit': {
            const stageId = idSchema.parse(args), stage = uploadStage;
            if (!stage || stage.id !== stageId || stage.files.some(file => file.offset !== file.length) || Date.now() - stage.touched >= 600_000 || !options.attachments) throw new BranchError('INVALID_REQUEST', 'The selection transfer is incomplete or expired.');
            const files = stage.files.map(file => attachmentSchema.parse({ name: file.name, mimeType: file.mimeType, base64: file.chunks.join('') }));
            uploadStage = null;
            result = await uploadResult(await upload(() => options.attachments!.writeMany(files, stage.options)), false); break;
          }
          case 'files.ack': {
            if (!options.attachments) throw new BranchError('UPLOADS_UNAVAILABLE', 'The archive attachment store is unavailable.');
            await options.attachments.recover(idSchema.parse(args), 'complete'); result = true; break;
          }
        }
        return disposed ? null : { id, result };
      } catch (error) {
        if (disposed) return null;
        if (method !== 'state.apply') options.onError?.(error);
        if (['state.save', 'state.patch', 'state.apply'].includes(method) && error instanceof BranchError && error.code === 'CONFLICT') {
          const generation = ++stateGeneration;
          try {
            const latest = await state.read();
            if (!disposed && !saving && generation === stateGeneration) options.onState(latest);
          } catch { /* Original conflict remains the actionable error. */ }
        }
        return disposed ? null : { id, error: { code: error instanceof BranchError ? error.code : 'INVALID_REQUEST', message: error instanceof BranchError ? error.message : 'Invalid app request.' } };
      }
    },
  };
}

// Injected by the trusted runner, before any app code. Contains no Google tokens.
// `pace` is the minimum time between the starts of two optimistic saves. Google
// allows 60 writes per user per minute, and changes made meanwhile travel together.
export function sdkScript(channel: string, pace = 1000) {
  return `(function(){
    const pending = new Map(), listeners = new Set(); let seq = 0;
    function reportError(value){try{window.ReactNativeWebView.postMessage(JSON.stringify({branchSurfaceError:true,message:String(value||'The app stopped unexpectedly.').slice(0,1000)}));}catch{}}
    window.addEventListener('error',event=>{if(event.message)reportError(event.message);});
    window.addEventListener('unhandledrejection',event=>{reportError(event.reason&&event.reason.message||event.reason);});
    function call(method,args){return new Promise((resolve,reject)=>{
      const id=String(++seq); const timer=setTimeout(()=>{pending.delete(id);const e=new Error('Request was not confirmed. Refresh before retrying a save.');e.code='UNCERTAIN_RESPONSE';reject(e);},['state.save','state.patch','state.apply','state.read'].includes(method)?300000:60000);
      pending.set(id,{resolve,reject,timer});
      window.ReactNativeWebView.postMessage(JSON.stringify({channel:${JSON.stringify(channel)},id,method,args}));
    });}
    const post=(method,args)=>{call(method,args).catch(()=>{});};
    const sleep=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));

    // Optimistic shared state. confirmed is the last state Google accepted. queue
    // holds pure changes Google has not accepted yet, in memory only. shown is the
    // queue applied on top of confirmed, and is what the app displays.
    let confirmed=null, shown, queue=[], flight=false, waiting=false, late=null, lastSend=0, appDirty=false, failure=null, waiters=[];
    const snapshot=()=>({data:shown,revision:confirmed.revision,pending:queue.length});
    const emit=()=>{const state=snapshot();for(const f of listeners){try{f(state)}catch{}}};
    const replay=(data)=>queue.reduce((value,change)=>change(value),data);
    // A different revision from Google. Unsaved changes are applied again on top of it.
    function adopt(state){if(confirmed&&state.revision===confirmed.revision)return false;const next=replay(state.data);confirmed=state;shown=next;return true;}
    function settle(){const done=waiters;waiters=[];const state=snapshot();for(const w of done)w.resolve(state);}
    // Loud failure: drop every unsaved change, show the last saved state, tell the runner.
    function fail(error){
      const count=queue.length;queue=[];failure=error;
      if(confirmed){shown=confirmed.data;emit();}
      const done=waiters;waiters=[];for(const w of done)w.reject(error);
      if(count)post('state.dropped',{count,code:/^[A-Z_]{1,60}$/.test(error&&error.code)?error.code:'ERROR'});
      post('dirty',appDirty);
      call('state.read').then(state=>{if(!flight&&!queue.length&&adopt(state))emit();}).catch(()=>{});
    }
    // One save in flight. Changes made meanwhile are sent together in the next one.
    async function pump(){
      if(flight)return;flight=true;let conflicts=0,busy=0,error=null;
      try{
        while(queue.length){
          const wait=lastSend+${JSON.stringify(pace)}-Date.now();
          if(wait>0){waiting=true;post('dirty',true);await sleep(wait);waiting=false;}
          const count=queue.length,base=confirmed;
          const data=queue.reduce((value,change)=>change(value),base.data);
          // Nothing left to change on this state, for example after someone else made the same edit.
          if(data===base.data){queue.splice(0,count);shown=replay(base.data);emit();continue;}
          lastSend=Date.now();late=null;
          try{
            const saved=await call('state.apply',{data,revision:base.revision});
            queue.splice(0,count);conflicts=0;busy=0;confirmed=saved;shown=replay(saved.data);emit();
            if(appDirty)post('dirty',true);
          }catch(e){
            // BUSY is refused locally before anything is sent, so the same changes may wait.
            if(e.code==='BUSY'&&++busy<=20){await sleep(500);continue;}
            // A revision rejection wrote nothing. Apply the changes to the fresh state and send again.
            if(e.code!=='CONFLICT'||++conflicts>=3)throw e;
            const latest=late&&late.revision!==base.revision?late:await call('state.read');
            confirmed=latest;shown=replay(latest.data);emit();
          }
        }
      }catch(e){error=e;}
      waiting=false;flight=false;
      if(error)fail(error);else settle();
    }
    window.__pocketReceive=function(message){
      if(message.event==='state'){
        // A save in flight delivers the newer state itself. Keep this one for a conflict.
        // While only waiting for its turn, the queue moves onto the newer state at once.
        if(flight&&!waiting){late=message.state;return;}
        // A new revision reaches the app even if its JSON is identical, for conditional saves.
        try{if(adopt(message.state))emit();}catch(error){fail(error);}
        return;
      }
      const p=pending.get(message.id);if(!p)return;pending.delete(message.id);clearTimeout(p.timer);
      if(message.error){const e=new Error(message.error.message);e.code=message.error.code;p.reject(e);}else p.resolve(message.result);
    };
    async function readState(){
      if(confirmed&&(flight||queue.length))return snapshot();
      const state=await call('state.read');
      if(!flight&&!queue.length&&adopt(state))emit();
      return snapshot();
    }
    // Explicit snapshots wait for Google and report their own errors.
    async function saveState(method,input){
      const state=await call(method,input);
      if(!flight&&!queue.length&&adopt(state))emit();
      return state;
    }
    // Shows the change at once and saves it in the background. Resolves with the
    // view including the change, never with the result of the save.
    async function updateState(change){
      if(!confirmed){const state=await call('state.read');if(!confirmed){confirmed=state;shown=state.data;}}
      const next=change(shown);
      if(next===shown)return snapshot();
      queue.push(change);shown=next;failure=null;emit();pump();
      return snapshot();
    }
    // Resolves once every change made so far is saved; rejects if they were dropped.
    function savedState(){
      if(!flight&&!queue.length)return failure?Promise.reject(failure):Promise.resolve(confirmed?snapshot():null);
      return new Promise((resolve,reject)=>waiters.push({resolve,reject}));
    }
    async function finishUpload(result){if(!result||!Object.prototype.hasOwnProperty.call(result,'files'))return result;if(result.operationId)await call('files.ack',result.operationId).catch(()=>{});return result.files;}
    async function writeMany(files,options){const selection=files.map(file=>({name:file.name,mimeType:file.mimeType,length:file.base64.length}));const stage=await call('files.begin',options?{files:selection,options}:selection);try{for(let index=0;index<files.length;index++){const base64=files[index].base64;for(let offset=0;offset<base64.length;offset+=262144)await call('files.append',{id:stage.id,index,offset,base64:base64.slice(offset,offset+262144)});}return await finishUpload(await call('files.commit',stage.id));}catch(error){call('files.abort',stage.id).catch(()=>{});throw error;}}
    window.app=Object.freeze({
      // A function runs on saved state, so it waits for changes that are still on their way.
      functions:Object.freeze({call:async(id,input=null)=>{await savedState().catch(()=>{});return call('functions.call',{id,input});}}),
      state:Object.freeze({read:readState,save:(data,revision)=>saveState('state.save',{data,revision}),patch:(patch,revision)=>saveState('state.patch',{patch,revision}),update:updateState,saved:savedState,subscribe:(fn)=>{listeners.add(fn);return()=>listeners.delete(fn);}}),
      files:Object.freeze({list:()=>call('files.list'),read:(id)=>call('files.read',id),write:(file,options)=>call('files.write',options?{file,options}:file).then(finishUpload),writeMany}),
      // Unsaved changes waiting for their turn keep the app open, whatever the app reports.
      session:()=>call('session'),lifecycle:Object.freeze({setDirty:(dirty)=>{appDirty=!!dirty;return call('dirty',appDirty||waiting);}})
    });
    window.__branchReadAsset=(sha256,offset)=>call('assets.read',{sha256,offset});
    window.addEventListener('DOMContentLoaded',()=>{call('ready').catch(()=>{});});
  })();`;
}
export function runtimeHtml(bundle: Bundle, channel: string, approvedOrigins: string[] = []) {
  // Intersect local approval with this release's disclosure. The browser also checks redirects.
  const origins = [...new Set(approvedOrigins)].filter(origin => connectionOriginSchema.safeParse(origin).success && bundle.connections?.some(c => c.origin === origin));
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src " + (origins.join(' ') || "'none'") + "; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  const head = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><meta http-equiv="Content-Security-Policy" content="' + policy + '"><script>' + sdkScript(channel) + '</script></head><body>';
  if (!bundle.staticAssets?.length && !bundle.assetWarnings?.length) return head + bundle.html + '</body></html>';
  const metadata = (bundle.staticAssets ?? []).map(asset => ({ sha256: asset.sha256, size: asset.bytes.length, mimeType: asset.mimeType }));
  const safe = (text: string) => JSON.stringify(text).replace(/</g, '\\u003c');
  const bootstrap = `(async function(){const urls=new Map();try{for(const asset of ${JSON.stringify(metadata)}){const chunks=[];let offset=0;while(offset<asset.size){const part=await window.__branchReadAsset(asset.sha256,offset);const raw=atob(part.base64);if(part.size!==asset.size||!raw.length||raw.length>262144)throw new Error('Invalid asset transfer');chunks.push(Uint8Array.from(raw,c=>c.charCodeAt(0)));offset+=raw.length;}if(offset!==asset.size)throw new Error('Incomplete asset transfer');urls.set(asset.sha256,URL.createObjectURL(new Blob(chunks,{type:asset.mimeType})));}const body=${safe(bundle.html)}.replace(/branch-asset:\\/\\/([a-f0-9]{64})/g,(_,hash)=>{return urls.get(hash)||'data:application/octet-stream;base64,';});document.open();document.write(${safe(head)}+body+'</body></html>');document.close();if(window.parent!==window)window.addEventListener('message',event=>{if(event.source===parent&&event.data&&event.data.pocketHost&&window.__pocketReceive)window.__pocketReceive(event.data.message);});window.addEventListener('pagehide',()=>{for(const url of urls.values())URL.revokeObjectURL(url);},{once:true});}catch(error){for(const url of urls.values())URL.revokeObjectURL(url);document.body.textContent='Could not load verified app assets. Close and reopen the app.';}})();`;
  return head + '<script>' + bootstrap + '</script></body></html>';
}

export class PollLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private delay: number;
  private inFlight: Promise<void> | null = null;
  constructor(private interval: number, private task: () => Promise<void>, private onError: (e: unknown) => void) { this.delay = interval; }
  start() { this.stop(); const generation = this.generation; void this.tick(generation); }
  stop() { this.generation++; if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
  async pause() { this.stop(); await this.inFlight; }
  private async tick(generation: number) {
    if (this.inFlight) { try { await this.inFlight; } catch { /* The owning tick reports this error. */ } }
    if (generation !== this.generation) return;
    this.inFlight = Promise.resolve().then(() => this.task());
    try { await this.inFlight; this.delay = this.interval; }
    catch (e) { if (generation === this.generation) this.onError(e); this.delay = Math.min(60000, this.delay * 2); }
    finally { this.inFlight = null; }
    if (generation === this.generation) this.timer = setTimeout(() => void this.tick(generation), this.delay);
  }
}
