import { GoogleClient } from './google';
import { SectionedDocument } from './documents';
import { BranchError } from './model';
import { readSource, sourceRecords } from './storage';
import { verifyStorageOwner } from './sectionedWorkspace';

/** Opt-in only after the updated reader is installed and Google image checks pass. */
export async function enableDirectImageUploads(google: GoogleClient, sourceDocId: string) {
  const source = await readSource(google,sourceDocId);
  await verifyStorageOwner(google,source.manifest);
  if (source.manifest.format !== 3) throw new BranchError('MIGRATION_REQUIRED','Direct images require an Assets Doc.');
  if (source.manifest.publication) throw new BranchError('BUSY','Finish the current app publication before enabling direct images.');
  if (source.manifest.requiredRunnerVersion >= 4) return source.manifest;
  const manifest = { ...source.manifest, requiredRunnerVersion: 4 as const };
  const document = new SectionedDocument(google,sourceDocId,{kind:'source',appId:manifest.appId});
  try { await document.write(sourceRecords(manifest,source.config,source.files,source.bundle),source.document.revision); }
  catch (error) {
    if (!(error instanceof BranchError) || error.code !== 'UNCERTAIN_WRITE') throw error;
    const observed = await readSource(google,sourceDocId);
    if (JSON.stringify(observed.manifest) !== JSON.stringify(manifest)) throw error;
  }
  return manifest;
}
