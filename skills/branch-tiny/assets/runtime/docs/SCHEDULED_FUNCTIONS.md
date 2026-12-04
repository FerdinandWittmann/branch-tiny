# Scheduled functions on phones

Branch runs due functions for **all apps connected on that phone** when the
signed-in host is foregrounded. Opening the generated app is unnecessary. The
host checks on launch, foreground return, connection of an app, and once a minute.
There is no server, operating-system background job, or offline write queue.
When no phone is open, occurrences become overdue and catch up on a later visit.
App actions can also call a scheduled ID with `app.functions.call(id, input)`;
that returns a result without advancing its schedule or saving a patch. Functions
without schedules use the separate `functions` configuration. See
[on-demand device functions](DEVICE_FUNCTIONS.md).

**Automatic functions** defaults to on for existing and newly connected apps.
The switch appears only in the app’s **Settings**, when its published release has
scheduled functions. The choice is saved separately for each account and app on
this device. Turning it off stops new runs while allowing an
already-started occurrence to finish. Turning it on checks due work immediately,
using the function’s existing catch-up policy. Opening an app, refreshing its
metadata, and restarting the host preserve the setting. Other phones are unaffected.
**Check now** still reads paused apps’ history but does not run their
functions; enable the app before retrying an unchecked attempt. Pausing preserves
all history, due occurrences, and uncertainty journals.

## Define the logic

Add a schedule to `branch.app.json` (up to eight per app):

```json
{
  "scheduledFunctions": [{
    "id": "house-mood-v1",
    "title": "House mood",
    "everyMinutes": 15,
    "startsAt": "2026-09-19T12:00:00.000Z",
    "catchUp": "all",
    "entry": "src/house-mood.ts"
  }]
}
```

The first occurrence is `startsAt`; subsequent occurrences use fixed elapsed
minutes in UTC. Keep the ID, interval and anchor stable across code releases.
Changing the cadence requires a new schedule ID. Removing a definition stops its
future execution while preserving existing history in the state document.
Missed occurrences use the function logic from the currently published release;
the run records that release ID. Choose `catchUp` per function:

- `all` (also the default when omitted): run every missed occurrence, oldest
  first. Each must complete before the next can run. Up to four occurrences per
  function run sequentially per scan; successful scans with remaining work
  continue after a one-second pause while the host stays open. An
  unchecked attempt blocks later occurrences and cannot be skipped in this mode.
- `latest`: run only the most recent due occurrence. Its successful completion
  advances the cursor past that occurrence, covering older missed slots without
  executing them or counting them as completed. If the latest is already checked
  off, nothing runs until the next interval. An unconfirmed attempt still blocks
  newer work until readback or explicit review resolves it.

Choose `all` for incremental work that must happen once per interval, and `latest`
for snapshots/recomputations where earlier results are unnecessary. Ordering is
per function, not a global dependency order across different functions/apps.
The optional field requires the updated host on every participating phone; older
scheduler schemas reject it. Omit it to retain legacy metadata compatibility.
Changing the policy preserves the cursor and history; switching to `all` does not
recreate occurrences already covered by a successful `latest` run. This small
update does not install the updated host on phones.

The entry exports a default function. It receives a JSON snapshot and timing
context, and returns **a patch of top-level state fields**:

```ts
export default function ({ data, scheduledAt, now, runId }) {
  return {
    houseMood: {
      message: 'The imaginary house duck approves these vibes.',
      turn: (data.houseMood?.turn ?? 0) + 1,
      scheduledAt, updatedAt: now, runId,
    },
  };
}
```

`scheduledAt` and `now` are ISO timestamps; `runId` identifies the occurrence as
`<schedule-id>:<scheduled-milliseconds>`. A returned object replaces only its
named top-level fields, leaving rent, shopping, profiles, and other fields intact.
Nested objects within a returned field must be merged by the function if needed.
The data passed to the function excludes the runner's reserved schedule history.
Do not mutate shared data or initialize the app from the UI to create schedules.

Functions are bundled from relative source imports into the same immutable release
as the app. Inert JSON metadata in the signed bundle HTML holds their definitions
and code; older API-v1 runners can still open the app, but do not run schedules.
The new host launches a separate, hidden WebView/iframe with a dedicated Web Worker.
Workers have no app bridge, Google credentials, filesystem, or
unrestricted network access. Function fetch/asynchronous XMLHttpRequest use only the current
published release’s declared HTTPS origins with matching account/device approvals.
The host reads saved choices before every occurrence, including closed apps and
catch-up. New origins or changed purposes wait for External connections review
before claiming work; denial leaves the origin blocked. Redirect destinations
need approval too. On native runners the host proxies requests through Expo native
HTTP with manual redirect validation, cookie omission, bounds and cancellation;
worker CSP disables direct network access. Web previews retain browser CORS.
See DEVICE_FUNCTIONS.md for the HTTP contract. No remote scripts or host credentials.
Use runId as an external idempotency key where supported. External mutations
cannot be rolled back with a state transaction; inspect the service before
explicitly retrying an uncertain occurrence. An async
return is allowed, with a ten-second worker deadline and a fifteen-second host
deadline. Infinite loops can be terminated without freezing the host UI.

