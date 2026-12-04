import { readAssetsDocument } from './assetsDocument';
import { GoogleClient, DriveFile } from './google';
import { BranchError, StateRead, Workspace, errorMessage } from './model';
import { SectionedState } from './sectionedState';
import { SourceSnapshot, readSource, requiredFiles, storageWorkspace } from './storage';
import { ScopedCache } from './cache';
import { cachedDocument, clearDenied } from './cachedDocuments';

export type ProjectFileRole = 'source' | 'state' | 'assets' | 'static' | 'uploads' | 'selected';
export type ProjectFileStatus = 'loading' | 'loaded' | 'needs-access' | 'error';
export type ProjectFileResult = { id: string; role: ProjectFileRole; name: string; status: ProjectFileStatus; message: string };
export type ProjectLoadReport = { title?: string; files: ProjectFileResult[]; ready: boolean; state?: StateRead };
type Progress = (report: ProjectLoadReport) => void;
export class ProjectLoadError extends BranchError {
  constructor(code: string, message: string, readonly report: ProjectLoadReport, readonly missingFileIds: string[] = []) { super(code, message); }
}
const failure = (error: unknown) => error instanceof BranchError ? error : new BranchError('INVALID_DATA', errorMessage(error));
const copy = (report: ProjectLoadReport): ProjectLoadReport => ({ ...report, files: report.files.map(file => ({ ...file })) });
const label = (role: ProjectFileRole) => ({ source: 'Source', state: 'State', assets: 'Assets', static: 'Static archive', uploads: 'Uploads archive', selected: 'Selected file' })[role];
function markFailure(row: ProjectFileResult, error: BranchError) {
  row.status = error.code === 'ACCESS_DENIED' ? 'needs-access' : 'error'; row.message = error.message;
}
function headerRole(raw: any): ProjectFileRole {
  const body = raw.tabs?.[0]?.documentTab?.body ?? raw.body;
  const text = (body?.content ?? []).flatMap((block: any) => block.paragraph?.elements ?? []).map((element: any) => element.textRun?.content ?? '').join('');
  try {
    const header = JSON.parse(text.split('\n')[0]);
    return ['source', 'state', 'assets'].includes(header.kind) ? header.kind : 'selected';
  } catch { return 'selected'; }
}

// Selection order is not app identity. Inspect all selected Docs and require one
// valid Source, rather than attempting to run an Assets or State Doc as Source.
export async function findSelectedSource(google: GoogleClient, ids: string[], progress?: Progress) {
  if (!ids.length || ids.length > 20) throw new BranchError('INVALID_APP', 'Choose the files for one app, including its Source Doc (up to 20 files).');
  const report: ProjectLoadReport = { files: [...new Set(ids)].map(id => ({ id, role: 'selected', name: 'Selected file', status: 'loading', message: 'Checking file access…' })), ready: false };
  const sources: { source: SourceSnapshot; entry: DriveFile }[] = [];
  const emit = () => progress?.(copy(report)); emit();
  await Promise.all(report.files.map(async row => {
    try {
      const entry = await google.metadata(row.id); row.name = entry.name || row.name;
      if (entry.trashed || entry.mimeType !== 'application/vnd.google-apps.document') throw new BranchError('INVALID_APP', 'Select this app’s Google Docs.');
      const raw = await google.request(`/docs/v1/documents/${encodeURIComponent(row.id)}?includeTabsContent=true`);
      row.role = headerRole(raw);
      if (row.role === 'source') {
        const source = await readSource(google, row.id); sources.push({ source, entry }); row.message = 'Source and published code verified.';
      } else row.message = 'File access confirmed; checked against Source next.';
      row.status = 'loaded';
    } catch (error) { markFailure(row, failure(error)); }
    emit();
  }));
  if (sources.length !== 1) {
    const damaged = report.files.find(row => row.role === 'source' && row.status === 'error');
    throw new ProjectLoadError('INVALID_APP', sources.length > 1 ? 'Files from several apps were selected. Choose one app’s Source Doc.' : damaged ? 'The selected Source Doc could not be verified. See its file result below.' : 'No valid Source Doc was selected. Choose this app’s Source Doc.', copy(report));
  }
  return sources[0];
}

