import { describe, expect, it, vi } from 'vitest';
import { BranchError, ScheduleRunner, ScheduledFunction, SCHEDULE_KEY, SectionedState, pendingRuns, scheduleJob, scheduledFunctionHtml } from '@branch/core';
import { scheduleHarness } from './helpers';
import { SectionedDrive } from './sectioned-fixtures';
const start = Date.parse('2026-09-19T12:00:00Z');
const fn: ScheduledFunction = { id: 'mood', title: 'House mood', startsAt: new Date(start).toISOString(), everyMinutes: 15, code: 'var PocketFunction={default:({data})=>({count:data.count+1})};' };
const setup = (now = start) => scheduleHarness(now);
describe('host scheduled functions', () => {
  it('waits until due, commits state and completion together, and never repeats a checked run', async () => {
    const s = setup(start - 1);
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('idle');
    expect(s.drive.calls.every(call => call.method === 'GET')).toBe(true);
    s.time(start);
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('completed');
    expect(s.drive.data.count).toBe(1);
    const job = scheduleJob(s.drive.data, fn);
    expect(job).toMatchObject({ completed: 1, nextAt: start + 900000, pending: null });
    expect(job.history[0]).toMatchObject({ scheduledAt: start, status: 'completed', releaseId: 'release' });
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('idle');
    expect(s.execute).toHaveBeenCalledOnce();
    const writes = s.drive.calls.filter(call => call.method === 'POST');
    expect(writes).toHaveLength(2);
    const final: any = writes[1].body;
    const saved = JSON.parse(final.requests.find((r: any) => r.insertText).insertText.text).data;
    expect(saved.count).toBe(1); expect(saved[SCHEDULE_KEY].jobs.mood.history[0].status).toBe('completed');
  });
  it('catches up every missed slot in chronological order without opening an app', async () => {
    const s = setup(start + 3 * 900000);
    for (let i = 0; i < 4; i++) expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('completed');
    expect(s.execute.mock.calls.map(([, context]) => context.scheduledAt)).toEqual([0, 1, 2, 3].map(n => new Date(start + n * 900000).toISOString()));
    expect(pendingRuns(scheduleJob(s.drive.data, fn), start + 3 * 900000)).toBe(0);
    expect(s.drive.data.count).toBe(4);
  });
  it('lets only one of two phones claim an occurrence', async () => {
    const s = setup();
    const other = setup();
    const second = new ScheduleRunner(s.state, other.journal, () => start, () => 'other-phone');
    const outcomes = await Promise.all([s.runner.runOne(fn, 'release', s.execute), second.runOne(fn, 'release', s.execute)]);
    expect(outcomes).toContain('completed');
    expect(s.execute).toHaveBeenCalledOnce(); expect(s.drive.data.count).toBe(1);
  });
  it('runs only the latest missed occurrence and does not replay older slots on restart', async () => {
    const latest = { ...fn, catchUp: 'latest' as const };
    const s = setup(start + 100 * 900000 + 1000);
    expect(await s.runner.inspect(latest)).toMatchObject({ due: 1, nextAt: start + 100 * 900000 });
    expect(await s.runner.runOne(latest, 'release', s.execute)).toBe('completed');
    expect(s.execute.mock.calls[0][1].scheduledAt).toBe(new Date(start + 100 * 900000).toISOString());
    expect(scheduleJob(s.drive.data, latest)).toMatchObject({ nextAt: start + 101 * 900000, completed: 1 });
    expect(await s.restart().runOne(latest, 'release', s.execute)).toBe('idle');
    s.time(start + 101 * 900000);
    expect(await s.runner.runOne(latest, 'release', s.execute)).toBe('completed');
    expect(s.drive.data.count).toBe(2);
  });
  it('does not bypass an unconfirmed latest run when a newer occurrence becomes due', async () => {
    const latest = { ...fn, catchUp: 'latest' as const };
    const s = setup(start + 3 * 900000);
    s.execute.mockRejectedValueOnce(new Error('failed'));
    await expect(s.runner.runOne(latest, 'release', s.execute)).rejects.toThrow('failed');
    s.time(start + 5 * 900000);
    expect(await s.restart().runOne(latest, 'release', s.execute)).toBe('blocked');
    expect(scheduleJob(s.drive.data, latest).nextAt).toBe(start);
    await s.runner.resolve(latest, 'retry', scheduleJob(s.drive.data, latest).pending!.attemptId);
    expect(await s.runner.runOne(latest, 'release', s.execute)).toBe('completed');
    expect(s.execute.mock.calls.map(([, context]) => context.scheduledAt)).toEqual([3, 5].map(n => new Date(start + n * 900000).toISOString()));
    expect(s.drive.data.count).toBe(1);
  });
  it('keeps all-mode blocked at the failed occurrence and refuses to skip it', async () => {
    const s = setup(start + 3 * 900000);
    s.execute.mockRejectedValueOnce(new Error('failed'));
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toThrow('failed');
    s.time(start + 4 * 900000);
    const attempt = scheduleJob(s.drive.data, fn).pending!;
    await expect(s.runner.resolve(fn, 'skip', attempt.attemptId)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    expect(await s.restart().runOne(fn, 'release', s.execute)).toBe('blocked');
    expect(s.execute).toHaveBeenCalledOnce(); expect(s.drive.data.count).toBe(0);
    await s.runner.resolve(fn, 'retry', attempt.attemptId);
    await s.runner.runOne(fn, 'release', s.execute);
    await s.runner.runOne(fn, 'release', s.execute);
    expect(s.execute.mock.calls.map(([, context]) => context.scheduledAt)).toEqual([0, 0, 1].map(n => new Date(start + n * 900000).toISOString()));
  });
  it.each([false, true])('does not replay a claim with a lost response (committed=%s)', async committed => {
    const s = setup(); const save = s.state.saveScheduled.bind(s.state);
    vi.spyOn(s.state, 'saveScheduled').mockImplementationOnce(async (data, revision) => { if (committed) await save(data, revision); throw new BranchError('UNCERTAIN_WRITE', 'lost'); });
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(await s.restart().runOne(fn, 'release', s.execute)).toBe('blocked');
    expect(s.execute).not.toHaveBeenCalled();
    expect(s.state.saveScheduled).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['all', false], ['all', true], ['latest', false], ['latest', true],
  ] as const)('uses readback after uncertain completion without replay (catchUp=%s, committed=%s)', async (catchUp, committed) => {
    const scheduled = catchUp === 'all' ? fn : { ...fn, catchUp };
    const s = setup(catchUp === 'all' ? start : start + 3 * 900000);
    const save = s.state.saveScheduled.bind(s.state); let writes = 0;
    vi.spyOn(s.state, 'saveScheduled').mockImplementation(async (data, revision) => {
      if (++writes === 2) { if (committed) await save(data, revision); throw new BranchError('UNCERTAIN_WRITE', 'lost'); }
      return save(data, revision);
    });
    await expect(s.runner.runOne(scheduled, 'release', s.execute)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(await s.restart().runOne(scheduled, 'release', s.execute)).toBe(committed ? 'idle' : 'blocked');
    expect(s.execute).toHaveBeenCalledOnce(); expect(writes).toBe(2);
    expect(s.drive.data.count).toBe(committed ? 1 : 0);
  });
  // An app save made while the function runs, as another phone or the open app would make it.
  const appEdit = (s: ReturnType<typeof setup>, patch: object) => async () => { const current = await s.state.read(); await s.state.save({ ...current.data as object, ...patch }, current.revision); };
  it('saves a function result next to an app edit of another field made during the run', async () => {
    const s = setup();
    s.execute.mockImplementation(async () => { await appEdit(s, { userEdit: 'keep' })(); return { count: 9 }; });
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('completed');
    expect(s.drive.data).toMatchObject({ userEdit: 'keep', count: 9 });
    expect(scheduleJob(s.drive.data, fn)).toMatchObject({ completed: 1, pending: null, nextAt: start + 900000 });
    expect(scheduleJob(s.drive.data, fn).history).toHaveLength(1);
    // The function ran once; only its save was repeated on the newer data.
    expect(s.execute).toHaveBeenCalledOnce(); expect(s.intents.size).toBe(0);
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('idle');
  });
  it('keeps the attempt for review when the app changed the same field during the run', async () => {
    const s = setup();
    s.execute.mockImplementation(async () => { await appEdit(s, { count: 5, userEdit: 'keep' })(); return { count: 9 }; });
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(s.drive.data).toMatchObject({ userEdit: 'keep', count: 5 });
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('blocked');
    expect(s.execute).toHaveBeenCalledOnce();
  });
  it('saves on the newer data at most twice more, then leaves the attempt for review', async () => {
    for (const [edits, outcome] of [[2, 'completed'], [3, 'rejected']] as const) {
      const s = setup(); const save = s.state.saveScheduled.bind(s.state); let writes = 0;
      // Every completion save up to `edits` loses to another unrelated app edit.
      vi.spyOn(s.state, 'saveScheduled').mockImplementation(async (data, revision) => {
        if (++writes > 1 && writes - 1 <= edits) await appEdit(s, { [`edit${writes}`]: true })();
        return save(data, revision);
      });
      const run = s.runner.runOne(fn, 'release', s.execute);
      if (outcome === 'completed') expect(await run).toBe('completed'); else await expect(run).rejects.toMatchObject({ code: 'CONFLICT' });
      // One claim, then the first save and at most two more, whether or not the last one lands.
      expect(writes).toBe(4);
      expect(s.drive.data.count).toBe(outcome === 'completed' ? 1 : 0);
      expect(s.execute).toHaveBeenCalledOnce();
      expect(await s.runner.runOne(fn, 'release', s.execute)).toBe(outcome === 'completed' ? 'idle' : 'blocked');
    }
  });
  it('never repeats a save that Google did not confirm, even when the data moved on', async () => {
    const s = setup(); const save = s.state.saveScheduled.bind(s.state); let writes = 0;
    vi.spyOn(s.state, 'saveScheduled').mockImplementation(async (data, revision) => {
      if (++writes === 2) { await appEdit(s, { userEdit: 'keep' })(); throw new BranchError('UNCERTAIN_WRITE', 'lost'); }
      return save(data, revision);
    });
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(writes).toBe(2); expect(s.drive.data.count).toBe(0);
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('blocked');
  });
  it('merges a result into sectioned shared state without touching the other writer’s fields', async () => {
    const drive = new SectionedDrive(), file = drive.add('State', 'application/vnd.google-apps.document');
    const state = new SectionedState(drive.client, file.id, 'app'); await state.initialize({ count: 0, list: ['milk'] });
    const app = new SectionedState(drive.client, file.id, 'app');
    const runner = new ScheduleRunner(state, setup().journal, () => start, () => 'attempt-1');
    const execute = vi.fn(async (_fn: ScheduledFunction, context: { data: Record<string, unknown> }) => {
      const seen = await app.read(); await app.save({ ...seen.data as object, list: ['milk', 'bread'] }, seen.revision);
      return { count: Number(context.data.count) + 1 };
    });
    expect(await runner.runOne(fn, 'release', execute)).toBe('completed');
    const saved = (await app.read()).data as Record<string, unknown>;
    expect(saved).toMatchObject({ count: 1, list: ['milk', 'bread'] });
    expect(scheduleJob(saved as never, fn)).toMatchObject({ completed: 1, pending: null });
    expect(execute).toHaveBeenCalledOnce();
  });
  it('requires explicit review after two minutes and rejects stale review actions', async () => {
    const s = setup(); s.execute.mockRejectedValueOnce(new Error('bad'));
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toThrow('bad');
    const attempt = scheduleJob(s.drive.data, fn).pending!;
    await expect(s.runner.resolve(fn, 'retry', attempt.attemptId)).rejects.toMatchObject({ code: 'BUSY' });
    s.time(start + 120000);
    await s.runner.resolve(fn, 'retry', attempt.attemptId);
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('completed');
    expect(s.drive.data.count).toBe(1);
    await expect(s.runner.resolve(fn, 'skip', attempt.attemptId)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(scheduleJob(s.drive.data, fn).history.map(h => h.status)).toEqual(['cancelled', 'completed']);
  });
  it('can explicitly skip an unconfirmed attempt without changing app fields', async () => {
    const latest = { ...fn, catchUp: 'latest' as const };
    const s = setup(start + 3 * 900000); s.execute.mockRejectedValueOnce(new Error('bad'));
    await expect(s.runner.runOne(latest, 'release', s.execute)).rejects.toThrow();
    s.time(start + 3 * 900000 + 120000);
    await s.runner.resolve(latest, 'skip', scheduleJob(s.drive.data, latest).pending!.attemptId);
    expect(s.drive.data.count).toBe(0);
    expect(scheduleJob(s.drive.data, latest)).toMatchObject({ nextAt: start + 4 * 900000, completed: 0, pending: null });
  });
  it('recovers the original phone journal after another client cancels its stale claim', async () => {
    const s = setup(); s.execute.mockRejectedValueOnce(new Error('interrupted'));
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toThrow('interrupted');
    const attempt = scheduleJob(s.drive.data, fn).pending!;
    s.time(start + 120000);
    const reviewer = new ScheduleRunner(s.state, setup().journal, () => start + 120000);
    await reviewer.resolve(fn, 'retry', attempt.attemptId);
    expect(s.intents.get(fn.id)?.attemptId).toBe(attempt.attemptId);
    expect(await s.restart().runOne(fn, 'release', s.execute)).toBe('completed');
    expect(s.drive.data.count).toBe(1);
    expect(s.intents.size).toBe(0);
    expect(scheduleJob(s.drive.data, fn).history.map(h => h.status)).toEqual(['cancelled', 'completed']);
  });
  it('rejects a late worker completion after recovery invalidates its claim', async () => {
    const s = setup();
    let finish!: (value: { count: number }) => void;
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    s.execute.mockImplementationOnce(async () => { started(); return new Promise(resolve => { finish = resolve; }); });
    const work = s.runner.runOne(fn, 'release', s.execute);
    const rejected = expect(work).rejects.toMatchObject({ code: 'CONFLICT' });
    await running;
    s.time(start + 120000);
    const reviewer = new ScheduleRunner(s.state, setup().journal, () => start + 120000);
    await reviewer.resolve(fn, 'retry', scheduleJob(s.drive.data, fn).pending!.attemptId);
    finish({ count: 99 }); await rejected;
    expect(s.drive.data.count).toBe(0);
    expect(await s.runner.runOne(fn, 'release', s.execute)).toBe('completed');
    expect(s.drive.data.count).toBe(1);
  });
  it('preserves schedule history on ordinary app saves and refuses forged history', async () => {
    const s = setup();
    const initial = await s.state.read();
    await expect(s.state.save({ [SCHEDULE_KEY]: {} }, initial.revision)).rejects.toMatchObject({ code: 'INVALID_DATA' });
    await s.runner.runOne(fn, 'release', s.execute);
    const saved = await s.state.read(); const ledger = s.drive.data[SCHEDULE_KEY];
    await s.state.save({ count: 2, [SCHEDULE_KEY]: {} }, saved.revision);
    expect(s.drive.data[SCHEDULE_KEY]).toEqual(ledger);
  });
  it('refuses invalid output and never resets malformed history', async () => {
    const s = setup(); s.execute.mockResolvedValue({ [SCHEDULE_KEY]: {} } as any);
    await expect(s.runner.runOne(fn, 'release', s.execute)).rejects.toMatchObject({ code: 'INVALID_RESULT' });
    expect(s.drive.data.count).toBe(0);
    s.drive.data[SCHEDULE_KEY] = { invalid: true };
    await expect(s.runner.inspect(fn)).rejects.toMatchObject({ code: 'INVALID_DATA' });
  });
  it('bounds history while retaining a cursor that prevents old occurrences replaying', async () => {
    const s = setup(start + 54 * 900000);
    for (let i = 0; i < 55; i++) await s.runner.runOne(fn, 'release', s.execute);
    const job = scheduleJob(s.drive.data, fn);
    expect(job.history).toHaveLength(50); expect(job.completed).toBe(55);
    expect(await s.restart().runOne(fn, 'new-release', s.execute)).toBe('idle');
    expect(() => scheduleJob(s.drive.data, { ...fn, everyMinutes: 30 })).toThrow('new schedule ID');
  });
  it('does no work when the host is backgrounded', async () => {
    const s = setup(); expect(await s.runner.runOne(fn, 'release', s.execute, () => false)).toBe('idle');
    expect(s.execute).not.toHaveBeenCalled(); expect(s.intents.size).toBe(0);
    expect(s.drive.calls.every(call => call.method === 'GET')).toBe(true);
  });
  it('keeps the function worker isolated from Google and the app bridge', () => {
    const html = scheduledFunctionHtml(fn, { data: {}, scheduledAt: fn.startsAt, now: fn.startsAt, runId: 'test' }, 'channel');
    expect(html).toContain("connect-src 'none'"); expect(html).toContain('new Worker');
    expect(html).not.toContain('window.app=');
  });
  it('allows only current release origins with matching approved purposes', () => {
    const context = { data: {}, scheduledAt: fn.startsAt, now: fn.startsAt, runId: 'test' };
    const connections = [
      { origin: 'https://api.example.com', reason: 'Read forecasts' },
      { origin: 'https://denied.example.com', reason: 'Read maps' },
      { origin: 'https://changed.example.com', reason: 'New purpose' },
      { origin: 'https://new.example.com', reason: 'New service' },
    ];
    const decisions = [
      { ...connections[0], allowed: true },
      { ...connections[1], allowed: false },
      { origin: connections[2].origin, reason: 'Old purpose', allowed: true },
      { origin: 'https://removed.example.com', reason: 'Old service', allowed: true },
    ];
    const html = scheduledFunctionHtml(fn, context, 'channel', connections, decisions);
    expect(html).toContain('connect-src https://api.example.com;');
    for (const host of ['denied', 'changed', 'new', 'removed']) expect(html).not.toContain(`https://${host}.example.com`);
    expect(html).toContain("img-src 'none'; frame-src 'none'");
    expect(html).not.toContain('window.app=');
    expect(scheduledFunctionHtml(fn, context, 'channel', connections, [{ ...connections[0], allowed: false }])).toContain("connect-src 'none'");
    expect(scheduledFunctionHtml(fn, context, 'channel', [], decisions)).toContain("connect-src 'none'");
  });
});