## Completion and recovery

The shared JSON state's reserved `__pocketSchedules` field contains definitions'
timing, next due cursors, counts, pending claims, and the most recent 50 terminal
attempts per function. Older completed history is compacted, while the cursor and
lifetime completion count prevent old occurrences repeating. The 900,000 UTF-16-unit document
limit still applies; oversized updates fail without replacing existing state.
This prototype assumes trusted editors and sensible device clocks, not a trusted
server clock or a tamper-proof audit log.

Before claiming work, the phone persists a local attempt intent. This is an
uncertainty journal, not a queue of writes to replay. A conditional Google Docs
write claims the occurrence. Only the phone receiving a confirmed claim runs its
logic. The resulting patch and completion record are saved in one conditional
transaction. Concurrent claims or app edits cannot overwrite a winning write.
Ordinary app saves preserve the reserved schedule field even if omitted or forged
in an app's submitted replacement state.

If someone saved while the function ran, that conditional save is refused and
nothing is written. The phone then reads the newer state and, while its claim
still stands, saves the same result on top of it, merged by top-level field:
fields the function did not change keep their newer values. It does this at most
twice per occurrence. A field changed on both sides is a real conflict; the app's
edit stays and the occurrence remains unchecked. The function is never executed
again for this, and a save that Google did not confirm is never repeated. Keep a
function's output in its own top-level fields, apart from the fields people edit.

If a claim, function, or completion fails or becomes uncertain, the occurrence
stays unchecked. Subsequent scans only inspect it. A confirmed completion found
on readback clears the local uncertainty. A failed claim that may not have reached
Google still blocks that phone after restart through its persisted intent.

Open the **History** tab in the host. **Automatic functions** lists each app's
functions with how often they run and one plain status: Up to date, Scheduled,
Catching up, Running now, Running on another device, Paused, Offline, Couldn’t
check, Waiting for you, Can’t run, or Didn’t finish for an unchecked attempt.
**Check now** reads back status and runs eligible due work; it never retries an
unchecked attempt. Tapping a function opens its details: what happened, the error
this phone saw, the schedule and policy, recent runs, and a collapsed **Technical
details** section with IDs and exact timestamps. Review becomes available two
minutes after the attempt started. **Try again** then cancels the old claim and
retries the same occurrence in `all` mode, or selects the latest due occurrence
in `latest` mode. That mode also allows an explicit **Skip this run**, which
records the dismissal and advances past that attempt's scheduled time.

Review waits for in-flight work on this host to finish, then reads fresh state
and checks the exact attempt ID. A late result from another phone cannot commit
after review changes the revision. Recovery errors stay visible until the next
explicit check/review instead of disappearing during polling. Function errors
remain visible while the same attempt is blocked. No review action is automatic.

While it works the view shows **Checking…**, **Running…**, **Saving…**,
**Trying again…**, or **Skipping…**, with spinners and duplicate actions disabled.
Each function updates during execution and after each confirmed completion; a
retry request alone is never labelled finished. An unchecked run shows a countdown
until review unlocks, and each function retains its lifetime count. An attempt
this phone started reads Didn’t finish at once. One that another phone started
reads Running on another device until the two minutes have passed. The History
tab's attention dot appears only when something needs the user: an unchecked run,
or a function only they can unblock, such as one waiting for External connections
review. Being offline or a temporary Google error shows as Offline or Couldn’t
check, keeps the last known schedule on screen and raises no dot.
The details sheet uses an overlay presentation to keep its worker's presenting
view attached on iOS. Development reloads, backgrounding, and termination can still
leave a claim unchecked; read back and explicitly retry after the waiting period.

## Validation

Tests cover concurrent phones, ordered and latest-only catch-up, lost claim/completion responses,
restart recovery, explicit retry/skip, app edits merged or left in conflict, history compaction,
reserved-field protection, unrelated state preservation, and the status wording.
Browser checks exercise the real isolated worker with local data.
Live phone and Google conditional-write execution must be recorded separately.

## Device-local apps

The foreground host scans installed local packages alongside connected Drive
apps. Google sign-in is not required for local execution or the History tab.
Local runners use the same claim/completion ledger, durable uncertainty journal
and explicit retry/skip controls. A check that finds nothing due only reads. The
host acquires an activity lease before a local occurrence, waits for an open
player's drafts, saves or Settings, and sends committed state to that player's
existing surface. Closing the individual app
leaves scheduling available; backgrounding Branch pauses execution. These are
foreground checks, not operating-system background jobs or guaranteed alarms.
