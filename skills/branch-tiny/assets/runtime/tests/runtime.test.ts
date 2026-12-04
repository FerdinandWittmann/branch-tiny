import { describe, expect, it, vi, afterEach } from 'vitest';
import { BranchError, Bundle, GoogleClient, PollLoop, ReleaseGate, SectionedState, SharedCache, createBridge, runtimeHtml, sdkScript } from '@branch/core';
import { runInNewContext } from 'node:vm';
import { FakeDrive, fixture } from './helpers';
import { SectionedDrive, memoryCacheStorage } from './sectioned-fixtures';
const bundle = (id: string): Bundle => ({ format: 1, apiVersion: 1, appId: 'test-app', releaseId: id, html: '<h1>App</h1>' });
afterEach(() => vi.useRealTimers());
describe('release switching', () => {
  it('does not redraw for unchanged dirty or saving flags', () => {
    const changed = vi.fn();
    const gate = new ReleaseGate(changed);
    gate.setDirty(false); gate.setSaving(false);
    expect(changed).not.toHaveBeenCalled();
    gate.setDirty(true); gate.setDirty(true);
    gate.setSaving(true); gate.setSaving(true);
    expect(changed).toHaveBeenCalledTimes(2);
    gate.receive(bundle('one'));
    gate.setDirty(false);
    expect(gate.active).toBeNull();
    gate.setSaving(false);
    expect(gate.active?.releaseId).toBe('one');
  });
  it('keeps the current app while input is dirty and applies the latest pending release after saving', () => {
    const gate = new ReleaseGate(vi.fn()); gate.receive(bundle('one')); gate.setDirty(true); gate.receive(bundle('two')); gate.receive(bundle('three'));
    expect(gate.active?.releaseId).toBe('one'); expect(gate.pending?.releaseId).toBe('three'); gate.setDirty(false);
    expect(gate.active?.releaseId).toBe('three'); expect(gate.previous?.releaseId).toBe('one');
  });
  it('never changes apps during a save, even when dirty is cleared', () => {
    const gate = new ReleaseGate(vi.fn()); gate.receive(bundle('one')); gate.setSaving(true); gate.receive(bundle('two')); gate.setDirty(false);
    expect(gate.active?.releaseId).toBe('one'); gate.setSaving(false); expect(gate.active?.releaseId).toBe('two');
  });
  it('keeps rollback active when an earlier download finishes and resumes only explicitly', () => {
    const gate = new ReleaseGate(vi.fn());
    gate.receive(bundle('one')); gate.receive(bundle('two'));
    gate.rollback(); gate.receive(bundle('three'));
    expect(gate.paused).toBe(true);
    expect(gate.active?.releaseId).toBe('one'); expect(gate.pending).toBeNull();
    gate.resume(); gate.receive(bundle('three'));
    expect(gate.paused).toBe(false); expect(gate.active?.releaseId).toBe('three');
  });
  it('requires approval for rollback and stays paused after the approved release activates', () => {
    const approved = new Set(['one', 'two']);
    const gate = new ReleaseGate(vi.fn(), candidate => approved.has(candidate.releaseId));
    gate.receive(bundle('one')); gate.receive(bundle('two')); approved.delete('one');
    gate.rollback(); gate.receive(bundle('three'));
    expect(gate.active?.releaseId).toBe('two'); expect(gate.pending?.releaseId).toBe('one');
    approved.add('one'); gate.reviewPermissions();
    expect(gate.active?.releaseId).toBe('one'); expect(gate.paused).toBe(true);
  });
  it('cancels a rollback awaiting approval when updates resume', () => {
    const approved = new Set(['one', 'two']);
    const gate = new ReleaseGate(vi.fn(), candidate => approved.has(candidate.releaseId));
    gate.receive(bundle('one')); gate.receive(bundle('two')); approved.delete('one');
    gate.rollback(); gate.resume(); approved.add('one'); gate.reviewPermissions();
    expect(gate.paused).toBe(false); expect(gate.active?.releaseId).toBe('two'); expect(gate.pending).toBeNull();
  });
  it('drops an obsolete pending release when publication returns to the current release', () => {
    const gate = new ReleaseGate(vi.fn());
    gate.receive(bundle('one')); gate.setDirty(true); gate.receive(bundle('two')); gate.receive(bundle('one'));
    gate.setDirty(false);
    expect(gate.active?.releaseId).toBe('one'); expect(gate.pending).toBeNull();
  });
  it('refuses rollback while unsaved edits or a write remain in progress', () => {
    const gate = new ReleaseGate(vi.fn());
    gate.receive(bundle('one')); gate.receive(bundle('two')); gate.setDirty(true);
    expect(() => gate.rollback()).toThrow('Changes must finish saving');
    gate.setDirty(false); gate.setSaving(true);
    expect(() => gate.rollback()).toThrow('Changes must finish saving');
    expect(gate.paused).toBe(false); expect(gate.active?.releaseId).toBe('two');
  });
});
describe('app bridge boundaries', () => {
  function setup() { const drive = new FakeDrive(); const gate = new ReleaseGate(vi.fn()); const bridge = createBridge({ google: drive.client, workspace: drive.workspace, channel: 'test-channel-123456', gate, session: { email: 'owner@example.com', name: 'Owner' }, onState: vi.fn() }); return { drive, gate, bridge }; }
  const msg = (method: string, args?: unknown) => JSON.stringify({ channel: 'test-channel-123456', id: '1', method, args });
  it('drops unknown methods and stale sessions', async () => {
    const { bridge, drive } = setup(); expect(await bridge.handle(msg('google.token'))).toBeNull(); expect(await bridge.handle(JSON.stringify({ channel: 'another-channel-123', id: '1', method: 'state.read' }))).toBeNull(); expect(drive.calls).toHaveLength(0);
  });
  it('prevents reading attachments from another folder', async () => {
    const { bridge } = setup(); const response = await bridge.handle(msg('files.read', 'manifest')); expect(response?.error?.code).toBe('ACCESS_DENIED');
  });
  it('releases the mutation dirty flag on a rejected save', async () => {
    const { bridge, gate, drive } = setup(); drive.revision = 2;
    const response = await bridge.handle(msg('state.save', { data: { count: 4 }, revision: '1' })); expect(response?.error?.code).toBe('CONFLICT'); expect(gate.dirty).toBe(false); expect(gate.saving).toBe(false); expect(drive.data.count).toBe(0);
  });
  it('leaves optimistic save errors to the SDK and reports only its final failure', async () => {
    const drive = new FakeDrive(), gate = new ReleaseGate(vi.fn()), onError = vi.fn(), onDropped = vi.fn(), onState = vi.fn();
    const bridge = createBridge({ google: drive.client, workspace: drive.workspace, channel: 'test-channel-123456', gate, session: { email: 'owner@example.com', name: 'Owner' }, onState, onError, onDropped });
    drive.revision = 2;
    const rejected = await bridge.handle(msg('state.apply', { data: { count: 4 }, revision: '1' }));
    expect(rejected?.error?.code).toBe('CONFLICT'); expect(onError).not.toHaveBeenCalled();
    // The fresh state is still broadcast, so the SDK can apply its changes again without another read.
    expect(onState).toHaveBeenLastCalledWith({ data: { count: 0 }, revision: '2' });
    expect((await bridge.handle(msg('state.apply', { data: { count: 4 }, revision: '2' })))?.result).toEqual({ data: { count: 4 }, revision: '3' });
    expect((await bridge.handle(msg('state.dropped', { count: 3, code: 'SAVE_PENDING' })))?.result).toBe(true);
    expect(onDropped).toHaveBeenCalledWith({ count: 3, code: 'SAVE_PENDING' });
    for (const invalid of [{ count: 0, code: 'X' }, { count: 1, code: 'free text <b>' }, { count: 1, code: 'X', message: 'app text' }]) expect((await bridge.handle(msg('state.dropped', invalid)))?.error?.code).toBe('INVALID_REQUEST');
    expect(onDropped).toHaveBeenCalledOnce();
  });
  it('exposes only scoped account information, never tokens', async () => {
    const { bridge } = setup(); const response = await bridge.handle(msg('session')); expect(response?.result).toEqual({ name: 'Owner', email: 'owner@example.com', isOwner: true, appId: 'test-app' }); expect(JSON.stringify(response)).not.toContain('token');
  });
  it('ignores all calls after the view is disposed', async () => { const { bridge, drive } = setup(); bridge.dispose(); expect(await bridge.handle(msg('state.read'))).toBeNull(); expect(drive.calls).toHaveLength(0); });
  it('drops conflict refreshes and responses when disposed while the refresh is in flight', async () => {
    const drive = new FakeDrive(); drive.revision = 2;
    let releaseRead!: () => void; let readStarted!: () => void;
    const blocked = new Promise<void>(resolve => { releaseRead = resolve; });
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    let reads = 0;
    const google = new GoogleClient({ get: async () => 'token' }, async (input, init) => {
      const response = await drive.fetch(input, init);
      if (++reads === 2) { readStarted(); await blocked; }
      return response;
    });
    const onState = vi.fn();
    const bridge = createBridge({ google, workspace: drive.workspace, channel: 'test-channel-123456', gate: new ReleaseGate(vi.fn()), session: { email: 'owner@example.com', name: 'Owner' }, onState });
    const save = bridge.handle(msg('state.save', { data: { count: 4 }, revision: '1' }));
    await started; bridge.dispose(); releaseRead();
    await expect(save).resolves.toBeNull(); expect(onState).not.toHaveBeenCalled();
    expect(drive.calls.every(call => call.method === 'GET')).toBe(true);
  });
  it('does not broadcast an older read after a concurrent save completes', async () => {
    const drive = new FakeDrive();
    let releaseRead!: () => void; let readStarted!: () => void;
    const blocked = new Promise<void>(resolve => { releaseRead = resolve; });
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    let first = true;
    const google = new GoogleClient({ get: async () => 'token' }, async (input, init) => {
      const response = await drive.fetch(input, init);
      if (first) { first = false; readStarted(); await blocked; }
      return response;
    });
    const onState = vi.fn();
    const bridge = createBridge({ google, workspace: drive.workspace, channel: 'test-channel-123456', gate: new ReleaseGate(vi.fn()), session: { email: 'owner@example.com', name: 'Owner' }, onState });
    const read = bridge.handle(msg('state.read')); await started;
    await bridge.handle(msg('state.save', { data: { count: 1 }, revision: '1' }));
    releaseRead(); await read;
    expect(onState).toHaveBeenCalledOnce();
    expect(onState).toHaveBeenLastCalledWith({ data: { count: 1 }, revision: '2' });
  });
  it('blocks direct network and frames and initializes the SDK before app code', () => {
    const html = runtimeHtml(bundle('one'), 'test-channel-123456');
    expect(html).toContain("connect-src 'none'"); expect(html).toContain("frame-src 'none'");
    expect(html).toContain('window.app='); expect(html).toContain('<h1>App');
    expect(html.indexOf('window.app=')).toBeLessThan(html.indexOf('<h1>App'));
  });
  it('only marks actual app edits dirty, not every input event', async () => {
    const document = new EventTarget();
    const postMessage = vi.fn();
    const window = Object.assign(new EventTarget(), { ReactNativeWebView: { postMessage } }) as any;
    runInNewContext(sdkScript('test-channel-123456'), { window, document, setTimeout, clearTimeout });
    document.dispatchEvent(new Event('input'));
    expect(postMessage).not.toHaveBeenCalled();
    const marked = window.app.lifecycle.setDirty(true);
    const request = JSON.parse(postMessage.mock.calls[0][0]);
    expect(request).toMatchObject({ method: 'dirty', args: true });
    window.__pocketReceive({ id: request.id, result: true });
    await marked;
  });
});
describe('state subscription refreshes', () => {
  function setup() {
    const postMessage = vi.fn();
    const window = Object.assign(new EventTarget(), { ReactNativeWebView: { postMessage } }) as any;
    runInNewContext(sdkScript('test-channel-123456'), { window, setTimeout, clearTimeout });
    return { window, postMessage };
  }
  it('deduplicates revisions, delivers new revisions even for unchanged data, and unsubscribes', () => {
    const { window } = setup();
    const render = vi.fn();
    const stop = window.app.state.subscribe(render);
    const refresh = (revision: string, count: number) => window.__pocketReceive({ event: 'state', state: { data: { count }, revision } });
    refresh('one', 0); refresh('one', 0); refresh('one', 0);
    expect(render).toHaveBeenCalledOnce();
    refresh('two', 0); refresh('two', 0);
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenLastCalledWith({ data: { count: 0 }, revision: 'two', pending: 0 });
    refresh('three', 1); refresh('three', 1);
    expect(render).toHaveBeenCalledTimes(3);
    expect(render).toHaveBeenLastCalledWith({ data: { count: 1 }, revision: 'three', pending: 0 });
    stop(); refresh('four', 2);
    expect(render).toHaveBeenCalledTimes(3);
  });
  it('still resolves explicit reads and saves without repeating subscription updates', async () => {
    const { window, postMessage } = setup();
    const render = vi.fn();
    window.app.state.subscribe(render);
    const current = { data: { count: 0 }, revision: 'one' };
    window.__pocketReceive({ event: 'state', state: current });
    const read = window.app.state.read();
    const request = JSON.parse(postMessage.mock.calls.at(-1)![0]);
    window.__pocketReceive({ event: 'state', state: current });
    window.__pocketReceive({ id: request.id, result: current });
    await expect(read).resolves.toEqual({ ...current, pending: 0 });
    expect(render).toHaveBeenCalledOnce();
    const saved = { data: { count: 1 }, revision: 'two' };
    const save = window.app.state.save(saved.data, current.revision);
    const saveRequest = JSON.parse(postMessage.mock.calls.at(-1)![0]);
    window.__pocketReceive({ event: 'state', state: saved });
    window.__pocketReceive({ id: saveRequest.id, result: saved });
    await Promise.resolve();
    expect(JSON.parse(postMessage.mock.calls.at(-1)![0]).method).toBe('state.save');
    await expect(save).resolves.toEqual(saved);
    window.__pocketReceive({ event: 'state', state: saved });
    expect(render).toHaveBeenCalledTimes(2);
  });
});
describe('poll lifecycle', () => {
  it('pauses between runs without interrupting in-flight work and resumes explicitly', async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    const task = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; })).mockResolvedValue(undefined);
    const loop = new PollLoop(3000, task, vi.fn());
    loop.start(); await vi.advanceTimersByTimeAsync(0);
    let paused = false;
    const pause = loop.pause().then(() => { paused = true; });
    await vi.advanceTimersByTimeAsync(6000);
    expect(paused).toBe(false); expect(task).toHaveBeenCalledOnce();
    complete(); await pause;
    await vi.advanceTimersByTimeAsync(6000);
    expect(task).toHaveBeenCalledOnce();
    loop.start(); await vi.advanceTimersByTimeAsync(0);
    expect(task).toHaveBeenCalledTimes(2);
    loop.stop(); vi.useRealTimers();
  });
  it('backs off errors, resumes the base interval after success, and stops', async () => {
    vi.useFakeTimers(); const task = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined); const error = vi.fn(); const loop = new PollLoop(3000, task, error); loop.start(); await vi.advanceTimersByTimeAsync(0); expect(error).toHaveBeenCalledOnce(); await vi.advanceTimersByTimeAsync(5999); expect(task).toHaveBeenCalledOnce(); await vi.advanceTimersByTimeAsync(1); expect(task).toHaveBeenCalledTimes(2); await vi.advanceTimersByTimeAsync(3000); expect(task).toHaveBeenCalledTimes(3); loop.stop(); await vi.advanceTimersByTimeAsync(60000); expect(task).toHaveBeenCalledTimes(3);
  });
});

