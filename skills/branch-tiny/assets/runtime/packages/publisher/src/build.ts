import { readFile, readdir, lstat, mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { build, type Plugin } from 'esbuild';
import { z } from 'zod';
import { projectFile } from './filenames';
import { BUNDLE_LIMIT, Bundle, BranchError, byteLength, hash, idSchema, scheduleConfigSchema, callableFunctionConfigSchema, bundleSchema, encodeScheduledFunctions, encodeCallableFunctions, appIconSchema, primaryColorSchema, appPrimaryColor, connectionsSchema, ARCHIVE_LIMIT, ReleaseV2, assetMime, hashBytes, sourceDigest, sourceRecords, storageManifestSchema, encodeRecords, Json, notificationFieldsSchema, notificationLabelSchema, encodeNotifications, declaresNotifications } from '@branch/core';

export const appConfigSchema = z.object({ appId: idSchema, title: z.string().min(1).max(100), entry: z.string().default('src/main.ts'), apiVersion: z.literal(1).default(1),
  icon: z.string().min(1).optional(),
  primaryColor: primaryColorSchema.optional(),
  connections: connectionsSchema.optional(),
  functions: z.array(callableFunctionConfigSchema.extend({ entry: z.string() }).strict()).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Function IDs must be unique').optional(),
  // `notify` on a scheduled function and `notifications` on state fields decide what
  // members who opted in are told about. Anything not listed stays silent.
  scheduledFunctions: z.array(scheduleConfigSchema.extend({ entry: z.string(), notify: z.boolean().optional() }).strict()).max(8).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Schedule IDs must be unique').optional(),
  notifications: notificationFieldsSchema.optional(),
}).strict().refine(config => { const ids = [...(config.functions ?? []), ...(config.scheduledFunctions ?? [])].map(fn => fn.id); return new Set(ids).size === ids.length; }, 'Callable and scheduled function IDs must be unique across the app.');
export const sourceSchema = z.object({ format: z.literal(1), config: appConfigSchema, files: z.record(z.string()) }).strict();
export type Source = z.infer<typeof sourceSchema>;
export type BuildResult = { bundle: Bundle; bundleText: string; sourceText: string; sourceHash: string; title: string; icon?: string; primaryColor: string };
const extensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.html']);
export function safeSourcePath(name: string) {
  if (!name.startsWith('src/') || name.includes('\\') || name.split('/').some(s => !s || s === '.' || s === '..' || s.startsWith('.')) || !extensions.has(path.extname(name).toLowerCase()) || /(?:secret|credentials|google-services|service-account|token)\./i.test(name)) throw new BranchError('UNSAFE_SOURCE', `Not a publishable source path: ${name}`);
  return name;
}
export async function snapshot(project: string, limit = BUNDLE_LIMIT): Promise<Source> {
  const configPath = await projectFile(project, 'app');
  if ((await lstat(configPath)).isSymbolicLink()) throw new BranchError('UNSAFE_SOURCE', 'The app configuration cannot be a symlink.');
  const config = appConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')));
  const files: Record<string, string> = {};
  let size = 0;
  async function walk(relative: string) {
    const stat = await lstat(path.join(project, relative));
    if (stat.isSymbolicLink()) throw new BranchError('UNSAFE_SOURCE', 'Source symlinks are not published.');
    if (stat.isDirectory()) {
      for (const name of (await readdir(path.join(project, relative))).sort()) {
        if (name.startsWith('.') || name === 'node_modules') continue;
        await walk(`${relative}/${name}`);
      }
    } else if (stat.isFile()) {
      safeSourcePath(relative);
      const bytes = await readFile(path.join(project, relative)); size += bytes.length;
      if (size > limit) throw new BranchError('TOO_LARGE', 'App source exceeds the snapshot limit.');
      files[relative] = bytes.toString('base64');
    }
  }
  await walk('src');
  safeSourcePath(config.entry);
  for (const fn of [...(config.scheduledFunctions ?? []), ...(config.functions ?? [])]) {
    safeSourcePath(fn.entry);
    if (!files[fn.entry]) throw new BranchError('INVALID_APP', 'Device function entry is missing.');
  }
  if (!files[config.entry] || !files['src/index.html']) throw new BranchError('INVALID_APP', 'The entry file and src/index.html are required.');
  return { format: 1, config, files };
}
export async function buildSnapshot(source: Source, separatedAssets?: Map<string, ReleaseV2['assets'][number]>): Promise<BuildResult> {
  source = sourceSchema.parse(source);
  let icon: string | undefined;
  if (source.config.icon !== undefined) {
    const name = safeSourcePath(source.config.icon);
    const data = source.files[name];
    if (!data) throw new BranchError('INVALID_APP', 'The app icon is missing from the source snapshot.');
    const bytes = Buffer.from(data, 'base64');
    const extension = path.extname(name).toLowerCase();
    const mime = extension === '.png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
      : ['.jpg', '.jpeg'].includes(extension) && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'jpeg'
      : extension === '.webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null;
    if (!mime) throw new BranchError('INVALID_APP', 'Use a PNG, JPEG, or WebP app icon under src/.');
    const parsed = appIconSchema.safeParse(`data:image/${mime};base64,${bytes.toString('base64')}`);
    if (!parsed.success) throw new BranchError('INVALID_APP', 'Use a smaller app icon (at most 32 KB including base64 encoding).');
    icon = parsed.data;
  }
  safeSourcePath(source.config.entry);
  if (!source.files[source.config.entry] || !source.files['src/index.html']) throw new BranchError('INVALID_APP', 'The entry file and src/index.html are required.');
  const temporary = await mkdtemp(path.join(await realpath(os.tmpdir()), 'branch-build-'));
  try {
    const snapshotFiles = new Set<string>();
    for (const [name, data] of Object.entries(source.files)) {
      safeSourcePath(name); const filename = path.join(temporary, name);
      await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, Buffer.from(data, 'base64'));
      snapshotFiles.add(filename);
    }
    const snapshotOnly: Plugin = { name: 'snapshot-only', setup(b) {
      b.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point') return undefined;
        if (!args.path.startsWith('.')) return { errors: [{ text: 'Only relative source imports are supported. Vendor browser libraries under src/.' }] };
        if (!path.resolve(args.resolveDir, args.path).startsWith(temporary + path.sep)) return { errors: [{ text: 'Import leaves the source snapshot.' }] };
        const relative = path.relative(temporary, path.resolve(args.resolveDir, args.path)).split(path.sep).join('/');
        const asset = separatedAssets?.get(relative);
        if (asset && args.kind === 'url-token') return { path: `branch-asset://${asset.sha256}`, external: true };
        return undefined;
      });
      if (separatedAssets) b.onLoad({ filter: /\.(?:png|jpe?g|svg|webp|woff2?|ttf|otf)$/i, namespace: 'file' }, args => {
        const asset = separatedAssets.get(path.relative(temporary, args.path).split(path.sep).join('/'));
        return asset ? { contents: `export default ${JSON.stringify(`branch-asset://${asset.sha256}`)};`, loader: 'js' } : undefined;
      });
      // Package entry points can redirect an otherwise relative import outside the snapshot.
      b.onLoad({ filter: /.*/, namespace: 'file' }, args => snapshotFiles.has(args.path)
        ? undefined : { errors: [{ text: 'Import leaves the source snapshot.' }] });
    } };
    const output = await build({ absWorkingDir: temporary, entryPoints: [source.config.entry], bundle: true, write: false, outfile: path.join(temporary, 'out/app.js'), platform: 'browser', format: 'iife', target: ['safari15', 'chrome100'], jsx: 'automatic', minify: false,
      loader: { '.png': 'dataurl', '.jpg': 'dataurl', '.jpeg': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.otf': 'dataurl' },
      plugins: [snapshotOnly],
    });
    const js = output.outputFiles.find(f => f.path.endsWith('.js'))?.text;
    if (!js) throw new BranchError('INVALID_APP', 'The build produced no JavaScript.');
    const css = output.outputFiles.find(f => f.path.endsWith('.css'))?.text ?? '';
    const template = Buffer.from(source.files['src/index.html'], 'base64').toString('utf8').replaceAll('<!-- pocket:script -->', '<!-- branch:script -->').replaceAll('<!-- skill:script -->', '<!-- branch:script -->');
    if ((template.match(/<!-- branch:script -->/g) ?? []).length !== 1) throw new BranchError('INVALID_APP', 'src/index.html must contain one <!-- branch:script --> marker.');
    // A body fragment avoids app-authored head/CSP precedence. All assets are bundled into the release.
    if (/<(?:html|head|base|meta|iframe|script|link)\b/i.test(template)) throw new BranchError('INVALID_APP', 'Use an HTML body fragment without script, link, meta, or iframe tags. Import code and CSS from the entry point.');
    const html = template.replace('<!-- branch:script -->', `<style>${css.replace(/<\/style/gi, '<\\/style')}</style><script>${js.replace(/<\/script/gi, '<\\/script')}</script>`);
    const compileFunction = async (entry: string) => {
      safeSourcePath(entry);
      if (!source.files[entry]) throw new BranchError('INVALID_APP', 'Device function entry is missing.');
      const result = await build({ absWorkingDir: temporary, entryPoints: [entry], bundle: true, write: false,
        platform: 'browser', format: 'iife', globalName: 'PocketFunction', target: ['safari15', 'chrome100'],
        plugins: [snapshotOnly],
      });
      return result.outputFiles[0].text;
    };
    const scheduledFunctions = [], notifying = [];
    for (const { entry, notify, ...definition } of source.config.scheduledFunctions ?? []) {
      scheduledFunctions.push({ ...definition, code: await compileFunction(entry) });
      if (!notify) continue;
      // The title appears in other members' notifications, so it follows the label rules.
      if (!notificationLabelSchema.safeParse(definition.title).success) throw new BranchError('INVALID_APP', `A function that notifies needs a title of up to 30 letters and spaces: ${definition.id}`);
      notifying.push({ id: definition.id, label: definition.title });
    }
    const notifications = { fields: source.config.notifications ?? [], functions: notifying };
    const callableFunctions = [];
    for (const { entry, ...definition } of source.config.functions ?? []) {
      callableFunctions.push({ ...definition, code: await compileFunction(entry) });
    }
    const bundle: Bundle = bundleSchema.parse({ format: 1, apiVersion: 1, appId: source.config.appId, releaseId: randomUUID(),
      html: (scheduledFunctions.length ? encodeScheduledFunctions(scheduledFunctions) : '') + (callableFunctions.length ? encodeCallableFunctions(callableFunctions) : '') + (declaresNotifications(notifications) ? encodeNotifications(notifications) : '') + html,
      ...(source.config.connections?.length ? { connections: source.config.connections } : {}),
    });
    const bundleText = JSON.stringify(bundle);
    if (byteLength(bundleText) > BUNDLE_LIMIT) throw new BranchError('TOO_LARGE', 'The app bundle is larger than 8 MB.');
    const sourceText = JSON.stringify(source);
    return { bundle, bundleText, sourceText, sourceHash: hash(sourceText), title: source.config.title, icon, primaryColor: appPrimaryColor(source.config.title, source.config.primaryColor) };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export type SectionedBuild = BuildResult & { config: Json; textFiles: Record<string, string>; assets: ReleaseV2['assets']; assetContents: Map<string, Uint8Array>; sourceDigest: string; sourceDocumentUnits: number };
const staticExtensions = new Set(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.woff', '.woff2', '.ttf', '.otf']);
export async function buildSectionedSnapshot(input: Source): Promise<SectionedBuild> {
  const source = sourceSchema.parse(input), textFiles: Record<string, string> = {}, assets: ReleaseV2['assets'] = [], contents = new Map<string, Uint8Array>();
  let expanded = 0;
  for (const [name, encoded] of Object.entries(source.files)) {
    safeSourcePath(name);
    const bytes = Buffer.from(encoded, 'base64');
    if (staticExtensions.has(path.extname(name).toLowerCase())) {
      const sha256 = hashBytes(bytes);
      assets.push({ path: name, sha256, size: bytes.length, mimeType: assetMime(name) });
      if (!contents.has(sha256)) { contents.set(sha256, new Uint8Array(bytes)); expanded += bytes.length; }
    } else {
      try { textFiles[name] = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { throw new BranchError('INVALID_APP', `${name} must contain UTF-8 text.`); }
    }
  }
  if (expanded > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'Static assets exceed 50 MiB before retained release sets.');
  assets.sort((a, b) => a.path.localeCompare(b.path));
  const built = await buildSnapshot(source, new Map(assets.map(asset => [asset.path, asset])));
  const config = source.config as Json, digest = sourceDigest(config, textFiles, assets);
  // Preflight with the longest possible reference wrappers. The publisher also
  // preflights its actual current/previous release metadata before claiming.
  const manifest = storageManifestSchema.parse({ format: 3, apiVersion: 1, appId: built.bundle.appId, title: built.title, icon: built.icon, primaryColor: built.primaryColor,
    rootId: 'r'.repeat(200), sourceDocId: 's'.repeat(200), stateDocId: 'd'.repeat(200), assetsDocId: 'a'.repeat(200), requiredRunnerVersion: 3, published: { id: built.bundle.releaseId, sha256: hash(built.bundleText), sourceSha256: digest, createdAt: new Date().toISOString(), assets: assets.map(a => ({ ...a, objectIds: Array.from({length: Math.max(1, Math.ceil(a.size / (512*512*3-52)))}, () => 'k'.repeat(200)) })), assetSetHash: hash('preflight') }, previous: null, publication: null });
  const sourceDocumentUnits = encodeRecords({ format: 2, kind: 'source', appId: built.bundle.appId }, sourceRecords(manifest, config, textFiles, built.bundle)).length + 1;
  return { ...built, config, textFiles, assets, assetContents: contents, sourceDigest: digest, sourceDocumentUnits };
}
export async function buildSectionedProject(project: string) { return buildSectionedSnapshot(await snapshot(project, ARCHIVE_LIMIT)); }
