# Runner API, version 1

All calls are async. The runner supplies `window.app` before your code executes.

The same API works for device-local apps and Drive apps. Local apps persist source,
state and attachments on the device without Google; JSON state is limited to
256 KiB and attachments to 50 MiB. Importing a code update preserves saved data.
Local sessions have an empty email and `isOwner: true`; do not require an email
to save local data. Automatic functions run while the local app is open in the
foreground. Settings can upload a verified private copy to Drive for later sharing.

Save persistent changes automatically when a checkbox, action or completed field
changes. Navigation/search inputs remain local.

```ts
const view = await app.state.update(data => ({ ...data, title: 'New title' })); // shown at once
const stop = app.state.subscribe(view => { /* display view.data */ });
const user = await app.session(); // email, name, isOwner, appId
```

state.update is optimistic. It applies the change to the current view, returns
that view immediately and saves in the background. Never disable controls or
block the screen while a change saves. Changes made during a save travel together
in the next request. Draw the whole screen from the latest view: the one update
returns and every one subscribe delivers. view.pending counts changes that are
shown but not saved yet.

If a save cannot be completed, Branch drops every unsaved change, notifies the
user itself and delivers the last saved state through subscribe. The app needs no
error handling for this; it renders what subscribe delivers. Await
app.state.saved() only where the app must know everything reached Google, for
example before closing a form. It rejects when changes were dropped. While Google
cannot confirm an earlier save (SAVE_PENDING), new changes are dropped the same
way until Branch has settled it; never repeat a change in app code.

The updater is synchronous and pure. Capture IDs, timestamps and intended values
before calling update. It runs again whenever the view is rebuilt on newer shared
data, including after another person's change. No network calls, DOM changes or
other side effects. Returning the same object means no change.

State is sectioned JSON (900,000 UTF-16 units including wrappers; warning at 720,000).
Each top-level field is one section, and a save transfers only the sections that
changed. Give every independently edited thing its own top-level field, for
example `project:ID` rather than one `projects` array, and keep lists such as
history bounded. Direct state.save(data, revision) and state.patch({set, remove},
revision) remain for explicit snapshots; they wait for Google, report their own
errors and use requiredRevisionId. If someone else saved first, Branch merges by
top-level field: fields you did not change keep the newer value, and CONFLICT is
reported only when the same field was changed on both sides. A value computed
from other fields belongs in state.update, which is applied again on fresh data.
Treat revisions as opaque; runner-owned fields are protected.

Branch stores a copy of the State document on the device. An app therefore
opens showing the state it last saw, and Google's newer state, if any, arrives
through subscribe a moment later. Never treat the first read as final. Branch
sends each save as one conditional request without reading first. Google rejects the request if anyone
changed the document in between; Branch then reads once and applies the pending
changes to the fresh state. Branch stores one private operation marker per
device/app actor in the State Doc. A lost response triggers automatic readback. A
matching committed marker confirms success; otherwise a conditional cancellation
fences the late request without changing app data. There is no manual state
review/unlock, no background replay and no offline write queue: unsaved changes
exist only in memory while the app is open.

While the device has no connection, a change is refused at once with OFFLINE and
handled like any other failed save. ACCESS_DENIED/AUTH_REQUIRED require permissions/sign-in. Do not lock the app
behind an app-owned needsReview flag. An unsubmitted text field is not a saved
edit; mark it with lifecycle.setDirty(true) until it is submitted. Branch keeps
the app open on its own while submitted changes are still being saved.

Attachments use a base64 envelope, maximum 2 MiB of base64 per attachment.
New apps use one Assets Google Doc. Native inline image IDs identify files and
must remain opaque. files.writeMany accepts up to 100 files/50 MiB, with at most
2 MiB base64 per file. Imports append immutable entries. A busy upload fails
without queueing. Video is unsupported; missing assets report a reupload warning.

On runner-4 apps, JPEG and PNG uploads are embedded directly. Google may resize
or recompress them. Branch verifies the stored copy and records its actual MIME,
size and checksum. To retain identical original bytes, explicitly request:

```ts
await app.files.write(file, { preserveOriginal: true });
await app.files.writeMany(files, { preserveOriginal: true });
```

Preserved originals, other formats, and bundled artwork/fonts remain losslessly
encoded in PNG containers. Existing uploads stay readable and are never converted.
Direct storage is enabled only after the app requires the updated runner. API
version and files.read/list responses stay unchanged. Public combined Assets Docs
expose all uploads and orphans, as before. Format-2 ZIP apps retain their codec.

