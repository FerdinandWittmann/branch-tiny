import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { z } from 'zod';
import { BranchError, idSchema } from './model';

export const ARCHIVE_LIMIT = 50 * 1024 * 1024;
export const LARGE_UPLOAD = 10 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 10_000;
export const hashBytes = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
export const mimeTypeSchema = z.string().max(150).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/);
export const assetSchema = z.object({ path: z.string().min(1).max(1000), sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().nonnegative().max(ARCHIVE_LIMIT), mimeType: mimeTypeSchema }).strict();
export type Asset = z.infer<typeof assetSchema>;
export const archiveCatalogueSchema = z.object({ format: z.literal(2), appId: idSchema, kind: z.enum(['static', 'images']), operationId: idSchema, entries: z.array(assetSchema).max(MAX_ARCHIVE_ENTRIES) }).strict();
export type ArchiveCatalogue = z.infer<typeof archiveCatalogueSchema>;
export const CATALOGUE_PATH = 'branch-catalogue.json';
const invalid = () => new BranchError('INVALID_ARCHIVE', 'The archive is malformed, unsafe, corrupt, or exceeds its limits.');
export function safeArchivePath(path: string) {
  if (!path || path.length > 1000 || /[\\\x00-\x1f:]/.test(path) || path.startsWith('/') || path.split('/').some(s => !s || s === '.' || s === '..') || path === CATALOGUE_PATH) throw invalid();
  return path;
}
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => { for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(bytes: Uint8Array) { let n = 0xffffffff; for (const byte of bytes) n = crcTable[(n ^ byte) & 255] ^ (n >>> 8); return (n ^ 0xffffffff) >>> 0; }
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
function concat(parts: Uint8Array[]) { const result = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let offset = 0; for (const part of parts) { result.set(part, offset); offset += part.length; } return result; }

// ZIP STORE avoids recompressing already compressed artwork. The reader accepts
// only this bounded format, never executes entries, and checks both ZIP indexes.
export function buildArchive(catalogue: ArchiveCatalogue, contents: Map<string, Uint8Array>) {
  archiveCatalogueSchema.parse(catalogue);
  if (new Set(catalogue.entries.map(e => e.path)).size !== catalogue.entries.length || contents.size !== catalogue.entries.length) throw invalid();
  const all = new Map<string, Uint8Array>(); let expanded = 0;
  for (const asset of catalogue.entries) {
    safeArchivePath(asset.path); const bytes = contents.get(asset.path);
    if (!bytes || bytes.length !== asset.size || hashBytes(bytes) !== asset.sha256) throw invalid();
    expanded += bytes.length; all.set(asset.path, bytes);
  }
  const meta = utf8ToBytes(JSON.stringify(catalogue)); expanded += meta.length;
  if (expanded > ARCHIVE_LIMIT) throw invalid(); all.set(CATALOGUE_PATH, meta);
  const local: Uint8Array[] = [], central: Uint8Array[] = []; let offset = 0;
  for (const [path, bytes] of [...all].sort(([a], [b]) => a.localeCompare(b))) {
    const name = utf8ToBytes(path), crc = crc32(bytes);
    const header = new Uint8Array(30 + name.length), d = view(header);
    d.setUint32(0, 0x04034b50, true); d.setUint16(4, 20, true); d.setUint16(6, 0x800, true); d.setUint32(14, crc, true); d.setUint32(18, bytes.length, true); d.setUint32(22, bytes.length, true); d.setUint16(26, name.length, true); header.set(name, 30);
    local.push(header, bytes);
    const directory = new Uint8Array(46 + name.length), c = view(directory);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true); c.setUint32(16, crc, true); c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true); directory.set(name, 46); central.push(directory); offset += header.length + bytes.length;
  }
  const directory = concat(central), footer = new Uint8Array(22), f = view(footer);
  f.setUint32(0, 0x06054b50, true); f.setUint16(8, all.size, true); f.setUint16(10, all.size, true); f.setUint32(12, directory.length, true); f.setUint32(16, offset, true);
  if (offset + directory.length + footer.length > ARCHIVE_LIMIT) throw invalid();
  return concat([...local, directory, footer]);
}
export function readArchive(bytes: Uint8Array, expected: { appId: string; kind: 'static' | 'images' }) {
  try {
    if (bytes.length < 22 || bytes.length > ARCHIVE_LIMIT) throw invalid();
    const d = view(bytes), footer = bytes.length - 22;
    if (d.getUint32(footer, true) !== 0x06054b50 || d.getUint16(footer + 4, true) || d.getUint16(footer + 6, true) || d.getUint16(footer + 20, true)) throw invalid();
    const count = d.getUint16(footer + 10, true), start = d.getUint32(footer + 16, true), length = d.getUint32(footer + 12, true);
    if (count !== d.getUint16(footer + 8, true) || count > MAX_ARCHIVE_ENTRIES + 1 || start + length !== footer) throw invalid();
    let cursor = start, localCursor = 0, expanded = 0;
    const contents = new Map<string, Uint8Array>(); const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > footer || d.getUint32(cursor, true) !== 0x02014b50) throw invalid();
      const flags = d.getUint16(cursor + 8, true), method = d.getUint16(cursor + 10, true), size = d.getUint32(cursor + 24, true), packed = d.getUint32(cursor + 20, true);
      const nameLength = d.getUint16(cursor + 28, true), extra = d.getUint16(cursor + 30, true), comment = d.getUint16(cursor + 32, true), local = d.getUint32(cursor + 42, true);
      if (flags !== 0x800 || method || packed !== size || extra || comment || local !== localCursor || ((d.getUint32(cursor + 38, true) >>> 16) & 0xf000) === 0xa000) throw invalid();
      if (cursor + 46 + nameLength > footer || local + 30 + nameLength + size > start) throw invalid();
      const path = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
      if (path !== CATALOGUE_PATH) safeArchivePath(path);
      if (contents.has(path) || d.getUint32(local, true) !== 0x04034b50 || d.getUint16(local + 6, true) !== flags || d.getUint16(local + 8, true) !== method || d.getUint16(local + 26, true) !== nameLength || d.getUint16(local + 28, true) || decoder.decode(bytes.subarray(local + 30, local + 30 + nameLength)) !== path) throw invalid();
      const data = bytes.subarray(local + 30 + nameLength, local + 30 + nameLength + size), crc = crc32(data);
      if (crc !== d.getUint32(cursor + 16, true) || crc !== d.getUint32(local + 14, true) || d.getUint32(local + 18, true) !== size || d.getUint32(local + 22, true) !== size) throw invalid();
      expanded += size; if (expanded > ARCHIVE_LIMIT) throw invalid();
      contents.set(path, data); localCursor = local + 30 + nameLength + size; cursor += 46 + nameLength;
    }
    if (cursor !== footer || localCursor !== start) throw invalid();
    const meta = contents.get(CATALOGUE_PATH); if (!meta || meta.length > 4 * 1024 * 1024) throw invalid();
    const catalogue = archiveCatalogueSchema.parse(JSON.parse(decoder.decode(meta))); contents.delete(CATALOGUE_PATH);
    if (catalogue.appId !== expected.appId || catalogue.kind !== expected.kind || catalogue.entries.length !== contents.size || new Set(catalogue.entries.map(e => e.path)).size !== contents.size) throw invalid();
    for (const asset of catalogue.entries) { safeArchivePath(asset.path); const content = contents.get(asset.path); if (!content || content.length !== asset.size || hashBytes(content) !== asset.sha256) throw invalid(); }
    return { catalogue, contents };
  } catch (error) { if (error instanceof BranchError) throw error; throw invalid(); }
}
export function toBase64(bytes: Uint8Array) { let text = ''; for (let n = 0; n < bytes.length; n += 8192) text += String.fromCharCode(...bytes.subarray(n, n + 8192)); return btoa(text); }
export function fromBase64(text: string) { const value = atob(text); return Uint8Array.from(value, c => c.charCodeAt(0)); }
export function assetMime(path: string) {
  const extension = path.split('.').at(-1)?.toLowerCase();
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', json: 'application/json', txt: 'text/plain', pdf: 'application/pdf' } as Record<string, string>)[extension ?? ''] ?? 'application/octet-stream';
}
