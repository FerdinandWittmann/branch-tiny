import { Command } from 'commander';
import { enableDirectImageUploads, appImportLink } from '@branch/core';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile, open as openFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import { watch } from 'chokidar';
import { GoogleClient, SectionedState, BranchError, createSectionedWorkspace as createWorkspace, loadSectionedWorkspace as loadWorkspace, verifyStorageOwner, sourceDocumentId, folderId, errorMessage, hash, loadPublishedBundle, readSource, DOCUMENT_WARNING, encodeLocalAsset, validateLocalPackage, parseLocalPackage, jsonSchema, fromBase64 } from '@branch/core';
import { DesktopAuth } from './auth';
import { appConfigSchema, buildSectionedProject, safeSourcePath } from './build';
import { BuildCoordinator } from './publish';
import { publishSectionedRelease, cancelPublication, completePublication } from './sectionedPublish';
import { publicationJournal } from './publicationJournal';
import { connectSource, readLink, requireEmpty, scaffold, writeLink } from './project';
import { preflightMigration, applyMigration, migrationStatus, recoverMigration } from './migration';

if (existsSync('.env') && process.loadEnvFile) process.loadEnvFile('.env');
const program = new Command().name('branch').description('Create, connect, and continuously publish a phone app through Google Drive.').option('--profile <name>', 'OS credential-store profile', 'default');
function auth() { return new DesktopAuth(process.env.BRANCH_DESKTOP_CLIENT_ID ?? process.env.SKILL_DESKTOP_CLIENT_ID ?? process.env.POCKET_DESKTOP_CLIENT_ID ?? '', program.opts().profile); }
function google() { return new GoogleClient(auth()); }
program.command('export-local <directory>').description('Build a portable device app package without contacting Google')
  .option('--output <file>', 'Output JSON package path')
  .option('--initial-state <file>', 'JSON initial state for a new local app')
  .action(async (directory, options) => {
    const project = path.resolve(directory), build = await buildSectionedProject(project);
    const initialState = options.initialState ? jsonSchema.parse(JSON.parse(await readFile(path.resolve(options.initialState), 'utf8'))) : {};
    const app = validateLocalPackage({ format: 1, kind: 'branch-local-app', title: build.title, icon: build.icon, primaryColor: build.primaryColor, config: build.config, files: build.textFiles, bundle: build.bundle,
      assets: build.assets.map(asset => encodeLocalAsset(asset, build.assetContents.get(asset.sha256)!)), initialState });
    const output = path.resolve(options.output ?? path.join(project, '.branch', 'local-app.json'));
    await mkdir(path.dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(app));
    console.log(`Local app package: ${output}\nImport this JSON file in Branch Tiny. No Drive files were created.`);
  });
program.command('import-local <package> <directory>').description('Restore the source of a local device app into an empty authoring directory')
  .action(async (file, directory) => {
    const app = parseLocalPackage(await readFile(path.resolve(file), 'utf8')), config = appConfigSchema.parse(app.config);
    const project = path.resolve(directory);
    [...Object.keys(app.files), ...app.assets.map(asset => asset.path)].forEach(safeSourcePath);
    await requireEmpty(project); await scaffold(project, config.title, config.appId); await rm(path.join(project, 'src'), { recursive: true });
    for (const [name, text] of Object.entries(app.files)) { await mkdir(path.dirname(path.join(project, name)), { recursive: true }); await writeFile(path.join(project, name), text); }
    for (const asset of app.assets) { await mkdir(path.dirname(path.join(project, asset.path)), { recursive: true }); await writeFile(path.join(project, asset.path), fromBase64(asset.base64)); }
    await writeFile(path.join(project, 'branch.app.json'), JSON.stringify(config, null, 2) + '\n');
    console.log(`Restored local source at ${project}. Preserve appId ${config.appId}; use export-local to return an updated package.`);
  });
