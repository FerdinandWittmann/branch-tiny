# Connected Drive publication

Use the bundled source/state codecs and a single frozen build. The connector must
provide exact ownership/permissions, full Docs reads with revisions/named ranges,
atomic conditional batchUpdate, verified image insertion and stored-image
download. If any required capability is missing, report that blocker without
creating replacement release IDs or silently using broad OAuth.

When these capabilities are present, this route counts as a working Drive
connection: a new app is created and published here by default instead of being
handed off as a device-local package.

## Create a new app workspace

A new app needs its workspace before the first publication. Create it once, after
the app builds and the capability gate passes. Use the appId from branch.app.json.

1. Encode the initial State with the bundled codecs before creating any Drive
   file, so invalid state creates nothing.
2. Create a folder named after the app, then three empty Google Docs inside it:
   `TITLE · Source`, `TITLE · State` and `TITLE · Assets`. Record each returned ID
   in a private receipt as soon as it is known.
3. Initialize State on the empty Doc in one requiredRevisionId batch (stateRecords,
   encodeRecords, recordRangeRequests), then insert the Assets identity header
   (assetHeader) the same way.
4. Verify the signed-in user owns all three files, with one matching owner.
5. Initialize Source last, using sourceRecords with a format-3 manifest that
   storageManifestSchema accepts: apiVersion 1, appId, title, primaryColor, rootId,
   sourceDocId, stateDocId, assetsDocId, requiredRunnerVersion 3, and published,
   previous and publication all null.
6. Write branch.link.json with rootId, appId and sourceDocId, then publish.

The files stay private to their owner; do not share them or loosen permissions.
When a creation call has an uncertain outcome, look in the folder for the file
before creating another. Never make a second folder or duplicate Docs, and never
switch to a local app to hide a workspace whose creation already started.

## Publish a release

Prepare once from the authoring runtime root:
`node --import tsx SKILL/scripts/prepare-release.mjs RUNTIME APP`.
The ignored format-3 staging result includes build.json, source.json, bundle.json
and encoded PNG parts with original-file descriptors. Never rebuild midway.

Verify the signed-in user owns every exact referenced file, with one matching
owner across Source, State and Assets. Folder access is
not required for sectioned publication or invitations. Persist a
private receipt. Conditionally claim Source with requiredRevisionId. Reuse
verified identical static assets or append new blocks to Assets; no whole ZIP
replacement. A connected Google Docs image sidecar can upload local PNG bytes
for import without a desktop OAuth temporary-file grant. The raw desktop/runner
path instead uses a per-uploader reusable public temporary Drive image. Both
must download Google's stored image copy and verify original bytes before
committing Source. Native Google objectIds become release references.

Append metadata/image in an atomic targetRevisionId batch. Conditional Source
commit publishes config/raw source/code/release together only after all static
bytes are verified. Preserve previous references, State and all existing assets.
Code-only updates upload no image bytes. Read back the same frozen release before
clearing the receipt. Never retry an uncertain mutation. Recovery reads the
saved build and observed imports; incomplete imports require explicit cancellation
and a new authorized publication rather than replay.

Sharing stays separate from publication. Preserve stable IDs and permissions.
Public Source/State/Assets need an explicit owner sharing action; a public combined
Assets Doc exposes uploads/orphans too.
Existing format-2 apps retain their bounded ZIP replacement/pinned attachment
protocol; use the legacy route for those apps rather than automatic migration.
