import { publicationAppearance } from './appearance';
import { publishDocumentRelease, recoverDocumentPublication } from './documentPublish';
import type { DocumentUploadReceipt, TempImageStore } from '@branch/core';
import { randomUUID } from 'node:crypto';
import { GoogleClient, BranchError, Workspace, ReleaseV2, StorageManifest, SectionedDocument, assetSetHash, buildArchive, hash, hashBytes, loadStaticAssets, readArchive, readSource, sourceDigest, sourceRecords, verifyStorageOwner } from '@branch/core';
import { SectionedBuild } from './build';

export type PublicationReceipt = { operationId: string; sourceDocId: string; releaseId: string; phase: 'prepared' | 'claimed' | 'uploading' | 'verified' | 'published'; session?: string; frozenSha256?: string; docUpload?: DocumentUploadReceipt; assetObjects?: Record<string, string[]> };
export type FrozenPublication = { next: StorageManifest; build: Omit<SectionedBuild, 'assetContents' | 'sourceText' | 'sourceHash'>; staged: Uint8Array | null };
export interface PublicationJournal { temp?: TempImageStore; read(sourceDocId: string): Promise<PublicationReceipt | null>; write(receipt: PublicationReceipt): Promise<void>; clear(sourceDocId: string): Promise<void>;
  freeze?(publication: FrozenPublication): Promise<string>; frozen?(sha256: string): Promise<FrozenPublication> }