program.command('auth').description('Sign in; optionally grant access to existing files through Google Picker').option('--pick', 'Open the native OAuth file picker').option('--files <ids>', 'Restrict Picker to these comma-separated exact file IDs').option('--folders', 'Allow folder selection for legacy migration').action(async o => {
  const picked = await auth().login(o.pick || !!o.files, o.files?.split(',').filter(Boolean) ?? [], !!o.folders); console.log('Google connected. Tokens are stored in your OS credential store.');
  if (picked.length) console.log(`Authorized files: ${picked.join(', ')}`);
});
program.command('logout').action(async () => { await auth().logout(); console.log('Local Google credentials removed.'); });
program.command('enable-direct-images <source-doc>').description('Owner-only opt-in after installing the updated runner; requires runner version 4').action(async source => {
  const manifest = await enableDirectImageUploads(new GoogleClient(auth()), sourceDocumentId(source));
  console.log(`Direct image uploads enabled for ${manifest.title}; runner version ${manifest.requiredRunnerVersion} required.`);
});
program.command('create <directory>').option('--name <title>', 'App name', 'Our Space').option('--local', 'Scaffold without creating anything on Drive').action(async (directory, options) => {
  const project = path.resolve(directory); await requireEmpty(project);
  const appId = randomUUID();
  if (options.local) { await scaffold(project, options.name, appId); console.log(`Local app created at ${project}. Use watch --dry-run to build it.`); return; }
  const client = google(); const workspace = await createWorkspace(client, options.name, appId, { items: [] });
  await scaffold(project, options.name, appId); await writeLink(project, workspace.manifest.rootId, appId, workspace.manifestFileId);
  console.log(`Created ${project}\nApp import link: ${appImportLink(workspace.manifest.storage!)}\nSource Doc: https://docs.google.com/document/d/${workspace.manifestFileId}/edit\nStart: npm run branch -- watch ${JSON.stringify(project)}`);
});
program.command('connect <source-doc> <directory>').option('--link-only', 'Link an existing matching source project without replacing files').action(async (source, directory, options) => {
  const client = google(); const workspace = await loadWorkspace(client, sourceDocumentId(source)); await verifyStorageOwner(client, workspace.manifest.storage!);
  await connectSource(client, workspace, path.resolve(directory), !!options.linkOnly); console.log(`Connected ${path.resolve(directory)}. Start the watcher to publish edits.`);
});
program.command('watch <directory>').option('--dry-run', 'Build locally; never contact Google').option('--once', 'Build once, then exit').action(async (directory, options) => {
  const project = path.resolve(directory);
  const client = options.dryRun ? undefined : google();
  const link = options.dryRun ? undefined : await readLink(project);
  let lastPublished = '';
  const locks = path.join(os.tmpdir(), 'branch-publisher-locks'); await mkdir(locks, { recursive: true });
  const lockPath = path.join(locks, `${hash(link?.rootId ?? project)}.lock`);
  let lock;
  try { lock = await openFile(lockPath, 'wx'); await lock.writeFile(String(process.pid)); }
  catch { throw new BranchError('WATCHER_RUNNING', `A watcher lock already exists. Stop the other watcher. If it crashed, inspect ${lockPath} before removing the stale lock.`); }
  let watcher: ReturnType<typeof watch> | undefined;
  const cleanup = async () => { await coordinator.stop(); await watcher?.close(); await lock?.close(); await unlink(lockPath).catch(() => {}); };
  const work = async () => buildSectionedProject(project);
  const publish = async (result: Awaited<ReturnType<typeof work>>, current: () => boolean) => {
    if (result.sourceDigest === lastPublished || !current()) return;
    if (result.sourceDocumentUnits >= DOCUMENT_WARNING) console.warn(`Source document is near its limit: ${result.sourceDocumentUnits.toLocaleString()} of 900,000 UTF-16 units, including reserved reference wrappers.`);
    await mkdir(path.join(project, '.branch'), { recursive: true });
    await writeFile(path.join(project, '.branch', 'bundle.json'), result.bundleText);
    if (!client || !link) { console.log(`Built ${result.bundle.releaseId} (local only; ${result.assets.length} static paths)`); lastPublished = result.sourceDigest; return; }
    if (!link.sourceDocId) throw new BranchError('MIGRATION_REQUIRED', 'This local link uses legacy storage. Migrate and reconnect before publishing.');
    const workspace = await loadWorkspace(client, link.sourceDocId);
    const release = await publishSectionedRelease(client, workspace, result, current, publicationJournal(project));
    if (release) { lastPublished = result.sourceDigest; console.log(`Published ${release.id} at ${release.createdAt}${workspace.manifest.storage?.format === 3 ? `\nApp import link: ${appImportLink(workspace.manifest.storage)}` : ''}`); }
    else console.log('Discarded a superseded build.');
  };
  const coordinator = new BuildCoordinator(work, publish, e => {
    console.error(`Not published: ${errorMessage(e)}`);
    if (e instanceof BranchError && e.code === 'UNCERTAIN_WRITE') console.error('Watcher paused. Review the published release in Drive before restarting it.');
    if (e instanceof BranchError && e.code === 'OTHER_PUBLISHER') console.error('Watcher paused. Reconnect after stopping the competing publisher.');
  });
  if (options.once) { try { await publish(await work(), () => true); } finally { await cleanup(); } return; }
  watcher = watch([path.join(project, 'src'), path.join(project, 'branch.app.json'), path.join(project, 'skill.app.json'), path.join(project, 'pocket.app.json')], { ignoreInitial: true, followSymlinks: false });
  watcher.on('all', () => coordinator.changed());
  watcher.on('error', e => console.error(`Watcher error: ${errorMessage(e)}`));
  watcher.on('ready', () => coordinator.changed());
  console.log(`Watching ${project}. Successful builds publish automatically after a 500 ms pause. Ctrl+C to stop.`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void cleanup().then(() => process.exit(0)); });
});
program.command('verify-access <source-doc>').description('Read-only Google integration gate; run with owner and participant profiles').action(async source => {
  const client = google(); const workspace = await loadWorkspace(client, sourceDocumentId(source));
  const state = await new SectionedState(client, workspace.manifest.stateDocId, workspace.manifest.appId).read();
  let release = 'not published';
  if (workspace.manifest.published) {
    release = (await loadPublishedBundle(client, workspace.manifest)).releaseId;
  }
  console.log(JSON.stringify({ rootId: workspace.manifest.rootId, owner: workspace.isOwner, stateReadable: true, revisionAvailable: !!state.revision, release }, null, 2));
});
program.command('publication-status <directory>').description('Read back an interrupted publication; performs no mutation').action(async directory => {
  const project = path.resolve(directory), link = await readLink(project);
  if (!link.sourceDocId) throw new BranchError('MIGRATION_REQUIRED', 'Reconnect this project after migration.');
  const receipt = await publicationJournal(project).read(link.sourceDocId), source = await readSource(google(), link.sourceDocId);
  console.log(JSON.stringify({ receipt, publication: source.manifest.publication, published: source.manifest.published?.id }, null, 2));
});
program.command('cancel-publication <directory> <operation-id>').description('Explicitly cancel the reviewed publication claim without rolling back assets or state').action(async (directory, operationId) => {
  const project = path.resolve(directory), link = await readLink(project);
  if (!link.sourceDocId) throw new BranchError('MIGRATION_REQUIRED', 'Reconnect this project after migration.');
  await cancelPublication(google(), link.sourceDocId, operationId, publicationJournal(project)); console.log('The matching claim was cancelled after verification.');
});
program.command('complete-publication <directory> <operation-id>').description('Explicitly complete the reviewed claim using its frozen build; never rebuilds or replays an uncertain commit')
  .option('--resume-upload', 'Continue only bytes confirmed missing in the same recorded upload session')
  .action(async (directory, operationId, options) => {
    const project = path.resolve(directory), link = await readLink(project);
    if (!link.sourceDocId) throw new BranchError('MIGRATION_REQUIRED', 'Reconnect this project after migration.');
    const release = await completePublication(google(), link.sourceDocId, operationId, publicationJournal(project), !!options.resumeUpload); console.log(`Confirmed publication ${release.id}.`);
  });
