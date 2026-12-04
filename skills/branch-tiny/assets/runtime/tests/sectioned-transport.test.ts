import { describe, expect, it, vi } from 'vitest';
import { ARCHIVE_LIMIT, GoogleClient, assetSchema } from '@branch/core';

describe('bounded binary and resumable transport', () => {
  it('continues only bytes the original session confirms are missing', async () => {
    const calls: { url: string; range: string | null; bytes: number }[] = [];
    const bytes = new Uint8Array(2 * 1024 * 1024 + 3), session = '/upload/drive/v3/files/images?upload_id=original';
    const client = new GoogleClient({ async get() { return 'test-token'; } }, async (input, init) => {
      const range = new Headers(init?.headers).get('Content-Range');
      calls.push({ url: String(input), range, bytes: (init?.body as ArrayBuffer).byteLength });
      if (range?.startsWith('bytes */')) return new Response('', { status: 308, headers: { range: 'bytes=0-1048575' } });
      if (range === `bytes 1048576-2097151/${bytes.length}`) return new Response('', { status: 308, headers: { range: 'bytes=0-2097151' } });
      return Response.json({ id: 'images', headRevisionId: 'revision-1' });
    });
    expect((await client.uploadBinary('images', bytes, { session, pinned: true })).headRevisionId).toBe('revision-1');
    expect(calls.map(call => call.bytes)).toEqual([0, 1024 * 1024, 3]);
    expect(calls.every(call => call.url.endsWith(session))).toBe(true);
  });
  it('stops after an uncertain final response, then reconciles a completed session without resending data', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let committed = false, dataWrites = 0, creations = 0, savedSession = '';
      const client = new GoogleClient({ async get() { return 'test-token'; } }, async (_input, init) => {
        if (init?.method === 'PATCH') { creations++; return new Response('', { headers: { location: 'https://www.googleapis.com/upload/drive/v3/files/images?upload_id=one' } }); }
        const range = new Headers(init?.headers).get('Content-Range');
        if (range?.startsWith('bytes */') && committed) return Response.json({ id: 'images', headRevisionId: 'committed' });
        dataWrites++; committed = true; throw Error('Lost final response');
      });
      await expect(client.uploadBinary('images', new Uint8Array(10), { pinned: true, async onSession(session) { savedSession = session; } })).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
      expect(dataWrites).toBe(1); expect(creations).toBe(1);
      expect((await client.uploadBinary('images', new Uint8Array(10), { session: savedSession, pinned: true })).headRevisionId).toBe('committed');
      expect(dataWrites).toBe(1); expect(creations).toBe(1);
    } finally { warn.mockRestore(); }
  });
  it('rejects foreign sessions, misleading offsets, invalid MIME types and oversized downloads', async () => {
    const fetcher = vi.fn(async () => new Response('', { status: 308, headers: { range: 'bytes=0-4' } }));
    const client = new GoogleClient({ async get() { return 'test'; } }, fetcher);
    await expect(client.uploadBinary('images', new Uint8Array(10), { session: '/upload/drive/v3/files/another?upload_id=x' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.uploadBinary('images', new Uint8Array(10), { session: '/upload/drive/v3/files/images?upload_id=x' })).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    for (const mimeType of ['text/html; charset=utf-8', 'image/png\r\nX-header: injected', 'not-a-type']) expect(assetSchema.safeParse({ path: 'a', size: 0, sha256: 'a'.repeat(64), mimeType }).success).toBe(false);
    const bounded = new GoogleClient({ async get() { return 'test'; } }, async () => new Response('', { headers: { 'Content-Length': String(ARCHIVE_LIMIT + 1) } }));
    await expect(bounded.downloadBinary('images')).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });
});
