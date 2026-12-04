import { describe, expect, it, vi } from 'vitest';
import { BranchError, GoogleClient, MutationJournal, MutationReceipt, SectionedDocument, SectionedState, SharedCache, StateOperations, StoredDocument, cacheDocumentStore, mergeSections, operationKey } from '@branch/core';
import { SectionedDrive, memoryCacheStorage } from './sectioned-fixtures';
function journal(actor='device-a'): MutationJournal { let value:MutationReceipt|null=null; return { async actor(){return actor}, async read(){return value}, async write(next){value=structuredClone(next)}, async clear(){value=null} }; }
async function setup(actor='device-a') {
  const drive=new SectionedDrive(),file=drive.add('State','application/vnd.google-apps.document');
  const state=new SectionedState(drive.client,file.id,'app');await state.initialize({count:0,other:'keep'});
  drive.mutations=[];const log=vi.fn(),receipt=journal(actor),operations=new StateOperations(state,receipt,log);
  return {drive,state,receipt,operations,log,file};
}
// Counts local journal operations, to keep the save path at one write and one clear.
function countingJournal(){const inner=journal(),calls={read:0,write:0,clear:0,actor:0};
  const counted:MutationJournal={async actor(){calls.actor++;return inner.actor!()},async read(){calls.read++;return inner.read()},async write(next){calls.write++;return inner.write(next)},async clear(){calls.clear++;return inner.clear()}};
  return {journal:counted,calls};}
const fullReads=(drive:SectionedDrive)=>drive.reads.length;
// The device cache one account keeps for one app's State document.
const deviceCache=(document:string)=>{const cache=new SharedCache(memoryCacheStorage());return {cache,scope:()=>cache.scope({account:'alice',app:'app',document})};};

