import { hash } from './model';
import { hashBytes } from './archives';

export const PERSISTENT_CACHE_BYTES = 250 * 1024 * 1024;
export const MEMORY_CACHE_BYTES = 32 * 1024 * 1024;
export type CacheIdentity = { account: string; app: string; document: string };
export type CacheEntry = { id: string; scope: CacheIdentity; key: string; size: number; checksum: string; touched: number };
export interface CacheStorage {
  list(): Promise<CacheEntry[]>;
  read(id: string): Promise<Uint8Array | null>;
  write(entry: CacheEntry, bytes: Uint8Array): Promise<void>;
  touch(entry: CacheEntry): Promise<void>;
  remove(id: string): Promise<void>;
  overhead?(entry: CacheEntry): number;
  exclusive?<T>(work: () => Promise<T>): Promise<T>;
}
const matches = (scope: CacheIdentity, filter: Partial<CacheIdentity>) => Object.entries(filter).every(([key, value]) => scope[key as keyof CacheIdentity] === value);
const clone = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(item => clone(item)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key,item]) => [key,clone(item)])) as T;
  return value;
};
type MemoryEntry = { entry: CacheEntry; bytes: Uint8Array; parsed?: unknown; weight: number };
const parsedBytes = (value: unknown): number => {
  if (typeof value === 'string') return 24 + value.length * 2;
  if (Array.isArray(value)) return 32 + value.reduce((n,item) => n + 8 + parsedBytes(item),0);
  if (value && typeof value === 'object') return 64 + Object.entries(value).reduce((n,[key,item]) => n + 32 + key.length * 2 + parsedBytes(item),0);
  return 8;
};

