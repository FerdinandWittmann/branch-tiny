# Storage format 3

New apps use three stable Google Docs: Source, State, and one combined Assets Doc.
The manifest has format:3, requiredRunnerVersion:3 (or 4 for direct photo uploads), assetsDocId, sourceDocId,
stateDocId, rootId, appId and current/previous releases. No staticFileId, imagesFileId or staticVersion exists in format 3.
Source/State record framing stays version 2; storage version is independent.
Existing format-2 ZIP apps remain readable and publishable through their old
protocol. Never migrate them automatically.

Source contains config, raw source, compiled code and the publication claim. State
contains top-level data, host-only schedule history and private operation markers. Both use canonical JSON,
named ranges and requiredRevisionId batches. Preserve opaque revisions and drafts;
never replay possibly committed writes. Each Doc is capped at 900,000 UTF-16 units,
with a warning at 720,000.

Assets has one tab, an app identity header, then repeated pairs: a JSON
{"asset":...} metadata paragraph followed by an inline image paragraph. Metadata
contains role (static/upload), original name/path, MIME type, size, SHA-256,
encoding rgb-png-v1 or image-v1, part/count and uploadKey. Google assigns the objectId used
as file ID. Later parts reference the first objectId as parent. There is no
custom asset UUID or replacement ZIP catalogue.

Bundled files, non-JPEG/PNG uploads, and preserved originals become lossless RGB pixel
payloads in real PNGs at most 512×512. A 52-byte header carries BRANCH03,
part length/index/count and part SHA-256. Decode verifies dimensions, CRC,
opaque RGB/RGBA pixels, chunk order/length/hash and original whole-file hash.
Lossless PNG recompression is allowed; verified pixels determine identity.
Video is unsupported. Other app.files MIME types are stored as encoded bytes;
Google Docs does not natively store fonts/PDFs/audio as images without this codec.

JPEG/PNG upload-role files in apps requiring runner 4 can use image-v1 directly,
with part:0, count:1 and no parent. Initial metadata is verified:false; unverified
images are excluded from file listings. Download Google's stored copy, inspect
its actual JPEG/PNG format and dimensions, and conditionally finalize metadata
with its actual MIME, byte count and SHA-256 plus verified:true. Stored images may
be resized/recompressed; direct storage promises the usable stored image, not
original byte identity. files.write/writeMany accept {preserveOriginal:true} for
the exact codec. Static assets always use rgb-png-v1. Existing encoded images are
not converted. Direct input is limited to 25 million pixels and the existing
2 MiB base64 envelope. Google may enforce smaller practical dimensions.

Ship the updated readers/cache before enabling an app with the owner's conditional
`branch enable-direct-images SOURCE_DOC_ID` command. Verify real Google imports
and the updated runner before enabling Image Drop. A possibly committed upload or
metadata update still needs explicit readback/recovery; never repeat it blindly.

Branch uses one bounded cache: 250 MiB persistent LRU, 32 MiB memory, isolated by
account/app/backing document. Cache parsed Source, State snapshots and Assets
catalogues plus reconstructed verified files; never PNG containers. Refresh Doc
versions online; reuse file contents while object identity/checksum are unchanged.
Cached State is viewing data. A state save is built from the runner's copy of the
document and carries its revision, so Google rejects it if the document changed;
while Google cannot be reached it is refused without being sent.
No offline writes/uploads are queued or replayed. Clear affected caches on confirmed
access loss, removal or sign-out. Storage failure must leave online loading usable.

Use one temporary Drive JPEG/PNG per account/device/app, owned by that uploader.
Native uploads fail busy, web tabs use Web Locks, and desktop publishers use an
exclusive lock file. No queue. Grant public reader for image import; append
metadata/image atomically with targetRevisionId; download the Docs image copy and
verify decoded bytes before reusing the temporary file. Revoke its explicit
public permission after completion. Separate uploaders use separate temporary
files. Google may merge concurrent appends or reject stale revisions; do not
automatically retry either rejected or uncertain mutations.

Persist local intent before mutation. uploadKey uses temporary Drive ID/version
to find a possibly committed import. Read back and explicitly verify or cancel.
Cancellation rotates the temporary ID if a late import could still read it.
It never deletes imported assets. Unreferenced blocks may stay. Missing/damaged
static assets show a reupload warning and empty image/font fallback; incomplete
releases are not cached as complete. file reads report ASSET_LOST/ASSET_DAMAGED.

