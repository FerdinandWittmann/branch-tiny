import { GoogleClient } from './google';
import { BranchError } from './model';

export async function requireOwner(google: GoogleClient, rootId: string) {
  const root = await google.metadata(rootId);
  if (!root.ownedByMe || root.trashed || root.mimeType !== 'application/vnd.google-apps.folder') throw new BranchError('OWNER_REQUIRED', 'Only the owner of the app folder may publish or manage invitations.');
}
