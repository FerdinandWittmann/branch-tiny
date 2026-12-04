---
name: branch-tiny
description: Create, update, restore, publish and open Branch Tiny phone apps using sectioned Google Docs and lossless Assets Docs. Provide the app import link on completion and help users paste it into Branch to open or display an app. Use for Branch Tiny projects, not ordinary websites or unrelated Google documents.
---

# Branch Tiny apps

Use the current checkout's core, publisher and template, or initialize the bundled
[portable runtime](references/portable-runtime.md) in an empty writable directory.
Use Node 22.13+ and npm workspaces. Read the app's AGENTS.md, API.md,
branch.app.json and branch.link.json before edits. Legacy skill/pocket filenames
remain readable locally; the runner requires explicit migration of
legacy Drive apps.

## Choose where a new app lives

Google Drive is the first choice for every new app. Before creating one, check
whether a Drive route works: the desktop publisher is configured and signed in, or
connected Drive and Docs tools can create files in the user's Drive and pass the
capability gate in the [connected Drive protocol](references/drive-publication.md).
A read-only connector, a missing desktop client ID or a sign-in nobody completes
is not a working route. When a route works, create the private Drive workspace
and publish there. A request to create an app authorizes that owner-only
workspace and its publication; sharing, invitations and permission changes stay
separate owner actions.

A device-local app is the second choice. Use it only when no Drive route works,
or when the user asks for device storage, a local app or no Drive. Read
[local apps](references/local-apps.md), hand off an export-local JSON package,
name the connection that was missing and mention that Settings → Upload to Google
Drive moves the app later. When the user asked for Drive and no route works, help
them connect instead of switching to local silently. Always say which storage
the app uses.

This choice is for new apps. An existing app keeps its storage: edit a local app
as a local app and a Drive app on its existing files. Preserve appId on edits;
importing a local update preserves device data. Upload to Drive from Settings
creates a private copy; sharing remains separate.

## Build the app

A generated app is a source project for the installed runner. Keep business logic
on API version 1: state.read/save/subscribe, files and session remain compatible.
Do not create another Expo app or backend for an ordinary generated app.

Read [project workflows](references/project-workflows.md) for create/connect/watch
and source restoration; [phone access](references/phone-access.md) for handoff and
selected-file authorization. Preserve appId, rootId and stable file IDs on updates.
Source and executable code live in one sectioned Source Google Doc, shared state
in a separate State Doc, and static files plus uploads in one Assets Doc.
Bundled assets and preserved originals use lossless PNG payloads. Runner-4 apps
can store JPEG/PNG uploads directly after verifying Google’s usable stored copy.
Use files.write(file, {preserveOriginal:true}) for exact bytes. Native Google image
IDs replace asset UUIDs. Existing ZIP apps keep format 2; new apps use format 3. Read [storage contract](references/sectioned-storage.md) when handling
schemas, recovery, migration or size limits.

Implement src/main.ts and a body fragment src/index.html containing one
<!-- branch:script -->. Only relative imports are allowed. Keep controls usable
on a phone. Branch always covers the top edge of an open app with its control
strip: 8 CSS px across the full width and a swell around the Branch logo, 104
CSS px wide at the top and reaching 52 CSS px down. The swell starts in the
centre and the user can drag it anywhere along the top edge, so give the app
52px of top padding and put no control or text you need to read above that. The
outline of the strip shows save progress. Pressing the swell opens the Branch
bar (back, title, save status, settings) across the top 52 CSS px of the app
without resizing it, so add no back button, app title bar or close control of
your own. Imported artwork and fonts become verified content-addressed static
assets; attachments remain data and cannot execute. Optional title/icon/
primaryColor metadata and the existing Branch theme remain supported. Runner appearance
settings are shared Source metadata, writable only by the verified owner of every
app file. Code-only publications preserve those choices; explicit authored icon/color
changes replace the corresponding shared field. Never overwrite them incidentally.

