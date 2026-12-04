import { describe, expect, it, vi } from 'vitest';
import { BranchError, Bundle, MutationJournal, MutationReceipt, NOTIFICATION_RECORD, SectionedState, StateOperations, bundleSchema, createBridge, ReleaseGate,
  encodeCallableFunctions, encodeNotifications, encodeScheduledFunctions, ensureNotificationRecord, fieldChanges, mergeFieldChanges, notificationConfigSchema,
  notificationMember, notificationRef, notificationRoster, notificationTitle, parseNotificationRecord, peekNotificationRecord, readCallableFunctions, readNotifications,
  readScheduledFunctions, reconcileNotificationRoster, rosterShrank, rotateNotificationRecord } from '@branch/core';
import { appConfigSchema, buildSnapshot, Source } from '../packages/publisher/src/build';
import { SectionedDrive } from './sectioned-fixtures';

const secrets = () => { let n = 0; return () => (++n).toString(16).padStart(64, '0'); };
function journal(): MutationJournal { let value: MutationReceipt | null = null; return { async actor() { return 'device-a'; }, async read() { return value; }, async write(next) { value = structuredClone(next); }, async clear() { value = null; } }; }
async function setup(data: Record<string, unknown> = { shoppingList: ['Bread'], rent: { may: 500 }, note: 'hello' }) {
  const drive = new SectionedDrive(), file = drive.add('State', 'application/vnd.google-apps.document');
  const state = new SectionedState(drive.client, file.id, 'app'); await state.initialize(data as never);
  return { drive, file, state };
}
const bundle = (html: string): Bundle => bundleSchema.parse({ format: 1, apiVersion: 1, appId: 'app', releaseId: 'release', html });
const scheduled = [{ id: 'daily', title: 'Daily pair', everyMinutes: 60, startsAt: '2026-01-01T00:00:00.000Z', code: 'x' }];
const callable = [{ id: 'pick', title: 'Pick', code: 'y' }];
const config = { fields: [{ key: 'shoppingList', label: 'Shopping list' }], functions: [{ id: 'daily', label: 'Daily pair' }] };

describe('notification release metadata', () => {
  it('is read after the function metadata and leaves both readable', () => {
    for (const prefix of ['', encodeScheduledFunctions(scheduled), encodeCallableFunctions(callable), encodeScheduledFunctions(scheduled) + encodeCallableFunctions(callable)]) {
      const release = bundle(prefix + encodeNotifications(config) + '<main>App</main>');
      expect(readNotifications(release)).toEqual(config);
      expect(readScheduledFunctions(release)).toEqual(prefix.includes('pocket-scheduled') ? scheduled : []);
      expect(readCallableFunctions(release)).toEqual(prefix.includes('pocket-callable') ? callable : []);
    }
  });
  it('is empty for releases that declare nothing, and refuses damaged metadata', () => {
    expect(readNotifications(bundle('<main>App</main>'))).toEqual({ fields: [], functions: [] });
    expect(readNotifications(bundle(encodeScheduledFunctions(scheduled) + '<main>App</main>'))).toEqual({ fields: [], functions: [] });
    expect(() => readNotifications(bundle('<script type="application/json" id="branch-notifications">{"fields":[]'))).toThrow('incomplete');
    expect(() => readNotifications(bundle('<script type="application/json" id="branch-notifications">{"fields":[{"key":"a","label":"Call 0800 123"}],"functions":[]}</script>'))).toThrow();
  });
  it('accepts only short labels of letters and spaces, and plain field names', () => {
    const fields = (label: string, key = 'list') => notificationConfigSchema.safeParse({ fields: [{ key, label }], functions: [] }).success;
    for (const label of ['Shopping list', 'Miete', 'Größe & Maße', "Anna's tasks", 'Café-Runde']) expect(fields(label), label).toBe(true);
    for (const label of ['', ' Rent', 'Call 0800 123456', 'see bit.ly/x', 'a@b.c', 'Rent!', 'x'.repeat(31), 'Rent\nnow', 'https://evil.example']) expect(fields(label), label).toBe(false);
    for (const key of ['__pocketSchedules', '__branchUploads', 'constructor', 'prototype', '1st', 'a b', '']) expect(fields('Rent', key), key).toBe(false);
    expect(notificationConfigSchema.safeParse({ fields: [{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }], functions: [] }).success).toBe(false);
  });
});

