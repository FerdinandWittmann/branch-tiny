import { z } from 'zod';
import { ARCHIVE_LIMIT, assetSchema, fromBase64, hashBytes, safeArchivePath, toBase64 } from './archives';
import { Attachment, attachmentSchema } from './attachments';
import { BranchError, Bundle, Json, StateRead, Workspace, appIconSchema, bundleSchema, byteLength, hash, idSchema, jsonSchema, parseJson, serializeState } from './model';
import { primaryColorSchema } from './identity';
import { validateAssetContents } from './staticAssets';
import { readScheduledFunctions } from './schedules';
import { readCallableFunctions } from './callableFunctions';

const base64 = z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export const localPackageSchema = z.object({
  format: z.literal(1), kind: z.literal('branch-local-app'), title: z.string().min(1).max(100),
  icon: appIconSchema.optional(), primaryColor: primaryColorSchema.optional(),
  config: jsonSchema, files: z.record(z.string()), bundle: bundleSchema,
  assets: z.array(assetSchema.extend({ base64 }).strict()).max(10000),
  initialState: jsonSchema.default({}),
}).strict();
export type LocalAppPackage = z.infer<typeof localPackageSchema>;
export type LocalAppRecord = { app: LocalAppPackage; state: StateRead; attachments: (Attachment & { id: string })[] };
export type LocalAppSummary = Pick<LocalAppPackage, 'title' | 'icon' | 'primaryColor'> & { appId: string; rootId: string; storageLocation: 'local' };
const summarySchema = localPackageSchema.pick({ title: true, icon: true, primaryColor: true }).extend({ appId: idSchema, rootId: idSchema, storageLocation: z.literal('local') }).strict();
export const LOCAL_DEVICE = 'branch-local-device';
export function localAppId(appId: string) { return `local-${hash(idSchema.parse(appId)).slice(0, 32)}`; }
export function validateLocalPackage(input: unknown): LocalAppPackage {
  const app = localPackageSchema.parse(input);
  if (!app.config || typeof app.config !== 'object' || Array.isArray(app.config) || app.config.appId !== app.bundle.appId) throw new BranchError('INTEGRITY', 'The local source and release belong to different apps.');
  for (const name of Object.keys(app.files)) { safeArchivePath(name); if (!name.startsWith('src/') || /(?:secret|credentials|token)\./i.test(name)) throw new BranchError('UNSAFE_SOURCE', 'Local packages may contain only app source under src/.'); }
  if (!app.files['src/index.html'] || !app.files[String(app.config.entry ?? 'src/main.ts')]) throw new BranchError('INVALID_APP', 'The local package is missing its source.');
  const paths = new Set<string>(), unique = new Map<string, { sha256: string; mimeType: string; bytes: Uint8Array }>();
  for (const asset of app.assets) {
    if (!asset.path.startsWith('src/') || paths.has(asset.path)) throw new BranchError('INTEGRITY', 'Duplicate or invalid static path.');
    paths.add(asset.path);
    safeArchivePath(asset.path);
    if (Object.hasOwn(app.files, asset.path)) throw new BranchError('INTEGRITY', 'Source and static asset paths overlap.');
    const bytes = fromBase64(asset.base64);
    if (bytes.length !== asset.size || hashBytes(bytes) !== asset.sha256) throw new BranchError('INTEGRITY', 'A local static asset failed its byte check.');
    const previous = unique.get(asset.sha256);
    if (previous && previous.mimeType !== asset.mimeType) throw new BranchError('INTEGRITY', 'Conflicting static asset types.');
    unique.set(asset.sha256, { sha256: asset.sha256, mimeType: asset.mimeType, bytes });
  }
  validateAssetContents([...unique.values()]); serializeState(app.initialState);
  const functions = [...readScheduledFunctions(app.bundle), ...readCallableFunctions(app.bundle)];
  if (new Set(functions.map(fn => fn.id)).size !== functions.length) throw new BranchError('INVALID_APP', 'Function IDs must be unique.');
  return app;
}
export function parseLocalPackage(text: string) { return validateLocalPackage(parseJson(text, ARCHIVE_LIMIT * 2)); }
export function localBundle(app: LocalAppPackage): Bundle {
  return { ...app.bundle, staticAssets: [...new Map(app.assets.map(a => [a.sha256, { sha256: a.sha256, mimeType: a.mimeType, bytes: fromBase64(a.base64) }])).values()] };
}
export function localWorkspace(app: LocalAppPackage): Workspace {
  const rootId = localAppId(app.bundle.appId);
  return { isOwner: true, manifestFileId: rootId, manifest: { format: 1, apiVersion: 1, appId: app.bundle.appId, title: app.title, icon: app.icon, primaryColor: app.primaryColor, rootId,
    dataFolderId: `${rootId}-data`, filesFolderId: `${rootId}-files`, releasesFolderId: `${rootId}-releases`, stateDocId: `${rootId}-state`,
    published: { id: app.bundle.releaseId, bundleFileId: rootId, sourceFileId: rootId, sha256: hash(JSON.stringify(app.bundle)), sourceSha256: hash(JSON.stringify(app.files)), createdAt: '2026-01-01T00:00:00.000Z' } } };
}
// Platform adapters provide a durable commit and serialize all reads and mutations.
export interface LocalStorageAdapter { read(key: string): Promise<string | null>; write(key: string, value: string): Promise<void>; remove(key: string): Promise<void>; exclusive<T>(work: () => Promise<T>): Promise<T> }
export class LocalApps {
  constructor(readonly storage: LocalStorageAdapter, private newId: () => string) {}
  private key(appId: string) { return `app-${hash(idSchema.parse(appId))}`; }
  private async commit(appId: string, record: LocalAppRecord) {
    const text = JSON.stringify(record);
    if (byteLength(text) > ARCHIVE_LIMIT * 3) throw new BranchError('TOO_LARGE', 'The complete local app exceeds the device package limit.');
    await this.storage.write(this.key(appId), text);
  }
  private async index(): Promise<LocalAppSummary[]> { return z.array(summarySchema).max(100).parse(JSON.parse(await this.storage.read('index') ?? '[]')); }
  async list(): Promise<LocalAppSummary[]> { return this.storage.exclusive(() => this.index()); }
  async read(appId: string): Promise<LocalAppRecord> {
    const text = await this.storage.read(this.key(appId));
    if (!text) throw new BranchError('NOT_FOUND', 'This local app is no longer on this device.');
    const record = z.object({ app: localPackageSchema, state: z.object({ data: jsonSchema, revision: idSchema }).strict(), attachments: z.array(attachmentSchema.extend({ id: idSchema })).max(10000) }).strict().parse(parseJson(text, ARCHIVE_LIMIT * 3));
    record.app = validateLocalPackage(record.app);
    if (record.app.bundle.appId !== appId) throw new BranchError('INTEGRITY', 'This local app has the wrong identity.');
    return record;
  }
  async import(input: unknown, preserveAppearance = true): Promise<LocalAppRecord> { let app = validateLocalPackage(input); return this.storage.exclusive(async () => {
    const ids = await this.index(), exists = ids.some(item => item.appId === app.bundle.appId);
    if (!exists && ids.length >= 100) throw new BranchError('TOO_MANY_APPS', 'Remove a local app before importing another.');
    const previous = exists ? await this.read(app.bundle.appId) : null;
    if (previous && preserveAppearance) {
      const before = previous.app.config as Record<string, Json>, after = app.config as Record<string, Json>;
      const iconPath = typeof before.icon === 'string' ? before.icon : undefined;
      const sameIcon = before.icon === after.icon && (!iconPath || previous.app.assets.find(asset => asset.path === iconPath)?.sha256 === app.assets.find(asset => asset.path === iconPath)?.sha256);
      const sameColor = before.title === after.title && before.primaryColor === after.primaryColor;
      app = { ...app, icon: sameIcon ? previous.app.icon : app.icon, primaryColor: sameColor ? previous.app.primaryColor : app.primaryColor };
    }
    const record: LocalAppRecord = { app, state: previous?.state ?? { data: app.initialState, revision: this.newId() }, attachments: previous?.attachments ?? [] };
    await this.commit(app.bundle.appId, record);
    const summary: LocalAppSummary = { title: app.title, icon: app.icon, primaryColor: app.primaryColor, appId: app.bundle.appId, rootId: localAppId(app.bundle.appId), storageLocation: 'local' };
    await this.storage.write('index', JSON.stringify([summary, ...ids.filter(item => item.appId !== app.bundle.appId)]));
    return record;
  }); }
  async remove(appId: string) { await this.storage.exclusive(async () => { await this.storage.write('index', JSON.stringify((await this.index()).filter(item => item.appId !== appId))); await this.storage.remove(this.key(appId)); }); }
  async save(appId: string, data: Json, revision: string, scheduled = false): Promise<StateRead> { serializeState(data); return this.storage.exclusive(async () => {
    const current = await this.read(appId);
    if (current.state.revision !== revision) throw new BranchError('CONFLICT', 'Local data changed. Read it again before saving.');
    if (!scheduled) {
      const existing = current.state.data;
      const ledger = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing.__pocketSchedules : undefined;
      if (ledger !== undefined) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BranchError('INVALID_DATA', 'Apps with schedules must keep object state.');
        data = { ...data, __pocketSchedules: ledger };
      } else if (data && typeof data === 'object' && !Array.isArray(data) && '__pocketSchedules' in data) throw new BranchError('INVALID_DATA', '__pocketSchedules is managed by the runner.');
    }
    const state = { data: jsonSchema.parse(data), revision: this.newId() };
    serializeState(state.data);
    await this.commit(appId, { ...current, state }); return state;
  }); }
  state(appId: string) { return { read: async () => (await this.read(appId)).state, save: (data: Json, revision: string) => this.save(appId, data, revision), saveScheduled: (data: Json, revision: string) => this.save(appId, data, revision, true) }; }
  attachments(appId: string) {
    const writeMany = async (input: Attachment[]) => this.storage.exclusive(async () => {
      const files = z.array(attachmentSchema).min(1).max(100).parse(input), current = await this.read(appId);
      const added = files.map(file => ({ ...file, id: `local-file-${this.newId()}` }));
      const attachments = [...current.attachments, ...added];
      if (attachments.length > 10000 || attachments.reduce((n, f) => n + fromBase64(f.base64).length, 0) > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'Local attachments exceed 50 MiB or 10,000 files.');
      await this.commit(appId, { ...current, attachments }); return added.map(({ id, name }) => ({ id, name }));
    });
    return { journal: { async read() { return null; } },
      list: async () => (await this.read(appId)).attachments.map(({ id, name }) => ({ id, name })),
      read: async (id: string) => { const file = (await this.read(appId)).attachments.find(f => f.id === id); if (!file) throw new BranchError('NOT_FOUND', 'This file is not in this local app.'); const { id: _id, ...attachment } = file; return attachmentSchema.parse(attachment); },
      writeMany, write: async (file: Attachment) => (await writeMany([file]))[0], async recover() {},
    };
  }
}
export function encodeLocalAsset(asset: { path: string; sha256: string; size: number; mimeType: string }, bytes: Uint8Array) { return { ...asset, base64: toBase64(bytes) }; }
