import { mkdir, readdir, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { BranchError, idSchema, hash, downloadReleaseFile, GoogleClient, Workspace, parseJson, readSource, loadStaticAssets } from '@branch/core';
import { appConfigSchema, safeSourcePath, sourceSchema } from './build';
import { projectFile } from './filenames';

export const linkSchema = z.object({ rootId: idSchema, appId: idSchema, sourceDocId: idSchema.optional() }).strict();
export async function readLink(project: string) { return linkSchema.parse(JSON.parse(await readFile(await projectFile(project, 'link'), 'utf8'))); }
export async function writeLink(project: string, rootId: string, appId: string, sourceDocId?: string) { await writeFile(path.join(project, 'branch.link.json'), JSON.stringify({ rootId, appId, sourceDocId }, null, 2) + '\n'); }
export async function requireEmpty(project: string) {
  await mkdir(project, { recursive: true });
  if ((await readdir(project)).length) throw new BranchError('NOT_EMPTY', 'Choose an empty directory. Existing app source will not be overwritten.');
}
export async function scaffold(project: string, title: string, appId: string) {
  const templates = fileURLToPath(new URL('../../../templates/app/', import.meta.url));
  await cp(templates, project, { recursive: true });
  await writeFile(path.join(project, 'branch.app.json'), JSON.stringify({ appId, title, entry: 'src/main.ts', apiVersion: 1 }, null, 2) + '\n');
  await writeFile(path.join(project, '.gitignore'), '.branch/\nnode_modules/\n.env*\n');
}
export async function connectSource(google: GoogleClient, workspace: Workspace, project: string, linkOnly: boolean) {
  if (linkOnly) {
    const config = appConfigSchema.parse(JSON.parse(await readFile(await projectFile(project, 'app'), 'utf8')));
    if (config.appId !== workspace.manifest.appId) throw new BranchError('INVALID_APP', 'The local appId differs from this Drive workspace.');
  } else {
    await requireEmpty(project);
    const release = workspace.manifest.published;
    if (!release) { await scaffold(project, workspace.manifest.title, workspace.manifest.appId); }
    else if (workspace.manifest.storage) {
      const source = await readSource(google, workspace.manifest.storage.sourceDocId);
      const config = appConfigSchema.parse(source.config);
      if (config.appId !== workspace.manifest.appId) throw new BranchError('INTEGRITY', 'Source belongs to another app.');
      const assets = await loadStaticAssets(google, source.manifest);
      const paths = [...Object.keys(source.files), ...source.manifest.published!.assets.map(asset => asset.path)];
      if (new Set(paths).size !== paths.length) throw new BranchError('UNSAFE_SOURCE', 'Source and asset paths overlap.');
      paths.forEach(safeSourcePath);
      await scaffold(project, config.title, config.appId);
      await rm(path.join(project, 'src'), { recursive: true, force: true });
      for (const [name, text] of Object.entries(source.files)) { await mkdir(path.dirname(path.join(project, name)), { recursive: true }); await writeFile(path.join(project, name), text, 'utf8'); }
      for (const asset of source.manifest.published!.assets) {
        await mkdir(path.dirname(path.join(project, asset.path)), { recursive: true });
        await writeFile(path.join(project, asset.path), assets.find(value => value.sha256 === asset.sha256)!.bytes);
      }
      await writeFile(path.join(project, 'branch.app.json'), JSON.stringify(config, null, 2) + '\n');
    } else {
      const text = await downloadReleaseFile(google, workspace.manifest, 'source');
      if (hash(text) !== release.sourceSha256) throw new BranchError('INTEGRITY', 'The source snapshot failed its integrity check.');
      const source = sourceSchema.parse(parseJson(text, 12 * 1024 * 1024));
      if (source.config.appId !== workspace.manifest.appId) throw new BranchError('INTEGRITY', 'Source belongs to a different app.');
      // Validate every path before creating any files.
      for (const name of Object.keys(source.files)) safeSourcePath(name);
      await scaffold(project, source.config.title, source.config.appId);
      await rm(path.join(project, 'src'), { recursive: true, force: true });
      for (const [name, bytes] of Object.entries(source.files)) { await mkdir(path.dirname(path.join(project, name)), { recursive: true }); await writeFile(path.join(project, name), Buffer.from(bytes, 'base64')); }
      await writeFile(path.join(project, 'branch.app.json'), JSON.stringify(source.config, null, 2));
    }
  }
  await writeLink(project, workspace.manifest.rootId, workspace.manifest.appId, workspace.manifest.storage?.sourceDocId);
}