describe('sectioned state through the bridge', () => {
  const msg = (method: string, args?: unknown) => JSON.stringify({ channel: 'test-channel-123456', id: '1', method, args });
  async function setup(options: { online?: () => boolean } = {}) {
    const drive = new SectionedDrive(), file = drive.add('State', 'application/vnd.google-apps.document'), cache = new SharedCache(memoryCacheStorage());
    const scope = () => cache.scope({ account: 'alice', app: 'app', document: file.id });
    const first = new SectionedState(drive.client, file.id, 'app', 'state', scope());
    const initial = await first.initialize({ count: 0, other: 'keep' }); await first.document.settled();
    // A new session with nothing in memory.
    const state = new SectionedState(drive.client, file.id, 'app', 'state', scope()), onState = vi.fn(), onError = vi.fn(), gate = new ReleaseGate(vi.fn());
    const bridge = createBridge({ google: drive.client, workspace: fixture(), channel: 'test-channel-123456', gate, session: { email: 'owner@example.com', name: 'Owner' }, state, viewState: () => state.view(), onState, onError, ...options });
    const other = new SectionedState(drive.client, file.id, 'app');
    drive.reads = []; drive.mutations = [];
    return { drive, file, state, bridge, onState, onError, initial, other, gate };
  }
  it('answers the first read from the cached view and delivers Google’s newer state afterwards', async () => {
    const s = await setup();
    const seen = await s.other.read(); const newer = await s.other.save({ ...seen.data as object, other: 'theirs' }, seen.revision);
    s.drive.reads = [];
    const response = await s.bridge.handle(msg('state.read'));
    expect(response?.result).toEqual(s.initial);
    await vi.waitFor(() => expect(s.onState).toHaveBeenCalledWith({ data: { count: 0, other: 'theirs' }, revision: newer.revision }));
    expect(s.onError).not.toHaveBeenCalled();
    // Later reads are ordinary: nothing changed, so the document is not read again.
    s.drive.reads = [];
    expect((await s.bridge.handle(msg('state.read')))?.result).toEqual({ data: { count: 0, other: 'theirs' }, revision: newer.revision });
    expect(s.drive.reads).toHaveLength(0);
  });
  it('sends nothing newer to the app when the cached view is still current, and saves from the stored copy at once', async () => {
    const s = await setup();
    expect((await s.bridge.handle(msg('state.read')))?.result).toEqual(s.initial);
    await s.bridge.readState();
    expect(s.onState).toHaveBeenCalledTimes(1); expect(s.onState).toHaveBeenCalledWith(s.initial);
    expect(s.drive.reads).toHaveLength(0);
    const saved = await s.bridge.handle(msg('state.apply', { data: { count: 1, other: 'keep' }, revision: s.initial.revision }));
    expect(saved?.result).toMatchObject({ data: { count: 1, other: 'keep' } });
    expect(s.drive.reads).toHaveLength(0); expect(s.drive.mutations).toHaveLength(1);
  });
  it('keeps showing the cached view when Google cannot be reached, and refuses a save without sending it', async () => {
    const s = await setup();
    vi.spyOn(s.drive.client, 'request').mockRejectedValue(new BranchError('OFFLINE', 'Could not reach Google.'));
    vi.spyOn(s.drive.client, 'metadata').mockRejectedValue(new BranchError('OFFLINE', 'Could not reach Google.'));
    expect((await s.bridge.handle(msg('state.read')))?.result).toEqual(s.initial);
    await expect(s.bridge.readState()).resolves.toEqual(s.initial);
    expect(s.state.offline).toBe(true); expect(s.onError).not.toHaveBeenCalled();
    const refused = await s.bridge.handle(msg('state.apply', { data: { count: 1, other: 'keep' }, revision: s.initial.revision }));
    expect(refused?.error?.code).toBe('OFFLINE'); expect(s.drive.mutations).toHaveLength(0); expect(s.gate.saving).toBe(false);
  });
  it('refuses a save before sending anything when the device is known to be offline', async () => {
    let connected = false;
    const s = await setup({ online: () => connected });
    for (const method of ['state.apply', 'state.save']) expect((await s.bridge.handle(msg(method, { data: { count: 1, other: 'keep' }, revision: s.initial.revision })))?.error?.code).toBe('OFFLINE');
    expect((await s.bridge.handle(msg('state.patch', { patch: { set: { count: 1 } }, revision: s.initial.revision })))?.error?.code).toBe('OFFLINE');
    expect(s.drive.reads).toHaveLength(0); expect(s.drive.mutations).toHaveLength(0); expect(s.gate.saving).toBe(false);
    connected = true;
    expect((await s.bridge.handle(msg('state.apply', { data: { count: 1, other: 'keep' }, revision: s.initial.revision })))?.result).toMatchObject({ data: { count: 1 } });
  });
  it('merges a direct save by field after a rejection, and leaves a queued update to the SDK', async () => {
    const s = await setup();
    await s.bridge.handle(msg('state.read'));
    const seen = await s.other.read(); await s.other.save({ ...seen.data as object, other: 'theirs' }, seen.revision);
    const queued = await s.bridge.handle(msg('state.apply', { data: { count: 1, other: 'keep' }, revision: s.initial.revision }));
    expect(queued?.error?.code).toBe('CONFLICT');
    const latest = (await s.other.read());
    expect(latest.data).toEqual({ count: 0, other: 'theirs' });
    // The same proposal as a direct snapshot, from a session that still knows what it started from.
    const fresh = await setup(); await fresh.bridge.handle(msg('state.read'));
    const before = await fresh.other.read(); await fresh.other.save({ ...before.data as object, other: 'theirs' }, before.revision);
    const direct = await fresh.bridge.handle(msg('state.save', { data: { count: 1, other: 'keep' }, revision: fresh.initial.revision }));
    expect(direct?.result).toMatchObject({ data: { count: 1, other: 'theirs' } });
    expect((await fresh.other.read()).data).toEqual({ count: 1, other: 'theirs' });
  });
});

