import { initializeAssetsDocument } from './assetsDocument';
import { GoogleClient } from './google';
import { BranchError, Json, Workspace, idSchema } from './model';
import { SectionedDocument } from './documents';
import { SectionedState } from './sectionedState';
import { buildArchive, hashBytes, readArchive } from './archives';
import { StorageManifest, readSource, requiredFiles, sourceRecords, storageManifestSchema, storageWorkspace } from './storage';
import { appPrimaryColor } from './identity';

export async function verifyStorageOwner(google: GoogleClient, manifest: StorageManifest) {
  const files = await Promise.all(requiredFiles(manifest).map(id => google.metadata(id)));
  const owner = files[0]?.owners?.[0]?.permissionId;
  if (!owner || files.some(file => file.trashed || !file.ownedByMe || file.owners?.length !== 1 || file.owners[0].permissionId !== owner)) {
    throw new BranchError('OWNER_REQUIRED', 'App management requires you to own every app file, with one matching owner.');
  }
}
export async function loadSectionedWorkspace(google: GoogleClient, sourceDocId: string): Promise<Workspace> {
  const entry = await google.metadata(sourceDocId);
  if (entry.mimeType === 'application/vnd.google-apps.folder' || entry.mimeType === 'application/json') throw new BranchError('MIGRATION_REQUIRED', 'This app uses legacy storage. Its owner must migrate it before opening it in this runner.');
  if (entry.trashed || entry.mimeType !== 'application/vnd.google-apps.document') throw new BranchError('INVALID_APP', 'Open an app using its source Google Doc.');
  const { manifest } = await readSource(google, sourceDocId);
  const missing: string[] = [];
  for (const id of requiredFiles(manifest).filter(id => id !== sourceDocId)) {
    try {
      const file = await google.metadata(id);
      const doc = id === manifest.stateDocId || id === manifest.assetsDocId;
      if (file.trashed || file.mimeType !== (doc ? 'application/vnd.google-apps.document' : 'application/zip')
        || file.owners?.length !== 1 || entry.owners?.length !== 1 || file.owners[0].permissionId !== entry.owners[0].permissionId) throw new BranchError('INTEGRITY', 'An app reference has the wrong file type or owner.');
      if ((id === manifest.stateDocId || id === manifest.imagesFileId || id === manifest.assetsDocId) && file.capabilities?.canEdit === false) throw new BranchError('EDIT_ACCESS_REQUIRED', 'Shared data needs edit permission from the app owner. Selecting it again cannot change its sharing.');
    } catch (error) {
      if (error instanceof BranchError && error.code === 'ACCESS_DENIED') missing.push(id); else throw error;
    }
  }
  if (missing.length) throw new MissingFileAuthorization(missing);
  if (entry.ownedByMe) await verifyStorageOwner(google, manifest);
  return storageWorkspace(manifest, !!entry.ownedByMe);
}
export class MissingFileAuthorization extends BranchError {
  constructor(readonly fileIds: string[], readonly includeFolders = false) { super('FILE_AUTHORIZATION_REQUIRED', includeFolders ? 'Select the owner folder in Google Picker to verify ownership for app management.' : 'Select the app’s referenced files in Google Picker to finish opening it.'); }
}
export async function createSectionedWorkspace(google: GoogleClient, title: string, appId: string, initial: Json = {}, format: 2 | 3 = 3): Promise<Workspace> {
  idSchema.parse(appId);
  if (!title.trim() || title.length > 100) throw new BranchError('INVALID_APP', 'Use a title between 1 and 100 characters.');
  // Preflight the complete state before creating any Drive file.
  const { encodeRecords } = await import('./documents');
  const { stateRecords } = await import('./sectionedState');
  encodeRecords({ format: 2, kind: 'state', appId }, stateRecords(initial));
  const root = await google.createFolder(title);
  const source = await google.createDocument(`${title} · Source`, root.id);
  const state = await google.createDocument(`${title} · State`, root.id);
  if (format === 3) {
    const assets = await google.createDocument(`${title} · Assets`, root.id);
    const manifest = storageManifestSchema.parse({ format: 3, apiVersion: 1, appId, title, primaryColor: appPrimaryColor(title), rootId: root.id, sourceDocId: source.id, stateDocId: state.id, assetsDocId: assets.id, requiredRunnerVersion: 3, published: null, previous: null, publication: null });
    await new SectionedState(google, state.id, appId).initialize(initial);
    await initializeAssetsDocument(google, assets.id, appId);
    await verifyStorageOwner(google, manifest);
    await new SectionedDocument(google, source.id, { kind: 'source', appId }).initialize(sourceRecords(manifest, {}, {}, null));
    return storageWorkspace(manifest, true);
  }
  const staticFile = await google.createArchive('static.zip', root.id);
  const images = await google.createArchive('images.zip', root.id);
  const manifest = storageManifestSchema.parse({ format: 2, apiVersion: 1, appId, title, primaryColor: appPrimaryColor(title), rootId: root.id,
    sourceDocId: source.id, stateDocId: state.id, staticFileId: staticFile.id, imagesFileId: images.id, requiredRunnerVersion: 2,
    staticVersion: null, published: null, previous: null, publication: null });
  for (const [kind, id] of [['static', staticFile.id], ['images', images.id]] as const) {
    const bytes = buildArchive({ format: 2, appId, kind, operationId: `initial-${appId}`, entries: [] }, new Map());
    const uploaded = await google.uploadBinary(id, bytes, { pinned: kind === 'images' });
    const verified = await google.downloadBinary(id, kind === 'images' ? uploaded.headRevisionId : undefined);
    readArchive(verified, { appId, kind });
    if (hashBytes(bytes) !== hashBytes(verified)) throw new BranchError('INTEGRITY', 'The initial archive failed verification.');
    if (kind === 'static') manifest.staticVersion = (await google.metadata(id)).version ?? null;
    if (kind === 'images') {
      const store = new SectionedState(google, state.id, appId);
      const initialized = await store.initialize(initial);
      await store.saveSystem('uploads', { format: 2, committed: { revision: uploaded.headRevisionId!, sha256: hashBytes(bytes), operationId: `initial-${appId}`, entries: [] }, previous: null, claim: null }, initialized.revision);
    }
  }
  await verifyStorageOwner(google, manifest);
  await new SectionedDocument(google, source.id, { kind: 'source', appId }).initialize(sourceRecords(manifest, {}, {}, null));
  return storageWorkspace(manifest, true);
}
export async function shareSectionedWorkspace(google: GoogleClient, workspace: Workspace, email: string, remove = false) {
  const storage = workspace.manifest.storage;
  if (!storage) throw new BranchError('MIGRATION_REQUIRED', 'Migrate this app before changing its selected-file permissions.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BranchError('INVALID_EMAIL', 'Enter a valid email address.');
  await verifyStorageOwner(google, storage);
  const errors: string[] = [];
  for (const id of requiredFiles(storage)) {
    const role = id === storage.sourceDocId || id === storage.staticFileId ? 'reader' : 'writer';
    try {
      const permissions = await google.permissions(id);
      const explicit = permissions.filter(permission => permission.type === 'user' && permission.emailAddress?.toLowerCase() === email.toLowerCase() && permission.role !== 'owner' && !permission.permissionDetails?.some(detail => detail.inherited));
      if (remove) { for (const permission of explicit) await google.revoke(id, permission.id); }
      else if (!explicit.some(permission => permission.role === role)) {
        if (explicit.length) throw new BranchError('PERMISSION_REPAIR_REQUIRED', 'An existing permission has a different role. Review it in Google Drive.');
        await google.grant(id, email, role, id === storage.sourceDocId);
      }
      const observed = (await google.permissions(id)).filter(permission => permission.type === 'user' && permission.emailAddress?.toLowerCase() === email.toLowerCase());
      if (remove ? observed.length > 0 : !observed.some(permission => permission.role === role)) errors.push(id);
    } catch (error) {
      // Do not re-issue an uncertain permission mutation. Readback remains an
      // explicit repair step, including any inherited permissions.
      errors.push(id);
      if (error instanceof BranchError && error.code === 'UNCERTAIN_WRITE') break;
    }
  }
  if (errors.length) throw new BranchError('PERMISSION_REPAIR_REQUIRED', `Some file permissions need review and explicit repair: ${errors.join(', ')}.`);
}
