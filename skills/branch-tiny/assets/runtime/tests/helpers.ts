import { DriveFile, GoogleClient, Manifest, Workspace, DocumentState, ScheduleAttempt, ScheduleJournal, ScheduleRunner, FunctionExecutor } from '@branch/core';
import { vi } from 'vitest';
export function fixture(): Workspace {
  const manifest: Manifest = { format: 1, apiVersion: 1, appId: 'test-app', title: 'Test', rootId: 'root', dataFolderId: 'data', filesFolderId: 'files', releasesFolderId: 'releases', stateDocId: 'state', published: null };
  return { manifest, manifestFileId: 'manifest', isOwner: true };
}
export function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status }); }
export class FakeDrive {
  workspace = fixture();
  files = new Map<string, DriveFile & { parents: string[]; ownedByMe: boolean; content?: string }>();
  calls: { path: string; method: string; body?: unknown }[] = [];
  revision = 1;
  data: any = { count: 0 };
  mutateBeforeSave = false;
  failFileName = '';
  owner = true;
  client: GoogleClient;
  constructor() {
    const add = (id: string, parent: string, folder = true) => this.files.set(id, { id, name: id, parents: parent ? [parent] : [], ownedByMe: true, mimeType: folder ? 'application/vnd.google-apps.folder' : 'application/json' });
    add('root', ''); add('data', 'root'); add('files', 'data'); add('releases', 'root'); add('state', 'data', false); add('manifest', 'root', false);
    this.files.get('manifest')!.name = 'pocket.json'; this.files.get('manifest')!.content = JSON.stringify(this.workspace.manifest);
    this.client = new GoogleClient({ async get() { return 'fake-access-token'; } }, this.fetch);
  }
  fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input)); const method = init.method ?? 'GET'; const bodyText = String(init.body ?? '');
    let body: any; try { body = JSON.parse(bodyText); } catch { body = bodyText; }
    this.calls.push({ path: url.pathname, method, body });
    if (url.pathname.includes('/documents/')) {
      if (method === 'GET') {
        const content = JSON.stringify({ format: 1, data: this.data }) + '\n';
        return json({ revisionId: String(this.revision), tabs: [{ tabProperties: { tabId: 't1' }, documentTab: { body: { content: [{ sectionBreak: {}, endIndex: 1 }, { endIndex: content.length + 1, paragraph: { elements: [{ textRun: { content } }] } }] } } }] });
      }
      if (this.mutateBeforeSave) { this.revision++; this.data = { count: 999 }; }
      if (body.writeControl.requiredRevisionId !== String(this.revision)) return json({ error: { message: 'requiredRevisionId not current' } }, 400);
      this.data = JSON.parse(body.requests.find((r: any) => r.insertText).insertText.text).data; this.revision++;
      return json({ writeControl: { requiredRevisionId: String(this.revision) } });
    }
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const query = url.searchParams.get('q') ?? '';
      const parent = query.match(/^'([^']+)'/)?.[1]; const name = query.match(/name = '([^']+)'/)?.[1];
      return json({ files: [...this.files.values()].filter(f => f.parents.includes(parent!) && (!name || f.name === name)) });
    }
    if (url.pathname.endsWith('/files') && method === 'POST') {
      if (url.pathname.startsWith('/upload/')) {
        const parts = bodyText.split('\r\n\r\n'); const meta = JSON.parse(parts[1].split('\r\n--')[0]);
        if (meta.name === this.failFileName) return json({ error: {} }, 503);
        const id = 'f' + this.files.size; this.files.set(id, { ...meta, id, ownedByMe: true, content: parts.slice(2).join('\r\n\r\n').split('\r\n--')[0] }); return json({ id });
      }
      const id = 'f' + this.files.size; this.files.set(id, { ...body, id, ownedByMe: true }); return json({ id });
    }
    const id = url.pathname.split('/').at(-1)!;
    const file = this.files.get(id);
    if (!file) return json({ error: {} }, 404);
    if (method === 'PATCH') { file.content = bodyText; if (id === 'manifest') this.workspace.manifest = JSON.parse(bodyText); return json({ id }); }
    if (url.searchParams.has('alt')) return new Response(file.content);
    return json({ ...file, ownedByMe: id === 'root' ? this.owner : file.ownedByMe });
  };
}

export function scheduleHarness(now: number) {
  const drive = new FakeDrive();
  const state = new DocumentState(drive.client, 'state');
  const intents = new Map<string, ScheduleAttempt>();
  const journal: ScheduleJournal = {
    get: async id => intents.get(id) ?? null,
    set: async (id, value) => { intents.set(id, value); },
    clear: async id => { intents.delete(id); },
  };
  let clock = now, seq = 0;
  const restart = () => new ScheduleRunner(state, journal, () => clock, () => `attempt-${++seq}`);
  const execute = vi.fn<FunctionExecutor>(async (_fn, context) => ({ count: Number(context.data.count) + 1 }));
  return { drive, state, journal, intents, runner: restart(), restart, execute, time: (value: number) => { clock = value; } };
}
