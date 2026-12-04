# On-demand device functions

An app button can call `await app.functions.call(id, input)`. Branch executes the
named function in a separate worker on that device and returns its JSON result.
There is no cloud deployment, server, background service, or Google credential
inside the function. The app must remain open in the foreground. Native networking requires a runner built with this bridge; packaging the authoring skill alone does not update a phone.

## Define and call

Add functions without a schedule to `branch.app.json`:

```json
"functions": [
  { "id": "forecast", "title": "Forecast", "entry": "src/forecast.ts" }
],
"connections": [
  { "origin": "https://api.example.com", "reason": "Read forecasts." }
]
```

Each of up to 32 entries has a unique ID, title and relative source entry. IDs
must also be unique across `scheduledFunctions`. The publisher bundles relative
imports into inert, integrity-checked release metadata. It publishes source and
code together using the existing Source/Assets workflow. No remote code imports.

```ts
// src/forecast.ts
export default async function ({ input, runId }: {
  input: { city: string }; runId: string;
}) {
  const response = await fetch(
    `https://api.example.com/forecast?city=${encodeURIComponent(input.city)}`,
    { credentials: 'omit' },
  );
  if (!response.ok) throw new Error('Forecast unavailable');
  return { forecast: await response.json(), runId };
}
```

```ts
// Inside an app button handler; disable the button while awaiting the call.
const result = await app.functions.call<{ forecast: unknown; runId: string }>(
  'forecast', { city: 'Vienna' },
);
// Display result, or explicitly persist it using the normal state API.
await app.state.update(data => ({ ...data, forecast: result.forecast }));
```

The context contains JSON `input` (null when omitted), a fresh shared-state `data`
snapshot without `__pocketSchedules`, ISO `now`, unique `runId`, and
`trigger: "on-demand"`. `scheduledAt` equals `now` for compatibility when calling
scheduled entries. Return any JSON value. Inputs are limited to 256 KiB, results
to 1 MiB, each function's bundled code to 256 KiB. Undefined/non-JSON results fail.

Calls use definitions from the active app release, including a deliberately
restored previous version. The current published release still drives automatic
schedules. Existing scheduled IDs can be called through the same API; their
returned patches are just results. Manual calls never claim an occurrence,
advance its cursor, write completion history or automatically apply a state patch.
Future scheduled runs remain due as before. Use the normal state API to store a
result while preserving unrelated fields. Mark persistent workflows dirty while
calling and saving if a draft/result must survive a pending app update.

## Connections and lifecycle

The same active-release declarations and per-account/device approvals apply to
app UI and functions. New origins/changed purposes require review before code
executes. On iOS/Android, function fetch and asynchronous XMLHttpRequest go through
Branch's native HTTP bridge, so browser CORS does not apply. Direct worker networking
is disabled by CSP. The host validates each request and redirect against that
function release's declarations and approvals before sending it. On web previews,
fetch/XHR stay inside the browser and CORS still applies. Direct app UI requests
also remain browser requests; call a function to use native networking.

The bridge supports GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS, absolute HTTPS
URLs, standard Request bodies and buffered Response text/JSON/binary reads. Bodies
and responses each fit within 1 MiB; headers fit within 32 KiB. Up to four requests
may overlap, with at most 32 per execution and five redirect hops. AbortSignal and
asynchronous XHR abort/timeout cancel native work; function termination cancels all
outstanding requests. No automatic bridge retries. Unsupported/synchronous XHR,
WebSocket, EventSource and unbounded response streaming are unavailable.

Shared native cookies are never sent or exposed. Explicit app-specific Authorization
headers are supported; host Google credentials are never attached. Credentials in
URLs, Cookie/Host/Origin and transport-control headers are rejected. Cross-origin
redirects strip authorization and other custom headers. `credentials: 'include'`
and XHR `withCredentials` are unsupported; use explicit app-specific authorization.
Host tokens, file access, app bridge and arbitrary native APIs are absent. No API secrets in source or shared state.

Only one on-demand call per app player runs at a time. Overlapping calls and
concurrent app saves/uploads fail `BUSY`. A pending release waits while execution
is active. Worker execution ends after ten seconds, with a fifteen-second host
fallback. Backgrounding or closing the player terminates its worker. Errors return
to the awaiting app promise, and subsequent explicit calls remain available.

The SDK never retries a call. External changes cannot be undone by canceling the
worker or failing a later state save. For mutations, pass a stable operation ID
in `input` and use the service's idempotency support. After a lost reply or timeout,
check the external service before explicitly retrying the same user intent.

Local checks cover publisher boundaries, schedule-free/mixed definitions,
input/results, approval gates, duplicate calls, shared-write exclusion, public
read-only behavior and real browser-worker invocation from a button. Live device
and Google checks must be recorded separately.