// Every referenced file gets its own result. A broken State never suppresses a
// successful Assets read. The report is read-only; no fallback state is created.
export async function inspectSectionedProject(google: GoogleClient, sourceDocId: string, progress?: Progress, selected?: { source: SourceSnapshot; entry: DriveFile }, cache?: { app: string; document(id: string): ScopedCache }): Promise<{ workspace: Workspace; report: ProjectLoadReport }> {
  const report: ProjectLoadReport = { files: [{ id: sourceDocId, role: 'source', name: 'Source', status: 'loading', message: 'Reading Source…' }], ready: false };
  const emit = () => progress?.(copy(report)); emit();
  const sourceRow = report.files[0];
  let source: SourceSnapshot, entry: DriveFile;
  try {
    entry = selected?.entry ?? await google.metadata(sourceDocId); sourceRow.name = entry.name || 'Source';
    if (entry.trashed || entry.mimeType !== 'application/vnd.google-apps.document') throw new BranchError('INVALID_APP', 'Open this app using its Source Google Doc.');
    source = selected?.source ?? await readSource(google, sourceDocId, cache?.document(sourceDocId));
    if (cache && source.manifest.appId !== cache.app) throw new BranchError('INTEGRITY', 'The cached app identity changed.');
    sourceRow.status = 'loaded'; sourceRow.message = source.manifest.published ? 'Source and published code verified.' : 'Source verified; no release has been published yet.';
  } catch (error) {
    await clearDenied(cache?.document(sourceDocId),error);
    const issue = failure(error); markFailure(sourceRow, issue); emit();
    throw new ProjectLoadError(issue.code, 'Source could not be loaded. See its file result below.', copy(report), issue.code === 'ACCESS_DENIED' ? [sourceDocId] : []);
  }
  const manifest = source.manifest; report.title = manifest.title;
  const roles = new Map<string, ProjectFileRole>([[manifest.stateDocId, 'state'], ...(manifest.format === 3 ? [[manifest.assetsDocId!, 'assets'] as const] : [[manifest.staticFileId!, 'static'] as const, [manifest.imagesFileId!, 'uploads'] as const])]);
  for (const [id, role] of roles) report.files.push({ id, role, name: label(role), status: 'loading', message: `Reading ${label(role)}…` });
  emit();
  const issues = new Map<string, BranchError>(); let isOwner = !!entry.ownedByMe;
  if (entry.owners?.length !== 1 || !entry.owners[0].permissionId) {
    const issue = new BranchError('INTEGRITY', 'Source needs one verifiable file owner.'); issues.set(sourceDocId, issue); markFailure(sourceRow, issue); emit();
  }
  await Promise.all(report.files.slice(1).map(async row => {
    try {
      const file = await google.metadata(row.id); row.name = file.name || row.name;
      if (file.trashed || file.mimeType !== (['static', 'uploads'].includes(row.role) ? 'application/zip' : 'application/vnd.google-apps.document')) throw new BranchError('INTEGRITY', 'This app reference has the wrong file type or is in Trash.');
      if (file.owners?.length !== 1 || entry.owners?.length !== 1 || file.owners[0].permissionId !== entry.owners[0].permissionId) throw new BranchError('INTEGRITY', 'This file has a different owner from Source.');
      if (!file.ownedByMe) isOwner = false;
      if (row.role === 'state') {
        const state = await new SectionedState(google,row.id,manifest.appId,'state',cache?.document(row.id)).readFresh();
        const data = state.data;
        report.state = state;
        row.message = `Shared data read successfully${data && typeof data === 'object' && !Array.isArray(data) ? ` · ${Object.keys(data).length} fields` : ''}.`;
        if (!state.revision) throw new BranchError('EDIT_ACCESS_REQUIRED', 'Data is readable, but saving needs edit access from the owner.');
      } else if (row.role === 'assets') {
        const assets = await cachedDocument(google,row.id,cache?.document(row.id),'catalogue-v4',() => readAssetsDocument(google, row.id, manifest.appId), false, false);
        row.message = `Assets Doc read · ${assets.rows.filter(r => r.block.role === 'static' && r.block.part === 0).length} static files · ${assets.rows.filter(r => r.block.role === 'upload' && r.block.part === 0).length} uploads. Asset bytes are checked when opened.`;
      } else row.message = 'Archive access confirmed. Its contents are checked when opened.';
      if (row.role !== 'static' && file.capabilities?.canEdit === false) throw new BranchError('EDIT_ACCESS_REQUIRED', 'This file needs edit permission from the owner. Selecting it again cannot change sharing.');
      if (entry.ownedByMe && !file.ownedByMe) throw new BranchError('OWNER_REQUIRED', 'Owner tools require you to own every referenced app file.');
      row.status = 'loaded';
    } catch (error) { const issue = failure(error); await clearDenied(cache?.document(row.id),issue); issues.set(row.id, issue); markFailure(row, issue); }
    emit();
  }));
  const missing = requiredFiles(manifest).filter(id => issues.get(id)?.code === 'ACCESS_DENIED');
  if (issues.size) {
    const blocking = [...issues.values()].find(issue => issue.code !== 'ACCESS_DENIED');
    throw new ProjectLoadError(blocking?.code ?? 'FILE_AUTHORIZATION_REQUIRED', blocking ? 'Some app files need attention. Successfully read files and shared data remain visible below.' : 'Select the missing app files to finish opening it. Successfully read files remain visible below.', copy(report), blocking ? [] : missing);
  }
  report.ready = true; emit();
  return { workspace: storageWorkspace(manifest, isOwner), report: copy(report) };
}