describe('saving from the local copy',()=>{
  it('saves with one request and no read, and chains further saves from each receipt',async()=>{
    const {drive,state,file}=await setup();const {journal:receipt,calls}=countingJournal();
    const operations=new StateOperations(state,receipt);let current=await operations.read();
    drive.reads=[];drive.mutations=[];
    for(let count=1;count<=5;count++)current=await operations.save({...current.data as object,count,note:'x'.repeat(count*7)},current.revision);
    expect(drive.reads).toHaveLength(0);expect(drive.mutations).toHaveLength(5);
    // One receipt before each request and one removal after it; the actor is looked up once.
    expect(calls).toMatchObject({write:5,clear:5,actor:1});
    // A fresh client reads what Google holds: the text and every named range match the predicted layout.
    const other=new SectionedState(drive.client,file.id,'app'),observed=await other.read();
    expect(observed).toEqual({data:{count:5,other:'keep',note:'x'.repeat(35)},revision:current.revision});
    await expect(other.save({...observed.data as object,count:6},observed.revision)).resolves.toMatchObject({data:{count:6}});
  });
  it('patches and updates host records from the local copy too',async()=>{
    const {drive,state}=await setup();const operations=new StateOperations(state,journal());
    const current=await operations.read();drive.reads=[];
    const patched=await operations.patch({set:{count:2},remove:['other']},current.revision);
    expect(patched.data).toEqual({count:2});
    await state.saveSystem('uploads',{claim:'device'},patched.revision);
    expect(drive.reads).toHaveLength(0);
    expect((await state.readSystem('uploads')).value).toEqual({claim:'device'});
  });
  it('lets Google reject a save built from a stale copy, writes nothing, and recovers with one read',async()=>{
    const {drive,state,file}=await setup();const operations=new StateOperations(state,journal());
    const mine=await operations.read();
    const theirs=new SectionedState(drive.client,file.id,'app'),seen=await theirs.read();
    await theirs.save({...seen.data as object,other:'theirs'},seen.revision);
    drive.reads=[];drive.mutations=[];
    await expect(operations.save({...mine.data as object,count:1},mine.revision)).rejects.toMatchObject({code:'CONFLICT'});
    // The rejection came from Google's revision check, not from a read of ours.
    expect(drive.reads).toHaveLength(0);expect(drive.mutations).toHaveLength(1);
    const latest=await operations.read();expect(latest.data).toEqual({count:0,other:'theirs'});expect(fullReads(drive)).toBe(1);
    await operations.save({...latest.data as object,count:1},latest.revision);
    expect((await theirs.read()).data).toEqual({count:1,other:'theirs'});
  });
  it('polls with one metadata request while nothing changed, and reads the document once after its own save or someone else’s',async()=>{
    const {drive,file}=await setup();const state=new SectionedState(drive.client,file.id,'app','state',deviceCache(file.id).scope()),operations=new StateOperations(state,journal());
    const current=await operations.read();drive.reads=[];const metadata=vi.spyOn(drive.client,'metadata');
    await expect(operations.refresh()).resolves.toEqual(current);await operations.refresh();
    expect(metadata).toHaveBeenCalledTimes(2);expect(fullReads(drive)).toBe(0);
    // Our own write was laid out locally. The next poll reads it back once.
    const saved=await operations.save({...current.data as object,count:1},current.revision);drive.reads=[];
    await expect(operations.refresh()).resolves.toEqual(saved);expect(fullReads(drive)).toBe(1);
    await operations.refresh();expect(fullReads(drive)).toBe(1);
    const theirs=new SectionedState(drive.client,file.id,'app'),seen=await theirs.read();
    await theirs.save({...seen.data as object,other:'theirs'},seen.revision);drive.reads=[];
    await expect(operations.refresh()).resolves.toMatchObject({data:{count:1,other:'theirs'}});
    expect(fullReads(drive)).toBe(1);
  });
  it('forgets the local copy when a write is not confirmed',async()=>{
    const {drive,state,file}=await setup();const current=await state.read();drive.lost.add(`doc:${file.id}`);
    await expect(state.save({count:1},current.revision)).rejects.toMatchObject({code:'UNCERTAIN_WRITE'});
    expect(state.document.cached).toBeUndefined();drive.reads=[];
    expect((await state.read()).data).toEqual({count:1});expect(fullReads(drive)).toBe(1);
  });
  it('reports how long a confirmed save took',async()=>{
    const {state}=await setup();const log=vi.fn(),operations=new StateOperations(state,journal(),log);
    const current=await operations.read();await operations.save({...current.data as object,count:1},current.revision);
    expect(log).toHaveBeenLastCalledWith({status:'saved',message:'Saved',ms:expect.any(Number)});
  });
});
describe('merging a rejected direct save by field',()=>{
  it('keeps both changes when another device changed a different field, with one read and no conflict',async()=>{
    const {drive,state,file}=await setup();const operations=new StateOperations(state,journal());const mine=await operations.read();
    const theirs=new SectionedState(drive.client,file.id,'app'),seen=await theirs.read();
    await theirs.save({...seen.data as object,other:'theirs'},seen.revision);drive.reads=[];drive.mutations=[];
    const saved=await operations.save({...mine.data as object,count:1},mine.revision,{merge:true});
    expect(saved.data).toEqual({count:1,other:'theirs'});expect((await theirs.read()).data).toEqual({count:1,other:'theirs'});
    // One rejected request, one read of the fresh state, one accepted request.
    expect(drive.mutations).toHaveLength(2);
  });
  it('merges a patch, and schedule history written meanwhile is never a conflict',async()=>{
    const {drive,state,file}=await setup();const operations=new StateOperations(state,journal());const mine=await operations.read();
    const scheduler=new SectionedState(drive.client,file.id,'app'),seen=await scheduler.read();
    await scheduler.saveScheduled({...seen.data as object,__pocketSchedules:{jobs:{daily:1}}},seen.revision);
    const saved=await operations.patch({set:{count:5},remove:['other']},mine.revision);
    expect(saved.data).toEqual({count:5,__pocketSchedules:{jobs:{daily:1}}});
  });
  it('still reports a conflict when the same field was changed, and writes nothing',async()=>{
    const {drive,state,file}=await setup();const operations=new StateOperations(state,journal());const mine=await operations.read();
    const theirs=new SectionedState(drive.client,file.id,'app'),seen=await theirs.read();
    await theirs.save({...seen.data as object,count:9},seen.revision);
    await expect(operations.save({...mine.data as object,count:1},mine.revision,{merge:true})).rejects.toMatchObject({code:'CONFLICT'});
    expect((await theirs.read()).data).toEqual({count:9,other:'keep'});
  });
  it('leaves update intents to be applied again as functions: without merge a rejection is returned',async()=>{
    const {drive,state,file}=await setup();const operations=new StateOperations(state,journal());const mine=await operations.read();
    const theirs=new SectionedState(drive.client,file.id,'app'),seen=await theirs.read();
    await theirs.save({...seen.data as object,other:'theirs'},seen.revision);
    await expect(operations.save({...mine.data as object,count:1},mine.revision)).rejects.toMatchObject({code:'CONFLICT'});
  });
  it('decides field by field',()=>{
    const base={a:1,b:{x:1},gone:true,__pocketSchedules:{n:1}};
    expect(mergeSections(base,{...base,a:2},{...base,b:{x:2}})).toEqual({...base,a:2,b:{x:2}});
    expect(mergeSections(base,{a:1,b:{x:1},added:[1],__pocketSchedules:{n:0}},{...base,__pocketSchedules:{n:2}})).toEqual({a:1,b:{x:1},added:[1],__pocketSchedules:{n:2}});
    // The same change made twice is not a conflict; two different changes to one field are.
    expect(mergeSections(base,{...base,a:2},{...base,a:2})).toEqual({...base,a:2});
    expect(mergeSections(base,{...base,a:2},{...base,a:3})).toBeUndefined();
    expect(mergeSections(base,{a:1,b:{x:1},__pocketSchedules:{n:1}},{...base,gone:false})).toBeUndefined();
    expect(mergeSections([1],[2],[1])).toBeUndefined();
  });
});
describe('stored copy',()=>{
  const COPY='state-copy-v1';
  it('saves from the copy an earlier session stored, with one request and no read',async()=>{
    const {drive,file}=await setup();const {scope}=deviceCache(file.id);
    const earlier=new SectionedState(drive.client,file.id,'app','state',scope());
    const seen=await earlier.read();await earlier.document.settled();
    // A new session: nothing in memory. The app is shown the cached view and saves from the stored copy.
    const state=new SectionedState(drive.client,file.id,'app','state',scope()),operations=new StateOperations(state,journal());
    drive.reads=[];drive.mutations=[];
    await expect(state.view()).resolves.toEqual(seen);expect(drive.reads).toHaveLength(0);
    const saved=await operations.save({...seen.data as object,count:1},seen.revision);
    expect(drive.reads).toHaveLength(0);expect(drive.mutations).toHaveLength(1);
    await state.document.settled();
    // The next session reads that write back in full once, because its layout was computed locally.
    const next=new SectionedState(drive.client,file.id,'app','state',scope());drive.reads=[];
    await expect(next.read()).resolves.toEqual(saved);expect(fullReads(drive)).toBe(1);
    await next.read();expect(fullReads(drive)).toBe(1);
  });
  it('lets Google reject a save from a stored copy that someone has changed since',async()=>{
    const {drive,file}=await setup();const {scope}=deviceCache(file.id);
    const earlier=new SectionedState(drive.client,file.id,'app','state',scope());const seen=await earlier.read();await earlier.document.settled();
    const theirs=new SectionedState(drive.client,file.id,'app'),current=await theirs.read();
    await theirs.save({...current.data as object,other:'theirs'},current.revision);
    const state=new SectionedState(drive.client,file.id,'app','state',scope()),operations=new StateOperations(state,journal());
    const stale=await state.view();expect(stale).toEqual(seen);drive.reads=[];drive.mutations=[];
    await expect(operations.save({...stale.data as object,count:1},stale.revision)).rejects.toMatchObject({code:'CONFLICT'});
    // The rejection came from Google's revision check, not from a read of ours.
    expect(drive.reads).toHaveLength(0);expect(drive.mutations).toHaveLength(1);
    await expect(operations.read()).resolves.toMatchObject({data:{count:0,other:'theirs'}});
  });
  it('ignores and removes a stored copy that belongs elsewhere, is damaged or cannot be decoded',async()=>{
    const {drive,file}=await setup();const {scope}=deviceCache(file.id),store=()=>cacheDocumentStore(scope(),COPY);
    const document=()=>new SectionedDocument(drive.client,file.id,{kind:'state',appId:'app'},store());
    const good=await document().read();const settled=document();await settled.read();await settled.settled();
    const kept=(await store().load())!;expect(kept.revision).toBe(good.revision);
    const damaged:unknown[]=[{...kept,documentId:'another-document'},{...kept,lines:[...kept.lines.slice(0,-1),{key:kept.lines.at(-1)!.key,text:kept.lines.at(-1)!.text+' '}]},{...kept,lines:'none'},{...kept,derived:'yes'}];
    for(const copy of damaged){
      await scope().putJson(COPY,copy);drive.reads=[];
      // The copy is not used: the document is read instead.
      await expect(document().at(good.revision)).resolves.toMatchObject({revision:good.revision});expect(fullReads(drive)).toBe(1);
    }
    await scope().putJson(COPY,kept);drive.reads=[];
    await expect(document().at(good.revision)).resolves.toMatchObject({revision:good.revision});expect(fullReads(drive)).toBe(0);
  });
  it('never stores a copy whose named ranges are broken',async()=>{
    const {drive,file}=await setup();const {scope}=deviceCache(file.id);
    const state=new SectionedState(drive.client,file.id,'app','state',scope());await state.read();await state.document.settled();
    expect(await scope().json(COPY)).not.toBeNull();
    drive.file(file.id).ranges.clear();drive.file(file.id).revision++;drive.file(file.id).version=String(Number(drive.file(file.id).version)+1);
    const broken=await state.read();await state.document.settled();
    expect(await scope().json(COPY)).toBeNull();
    await expect(state.save({...broken.data as object,count:1},broken.revision)).rejects.toMatchObject({code:'INVALID_DATA'});
  });
  it('drops a copy that was read before the cache was cleared',async()=>{
    const {drive,file}=await setup();const {cache,scope}=deviceCache(file.id);
    const document=new SectionedDocument(drive.client,file.id,{kind:'state',appId:'app'},cacheDocumentStore(scope(),COPY));
    const request=drive.client.request.bind(drive.client);
    // Signing out clears the cache while a read is still on its way back.
    vi.spyOn(drive.client,'request').mockImplementationOnce(async(...args:Parameters<GoogleClient['request']>)=>{const raw=await request(...args);await cache.clear();return raw;});
    await document.read();await document.settled();
    expect(await scope().json(COPY)).toBeNull();
    await document.read();await document.settled();
    expect(await scope().json<StoredDocument>(COPY)).toMatchObject({documentId:file.id});
  });
  it('never lets a failing cache affect reads or saves',async()=>{
    const {drive,file}=await setup();const storage=memoryCacheStorage();
    storage.list=async()=>{throw new Error('disk')};storage.write=async()=>{throw new Error('disk')};storage.read=async()=>{throw new Error('disk')};storage.remove=async()=>{throw new Error('disk')};
    const state=new SectionedState(drive.client,file.id,'app','state',new SharedCache(storage).scope({account:'alice',app:'app',document:file.id}));
    const current=await state.read();
    await expect(state.save({...current.data as object,count:1},current.revision)).resolves.toMatchObject({data:{count:1}});
    await state.document.settled();
  });
});
describe('automatic state operation outcomes',()=>{
  it('saves once, records atomic proof privately, and clears the local receipt without an acknowledgement',async()=>{
    const {state,operations,receipt,drive}=await setup();const current=await operations.read();
    await operations.save({...current.data as object,count:1},current.revision);
    expect(await receipt.read()).toBeNull();expect(drive.mutations).toHaveLength(1);
    expect((await state.read()).data).toEqual({count:1,other:'keep'});
    expect((await state.document.read()).records.find(r=>r.key===operationKey('device-a'))?.value).toMatchObject({status:'committed'});
  });
  it('releases a rejected save immediately and allows another edit',async()=>{
    const {state,operations,receipt}=await setup();const old=await operations.read();
    await state.saveScheduled({count:0,other:'newer'},old.revision);
    await expect(operations.save({count:1},old.revision)).rejects.toMatchObject({code:'CONFLICT'});
    expect(await receipt.read()).toBeNull();const latest=await operations.read();
    await operations.save({...latest.data as object,count:2},latest.revision);
    expect((await state.read()).data).toEqual({count:2,other:'newer'});
  });
  it('recognizes a committed save after its response is lost without repeating it',async()=>{
    const {state,operations,receipt,drive,file}=await setup();const current=await operations.read();drive.lost.add(`doc:${file.id}`);
    await expect(operations.save({count:1},current.revision)).resolves.toMatchObject({data:{count:1}});
    expect(drive.mutations).toHaveLength(1);expect(await receipt.read()).toBeNull();expect((await state.read()).data).toEqual({count:1});
  });
  it('fences an uncommitted request and prevents a late write from applying',async()=>{
    const {drive,state,receipt,file}=await setup();const base=await state.read();let late:any;
    const client={...drive.client,json:async(route:string,method:string,body:any)=>{if(!late){late={route,method,body};throw new BranchError('UNCERTAIN_WRITE','Response lost')}return drive.client.json(route,method,body)}} as unknown as GoogleClient;
    const operations=new StateOperations(new SectionedState(client,file.id,'app'),receipt);
    await expect(operations.save({count:1},base.revision)).rejects.toMatchObject({code:'SAVE_FAILED'});
    await expect(drive.client.json(late.route,late.method,late.body)).rejects.toMatchObject({code:'CONFLICT'});
    expect((await state.read()).data).toEqual(base.data);expect(await receipt.read()).toBeNull();
  });
  it('observes the original write winning a race with cancellation',async()=>{
    const {drive,state,receipt,file}=await setup();const base=await state.read();let first:any,posts=0;
    const client={...drive.client,json:async(route:string,method:string,body:any)=>{
      if(++posts===1){first={route,method,body};throw new BranchError('UNCERTAIN_WRITE','Response lost')}
      if(posts===2)await drive.client.json(first.route,first.method,first.body);
      return drive.client.json(route,method,body);
    }} as unknown as GoogleClient;
    const operations=new StateOperations(new SectionedState(client,file.id,'app'),receipt);
    await expect(operations.save({count:1},base.revision)).resolves.toMatchObject({data:{count:1}});
    expect(await receipt.read()).toBeNull();
  });
  it('keeps an offline outcome pending and resolves it on the next read after restart',async()=>{
    const {drive,state,receipt,file}=await setup();const base=await state.read();let offline=false;
    const client={...drive.client,request:async(route:string,init?:RequestInit)=>{if(offline)throw new BranchError('OFFLINE','Offline');return drive.client.request(route,init)},json:async(route:string,method:string,body:any)=>{const result=await drive.client.json(route,method,body);offline=true;throw new BranchError('UNCERTAIN_WRITE',String(!!result))}} as unknown as GoogleClient;
    const operations=new StateOperations(new SectionedState(client,file.id,'app'),receipt);
    await expect(operations.save({count:1},base.revision)).rejects.toMatchObject({code:'SAVE_PENDING'});
    expect((await receipt.read())?.phase).toBe('sent');
    const restarted=new StateOperations(state,receipt);await expect(restarted.read()).resolves.toMatchObject({data:{count:1}});
    expect(await receipt.read()).toBeNull();expect(drive.mutations).toHaveLength(1);
  });
  it('keeps another device’s proof through later state and scheduled writes',async()=>{
    const {drive,state,receipt,file}=await setup();let readFails=false;
    const client={...drive.client,request:async(route:string,init?:RequestInit)=>{if(readFails)throw new BranchError('OFFLINE','Offline');return drive.client.request(route,init)},json:async(route:string,method:string,body:any)=>{await drive.client.json(route,method,body);readFails=true;throw new BranchError('UNCERTAIN_WRITE','Lost')}} as unknown as GoogleClient;
    const original=new StateOperations(new SectionedState(client,file.id,'app'),receipt),base=await state.read();
    await expect(original.save({count:1},base.revision)).rejects.toMatchObject({code:'SAVE_PENDING'});
    const other=new StateOperations(state,journal('device-b'));const current=await other.read();await other.save({...current.data as object,other:'changed'},current.revision);
    const latest=await state.read();await state.saveScheduled({...latest.data as object,__pocketSchedules:{jobs:{}}},latest.revision);
    await new StateOperations(state,receipt).read();expect(await receipt.read()).toBeNull();
    expect((await state.document.read()).records.filter(r=>r.key.startsWith('system:stateWrite:'))).toHaveLength(2);
  });
  it('automatically disposes of old rejected receipts without replaying their proposal',async()=>{
    const {state,receipt,operations,drive}=await setup();const base=await state.read();
    await receipt.write({revision:base.revision,draftHash:'old',draft:{data:{count:99},revision:base.revision},method:'state.save',startedAt:new Date().toISOString()});
    await state.saveScheduled({...base.data as object,other:'newer'},base.revision);drive.mutations=[];
    await operations.read();expect(await receipt.read()).toBeNull();expect(drive.mutations).toHaveLength(0);expect((await state.read()).data).toMatchObject({count:0});
  });
  it('does not classify a confirmed save as failed when local cleanup fails',async()=>{
    const {state,drive}=await setup();const receipt=journal();receipt.clear=vi.fn().mockRejectedValueOnce(new Error('disk')).mockResolvedValue(undefined);
    const operations=new StateOperations(state,receipt),base=await state.read();
    await expect(operations.save({count:1},base.revision)).resolves.toMatchObject({data:{count:1}});
    await operations.read();expect(drive.mutations).toHaveLength(1);
  });
});
