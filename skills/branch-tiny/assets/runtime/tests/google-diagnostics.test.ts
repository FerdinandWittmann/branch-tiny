import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleClient, isDocumentImageUrl } from '@branch/core';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Google Docs image download URLs', () => {
  it.each([
    'https://docs.google.com/docs-images-rt/signed-image-id=s2048?key=temporary-key',
    'https://lh7-rt.googleusercontent.com/docsz/signed-image-id',
  ])('reads %s without sharing Google credentials', async uri => {
    const token = { get: vi.fn(async () => 'private-token') };
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    const client = new GoogleClient(token, fetcher);
    expect(isDocumentImageUrl(new URL(uri))).toBe(true);
    expect(await client.downloadDocumentImage(uri)).toEqual(new Uint8Array([1, 2, 3]));
    expect(token.get).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(uri, { credentials: 'omit', signal: expect.any(AbortSignal) });
  });

  it.each([
    'http://docs.google.com/docs-images-rt/image',
    'https://docs.google.com:8443/docs-images-rt/image',
    'https://user:password@docs.google.com/docs-images-rt/image',
    'https://docs.google.com/document/d/private-doc/export',
    'https://docs.google.com/docs-images-rt/',
    'https://docs.google.com/docs-images-rt/../document/d/private-doc',
    'https://docs.google.com/docs-images-rt-fake/image',
    'https://evil.docs.google.com/docs-images-rt/image',
    'https://docs.google.com.evil.test/docs-images-rt/image',
    'https://evilgoogleusercontent.com/image',
  ])('rejects unapproved image endpoint %s before downloading', async uri => {
    const fetcher = vi.fn();
    expect(isDocumentImageUrl(new URL(uri))).toBe(false);
    await expect(new GoogleClient({ get: async () => 'token' }, fetcher).downloadDocumentImage(uri))
      .rejects.toMatchObject({ code: 'INTEGRITY' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('Google request diagnostics', () => {
  function capture() {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    return { log, entry: () => JSON.parse(log.mock.calls[0][1]) };
  }

  it('records the underlying network error and cause without logging credentials or request data', async () => {
    const { log, entry } = capture();
    const fetcher = vi.fn(async () => {
      throw new TypeError('Failed to fetch https://docs.googleapis.com/v1/documents/private-id?secret=query Bearer private-token',
        { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) });
    });
    const client = new GoogleClient({ get: async () => 'private-token' }, fetcher);
    await expect(client.json('/docs/v1/documents/private-id:batchUpdate', 'POST', { privateData: 'secret-body' }))
      .rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(entry()).toMatchObject({ method: 'POST', operation: '/docs/v1/documents/:id:batchUpdate',
      phase: 'request', timedOut: false, elapsedMs: expect.any(Number),
      error: { name: 'TypeError', causeCode: 'ECONNRESET', causeMessage: 'socket closed' } });
    for (const secret of ['private-token', 'private-id', 'secret=query', 'secret-body']) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('distinguishes the local timeout and never retries an uncertain save', async () => {
    vi.useFakeTimers();
    const { entry } = capture();
    const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const client = new GoogleClient({ get: async () => 'token' }, fetcher);
    const rejected = expect(client.json('/docs/v1/documents/x:batchUpdate', 'POST', {}))
      .rejects.toMatchObject({ code: 'UNCERTAIN_WRITE', message: expect.stringContaining('25 seconds') });
    await vi.advanceTimersByTimeAsync(25000);
    await rejected;
    expect(entry()).toMatchObject({ timedOut: true, elapsedMs: 25000, phase: 'request' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('records a received status when reading the response body fails', async () => {
    const { entry } = capture();
    const response = new Response('', { status: 200 });
    vi.spyOn(response, 'text').mockRejectedValue(new TypeError('Network request failed'));
    const fetcher = vi.fn(async () => response);
    const client = new GoogleClient({ get: async () => 'token' }, fetcher);
    await expect(client.updateText('private-file', '{}')).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(entry()).toMatchObject({ status: 200, phase: 'response-body', timedOut: false,
      operation: '/upload/drive/v3/files/:id', error: { message: 'Network request failed' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('logs quota reasons and retry timing without the Google response payload', async () => {
    const { log, entry } = capture();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: {
      status: 'RESOURCE_EXHAUSTED', message: 'private document content',
      errors: [{ reason: 'userRateLimitExceeded' }],
      details: [{ reason: 'RATE_LIMIT_EXCEEDED', metadata: { consumer: 'private-project' } }],
    } }), { status: 429, headers: { 'Retry-After': '60' } }));
    const client = new GoogleClient({ get: async () => 'token' }, fetcher);
    await expect(client.json('/docs/v1/documents/x:batchUpdate', 'POST', {})).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    expect(entry()).toMatchObject({ phase: 'http', status: 429, retryAfter: '60',
      reasons: ['RESOURCE_EXHAUSTED', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'] });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/drive/v3/about?fields=user', 'Google Drive API'],
    ['/docs/v1/documents/private-file', 'Google Docs API'],
  ])('reports disabled %s as app setup rather than file permission', async (path, api) => {
    const { log } = capture();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: {
      status: 'PERMISSION_DENIED', message: 'private project and document details',
      errors: [{ reason: 'accessNotConfigured' }], details: [{ reason: 'SERVICE_DISABLED' }],
    } }), { status: 403 }));
    const client = new GoogleClient({ get: async () => 'private-token' }, fetcher);
    await expect(client.request(path)).rejects.toMatchObject({
      code: 'SETUP_REQUIRED', message: expect.stringContaining(api), status: 403,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });

  it('keeps ordinary file permission failures distinct from disabled APIs', async () => {
    capture();
    const client = new GoogleClient({ get: async () => 'token' }, async () => new Response(
      JSON.stringify({ error: { status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientFilePermissions' }] } }), { status: 403 }));
    await expect(client.metadata('file')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('does not log successful requests', async () => {
    const { log } = capture();
    const client = new GoogleClient({ get: async () => 'token' }, async () => new Response('{}'));
    await client.request('/drive/v3/about?fields=user');
    expect(log).not.toHaveBeenCalled();
  });
});
