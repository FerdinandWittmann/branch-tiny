import { BranchError, parseJson } from './model';
import { ARCHIVE_LIMIT } from './archives';

export function isDocumentImageUrl(url: URL) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  return /(^|\.)googleusercontent\.com$/.test(url.hostname)
    || (url.hostname === 'docs.google.com' && url.pathname.startsWith('/docs-images-rt/')
      && url.pathname.length > '/docs-images-rt/'.length);
}

export interface TokenSource { get(): Promise<string>; invalidate?(): Promise<void> }
export type DriveFile = {
  id: string; name: string; mimeType: string; parents?: string[]; ownedByMe?: boolean; trashed?: boolean; resourceKey?: string; version?: string; headRevisionId?: string; size?: string; webContentLink?: string;
  owners?: { permissionId: string; displayName?: string; emailAddress?: string }[];
  capabilities?: { canEdit?: boolean; canDownload?: boolean; canShare?: boolean };
  appProperties?: Record<string, string>;
};
export type Permission = { id: string; type: string; role: string; emailAddress?: string; domain?: string; allowFileDiscovery?: boolean; permissionDetails?: { inherited: boolean }[] };

export type GoogleTiming = { method: string; operation: string; status: number; ms: number; bytes: number };
// Set by the host to observe how long each request takes. It receives operation
// names only, never file IDs, query strings, headers or bodies.
export const googleDiagnostics: { onTiming?: (timing: GoogleTiming) => void } = {};
// Log operation names, never file IDs, query strings, headers or request/response bodies.
function operation(path: string) {
  return path.split('?')[0].replace(/\/(files|documents)\/[^/:]+/g, '/$1/:id')
    .replace(/\/permissions\/[^/]+/g, '/permissions/:id');
}
function errorDetails(error: unknown, token: string) {
  const scrub = (value: unknown) => {
    if (typeof value !== 'string') return undefined;
    return (token ? value.split(token).join('[redacted]') : value)
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/https?:\/\/\S+/gi, '[url]').slice(0, 500);
  };
  if (!(error instanceof Error)) return { name: 'UnknownError' };
  const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
  return { name: scrub(error.name), message: scrub(error.message),
    code: scrub((error as Error & { code?: unknown }).code),
    causeCode: scrub(cause?.code), causeMessage: scrub(cause?.message) };
}
function googleReasons(text: string) {
  // Google's free-form message can echo document content; retain only machine-readable reasons.
  const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.]{0,100}$/.test(value);
  try {
    const error = JSON.parse(text)?.error;
    const reasons: unknown[] = [error?.status];
    for (const entries of [error?.errors, error?.details]) {
      if (Array.isArray(entries)) for (const entry of entries) reasons.push(entry?.reason);
    }
    return [...new Set(reasons.filter(identifier))];
  } catch { return []; }
}
export class GoogleClient {
  constructor(private tokens: TokenSource, private fetcher: typeof fetch = fetch) {}
  async request<T>(path: string, init: RequestInit = {}, mode: 'json' | 'text' | 'binary' | 'session' | 'chunk' = 'json'): Promise<T> {
    if (!/^\/(drive\/v3\/|upload\/drive\/v3\/|docs\/v1\/)/.test(path)) throw new Error('Invalid Google API route');
    const url = path.startsWith('/docs/') ? 'https://docs.googleapis.com/' + path.slice(6) : 'https://www.googleapis.com' + path;
    const mutation = !!init.method && !['GET', 'HEAD'].includes(init.method);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.tokens.get();
      const controller = new AbortController();
      const startedAt = Date.now();
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 25000);
      let response: Response | undefined;
      let text = '';
      let bytes: Uint8Array | undefined;
      let phase = 'request';
      const logFailure = (details: Record<string, unknown>) => console.warn('[Branch Google API]', JSON.stringify({
        at: new Date().toISOString(), method: init.method ?? 'GET', operation: operation(path),
        attempt: attempt + 1, elapsedMs: Date.now() - startedAt, ...details,
      }));
      try {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${token}`);
        response = await this.fetcher(url, { ...init, signal: controller.signal, headers });
        phase = 'response-body';
        if (mode === 'binary' && response.ok) {
          if (Number(response.headers.get('content-length')) > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'The archive exceeds 50 MiB.');
          const parts: Uint8Array[] = []; let size = 0;
          const reader = response.body?.getReader();
          if (reader) { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > ARCHIVE_LIMIT) { await reader.cancel(); throw new BranchError('TOO_LARGE', 'The archive exceeds 50 MiB.'); } parts.push(part.value); } }
          else { const part = new Uint8Array(await response.arrayBuffer()); size = part.length; parts.push(part); }
          if (size > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'The archive exceeds 50 MiB.');
          bytes = new Uint8Array(size); let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; }
        } else text = await response.text();
      } catch (error) {
        if (error instanceof BranchError && !mutation) throw error;
        logFailure({ code: mutation ? 'UNCERTAIN_WRITE' : 'OFFLINE', phase, timedOut,
          status: response?.status, error: errorDetails(error, token) });
        throw new BranchError(mutation ? 'UNCERTAIN_WRITE' : 'OFFLINE', mutation
          ? (timedOut ? 'The Google request timed out after 25 seconds before the save was confirmed. Refresh and review before trying again.' : 'The connection ended before the save was confirmed. Refresh and review before trying again.')
          : (timedOut ? 'The Google request timed out after 25 seconds. Try again when the connection improves.' : 'Could not reach Google. Check your connection and try again.'));
      } finally { clearTimeout(timeout); }
      try { googleDiagnostics.onTiming?.({ method: init.method ?? 'GET', operation: operation(path), status: response.status, ms: Date.now() - startedAt, bytes: bytes?.length ?? text.length }); } catch { /* Diagnostics never affect a request. */ }
      if (mode === 'chunk' && response.status === 308) {
        const range = response.headers.get('range');
        if (range && !/^bytes=0-\d+$/.test(range)) throw new BranchError('UNCERTAIN_WRITE', 'Invalid upload offset receipt. Review the existing session.');
        return { offset: range ? Number(range.slice(8)) + 1 : 0, complete: null } as T;
      }
      if (!response.ok) logFailure({ phase: 'http', status: response.status, reasons: googleReasons(text),
        retryAfter: response.headers.get('retry-after')?.slice(0, 100) });
      if (response.status === 401 && attempt === 0 && this.tokens.invalidate) { await this.tokens.invalidate(); continue; }
      if (!response.ok) {
        if (response.status === 401) throw new BranchError('AUTH_REQUIRED', 'Your Google session expired. Sign in again.', 401);
        if (response.status === 429 || (response.status === 403 && /rateLimit|quota/i.test(text))) throw new BranchError('RATE_LIMIT', 'Google is limiting requests. Wait a moment, then refresh and review before trying again.', response.status);
        if (response.status === 403 && googleReasons(text).some(reason => reason === 'SERVICE_DISABLED' || reason === 'accessNotConfigured')) {
          const api = path.startsWith('/docs/') ? 'Google Docs API' : 'Google Drive API';
          throw new BranchError('SETUP_REQUIRED', `${api} is disabled for Branch’s Google Cloud project. Its developer needs to enable it before app files can open.`, 403);
        }
        if (response.status === 403 || response.status === 404) throw new BranchError('ACCESS_DENIED', 'This file is unavailable. Check the Google account, folder invitation, and Google Drive permission.', response.status);
        if (response.status === 400 && /revision/i.test(text)) throw new BranchError('CONFLICT', 'Someone changed the shared state. Your draft is kept; review the latest data before saving again.', 400);
        if (response.status >= 500 && mutation) throw new BranchError('UNCERTAIN_WRITE', 'Google did not confirm this write. Refresh and review before trying again.', response.status);
        throw new BranchError('GOOGLE_ERROR', `Google rejected the request (HTTP ${response.status}).`, response.status);
      }
      try {
        if (mode === 'binary') return bytes as T;
        if (mode === 'session') {
          const location = response.headers.get('location');
          if (!location) throw new Error('Missing upload session');
          const url = new URL(location);
          if (url.origin !== 'https://www.googleapis.com' || !url.pathname.startsWith('/upload/drive/v3/files/')) throw new Error('Invalid upload host');
          return (url.pathname + url.search) as T;
        }
        const result = mode === 'text' ? text : text ? parseJson(text, 16 * 1024 * 1024) : undefined;
        return (mode === 'chunk' ? { offset: -1, complete: result } : result) as T;
      }
      catch (error) {
        if (mutation) throw new BranchError('UNCERTAIN_WRITE', 'Google returned an unreadable write receipt. Refresh and review before trying again.');
        throw error;
      }
    }
    throw new BranchError('AUTH_REQUIRED', 'Sign into Google again.');
  }
  json<T>(path: string, method: string, body: unknown) { return this.request<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  metadata(id: string) { return this.request<DriveFile>(`/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,mimeType,parents,ownedByMe,owners(permissionId,emailAddress),trashed,capabilities,resourceKey,version,headRevisionId,size,appProperties,webContentLink`); }
  downloadBinary(id: string, revision?: string) { return this.request<Uint8Array>(`/drive/v3/files/${encodeURIComponent(id)}${revision ? `/revisions/${encodeURIComponent(revision)}` : ''}?alt=media`, {}, 'binary'); }
  async revisions(id: string) {
    const revisions: { id: string; keepForever?: boolean }[] = []; let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ fields: 'nextPageToken,revisions(id,keepForever)', pageSize: '1000' });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await this.request<{ revisions?: { id: string; keepForever?: boolean }[]; nextPageToken?: string }>(`/drive/v3/files/${encodeURIComponent(id)}/revisions?${params}`);
      revisions.push(...page.revisions ?? []); pageToken = page.nextPageToken;
    } while (pageToken);
    return revisions;
  }
  deleteRevision(id: string, revision: string) { return this.request<void>(`/drive/v3/files/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revision)}`, { method: 'DELETE' }); }
  async createDocument(name: string, parent: string) { return this.json<DriveFile>('/drive/v3/files?fields=id,name,mimeType,ownedByMe,owners(permissionId)', 'POST', { name, mimeType: 'application/vnd.google-apps.document', parents: [parent], writersCanShare: false }); }
  createTemporaryImage() { return this.json<DriveFile>('/drive/v3/files?fields=id', 'POST', { name: 'Branch temporary image', mimeType: 'image/png', appProperties: { branchTemporaryImage: '3' } }); }
  uploadTemporaryImage(id: string, bytes: Uint8Array, mimeType = 'image/png') {
    if (bytes.length > 2 * 1024 * 1024) throw new BranchError('TOO_LARGE', 'An encoded image exceeds 2 MiB.');
    if (!['image/png','image/jpeg'].includes(mimeType)) throw new BranchError('INVALID_REQUEST', 'Temporary uploads require PNG or JPEG.');
    return this.request<DriveFile>(`/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&fields=id,version`, { method: 'PATCH', headers: { 'Content-Type': mimeType }, body: bytes as unknown as BodyInit });
  }
  makeTemporaryImagePublic(id: string) { return this.json<Permission>(`/drive/v3/files/${encodeURIComponent(id)}/permissions?fields=id,type,role`, 'POST', { type: 'anyone', role: 'reader', allowFileDiscovery: false }); }
  async downloadDocumentImage(uri: string, limit = 2 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > ARCHIVE_LIMIT) throw new BranchError('INVALID_REQUEST','Invalid stored image size limit.');
    const url = new URL(uri);
    if (!isDocumentImageUrl(url)) throw new BranchError('INTEGRITY', 'Invalid stored image host.');
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await this.fetcher(uri, { credentials: 'omit', signal: controller.signal });
      if (!response.ok) throw new BranchError('ASSET_LOST', 'A stored image is unavailable. Reupload it through your AI chat.');
      const parts: Uint8Array[] = []; let size = 0;
      if (Number(response.headers.get('content-length')) > limit) throw new BranchError('TOO_LARGE', 'The stored image exceeds its size limit.');
      const reader = response.body?.getReader();
      if (reader) { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > limit) { await reader.cancel(); throw new BranchError('TOO_LARGE', 'The stored image exceeds its size limit.'); } parts.push(part.value); } }
      else { const part = new Uint8Array(await response.arrayBuffer()); size = part.length; parts.push(part); }
      if (size > limit) throw new BranchError('TOO_LARGE', 'The stored image exceeds its size limit.');
      const bytes = new Uint8Array(size); let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; } return bytes;
    } catch (error) { if (error instanceof BranchError) throw error; throw new BranchError('OFFLINE', 'Could not download the stored image.'); } finally { clearTimeout(timer); }
  }
  async createArchive(name: string, parent: string) { return this.json<DriveFile>('/drive/v3/files?fields=id,name,mimeType,ownedByMe,owners(permissionId)', 'POST', { name, mimeType: 'application/zip', parents: [parent], writersCanShare: false }); }
  async uploadBinary(id: string, bytes: Uint8Array, options: { pinned?: boolean; session?: string; onSession?(session: string): Promise<void> } = {}) {
    if (bytes.length > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'The archive exceeds 50 MiB.');
    let session = options.session;
    if (session && (!/^\/upload\/drive\/v3\/files\/[a-zA-Z0-9_-]+\?/.test(session)
      || session.split('?')[0] !== `/upload/drive/v3/files/${encodeURIComponent(id)}`)) throw new BranchError('INVALID_REQUEST', 'Invalid upload session for this file.');
    const receipt = (file: DriveFile) => {
      if (file.id !== id || typeof file.headRevisionId !== 'string' || !file.headRevisionId) throw new BranchError('UNCERTAIN_WRITE', 'Invalid final archive receipt.');
      return file;
    };
    if (!session) {
      session = await this.request<string>(`/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=resumable&keepRevisionForever=${options.pinned ? 'true' : 'false'}&fields=id,headRevisionId,version`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/zip', 'X-Upload-Content-Length': String(bytes.length) }, body: '{}' }, 'session');
      await options.onSession?.(session);
    }
    let offset = 0;
    if (options.session) {
      const status = await this.request<{ offset: number; complete: DriveFile | null }>(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${bytes.length}`, 'Content-Length': '0' }, body: new ArrayBuffer(0) }, 'chunk');
      if (status.complete) return receipt(status.complete); offset = status.offset;
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length) throw new BranchError('UNCERTAIN_WRITE', 'Upload status needs review before continuing.');
    while (offset < bytes.length) {
      const end = Math.min(bytes.length, offset + 1024 * 1024);
      const result = await this.request<{ offset: number; complete: DriveFile | null }>(session, { method: 'PUT', headers: { 'Content-Type': 'application/zip', 'Content-Range': `bytes ${offset}-${end - 1}/${bytes.length}` }, body: bytes.slice(offset, end).buffer as ArrayBuffer }, 'chunk');
      if (result.complete) { if (end !== bytes.length) throw new BranchError('UNCERTAIN_WRITE', 'Invalid final archive receipt.'); return receipt(result.complete); }
      if (result.offset !== end) throw new BranchError('UNCERTAIN_WRITE', 'Upload offset differs from the confirmed chunk. Review the session.'); offset = end;
    }
    throw new BranchError('UNCERTAIN_WRITE', 'Archive upload completed without a receipt.');
  }
  folders(search = '', pageToken?: string) {
    const name = search.trim().replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const params = new URLSearchParams({
      q: "mimeType = 'application/vnd.google-apps.folder' and trashed = false" + (name ? ` and name contains '${name}'` : ''),
      fields: 'nextPageToken,files(id,name,mimeType,ownedByMe,owners(permissionId,displayName,emailAddress))',
      spaces: 'drive', corpora: 'user', orderBy: 'name_natural', pageSize: '50',
    });
    if (pageToken) params.set('pageToken', pageToken);
    // Legacy discovery is used only by owner migration tooling, within drive.file.
    return this.request<{ files: DriveFile[]; nextPageToken?: string }>(`/drive/v3/files?${params}`);
  }
  async children(parent: string, name?: string) {
    const escape = (v: string) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = `'${escape(parent)}' in parents and trashed = false` + (name ? ` and name = '${escape(name)}'` : '');
    const files: DriveFile[] = []; let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ q, fields: 'nextPageToken,files(id,name,mimeType,parents,ownedByMe,owners(permissionId),appProperties)', pageSize: '100' });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await this.request<{ files: DriveFile[]; nextPageToken?: string }>(`/drive/v3/files?${params}`);
      files.push(...page.files); pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }
  download(id: string) { return this.request<string>(`/drive/v3/files/${encodeURIComponent(id)}?alt=media`, {}, 'text'); }
  createFolder(name: string, parent?: string) { return this.json<DriveFile>('/drive/v3/files?fields=id,name,mimeType', 'POST', { name, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) }); }
  async createText(name: string, parent: string, content: string, mimeType = 'application/json') {
    const boundary = `skill_${Math.random().toString(36).slice(2)}_${Date.now()}`;
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parent], mimeType })}\r\n--${boundary}\r\nContent-Type: ${mimeType}; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
    return this.request<DriveFile>('/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
  }
  updateText(id: string, text: string) { return this.request<DriveFile>(`/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: text }); }
  async permissions(id: string) {
    const result: Permission[] = []; let token: string | undefined;
    do {
      const p = new URLSearchParams({ fields: 'nextPageToken,permissions(id,type,role,emailAddress,domain,allowFileDiscovery,permissionDetails)', pageSize: '100' });
      if (token) p.set('pageToken', token);
      const page = await this.request<{ permissions: Permission[]; nextPageToken?: string }>(`/drive/v3/files/${encodeURIComponent(id)}/permissions?${p}`);
      result.push(...page.permissions); token = page.nextPageToken;
    } while (token);
    return result;
  }
  grant(id: string, emailAddress: string, role: 'reader' | 'writer', notify = false) {
    return this.json<Permission>(`/drive/v3/files/${encodeURIComponent(id)}/permissions?sendNotificationEmail=${notify}&fields=id,type,role,emailAddress`, 'POST', { type: 'user', emailAddress, role });
  }
  revoke(id: string, permissionId: string) { return this.request<void>(`/drive/v3/files/${encodeURIComponent(id)}/permissions/${encodeURIComponent(permissionId)}`, { method: 'DELETE' }); }
  about() { return this.request<{ user: { displayName: string; emailAddress: string; permissionId: string } }>('/drive/v3/about?fields=user'); }
}
