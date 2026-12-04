import { GoogleClient, BranchError, Release, Workspace, hash, loadWorkspace, requireOwner } from '@branch/core';
import { BuildResult } from './build';

export async function publishRelease(google: GoogleClient, workspace: Workspace, build: BuildResult, current: () => boolean): Promise<Release | null> {
  await requireOwner(google, workspace.manifest.rootId);
  if (build.bundle.appId !== workspace.manifest.appId) throw new BranchError('INVALID_APP', 'The local project belongs to a different Drive workspace.');
  if (!current()) return null;
  const base = await loadWorkspace(google, workspace.manifest.rootId);
  if (build.bundle.appId !== base.manifest.appId) throw new BranchError('INVALID_APP', 'The local project belongs to a different Drive workspace.');
  if (!current()) return null;
  const folder = await google.createFolder(build.bundle.releaseId, base.manifest.releasesFolderId);
  const bundle = await google.createText('bundle.json', folder.id, build.bundleText);
  if (!current()) return null;
  const source = await google.createText('source.json', folder.id, build.sourceText);
  if (!current()) return null;
  // Detect competing authoring sessions before moving the reference. Drive has no documented CAS here;
  // the supported MVP authoring model is one watcher per workspace.
  const latest = await loadWorkspace(google, workspace.manifest.rootId);
  if (latest.manifest.appId !== base.manifest.appId || latest.manifest.releasesFolderId !== base.manifest.releasesFolderId
    || JSON.stringify(latest.manifest.published) !== JSON.stringify(base.manifest.published)) {
    throw new BranchError('OTHER_PUBLISHER', 'Another publisher changed this app. Stop the other watcher, reconnect, and retry.');
  }
  await requireOwner(google, workspace.manifest.rootId);
  if (!current()) return null;
  const release: Release = { id: build.bundle.releaseId, bundleFileId: bundle.id, sourceFileId: source.id, sha256: hash(build.bundleText), sourceSha256: hash(build.sourceText), createdAt: new Date().toISOString() };
  await google.updateText(latest.manifestFileId, JSON.stringify({ ...latest.manifest, title: build.title, icon: build.icon, primaryColor: build.primaryColor, published: release }));
  return release;
}

export class BuildCoordinator<T> {
  private version = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private inFlight: Promise<void> | undefined;
  private stopped = false;
  private lastChange = 0;
  constructor(private build: () => Promise<T>, private publish: (value: T, current: () => boolean) => Promise<void>, private onError: (e: unknown) => void, private debounce = 500) {}
  changed() { if (this.stopped) return; this.version++; this.lastChange = Date.now(); this.schedule(this.debounce); }
  private schedule(delay: number) { if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => {
    if (this.stopped || this.busy) return;
    this.inFlight = this.run();
  }, delay); }
  private async run() {
    if (this.stopped || this.busy) return;
    const version = this.version;
    this.busy = true;
    try {
      const value = await this.build();
      if (version === this.version && !this.stopped) await this.publish(value, () => version === this.version && !this.stopped);
    } catch (e) {
      if (!this.stopped) {
        if (e instanceof BranchError && ['UNCERTAIN_WRITE', 'OTHER_PUBLISHER', 'PUBLICATION_RECOVERY_REQUIRED'].includes(e.code)) void this.stop();
        this.onError(e);
      }
    }
    finally {
      this.busy = false;
      if (version !== this.version && !this.stopped) this.schedule(Math.max(0, this.debounce - (Date.now() - this.lastChange)));
    }
  }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); return this.inFlight ?? Promise.resolve(); }
}