export async function publishSectionedRelease(google: GoogleClient, workspace: Workspace, build: SectionedBuild, current: () => boolean, journal: PublicationJournal): Promise<ReleaseV2 | null> {
  const storage = workspace.manifest.storage;
  if (!storage) throw new BranchError('MIGRATION_REQUIRED', 'Migrate the app before publishing a sectioned release.');
  if (storage.format === 3) return publishDocumentRelease(google, workspace, build, current, journal);
  if (await journal.read(storage.sourceDocId)) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'A local publication receipt needs readback and explicit review before another publication.');
  // Re-validate the frozen build before creating a claim or uploading anything.
  if (build.bundle.appId !== storage.appId || hash(JSON.stringify(build.bundle)) !== hash(build.bundleText)
    || sourceDigest(build.config, build.textFiles, build.assets) !== build.sourceDigest) throw new BranchError('INTEGRITY', 'The frozen build was changed or belongs to another app.');
  for (const asset of build.assets) {
    const bytes = build.assetContents.get(asset.sha256);
    if (!bytes || bytes.length !== asset.size || hashBytes(bytes) !== asset.sha256) throw new BranchError('INTEGRITY', 'A frozen static asset was changed.');
  }
  const base = await readSource(google, storage.sourceDocId);
  await verifyStorageOwner(google, base.manifest);
  if (base.manifest.publication) throw new BranchError('OTHER_PUBLISHER', 'This app has an unresolved publication claim. Review it before publishing.');
  if (base.manifest.appId !== storage.appId) throw new BranchError('INTEGRITY', 'The app identity changed.');
  const release: ReleaseV2 = { id: build.bundle.releaseId, sha256: hash(build.bundleText), sourceSha256: build.sourceDigest, createdAt: new Date().toISOString(), assets: build.assets, assetSetHash: assetSetHash(build.assets) };
  const next = { ...base.manifest, title: build.title, ...publicationAppearance(base, build), published: release, previous: base.manifest.published, publication: null };
  sourceRecords(next, build.config, build.textFiles, build.bundle);
  const staticMetadata = await google.metadata(next.staticFileId!);
  const assetsChanged = base.manifest.published?.assetSetHash !== release.assetSetHash;
  if (!assetsChanged && (!base.manifest.staticVersion || staticMetadata.version !== base.manifest.staticVersion)) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The static archive changed outside a completed publication. Review it before publishing code.');
  let staged: Uint8Array | null = null;
  const operationId = randomUUID();
  if (assetsChanged) {
    const committed = readArchive(await google.downloadBinary(next.staticFileId!), { appId: storage.appId, kind: 'static' });
    const retained = new Map<string, ReleaseV2['assets'][number]>();
    for (const asset of [...(base.manifest.published?.assets ?? []), ...(base.manifest.previous?.assets ?? []), ...release.assets]) {
      const existing = retained.get(asset.sha256);
      if (existing && (existing.mimeType !== asset.mimeType || existing.size !== asset.size)) throw new BranchError('INTEGRITY', 'Identical static bytes cannot have conflicting MIME types.');
      retained.set(asset.sha256, asset);
    }
    const contents = new Map<string, Uint8Array>();
    for (const [digest, asset] of retained) {
      const bytes = build.assetContents.get(digest) ?? committed.contents.get(`assets/${digest}`);
      if (!bytes || bytes.length !== asset.size || hashBytes(bytes) !== digest) throw new BranchError('INTEGRITY', 'A retained static asset is missing or invalid.');
      contents.set(`assets/${digest}`, bytes);
    }
    staged = buildArchive({ format: 2, appId: storage.appId, kind: 'static', operationId, entries: [...retained.values()].map(asset => ({ ...asset, path: `assets/${asset.sha256}` })) }, contents);
  }
  if (!current()) return null;
  let receipt: PublicationReceipt = { operationId, sourceDocId: storage.sourceDocId, releaseId: release.id, phase: 'prepared' };
  const { assetContents: _contents, sourceText: _source, sourceHash: _sourceHash, ...frozenBuild } = build;
  receipt.frozenSha256 = await journal.freeze?.({ next, build: frozenBuild, staged });
  await journal.write(receipt);
  const document = new SectionedDocument(google, storage.sourceDocId, { kind: 'source', appId: storage.appId });
  const claim = { operationId, releaseId: release.id, baseReleaseId: base.manifest.published?.id ?? null, startedAt: new Date().toISOString() };
  const claimed = await document.write(sourceRecords({ ...base.manifest, publication: claim }, base.config, base.files, base.bundle), base.document.revision);
  receipt = { ...receipt, phase: 'claimed' }; await journal.write(receipt);
  if (!current()) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The build changed after its publication claim. Review and cancel the claim before another build.');
  if (staged) {
    await google.uploadBinary(next.staticFileId!, staged, { onSession: async session => { receipt = { ...receipt, phase: 'uploading', session }; await journal.write(receipt); } });
    const downloaded = await google.downloadBinary(next.staticFileId!);
    const verified = readArchive(downloaded, { appId: storage.appId, kind: 'static' });
    if (verified.catalogue.operationId !== operationId || hashBytes(downloaded) !== hashBytes(staged)) throw new BranchError('INTEGRITY', 'The staged static archive failed verification. The published release has not moved.');
    const metadata = await google.metadata(next.staticFileId!);
    if (!metadata.version) throw new BranchError('UNCERTAIN_WRITE', 'The archive has no verified version receipt.');
    next.staticVersion = metadata.version;
  }
  receipt = { ...receipt, phase: 'verified' }; await journal.write(receipt);
  const observed = await readSource(google, storage.sourceDocId);
  if (observed.document.revision !== claimed.revision || observed.manifest.publication?.operationId !== operationId) throw new BranchError('OTHER_PUBLISHER', 'The publication claim changed. Review the observed state.');
  await verifyStorageOwner(google, next);
  if (!current()) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The build changed before publication. Review the staged claim.');
  await document.write(sourceRecords(next, build.config, build.textFiles, build.bundle), claimed.revision);
  receipt = { ...receipt, phase: 'published' }; await journal.write(receipt);
  const result = await readSource(google, storage.sourceDocId);
  if (result.manifest.published?.id !== release.id || result.manifest.publication) throw new BranchError('UNCERTAIN_WRITE', 'Publication readback does not match the frozen release.');
  await journal.clear(storage.sourceDocId);
  return release;
}

// This is an explicit user action after inspecting the source and archive. It
// cancels only the matching claim and never rolls shared state or assets back.
export async function cancelPublication(google: GoogleClient, sourceDocId: string, operationId: string, journal: PublicationJournal) {
  const observed = await readSource(google, sourceDocId); await verifyStorageOwner(google, observed.manifest);
  const receipt = await journal.read(sourceDocId);
  if (observed.manifest.publication?.operationId !== operationId && (observed.manifest.publication || receipt?.operationId !== operationId)) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The observed claim does not match the operation selected for cancellation.');
  if (observed.manifest.format === 3) return recoverDocumentPublication(google, sourceDocId, operationId, journal, 'cancel');
  const archive = readArchive(await google.downloadBinary(observed.manifest.staticFileId!), { appId: observed.manifest.appId, kind: 'static' });
  for (const asset of observed.manifest.published?.assets ?? []) {
    const bytes = archive.contents.get(`assets/${asset.sha256}`);
    if (!bytes || hashBytes(bytes) !== asset.sha256) throw new BranchError('INTEGRITY', 'The current release cannot be verified against this archive.');
  }
  const metadata = await google.metadata(observed.manifest.staticFileId!);
  if (observed.manifest.publication) await new SectionedDocument(google, sourceDocId, { kind: 'source', appId: observed.manifest.appId }).write(sourceRecords({ ...observed.manifest, publication: null, staticVersion: metadata.version ?? null }, observed.config, observed.files, observed.bundle), observed.document.revision);
  await journal.clear(sourceDocId);
}

