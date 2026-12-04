import { ScopedCache } from './cache';
import { GoogleClient } from './google';
import { BranchError } from './model';

export const isOffline = (error: unknown) => error instanceof BranchError && error.code === 'OFFLINE';
const pending = new WeakMap<object,Map<string,Promise<unknown>>>();
export async function clearDenied(cache: ScopedCache | undefined, error: unknown) {
  // Authentication expiry is reconnectable. Only an actual permission response
  // proves that content must be removed from this account's device cache.
  if (cache && error instanceof BranchError && ['ACCESS_DENIED', 'FILE_AUTHORIZATION_REQUIRED'].includes(error.code))
    await cache.cache.clear({ account: cache.identity.account, app: cache.identity.app });
}
export async function cachedDocument<T>(google: GoogleClient, id: string, cache: ScopedCache | undefined, key: string, read: () => Promise<T>, fresh = false, allowOffline = true): Promise<T> {
  if (!cache) return read();
  if (fresh) { try { return await read(); } catch (error) { await clearDenied(cache,error); throw error; } }
  if (cache.identity.document !== id) throw new BranchError('INTEGRITY', 'The document cache scope differs from the requested document.');
  let loads = pending.get(cache.cache); if (!loads) { loads = new Map(); pending.set(cache.cache,loads); }
  const epoch = cache.cache.epoch, identity = cache.cache.id(cache.identity,key) + ':' + epoch;
  const existing = loads.get(identity); if (existing) return existing as Promise<T>;
  const work = (async () => {
  const cached = await cache.json<{ version: string; value: T }>(key);
  try {
    const metadata = await google.metadata(id);
    if (metadata.trashed) throw new BranchError('ACCESS_DENIED', 'This backing document has been removed.');
    if (cached && metadata.version && cached.version === metadata.version) return cached.value;
    const value = await read();
    // Use the version observed BEFORE reading: a concurrent edit then causes
    // another read next time, rather than labeling older data as a newer version.
    await cache.putJson(key, { version: metadata.version ?? '', value }, epoch);
    return value;
  } catch (error) {
    await clearDenied(cache, error);
    if (cached && allowOffline && isOffline(error)) return cached.value;
    throw error;
  }
  })();
  loads.set(identity,work);
  try { return await work; } finally { if (loads.get(identity) === work) loads.delete(identity); }
}