describe('optimistic updates', () => {
  // A scripted runner. `answer` decides how each bridge request is settled.
  function app(answer: (request: any, runner: { reply(result: unknown): void; reject(code: string): void; push(state: unknown): void }) => void, pace = 0) {
    const sent: any[] = []; let window: any;
    const postMessage = (raw: string) => {
      const request = JSON.parse(raw); sent.push(request);
      queueMicrotask(() => answer(request, {
        reply: result => window.__pocketReceive({ id: request.id, result }),
        reject: code => window.__pocketReceive({ id: request.id, error: { code, message: code } }),
        push: state => window.__pocketReceive({ event: 'state', state }),
      }));
    };
    window = Object.assign(new EventTarget(), { ReactNativeWebView: { postMessage } });
    runInNewContext(sdkScript('test-channel-123456', pace), { window, setTimeout, clearTimeout });
    const of = (method: string) => sent.filter(request => request.method === method);
    return { window, sent, of };
  }
  const increment = (data: any) => ({ ...data, count: data.count + 1 });

  it('shows a change before Google answers and saves it with one request and no read', async () => {
    let finish!: () => void;
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.apply') finish = () => runner.reply({ data: request.args.data, revision: 'r2' });
      else runner.reply(true);
    });
    const views: any[] = []; window.app.state.subscribe((state: any) => views.push(state));
    window.__pocketReceive({ event: 'state', state: { data: { count: 0 }, revision: 'r1' } });
    await expect(window.app.state.update(increment)).resolves.toEqual({ data: { count: 1 }, revision: 'r1', pending: 1 });
    expect(views.at(-1)).toEqual({ data: { count: 1 }, revision: 'r1', pending: 1 });
    await vi.waitFor(() => expect(of('state.apply')).toHaveLength(1));
    expect(of('state.apply')[0].args).toEqual({ data: { count: 1 }, revision: 'r1' });
    expect(of('state.read')).toHaveLength(0);
    finish();
    await expect(window.app.state.saved()).resolves.toEqual({ data: { count: 1 }, revision: 'r2', pending: 0 });
    expect(views.at(-1)).toEqual({ data: { count: 1 }, revision: 'r2', pending: 0 });
  });
  it('holds a device function call until the changes before it are saved', async () => {
    let finish!: () => void;
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.apply') finish = () => runner.reply({ data: request.args.data, revision: 'r2' });
      else runner.reply(request.method === 'functions.call' ? { ok: true } : true);
    });
    window.__pocketReceive({ event: 'state', state: { data: { count: 0 }, revision: 'r1' } });
    await window.app.state.update(increment);
    const called = window.app.functions.call('sync');
    await vi.waitFor(() => expect(of('state.apply')).toHaveLength(1));
    expect(of('functions.call')).toHaveLength(0);
    finish();
    await expect(called).resolves.toEqual({ ok: true });
    expect(of('functions.call')[0].args).toEqual({ id: 'sync', input: null });
    // With nothing unsaved it goes out at once.
    await window.app.functions.call('sync', { n: 1 }); expect(of('functions.call')).toHaveLength(2);
  });
  it('sends changes made during a save together in the next request, based on its receipt', async () => {
    const releases: (() => void)[] = [];
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.read') runner.reply({ data: { count: 0 }, revision: 'r1' });
      else if (request.method === 'state.apply') releases.push(() => runner.reply({ data: request.args.data, revision: `r${of('state.apply').length + 1}` }));
      else runner.reply(true);
    });
    await window.app.state.update(increment);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    for (let tap = 0; tap < 3; tap++) await window.app.state.update(increment);
    await expect(window.app.state.read()).resolves.toEqual({ data: { count: 4 }, revision: 'r1', pending: 4 });
    expect(of('state.apply')).toHaveLength(1);
    releases[0]();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(of('state.apply')[1].args).toEqual({ data: { count: 4 }, revision: 'r2' });
    releases[1]();
    await expect(window.app.state.saved()).resolves.toMatchObject({ data: { count: 4 }, pending: 0 });
    expect(of('state.apply')).toHaveLength(2); expect(of('state.read')).toHaveLength(1);
  });
  it('applies a rejected change again on the fresh state the runner broadcasts, without another read', async () => {
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.read') runner.reply({ data: { count: 0, keep: 'old' }, revision: 'r1' });
      else if (request.method !== 'state.apply') runner.reply(true);
      else if (of('state.apply').length === 1) { runner.push({ data: { count: 5, keep: 'newer' }, revision: 'r2' }); runner.reject('CONFLICT'); }
      else runner.reply({ data: request.args.data, revision: 'r3' });
    });
    await window.app.state.update(increment);
    await expect(window.app.state.saved()).resolves.toEqual({ data: { count: 6, keep: 'newer' }, revision: 'r3', pending: 0 });
    expect(of('state.apply')).toHaveLength(2); expect(of('state.apply')[1].args.revision).toBe('r2');
    expect(of('state.read')).toHaveLength(1); expect(of('state.dropped')).toHaveLength(0);
  });
  it.each(['SAVE_PENDING', 'ACCESS_DENIED'])('fails loudly on %s: drops every unsaved change, restores the saved view and never repeats the save', async code => {
    let release!: () => void;
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.read') runner.reply({ data: { count: 0 }, revision: 'r1' });
      else if (request.method === 'state.apply') release = () => runner.reject(code);
      else runner.reply(true);
    });
    const views: any[] = []; window.app.state.subscribe((state: any) => views.push(state));
    await window.app.state.update(increment);
    await vi.waitFor(() => expect(of('state.apply')).toHaveLength(1));
    await window.app.state.update(increment); await window.app.state.update(increment);
    expect(views.at(-1)).toEqual({ data: { count: 3 }, revision: 'r1', pending: 3 });
    const saved = window.app.state.saved(); release();
    await expect(saved).rejects.toMatchObject({ code });
    expect(views.at(-1)).toEqual({ data: { count: 0 }, revision: 'r1', pending: 0 });
    await vi.waitFor(() => expect(of('state.dropped')).toHaveLength(1));
    expect(of('state.dropped')[0].args).toEqual({ count: 3, code });
    expect(of('state.apply')).toHaveLength(1);
    // The next change starts from the saved state and is sent normally.
    await window.app.state.update(increment);
    await vi.waitFor(() => expect(of('state.apply')).toHaveLength(2));
    expect(of('state.apply')[1].args).toEqual({ data: { count: 1 }, revision: 'r1' });
  });
  it('gives up after three revision rejections', async () => {
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.read') runner.reply({ data: { count: 0 }, revision: `r${of('state.read').length}` });
      else if (request.method === 'state.apply') runner.reject('CONFLICT');
      else runner.reply(true);
    });
    await window.app.state.update(increment);
    await expect(window.app.state.saved()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(of('state.apply')).toHaveLength(3);
    await vi.waitFor(() => expect(of('state.dropped')[0]?.args).toEqual({ count: 1, code: 'CONFLICT' }));
  });
  it('waits when the runner is busy with another write instead of dropping the change', async () => {
    vi.useFakeTimers();
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.read') runner.reply({ data: { count: 0 }, revision: 'r1' });
      else if (request.method !== 'state.apply') runner.reply(true);
      else if (of('state.apply').length === 1) runner.reject('BUSY');
      else runner.reply({ data: request.args.data, revision: 'r2' });
    });
    await window.app.state.update(increment);
    await vi.advanceTimersByTimeAsync(600);
    await expect(window.app.state.saved()).resolves.toMatchObject({ data: { count: 1 }, revision: 'r2' });
    expect(of('state.apply')).toHaveLength(2); expect(of('state.dropped')).toHaveLength(0);
  });
  it('starts saves at least one pace apart and keeps the app open while a change waits', async () => {
    vi.useFakeTimers();
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.read') runner.reply({ data: { count: 0 }, revision: 'r1' });
      else if (request.method === 'state.apply') runner.reply({ data: request.args.data, revision: `r${of('state.apply').length + 1}` });
      else runner.reply(true);
    }, 1000);
    await window.app.state.update(increment);
    await vi.advanceTimersByTimeAsync(10);
    expect(of('state.apply')).toHaveLength(1);
    await window.app.state.update(increment);
    await vi.advanceTimersByTimeAsync(500);
    expect(of('state.apply')).toHaveLength(1);
    expect(of('dirty').at(-1).args).toBe(true);
    // The app cannot release the close guard while its change is still waiting.
    void window.app.lifecycle.setDirty(false);
    expect(of('dirty').at(-1).args).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    expect(of('state.apply')).toHaveLength(2);
    expect(of('state.apply')[1].args).toEqual({ data: { count: 2 }, revision: 'r2' });
  });
  it('moves waiting changes onto a newer state from polling and skips changes that no longer apply', async () => {
    const { window, of } = app((request, runner) => {
      if (request.method === 'state.apply') runner.reply({ data: request.args.data, revision: 'r3' });
      else runner.reply(true);
    });
    const views: any[] = []; window.app.state.subscribe((state: any) => views.push(state));
    window.__pocketReceive({ event: 'state', state: { data: { count: 0 }, revision: 'r1' } });
    const unchanged = await window.app.state.update((data: any) => data);
    expect(unchanged).toEqual({ data: { count: 0 }, revision: 'r1', pending: 0 }); expect(of('state.apply')).toHaveLength(0);
    window.__pocketReceive({ event: 'state', state: { data: { count: 7 }, revision: 'r2' } });
    expect(views.at(-1)).toEqual({ data: { count: 7 }, revision: 'r2', pending: 0 });
    await window.app.state.update(increment);
    await expect(window.app.state.saved()).resolves.toEqual({ data: { count: 8 }, revision: 'r3', pending: 0 });
    expect(of('state.apply')[0].args).toEqual({ data: { count: 8 }, revision: 'r2' });
  });
});


