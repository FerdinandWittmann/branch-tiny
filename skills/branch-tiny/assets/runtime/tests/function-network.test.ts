import { describe, expect, it, vi } from 'vitest';
import { createFunctionNetwork, FunctionHttpTransport, FUNCTION_HTTP_LIMIT } from '@branch/core';
import { toBase64, fromBase64 } from '../packages/core/src/archives';

const connection = { origin: 'https://api.example.com', reason: 'Read forecasts' };
const other = { origin: 'https://other.example.com', reason: 'Forecast redirect' };
const req = (url = `${connection.origin}/data`, extra = {}) => ({ id: '1', url, method: 'GET', headers: [], body: null, redirect: 'follow', ...extra });
const response = (body = 'forecast', init: ResponseInit = {}) => new Response(body, init);
const make = (transport: FunctionHttpTransport, connections = [connection], decisions = connections.map(c => ({ ...c, allowed: true }))) => createFunctionNetwork(connections, decisions, transport);

describe('native device function HTTP policy', () => {
  it('returns non-CORS responses and HTTP errors, omits cookies and bounds the protocol', async () => {
    const transport = vi.fn().mockResolvedValue(response('unavailable', { status: 401, headers: { 'set-cookie': 'private', 'x-api': 'test' } }));
    const network = make(transport);
    const result = await network.request(req());
    expect(result.status).toBe(401); expect(new TextDecoder().decode(fromBase64(result.body))).toBe('unavailable');
    expect(result.headers).not.toContainEqual(['set-cookie', 'private']);
    expect(transport.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'manual', method: 'GET' });
    expect(transport.mock.calls[0][1].signal.aborted).toBe(true);
  });
  it('never sends undeclared, denied, changed-purpose, removed or unsafe URL requests', async () => {
    const transport = vi.fn();
    for (const network of [make(transport, [connection], []), make(transport, [connection], [{ ...connection, allowed: false }]), make(transport, [connection], [{ ...connection, reason: 'Old purpose', allowed: true }]), make(transport, [], [{ ...connection, allowed: true }])]) {
      await expect(network.request(req())).rejects.toMatchObject({ code: 'CONNECTION_DENIED' });
    }
    for (const url of ['http://api.example.com/data', 'https://blocked.example.com/data', 'https://user:password@api.example.com/data', 'file:///etc/passwd', 'https://api.example.com.evil.test/data']) await expect(make(transport).request(req(url))).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
  it('checks every redirect hop before sending and never leaks authorization to another origin', async () => {
    const transport = vi.fn().mockResolvedValueOnce(response('', { status: 302, headers: { location: `${other.origin}/next` } }));
    await expect(make(transport).request(req())).rejects.toMatchObject({ code: 'CONNECTION_DENIED' });
    expect(transport).toHaveBeenCalledOnce();
    transport.mockReset().mockResolvedValueOnce(response('', { status: 307, headers: { location: `${other.origin}/next` } })).mockResolvedValueOnce(response('done'));
    const result = await make(transport, [connection, other]).request(req(undefined, { method: 'POST', body: toBase64(new TextEncoder().encode('payload')), headers: [['authorization', 'Bearer app-token'], ['x-api-key', 'app-key'], ['content-type', 'text/plain']] }));
    expect(result.redirected).toBe(true);
    expect(transport.mock.calls[1][1].headers).toEqual([['content-type', 'text/plain']]);
    expect(new TextDecoder().decode(transport.mock.calls[1][1].body)).toBe('payload');
    expect(transport.mock.calls[1][1].method).toBe('POST');
  });
  it('handles relative redirects, POST-to-GET, manual/error modes and redirect limits', async () => {
    const transport = vi.fn().mockResolvedValueOnce(response('', { status: 303, headers: { location: '/next' } })).mockResolvedValueOnce(response('done'));
    const result = await make(transport).request(req(undefined, { method: 'POST', body: 'eA==', headers: [['content-type', 'text/plain']] }));
    expect(result.url).toBe(`${connection.origin}/next`); expect(transport.mock.calls[1][1]).toMatchObject({ method: 'GET', body: undefined, headers: [] });
    const redirects = vi.fn(() => Promise.resolve(response('', { status: 302, headers: { location: '/next' } })));
    expect((await make(redirects).request(req(undefined, { redirect: 'manual' }))).status).toBe(302);
    await expect(make(redirects).request(req(undefined, { redirect: 'error' }))).rejects.toThrow('disabled');
    redirects.mockClear(); await expect(make(redirects).request(req())).rejects.toThrow('Too many'); expect(redirects).toHaveBeenCalledTimes(6);
  });
  it('rejects credential/control headers, invalid bodies and automatic-redirect transports', async () => {
    const transport = vi.fn();
    for (const name of ['Cookie', 'Host', 'Origin', 'Proxy-Authorization', 'Sec-Fetch-Site', 'Content-Length']) await expect(make(transport).request(req(undefined, { headers: [[name, 'secret']] }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(make(transport).request(req(undefined, { headers: [['x-api', 'x\r\ny']] }))).rejects.toThrow();
    await expect(make(transport).request(req(undefined, { method: 'TRACE' }))).rejects.toThrow();
    await expect(make(transport).request(req(undefined, { body: 'eA==' }))).rejects.toThrow();
    await expect(make(transport).request(req(undefined, { method: 'POST', body: toBase64(new Uint8Array(FUNCTION_HTTP_LIMIT + 1)) }))).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    transport.mockResolvedValue({ ...response(), redirected: true });
    await expect(make(transport).request(req())).rejects.toThrow('Unexpected native redirect');
  });
  it('bounds chunked responses even without a Content-Length', async () => {
    const transport = vi.fn().mockResolvedValue(response('x'.repeat(FUNCTION_HTTP_LIMIT + 1)));
    await expect(make(transport).request(req())).rejects.toMatchObject({ code: 'TOO_LARGE' });
    transport.mockResolvedValue(response('', { headers: { 'content-length': String(FUNCTION_HTTP_LIMIT + 1) } }));
    await expect(make(transport).request(req())).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });
  it('cancels on AbortSignal and close, never retries and rejects late/new requests', async () => {
    const transport = vi.fn((_url, init) => new Promise<Response>((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const network = make(transport); const result = network.request(req()); network.cancel('1');
    await expect(result).rejects.toThrow('aborted'); expect(transport).toHaveBeenCalledOnce();
    const second = network.request(req(undefined, { id: '2' })); network.close(); await expect(second).rejects.toThrow('aborted');
    await expect(network.request(req(undefined, { id: '3' }))).rejects.toThrow('ended');
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('rejects duplicate IDs, limits concurrency, and caps requests per execution', async () => {
    const transport = vi.fn((_url, init) => new Promise<Response>((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const network = make(transport); const pending = Array.from({ length: 4 }, (_, i) => network.request(req(undefined, { id: String(i + 1) })).catch(() => null));
    await expect(network.request(req())).rejects.toMatchObject({ code: 'BUSY' });
    await expect(network.request(req(undefined, { id: '5' }))).rejects.toMatchObject({ code: 'BUSY' });
    network.close(); await Promise.all(pending);
    const complete = make(vi.fn(() => Promise.resolve(response())));
    for (let i = 1; i <= 32; i++) await complete.request(req(undefined, { id: String(i) }));
    await expect(complete.request(req(undefined, { id: '33' }))).rejects.toMatchObject({ code: 'BUSY' });
  });
});
