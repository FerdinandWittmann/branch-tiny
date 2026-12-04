interface BranchState { data: any; revision: string }
// The view an app displays. pending counts changes that are shown but not saved yet.
interface BranchView extends BranchState { pending: number }
interface Window {
  app: {
    functions: { call<T = unknown>(id: string, input?: unknown): Promise<T> };
    state: { read(): Promise<BranchView>; update(change: (data: any) => any): Promise<BranchView>; saved(): Promise<BranchView>; save(data: unknown, revision: string): Promise<BranchState>; patch(patch: { set?: Record<string, unknown>; remove?: string[] }, revision: string): Promise<BranchState>; subscribe(listener: (state: BranchView) => void): () => void };
    files: { list(): Promise<{ id: string; name: string }[]>; read(id: string): Promise<{ name: string; mimeType: string; base64: string }>; write(file: { name: string; mimeType: string; base64: string }, options?: { preserveOriginal?: boolean }): Promise<{ id: string; name: string }>; writeMany(files: { name: string; mimeType: string; base64: string }[], options?: { preserveOriginal?: boolean }): Promise<{ id: string; name: string }[]> };
    session(): Promise<{ email: string; name: string; isOwner: boolean; appId: string; access?: 'read-only' | 'viewing' }>;
    lifecycle: { setDirty(value: boolean): Promise<void> };
  };
}
