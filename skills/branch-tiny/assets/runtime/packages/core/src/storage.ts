import { assetObjectIdSchema } from './assetsDocument';
import { z } from 'zod';
import { assetSchema, safeArchivePath } from './archives';
import { DocumentRecord, RecordSnapshot, decodeRecords, encodeRecords } from './documents';
import { GoogleClient } from './google';
import { decodeDocument } from './state';
import { BranchError, Bundle, Json, Workspace, appIconSchema, bundleSchema, hash, idSchema } from './model';
import { primaryColorSchema } from './identity';
import { ScopedCache } from './cache';
import { cachedDocument } from './cachedDocuments';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const staticAssetSchema = assetSchema.extend({ objectIds: z.array(assetObjectIdSchema).min(1).max(67).optional() }).refine(asset => {
  try { safeArchivePath(asset.path); return true; } catch { return false; }
}, 'Unsafe static path');
export const releaseV2Schema = z.object({ id: idSchema, sha256: digest, sourceSha256: digest, createdAt: z.string().datetime(),
  assets: z.array(staticAssetSchema).max(10_000), assetSetHash: digest,
}).strict().refine(release => new Set(release.assets.map(asset => asset.path)).size === release.assets.length, 'Duplicate asset paths');
export type ReleaseV2 = z.infer<typeof releaseV2Schema>;
export const publicationClaimSchema = z.object({ operationId: idSchema, releaseId: idSchema, baseReleaseId: idSchema.nullable(), startedAt: z.string().datetime() }).strict();
export const storageManifestSchema = z.object({ format: z.union([z.literal(2), z.literal(3)]), apiVersion: z.literal(1), appId: idSchema,
  title: z.string().min(1).max(100), icon: appIconSchema.optional(), primaryColor: primaryColorSchema.optional(),
  rootId: idSchema, sourceDocId: idSchema, stateDocId: idSchema, staticFileId: idSchema.optional(), imagesFileId: idSchema.optional(), assetsDocId: idSchema.optional(),
  // Retained only to parse older manifests; Tiny never reads or requires this Doc.
  notificationDocId: idSchema.optional(), requiredRunnerVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]),
  staticVersion: z.string().max(1000).nullable().optional(),
  published: releaseV2Schema.nullable(), previous: releaseV2Schema.nullable(), publication: publicationClaimSchema.nullable(),
}).strict().superRefine((manifest, context) => {
  if (manifest.format === 2 ? (!manifest.staticFileId || !manifest.imagesFileId || manifest.assetsDocId || manifest.staticVersion === undefined || manifest.requiredRunnerVersion !== 2) : (!manifest.assetsDocId || manifest.staticFileId || manifest.imagesFileId || manifest.staticVersion !== undefined || manifest.requiredRunnerVersion < 3 || [manifest.published, manifest.previous].some(r => r?.assets.some(a => !a.objectIds)))) context.addIssue({ code: 'custom', message: 'Invalid references for this storage format.' });
  const ids = requiredFiles(manifest);
  if (new Set(ids).size !== ids.length || ids.includes(manifest.rootId)) context.addIssue({ code: 'custom', message: 'Storage references must identify different files.' });
});
export type StorageManifest = z.infer<typeof storageManifestSchema>;
export type SourceSnapshot = { manifest: StorageManifest; config: Json; files: Record<string, string>; bundle: Bundle | null; document: RecordSnapshot };
const logicalAssets = (assets: ReleaseV2['assets']) => assets.map(({ objectIds: _ids, ...asset }) => asset).sort((a, b) => a.path.localeCompare(b.path));
export function assetSetHash(assets: ReleaseV2['assets']) { return hash(JSON.stringify(logicalAssets(assets))); }
export function sourceDigest(config: Json, files: Record<string, string>, assets: ReleaseV2['assets']) {
  return hash(JSON.stringify({ config, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))), assets: logicalAssets(assets) }));
}
export function sourceRecords(manifest: StorageManifest, config: Json, files: Record<string, string>, bundle: Bundle | null): DocumentRecord[] {
  const normalized = JSON.parse(JSON.stringify(storageManifestSchema.parse(manifest))) as Json;
  const records: DocumentRecord[] = [{ key: 'manifest', value: normalized }, { key: 'config', value: config },
    ...Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({ key: `source:${name}`, value })), { key: 'compiled', value: bundle as Json }];
  encodeRecords({ format: 2, kind: 'source', appId: manifest.appId }, records); return records;
}
export function parseSource(document: RecordSnapshot, sourceDocId: string): SourceSnapshot {
  try {
    const manifest = storageManifestSchema.parse(document.records.find(record => record.key === 'manifest')?.value);
    if (document.header.kind !== 'source' || manifest.sourceDocId !== sourceDocId || manifest.appId !== document.header.appId) throw new Error();
    const config = document.records.find(record => record.key === 'config');
    const compiled = document.records.find(record => record.key === 'compiled');
    if (!config || !compiled || document.records.some(record => !['manifest', 'config', 'compiled'].includes(record.key) && !record.key.startsWith('source:'))) throw new Error();
    const files: Record<string, string> = {};
    for (const record of document.records.filter(record => record.key.startsWith('source:'))) {
      const name = record.key.slice(7); safeArchivePath(name);
      if (!name.startsWith('src/') || typeof record.value !== 'string') throw new Error();
      files[name] = record.value;
    }
    const bundle = compiled.value === null ? null : bundleSchema.parse(compiled.value);
    if (manifest.published) {
      const release = manifest.published;
      if (!bundle || bundle.appId !== manifest.appId || bundle.releaseId !== release.id || hash(JSON.stringify(bundle)) !== release.sha256
        || sourceDigest(config.value, files, release.assets) !== release.sourceSha256 || assetSetHash(release.assets) !== release.assetSetHash) throw new Error();
    } else if (bundle) throw new Error();
    return { manifest, config: config.value, files, bundle, document };
  } catch { throw new BranchError('INTEGRITY', 'The source document has invalid references, records, identity or release hashes.'); }
}
export async function readSource(google: GoogleClient, id: string, cache?: ScopedCache): Promise<SourceSnapshot> {
  if (cache) {
    const source = await cachedDocument(google, id, cache, 'source-v4', async () => {
      const value = await readSource(google,id);
      return { ...value,document: { ...value.document,ranges: [...value.document.ranges] } };
    });
    return parseSource({ ...source.document,ranges:new Map(source.document.ranges) }, id);
  }
  // Read the self-identifying header first, then validate it against the entry ID.
  type Raw = Parameters<typeof decodeDocument>[0] & { namedRanges?: RecordSnapshot['namedRanges']; tabs?: (NonNullable<Parameters<typeof decodeDocument>[0]['tabs']>[number] & { documentTab?: { namedRanges?: RecordSnapshot['namedRanges'] } })[] };
  const raw = await google.request<Raw>(`/docs/v1/documents/${encodeURIComponent(id)}?includeTabsContent=true`);
  // Assets use a different record format; identify a wrong selection before the
  // strict Source parser can mistake it for a damaged Source Doc.
  try {
    const content = raw.tabs?.[0].documentTab?.body?.content ?? raw.body?.content ?? [];
    const firstLine = content.flatMap(block => block.paragraph?.elements ?? []).map(element => element.textRun?.content ?? '').join('').split('\n')[0];
    const header = JSON.parse(firstLine);
    if (['state', 'assets'].includes(header.kind)) throw new BranchError('INVALID_APP', `This is the ${header.kind === 'state' ? 'State' : 'Assets'} Doc. Choose this app’s Source Doc.`);
  } catch (error) { if (error instanceof BranchError) throw error; }
  const decoded = decodeDocument(raw, false), records = decodeRecords(decoded.text);
  if (records.header.kind !== 'source') throw new BranchError('INVALID_APP', 'Choose this app’s source Google Doc.');
  const snapshot = { ...records, revision: decoded.revision, tabId: decoded.tabId, namedRanges: raw.tabs?.[0].documentTab?.namedRanges ?? raw.namedRanges ?? {} };
  return parseSource(snapshot, id);
}
// The host API retains its established shape while its storage references change.
// This projection is never serialized to Drive as a legacy entry point.
export function storageWorkspace(manifest: StorageManifest, isOwner: boolean): Workspace {
  const release = manifest.published;
  return { isOwner, manifestFileId: manifest.sourceDocId, manifest: { format: 1, apiVersion: 1, appId: manifest.appId,
    title: manifest.title, icon: manifest.icon, primaryColor: manifest.primaryColor, rootId: manifest.rootId,
    stateDocId: manifest.stateDocId, dataFolderId: manifest.stateDocId, filesFolderId: manifest.assetsDocId ?? manifest.imagesFileId!,
    releasesFolderId: manifest.assetsDocId ?? manifest.staticFileId!, storage: manifest,
    published: release ? { id: release.id, bundleFileId: manifest.sourceDocId, sourceFileId: manifest.sourceDocId,
      sha256: release.sha256, sourceSha256: release.sourceSha256, createdAt: release.createdAt } : null } };
}
export function requiredFiles(manifest: StorageManifest) {
  return [manifest.sourceDocId, manifest.stateDocId, ...(manifest.format === 3 ? [manifest.assetsDocId!] : [manifest.staticFileId!, manifest.imagesFileId!])];
}
export function sourceDocumentId(input: string) { const match = input.match(/\/document\/d\/([\w-]+)/); return idSchema.parse(match ? match[1] : input.trim()); }
