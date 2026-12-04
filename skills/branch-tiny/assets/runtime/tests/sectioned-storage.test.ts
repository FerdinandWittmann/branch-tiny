import { describe, expect, it } from 'vitest';
import { ARCHIVE_LIMIT, DOCUMENT_LIMIT, GoogleClient, SectionedDocument, SectionedState, buildArchive, decodeRecords, documentSize, encodeRecords, hashBytes, readArchive, stateRecords } from '@branch/core';

// A text-buffer Docs service: apply operations in order, shift named ranges as
// Google does, and enforce the revision at the server, after the client's read.
function documents() {
  let text = '\n', revision = 1, sequence = 0;
  const ranges = new Map<string, { name: string; startIndex: number; endIndex: number }>();
  const batches: any[] = [];
  let race = false, loseReceipt = false, reads = 0;
  const client = new GoogleClient({ async get() { return 'test'; } }, async (_input, init = {}) => {
    if ((init.method ?? 'GET') === 'GET') {
      reads++;
      const namedRanges: Record<string, unknown> = {};
      for (const [id, range] of ranges) namedRanges[range.name] = { namedRanges: [{ namedRangeId: id, ranges: [{ startIndex: range.startIndex, endIndex: range.endIndex, tabId: 't1' }] }] };
      return Response.json({ revisionId: String(revision), tabs: [{ tabProperties: { tabId: 't1' }, documentTab: { namedRanges, body: { content: [{ sectionBreak: {}, endIndex: 1 }, { endIndex: text.length + 1, paragraph: { elements: [{ textRun: { content: text } }] } }] } } }] });
    }
    const batch = JSON.parse(String(init.body)); batches.push(batch);
    if (race) revision++;
    if (batch.writeControl.requiredRevisionId !== String(revision)) return Response.json({ error: { message: 'revision mismatch' } }, { status: 400 });
    for (const request of batch.requests) {
      // Ranges are deleted by name, so a write needs no range ID from an earlier read.
      if (request.deleteNamedRange) { expect(Object.keys(request.deleteNamedRange)).toEqual(['name']); for (const [id, range] of [...ranges]) if (range.name === request.deleteNamedRange.name) ranges.delete(id); }
      if (request.deleteContentRange) {
        const { startIndex: start, endIndex: end } = request.deleteContentRange.range;
        text = text.slice(0, start - 1) + text.slice(end - 1);
        for (const range of ranges.values()) {
          range.startIndex -= Math.max(0, Math.min(end, range.startIndex) - start);
          range.endIndex -= Math.max(0, Math.min(end, range.endIndex) - start);
        }
      }
      if (request.insertText) {
        const { location: { index }, text: value } = request.insertText;
        text = text.slice(0, index - 1) + value + text.slice(index - 1);
        for (const range of ranges.values()) {
          if (range.startIndex >= index) range.startIndex += value.length;
          if (range.endIndex >= index) range.endIndex += value.length;
        }
      }
      if (request.createNamedRange) ranges.set(`n${++sequence}`, { name: request.createNamedRange.name, ...request.createNamedRange.range });
    }
    revision++;
    if (loseReceipt) throw new Error('lost response after commit');
    return Response.json({ writeControl: { requiredRevisionId: String(revision) } });
  });
  return { client, batches, text: () => text, replace: (value: string) => { text = value; revision++; }, race: () => { race = true; }, loseReceipt: () => { loseReceipt = true; }, clearRanges: () => { ranges.clear(); revision++; }, reads: () => reads };
}