describe('the app name in a notification', () => {
  it('keeps ordinary names and removes anything that could carry a number, a link or an instruction', () => {
    expect(notificationTitle('Roomies')).toBe('Roomies');
    expect(notificationTitle('Pocket List 2')).toBe('Pocket List 2');
    expect(notificationTitle('Größe & Maße')).toBe('Größe & Maße');
    expect(notificationTitle('  Roomies!!  ')).toBe('Roomies');
    expect(notificationTitle('Call 0800 123456 now')).toBe('Call 0800 now');
    expect(notificationTitle('visit https://evil.example/x')).toBe('visit httpsevilexamplex');
    expect(notificationTitle('🎉')).toBe('Your app');
    expect(notificationTitle("'---")).toBe('Your app');
    expect([...notificationTitle('x'.repeat(100))]).toHaveLength(40);
  });
});

describe('publishing notification settings', () => {
  const source = (extra: object): Source => ({ format: 1, config: appConfigSchema.parse({ apiVersion: 1, appId: 'test-app', title: 'Test', entry: 'src/main.ts', ...extra }),
    files: { 'src/main.ts': Buffer.from('document.body.dataset.ready="true";').toString('base64'), 'src/index.html': Buffer.from('<main></main><!-- branch:script -->').toString('base64'),
      'src/daily.ts': Buffer.from('export default async function run() { return {}; }').toString('base64') } });
  const daily = { id: 'daily', title: 'Daily pair', everyMinutes: 60, startsAt: '2026-01-01T00:00:00.000Z', entry: 'src/daily.ts' };
  it('embeds declared fields and functions marked notify, and keeps the function metadata free of the flag', async () => {
    const built = await buildSnapshot(source({ notifications: [{ key: 'shoppingList', label: 'Shopping list' }], scheduledFunctions: [{ ...daily, notify: true }] }));
    expect(readNotifications(built.bundle)).toEqual(config);
    expect(readScheduledFunctions(built.bundle)).toEqual([expect.objectContaining({ id: 'daily', title: 'Daily pair' })]);
    expect(readScheduledFunctions(built.bundle)[0]).not.toHaveProperty('notify');
  });
  it('adds nothing to a release that declares no notifications', async () => {
    const built = await buildSnapshot(source({ scheduledFunctions: [daily] }));
    expect(readNotifications(built.bundle)).toEqual({ fields: [], functions: [] });
    expect(built.bundle.html).not.toContain('branch-notifications');
  });
  it('refuses a notifying function whose title is not a plain label, and unsafe field labels', async () => {
    await expect(buildSnapshot(source({ scheduledFunctions: [{ ...daily, title: 'Top 10 refresh', notify: true }] }))).rejects.toThrow('letters and spaces');
    expect(appConfigSchema.safeParse({ appId: 'a', title: 'T', notifications: [{ key: 'list', label: 'Call 0800 123456' }] }).success).toBe(false);
  });
});

describe('what a save changed', () => {
  const fields = [{ key: 'list' }, { key: 'rent' }, { key: 'note' }];
  it('reports added, removed and updated entries of lists and records by key only', () => {
    expect(fieldChanges({ list: ['a'] }, { list: ['a', 'b'] }, fields)).toEqual([{ key: 'list', outcome: 'added' }]);
    expect(fieldChanges({ list: ['a', 'b'] }, { list: ['b'] }, fields)).toEqual([{ key: 'list', outcome: 'removed' }]);
    expect(fieldChanges({ list: ['a', 'b'] }, { list: ['a', 'c'] }, fields)).toEqual([{ key: 'list', outcome: 'updated' }]);
    expect(fieldChanges({ list: ['a', 'b'] }, { list: ['b', 'a'] }, fields)).toEqual([{ key: 'list', outcome: 'updated' }]);
    expect(fieldChanges({ rent: { may: 1 } }, { rent: { may: 1, june: 2 } }, fields)).toEqual([{ key: 'rent', outcome: 'added' }]);
    expect(fieldChanges({ rent: { may: 1, june: 2 } }, { rent: { june: 2 } }, fields)).toEqual([{ key: 'rent', outcome: 'removed' }]);
    expect(fieldChanges({ rent: { may: 1 } }, { rent: { may: 2 } }, fields)).toEqual([{ key: 'rent', outcome: 'updated' }]);
    expect(fieldChanges({ note: 'a' }, { note: 'b' }, fields)).toEqual([{ key: 'note', outcome: 'updated' }]);
    expect(fieldChanges({}, { list: ['a'] }, fields)).toEqual([{ key: 'list', outcome: 'updated' }]);
  });
  it('ignores undeclared fields, unchanged fields, key order and non-object state', () => {
    expect(fieldChanges({ other: 1, list: ['a'] }, { other: 2, list: ['a'] }, fields)).toEqual([]);
    expect(fieldChanges({ rent: { a: 1, b: 2 } }, { rent: { b: 2, a: 1 } }, fields)).toEqual([]);
    expect(fieldChanges(['a'], ['b'], fields)).toEqual([]);
    expect(fieldChanges({ list: [{ id: 1, done: false }] }, { list: [{ done: false, id: 1 }] }, fields)).toEqual([]);
  });
  it('merges a burst of saves into one outcome per field', () => {
    expect(mergeFieldChanges([{ key: 'list', outcome: 'added' }], [{ key: 'list', outcome: 'added' }, { key: 'rent', outcome: 'updated' }]))
      .toEqual([{ key: 'list', outcome: 'added' }, { key: 'rent', outcome: 'updated' }]);
    expect(mergeFieldChanges([{ key: 'list', outcome: 'added' }], [{ key: 'list', outcome: 'removed' }])).toEqual([{ key: 'list', outcome: 'updated' }]);
  });
});