// Explicit recovery uses the saved frozen build, never a new build of files
// that may have changed since the claim. It can resume only the recorded session.
export async function completePublication(google: GoogleClient, sourceDocId: string, operationId: string, journal: PublicationJournal, resumeUpload = false): Promise<ReleaseV2> {
  const receipt = await journal.read(sourceDocId);
  if (!receipt || receipt.operationId !== operationId || !receipt.frozenSha256 || !journal.frozen) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'Completion requires the matching local receipt and verified frozen build.');
  if ((await readSource(google, sourceDocId)).manifest.format === 3) return (await recoverDocumentPublication(google, sourceDocId, operationId, journal, 'complete'))!;
  const frozen = await journal.frozen(receipt.frozenSha256), { build } = frozen;
  const observed = await readSource(google, sourceDocId); await verifyStorageOwner(google, observed.manifest);
  if (sourceDigest(build.config, build.textFiles, build.assets) !== build.sourceDigest || hash(JSON.stringify(build.bundle)) !== frozen.next.published?.sha256 || build.bundle.releaseId !== receipt.releaseId || frozen.next.sourceDocId !== sourceDocId) throw new BranchError('INTEGRITY', 'The frozen publication changed.');
  for (const key of ['appId', 'rootId', 'sourceDocId', 'stateDocId', 'staticFileId', 'imagesFileId'] as const) if (observed.manifest[key] !== frozen.next[key]) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'An app reference changed during publication. Review before completing it.');
  if (!observed.manifest.publication && observed.manifest.published?.id === receipt.releaseId) {
    if (observed.manifest.published.sha256 !== frozen.next.published!.sha256 || observed.manifest.published.sourceSha256 !== build.sourceDigest) throw new BranchError('INTEGRITY', 'The observed release differs from the frozen publication.');
    await loadStaticAssets(google, observed.manifest); await journal.clear(sourceDocId); return observed.manifest.published;
  }
  const claim = observed.manifest.publication;
  if (claim?.operationId !== operationId || claim.releaseId !== receipt.releaseId || claim.baseReleaseId !== (observed.manifest.published?.id ?? null)) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The matching publication claim was not observed.');
  const next = { ...frozen.next };
  if (frozen.staged) {
    let head = await google.downloadBinary(next.staticFileId!);
    if (hashBytes(head) !== hashBytes(frozen.staged)) {
      if (!resumeUpload || !receipt.session) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'No matching staged archive was observed. Explicitly resume the recorded session or cancel this claim.');
      await google.uploadBinary(next.staticFileId!, frozen.staged, { session: receipt.session });
      head = await google.downloadBinary(next.staticFileId!);
    }
    const verified = readArchive(head, { appId: next.appId, kind: 'static' });
    if (verified.catalogue.operationId !== operationId || hashBytes(head) !== hashBytes(frozen.staged)) throw new BranchError('INTEGRITY', 'The recovered archive does not match this publication.');
    next.staticVersion = (await google.metadata(next.staticFileId!)).version ?? null;
    if (!next.staticVersion) throw new BranchError('UNCERTAIN_WRITE', 'No verified archive version was observed.');
  } else if ((await google.metadata(next.staticFileId!)).version !== next.staticVersion) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The static archive changed during a code-only publication.');
  await new SectionedDocument(google, sourceDocId, { kind: 'source', appId: next.appId }).write(sourceRecords(next, build.config, build.textFiles, build.bundle), observed.document.revision);
  const completed = await readSource(google, sourceDocId);
  if (completed.manifest.published?.id !== receipt.releaseId || completed.manifest.publication) throw new BranchError('UNCERTAIN_WRITE', 'The recovered source commit needs readback.');
  await journal.clear(sourceDocId); return completed.manifest.published!;
}