Branch shares a 250 MiB persistent cache across apps, accounts and documents, with
32 MiB for frequently used bytes and parsed snapshots. Required bundled assets
load with a release; attachments load when opened. Verified file bytes survive
restarts and unchanged document/release revisions. Least recently used entries
are removed automatically. Branch settings show usage and provide Clear cache.

State can open from a viewing snapshot immediately and remain visible offline.
A save is built from the runner's copy of the document and carries its revision,
so Google rejects it if the document has changed. No offline edits or uploads
are queued or replayed. Refresh on reconnect is owned by the runner.
`app.session().access === 'viewing'` means an authenticated viewing session whose
writes are currently disabled; its cached attachments may be read. Disable save/upload
controls while either access value is present and refresh session status when
connectivity returns. Storage failures fall back to normal online loading.

HTML/CSS/JS remain in Source. External API connections still need approval on each
account/device. Branch handles authorization, invitations and releases.

Only additive schema changes are supported. Keep old fields and make new fields
optional with defaults when reading. Do not write initial state from app startup.

## Screen space

The app fills the screen below the phone's status bar. Branch draws its control
strip on top of the app, along the top edge of the viewport: 8 CSS px across the
full width, and a swell around the Branch logo that is 104 CSS px wide at the
top and reaches 52 CSS px down. The swell starts in the centre, and the user can
hold it and drag it anywhere along the top edge. Give the app 52px of top
padding and put no control and no text you need to read above that.

The outline of the strip pulses pink while a change is being saved and turns
green when it is saved. Pressing the swell opens the Branch bar across the top
52 CSS px of the app, with the back button, the app title, the save status and
settings. The app is not resized and gets no event. Add no back button, title
bar or close control of your own.

## On-demand device functions

Declare `functions: [{ id, title, entry }]` in `branch.app.json` for functions that
need no schedule. Call `await app.functions.call<T>(id, input)` from a button or
other app action. The optional input defaults to null; the promise returns JSON.
A call first waits until changes made with state.update have been saved, so the
function sees them.
The entry's default export receives `{ input, data, now, scheduledAt, runId,
trigger: "on-demand" }`. data is a fresh snapshot without schedule history.
scheduledAt equals now for manual calls. Relative source imports are supported.
Up to 32 functions, with IDs unique across both function lists. Existing scheduled
IDs can also be called manually. Calls use the active app release's code.

Execution uses an isolated device worker and the same connection approvals as the
app. It has no app bridge, Google credentials, files or native APIs. The phone/app
must stay open in the foreground. Only one call per player runs at a time; duplicate
calls and concurrent saves fail BUSY. Worker/host deadlines are 10/15 seconds.
Inputs must fit within 256 KiB and results within 1 MiB; return any JSON value.

Calls return results without saving shared state or changing schedule claims,
cursors or completion history. Explicitly save a result with state.update when
desired. Keep persistent workflows dirty during their call/save to retain drafts
through pending release updates. The SDK never retries calls. Use an input operation
ID for external idempotency; inspect external changes after timeout before retrying.
See `docs/DEVICE_FUNCTIONS.md` in the runtime.

## Scheduled functions

Define `scheduledFunctions` in `branch.app.json`: each has an `id`, `title`,
`everyMinutes`, fixed ISO `startsAt`, and a source `entry`. That entry exports a
function receiving `{ data, scheduledAt, now, runId }` and returning a JSON object
of top-level state fields to update. It runs independently of the app UI in an
isolated worker, without `window.app`, files, or tokens. Browser `fetch` and
XMLHttpRequest can reach only declared HTTPS origins approved on this account/device.
The signed-in foreground host processes missed runs for every connected app,
even when that app is closed. No phone open means execution waits.

The runner owns `data.__pocketSchedules`; preserve it and never edit it. State
changes and completion are committed together with revision checks. Uncertain
runs require explicit review in the host's Scheduled functions panel. Use stable
schedule IDs and timing across releases. See `docs/SCHEDULED_FUNCTIONS.md` in the
runner repository for the complete contract and recovery behavior.

## Notifications for other members

An app has no notification API and never sends text. It declares in
`branch.app.json` which changes other members may be told about. Members who
turn on Notifications for the app in its Branch settings then get a fixed
sentence; everything not declared stays silent.

```json
"notifications": [
  { "key": "shoppingList", "label": "Shopping list" },
  { "key": "rentMonths", "label": "Rent" }
],
"scheduledFunctions": [
  { "id": "house-mood", "title": "House mood", "everyMinutes": 1440, "startsAt": "2026-01-01T07:00:00.000Z", "entry": "src/mood.ts", "notify": true }
]
```

- `notifications` lists up to 12 top-level state fields. `key` is the field
  name; `label` is how Branch names it to members.
- A scheduled function with `"notify": true` announces that it ran, by its
  `title`. Changes a scheduled run makes to fields are not announced separately.
- A label, and the title of a notifying function, is up to 30 letters and
  spaces (`'`, `&` and `-` are allowed). No digits, links or other punctuation.