Keep additive state changes and read-time defaults. Never initialize/reset shared
state at startup. Save persistent edits automatically with state.update(pureChange).
It is optimistic: the change is shown at once and saved in the background, so never
disable controls or block the screen while saving. Render from the view update
returns and subscribe delivers; view.pending counts unsaved changes. Capture stable
IDs/timestamps/intended values before the updater; it reruns whenever the view is
rebuilt on newer shared data. No side effects inside it. When a save fails, Branch
drops the unsaved changes, notifies the user and delivers the last saved state
through subscribe: add no error screens, retry buttons, manual review/unlock or
needsReview locks. Give each independently edited thing its own top-level field
and keep lists bounded; only changed top-level fields are transferred. Direct
save/patch wait for Google and use the current opaque revision; a rejected one is
merged by top-level field when different fields changed. app.state.saved()
confirms that changes reached Google. The runner stores the last known state on
the device: an app opens showing it and receives newer state through subscribe,
so the first read is never final. Offline, a change is refused at once. Branch saves from a local copy with one
conditional request, resolves lost state replies through private atomic operation
markers and conditional cancellation, and applies changes again only after a
confirmed revision rejection. SAVE_PENDING means automatic checks continue when
Google is reachable; never replay a possibly committed proposal. No offline write
queue. Publication, uploads and scheduled-run recovery retain their separate rules.
New revisions reach subscriptions even when visible values are unchanged.

Read [on-demand device functions](references/device-functions.md) for
`app.functions.call(id, input)` and schedule-free function definitions.
Apps cannot send notifications themselves. To let members hear about changes,
list top-level state fields under `notifications` in branch.app.json (`key`
plus a `label` of up to 30 letters and spaces), or mark a scheduled function
`"notify": true`. Members who turn on Notifications for the app in Branch are
told which field changed, never its contents; undeclared fields stay silent.
See the template's API.md. This needs a Branch runner with notification support.
Read [scheduled functions](references/scheduled-functions.md) for foreground,
isolated execution and runner-owned __pocketSchedules history. External HTTPS API origins require declared connections
with reasons and approval on each account/device, including scheduled functions
and manual previews. Updated native runners bridge function fetch/async XHR to
native HTTP with no browser CORS or host cookies; web previews and direct UI requests
retain browser CORS. Functions use the same allowlist; new origins/purposes wait
for review before a claim. External side effects require idempotency/recovery care;
no remote scripts or secrets.
Do not introduce a backend, cloud function, Yjs or offline write queue.

Run npm run check and a one-shot local build:
npm run branch -- watch APP --dry-run --once.
Check changed source independently if excluded from the root tsconfig. A preview
may use clearly labeled temporary local data, separate from Drive.

When publication is authorized, as it is for a new app on a working Drive route,
use the desktop publisher or the capability-gated
[connected Drive protocol](references/drive-publication.md). The local
[single-build preparation helper](scripts/prepare-release.mjs) freezes source,
compiled release and static bytes together. Only the verified owner of every referenced app file may publish. All files
must have one matching owner; the folder is organizational. Claim publication conditionally, upload and
verify changed static assets, then conditionally commit source/code/metadata
together. Code-only publication uploads no asset bytes and never changes shared state.
A connector lacking conditional Docs writes, exact ownership, verified image
insertion or readback must fail clearly; it must not create replacement release IDs.

Beyond a new app's private workspace and its publication, this skill does not
independently authorize invitations, permission changes, migration or uploading
an existing local app. Follow the user's existing authorization; an app the user
asked to keep local stays local. Never bundle credentials, tokens, private state,
.env files or uncertainty receipts.

## Finish and open the app in Branch

After every verified Drive publication or update, include the complete app import
link, using the existing folder and all three exact IDs from branch.link.json and
the verified Source manifest:
`https://drive.google.com/drive/folders/ROOT_ID?file_ids=SOURCE_ID,STATE_ID,ASSETS_ID`.
The publisher prints the link; Settings → About this app → Copy app import link
copies it. Tell the user: “In Branch, tap + → Paste an app import link, paste this
complete link, tap Select app files in Google, select Source, State and Assets,
and confirm access.” Do not use a plain folder URL or separate pasted Doc links.
Google sign-in, narrow selected-file authorization and file sharing are still
required. The link filters matching files; it does not navigate into the folder
or change sharing. Source Doc links remain the authoring/restoration entry point.
Provide publication readback status and remaining account/device checks.

When a user asks how to open, display, view or run an existing Drive app, give
its current complete import link and the same paste/import instructions, even
when no code changes are requested. Resolve the IDs from the existing project
link or verified Source; do not create or republish another app just to answer.
Never guess IDs or hand off placeholders in place of the real app link.

Local apps have no Drive import link: return their local JSON package for
Import local app. Do not publish an existing local app unless requested. Do not propose anonymous
public app links or ask users to make app Docs public. Drive sharing and
invitations remain explicit owner actions. Preserve private images.zip in old apps.