describe('Tiny has no push notification capability', () => {
  it('omits the SDK API and rejects legacy push bridge requests without invoking transport', async () => {
    const window: any = { addEventListener: vi.fn(), parent: { postMessage: vi.fn() } };
    runInNewContext(sdkScript('tiny-no-push-channel'), { window, document: new EventTarget(), setTimeout, clearTimeout });
    expect(window.app).not.toHaveProperty('notifications');
    const drive = new FakeDrive(), read = vi.fn(async () => ({ data: {}, revision: 'r1' })), save = vi.fn();
    const bridge = createBridge({ channel: 'tiny-no-push-channel', google: drive.client, workspace: drive.workspace, state: { read, save }, gate: new ReleaseGate(vi.fn()), session: { email: 'a@example.com', name: 'A' }, onState() {} });
    for (const method of ['notifications.recipients', 'notifications.send']) {
      expect(await bridge.handle(JSON.stringify({ channel: 'tiny-no-push-channel', id: '1', method, args: { recipientIds: ['phone'], title: 'Hi', body: 'Hello' } }))).toBeNull();
    }
    expect(read).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
  });
});

describe('read-only bridge permissions', () => {
  it('denies privileged requests before any transport or write dependency runs', async () => {
    const read = vi.fn(async () => ({ data: { trips: [] }, revision: 'readonly:r' })); const save = vi.fn(); const onState = vi.fn();
    const gate = new ReleaseGate(vi.fn());
    const bridge = createBridge({ channel: 'readonly-channel-12345', workspace: new FakeDrive().workspace, state: { read, save }, gate, readOnly: true, session: { email: '', name: 'Read-only viewer' }, onState });
    const message = (method: string, args?: unknown) => JSON.stringify({ channel: 'readonly-channel-12345', id: '1', method, args });
    for (const method of ['state.save', 'files.list', 'files.read', 'files.write']) expect(await bridge.handle(message(method, { readOnly: false }))).toMatchObject({ error: { code: 'READ_ONLY' } });
    expect(read).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled(); expect(onState).not.toHaveBeenCalled(); expect(gate.dirty).toBe(false); expect(gate.saving).toBe(false);
    expect(await bridge.handle(message('dirty', true))).toMatchObject({ result: true }); expect(gate.dirty).toBe(false);
    expect(await bridge.handle(message('session'))).toMatchObject({ result: { access: 'read-only', isOwner: false, email: '' } });
    expect(await bridge.handle(message('state.read'))).toMatchObject({ result: { data: { trips: [] } } }); expect(read).toHaveBeenCalledOnce();
    bridge.dispose(); expect(await bridge.handle(message('state.read'))).toBeNull(); expect(read).toHaveBeenCalledOnce();
  });
});

