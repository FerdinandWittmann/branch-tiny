import { describe, expect, it, vi } from 'vitest';
import { DocumentState, GoogleClient, decodeDocument } from '@branch/core';
import { FakeDrive, json } from './helpers';

describe('revision-checked JSON state', () => {
  it('accepts one of two writers and preserves the first save', async () => {
    const drive = new FakeDrive(); const a = new DocumentState(drive.client, 'state'); const b = new DocumentState(drive.client, 'state');
    const [first, second] = await Promise.all([a.read(), b.read()]);
    await expect(a.save({ count: 1 }, first.revision)).resolves.toEqual({ data: { count: 1 }, revision: '2' });
    await expect(b.save({ count: 2 }, second.revision)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(drive.data).toEqual({ count: 1 });
  });
  it('closes the race between preflight and write using requiredRevisionId', async () => {
    const drive = new FakeDrive(); const state = new DocumentState(drive.client, 'state'); const base = await state.read();
    drive.mutateBeforeSave = true;
    await expect(state.save({ count: 2 }, base.revision)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(drive.data).toEqual({ count: 999 });
    const write = drive.calls.find(c => c.method === 'POST')!;
    expect(write.body).toMatchObject({ writeControl: { requiredRevisionId: '1' } });
  });
  it('replaces text atomically in the correct tab with UTF-16 indices', async () => {
    const drive = new FakeDrive(); drive.data = { name: 'A 🦋 B' }; const state = new DocumentState(drive.client, 'state');
    const previous = JSON.stringify({ format: 1, data: drive.data }); const base = await state.read();
    await state.save({ name: 'C' }, base.revision);
    const body: any = drive.calls.find(c => c.method === 'POST')?.body;
    expect(body.requests[0]).toEqual({ deleteContentRange: { range: { startIndex: 1, endIndex: previous.length + 1, tabId: 't1' } } });
    expect(body.requests[1]).toMatchObject({ insertText: { location: { index: 1, tabId: 't1' } } });
  });
  it('rejects oversized state before any network operation', async () => {
    const drive = new FakeDrive(); const state = new DocumentState(drive.client, 'state');
    await expect(state.save({ text: 'a'.repeat(270000) }, '1')).rejects.toMatchObject({ code: 'TOO_LARGE' }); expect(drive.calls).toHaveLength(0);
  });
  it('refuses invalid state and never silently resets it', async () => {
    const fetcher = vi.fn(async () => json({ revisionId: '1', body: { content: [{ endIndex: 5, paragraph: { elements: [{ textRun: { content: 'oops\n' } }] } }] } }));
    const state = new DocumentState(new GoogleClient({ get: async () => 'token' }, fetcher), 'state');
    await expect(state.read()).rejects.toMatchObject({ code: 'INVALID_DATA' });
    await expect(state.save({}, '1')).rejects.toMatchObject({ code: 'INVALID_DATA' });
    expect(fetcher.mock.calls.every(([, init]: any) => !init?.method)).toBe(true);
  });
  it.each([null, undefined, {}, { writeControl: { requiredRevisionId: 2 } }, { writeControl: { requiredRevisionId: '' } }])('treats a missing or invalid save receipt as uncertain: %j', async receipt => {
    const drive = new FakeDrive();
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await drive.fetch(input, init);
      return init?.method === 'POST' ? receipt === undefined ? new Response('') : json(receipt) : response;
    });
    const state = new DocumentState(new GoogleClient({ get: async () => 'token' }, fetcher), 'state');
    await expect(state.save({ count: 1 }, '1')).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(drive.data).toEqual({ count: 1 });
    expect(drive.calls.filter(call => call.method === 'POST')).toHaveLength(1);
  });
  it('rejects multiple tabs and rich content', () => {
    expect(() => decodeDocument({ revisionId: '1', tabs: [{}, {}] })).toThrow('exactly one');
    expect(() => decodeDocument({ revisionId: '1', body: { content: [{ endIndex: 5 } as any] } })).toThrow('non-text');
  });
});

describe('Google request failure semantics', () => {
  it('never retries a server error for a mutation', async () => {
    const fetcher = vi.fn(async () => json({}, 503)); const google = new GoogleClient({ get: async () => 'token' }, fetcher);
    await expect(google.updateText('x', '{}')).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' }); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('never retries an unreadable success receipt after a mutation', async () => {
    const fetcher = vi.fn(async () => new Response('committed but unreadable', { status: 200 }));
    const google = new GoogleClient({ get: async () => 'token' }, fetcher);
    await expect(google.updateText('x', '{}')).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('keeps invalid read JSON distinct from an uncertain write', async () => {
    const google = new GoogleClient({ get: async () => 'token' }, async () => new Response('invalid JSON'));
    await expect(google.request('/drive/v3/about')).rejects.toMatchObject({ code: 'INVALID_DATA' });
  });
  it.each([new Headers({ 'Content-Type': 'application/json', Authorization: 'stale' }), [['Content-Type', 'application/json'], ['Authorization', 'stale']] as [string, string][]])('preserves supported header input and replaces authorization', async headers => {
    const fetcher = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => json({ ok: true }));
    const google = new GoogleClient({ get: async () => 'token' }, fetcher);
    await google.request('/drive/v3/about', { headers });
    const sent = new Headers(fetcher.mock.calls[0][1]?.headers);
    expect(sent.get('Content-Type')).toBe('application/json'); expect(sent.get('Authorization')).toBe('Bearer token');
  });
  it('refreshes a rejected token once and calls the proper Docs host', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json({ ok: true })); const invalidate = vi.fn();
    const google = new GoogleClient({ get: async () => 'token', invalidate }, fetcher);
    await expect(google.request('/docs/v1/documents/x')).resolves.toEqual({ ok: true });
    expect(invalidate).toHaveBeenCalledOnce(); expect(fetcher.mock.calls[1][0]).toBe('https://docs.googleapis.com/v1/documents/x');
  });
  it('labels inaccessible files and rate limits for the UI', async () => {
    for (const [status, code] of [[403, 'ACCESS_DENIED'], [404, 'ACCESS_DENIED'], [429, 'RATE_LIMIT']] as const) {
      await expect(new GoogleClient({ get: async () => 'token' }, async () => json({}, status)).download('x')).rejects.toMatchObject({ code });
    }
  });
  it('rejects arbitrary API hosts before exposing credentials', async () => {
    const tokens = { get: vi.fn() }; const client = new GoogleClient(tokens);
    await expect(client.request('https://evil.example')).rejects.toThrow(); expect(tokens.get).not.toHaveBeenCalled();
  });
});