Publication verifies current ownership of every exact referenced app file,
with one matching owner; the folder only organizes them. It freezes one build and conditionally
claims Source. Reuse verified identical static bytes or append new blocks, then
conditionally commit source/code/release metadata. Physical objectIds are release
references; logical content hashes exclude them. Keep previous release references
and State. Code-only updates upload zero asset bytes. Recovery can finish existing
verified imports from the frozen build; it cannot replay an uncertain insertion
or rebuild changed local files silently.

API version 1 remains: files.list/read/write/writeMany use opaque IDs. Input
base64 is capped at 2 MiB per file, selections at 100 files/50 MiB. Static releases
allow 50 MiB of unique decoded bytes. Assets metadata uses the Doc character limit.
Public HTML/ZIP export downloads are bounded to 50 MiB. There is no promised
unlimited aggregate image capacity; Google quotas and practical limits apply.

Share Source as reader, State/Assets as writer. A public combined Assets Doc
exposes ALL blocks, including user uploads and orphans. Use a separate app/Doc if
uploads need privacy. Guests parse inert
HTML/ZIP exports and verify selected static hashes; no exported markup executes.
Guests cannot write or run automatic schedules.

Live Google roundtrips, temporary public URI imports, concurrent editors, public
exports, Picker and physical-device behavior remain unverified until observed.
Fake-Drive tests do not establish platform limits or native import behavior.

## Automatic shared-state operations

Persist edits on the interaction using app.state.update(pureChange). The SDK
applies the change to the current view at once, returns that view and saves in
the background. One save is in flight at a time; changes made meanwhile are
sent together in the next request, and saves start at least one second apart.
Never put network calls, timestamps or randomness inside the updater: it runs
again whenever the view is rebuilt on newer shared data. Preserve unrelated
fields. Unsaved changes exist only in memory; nothing is stored to send later.

The runner keeps a local copy of the State document (the last read, or the
layout of its own accepted write) and builds each save from it without reading
first. The request carries requiredRevisionId, so Google applies it only to
exactly that content and rejects it otherwise. A rejection wrote nothing: the
runner reads once and the SDK applies its pending changes to the fresh state,
at most three times. Polling is one Drive metadata request; the document is
transferred again when its version changed or after the runner's own write.
Reads are always whole documents; the Docs API cannot return one section.

The device cache keeps the last state and that copy per account, app and
document. On open the app is given the cached state at once; the runner checks
it with Google and delivers a newer state through subscribe. A stored copy is
complete or ignored, and a save built from it is guarded by its revision like
any other. Both are cleared with the account's other cached data.

A direct state.save or state.patch that Google rejects is merged by top-level
field against the state it started from: untouched fields keep the newer value,
and CONFLICT remains only when one field was changed on both sides. Queued
state.update changes are not merged this way; their functions run again.

A device that is known to have no connection refuses a save before sending it
(OFFLINE). That is a definite failure, so nothing is left to check later.

The runner stores one private local receipt immediately before dispatch and
commits the data with a host-only operation marker in the same conditional
batch. Each durable device/app actor retains one marker; other devices and
schedules preserve it. Known rejections clear the receipt. Lost replies trigger
automatic readback. A matching marker proves success; otherwise a conditional
cancellation changes only system metadata to fence the original late request.
It never resubmits the app proposal. Never write state with targetRevisionId:
two merged replacements of one section leave duplicate records.

When a save cannot be completed, the SDK drops every unsaved change, shows the
last saved state through subscribe, and the runner notifies the user. If Google
cannot be reached to verify a sent save, the result is SAVE_PENDING: the runner
checks automatically on the next read or reopen, and further changes are dropped
the same way until it settles. Do not falsely report failure, enqueue writes, or
require a review/unlock action. app.state.ack is a compatibility no-op.
Asset upload, publication and scheduled-run recovery remain separate protocols.

## Shared appearance

The runner saves the owner's image and color in the existing Source manifest icon
and primaryColor fields. It verifies ownership of every referenced file, rejects
changed references or stale appearance drafts, and waits for publication claims to
finish. One conditional Source batch changes metadata only, preserving State,
Assets, code and release hashes. A lost reply is read back without replay. Code-only
publication preserves the current shared appearance; explicit authored icon/color
changes replace that field. Public Source readers can see a shared app image.
