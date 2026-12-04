import { publicationAppearance } from './appearance';
import { randomUUID } from 'node:crypto';
import { AssetsDocument, BranchError, GoogleClient, ReleaseV2, SectionedDocument, TempImageStore, Workspace, assetSetHash, hash, hashBytes, readSource, sourceDigest, sourceRecords, verifyStorageOwner } from '@branch/core';
import { SectionedBuild } from './build';
import type { PublicationJournal, PublicationReceipt } from './sectionedPublish';

// Desktop journals provide a persistent, process-exclusive temporary image store.
// The in-memory implementation is for embedded publishers and fixtures only.
const temporary = new Map<string, string>();
const busy = new Set<string>();
function memoryTemp(id: string): TempImageStore {
  return { async get() { return temporary.get(id) ?? null; }, async set(value) { if (value) temporary.set(id, value); else temporary.delete(id); },
    async exclusive(work) { if (busy.has(id)) throw new BranchError('UPLOAD_BUSY', 'Another upload is using this temporary image.'); busy.add(id); try { return await work(); } finally { busy.delete(id); } } };
}
function assetsStore(google: GoogleClient, manifest: NonNullable<Workspace['manifest']['storage']>, journal: PublicationJournal, receipt: PublicationReceipt) {
  return new AssetsDocument(google, manifest.assetsDocId!, manifest.appId, {
    async read() { return (await journal.read(manifest.sourceDocId))?.docUpload ?? null; },
    async write(value) { receipt.docUpload = value; await journal.write(receipt); },
    async clear() { delete receipt.docUpload; await journal.write(receipt); },
  }, journal.temp ?? memoryTemp(manifest.sourceDocId), true);
}
export async function publishDocumentRelease(google: GoogleClient, workspace: Workspace, build: SectionedBuild, current: () => boolean, journal: PublicationJournal): Promise<ReleaseV2 | null> {
  const storage = workspace.manifest.storage!;
  if (await journal.read(storage.sourceDocId)) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'Read back the earlier publication receipt before publishing again.');
  if (build.bundle.appId !== storage.appId || hash(JSON.stringify(build.bundle)) !== hash(build.bundleText) || sourceDigest(build.config, build.textFiles, build.assets) !== build.sourceDigest) throw new BranchError('INTEGRITY', 'The frozen build changed.');
  for (const asset of build.assets) { const bytes = build.assetContents.get(asset.sha256); if (!bytes || bytes.length !== asset.size || hashBytes(bytes) !== asset.sha256) throw new BranchError('INTEGRITY', 'A frozen asset changed.'); }
  const base = await readSource(google, storage.sourceDocId); await verifyStorageOwner(google, base.manifest);
  if (base.manifest.format !== 3 || base.manifest.appId !== storage.appId || base.manifest.publication) throw new BranchError('OTHER_PUBLISHER', 'The app identity or publication claim changed.');
  const release: ReleaseV2 = { id: build.bundle.releaseId, sha256: hash(build.bundleText), sourceSha256: build.sourceDigest, createdAt: new Date().toISOString(), assets: build.assets.map(a => ({ ...a, objectIds: ['preflight'] })), assetSetHash: assetSetHash(build.assets) };
  const next = { ...base.manifest, title: build.title, ...publicationAppearance(base, build), published: release, previous: base.manifest.published, publication: null };
  sourceRecords(next, build.config, build.textFiles, build.bundle);
  if (!current()) return null;
  const { assetContents: _contents, sourceText: _text, sourceHash: _sourceHash, ...frozenBuild } = build;
  const receipt: PublicationReceipt = { operationId: randomUUID(), sourceDocId: storage.sourceDocId, releaseId: release.id, phase: 'prepared' };
  receipt.frozenSha256 = await journal.freeze?.({ next, build: frozenBuild, staged: null }); await journal.write(receipt);
  const document = new SectionedDocument(google, storage.sourceDocId, { kind: 'source', appId: storage.appId });
  const claim = { operationId: receipt.operationId, releaseId: release.id, baseReleaseId: base.manifest.published?.id ?? null, startedAt: new Date().toISOString() };
  const claimed = await document.write(sourceRecords({ ...base.manifest, publication: claim }, base.config, base.files, base.bundle), base.document.revision);
  receipt.phase = 'claimed'; await journal.write(receipt);
  const assets = assetsStore(google, next, journal, receipt), rows = (await assets.snapshot()).rows;
  const selected = new Map<string, string[]>();
  for (const asset of build.assets) {
    if (selected.has(asset.sha256)) continue;
    const root = rows.find(r => r.block.role === 'static' && r.block.part === 0 && r.objectId && r.block.sha256 === asset.sha256 && r.block.size === asset.size && r.block.mimeType === asset.mimeType);
    if (root?.objectId) {
      try { await assets.readBytes(root.objectId, asset); selected.set(asset.sha256, rows.filter(r => r.objectId === root.objectId || r.block.parent === root.objectId).sort((a,b) => a.block.part-b.block.part).map(r => r.objectId!)); continue; }
      catch (error) { if (!(error instanceof BranchError) || !['ASSET_LOST', 'ASSET_DAMAGED', 'INTEGRITY'].includes(error.code)) throw error; }
    }
    if (!current()) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The build changed after claiming publication. Review and cancel it.');
    // Each original file is independently durable. Orphaned imports remain harmless.
    const [stored] = await assets.writeAssets([{ name: asset.path, mimeType: asset.mimeType, bytes: build.assetContents.get(asset.sha256)!, role: 'static' }]);
    selected.set(asset.sha256, stored.objectIds);
    receipt.assetObjects = Object.fromEntries(selected); delete receipt.docUpload; await journal.write(receipt);
  }
  release.assets = build.assets.map(a => ({ ...a, objectIds: selected.get(a.sha256)! }));
  receipt.assetObjects = Object.fromEntries(selected); receipt.phase = 'verified'; await journal.write(receipt);
  const observed = await readSource(google, storage.sourceDocId);
  if (observed.document.revision !== claimed.revision || observed.manifest.publication?.operationId !== receipt.operationId || !current()) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The publication claim or build changed. Review before committing.');
  await verifyStorageOwner(google, next);
  await document.write(sourceRecords(next, build.config, build.textFiles, build.bundle), claimed.revision);
  receipt.phase = 'published'; await journal.write(receipt);
  const result = await readSource(google, storage.sourceDocId);
  if (result.manifest.published?.id !== release.id || result.manifest.publication) throw new BranchError('UNCERTAIN_WRITE', 'The source commit needs readback.');
  await journal.clear(storage.sourceDocId); return release;
}
export async function recoverDocumentPublication(google: GoogleClient, sourceDocId: string, operationId: string, journal: PublicationJournal, action: 'complete' | 'cancel') {
  const observed = await readSource(google, sourceDocId); await verifyStorageOwner(google, observed.manifest);
  const receipt = await journal.read(sourceDocId);
  if (receipt?.operationId !== operationId || observed.manifest.publication && observed.manifest.publication.operationId !== operationId) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'No matching local publication was found.');
  const assets = assetsStore(google, observed.manifest, journal, receipt);
  if (receipt.docUpload) await assets.recover(receipt.docUpload.operationId, action);
  if (action === 'cancel') {
    if (observed.manifest.publication) await new SectionedDocument(google, sourceDocId, { kind: 'source', appId: observed.manifest.appId }).write(sourceRecords({ ...observed.manifest, publication: null }, observed.config, observed.files, observed.bundle), observed.document.revision);
    await journal.clear(sourceDocId); return null;
  }
  if (!receipt.frozenSha256 || !journal.frozen) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'Completion requires the frozen build.');
  const frozen = await journal.frozen(receipt.frozenSha256), { build } = frozen;
  if (frozen.next.sourceDocId !== sourceDocId || build.bundle.releaseId !== receipt.releaseId || sourceDigest(build.config, build.textFiles, build.assets) !== build.sourceDigest || hash(JSON.stringify(build.bundle)) !== frozen.next.published?.sha256) throw new BranchError('INTEGRITY', 'The frozen build changed.');
  for (const key of ['appId', 'rootId', 'sourceDocId', 'stateDocId', 'assetsDocId'] as const) if (frozen.next[key] !== observed.manifest[key]) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'A storage reference changed.');
  if (!observed.manifest.publication && observed.manifest.published?.id === receipt.releaseId) { for (const a of observed.manifest.published.assets) await assets.readBytes(a.objectIds![0], a); await journal.clear(sourceDocId); return observed.manifest.published; }
  if (observed.manifest.publication?.baseReleaseId !== (observed.manifest.published?.id ?? null)) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The matching claim was not observed.');
  const rows = (await assets.snapshot()).rows, release = frozen.next.published!;
  release.assets = [];
  for (const asset of build.assets) {
    const root = rows.find(r => r.objectId && r.block.role === 'static' && r.block.part === 0 && r.block.sha256 === asset.sha256 && r.block.mimeType === asset.mimeType && r.block.size === asset.size);
    if (!root?.objectId) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'Some frozen assets were not imported. Cancel this claim and explicitly publish again.');
    await assets.readBytes(root.objectId, asset);
    release.assets.push({ ...asset, objectIds: rows.filter(r => r.objectId === root.objectId || r.block.parent === root.objectId).sort((a,b) => a.block.part-b.block.part).map(r => r.objectId!) });
  }
  await new SectionedDocument(google, sourceDocId, { kind: 'source', appId: observed.manifest.appId }).write(sourceRecords(frozen.next, build.config, build.textFiles, build.bundle), observed.document.revision);
  const completed = await readSource(google, sourceDocId);
  if (completed.manifest.published?.id !== receipt.releaseId || completed.manifest.publication) throw new BranchError('UNCERTAIN_WRITE', 'The recovered source commit needs readback.');
  await journal.clear(sourceDocId); return completed.manifest.published;
}
