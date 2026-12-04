import { BranchError, CacheEntry, CacheStorage, DriveFile, GoogleClient, Permission, hash } from '@branch/core';

// A device cache that lives in memory, for tests that open more than one session.
export function memoryCacheStorage(): CacheStorage {
  const entries = new Map<string, CacheEntry>(), contents = new Map<string, Uint8Array>();
  return { async list() { return [...entries.values()].map(entry => structuredClone(entry)); }, async read(id) { return contents.get(id)?.slice() ?? null; },
    async write(entry, bytes) { entries.set(entry.id, structuredClone(entry)); contents.set(entry.id, bytes.slice()); }, async touch(entry) { if (entries.has(entry.id)) entries.set(entry.id, structuredClone(entry)); }, async remove(id) { entries.delete(id); contents.delete(id); } };
}

type File = DriveFile & { content: string; revision: number; text: string; ranges: Map<string, { name: string; startIndex: number; endIndex: number }>; history: Map<string, Uint8Array>; permissions: Permission[]; images: Map<number, { id: string; bytes: Uint8Array }> };
export class SectionedDrive {
  files = new Map<string, File>(); sequence = 0;
  mutations: { operation: string; bytes: number }[] = [];
  // Every document GET, with its query string, so tests can count document reads.
  reads: string[] = [];
  downloads: { id: string; revision?: string; bytes: number }[] = [];
  lost = new Set<string>(); reject = new Set<string>();
  before?: (operation: string) => Promise<void>;
  imageCopies = new Map<string, Uint8Array>();
  imageDownloads: { uri: string; bytes: number }[] = [];
  imageTransform?: (bytes: Uint8Array) => Uint8Array;
  client = {
    createTemporaryImage: async () => { const file = this.add('Branch temporary image', 'image/png'); this.file(file.id).webContentLink = `https://fixture.googleusercontent.com/${file.id}`; return file; },
    uploadTemporaryImage: async (id: string, bytes: Uint8Array) => this.client.uploadBinary(id, bytes),
    makeTemporaryImagePublic: async (id: string) => this.permission(id, { type: 'anyone', role: 'reader' }),
    downloadDocumentImage: async (uri: string) => { const bytes = this.imageCopies.get(uri); if (!bytes) throw new BranchError('ASSET_LOST', 'Missing image'); this.imageDownloads.push({ uri, bytes: bytes.length }); return bytes.slice(); },
    metadata: async (id: string) => this.metadata(id),
    createFolder: async (name: string, parent?: string) => this.add(name, 'application/vnd.google-apps.folder', parent),
    createDocument: async (name: string, parent: string) => this.add(name, 'application/vnd.google-apps.document', parent),
    createArchive: async (name: string, parent: string) => this.add(name, 'application/zip', parent),
    children: async (parent: string, name?: string) => [...this.files.values()].filter(file => file.parents?.includes(parent) && (!name || file.name === name)).map(file => this.metadata(file.id)),
    download: async (id: string) => this.file(id).content,
    updateText: async (id: string, text: string) => this.mutate(`text:${id}`, text.length, () => { this.file(id).content = text; this.file(id).version = String(Number(this.file(id).version) + 1); return this.metadata(id); }),
    downloadBinary: async (id: string, revision?: string) => { const file = this.file(id), bytes = file.history.get(revision ?? file.headRevisionId ?? ''); if (!bytes) throw new BranchError('ACCESS_DENIED', 'Missing revision'); this.downloads.push({ id, revision, bytes: bytes.length }); return bytes.slice(); },
    uploadBinary: async (id: string, bytes: Uint8Array, options: { pinned?: boolean; session?: string; onSession?(session: string): Promise<void> } = {}) => {
      await options.onSession?.(`/upload/drive/v3/files/${id}?session=${hash(String(bytes.length))}`);
      if (options.session && this.file(id).history.get(this.file(id).headRevisionId!)?.every((byte, index) => byte === bytes[index])) return this.metadata(id);
      return this.mutate(`upload:${id}`, bytes.length, () => {
        const file = this.file(id), revision = `binary-${++this.sequence}`;
        file.history.set(revision, bytes.slice()); file.headRevisionId = revision; file.version = String(Number(file.version) + 1); return this.metadata(id);
      });
    },
    permissions: async (id: string) => structuredClone(this.file(id).permissions),
    revisions: async (id: string) => [...this.file(id).history.keys()].map(id => ({ id, keepForever: true })),
    deleteRevision: async (id: string, revision: string) => this.mutate(`delete:${revision}`, 0, () => { this.file(id).history.delete(revision); }),
    grant: async (id: string, email: string, role: string) => this.permission(id, { type: 'user', emailAddress: email, role }),
    revoke: async (id: string, permissionId: string) => { this.file(id).permissions = this.file(id).permissions.filter(p => p.id !== permissionId); },
    request: async <T>(route: string, init: RequestInit = {}) => this.request(route, init.method ?? 'GET', init.body ? JSON.parse(String(init.body)) : undefined) as Promise<T>,
    json: async <T>(route: string, method: string, body: unknown) => this.request(route, method, body) as Promise<T>,
  } as unknown as GoogleClient;
  add(name: string, mimeType: string, parent?: string, id = `file-${++this.sequence}`) {
    this.files.set(id, { id, name, mimeType, parents: parent ? [parent] : [], ownedByMe: true, owners: [{ permissionId: 'owner' }], capabilities: { canEdit: true }, version: '1', images: new Map(), content: '', revision: 1, text: '\n', ranges: new Map(), history: new Map(), permissions: [{ id: 'owner', type: 'user', role: 'owner', emailAddress: 'owner@example.com' }] });
    return this.metadata(id);
  }
  file(id: string) { const file = this.files.get(id); if (!file) throw new BranchError('ACCESS_DENIED', 'Unavailable file'); return file; }
  metadata(id: string): DriveFile { const { content: _content, revision: _revision, text: _text, ranges: _ranges, history: _history, permissions: _permissions, images: _images, ...metadata } = this.file(id); return structuredClone(metadata); }
  async mutate<T>(operation: string, bytes: number, apply: () => T) {
    this.mutations.push({ operation, bytes }); await this.before?.(operation);
    if (this.reject.delete(operation)) throw new BranchError('CONFLICT', 'Rejected before commit');
    const result = apply();
    if (this.lost.delete(operation)) throw new BranchError('UNCERTAIN_WRITE', 'Committed; receipt lost');
    return result;
  }
  private async permission(id: string, permission: Omit<Permission, 'id'>) {
    return this.mutate(`permission:${id}`, JSON.stringify(permission).length, () => { const value = { id: `permission-${++this.sequence}`, ...permission }; this.file(id).permissions.push(value); return value; });
  }
  private async request(route: string, method: string, body: any): Promise<unknown> {
    const url = new URL(route, 'https://fixture'), docMatch = url.pathname.match(/^\/docs\/v1\/documents\/([^/:]+)(:batchUpdate)?$/);
    if (docMatch) {
      const id = docMatch[1], file = this.file(id);
      if (method === 'GET') {
        this.reads.push(url.search);
        const namedRanges: Record<string, unknown> = {};
        for (const [rangeId, range] of file.ranges) namedRanges[range.name] = { namedRanges: [{ namedRangeId: rangeId, ranges: [{ startIndex: range.startIndex, endIndex: range.endIndex, tabId: 't1' }] }] };
        const elements: unknown[] = []; let cursor = 0;
        const inlineObjects: Record<string,unknown> = {};
        for (const [index, image] of [...file.images].sort(([a],[b]) => a-b)) {
          elements.push({ textRun: { content: file.text.slice(cursor, index) } }, { inlineObjectElement: { inlineObjectId: image.id } }); cursor = index + 1;
          const uri = `https://fixture.googleusercontent.com/copy/${image.id}`; this.imageCopies.set(uri, image.bytes); inlineObjects[image.id] = { inlineObjectProperties: { embeddedObject: { imageProperties: { contentUri: uri } } } };
        }
        elements.push({ textRun: { content: file.text.slice(cursor) } });
        return { revisionId: String(file.revision), tabs: [{ tabProperties: { tabId: 't1' }, documentTab: { namedRanges, inlineObjects, body: { content: [{ sectionBreak: {}, endIndex: 1 }, { endIndex: file.text.length + 1, paragraph: { elements } }] } } }] };
      }
      return this.mutate(`doc:${id}`, JSON.stringify(body).length, () => {
        if (body.writeControl.requiredRevisionId !== undefined && body.writeControl.requiredRevisionId !== String(file.revision)) throw new BranchError('CONFLICT', 'Stale revision');
        const replies: unknown[] = [];
        for (const request of body.requests) {
          let reply: unknown = {};
          if (request.deleteNamedRange?.namedRangeId) file.ranges.delete(request.deleteNamedRange.namedRangeId);
          if (request.deleteNamedRange?.name) for (const [rangeId, range] of [...file.ranges]) if (range.name === request.deleteNamedRange.name) file.ranges.delete(rangeId);
          if (request.deleteContentRange) {
            const { startIndex: start, endIndex: end } = request.deleteContentRange.range;
            file.images = new Map([...file.images].filter(([position]) => position < start-1 || position >= end-1).map(([position,image]) => [position >= end-1 ? position - (end-start) : position,image]));
            file.text = file.text.slice(0, start - 1) + file.text.slice(end - 1);
            for (const range of file.ranges.values()) { range.startIndex -= Math.max(0, Math.min(end, range.startIndex) - start); range.endIndex -= Math.max(0, Math.min(end, range.endIndex) - start); }
          }
          if (request.insertText) {
            const { text } = request.insertText, index = request.insertText.location?.index ?? file.text.length;
            file.images = new Map([...file.images].map(([position,value]) => [position >= index-1 ? position + text.length : position, value]));
            file.text = file.text.slice(0, index - 1) + text + file.text.slice(index - 1);
            for (const range of file.ranges.values()) { if (range.startIndex >= index) range.startIndex += text.length; if (range.endIndex >= index) range.endIndex += text.length; }
          }
          if (request.insertInlineImage) {
            const index = request.insertInlineImage.location?.index ?? file.text.length, tempId = request.insertInlineImage.uri.split('/').pop(), temp = this.file(tempId);
            const bytes = temp.history.get(temp.headRevisionId!)!;
            if (!temp.permissions.some(p => p.type === 'anyone' && p.role === 'reader') || !bytes) throw new Error('Image not publicly downloadable');
            file.images = new Map([...file.images].map(([position,value]) => [position >= index-1 ? position + 1 : position, value]));
            const objectId = `kix.image-${++this.sequence}`; file.images.set(index-1, { id: objectId, bytes: this.imageTransform ? this.imageTransform(bytes.slice()) : bytes.slice() });
            file.text = file.text.slice(0,index-1) + '\ufffc' + file.text.slice(index-1); reply = { insertInlineImage: { objectId } };
          }
          replies.push(reply);
          if (request.createNamedRange) file.ranges.set(`range-${++this.sequence}`, { name: request.createNamedRange.name, ...request.createNamedRange.range });
        }
        file.revision++; file.version = String(Number(file.version) + 1);
        return { replies, writeControl: { requiredRevisionId: String(file.revision) } };
      });
    }
    if (url.pathname === '/drive/v3/files' && method === 'POST') return this.mutate(`create:${body.mimeType}`, JSON.stringify(body).length, () => { const file = this.add(body.name, body.mimeType, body.parents?.[0]); this.file(file.id).appProperties = body.appProperties; return file; });
    const permissionMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/permissions$/);
    if (permissionMatch && method === 'POST') return this.permission(permissionMatch[1], body);
    throw new Error(`Unsupported fixture request ${method} ${url.pathname}`);
  }
}
