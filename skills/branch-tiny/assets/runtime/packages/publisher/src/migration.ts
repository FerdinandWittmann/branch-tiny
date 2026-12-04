import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { BranchError, GoogleClient, Json, Permission, DocumentState, SectionedDocument, SectionedState,
  StorageManifest, Workspace, loadWorkspace, requireOwner, downloadReleaseFile, validateBundle, hash, hashBytes,
  parseJson, scheduleLedger, readScheduledFunctions, attachmentSchema, imageEntrySchema,
  fromBase64, buildArchive, readArchive, encodeRecords, stateRecords, sourceRecords, readSource,
  storageManifestSchema, verifyStorageOwner, sourceDigest, assetSetHash, DOCUMENT_LIMIT } from '@branch/core';
import { buildSectionedSnapshot, sourceSchema, SectionedBuild } from './build';
import { readPrivate, writePrivate } from './localReceipt';
import { requireEmpty } from './project';

const receiptSchema = z.object({ format: z.literal(1), operationId: z.string(), rootId: z.string(), appId: z.string(),
  backupSha256: z.string(), completed: z.array(z.string()), intent: z.string().nullable(),
  sourceDocId: z.string().optional(), staticFileId: z.string().optional(), imagesFileId: z.string().optional(),
  imagesRevision: z.string().optional(), session: z.string().optional(), status: z.enum(['prepared', 'incomplete', 'complete']),
}).strict();
export type MigrationReceipt = z.infer<typeof receiptSchema>;
type Backup = { workspace: Workspace; manifestText: string; state: { data: Json; revision: string };
  permissions: Record<string, Permission[]>; versions: Record<string, string | undefined>;
  bundleText: string; sourceText: string; images: z.infer<typeof imageEntrySchema>[];
  staticSha256: string; imagesSha256: string; frozen: Omit<SectionedBuild, 'assetContents'> };