- After a member's save is confirmed, Branch compares each listed field and
  tells the other members which one changed and how: "New item in Shopping
  list.", "An item was removed from Shopping list." or "Rent was updated."
  Entries are the items of an array or the keys of an object. Field contents
  and member names are never sent.
- Give each thing worth announcing its own top-level field, and keep lists as
  arrays or keyed objects so added and removed entries can be told apart.
- A member gets at most one notification per app in ten minutes. Never design a
  flow that depends on a notification arriving.
- Branch asks each member once, before the app is first shown on their phone,
  whether to turn notifications on. Declining opens the app as usual, and the
  switch in the app's Settings changes the answer later.
- An app without `notifications` and without a notifying function sends
  nothing, and Branch neither asks nor shows a Notifications switch for it. Existing apps get
  the feature by adding the fields and publishing.

## App name and icon

Set `title` in `branch.app.json` for the app name. Optionally set `icon` to a
PNG/JPEG/WebP under `src/`, e.g. `"icon": "src/icon.png"`. Use a small square
image; the embedded data URI must fit within 32 KB. Publication updates the name
and artwork with the release. Omit `icon` for a white first-letter placeholder on the app's primary color.
Custom icons require the updated Branch runner; existing apps need no migration.

The normalized full app name selects a repeatable default `primaryColor`. Publication saves this
color in the workspace manifest. The owner can also save a shared image/color in
runner Settings → Appearance. Code-only publications preserve those choices;
explicit authored icon/color changes replace the corresponding shared field.
To override the authored color (for example, to match a custom
icon), set `"primaryColor": "#355C7D"` in `branch.app.json`. Omitting it selects
the name’s default color. Icon/color metadata requires updated Branch runners.

## External API connections

Declare every external HTTPS origin and a short purpose in `branch.app.json`:

```json
"connections": [
  { "origin": "https://api.example.com", "reason": "Read forecasts for the selected city." }
]
```

Use exact, canonical HTTPS origins (lowercase host, optional non-default port,
no path, trailing slash, query, credentials, or wildcards). Up to 32 connections
are supported. Declarations are included in the integrity-checked release bundle.
An app using this field requires a connection-capable runner; old strict readers
reject it. Apps without connections keep their existing bundle format.

The runner asks before first execution on each device and account. Each origin
can be allowed or blocked. Choices persist locally, scoped to account and Drive
root folder; they are never shared through Drive. A new origin or changed purpose
requires review before an update activates. A denial is remembered too: the app
can open with the connection blocked. Users can revoke approvals in
**Settings → External connections**; saving choices reloads the surface after
unsaved changes are resolved. Cached rollback releases use the same review gate.

Use browser `fetch` or XMLHttpRequest for approved origins. CSP enforces the
intersection of the active release's declarations and device approvals, including
redirect targets. Undeclared origins remain blocked even if approved for a prior
release. Remote scripts, images, fonts, frames, and external navigation remain
blocked. Requests originate from an opaque WebView/iframe origin; the API must
support browser CORS (usually `Access-Control-Allow-Origin: *` for requests with
credentials omitted). This is not a CORS proxy, server runtime, or secret store.
Never put API secrets or Google credentials in app source or shared state.
Handle denied/CORS/offline failures in the app and never automatically retry a
possibly committed mutation. Scheduled workers use the same declaration/approval
intersection as the app surface. New origins or changed purposes wait for review
before a scheduled occurrence is claimed. Denied origins remain blocked. The host
reloads saved choices before each occurrence, including catch-up and closed apps.
Use `runId` as an idempotency key when an external service supports it: the shared
state transaction cannot roll back an external side effect. After a timeout or lost
reply, inspect that service before explicitly retrying the unchecked run.

On updated native runners, device function fetch/async XMLHttpRequest use native
HTTP through the declared/approved connection bridge, without browser CORS. Direct
UI requests and web previews still use browser CORS. Function HTTP bodies/responses
are bounded to 1 MiB; native cookies are omitted, redirects are checked before each
hop, and cross-origin redirects strip custom authorization headers. Functions still
require the foreground runner. A runner rebuild is required to install this bridge.