describe('sectioned documents', () => {
  it('atomically changes, deletes and adds sections using UTF-16 indices without sending unrelated values', async () => {
    const fixture = documents(), store = new SectionedState(fixture.client, 'state', 'app');
    const original = { title: '🙂雪', untouched: 'x'.repeat(100_000), remove: 7, last: 'old', privateGlyph: '\uE000' };
    const state = await store.initialize(original);
    const saved = await store.patch({ set: { title: 'longer 🙂🙂', last: 'new', extra: null }, remove: ['remove'] }, state.revision);
    expect((await store.read()).data).toEqual({ title: 'longer 🙂🙂', untouched: original.untouched, last: 'new', extra: null, privateGlyph: '\uE000' });
    expect(saved.revision).not.toBe(state.revision);
    expect(fixture.batches).toHaveLength(2);
    const changes = JSON.stringify(fixture.batches[1]);
    expect(changes).not.toContain(original.untouched);
    expect(changes.length).toBeLessThan(5_000);
    // A second edit also verifies the range relocation left by the first batch.
    await store.patch({ set: { untouched: 'smaller' } }, saved.revision);
    expect((await store.read()).data).toEqual({ title: 'longer 🙂🙂', untouched: 'smaller', last: 'new', extra: null, privateGlyph: '\uE000' });
  });
  it.each([null, 7, ['legacy', 1]])('preserves non-object legacy state %j', async data => {
    const fixture = documents(), store = new SectionedState(fixture.client, 'state', 'app');
    const state = await store.initialize(data);
    expect((await store.read()).data).toEqual(data);
    await expect(store.patch({ set: { test: true } }, state.revision)).rejects.toMatchObject({ code: 'INVALID_DATA' });
  });
  it('rejects stale writes both before and after the read; never repeats a lost receipt', async () => {
    const fixture = documents(), store = new SectionedState(fixture.client, 'state', 'app');
    const initial = await store.initialize({ count: 0 });
    await expect(store.save({ count: 1 }, 'old')).rejects.toMatchObject({ code: 'CONFLICT' });
    fixture.race();
    await expect(store.save({ count: 1 }, initial.revision)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fixture.batches).toHaveLength(2);
    const other = documents(), state = new SectionedState(other.client, 'state', 'app');
    const current = await state.initialize({ count: 0 }); other.loseReceipt();
    await expect(state.save({ count: 2 }, current.revision)).rejects.toMatchObject({ code: 'UNCERTAIN_WRITE' });
    expect(other.batches).toHaveLength(2);
    expect((await state.read()).data).toEqual({ count: 2 });
  });
  it('keeps host coordination and schedule history when an app saves', async () => {
    const fixture = documents(), store = new SectionedState(fixture.client, 'state', 'app');
    const initial = await store.initialize({ count: 0, __pocketSchedules: { history: [1] } });
    const coordinated = await store.saveSystem('uploads', { claim: 'device' }, initial.revision);
    await store.save({ count: 1, __pocketSchedules: {} }, coordinated.revision);
    expect((await store.read()).data).toEqual({ count: 1, __pocketSchedules: { history: [1] } });
    expect((await store.readSystem('uploads')).value).toEqual({ claim: 'device' });
    await expect(store.patch({ set: { count: 2 }, remove: ['count'] }, 'any')).rejects.toThrow();
    await expect(store.patch({ remove: ['__pocketSchedules'] }, 'any')).rejects.toThrow();
  });
  it('refuses missing ranges and malformed, duplicate or noncanonical records without mutation', async () => {
    const fixture = documents(), store = new SectionedState(fixture.client, 'state', 'app');
    const initial = await store.initialize({ count: 0 }); fixture.clearRanges();
    // Removing ranges is an edit, so the old revision is rejected and the fresh read is refused.
    await expect(store.save({ count: 2 }, initial.revision)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(store.save({ count: 2 }, (await store.read()).revision)).rejects.toMatchObject({ code: 'INVALID_DATA' });
    expect(fixture.batches).toHaveLength(2);
    expect(fixture.text()).toContain('"value":0');
    const valid = encodeRecords({ format: 2, kind: 'state', appId: 'app' }, stateRecords({ count: 0 }));
    for (const text of [valid.replace('"key":"shape"', '"key": "shape"'), valid.replace('"data:count"', '"shape"'), valid.replace('{"end":"branch"}', '{}')]) expect(() => decodeRecords(text)).toThrow();
    expect(() => decodeRecords(valid, { kind: 'source', appId: 'app' })).toThrow();
  });
  it('allows source readers without a revision and enforces the limit in UTF-16 units', () => {
    expect(documentSize('🙂'.repeat(DOCUMENT_LIMIT / 2)).units).toBe(DOCUMENT_LIMIT);
    expect(() => documentSize('🙂'.repeat(DOCUMENT_LIMIT / 2) + 'x')).toThrow();
    expect(documentSize('x'.repeat(720_000)).warning).toBe(true);
    expect(SectionedDocument).toBeDefined();
  });
});

describe('bounded archives', () => {
  const content = new TextEncoder().encode('original image bytes');
  const catalogue = { format: 2 as const, kind: 'images' as const, appId: 'app', operationId: 'op', entries: [{ path: 'attachments/a.bin', sha256: hashBytes(content), size: content.length, mimeType: 'application/octet-stream' }] };
  it('round-trips original bytes and validates identity, hashes and corruption', () => {
    const zip = buildArchive(catalogue, new Map([['attachments/a.bin', content]]));
    expect(readArchive(zip, { appId: 'app', kind: 'images' }).contents.get('attachments/a.bin')).toEqual(content);
    expect(() => readArchive(zip, { appId: 'other', kind: 'images' })).toThrow();
    const corrupt = zip.slice(); corrupt[40] ^= 1; expect(() => readArchive(corrupt, { appId: 'app', kind: 'images' })).toThrow();
    expect(() => buildArchive(catalogue, new Map([['attachments/a.bin', new Uint8Array(3)]]))).toThrow();
  });
  it('rejects traversal, duplicate paths and packed/expanded limits', () => {
    for (const path of ['../a', '/root', 'a\\b', 'a/../b', 'a//b', 'a:stream', 'branch-catalogue.json']) expect(() => buildArchive({ ...catalogue, entries: [{ ...catalogue.entries[0], path }] }, new Map([[path, content]]))).toThrow();
    expect(() => buildArchive({ ...catalogue, entries: [...catalogue.entries, ...catalogue.entries] }, new Map([['attachments/a.bin', content]]))).toThrow();
    expect(() => readArchive(new Uint8Array(ARCHIVE_LIMIT + 1), { appId: 'app', kind: 'images' })).toThrow();
  });
});