const receiptPath = (directory: string) => path.join(directory, 'migration.json');
const saveReceipt = (directory: string, receipt: MigrationReceipt) => writePrivate(receiptPath(directory), JSON.stringify(receiptSchema.parse(receipt), null, 2) + '\n');
export async function readMigration(directory: string) {
  const receipt = receiptSchema.parse(JSON.parse((await readPrivate(receiptPath(directory))).toString('utf8')));
  const bytes = await readPrivate(path.join(directory, 'backup.json'));
  if (hashBytes(bytes) !== receipt.backupSha256) throw new BranchError('INTEGRITY', 'The migration backup changed after preflight.');
  const backup = JSON.parse(bytes.toString('utf8')) as Backup;
  if (backup.workspace.manifest.appId !== receipt.appId || backup.workspace.manifest.rootId !== receipt.rootId) throw new BranchError('INTEGRITY', 'The receipt and backup identify different apps.');
  const staticZip = new Uint8Array(await readPrivate(path.join(directory, 'static.zip'))), imagesZip = new Uint8Array(await readPrivate(path.join(directory, 'images.zip')));
  if (hashBytes(staticZip) !== backup.staticSha256 || hashBytes(imagesZip) !== backup.imagesSha256) throw new BranchError('INTEGRITY', 'A backup archive changed after preflight.');
  readArchive(staticZip, { appId: receipt.appId, kind: 'static' }); readArchive(imagesZip, { appId: receipt.appId, kind: 'images' });
  const frozen = backup.frozen;
  if (hash(frozen.bundleText) !== hash(JSON.stringify(frozen.bundle)) || sourceDigest(frozen.config, frozen.textFiles, frozen.assets) !== frozen.sourceDigest) throw new BranchError('INTEGRITY', 'The frozen migration build failed verification.');
  return { receipt, backup, staticZip, imagesZip };
}
export async function preflightMigration(google: GoogleClient, rootId: string, directory: string) {
  const workspace = await loadWorkspace(google, rootId); await requireOwner(google, rootId);
  if (!workspace.manifest.published) throw new BranchError('INVALID_APP', 'Publish the legacy app before migrating it.');
  const root = await google.metadata(rootId), owner = root.owners?.[0]?.permissionId;
  if (!owner || root.owners?.length !== 1) throw new BranchError('OWNER_REQUIRED', 'Migration needs one verifiable folder owner.');
  const operationId = randomUUID(), m = workspace.manifest;
  const state = await new DocumentState(google, m.stateDocId).read();
  if (state.data && typeof state.data === 'object' && !Array.isArray(state.data)) {
    if (Object.values(scheduleLedger(state.data).jobs).some(job => job.pending)) throw new BranchError('MIGRATION_BLOCKED', 'Resolve all pending scheduled attempts before migration.');
    if ('__branchUploads' in state.data) throw new BranchError('MIGRATION_BLOCKED', 'Resolve upload coordination before migration.');
  }
  const sourceText = await downloadReleaseFile(google, m, 'source'), bundleText = await downloadReleaseFile(google, m, 'bundle');
  if (hash(sourceText) !== m.published!.sourceSha256) throw new BranchError('INTEGRITY', 'Legacy source failed verification.');
  const legacyBundle = validateBundle(bundleText, m), source = sourceSchema.parse(parseJson(sourceText, 12 * 1024 * 1024));
  if (source.config.appId !== m.appId) throw new BranchError('INTEGRITY', 'Source belongs to another app.');
  const frozen = await buildSectionedSnapshot(source);
  const oldFunctions = readScheduledFunctions(legacyBundle), functions = readScheduledFunctions(frozen.bundle);
  if (JSON.stringify(oldFunctions.map(({ code: _code, ...fn }) => fn)) !== JSON.stringify(functions.map(({ code: _code, ...fn }) => fn))) throw new BranchError('INTEGRITY', 'The source build changes schedule identities or timing.');
  const ids = [m.rootId, workspace.manifestFileId, m.dataFolderId, m.filesFolderId, m.releasesFolderId, m.stateDocId, m.published!.sourceFileId, m.published!.bundleFileId];
  const versions: Backup['versions'] = {}, permissions: Backup['permissions'] = {};
  for (const id of ids) {
    const file = await google.metadata(id);
    if (file.trashed || !file.ownedByMe || file.owners?.length !== 1 || file.owners[0].permissionId !== owner) throw new BranchError('OWNER_REQUIRED', 'Every legacy file must match the verified folder owner.');
    versions[id] = file.version; permissions[id] = await google.permissions(id);
  }
  const entries: Backup['images'] = [], imageContents = new Map<string, Uint8Array>();
  for (const child of await google.children(m.filesFolderId)) {
    const file = await google.metadata(child.id);
    if (file.trashed || file.mimeType !== 'application/json' || !file.ownedByMe || file.owners?.length !== 1 || file.owners[0].permissionId !== owner) throw new BranchError('MIGRATION_BLOCKED', 'An attachment has an unsupported type or owner.');
    const attachment = attachmentSchema.parse(parseJson(await google.download(file.id), 3 * 1024 * 1024));
    const bytes = fromBase64(attachment.base64), entry = imageEntrySchema.parse({ id: file.id, name: attachment.name, path: `attachments/${file.id}`, sha256: hashBytes(bytes), size: bytes.length, mimeType: attachment.mimeType });
    entries.push(entry); imageContents.set(entry.path, bytes); versions[file.id] = file.version; permissions[file.id] = await google.permissions(file.id);
  }
  const imagesZip = buildArchive({ format: 2, appId: m.appId, kind: 'images', operationId, entries: entries.map(({ id: _id, name: _name, ...entry }) => entry) }, imageContents);
  const staticContents = new Map([...frozen.assetContents].map(([sha, bytes]) => [`assets/${sha}`, bytes]));
  const staticZip = buildArchive({ format: 2, appId: m.appId, kind: 'static', operationId, entries: [...staticContents].map(([assetPath, bytes]) => ({ path: assetPath, sha256: hashBytes(bytes), size: bytes.length, mimeType: frozen.assets.find(asset => asset.sha256 === hashBytes(bytes))!.mimeType })) }, staticContents);
  const placeholder = { format: 2 as const, committed: { revision: 'r'.repeat(200), sha256: hashBytes(imagesZip), operationId, entries }, previous: null, claim: null };
  encodeRecords({ format: 2, kind: 'state', appId: m.appId }, stateRecords(state.data, [{ key: 'system:uploads', value: placeholder as Json }, { key: 'system:migration', value: { operationId, legacyManifestId: workspace.manifestFileId } }]));
  const { assetContents: _contents, ...serializable } = frozen;
  const backup: Backup = { workspace, manifestText: await google.download(workspace.manifestFileId), state, permissions, versions, bundleText, sourceText, images: entries, staticSha256: hashBytes(staticZip), imagesSha256: hashBytes(imagesZip), frozen: serializable };
  if (JSON.stringify(JSON.parse(backup.manifestText)) !== JSON.stringify(m)) throw new BranchError('CONFLICT', 'The legacy entry changed during preflight.');
  await requireEmpty(directory);
  const backupText = JSON.stringify(backup);
  await writePrivate(path.join(directory, 'backup.json'), backupText); await writePrivate(path.join(directory, 'static.zip'), staticZip); await writePrivate(path.join(directory, 'images.zip'), imagesZip);
  const receipt: MigrationReceipt = { format: 1, operationId, rootId, appId: m.appId, backupSha256: hash(backupText), completed: [], intent: null, status: 'prepared' };
  await saveReceipt(directory, receipt); await readMigration(directory);
  return { receipt, stateUnits: encodeRecords({ format: 2, kind: 'state', appId: m.appId }, stateRecords(state.data, [{ key: 'system:uploads', value: placeholder as Json }])).length,
    documentLimit: DOCUMENT_LIMIT, staticBytes: staticZip.length, imagesBytes: imagesZip.length, attachmentCount: entries.length,
    notice: 'Read-only Google preflight completed. Stop all legacy clients and review local uncertainty journals before explicit apply. Backups contain private app data.' };
}
function manifestFor(receipt: MigrationReceipt, backup: Backup): StorageManifest {
  if (!receipt.sourceDocId || !receipt.staticFileId || !receipt.imagesFileId) throw new BranchError('MIGRATION_INCOMPLETE', 'Storage file creation is incomplete.');
  return storageManifestSchema.parse({ format: 2, apiVersion: 1, appId: receipt.appId, title: backup.frozen.title, icon: backup.frozen.icon, primaryColor: backup.frozen.primaryColor,
    rootId: receipt.rootId, sourceDocId: receipt.sourceDocId, stateDocId: backup.workspace.manifest.stateDocId, staticFileId: receipt.staticFileId, imagesFileId: receipt.imagesFileId,
    requiredRunnerVersion: 2, staticVersion: null, published: null, previous: null,
    publication: { operationId: receipt.operationId, releaseId: backup.frozen.bundle.releaseId, baseReleaseId: null, startedAt: new Date(0).toISOString() } });
}
async function originalUnchanged(google: GoogleClient, backup: Backup) {
  if (hash(await google.download(backup.workspace.manifestFileId)) !== hash(backup.manifestText)) throw new BranchError('CONFLICT', 'The old publisher changed the app after preflight.');
  const state = await new DocumentState(google, backup.workspace.manifest.stateDocId).read();
  if (state.revision !== backup.state.revision) throw new BranchError('CONFLICT', 'Legacy state changed after preflight. Create a new preflight before applying migration.');
  for (const [id, version] of Object.entries(backup.versions)) if (version && (await google.metadata(id)).version !== version) throw new BranchError('CONFLICT', 'A legacy file or its permissions changed after preflight.');
}
export async function applyMigration(google: GoogleClient, directory: string, reviewed: boolean) {
  if (!reviewed) throw new BranchError('MIGRATION_REVIEW_REQUIRED', 'Use --clients-stopped-and-journals-reviewed only after stopping legacy clients and reviewing their uncertainty journals.');
  const { receipt, backup, staticZip, imagesZip } = await readMigration(directory);
  await requireOwner(google, receipt.rootId);
  if (receipt.intent) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', `Read migration-status and explicitly recover the recorded ${receipt.intent} before continuing.`);
  if (receipt.status === 'complete') return receipt;
  if (!receipt.completed.includes('state-cutover')) await originalUnchanged(google, backup);
  const run = async (step: string, mutate: () => Promise<void>) => {
    if (receipt.completed.includes(step)) return;
    receipt.intent = step; receipt.status = 'incomplete'; await saveReceipt(directory, receipt);
    try { await mutate(); }
    catch (error) {
      if (error instanceof BranchError && error.code !== 'UNCERTAIN_WRITE') { receipt.intent = null; await saveReceipt(directory, receipt); }
      throw error;
    }
    receipt.completed.push(step); receipt.intent = null; delete receipt.session; await saveReceipt(directory, receipt);
  };
  for (const [kind, key] of [['source', 'sourceDocId'], ['static', 'staticFileId'], ['images', 'imagesFileId']] as const) await run(`create-${kind}`, async () => {
    // Files live in My Drive to avoid inherited public/editor folder permissions.
    const file = await google.json<{ id: string }>('/drive/v3/files?fields=id', 'POST', { name: kind === 'source' ? `${backup.frozen.title} · Source` : `${kind}.zip`, mimeType: kind === 'source' ? 'application/vnd.google-apps.document' : 'application/zip', writersCanShare: false,
      appProperties: { branchMigration: receipt.operationId, branchAppId: receipt.appId, branchKind: kind, branchRootId: receipt.rootId } });
    if (!file?.id) throw new BranchError('UNCERTAIN_WRITE', 'Google did not confirm the created migration file.');
    receipt[key] = file.id; await saveReceipt(directory, receipt);
  });
  const manifest = manifestFor(receipt, backup); await verifyStorageOwner(google, manifest);
  for (const [kind, id, bytes] of [['static', receipt.staticFileId!, staticZip], ['images', receipt.imagesFileId!, imagesZip]] as const) await run(`upload-${kind}`, async () => {
    const result = await google.uploadBinary(id, bytes, { pinned: kind === 'images', onSession: async session => { receipt.session = session; await saveReceipt(directory, receipt); } });
    const observed = await google.downloadBinary(id, kind === 'images' ? result.headRevisionId : undefined);
    if (hashBytes(observed) !== hashBytes(bytes)) throw new BranchError('INTEGRITY', 'A staged migration archive failed verification.');
    if (kind === 'images') { receipt.imagesRevision = result.headRevisionId; await saveReceipt(directory, receipt); }
  });
  await run('stage-source', async () => { await new SectionedDocument(google, manifest.sourceDocId, { kind: 'source', appId: receipt.appId }).initialize(sourceRecords(manifest, backup.frozen.config, backup.frozen.textFiles, null)); });
  // Each permission change gets its own receipt so partial failures cannot cause
  // an automatic duplicate grant. Readback repair is explicit.
  const members = backup.permissions[backup.workspace.manifest.stateDocId].filter(p => p.role !== 'owner');
  for (const [index, member] of members.entries()) for (const id of [manifest.sourceDocId, manifest.staticFileId!, manifest.imagesFileId!]) {
    if (id === manifest.imagesFileId! && member.type !== 'user') continue;
    if (!['user', 'anyone', 'domain'].includes(member.type) || (member.type === 'user' && !member.emailAddress) || (member.type === 'domain' && !member.domain)) throw new BranchError('PERMISSION_REPAIR_REQUIRED', 'An unsupported legacy member must be reviewed manually.');
    const role = id === manifest.imagesFileId! ? 'writer' : 'reader';
    await run(`permission-${index}-${id}`, async () => {
      const matching = (p: Permission) => p.type === member.type && (member.type === 'user' ? p.emailAddress?.toLowerCase() === member.emailAddress?.toLowerCase() : member.type === 'domain' ? p.domain === member.domain : true);
      const existing = (await google.permissions(id)).filter(matching);
      if (existing.some(p => p.role !== role)) throw new BranchError('PERMISSION_REPAIR_REQUIRED', 'Review an unexpected permission before continuing migration.');
      if (!existing.length) await google.json(`/drive/v3/files/${id}/permissions?sendNotificationEmail=false&fields=id`, 'POST', { type: member.type, role, ...(member.type === 'user' ? { emailAddress: member.emailAddress } : member.type === 'domain' ? { domain: member.domain } : { allowFileDiscovery: member.allowFileDiscovery ?? false }) });
      if (!(await google.permissions(id)).some(p => matching(p) && p.role === role)) throw new BranchError('UNCERTAIN_WRITE', 'The migration permission was not confirmed.');
    });
  }
  const uploads = { format: 2, committed: { revision: receipt.imagesRevision!, sha256: backup.imagesSha256, operationId: receipt.operationId, entries: backup.images }, previous: null, claim: null };
  await run('state-cutover', async () => {
    await originalUnchanged(google, backup);
    await new SectionedState(google, manifest.stateDocId, receipt.appId).convertLegacy(backup.state.data, backup.state.revision,
      [{ key: 'system:uploads', value: uploads as Json }, { key: 'system:migration', value: { operationId: receipt.operationId, legacyManifestId: backup.workspace.manifestFileId } }]);
  });
  await run('finalize-source', async () => {
    await verifyStorageOwner(google, manifest);
    const source = await readSource(google, manifest.sourceDocId);
    if (source.manifest.publication?.operationId !== receipt.operationId || source.manifest.published) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'The staged source was changed. Review it before finalizing.');
    const release = { id: backup.frozen.bundle.releaseId, sha256: hash(backup.frozen.bundleText), sourceSha256: backup.frozen.sourceDigest, createdAt: new Date().toISOString(), assets: backup.frozen.assets, assetSetHash: assetSetHash(backup.frozen.assets) };
    const next = { ...source.manifest, staticVersion: (await google.metadata(manifest.staticFileId!)).version ?? null, published: release, publication: null };
    if (hashBytes(await google.downloadBinary(manifest.staticFileId!)) !== backup.staticSha256 || hashBytes(await google.downloadBinary(manifest.imagesFileId!, receipt.imagesRevision)) !== backup.imagesSha256) throw new BranchError('INTEGRITY', 'A migration archive changed before source publication.');
    await new SectionedDocument(google, manifest.sourceDocId, { kind: 'source', appId: receipt.appId }).write(sourceRecords(next, backup.frozen.config, backup.frozen.textFiles, backup.frozen.bundle), source.document.revision);
    if ((await readSource(google, manifest.sourceDocId)).manifest.published?.id !== release.id) throw new BranchError('UNCERTAIN_WRITE', 'Source publication needs readback.');
  });
  await run('mark-legacy', async () => {
    if (hash(await google.download(backup.workspace.manifestFileId)) !== hash(backup.manifestText)) throw new BranchError('CONFLICT', 'The legacy entry changed; review it before marking migration complete.');
    const marker = JSON.stringify({ format: 2, migrated: true, appId: receipt.appId, sourceDocId: manifest.sourceDocId, operationId: receipt.operationId });
    await google.updateText(backup.workspace.manifestFileId, marker);
    if (hash(await google.download(backup.workspace.manifestFileId)) !== hash(marker)) throw new BranchError('UNCERTAIN_WRITE', 'The old entry’s migration marker needs readback.');
  });
  receipt.status = 'complete'; await saveReceipt(directory, receipt); return receipt;
}
export async function migrationStatus(google: GoogleClient, directory: string) {
  const { receipt, backup } = await readMigration(directory); await requireOwner(google, receipt.rootId);
  const observed: Record<string, unknown> = {};
  for (const id of [receipt.sourceDocId, receipt.staticFileId, receipt.imagesFileId].filter(Boolean)) observed[id!] = await google.metadata(id!);
  if (receipt.sourceDocId) observed.source = await readSource(google, receipt.sourceDocId).then(source => ({ publication: source.manifest.publication, published: source.manifest.published?.id })).catch(() => ({ initialized: false }));
  observed.state = await new SectionedState(google, backup.workspace.manifest.stateDocId, receipt.appId).readSystem('migration').then(value => value.value).catch(() => ({ converted: false }));
  return { receipt, observed };
}
export async function recoverMigration(google: GoogleClient, directory: string, adoptFileId?: string) {
  const { receipt, backup, staticZip, imagesZip } = await readMigration(directory); await requireOwner(google, receipt.rootId);
  const step = receipt.intent;
  if (!step) return receipt;
  if (step.startsWith('create-')) {
    const kind = step.slice(7), key = kind === 'source' ? 'sourceDocId' : kind === 'static' ? 'staticFileId' : 'imagesFileId';
    const id = receipt[key] ?? adoptFileId;
    if (!id) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'Supply --adopt-file-id for the exact file found by readback. No creation is repeated.');
    const file = await google.metadata(id);
    if (!file.ownedByMe || file.trashed || file.appProperties?.branchMigration !== receipt.operationId || file.appProperties?.branchAppId !== receipt.appId || file.appProperties?.branchKind !== kind) throw new BranchError('INTEGRITY', 'The selected file does not match this migration operation.');
    receipt[key] = id;
  } else if (step.startsWith('upload-')) {
    const kind = step.slice(7), id = kind === 'static' ? receipt.staticFileId! : receipt.imagesFileId!, bytes = kind === 'static' ? staticZip : imagesZip;
    const head = await google.metadata(id);
    let revision = head.headRevisionId;
    const matches = revision && hashBytes(await google.downloadBinary(id, kind === 'images' ? revision : undefined)) === hashBytes(bytes);
    if (!matches) {
      if (!receipt.session) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'No matching archive or upload session was observed. Do not start a replacement transfer for an uncertain upload.');
      // Explicit recovery continues only bytes confirmed missing in the same session.
      revision = (await google.uploadBinary(id, bytes, { session: receipt.session, pinned: kind === 'images' })).headRevisionId;
      if (hashBytes(await google.downloadBinary(id, kind === 'images' ? revision : undefined)) !== hashBytes(bytes)) throw new BranchError('INTEGRITY', 'Recovered archive verification failed.');
    }
    if (kind === 'images') receipt.imagesRevision = revision;
  } else if (step === 'stage-source' || step === 'finalize-source') {
    const source = await readSource(google, receipt.sourceDocId!);
    if (step === 'stage-source' ? source.manifest.publication?.operationId !== receipt.operationId || !!source.bundle : source.manifest.published?.id !== backup.frozen.bundle.releaseId || source.manifest.publication !== null) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'No matching source commit was observed.');
  } else if (step === 'state-cutover') {
    const state = new SectionedState(google, backup.workspace.manifest.stateDocId, receipt.appId);
    const data = await state.read();
    if (JSON.stringify(data.data) !== JSON.stringify(backup.state.data)) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'Converted data differs from the backup. Review it; no rollback is performed.');
    if (step === 'state-cutover') {
      const migration = (await state.readSystem('migration')).value as Record<string, Json> | null;
      if (migration?.operationId !== receipt.operationId) throw new BranchError('INTEGRITY', 'The state lacks this migration’s identity record.');
    }
  } else if (step === 'mark-legacy') {
    const marker = JSON.parse(await google.download(backup.workspace.manifestFileId));
    if (marker.operationId !== receipt.operationId || marker.sourceDocId !== receipt.sourceDocId || marker.migrated !== true) throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'No matching legacy migration marker was observed.');
  } else if (step.startsWith('permission-')) {
    const match = step.match(/^permission-(\d+)-(.+)$/);
    const member = backup.permissions[backup.workspace.manifest.stateDocId].filter(p => p.role !== 'owner')[Number(match?.[1])];
    const id = match?.[2];
    const observed = id && member ? await google.permissions(id) : [];
    const role = id === receipt.imagesFileId ? 'writer' : 'reader';
    if (!observed.some(p => p.role === role && p.type === member.type && (p.type === 'user' ? p.emailAddress?.toLowerCase() === member.emailAddress?.toLowerCase() : p.type === 'domain' ? p.domain === member.domain : true))) throw new BranchError('PERMISSION_REPAIR_REQUIRED', 'The uncertain permission was not confirmed. Review and explicitly repair it in Drive before recovering; no grant is repeated.');
  } else throw new BranchError('MIGRATION_RECOVERY_REQUIRED', 'Unknown recovery stage; review the receipt manually.');
  receipt.completed.push(step); receipt.intent = null; delete receipt.session; await saveReceipt(directory, receipt); return receipt;
}