program.command('migrate <legacy-folder> <receipt-directory>').description('Owner-only read-only preflight with verified private backups; never cuts over Drive data').action(async (folder, directory) => {
  console.log(JSON.stringify(await preflightMigration(google(), folderId(folder), path.resolve(directory)), null, 2));
});
program.command('migration-apply <receipt-directory>').description('Explicitly apply the reviewed frozen migration; legacy state conversion blocks old writers')
  .option('--clients-stopped-and-journals-reviewed', 'Confirm legacy clients/publishers are stopped and local uncertain attempts were reviewed')
  .action(async (directory, options) => {
    const receipt = await applyMigration(google(), path.resolve(directory), !!options.clientsStoppedAndJournalsReviewed);
    console.log(JSON.stringify(receipt, null, 2)); console.log(`Open app: https://docs.google.com/document/d/${receipt.sourceDocId}/edit`);
  });
program.command('migration-status <receipt-directory>').description('Read back an interrupted migration without changing Drive').action(async directory => {
  console.log(JSON.stringify(await migrationStatus(google(), path.resolve(directory)), null, 2));
});
program.command('migration-recover <receipt-directory>').description('Explicitly reconcile the recorded step from observed data; never rolls data back or repeats uncertain creation')
  .option('--adopt-file-id <id>', 'Exact operation-tagged file observed after uncertain creation')
  .action(async (directory, options) => { console.log(JSON.stringify(await recoverMigration(google(), path.resolve(directory), options.adoptFileId), null, 2)); });
program.parseAsync().catch(error => { console.error(errorMessage(error)); process.exitCode = 1; });