/** Optional, verified storage. A failed cache operation never prevents online loading. */
export class SharedCache {
  private memory = new Map<string, MemoryEntry>();
  private pending = new Map<string, Promise<Uint8Array>>();
  private memoryBytes = 0;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  readonly metrics = { memoryHits: 0, diskHits: 0, loads: 0, corruptions: 0 };
  get epoch() { return this.generation; }
  dropMemory() { this.memory.clear(); this.memoryBytes = 0; }
  constructor(readonly storage: CacheStorage, readonly persistentLimit = PERSISTENT_CACHE_BYTES, readonly memoryLimit = MEMORY_CACHE_BYTES, readonly now = () => Date.now()) {}
  scope(identity: CacheIdentity) { return new ScopedCache(this, identity); }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(() => this.storage.exclusive ? this.storage.exclusive(work) : work()); this.queue = next; return next;
  }
  private remember(value: MemoryEntry) {
    const old = this.memory.get(value.entry.id); if (old) this.memoryBytes -= old.weight;
    this.memory.delete(value.entry.id);
    if (value.weight > this.memoryLimit) return;
    this.memory.set(value.entry.id, value); this.memoryBytes += value.weight;
    while (this.memoryBytes > this.memoryLimit) { const [id, oldest] = this.memory.entries().next().value!; this.memory.delete(id); this.memoryBytes -= oldest.weight; }
  }
  id(scope: CacheIdentity, key: string) { return hash(JSON.stringify([scope.account, scope.app, scope.document, key])); }
  async get(scope: CacheIdentity, key: string, checksum?: string): Promise<Uint8Array | null> {
    const id = this.id(scope, key), memory = this.memory.get(id), epoch = this.generation;
    if (memory) {
      if (checksum && memory.entry.checksum !== checksum) { await this.remove(scope,key); return null; }
      memory.entry.touched = this.now(); this.remember(memory); this.metrics.memoryHits++;
      void this.serial(() => this.storage.touch(memory.entry)).catch(() => {});
      return memory.bytes.slice();
    }
    return this.serial(async () => {
      try {
        const entry = (await this.storage.list()).find(e => e.id === id && matches(e.scope, scope) && e.key === key);
        if (!entry) return null;
        if (checksum && entry.checksum !== checksum) { await this.storage.remove(id); return null; }
        const bytes = await this.storage.read(id);
        if (!bytes || bytes.length !== entry.size || hashBytes(bytes) !== entry.checksum) { this.metrics.corruptions++; await this.storage.remove(id); return null; }
        if (epoch !== this.generation) return null;
        entry.touched = this.now(); await this.storage.touch(entry); this.remember({ entry, bytes, weight: bytes.length + parsedBytes(entry) + 128 }); this.metrics.diskHits++; return bytes.slice();
      } catch { return null; }
    });
  }
  async put(scope: CacheIdentity, key: string, bytes: Uint8Array, epoch = this.generation) {
    if (epoch !== this.generation) return;
    const entry: CacheEntry = { id: this.id(scope, key), scope: { ...scope }, key, size: bytes.length, checksum: hashBytes(bytes), touched: this.now() };
    this.remember({ entry, bytes: bytes.slice(), weight: bytes.length + parsedBytes(entry) + 128 });
    await this.serial(async () => {
      const cost = (item: CacheEntry) => item.size + (this.storage.overhead?.(item) ?? 0);
      if (epoch !== this.generation || cost(entry) > this.persistentLimit) return;
      try {
        const entries = (await this.storage.list()).filter(e => e.id !== entry.id).sort((a,b) => a.touched - b.touched);
        let size = entries.reduce((n,e) => n + cost(e), cost(entry));
        for (const old of entries) { if (size <= this.persistentLimit) break; await this.storage.remove(old.id); size -= cost(old); }
        await this.storage.write(entry, bytes);
      } catch { /* Storage may be full, unavailable, or interrupted. */ }
    });
  }
  async load(scope: CacheIdentity, key: string, loader: () => Promise<Uint8Array>, checksum?: string, epoch = this.generation) {
    const id = this.id(scope, key);
    let promise = this.pending.get(id);
    if (!promise) {
      promise = (async () => {
        const cached = await this.get(scope, key, checksum);
        if (cached) return cached;
        this.metrics.loads++; const bytes = await loader();
        if (checksum && hashBytes(bytes) !== checksum) throw new Error('File checksum differs from its verified catalogue.');
        await this.put(scope, key, bytes, epoch); return bytes;
      })();
      this.pending.set(id, promise);
      void promise.finally(() => { if (this.pending.get(id) === promise) this.pending.delete(id); }).catch(() => {});
    }
    return (await promise).slice();
  }
  async json<T>(scope: CacheIdentity, key: string): Promise<T | null> {
    const bytes = await this.get(scope, key); if (!bytes) return null;
    const memory = this.memory.get(this.id(scope, key));
    try {
      const value = memory?.parsed ?? JSON.parse(new TextDecoder().decode(bytes));
      if (memory) this.remember({ ...memory, parsed: value, weight: memory.bytes.length + parsedBytes(memory.entry) + 128 + parsedBytes(value) });
      return clone(value as T);
    } catch { await this.remove(scope, key); return null; }
  }
  async putJson(scope: CacheIdentity, key: string, value: unknown, epoch = this.generation) {
    if (epoch !== this.generation) return;
    await this.put(scope, key, new TextEncoder().encode(JSON.stringify(value)), epoch);
    if (epoch !== this.generation) return;
    // The parsed representation shares the memory budget with its serialized bytes.
    // Charge both copies, since snapshots can otherwise double the resident size.
    const item = this.memory.get(this.id(scope, key));
    if (item) this.remember({ ...item, parsed: clone(value), weight: item.bytes.length + parsedBytes(item.entry) + 128 + parsedBytes(value) });
  }
  async remove(scope: CacheIdentity, key: string) {
    const id = this.id(scope, key), memory = this.memory.get(id);
    if (memory) { this.memory.delete(id); this.memoryBytes -= memory.weight; }
    await this.serial(() => this.storage.remove(id)).catch(() => {});
  }
  async clear(filter: Partial<CacheIdentity> = {}) {
    this.generation++; this.pending.clear();
    for (const [id, value] of this.memory) if (matches(value.entry.scope, filter)) { this.memory.delete(id); this.memoryBytes -= value.weight; }
    await this.serial(async () => { for (const entry of await this.storage.list()) if (matches(entry.scope, filter)) await this.storage.remove(entry.id); }).catch(() => {});
  }
  async usage(filter: Partial<CacheIdentity> = {}) {
    return this.serial(async () => {
      try { const entries = (await this.storage.list()).filter(e => matches(e.scope, filter)); return { bytes: entries.reduce((n,e) => n + e.size + (this.storage.overhead?.(e) ?? 0), 0), entries: entries.length, limit: this.persistentLimit, memoryBytes: this.memoryBytes }; }
      catch { return { bytes: 0, entries: 0, limit: this.persistentLimit, memoryBytes: this.memoryBytes }; }
    });
  }
}
export class ScopedCache {
  constructor(readonly cache: SharedCache, readonly identity: CacheIdentity) {}
  get(key: string) { return this.cache.get(this.identity, key); }
  put(key: string, bytes: Uint8Array, epoch?: number) { return this.cache.put(this.identity, key, bytes, epoch); }
  load(key: string, loader: () => Promise<Uint8Array>, checksum?: string, epoch?: number) { return this.cache.load(this.identity, key, loader, checksum, epoch); }
  json<T>(key: string) { return this.cache.json<T>(this.identity, key); }
  putJson(key: string, value: unknown, epoch?: number) { return this.cache.putJson(this.identity, key, value, epoch); }
  clear() { return this.cache.clear(this.identity); }
}
