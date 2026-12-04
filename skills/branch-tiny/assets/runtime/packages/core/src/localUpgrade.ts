import { AssetsDocument, DocumentUploadReceipt, TempImageStore } from './assetsDocument';
import { fromBase64, hashBytes } from './archives';
import { GoogleClient } from './google';
import { LocalApps, LocalAppRecord } from './localApps';
import { BranchError, Json, Workspace, hash } from './model';
import { SectionedDocument } from './documents';
import { SectionedState } from './sectionedState';
import { createSectionedWorkspace, verifyStorageOwner } from './sectionedWorkspace';
import { ReleaseV2, assetSetHash, readSource, sourceDigest, sourceRecords, storageWorkspace } from './storage';

// Persist before every possibly accepted Drive mutation. Never create a second
// workspace after an uncertain creation, or replay an uncertain asset insertion.
type Upgrade = { account: string; revision: string; fingerprint: string; phase: 'creating' | 'uploading' | 'committing' | 'complete'; workspace?: Workspace; ids: Record<string, string[]>; upload?: DocumentUploadReceipt; pending?: string; stateRevision?: string };
export function remapLocalFiles(value: Json, ids: Record<string, string[]>): Json {
  if (typeof value === 'string') return ids[value]?.[0] ?? value;
  if (Array.isArray(value)) return value.map(item => remapLocalFiles(item, ids));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [ids[key]?.[0] ?? key, remapLocalFiles(item, ids)]));
  return value;
}
export async function uploadLocalApp(google: GoogleClient, local: LocalApps, appId: string, account: string, temp: TempImageStore): Promise<Workspace> {
  return local.storage.exclusive(async () => {
    const record: LocalAppRecord = await local.read(appId), app = record.app;
    if (record.attachments.some(file => /^video\//i.test(file.mimeType) || /\.(mp4|mov|webm|avi|mkv|m4v)$/i.test(file.name))) throw new BranchError('UNSUPPORTED_ASSET', 'This local app contains video files, which Drive app storage does not support. The app will stay local.');
    const key = `upgrade-${hash(appId)}`, saved = await local.storage.read(key);
    const fingerprint = hash(JSON.stringify(record));
    let receipt: Upgrade = saved ? JSON.parse(saved) : { account, revision: record.state.revision, fingerprint, phase: 'creating', ids: {} };
    const persist = () => local.storage.write(key, JSON.stringify(receipt));
    if (receipt.account !== account) throw new BranchError('ACCOUNT_CHANGED', 'Continue this upload with the Google account that started it.');
    if (saved && !receipt.workspace) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Drive creation was interrupted. Your local app is safe. Inspect Drive for the created app files before starting another upload.');
    if (receipt.revision !== record.state.revision || receipt.fingerprint !== fingerprint) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Local source, data or files changed after the interrupted upload. Keep using the local app and review the Drive copy before switching.');
    if (!receipt.workspace) {
      await persist();
      receipt.workspace = await createSectionedWorkspace(google, app.title, appId, record.state.data);
      receipt.phase = 'uploading'; await persist();
    }
    const storage = receipt.workspace.manifest.storage!;
    await verifyStorageOwner(google, storage);
    const assets = new AssetsDocument(google, storage.assetsDocId!, appId, {
      async read() { return receipt.upload ?? null; },
      async write(value) { receipt.upload = value; await persist(); },
      async clear() { delete receipt.upload; await persist(); },
    }, temp, true);
    if (receipt.upload) {
      const interrupted = structuredClone(receipt.upload);
      await assets.recover(interrupted.operationId, 'complete');
      // Recovery may adopt an image whose insertion reply was lost. Read roots
      // from the verified catalogue using its private upload key.
      const rows = (await assets.snapshot()).rows;
      const item = interrupted.items[0];
      const root = item.objectIds[0] ?? rows.find(r => r.block.uploadKey === interrupted.pending?.uploadKey && r.block.part === 0)?.objectId;
      if (!root || !receipt.pending) throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'Read back the interrupted asset before continuing.');
      await assets.readBytes(root, { size: item.size, sha256: item.sha256, mimeType: item.mimeType });
      receipt.ids[receipt.pending] = rows.filter(r => r.objectId === root || r.block.parent === root).sort((a,b) => a.block.part-b.block.part).map(r => r.objectId!);
      delete receipt.pending; await persist();
    }
    const uploads = [...new Map(app.assets.map(asset => [asset.sha256, { key: asset.sha256, name: asset.path, mimeType: asset.mimeType, bytes: fromBase64(asset.base64), role: 'static' as const }])).values(),
      ...record.attachments.map(file => ({ key: file.id, name: file.name, mimeType: file.mimeType, bytes: fromBase64(file.base64), role: 'upload' as const }))];
    for (const upload of uploads) {
      if (receipt.ids[upload.key]) { await assets.readBytes(receipt.ids[upload.key][0], { sha256: hashBytes(upload.bytes), size: upload.bytes.length, mimeType: upload.mimeType }); continue; }
      receipt.pending = upload.key; await persist();
      const [stored] = await assets.writeAssets([upload]);
      receipt.ids[upload.key] = stored.objectIds; delete receipt.pending; delete receipt.upload; await persist();
      // An acknowledged, verified asset insertion is complete; its receipt is
      // retained until the stable object IDs have been durably recorded above.
    }
    const state = new SectionedState(google, storage.stateDocId, appId);
    const data = remapLocalFiles(record.state.data, Object.fromEntries(record.attachments.map(file => [file.id, receipt.ids[file.id]])));
    const observedState = await state.read();
    if (JSON.stringify(observedState.data) !== JSON.stringify(data)) {
      if (receipt.phase === 'committing') throw new BranchError('UPLOAD_RECOVERY_REQUIRED', 'The Drive state differs from the frozen upload. Review it before switching storage.');
      receipt.stateRevision = observedState.revision; receipt.phase = 'committing'; await persist();
      await state.save(data, observedState.revision);
    }
    const descriptors = app.assets.map(({ base64: _bytes, ...asset }) => ({ ...asset, objectIds: receipt.ids[asset.sha256] }));
    const release: ReleaseV2 = { id: app.bundle.releaseId, sha256: hash(JSON.stringify(app.bundle)), sourceSha256: sourceDigest(app.config, app.files, descriptors), createdAt: new Date().toISOString(), assets: descriptors, assetSetHash: assetSetHash(descriptors) };
    const base = await readSource(google, storage.sourceDocId);
    if (!base.manifest.published) {
      if (base.manifest.publication) throw new BranchError('OTHER_PUBLISHER', 'Another publication is in progress.');
      receipt.phase = 'committing'; await persist();
      const manifest = { ...base.manifest, title: app.title, icon: app.icon, primaryColor: app.primaryColor, published: release };
      await new SectionedDocument(google, storage.sourceDocId, { kind: 'source', appId }).write(sourceRecords(manifest, app.config, app.files, app.bundle), base.document.revision);
    }
    const verified = await readSource(google, storage.sourceDocId);
    if (verified.manifest.published?.sha256 !== release.sha256 || verified.manifest.published.sourceSha256 !== release.sourceSha256 || verified.manifest.publication
      || JSON.stringify((await state.read()).data) !== JSON.stringify(data)) throw new BranchError('INTEGRITY', 'The Drive copy failed its final verification. Your local app is still available.');
    await verifyStorageOwner(google, verified.manifest);
    receipt.phase = 'complete'; receipt.workspace = storageWorkspace(verified.manifest, true); await persist();
    return receipt.workspace;
  });
}
