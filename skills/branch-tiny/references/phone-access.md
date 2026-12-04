# Phone access

Tiny opens Drive apps using a combined app import link or Google Picker:
`https://drive.google.com/drive/folders/ROOT_ID?file_ids=SOURCE_ID,STATE_ID,ASSETS_ID`.
Use the existing folder and all three verified file IDs. In Branch, tap + → Paste
an app import link, paste it, then tap Select app files in Google and select all
three files. Branch forwards those IDs to Google's supported mobile picker using
file_ids and allow_multiple=true, with fresh OAuth state and PKCE. It verifies
the folder and every referenced file against the selected Source. Selection order
is ignored. The link carries no credentials, changes no sharing, and does not
promise navigation into the folder. A plain folder link is insufficient.
Manual Google Picker selection remains available without a link. Legacy format-2
apps use manual selection; never invent an Assets Doc ID or migrate automatically.
Local apps use Import local app with their JSON package instead.

The runner
asks for missing exact referenced files, supports partial selection/cancellation,
and validates app identity, file type, matching ownership and edit capabilities.
Owners are verified from every referenced file, without selecting the folder.
Selection order is ignored: one valid Source Doc identifies the app. Each file
has a separate loading result; failed reads keep successful results and a
read-only shared-data snapshot. Invalid code or State never runs with invented
fallback data. Partial selections ask only for missing exact files and stop
if the same missing set remains after authorization. A disabled
Google Drive or Docs API is a developer setup error, not missing file sharing.
Picker grants drive.file independently from Drive sharing. Identity sign-in
does not silently restore a broad Drive session. A reconnect flow verifies the
selected account and granted scope. iOS/desktop use system-browser PKCE;
Android uses its native authorization adapter. Tokens remain in the native
authorization path and are never injected into a picker WebView. The selected
Source manifest identifies the app and its exact required file set.

Save the source Doc ID and exact file set. Existing preferences, connection
approvals, appearance, automatic-function choices and uncertainty journals stay
keyed by app/root/account. A separate Tiny install has its own iOS sandbox;
it cannot silently import another installed app's local preferences.

Metadata polling fetches source contents only when changed. State polling runs
in the foreground with backoff, dirty-state protection and release-review gates.
Unchanged openings reuse verified code/assets; ordinary state saves never fetch
archives. Previous version restores complete cached code plus matching assets;
shared state and schedule history continue forward.

Settings provides invitation management, external connections,
appearance, automatic schedules and upload recovery. State saves resolve
automatically without a manual review or unlock panel. Terminal failures notify
and leave controls usable; SAVE_PENDING checks continue on reads/reopening. New uploads append encoded images to Assets without replacing old entries.
Each uploader has a separate temporary PNG, with reuse blocked until the imported
copy is verified. Legacy ZIP replacements retain their 10 MiB confirmation.
Uploads are not queued. Closing a surface revokes its Blob URLs.

Apps open through a device-local package or authenticated Google Drive access.
There is no anonymous public-link importer or guest player. Copy app import link
in Settings copies the combined three-file link; the recipient still needs Google sign-in
and permission to the referenced files.

Contact relay and optional operator analytics are host services outside this
storage migration. Never put their private credentials in generated apps.

## Setup and skill updates

Drive access and a saved assistant choice automatically complete their setup
steps. Skill-install and first-app guides close manually. Setup and assistant
preferences use a normalized Google email namespace, migrating legacy account
keys when available. Account → Show setup steps reopens only the two guides.

The Apps tab may show a public Branch Tiny skill-release notice. The foreground
host checks a read-only endpoint at most every five minutes; errors stay quiet.
Only versioned ZIP downloads on Branch website origins are accepted. Dismissals
are stored per account/release/device. Downloading is not proof of installation.
This host notice service is separate from generated apps and shared Drive state.

When asked to open or display an existing Drive app, return its current complete
three-file import link and the + → Paste an app import link instructions without
republishing. Resolve verified IDs from the existing project or Source. Local
apps use their existing JSON package instead; do not publish them just to open.
The embedded web-picker prototype was retired after account/cookie failures in
iOS WebView. No hosted picker page, browser API key, cookie copying or embedded
Google sign-in is part of the supported mobile picker flow.
