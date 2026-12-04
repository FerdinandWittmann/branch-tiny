# Project workflows

Run commands from the selected authoring runtime root with Node 22.13+.

## Create

Choose storage first. Google Drive is the default for a new app whenever a Drive
route works. A device-local app is the fallback when none works, or the choice
when the user asks for device storage, a local app or no Drive.

1. Desktop publisher, configured and signed in: npm run branch -- create APP
   --name "Title" makes an owner folder and three stable Docs, initializes the
   Assets header and sectioned State, and saves a format-3 branch.link.json.
   Implement, verify, then publish with watch APP --once.
2. Connected Drive and Docs tools that pass the capability gate: scaffold with
   npm run branch -- create APP --name "Title" --local, implement and verify,
   then create the workspace and publish through the
   [connected Drive protocol](drive-publication.md).
3. No working Drive route, or a local app was requested: scaffold with --local,
   then export-local APP and hand off .branch/local-app.json; read
   [local apps](local-apps.md). Name the missing connection and mention
   Settings → Upload to Google Drive for later.

--local only scaffolds without contacting Google; it does not decide storage.
The desktop route is not working when create stops at sign-in with SETUP_REQUIRED,
AUTH_REQUIRED, AUTH_TIMEOUT, AUTH_CANCELLED or DRIVE_PERMISSION_REQUIRED. Sign-in
comes before the first Drive write, so nothing was created and the directory is
still empty; continue with the next route. A connector that can only read or search is not a working
route either. When the user asked for Drive, help them connect before falling back.

Once a Drive creation has started, finish or report it; never replace it with a
local app. Uncertain creation requires review; do not rerun a possibly accepted
creation to make duplicates. Keep the Source, State and Assets Docs in this
folder so the user can select them together. The files stay private to their
owner; sharing is a separate owner action.
After verified publication, return one combined app import link:
`https://drive.google.com/drive/folders/ROOT_ID?file_ids=SOURCE_ID,STATE_ID,ASSETS_ID`.
Use the existing folder and exact current three file IDs. The publisher prints
the link. The user pastes it in Branch Tiny → Import app → Select app files in
Google. The supported mobile picker filters to those IDs and allows multiple
selection; the user still selects all three and confirms access. This is file
filtering, not automatic folder navigation. Manual Drive browsing remains available.
Do not use a multi-Doc-link handoff. The Source Doc link remains the developer
entry point for connect/restore, and a device-local app has no Drive folder URL.

## Finish and reopen

Every finished, verified publication or update must end with the complete app
import link and the Branch paste/import steps. If the user later asks how to
display, open, view or run the app in Branch, return the same current import
link and steps without creating or publishing another app. Resolve the IDs from
branch.link.json or the verified Source manifest. If files have changed, derive
the link from their verified current IDs instead of repeating a stale link.

## Finish and reopen

After each verified Drive publication, return the complete app import link:
`https://drive.google.com/drive/folders/ROOT_ID?file_ids=SOURCE_ID,STATE_ID,ASSETS_ID`.
Resolve the existing folder and all three file IDs from branch.link.json and the
verified Source; never guess them or create a replacement folder for an update.
The publisher prints the link. The user taps + → Paste an app import link, pastes
it, taps Select app files in Google, selects all three files and confirms access.
When asked to reopen an existing app, return its current complete link without
republishing. Device-local apps instead hand off their export-local JSON.

## Connect and restore

Use npm run branch -- connect SOURCE_DOC_URL EMPTY_DIR. It verifies ownership of every exact referenced app file with one matching
owner, restores allowlisted raw source sections and matching static bytes,
and writes the app link. --link-only connects an existing matching source project
without replacing its files. Never restore shared data or tokens into source.
Preserve appId and stable references.

## Build and publish

npm run branch -- watch APP --dry-run --once builds locally without Google.
npm run branch -- watch APP --once publishes when authorized.
Watch without --once continuously publishes successful frozen builds after a
500 ms pause. Claims stop competing publishers. The publication journal lives
under ignored .branch; never share it with generated source. Use
publication-status APP for readback, then explicitly complete-publication APP OP
or cancel-publication APP OP. --resume-upload applies only to legacy ZIP sessions. Format-3 recovery verifies
already imported assets or cancels the claim; it never repeats an image insertion.

verify-access SOURCE_DOC_URL is a read-only owner/participant gate.
auth --pick --files ID1,ID2 grants exact selected files; --folders is only for
legacy-folder migration verification. Publication needs the exact referenced files,
not a separate folder grant. Broad legacy credentials are not reused.

## Migration

migrate LEGACY_FOLDER RECEIPT_DIR inventories and preflights without Drive writes.
Keep its verified private backups/receipt. migration-apply RECEIPT_DIR
--clients-stopped-and-journals-reviewed is the explicit cutover step.
Use migration-status and migration-recover after interruption. --adopt-file-id
accepts only the exact operation-tagged created file. No blind replay or rollback.
Then connect the resulting source Doc and preserve the original app identity.
