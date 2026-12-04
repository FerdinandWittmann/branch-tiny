# Portable authoring setup

This directory authors format-3 Branch Tiny apps and supports existing format-2
apps for a compatible installed phone runner.
Use Node 22.13+, npm ci and npm run check. No native runner is included.

Enable Google Drive API and Google Docs API in the OAuth client’s Google project. Create a
desktop OAuth client and put its public ID in an ignored .env as
BRANCH_DESKTOP_CLIENT_ID. Never place client secrets, tokens or account data in
generated source. The publisher stores its drive.file credentials in the OS keyring
under a new namespace; old broad-scope grants are not silently reused.

Use npm run branch -- auth --pick --files ID1,ID2 for exact selected files.
Folder selection with --folders is only needed for legacy migration. Sharing and
OAuth access are separate. Every referenced app file must be owned by the
signed-in publisher, with one matching owner. Sectioned apps need no folder grant.

With a signed-in publisher, create APP --name Title makes the Drive workspace;
that is the default for a new app. Use create APP --name Title --local to
scaffold without Google, for a connector publication or a device-local app.
Check/build with watch APP --dry-run --once. Publication uses watch APP --once. Source Google Doc links are the entry point for connect,
restore and verify-access. Keep the stable Source, State and Assets Doc IDs and organizational rootId.
Existing format-2 apps retain static.zip and images.zip. Only active Source,
State and asset files participate in ownership verification.

Use publication-status to read back an interrupted frozen publication, then
explicitly complete-publication or cancel-publication with the operation ID.
--resume-upload continues only the recorded session. Never repeat uncertain
mutations automatically. Code-only and state-only changes transfer no archives.

Legacy apps require owner migrate preflight/private backups, then explicit
migration-apply --clients-stopped-and-journals-reviewed. Use migration-status and
migration-recover after interruption; never delete legacy files or roll back data
automatically. Docs cap at 900,000 UTF-16 units; ZIPs cap at 50 MiB.

A connected Drive connector lacking conditional Docs editing, ownership, bounded
binary upload/download or verification must fail clearly. The user confirmed the
combined three-file Image Drop import in the iOS simulator on 28 October 2026.
Editor pinned revisions, fresh-account isolation, Android and physical-device
checks remain separate gates until actually observed. No broad-scope fallback
is allowed.


Interactive state saves resolve automatically. Generated apps use state.update for
automatic persistent edits; failures show their actual message and release controls.
Lost responses are checked against private operation markers and conditionally
cancelled without changing app data. Offline verification displays SAVE_PENDING
until a subsequent read/foreground reopening can resolve it. No manual state
review/unlock or offline write queue is used. Upload recovery remains separate.

## Open a finished app in Branch

After verified publication or an update, always hand off the complete import link:
`https://drive.google.com/drive/folders/ROOT_ID?file_ids=SOURCE_ID,STATE_ID,ASSETS_ID`.
Use the existing verified folder and exact three file IDs; the publisher prints
the link. In Branch → Import app, paste it, tap Select app files in Google,
select Source, State and Assets, and confirm. Use this same link and explanation
when the user asks how to open/display the app. Source Doc links are for desktop
authoring/restoration, not the standard signed-in phone import handoff.

The app passes the IDs to Google's supported mobile picker with multiple selection.
No embedded picker page or browser API key is required. The link does not grant
access or make files public. Public read-only viewing remains a separate optional
route. Local-only work has no published import link; do not invent one.
