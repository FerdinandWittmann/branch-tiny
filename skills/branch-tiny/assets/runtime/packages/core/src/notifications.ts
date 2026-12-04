import { z } from 'zod';
import { Bundle, BranchError, Json, hash, idSchema } from './model';
import type { SectionedState } from './sectionedState';

// App-event notifications. An app declares which top-level state fields and which
// scheduled functions notify. The trusted runner reports identifiers only: a field
// key and one of three outcomes, or a function ID. State contents, member names and
// Google credentials never leave the phone, and generated app code has no API here.

const scheduleTag = '<script type="application/json" id="pocket-scheduled-functions">';
const callableTag = '<script type="application/json" id="pocket-callable-functions">';
const tag = '<script type="application/json" id="branch-notifications">';

// Labels are written by the app owner and shown under Branch's name on other
// people's phones. Letters and spaces only: no digits, links or punctuation that
// could turn a notification into a phone number, an address or an instruction.
export const notificationLabelSchema = z.string().regex(/^\p{L}[\p{L}\p{M} '&-]{0,29}$/u, 'Use a label of up to 30 letters and spaces.');
export const notificationKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'Use a top-level state field name.').refine(key => !['prototype', 'constructor'].includes(key), 'Use a top-level state field name.');
export const notificationFieldSchema = z.object({ key: notificationKeySchema, label: notificationLabelSchema }).strict();
const unique = <T>(items: T[], id: (item: T) => string) => new Set(items.map(id)).size === items.length;
export const notificationFieldsSchema = z.array(notificationFieldSchema).max(12).refine(items => unique(items, item => item.key), 'Notification fields must be unique');
export const notificationConfigSchema = z.object({
  fields: notificationFieldsSchema,
  functions: z.array(z.object({ id: idSchema, label: notificationLabelSchema }).strict()).max(8).refine(items => unique(items, item => item.id), 'Notifying functions must be unique'),
}).strict();
export type NotificationConfig = z.infer<typeof notificationConfigSchema>;
// The app name as it may appear in a notification: letters, spaces and at most four
// digits, up to 40 characters. Firebase applies the same rule and refuses anything else.
export function notificationTitle(title: string): string {
  let digits = 0;
  const kept = [...title.normalize('NFC')].filter(char => /[\p{L}\p{M} '&-]/u.test(char) || (/\p{Nd}/u.test(char) && ++digits <= 4)).join('').replace(/ +/g, ' ').trim();
  const text = [...kept].slice(0, 40).join('').trim();
  return /^[\p{L}\p{Nd}]/u.test(text) ? text : 'Your app';
}
export const NO_NOTIFICATIONS: NotificationConfig = { fields: [], functions: [] };
export const declaresNotifications = (config: NotificationConfig) => config.fields.length + config.functions.length > 0;

// Inert release metadata after the function tags, so older runners keep working.
export function encodeNotifications(config: NotificationConfig) {
  return tag + JSON.stringify(notificationConfigSchema.parse(config)).replace(/</g, '\\u003c') + '</script>';
}
export function readNotifications(bundle: Bundle): NotificationConfig {
  let html = bundle.html;
  for (const earlier of [scheduleTag, callableTag]) {
    if (!html.startsWith(earlier)) continue;
    const end = html.indexOf('</script>', earlier.length);
    if (end < 0) throw new BranchError('INVALID_APP', 'Function metadata is incomplete.');
    html = html.slice(end + '</script>'.length);
  }
  if (!html.startsWith(tag)) return NO_NOTIFICATIONS;
  const end = html.indexOf('</script>', tag.length);
  if (end < 0) throw new BranchError('INVALID_APP', 'Notification metadata is incomplete.');
  return notificationConfigSchema.parse(JSON.parse(html.slice(tag.length, end)));
}

export type FieldOutcome = 'added' | 'removed' | 'updated';
export type FieldChange = { key: string; outcome: FieldOutcome };
const canonical = (value: Json | undefined): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item) ?? '';
function outcome(before: Json | undefined, after: Json | undefined): FieldOutcome {
  let added = 0, removed = 0;
  if (Array.isArray(before) && Array.isArray(after)) {
    // Entries are compared as a multiset: an edited entry counts as one removed and one added.
    const counts = new Map<string, number>();
    for (const item of before) { const text = canonical(item); counts.set(text, (counts.get(text) ?? 0) + 1); }
    for (const item of after) { const text = canonical(item), left = counts.get(text) ?? 0; if (left) counts.set(text, left - 1); else added++; }
    for (const left of counts.values()) removed += left;
  } else if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    for (const name of Object.keys(after)) if (!(name in before)) added++; else if (canonical(before[name]) !== canonical(after[name])) return 'updated';
    for (const name of Object.keys(before)) if (!(name in after)) removed++;
  } else return 'updated';
  return added && !removed ? 'added' : removed && !added ? 'removed' : 'updated';
}
// Which declared fields a confirmed save changed. Only keys and outcomes: never values.
export function fieldChanges(before: Json, after: Json, fields: { key: string }[]): FieldChange[] {
  const object = (value: Json) => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  const old = object(before), next = object(after);
  if (!old || !next) return [];
  const changes: FieldChange[] = [];
  for (const { key } of fields) {
    const x = Object.prototype.hasOwnProperty.call(old, key) ? old[key] : undefined, y = Object.prototype.hasOwnProperty.call(next, key) ? next[key] : undefined;
    if (canonical(x) !== canonical(y)) changes.push({ key, outcome: outcome(x, y) });
  }
  return changes;
}
// Several saves reported together: the last outcome per field wins unless they differ.
export function mergeFieldChanges(earlier: FieldChange[], later: FieldChange[]): FieldChange[] {
  const merged = new Map(earlier.map(change => [change.key, change.outcome]));
  for (const change of later) merged.set(change.key, merged.has(change.key) && merged.get(change.key) !== change.outcome ? 'updated' : change.outcome);
  return [...merged].map(([key, outcome]) => ({ key, outcome }));
}

// The app's notification secret is a runner-owned system record in the State
// document. Whoever can read that document can subscribe and report events for
// the app; nobody else can. Firebase keeps only a keyed hash of it.
export const NOTIFICATION_RECORD = 'notifications';
const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
export const notificationRecordSchema = z.object({
  format: z.literal(1), secret: hex64,
  // Keyed hashes of the accounts the owner last saw on the sharing list. When
  // one disappears, the owner's phone replaces the secret.
  roster: z.array(hex64).max(200).optional(),
}).strict();
export type NotificationRecord = z.infer<typeof notificationRecordSchema>;
export function parseNotificationRecord(value: Json | null | undefined): NotificationRecord | null {
  const parsed = notificationRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
// The same person's phones share one member ID per app, so their own changes are
// not sent back to them. It reveals nothing without the secret.
export const notificationMember = (secret: string, accountId: string) => hash(`branch-notify-member:${secret}:${accountId}`);
// Identifies an installed app to the phone that subscribed, and to nobody else.
export const notificationRef = (accountId: string, rootId: string) => hash(`branch-notify-ref:${accountId}:${rootId}`);
export const notificationRoster = (secret: string, emails: string[]) => [...new Set(emails.map(email => hash(`branch-notify-roster:${secret}:${email.trim().toLowerCase()}`)))].sort();
export const rosterShrank = (recorded: string[] | undefined, current: string[]) => !!recorded?.some(entry => !current.includes(entry));

// The record from the local copy of the document, without a request. `undefined`
// means no copy is held; `null` means the app has no secret yet.
export function peekNotificationRecord(state: SectionedState): NotificationRecord | null | undefined {
  const copy = state.document.cached;
  if (!copy) return undefined;
  return parseNotificationRecord(copy.records.find(record => record.key === `system:${NOTIFICATION_RECORD}`)?.value);
}
// Reads the secret, creating it on first use. A revision rejection wrote nothing,
// so the record is read again; an unconfirmed write is never repeated.
export async function ensureNotificationRecord(state: SectionedState, newSecret: () => string): Promise<NotificationRecord> {
  for (let attempt = 0; ; attempt++) {
    const current = await state.readSystem(NOTIFICATION_RECORD);
    const existing = parseNotificationRecord(current.value);
    if (existing) return existing;
    if (!current.revision) throw new BranchError('ACCESS_DENIED', 'Notifications need edit access to this app.');
    const record = notificationRecordSchema.parse({ format: 1, secret: newSecret() });
    try { await state.saveSystem(NOTIFICATION_RECORD, record, current.revision); return record; }
    catch (error) { if (!(error instanceof BranchError) || error.code !== 'CONFLICT' || attempt >= 2) throw error; }
  }
}
// Replaces the secret after a member lost access. Returns the old and the new record.
export async function rotateNotificationRecord(state: SectionedState, newSecret: () => string, emails: string[]): Promise<{ previous: NotificationRecord | null; record: NotificationRecord | null }> {
  for (let attempt = 0; ; attempt++) {
    const current = await state.readSystem(NOTIFICATION_RECORD);
    const previous = parseNotificationRecord(current.value);
    // Nobody subscribed yet: there is nothing a former member could still use.
    if (!previous) return { previous: null, record: null };
    const secret = newSecret();
    const record = notificationRecordSchema.parse({ format: 1, secret, roster: notificationRoster(secret, emails) });
    try { await state.saveSystem(NOTIFICATION_RECORD, record, current.revision); return { previous, record }; }
    catch (error) { if (!(error instanceof BranchError) || error.code !== 'CONFLICT' || attempt >= 2) throw error; }
  }
}
// The owner's phone records who is on the sharing list, and replaces the secret
// when someone on the recorded list is gone, for example after a removal made in
// Google Drive itself. Returns the retired secret, if any.
export async function reconcileNotificationRoster(state: SectionedState, newSecret: () => string, emails: string[]): Promise<{ retired?: string; record: NotificationRecord | null }> {
  const current = await state.readSystem(NOTIFICATION_RECORD);
  const record = parseNotificationRecord(current.value);
  if (!record) return { record: null };
  const roster = notificationRoster(record.secret, emails);
  if (rosterShrank(record.roster, roster)) {
    const rotated = await rotateNotificationRecord(state, newSecret, emails);
    return { retired: rotated.previous?.secret, record: rotated.record };
  }
  if (JSON.stringify(record.roster ?? []) === JSON.stringify(roster)) return { record };
  const next = { ...record, roster };
  try { await state.saveSystem(NOTIFICATION_RECORD, next, current.revision); return { record: next }; }
  // Someone saved in between. The roster is recorded on a later open.
  catch (error) { if (error instanceof BranchError && error.code === 'CONFLICT') return { record }; throw error; }
}
