# Local device apps

Branch Tiny supports apps whose source, static assets, JSON state and attachments
stay on one device, without a Google account. Use API version 1 exactly as for a
Drive app. Local saves commit immediately to device storage; there is no Drive
write queue. Automatic functions run only while the local app is open in the
foreground, using reviewed external connections. Settings includes local function
history and explicit recovery of interrupted runs.

Device storage is the second choice for a new app. Create a local app when no
Drive route works (see [project workflows](project-workflows.md)) or when the user
asks for device storage, a local app or no Drive. If Drive was simply unavailable,
say which connection was missing and that the app can move to Drive later.

## Create and hand off

1. `npm run branch -- create APP --name "Title" --local`
2. Implement the app, run `npm run check` and
   `npm run branch -- watch APP --dry-run --once`.
3. Run `npm run branch -- export-local APP`.
   Optionally pass `--initial-state FILE.json` for a new app's starting JSON and
   `--output FILE.json` for a chosen destination.
4. Give the user `.branch/local-app.json` as a downloadable file. They select
   **Import local app** in Branch Tiny's Apps screen and choose it in Files.

The `branch-local-app` JSON contains allowlisted source, the frozen API-v1 bundle,
content-addressed static bytes and initial state. It never includes credentials,
.env files or uncertainty receipts. Do not publish an existing local app to Drive
unless the user requests it. A local package is executable app code: import only
the user's chosen authored package.

## Edit a local app

**Edit** shares/downloads a source package and copies an edit prompt. The user
attaches it to their AI provider. Private saved device data and uploads are excluded.
Restore it with `npm run branch -- import-local PACKAGE.json EMPTY_DIR`, preserve
appId, make the edits, verify, and return a new `export-local` package. Reimporting
an appId replaces source/code/artwork but preserves saved device state and files.
Initial state is used only for the first import; never reset existing user data.

## Upload privately to Drive

The app's Settings has **Upload to Google Drive**. This requests Google access as
needed and creates a private format-3 Source/State/Assets workspace, verifies the
owner and every asset, remaps local attachment references to native Google image
IDs, then commits the source and release together. The local app is removed from
its device list only after verified readback and durable Drive registration. This
action does not make the Docs public. The owner can choose sharing separately.

Interrupted uploads retain the local app and durable progress. Known accepted
writes are verified by readback; uncertain creation never blindly creates another
workspace. If creation or incomplete image import cannot be reconciled, inspect
the saved receipt/Drive copy before attempting another upload. Local source, state
or file changes after an interrupted upload prevent an unsafe storage switch.

The app-list folder icon means device storage; the Google Drive icon means Drive
storage. Local apps remain available when Google is signed out.
