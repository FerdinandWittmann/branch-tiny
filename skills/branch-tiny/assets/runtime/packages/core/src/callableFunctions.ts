import { Bundle, BranchError, CallableFunction, Json, StateRead, byteLength, callableFunctionsSchema, idSchema, jsonSchema } from './model';
import { ConnectionDecision, unreviewedConnections } from './connections';
import { readScheduledFunctions } from './schedules';

const tag = '<script type="application/json" id="pocket-callable-functions">';
const scheduleTag = '<script type="application/json" id="pocket-scheduled-functions">';
export function encodeCallableFunctions(functions: CallableFunction[]) {
  return tag + JSON.stringify(callableFunctionsSchema.parse(functions)).replace(/</g, '\\u003c') + '</script>';
}
export function readCallableFunctions(bundle: Bundle): CallableFunction[] {
  let html = bundle.html;
  if (html.startsWith(scheduleTag)) {
    readScheduledFunctions(bundle); // Validate the preceding metadata before skipping it.
    html = html.slice(html.indexOf('</script>') + '</script>'.length);
  }
  if (!html.startsWith(tag)) return [];
  const end = html.indexOf('</script>', tag.length);
  if (end < 0) throw new BranchError('INVALID_APP', 'Callable function metadata is incomplete.');
  return callableFunctionsSchema.parse(JSON.parse(html.slice(tag.length, end)));
}
export type CallableContext = { input: Json; data: Json; now: string; scheduledAt: string; runId: string; trigger: 'on-demand' };
export type DeviceFunctionExecutor = (fn: CallableFunction, context: CallableContext, bundle: Bundle, decisions: ConnectionDecision[]) => Promise<unknown>;
// Calls return JSON to the caller. They never claim schedules or save shared data.
export async function callDeviceFunction(bundle: Bundle, id: string, input: Json, state: StateRead,
  decisions: ConnectionDecision[], execute: DeviceFunctionExecutor, now = Date.now(),
  runId = `call-${now}-${Math.random().toString(36).slice(2)}`): Promise<Json> {
  const functions = [...readCallableFunctions(bundle), ...readScheduledFunctions(bundle)];
  const matches = functions.filter(fn => fn.id === idSchema.parse(id));
  if (matches.length !== 1) throw new BranchError('FUNCTION_NOT_FOUND', 'This function is not uniquely defined in the active app release.');
  if (unreviewedConnections(bundle.connections ?? [], decisions).length) throw new BranchError('CONNECTION_REVIEW_REQUIRED', 'Review External connections in Settings before calling this function.');
  const argument = jsonSchema.parse(input);
  if (byteLength(JSON.stringify(argument)) > 256 * 1024) throw new BranchError('TOO_LARGE', 'Function input must fit within 256 KiB.');
  const data = jsonSchema.parse(state.data);
  const snapshot = data && typeof data === 'object' && !Array.isArray(data) ? { ...data } : data;
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) delete snapshot.__pocketSchedules;
  const date = new Date(now).toISOString();
  const result = jsonSchema.parse(await execute(matches[0], { input: argument, data: snapshot, now: date, scheduledAt: date, runId, trigger: 'on-demand' }, bundle, decisions));
  if (byteLength(JSON.stringify(result)) > 1024 * 1024) throw new BranchError('TOO_LARGE', 'Function result must fit within 1 MiB.');
  return result;
}
