import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, symlink, readFile, realpath, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSnapshot, snapshot, safeSourcePath, Source } from '../packages/publisher/src/build';
import { publishRelease, BuildCoordinator } from '../packages/publisher/src/publish';
import { FakeDrive } from './helpers';
import { runInNewContext } from 'node:vm';
import { readScheduledFunctions, appPrimaryColor, BranchError } from '@branch/core';
import { connectSource, readLink } from '../packages/publisher/src/project';

const source = (): Source => ({ format: 1, config: { apiVersion: 1, appId: 'test-app', title: 'Test', entry: 'src/main.ts' }, files: { 'src/main.ts': Buffer.from("import './style.css'; document.body.dataset.ready='true';").toString('base64'), 'src/index.html': Buffer.from('<h1>Hello</h1><!-- branch:script -->').toString('base64'), 'src/style.css': Buffer.from('h1{color:green}').toString('base64') } });
afterEach(() => vi.useRealTimers());
describe('app build and publication', () => {
  it('includes declared connections in the immutable bundle and source, leaving older apps unchanged', async () => {
    const s = source();
    expect((await buildSnapshot(s)).bundle.connections).toBeUndefined();
    s.config.connections = [{ origin: 'https://api.example.com', reason: 'Load forecasts.' }];
    const built = await buildSnapshot(s);
    expect(JSON.parse(built.bundleText).connections).toEqual(s.config.connections);
    expect(JSON.parse(built.sourceText).config.connections).toEqual(s.config.connections);
    s.config.connections[0].origin = 'https://*.example.com';
    await expect(buildSnapshot(s)).rejects.toThrow();
  });
  it.each(['skill', 'pocket'])('builds existing %s projects and preserves their Drive identity', async legacy => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'branch-compat-'));
    const s = source();
    s.files['src/index.html'] = Buffer.from(`<h1>Existing app</h1><!-- ${legacy}:script -->`).toString('base64');
    const link = { rootId: 'existing-root', appId: s.config.appId };
    try {
      await mkdir(path.join(dir, 'src'));
      for (const [name, bytes] of Object.entries(s.files)) await writeFile(path.join(dir, name), Buffer.from(bytes, 'base64'));
      await writeFile(path.join(dir, `${legacy}.app.json`), JSON.stringify(s.config));
      await writeFile(path.join(dir, `${legacy}.link.json`), JSON.stringify(link));
      const built = await buildSnapshot(await snapshot(dir));
      expect(built.bundle.html).toContain('<h1>Existing app</h1>');
      expect(built.bundle.html).toContain('dataset.ready');
      expect(await readLink(dir)).toEqual(link);
      expect(await readFile(path.join(dir, `${legacy}.app.json`), 'utf8')).toBe(JSON.stringify(s.config));
      await writeFile(path.join(dir, 'branch.app.json'), '{broken');
      await expect(snapshot(dir)).rejects.toThrow();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it.each(['skill', 'pocket'])('rejects templates with %s and Branch script markers', async legacy => {
    const s = source();
    s.files['src/index.html'] = Buffer.from(`<!-- ${legacy}:script --><!-- branch:script -->`).toString('base64');
    await expect(buildSnapshot(s)).rejects.toThrow('must contain one');
  });
  it('saves the slug color, an explicit override, and a recomputed color after rename', async () => {
    const s = source(); s.config.title = 'Apricot';
    const drive = new FakeDrive();
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true);
    expect(drive.workspace.manifest.primaryColor).toBe(appPrimaryColor('Apricot'));
    s.config.primaryColor = '#123abc';
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true);
    expect(drive.workspace.manifest.primaryColor).toBe('#123ABC');
    delete s.config.primaryColor; s.config.title = 'Books';
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true);
    expect(drive.workspace.manifest.primaryColor).toBe(appPrimaryColor('Books'));
    s.config.primaryColor = 'red';
    await expect(buildSnapshot(s)).rejects.toThrow();
  });
  it('publishes name and embedded artwork together and restores the slug fallback when removed', async () => {
    const s = source(); s.config.title = 'Apricot'; s.config.icon = 'src/icon.png';
    s.files['src/icon.png'] = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const built = await buildSnapshot(s);
    expect(built.icon).toBe(`data:image/png;base64,${s.files['src/icon.png']}`);
    expect(JSON.parse(built.sourceText).config.icon).toBe('src/icon.png');
    const drive = new FakeDrive();
    await publishRelease(drive.client, drive.workspace, built, () => true);
    expect(drive.workspace.manifest).toMatchObject({ title: 'Apricot', icon: built.icon });
    delete s.config.icon;
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true);
    expect(drive.workspace.manifest.icon).toBeUndefined();
  });
  it('rejects missing, unsafe, remote, non-raster, and oversized icons before publication', async () => {
    for (const icon of ['src/missing.png', 'src/../icon.png', 'https://example.com/icon.png', 'src/icon.svg', 'src/large.png']) {
      const s = source(); s.config.icon = icon;
      s.files['src/icon.svg'] = Buffer.from('<svg/>').toString('base64');
      s.files['src/large.png'] = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(25 * 1024)]).toString('base64');
      await expect(buildSnapshot(s)).rejects.toThrow();
    }
  });
  it.each([undefined, 'all', 'latest'] as const)('bundles scheduled functions with catchUp=%s in the same immutable release', async catchUp => {
    const s = source();
    s.config.scheduledFunctions = [{ id: 'test-job', title: 'Test', everyMinutes: 15, startsAt: '2026-09-19T12:00:00Z', entry: 'src/function.ts', catchUp }];
    s.files['src/function.ts'] = Buffer.from('export default ({data}) => ({count: data.count + 1});').toString('base64');
    const built = await buildSnapshot(s);
    const fn = readScheduledFunctions(built.bundle)[0];
    expect(fn).toMatchObject({ id: 'test-job', everyMinutes: 15 });
    expect(fn.catchUp).toBe(catchUp);
    const context: any = {}; runInNewContext(fn.code, context);
    expect(context.PocketFunction.default({ data: { count: 2 } })).toEqual({ count: 3 });
    expect(built.sourceText).toContain('src/function.ts');
    s.config.scheduledFunctions[0].entry = 'src/../escape.ts';
    await expect(buildSnapshot(s)).rejects.toThrow('publishable source path');
  });
  it('builds source and styles using schema defaults', async () => {
    const s = source();
    const input = { ...s, config: { appId: s.config.appId, title: s.config.title, primaryColor: '#123abc' } };
    const built = await buildSnapshot(input as Source);
    expect(JSON.parse(built.sourceText).config).toMatchObject({ apiVersion: 1, entry: 'src/main.ts', primaryColor: '#123abc' });
    expect(JSON.parse(built.sourceText).files).toEqual(s.files);
    expect(built.bundle.html).toContain('color: green');
    expect(built.bundle.html).toContain('<h1>Hello</h1>');
    expect(built.bundle.html).toContain('dataset.ready');
    expect(built.primaryColor).toBe('#123ABC');
  });
  it.each(['app', 'function'])('rejects package entries that escape the %s source snapshot', async target => {
    const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'branch-outside-'));
    try {
      const outside = path.join(dir, 'outside.js');
      await writeFile(outside, "export default () => ({secret: 'outside-snapshot'});");
      const s = source();
      s.files['src/pkg/package.json'] = Buffer.from(JSON.stringify({ main: '../'.repeat(20) + outside.slice(1) })).toString('base64');
      const entry = target === 'app' ? 'src/main.ts' : 'src/function.ts';
      s.files[entry] = Buffer.from("import run from './pkg'; export default run;").toString('base64');
      if (target === 'function') s.config.scheduledFunctions = [{ id: 'test-job', title: 'Test', everyMinutes: 15, startsAt: '2026-09-19T12:00:00Z', entry }];
      await expect(buildSnapshot(s)).rejects.toThrow('Import leaves the source snapshot');
      s.files['src/pkg/package.json'] = Buffer.from(JSON.stringify({ main: './run.js' })).toString('base64');
      s.files['src/pkg/run.js'] = Buffer.from("console.log('inside-snapshot'); export default () => ({});").toString('base64');
      const built = await buildSnapshot(s);
      const code = target === 'app' ? built.bundle.html : readScheduledFunctions(built.bundle)[0].code;
      expect(code).toContain('inside-snapshot');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('rejects source imports outside the snapshot and malformed templates', async () => {
    const s = source(); s.files['src/main.ts'] = Buffer.from("import '/etc/passwd'").toString('base64'); await expect(buildSnapshot(s)).rejects.toThrow();
    s.files['src/main.ts'] = Buffer.from('console.log(1)').toString('base64'); s.files['src/index.html'] = Buffer.from('<script>bad()</script><!-- branch:script -->').toString('base64'); await expect(buildSnapshot(s)).rejects.toThrow('body fragment');
  });
  it('rejects path traversal, secrets and symlinks', async () => {
    for (const name of ['src/../escape.ts', '/tmp/file.ts', 'src/.env', 'src/credentials.json', 'src/a\\b.ts']) expect(() => safeSourcePath(name)).toThrow();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'branch-test-'));
    try { await writeFile(path.join(dir, 'branch.app.json'), JSON.stringify(source().config)); await mkdir(path.join(dir, 'src')); await symlink('/etc/passwd', path.join(dir, 'src/main.ts')); await expect(snapshot(dir)).rejects.toThrow('symlinks'); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('publishes the reference only after both release files finish', async () => {
    const drive = new FakeDrive(); const before = drive.data; const build = await buildSnapshot(source());
    const release = await publishRelease(drive.client, drive.workspace, build, () => true);
    expect(release?.sha256).toHaveLength(64); expect(drive.workspace.manifest.published?.id).toBe(build.bundle.releaseId);
    const writes = drive.calls.filter(c => ['POST', 'PATCH'].includes(c.method));
    expect(writes.at(-1)?.path).toBe('/upload/drive/v3/files/manifest');
    expect(writes.filter(c => c.path.endsWith('/files') && c.method === 'POST')).toHaveLength(3);
    expect(drive.data).toBe(before); expect(drive.revision).toBe(1);
  });
  it.each(['bundle.json', 'source.json'])('preserves the published release, name and icon if uploading %s fails', async failedFile => {
    const drive = new FakeDrive();
    const s = source(); s.config.title = 'Apricot'; s.config.icon = 'src/icon.png';
    s.files['src/icon.png'] = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true);
    const previous = structuredClone(drive.workspace.manifest);
    const previousContent = drive.files.get('manifest')!.content;
    drive.calls.length = 0; drive.failFileName = failedFile;
    s.config.title = 'Books'; delete s.config.icon;
    await expect(publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(drive.workspace.manifest).toEqual(previous);
    expect(drive.files.get('manifest')!.content).toBe(previousContent);
    expect(drive.calls.some(c => c.method === 'PATCH')).toBe(false);
  });
  it('a superseded build never publishes a reference', async () => {
    const drive = new FakeDrive(); let checks = 0;
    expect(await publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => ++checks < 3)).toBeNull();
    expect(drive.calls.some(c => c.method === 'PATCH')).toBe(false);
  });
  it('a participant cannot publish even with a forged isOwner flag', async () => {
    const drive = new FakeDrive(); drive.owner = false;
    await expect(publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => true)).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    expect(drive.calls.every(c => c.method === 'GET')).toBe(true);
  });
  it('does not move the reference if ownership is lost during upload', async () => {
    const drive = new FakeDrive();
    const upload = drive.client.createText.bind(drive.client);
    vi.spyOn(drive.client, 'createText').mockImplementation(async (name, ...args) => {
      const result = await upload(name, ...args);
      if (name === 'source.json') drive.owner = false;
      return result;
    });
    await expect(publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => true)).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    expect(drive.workspace.manifest.published).toBeNull();
    expect(drive.calls.some(c => c.method === 'PATCH')).toBe(false);
  });
  it('checks the fresh workspace app identity before uploading', async () => {
    const drive = new FakeDrive();
    drive.files.get('manifest')!.content = JSON.stringify({ ...drive.workspace.manifest, appId: 'different-app' });
    await expect(publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => true)).rejects.toMatchObject({ code: 'INVALID_APP' });
    expect(drive.calls.every(c => c.method === 'GET')).toBe(true);
  });
  it.each(['app identity', 'release folder', 'published receipt'])('does not move the reference if the %s changes during upload', async change => {
    const drive = new FakeDrive();
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => true);
    const previous = drive.workspace.manifest.published;
    const upload = drive.client.createText.bind(drive.client);
    vi.spyOn(drive.client, 'createText').mockImplementation(async (name, ...args) => {
      const result = await upload(name, ...args);
      if (name === 'source.json') {
        const manifest = { ...drive.workspace.manifest };
        if (change === 'app identity') manifest.appId = 'different-app';
        if (change === 'release folder') {
          drive.files.set('new-releases', { id: 'new-releases', name: 'releases', parents: ['root'], ownedByMe: true, mimeType: 'application/vnd.google-apps.folder' });
          manifest.releasesFolderId = 'new-releases';
        }
        if (change === 'published receipt') manifest.published = { ...manifest.published!, sourceSha256: 'b'.repeat(64) };
        drive.files.get('manifest')!.content = JSON.stringify(manifest);
      }
      return result;
    });
    drive.calls.length = 0;
    await expect(publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => true)).rejects.toMatchObject({ code: 'OTHER_PUBLISHER' });
    expect(drive.workspace.manifest.published).toBe(previous);
    expect(drive.calls.some(c => c.method === 'PATCH')).toBe(false);
  });
  it('updates the current manifest file after it is replaced during upload', async () => {
    const drive = new FakeDrive();
    const upload = drive.client.createText.bind(drive.client);
    vi.spyOn(drive.client, 'createText').mockImplementation(async (name, ...args) => {
      const result = await upload(name, ...args);
      if (name === 'source.json') {
        const manifest = drive.files.get('manifest')!;
        drive.files.delete('manifest');
        drive.files.set('current-manifest', { ...manifest, id: 'current-manifest' });
      }
      return result;
    });
    const built = await buildSnapshot(source());
    const release = await publishRelease(drive.client, drive.workspace, built, () => true);
    expect(JSON.parse(drive.files.get('current-manifest')!.content!).published.id).toBe(release?.id);
    expect(drive.calls.at(-1)?.path).toBe('/upload/drive/v3/files/current-manifest');
  });
  it('restores verified source and retains the scaffold typecheck configuration', async () => {
    const drive = new FakeDrive(); const s = source();
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(s), () => true);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'branch-restore-'));
    try {
      await connectSource(drive.client, drive.workspace, dir, false);
      expect(await snapshot(dir)).toEqual(s);
      expect(await readLink(dir)).toEqual({ rootId: 'root', appId: s.config.appId });
      expect(JSON.parse(await readFile(path.join(dir, 'tsconfig.json'), 'utf8')).include).toEqual(['src/**/*.ts']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('does not scaffold files when the source integrity check fails', async () => {
    const drive = new FakeDrive();
    await publishRelease(drive.client, drive.workspace, await buildSnapshot(source()), () => true);
    drive.files.get(drive.workspace.manifest.published!.sourceFileId)!.content = '{}';
    const dir = await mkdtemp(path.join(os.tmpdir(), 'branch-restore-'));
    try {
      await expect(connectSource(drive.client, drive.workspace, dir, false)).rejects.toMatchObject({ code: 'INTEGRITY' });
      expect(await readdir(dir)).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
describe('watch coordinator', () => {
  it('debounces a burst of edits into one build', async () => {
    vi.useFakeTimers(); const build = vi.fn(async () => 'v1'); const publish = vi.fn(async (_value: string) => {});
    const c = new BuildCoordinator(build, publish, vi.fn()); c.changed(); await vi.advanceTimersByTimeAsync(300); c.changed(); await vi.advanceTimersByTimeAsync(499); expect(build).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(1); expect(publish).toHaveBeenCalledOnce(); c.stop();
  });
  it('discards a build if the source changed while it was running', async () => {
    vi.useFakeTimers(); let finish!: (v: string) => void;
    const build = vi.fn().mockImplementationOnce(() => new Promise(r => { finish = r; })).mockResolvedValue('new'); const publish = vi.fn(async (_value: string) => {});
    const c = new BuildCoordinator(build, publish, vi.fn()); c.changed(); await vi.advanceTimersByTimeAsync(500); c.changed(); finish('old'); await vi.advanceTimersByTimeAsync(500);
    expect(publish).toHaveBeenCalledOnce(); expect(publish.mock.calls[0][0]).toBe('new'); c.stop();
  });
  it('serializes publication and catches edits during upload', async () => {
    vi.useFakeTimers(); let finish!: () => void; let stillCurrent!: () => boolean;
    const publish = vi.fn().mockImplementationOnce(async (_value, current) => { stillCurrent = current; await new Promise<void>(r => { finish = r; }); }).mockResolvedValue(undefined);
    const c = new BuildCoordinator(async () => 'build', publish, vi.fn()); c.changed(); await vi.advanceTimersByTimeAsync(500); c.changed(); await vi.advanceTimersByTimeAsync(600); expect(stillCurrent()).toBe(false); expect(publish).toHaveBeenCalledOnce(); finish(); await vi.advanceTimersByTimeAsync(1); expect(publish).toHaveBeenCalledTimes(2); c.stop();
  });
  it('waits for the running build when stopped and skips publication', async () => {
    vi.useFakeTimers(); let finish!: (value: string) => void;
    const publish = vi.fn(async (_value: string) => {});
    const c = new BuildCoordinator(() => new Promise<string>(resolve => { finish = resolve; }), publish, vi.fn());
    c.changed(); await vi.advanceTimersByTimeAsync(500);
    let stopped = false;
    const drained = c.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    finish('done'); await drained;
    expect(stopped).toBe(true); expect(publish).not.toHaveBeenCalled();
  });
  it('waits for the running publication and cancels the queued build when stopped', async () => {
    vi.useFakeTimers(); let finish!: () => void; let current!: () => boolean;
    const build = vi.fn(async () => 'build');
    const publish = vi.fn(async (_value: string, isCurrent: () => boolean) => { current = isCurrent; await new Promise<void>(resolve => { finish = resolve; }); });
    const c = new BuildCoordinator(build, publish, vi.fn());
    c.changed(); await vi.advanceTimersByTimeAsync(500); c.changed();
    let stopped = false;
    const drained = c.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false); expect(current()).toBe(false);
    finish(); await drained; await vi.advanceTimersByTimeAsync(1000);
    expect(build).toHaveBeenCalledOnce(); expect(publish).toHaveBeenCalledOnce();
  });
  it.each(['UNCERTAIN_WRITE', 'OTHER_PUBLISHER'])('pauses queued and future builds after %s', async code => {
    vi.useFakeTimers(); let fail!: (error: Error) => void;
    const build = vi.fn(async () => 'build');
    const publish = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    const onError = vi.fn();
    const c = new BuildCoordinator(build, publish, onError);
    c.changed(); await vi.advanceTimersByTimeAsync(500); c.changed();
    const error = new BranchError(code, 'Review before restarting.');
    fail(error); await vi.advanceTimersByTimeAsync(1000);
    c.changed(); await vi.advanceTimersByTimeAsync(1000); await c.stop();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(build).toHaveBeenCalledOnce(); expect(publish).toHaveBeenCalledOnce();
  });
});
