# Author local scheduled functions

Use this when the app needs recurring shared-state changes without requiring its
UI to be open. The user must have a scheduler-capable Branch host installed.
For calls initiated by an app button, use [on-demand device functions](device-functions.md).
Existing scheduled IDs can also be called manually without changing their schedule history.
The portable tools build the function release; they do not install or rebuild the
native runner. Older API-v1 runners can still open the app but do not run functions.

## Definition and function logic

Add `scheduledFunctions` to `branch.app.json`, preserving the existing app ID:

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

Choose the actual desired start time; do not reuse the example date. Each of up to
eight definitions has a unique safe ID, a title, an interval of 1–525600 whole
minutes, a fixed UTC ISO start time, and an allowlisted relative source entry.
Keep ID, interval, and start time stable on ordinary code updates. A new cadence
needs a new ID. Removing a definition stops its execution but preserves history.

The entry exports a function independent of the app UI:

```ts
type Context = {
  data: { houseMood?: { turn?: number }; [key: string]: unknown };
  scheduledAt: string;
  now: string;
  runId: string;
};
export default function ({ data, scheduledAt, now, runId }: Context) {
  return {
    houseMood: {
      turn: (data.houseMood?.turn ?? 0) + 1,
      message: 'The imaginary house duck approves these vibes.',
      scheduledAt, updatedAt: now, runId,
    },
  };
}
```

The function receives a JSON snapshot, the occurrence's scheduled time, execution
time, and stable `<id>:<scheduled-milliseconds>` run ID. It returns a JSON object
of **top-level fields to replace**; the runner preserves fields not in that patch.
Merge nested fields yourself when updating part of an existing object. Never
reset unrelated records or imply payments/completed tasks from a playful demo.

A dedicated worker evaluates the bundled function with no `window.app`, Google
credentials, files, or arbitrary native APIs. Function `fetch` and asynchronous XMLHttpRequest may use
only the current published release’s declared HTTPS origins approved for this
account and app on this device. Relative source
imports are supported. Async returns are allowed within the ten-second worker
deadline. Declare origins and purposes in `connections` in `branch.app.json`;
reuse the app’s External connections approval flow. Missing review (including a
changed purpose) pauses execution before the claim; a denial keeps that origin
blocked. Saved decisions are read before each occurrence, including closed apps
and catch-up runs. Updated native runners proxy function requests through native
HTTP, with no browser CORS or host cookies. Each redirect is checked before sending,
and cross-origin redirects strip authorization/custom headers. Web previews and
direct UI requests retain browser CORS. See [device functions](device-functions.md)
for request limits and supported APIs. No remote scripts, Google credentials or API secrets.
Use the stable `runId` for external idempotency when supported. An external
mutation cannot be rolled back by the shared-state transaction. Never automatically
retry an uncertain request; inspect the service before explicit run recovery. The publisher embeds inert schedule/code metadata into the same
hash-verified bundle; upload source and bundle before moving the release reference.

## Timing, shared history, and uncertainty

A signed-in foreground host checks every app connected on that phone at launch,
foreground return, connection of an app, and roughly every minute. Opening the
scheduled app is unnecessary. Automatic functions default to on for every app.
Users can pause an app using **Automatic functions** in Settings; the switch appears
only when the published release has functions, and never on the home screen.
The setting is saved per account and app on that device. Pausing allows an
in-progress occurrence to finish, preserves history and uncertainty, and prevents
new runs, including from **Check now**. Re-enabling immediately checks
due work using the existing catch-up policy. Other phones are unaffected.
With no open phone, work waits. Four due occurrences
per function run in order per scan with `catchUp: "all"` (the default when omitted);
successful scans with work remaining continue after a one-second pause while the
host stays open. Each occurrence must complete before the next;
unchecked runs cannot be skipped in this mode. Use `catchUp: "latest"` for functions
that only need to recompute the most recent due result: run that occurrence once,
then consider older missed slots covered. Covered slots are not counted as completed.
If the latest is already completed, wait for the next interval. Ordering is per
function, not across different functions/apps. Missed runs
use the currently published function code and record that release ID. Returning
the app UI to a previous version does not roll back published function definitions.

The optional `catchUp` field requires the updated host on all participating phones;
older scheduler schemas reject it. Omit the field for legacy metadata compatibility.
The small-update workflow packages authoring tools but does not install a new phone
runner. Changing policy preserves history/cursors; switching to `all` does not
replay slots already covered by `latest`. Do not switch policies to clear uncertainty.

State must be an object. The runner owns `data.__pocketSchedules`: preserve it in
app replacements and never alter or reset it. It stores next-due cursors, lifetime
completion counts, pending claims, and the latest 50 completed/skipped/cancelled
attempts per function. Older details are compacted; cursors prevent replay. The
whole state document has a 900,000 UTF-16-unit limit including wrappers, with a warning at 720,000. Editors and phone clocks are
trusted in this prototype; this is not a tamper-proof audit service.

Before claiming a run, the host persists an intent in its local uncertainty
journal. A Google Docs conditional write grants the claim. The returned state
patch and completion are then committed together using the claim's revision.
Concurrent phones cannot both commit the same occurrence. If someone saves while
a function runs, the host saves the same result on the newer data, merged by
top-level field, without running the function again. Fields the function did not
change keep their newer values. A field changed on both sides is a conflict: the
app's edit stays and the run waits for review. Keep a function's output in its own
top-level fields, apart from the fields people edit. No app save or function
execution is blindly repeated after an uncertain outcome.

Unchecked attempts appear under **History** in the host as **Didn’t finish**.
Opening one shows what happened, the function's policy and when it can be tried
again. **Check now** reads current status and runs eligible due work. A confirmed
completion found on readback clears local uncertainty. After two minutes,
**Try again** cancels the old attempt and retries the same occurrence in `all`
mode. In `latest` mode it selects the most recent due occurrence after
cancellation, and **Skip this run** explicitly dismisses only the unchecked
attempt. Both modes block on uncertainty even when a newer occurrence is due. Review waits for active
work to finish and checks fresh state and the exact attempt ID. Errors remain
visible for review. A late result cannot commit against the invalidated revision.
Do not automate these review choices.

History lists each function with how often it runs and one plain status, with
checking, running, saving, retrying and skipping indicators. Busy actions are
disabled, and unchecked attempts show a countdown until review is allowed.
Completion is displayed only after the result and history save together. A
function's `title` and the message of an error it throws are shown to the phone's
user as written, so word both for that reader.
Development reloads may interrupt a run and require explicit recovery.

## Build, test, and hand off

Use the selected authoring runtime and ordinary project/publication workflow.
Include each function entry in the generated source TypeScript check. Verify:
ordered and latest-only catch-up, shared result plus completion, duplicate-run prevention, retained
unrelated data, and drafts surviving a scheduled update. For an isolated preview,
use clearly labeled local demo data and an injected clock. Do not write demo
state to the real Google Doc as part of a code update.

Give the function entry and timing file, existing app folder URL, observed release
ID, and verification status. Separate source/build tests, a browser worker demo,
Drive upload/readback, and physical-phone execution. Testing the actual feature
requires the updated host and a connected app; the generated app may stay closed.

## Device-local schedules

Local apps use these same definitions and persist results/history on the device.
They run only while that local app is open in the foreground, with automatic
functions enabled and no unsaved draft. Settings pauses execution while open;
return to the app to resume. Use latest-only catch-up for quick local demos.
