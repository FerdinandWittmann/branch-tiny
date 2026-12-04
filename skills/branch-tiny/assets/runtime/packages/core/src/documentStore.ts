import type { ScopedCache } from './cache';

// The last known copy of one sectioned document, kept across sessions so the
// first save after opening an app needs no read. It is a cache: every write
// built from it is still guarded by its Google revision, and any failure here
// means only that the next save reads the document first.
export type StoredDocument = {
  documentId: string; revision: string; tabId?: string;
  // The layout was computed from our own write and has not been read back yet.
  derived: boolean;
  header: string;
  // Canonical record text in document order, without the trailing newline.
  lines: { key: string; text: string }[];
};
export interface DocumentStore {
  // Taken before a request. A copy saved with a token from before the store
  // was cleared, for example by signing out, is dropped.
  epoch?(): number;
  load(): Promise<StoredDocument | null>;
  save(document: StoredDocument, epoch?: number): Promise<void>;
  clear(): Promise<void>;
}

const text = (value: unknown): value is string => typeof value === 'string';
function stored(value: unknown): value is StoredDocument {
  const copy = value as StoredDocument | null;
  return !!copy && typeof copy === 'object' && text(copy.documentId) && text(copy.revision) && text(copy.header) && typeof copy.derived === 'boolean'
    && (copy.tabId === undefined || text(copy.tabId)) && Array.isArray(copy.lines) && copy.lines.every(line => !!line && text(line.key) && text(line.text));
}
// One entry in the device cache, which verifies what it reads back, keeps
// entries apart by account, app and document, and clears them on sign-out or
// when Google denies access.
export function cacheDocumentStore(cache: ScopedCache, key: string): DocumentStore {
  return {
    epoch: () => cache.cache.epoch,
    async load() { const value = await cache.json<unknown>(key); return stored(value) ? value : null; },
    async save(document, epoch) { await cache.putJson(key, document, epoch); },
    async clear() { await cache.cache.remove(cache.identity, key); },
  };
}
