import { describe, expect, it, vi } from 'vitest';
import { GoogleClient, Json, createWorkspace, loadWorkspace } from '@branch/core';
import { FakeDrive, json } from './helpers';

describe('Drive folder selection', () => {
  it('lists owned and shared folders without a parent or owner restriction, and keeps pagination', async () => {
    const mine = { id: 'mine', name: 'My app', mimeType: 'application/vnd.google-apps.folder', ownedByMe: true };
    const shared = { id: 'shared', name: 'Our app', mimeType: 'application/vnd.google-apps.folder', ownedByMe: false };
    const fetcher = vi.fn().mockResolvedValueOnce(json({ files: [mine], nextPageToken: 'next+/=' })).mockResolvedValueOnce(json({ files: [shared] }));
    const google = new GoogleClient({ get: async () => 'token' }, fetcher);
    const first = await google.folders();
    expect(first.files).toEqual([mine]);
    expect((await google.folders('', first.nextPageToken)).files).toEqual([shared]);
    const firstUrl = new URL(fetcher.mock.calls[0][0]);
    expect(firstUrl.searchParams.get('q')).toBe("mimeType = 'application/vnd.google-apps.folder' and trashed = false");
    expect(new URL(fetcher.mock.calls[1][0]).searchParams.get('pageToken')).toBe('next+/=');
    expect(fetcher.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true);
  });

  it('treats apostrophes and backslashes in folder searches as literal text', async () => {
    const fetcher = vi.fn(async (_url: any, _init?: RequestInit) => json({ files: [] }));
    const google = new GoogleClient({ get: async () => 'token' }, fetcher);
    await google.folders("  Sam's \\ trips  ");
    expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('q')).toBe("mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains 'Sam\\'s \\\\ trips'");
  });

  it('allows an empty page with a continuation token and surfaces access failures', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(json({ files: [], nextPageToken: 'continue' })).mockResolvedValueOnce(json({}, 403));
    const google = new GoogleClient({ get: async () => 'token' }, fetcher);
    await expect(google.folders()).resolves.toEqual({ files: [], nextPageToken: 'continue' });
    await expect(google.folders('', 'continue')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('validates selected folders before opening and permits participants', async () => {
    const drive = new FakeDrive();
    drive.owner = false;
    await expect(loadWorkspace(drive.client, 'root')).resolves.toMatchObject({ isOwner: false });
    await expect(loadWorkspace(drive.client, 'data')).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' });
    expect(drive.calls.every(call => call.method === 'GET')).toBe(true);
  });
  it.each([
    ['', 'app', {}], ['a'.repeat(101), 'app', {}], ['Test', 'bad/id', {}],
    ['Test', 'app', { value: Number.NaN }], ['Test', 'app', { text: 'a'.repeat(270000) }],
  ] as [string, string, Json][])('validates all creation inputs before making Drive changes', async (title, appId, initial) => {
    const drive = new FakeDrive();
    await expect(createWorkspace(drive.client, title, appId, initial)).rejects.toThrow();
    expect(drive.calls).toHaveLength(0);
  });
});
