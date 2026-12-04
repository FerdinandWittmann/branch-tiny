import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transform } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

class Element {
  value = '';
  textContent = '';
  className = '';
  disabled = false;
  hidden = false;
  children: Element[] = [];
  onclick?: () => unknown;
  private listeners = new Map<string, (event: { preventDefault(): void }) => void>();
  replaceChildren() { this.children = []; }
  append(...children: Element[]) { this.children.push(...children); }
  setAttribute() {}
  addEventListener(type: string, listener: (event: { preventDefault(): void }) => void) { this.listeners.set(type, listener); }
  trigger(type: string) { this.listeners.get(type)?.({ preventDefault() {} }); }
}

// A stand-in for the runner SDK: update() returns the changed view at once and
// the test decides later whether Branch confirms it or restores the saved state.
async function setup() {
  const elements = Object.fromEntries(['status', 'title', 'add', 'recover', 'items', 'form'].map(id => [id, new Element()]));
  let receive!: (state: unknown) => void;
  const saved = { data: { items: [{ id: 'one', title: 'Milk', done: false }], keep: true }, revision: 'r1', pending: 0 };
  let view: any = saved;
  const read = vi.fn(async () => view);
  const update = vi.fn(async (change: (data: any) => any) => { view = { data: change(view.data), revision: view.revision, pending: view.pending + 1 }; return view; });
  const dirty = vi.fn().mockResolvedValue(true);
  const source = await readFile(new URL('../templates/app/src/main.ts', import.meta.url), 'utf8');
  const built = await transform(source.replace("import './style.css';", ''), { loader: 'ts', format: 'iife' });
  runInNewContext(built.code, {
    document: { querySelector: (selector: string) => elements[selector.slice(1)], createElement: () => new Element() },
    window: { app: { state: { read, update, subscribe: (listener: typeof receive) => { receive = listener; } }, lifecycle: { setDirty: dirty } } },
  });
  await vi.waitFor(() => expect(elements.status.textContent).toContain('Up to date'));
  const checkbox = () => elements.items.children[0].children[0];
  return { elements, update, dirty, saved, checkbox, current: () => view, receive: (state: any) => { view = state; receive(state); } };
}

describe('starter app optimistic saves', () => {
  it('shows a change at once, keeps every control usable while it saves, and preserves unrelated fields', async () => {
    const s = await setup();
    await s.checkbox().onclick?.();
    expect(s.checkbox().className).toBe('check done');
    expect(s.elements.status.textContent).toBe('Saving…');
    expect(s.elements.add.disabled).toBe(false); expect(s.checkbox().disabled).toBe(false);
    expect(s.current().data).toEqual({ items: [{ id: 'one', title: 'Milk', done: true }], keep: true });
    // A second tap during the save is accepted, not ignored.
    await s.checkbox().onclick?.();
    expect(s.update).toHaveBeenCalledTimes(2); expect(s.checkbox().className).toBe('check');
    s.receive({ ...s.current(), revision: 'r2', pending: 0 });
    expect(s.elements.status.textContent).toContain('Up to date');
    // The app sets no dirty marker itself; the SDK keeps the app open while changes wait.
    expect(s.dirty).not.toHaveBeenCalled(); expect(s.elements.recover.hidden).toBe(true);
  });

  it('returns to the last saved state when Branch reports that saving failed, and accepts the next edit', async () => {
    const s = await setup();
    await s.checkbox().onclick?.();
    expect(s.checkbox().className).toBe('check done');
    s.receive(s.saved);
    expect(s.checkbox().className).toBe('check');
    expect(s.elements.status.textContent).toContain('Up to date');
    expect(s.elements.add.disabled).toBe(false); expect(s.elements.recover.hidden).toBe(true);
    await s.checkbox().onclick?.();
    expect(s.update).toHaveBeenCalledTimes(2); expect(s.checkbox().className).toBe('check done');
  });

  it('adds an item and clears the field without waiting for the save', async () => {
    const s = await setup();
    s.elements.title.value = '  Bread ';
    s.elements.form.trigger('submit');
    expect(s.elements.title.value).toBe('');
    await vi.waitFor(() => expect(s.elements.items.children).toHaveLength(2));
    expect(s.current().data.items[1]).toMatchObject({ title: 'Bread', done: false });
    expect(s.current().data.keep).toBe(true);
  });
});
