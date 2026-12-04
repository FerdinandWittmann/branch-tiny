import { GoogleClient } from './google';
import { appPrimaryColor } from './identity';
import { Json, MANIFEST_NAME, Manifest, BranchError, Workspace, idSchema, manifestSchema, parseJson, serializeState } from './model';
import { requireOwner } from './owner';
export { requireOwner } from './owner';
import { shareSectionedWorkspace } from './sectionedWorkspace';

export async function assertChild(google: GoogleClient, fileId: string, parentId: string) {
  const file = await google.metadata(fileId);
  if (file.trashed || !file.parents?.includes(parentId)) throw new BranchError('ACCESS_DENIED', 'A workspace file was moved outside this app.');
  return file;
}
export async function loadWorkspace(google: GoogleClient, rootId: string): Promise<Workspace> {
  const root = await google.metadata(rootId);
  if (root.trashed || root.mimeType !== 'application/vnd.google-apps.folder') throw new BranchError('ACCESS_DENIED', 'Choose an available Google Drive folder.');
  const manifests = await google.children(rootId, MANIFEST_NAME);
  if (manifests.length !== 1) throw new BranchError('WORKSPACE_NOT_FOUND', 'Expected one pocket.json in this folder. If it exists, this Google account may still need to authorize the app to access it.');
  const manifest = manifestSchema.parse(parseJson(await google.download(manifests[0].id), 64 * 1024));
  if (manifest.rootId !== rootId) throw new BranchError('INTEGRITY', 'The manifest points to another workspace.');
  await Promise.all([
    assertChild(google, manifest.dataFolderId, rootId),
    assertChild(google, manifest.releasesFolderId, rootId),
    assertChild(google, manifest.filesFolderId, manifest.dataFolderId),
    assertChild(google, manifest.stateDocId, manifest.dataFolderId),
  ]);
  return { manifest, manifestFileId: manifests[0].id, isOwner: !!root.ownedByMe };
}
export async function createWorkspace(google: GoogleClient, title: string, appId: string, initial: Json = {}): Promise<Workspace> {
  manifestSchema.shape.title.parse(title);
  idSchema.parse(appId);
  const initialText = serializeState(initial);
  const root = await google.createFolder(title);
  const releases = await google.createFolder('releases', root.id);
  const data = await google.createFolder('data', root.id);
  const files = await google.createFolder('files', data.id);
  const doc = await google.json<{ documentId: string }>('/docs/v1/documents', 'POST', { title: `${title} · State` });
  await google.request(`/drive/v3/files/${doc.documentId}?addParents=${data.id}&fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await google.json(`/docs/v1/documents/${doc.documentId}:batchUpdate`, 'POST', { requests: [{ insertText: { location: { index: 1 }, text: initialText } }] });
  const manifest: Manifest = manifestSchema.parse({ format: 1, apiVersion: 1, appId, title, primaryColor: appPrimaryColor(title), rootId: root.id, dataFolderId: data.id, filesFolderId: files.id, releasesFolderId: releases.id, stateDocId: doc.documentId, published: null });
  const manifestFile = await google.createText(MANIFEST_NAME, root.id, JSON.stringify(manifest));
  return { manifest, manifestFileId: manifestFile.id, isOwner: true };
}
export async function invite(google: GoogleClient, workspace: Workspace, email: string) {
  if (workspace.manifest.storage) return shareSectionedWorkspace(google, workspace, email);
  await requireOwner(google, workspace.manifest.rootId);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BranchError('INVALID_EMAIL', 'Enter a valid email address.');
  // Grant the root first. A partial failure remains repairable by inviting the same email again.
  await google.grant(workspace.manifest.rootId, email, 'reader', true);
  try { await google.grant(workspace.manifest.dataFolderId, email, 'writer'); }
  catch (error) { throw new BranchError('PARTIAL_INVITE', 'The folder invitation was sent, but data access failed. Invite the same email again to finish granting access.'); }
}
export async function removeMember(google: GoogleClient, workspace: Workspace, email: string) {
  if (workspace.manifest.storage) return shareSectionedWorkspace(google, workspace, email, true);
  await requireOwner(google, workspace.manifest.rootId);
  // Revoke explicit data permission first: removing only the root reader grant leaves data writable.
  for (const id of [workspace.manifest.dataFolderId, workspace.manifest.rootId]) {
    const permissions = await google.permissions(id);
    for (const p of permissions.filter(p => p.type === 'user' && p.emailAddress?.toLowerCase() === email.toLowerCase() && p.role !== 'owner' && !p.permissionDetails?.some(d => d.inherited))) await google.revoke(id, p.id);
  }
}
