import { z } from 'zod';
import { BranchError, Workspace, appIconSchema } from './model';
import { appPrimaryColor, primaryColorSchema } from './identity';
import { GoogleClient } from './google';
import { SectionedDocument } from './documents';
import { readSource, requiredFiles, sourceRecords, storageWorkspace } from './storage';
import { verifyStorageOwner } from './sectionedWorkspace';

export const appAppearanceSchema = z.object({
  primaryColor: primaryColorSchema.optional(),
  icon: appIconSchema.nullable().optional(),
}).strict();
export type AppAppearance = z.infer<typeof appAppearanceSchema>;
export function appAppearance(app: { title: string; primaryColor?: string; icon?: string }): AppAppearance {
  return { primaryColor: appPrimaryColor(app.title, app.primaryColor), icon: app.icon ?? null };
}
const sameAppearance = (a: Parameters<typeof appAppearance>[0], b: Parameters<typeof appAppearance>[0]) =>
  JSON.stringify(appAppearance(a)) === JSON.stringify(appAppearance(b));

// Appearance is shared Source metadata. Code, release hashes, State and Assets
// stay unchanged; every save is one owner-verified conditional document batch.
export async function saveAppAppearance(google: GoogleClient, workspace: Workspace, input: AppAppearance, expectedAppearance: AppAppearance = appAppearance(workspace.manifest)): Promise<Workspace> {
  const value = appAppearanceSchema.parse(input), expected = workspace.manifest.storage;
  if (!expected) throw new BranchError('MIGRATION_REQUIRED', 'Migrate this app before changing its shared appearance.');
  const source = await readSource(google, expected.sourceDocId);
  const matchesIdentity = (manifest: typeof source.manifest) => manifest.appId === expected.appId && manifest.rootId === expected.rootId
    && JSON.stringify(requiredFiles(manifest)) === JSON.stringify(requiredFiles(expected));
  if (!matchesIdentity(source.manifest)) throw new BranchError('INTEGRITY', 'App file references changed. Reopen the app before saving its appearance.');
  await verifyStorageOwner(google, source.manifest);
  if (source.manifest.publication) throw new BranchError('BUSY', 'An app update is in progress. Save the appearance after it finishes.');
  if (source.manifest.title !== expected.title || !sameAppearance(source.manifest, { title: expected.title, primaryColor: expectedAppearance.primaryColor, icon: expectedAppearance.icon ?? undefined })) throw new BranchError('CONFLICT', 'The shared appearance changed. Check the latest image and color before saving again.');
  const next = { ...source.manifest, primaryColor: appPrimaryColor(source.manifest.title, value.primaryColor) };
  if (value.icon) next.icon = value.icon; else delete next.icon;
  if (sameAppearance(next, source.manifest)) return storageWorkspace(source.manifest, true);
  const document = new SectionedDocument(google, expected.sourceDocId, { kind: 'source', appId: expected.appId });
  try {
    await document.write(sourceRecords(next, source.config, source.files, source.bundle), source.document.revision);
  } catch (error) {
    if (!(error instanceof BranchError) || error.code !== 'UNCERTAIN_WRITE') throw error;
    // The request may have committed. Only read it back; never send it again.
    const observed = await readSource(google, expected.sourceDocId).catch(() => null);
    if (observed && matchesIdentity(observed.manifest) && sameAppearance(observed.manifest, next)) return storageWorkspace(observed.manifest, true);
    throw new BranchError('UNCERTAIN_WRITE', 'The appearance save could not be confirmed. Reopen the app to check the shared image and color before making another change.');
  }
  return storageWorkspace(next, true);
}