describe('the confirmed-save report', () => {
  it('gives the state a save started from and the state it produced, for app saves only', async () => {
    const { state } = await setup();
    const saved = vi.fn(), operations = new StateOperations(state, journal(), undefined, saved);
    const current = await operations.read();
    await operations.save({ ...current.data as object, shoppingList: ['Bread', 'Milk'] }, current.revision);
    expect(saved).toHaveBeenCalledTimes(1);
    const change = saved.mock.calls[0][0];
    expect(fieldChanges(change.before, change.after, [{ key: 'shoppingList' }, { key: 'rent' }])).toEqual([{ key: 'shoppingList', outcome: 'added' }]);
  });
  it('reports nothing for a rejected save, and a failing reporter cannot fail a save', async () => {
    const { state } = await setup();
    const saved = vi.fn(() => { throw new Error('reporter broke'); }), operations = new StateOperations(state, journal(), undefined, saved);
    const current = await operations.read();
    await expect(operations.save({ note: 'stale' }, 'not-the-revision')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(saved).not.toHaveBeenCalled();
    await expect(operations.save({ ...current.data as object, note: 'new' }, current.revision)).resolves.toMatchObject({ data: { note: 'new' } });
    expect(saved).toHaveBeenCalledTimes(1);
  });
  it('reaches the host through the bridge and never exposes a notification API to the app', async () => {
    const { state, drive, file } = await setup();
    const saved = vi.fn(), gate = new ReleaseGate(() => {});
    const bridge = createBridge({ channel: 'channel-1234567890abcdef', google: drive.client, gate, session: { email: 'a@example.com', name: 'A' }, state,
      workspace: { manifest: { format: 1, apiVersion: 1, appId: 'app', title: 'App', rootId: 'root', dataFolderId: 'data', filesFolderId: 'files', releasesFolderId: 'releases', stateDocId: file.id, published: null }, manifestFileId: 'manifest', isOwner: true },
      onState: () => {}, onSaved: saved });
    const call = async (method: string, args?: unknown) => bridge.handle(JSON.stringify({ channel: 'channel-1234567890abcdef', id: '1', method, args }));
    const read = (await call('state.read'))!.result as { data: Record<string, unknown>; revision: string };
    expect((await call('state.apply', { data: { ...read.data, shoppingList: [] }, revision: read.revision }))!.error).toBeUndefined();
    expect(saved).toHaveBeenCalledTimes(1);
    expect(fieldChanges(saved.mock.calls[0][0].before, saved.mock.calls[0][0].after, [{ key: 'shoppingList' }])).toEqual([{ key: 'shoppingList', outcome: 'removed' }]);
    expect(await call('notifications.send', {})).toBeNull();
  });
});

describe('the notification secret in the State document', () => {
  it('is created once, kept out of app state, and read back by every member', async () => {
    const { state, drive, file } = await setup();
    const before = await state.read();
    const record = await ensureNotificationRecord(state, secrets());
    expect(record.secret).toMatch(/^[a-f0-9]{64}$/);
    const other = new SectionedState(drive.client, file.id, 'app');
    expect(await ensureNotificationRecord(other, () => 'f'.repeat(64))).toEqual(record);
    expect((await other.read()).data).toEqual(before.data);
    expect(JSON.stringify((await other.read()).data)).not.toContain(record.secret);
  });
  it('is available from the local copy after a save, without another request', async () => {
    const { state } = await setup();
    expect(peekNotificationRecord(new SectionedState({} as never, 'none', 'app'))).toBeUndefined();
    const record = await ensureNotificationRecord(state, secrets());
    const current = await state.read();
    const saved = await state.save({ ...current.data as object, note: 'next' }, current.revision);
    expect(saved.data).toMatchObject({ note: 'next' });
    expect(peekNotificationRecord(state)).toEqual(record);
  });
  it('reports no secret when nobody has opted in, and ignores a damaged record', async () => {
    const { state } = await setup();
    await state.read(); await state.document.read();
    expect(peekNotificationRecord(state)).toBeNull();
    expect(parseNotificationRecord({ format: 1, secret: 'short' })).toBeNull();
    expect(parseNotificationRecord(null)).toBeNull();
  });
  it('reads again after a revision rejection and never repeats an unconfirmed write', async () => {
    const { state, drive, file } = await setup();
    const other = new SectionedState(drive.client, file.id, 'app');
    let raced = false;
    drive.before = async operation => { if (!raced && operation === `doc:${file.id}`) { raced = true; drive.before = undefined; await ensureNotificationRecord(other, () => 'a'.repeat(64)); } };
    const record = await ensureNotificationRecord(state, () => 'b'.repeat(64));
    expect(record.secret).toBe('a'.repeat(64));
    expect((await state.readSystem(NOTIFICATION_RECORD)).value).toMatchObject({ secret: 'a'.repeat(64) });
  });
  it('refuses to create a secret without a writable revision', async () => {
    const state = { readSystem: async () => ({ value: null, revision: '' }), saveSystem: vi.fn() } as unknown as SectionedState;
    await expect(ensureNotificationRecord(state, secrets())).rejects.toBeInstanceOf(BranchError);
    expect((state as unknown as { saveSystem: ReturnType<typeof vi.fn> }).saveSystem).not.toHaveBeenCalled();
  });
});

describe('replacing the secret when a member leaves', () => {
  const next = secrets();
  it('rotates on request and returns the retired secret', async () => {
    const { state } = await setup();
    const first = await ensureNotificationRecord(state, next);
    const rotated = await rotateNotificationRecord(state, next, ['anna@example.com']);
    expect(rotated.previous).toEqual(first);
    expect(rotated.record!.secret).not.toBe(first.secret);
    expect((await state.readSystem(NOTIFICATION_RECORD)).value).toEqual(rotated.record);
    expect(rotated.record!.roster).toEqual(notificationRoster(rotated.record!.secret, ['Anna@Example.com ']));
  });
  it('does nothing when the app has no secret', async () => {
    const { state, drive } = await setup();
    drive.mutations = [];
    expect(await rotateNotificationRecord(state, next, [])).toEqual({ previous: null, record: null });
    expect(await reconcileNotificationRoster(state, next, ['anna@example.com'])).toEqual({ record: null });
    expect(drive.mutations).toHaveLength(0);
  });
  it('records the sharing list, keeps the secret while members are only added, and rotates when one is gone', async () => {
    const { state } = await setup();
    const first = await ensureNotificationRecord(state, next);
    const recorded = await reconcileNotificationRoster(state, next, ['anna@example.com', 'ben@example.com']);
    expect(recorded.retired).toBeUndefined();
    expect(recorded.record).toMatchObject({ secret: first.secret, roster: notificationRoster(first.secret, ['anna@example.com', 'ben@example.com']) });
    const grown = await reconcileNotificationRoster(state, next, ['anna@example.com', 'ben@example.com', 'cleo@example.com']);
    expect(grown.retired).toBeUndefined(); expect(grown.record!.secret).toBe(first.secret);
    const shrunk = await reconcileNotificationRoster(state, next, ['anna@example.com', 'cleo@example.com']);
    expect(shrunk.retired).toBe(first.secret);
    expect(shrunk.record!.secret).not.toBe(first.secret);
    expect(shrunk.record!.roster).toEqual(notificationRoster(shrunk.record!.secret, ['anna@example.com', 'cleo@example.com']));
  });
  it('detects a missing member only against a recorded list', () => {
    expect(rosterShrank(undefined, ['a'])).toBe(false);
    expect(rosterShrank(['a', 'b'], ['a', 'b', 'c'])).toBe(false);
    expect(rosterShrank(['a', 'b'], ['a'])).toBe(true);
  });
});

describe('identifiers sent to Firebase', () => {
  it('are stable per account and app, differ between apps, and reveal neither input', () => {
    const secret = 'a'.repeat(64);
    expect(notificationMember(secret, 'account-1')).toBe(notificationMember(secret, 'account-1'));
    expect(notificationMember(secret, 'account-1')).not.toBe(notificationMember('b'.repeat(64), 'account-1'));
    expect(notificationMember(secret, 'account-1')).not.toBe(notificationMember(secret, 'account-2'));
    expect(notificationRef('account-1', 'root-1')).toMatch(/^[a-f0-9]{64}$/);
    expect(notificationRef('account-1', 'root-1')).not.toContain('root-1');
  });
});
