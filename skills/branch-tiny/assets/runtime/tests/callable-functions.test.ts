import { describe, expect, it, vi } from 'vitest';
import { Bundle, BranchError, ReleaseGate, callDeviceFunction, createBridge, encodeCallableFunctions, encodeScheduledFunctions, readCallableFunctions, readScheduledFunctions } from '@branch/core';
import { buildSnapshot, Source } from '../packages/publisher/src/build';
import { FakeDrive } from './helpers';

const fn = { id: 'echo', title: 'Echo', code: 'var PocketFunction={default:({input})=>input};' };
const bundle = (html = encodeCallableFunctions([fn])): Bundle => ({ format: 1, apiVersion: 1, appId: 'test-app', releaseId: 'release-one', html: html + '<h1>Test</h1>' });
const scheduled = { ...fn, id: 'scheduled', everyMinutes: 15, startsAt: '2026-10-04T12:00:00.000Z' };
const state = { data: { count: 7, keep: true, __pocketSchedules: { protected: true } }, revision: 'r1' };

describe('on-demand device functions', () => {
  it('builds schedule-free functions and keeps mixed schedule metadata readable', async () => {
    const source: Source = { format: 1, config: { appId: 'test-app', apiVersion: 1, title: 'Test', entry: 'src/main.ts', functions: [{ id: 'echo', title: 'Echo', entry: 'src/echo.ts' }] }, files: {
      'src/main.ts': Buffer.from('void window;').toString('base64'),
      'src/echo.ts': Buffer.from('export default ({input})=>input;').toString('base64'),
      'src/index.html': Buffer.from('<h1>Test</h1><!-- branch:script -->').toString('base64'),
    } };
    let built = await buildSnapshot(source);
    expect(readCallableFunctions(built.bundle)[0]).toMatchObject({ id: 'echo', title: 'Echo' });
    expect(readCallableFunctions(built.bundle)[0].code).toContain('PocketFunction');
    expect(readScheduledFunctions(built.bundle)).toEqual([]);
    source.config.scheduledFunctions = [{ id: 'scheduled', title: 'Scheduled', entry: 'src/echo.ts', everyMinutes: 15, startsAt: scheduled.startsAt }];
    built = await buildSnapshot(source);
    expect(readScheduledFunctions(built.bundle)[0].id).toBe('scheduled');
    expect(readCallableFunctions(built.bundle)[0].id).toBe('echo');
    source.config.functions![0].id = 'scheduled';
    await expect(buildSnapshot(source)).rejects.toThrow('unique across the app');
    source.config.functions![0].id = 'missing'; source.config.functions![0].entry = 'src/missing.ts';
    await expect(buildSnapshot(source)).rejects.toThrow('entry is missing');
    source.config.functions![0].entry = '../outside.ts';
    await expect(buildSnapshot(source)).rejects.toThrow('publishable source');
  });
  it('returns JSON with caller input and a state snapshot without altering schedule history', async () => {
    const execute = vi.fn().mockResolvedValue({ answer: 42 });
    const original = structuredClone(state);
    expect(await callDeviceFunction(bundle(), 'echo', { city: 'Vienna' }, state, [], execute, 1000, 'call-id')).toEqual({ answer: 42 });
    expect(execute.mock.calls[0][1]).toEqual({ input: { city: 'Vienna' }, data: { count: 7, keep: true }, now: '1970-01-01T00:00:01.000Z', scheduledAt: '1970-01-01T00:00:01.000Z', runId: 'call-id', trigger: 'on-demand' });
    expect(state).toEqual(original);
    await callDeviceFunction(bundle(encodeScheduledFunctions([scheduled]) + encodeCallableFunctions([fn])), 'scheduled', null, state, [], execute);
    expect(execute.mock.calls[1][0].id).toBe('scheduled');
    expect(state).toEqual(original);
  });
  it('rejects unknown IDs, unreviewed connections and changed purposes before execution', async () => {
    const execute = vi.fn(); const current = bundle();
    await expect(callDeviceFunction(current, 'missing', null, state, [], execute)).rejects.toMatchObject({ code: 'FUNCTION_NOT_FOUND' });
    current.connections = [{ origin: 'https://api.example.com', reason: 'Forecasts' }];
    await expect(callDeviceFunction(current, 'echo', null, state, [], execute)).rejects.toMatchObject({ code: 'CONNECTION_REVIEW_REQUIRED' });
    await expect(callDeviceFunction(current, 'echo', null, state, [{ ...current.connections[0], reason: 'Old purpose', allowed: true }], execute)).rejects.toMatchObject({ code: 'CONNECTION_REVIEW_REQUIRED' });
    expect(execute).not.toHaveBeenCalled();
    execute.mockResolvedValue(null);
    await callDeviceFunction(current, 'echo', null, state, [{ ...current.connections[0], allowed: false }], execute);
    expect(execute).toHaveBeenCalledOnce(); // Denied origins are enforced in worker CSP.
  });
  it('bounds JSON arguments/results and never retries failures', async () => {
    const execute = vi.fn().mockRejectedValue(new BranchError('FUNCTION_FAILED', 'failed'));
    await expect(callDeviceFunction(bundle(), 'echo', null, state, [], execute)).rejects.toThrow('failed');
    expect(execute).toHaveBeenCalledOnce();
    await expect(callDeviceFunction(bundle(), 'echo', 'x'.repeat(256 * 1024), state, [], execute)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(execute).toHaveBeenCalledOnce();
    execute.mockResolvedValue('x'.repeat(1024 * 1024));
    await expect(callDeviceFunction(bundle(), 'echo', null, state, [], execute)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    execute.mockResolvedValue(undefined);
    await expect(callDeviceFunction(bundle(), 'echo', null, state, [], execute)).rejects.toThrow();
  });
  it('ignores app-authored metadata outside the release prefix and rejects ambiguous IDs', async () => {
    expect(readCallableFunctions(bundle('<h1>App</h1>' + encodeCallableFunctions([fn])))).toEqual([]);
    await expect(callDeviceFunction(bundle(encodeScheduledFunctions([{ ...scheduled, id: 'echo' }]) + encodeCallableFunctions([fn])), 'echo', null, state, [], vi.fn())).rejects.toMatchObject({ code: 'FUNCTION_NOT_FOUND' });
  });
});

describe('function bridge', () => {
  const msg = (method: string, args?: unknown) => JSON.stringify({ channel: 'function-test-channel', id: '1', method, args });
  it('prevents duplicate calls and concurrent saves, holds the release and recovers after failure', async () => {
    const drive = new FakeDrive(), gate = new ReleaseGate(() => {}); gate.receive(bundle());
    let reject!: (error: unknown) => void;
    const execute = vi.fn(() => new Promise<any>((_, fail) => { reject = fail; }));
    const bridge = createBridge({ google: drive.client, workspace: drive.workspace, gate, channel: 'function-test-channel', session: { name: 'Owner', email: '' }, onState: vi.fn(), executeFunction: execute });
    const pending = bridge.handle(msg('functions.call', { id: 'echo', input: null }));
    gate.receive({ ...bundle(), releaseId: 'release-two' });
    expect(gate.active?.releaseId).toBe('release-one');
    expect((await bridge.handle(msg('functions.call', { id: 'echo', input: null })))?.error?.code).toBe('BUSY');
    expect((await bridge.handle(msg('state.save', { data: {}, revision: '1' })))?.error?.code).toBe('BUSY');
    expect((await bridge.handle(msg('files.write', { name: 'x', mimeType: 'text/plain', base64: '' })))?.error?.code).toBe('BUSY');
    reject(new BranchError('FUNCTION_FAILED', 'failed'));
    expect((await pending)?.error?.code).toBe('FUNCTION_FAILED');
    expect(gate.saving).toBe(false); expect(gate.active?.releaseId).toBe('release-two');
    execute.mockResolvedValueOnce({ ok: true });
    expect((await bridge.handle(msg('functions.call', { id: 'echo', input: { value: 3 } })))?.result).toEqual({ ok: true });
    expect(execute).toHaveBeenCalledTimes(2); expect(drive.calls).toEqual([]);
  });
  it('lets a read-only caller receive a result while keeping shared writes disabled', async () => {
    const drive = new FakeDrive(); const execute = vi.fn().mockResolvedValue({ ok: true });
    const bridge = createBridge({ workspace: drive.workspace, state: { read: async () => state, save: vi.fn() }, gate: new ReleaseGate(() => {}), channel: 'function-test-channel', session: { name: 'Read-only viewer', email: '' }, onState: vi.fn(), readOnly: true, executeFunction: execute });
    expect((await bridge.handle(msg('functions.call', { id: 'echo', input: null })))?.result).toEqual({ ok: true });
    expect((await bridge.handle(msg('state.save', { data: {}, revision: 'r1' })))?.error?.code).toBe('READ_ONLY');
    expect(drive.calls).toEqual([]);
  });
});