describe('scheduler mutation lease', () => {
  it('blocks writes and calls while preserving reads, drafts, edit access and the saving guard', async () => {
    const drive = new FakeDrive(), gate = new ReleaseGate(vi.fn());
    let busy = true;
    const executeFunction = vi.fn(async () => ({ called: true }));
    const bridge = createBridge({ channel: 'scheduler-channel-123', google: drive.client, workspace: drive.workspace, gate,
      get busy() { return busy; }, session: { email: '', name: 'This device' }, executeFunction, onState() {} });
    const message = (method: string, args?: unknown) => JSON.stringify({ channel: 'scheduler-channel-123', id: method, method, args });
    gate.setSaving(true);
    for (const method of ['state.save', 'state.patch', 'functions.call', 'files.write', 'files.writeMany', 'files.begin', 'files.append', 'files.commit', 'files.abort', 'files.ack']) {
      expect(await bridge.handle(message(method, {}))).toMatchObject({ error: { code: 'BUSY' } });
    }
    expect(drive.calls).toEqual([]); expect(executeFunction).not.toHaveBeenCalled();
    expect(gate.saving).toBe(true);
    expect(await bridge.handle(message('dirty', true))).toMatchObject({ result: true });
    expect(gate.dirty).toBe(true);
    expect(await bridge.handle(message('state.read'))).toHaveProperty('result');
    expect(await bridge.handle(message('session'))).toMatchObject({ result: { isOwner: true } });
    busy = false; gate.setSaving(false);
    expect(await bridge.handle(message('functions.call', { id: 'pick-one', input: null }))).toMatchObject({ result: { called: true } });
    expect(executeFunction).toHaveBeenCalledOnce();
  });
});
