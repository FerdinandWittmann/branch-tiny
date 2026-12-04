import { BranchError, idSchema } from './model';
import type { StorageManifest } from './storage';

export type AppImportLink = { rootId: string; fileIds: string[] };
type AppFiles = Pick<StorageManifest, 'rootId' | 'sourceDocId' | 'stateDocId' | 'assetsDocId'>;

function appFiles(ids: unknown[]): string[] {
  if (ids.length !== 3) throw new Error();
  const files = ids.map(id => idSchema.parse(id));
  if (new Set(files).size !== 3) throw new Error();
  return files;
}

// This is a Branch handoff carried by a Drive folder URL, not an OAuth request.
// The native host creates fresh OAuth state/PKCE and forwards only the file IDs.
export function appImportLink(manifest: AppFiles): string {
  const rootId = idSchema.parse(manifest.rootId);
  const ids = appFiles([manifest.sourceDocId, manifest.stateDocId, manifest.assetsDocId]);
  if (ids.includes(rootId)) throw new Error('The app folder must be different from its three files.');
  return `https://drive.google.com/drive/folders/${rootId}?file_ids=${ids.join(',')}`;
}

export function parseAppImportLink(input: string): AppImportLink {
  try {
    const text = input.trim();
    if (text.length > 8000 || /\s/.test(text)) throw new Error();
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.hostname !== 'drive.google.com' || url.port || url.username || url.password || url.hash) throw new Error();
    const match = /^\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)\/?$/.exec(url.pathname);
    if (!match || url.searchParams.getAll('file_ids').length !== 1) throw new Error();
    const rootId = idSchema.parse(match[1]);
    const fileIds = appFiles(url.searchParams.get('file_ids')!.split(','));
    if (fileIds.includes(rootId)) throw new Error();
    return { rootId, fileIds };
  } catch {
    throw new BranchError('INVALID_APP_LINK', 'Paste the complete app link from your assistant, including file_ids for Source, State and Assets.');
  }
}

export function validateAppImportLink(link: AppImportLink, manifest: AppFiles): void {
  const expected = [manifest.sourceDocId, manifest.stateDocId, manifest.assetsDocId];
  if (link.rootId !== manifest.rootId || expected.some(id => !id || !link.fileIds.includes(id)) || link.fileIds.length !== 3) {
    throw new BranchError('APP_LINK_MISMATCH', 'The app link does not match the selected Source, State and Assets. Ask your assistant for a current app link.');
  }
}
