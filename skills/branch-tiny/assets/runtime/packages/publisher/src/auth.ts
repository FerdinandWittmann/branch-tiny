import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { AsyncEntry } from '@napi-rs/keyring';
import open from 'open';
import { DRIVE_SCOPE, BranchError, TokenSource, idSchema } from '@branch/core';

type Credentials = { format: 2; refreshToken: string; clientId: string; clientSecret?: string; scopes: string[] };
function selectedFileScopes(scope: string | undefined, verified?: string[]) {
  const scopes = scope === undefined ? verified ?? [] : scope.split(' ').filter(Boolean);
  if (scopes.length !== 1 || scopes[0] !== DRIVE_SCOPE) throw new BranchError('DRIVE_PERMISSION_REQUIRED', 'Reconnect the publisher with selected-file access only. Previously broad Drive sessions are not reused.');
  return scopes;
}
export class DesktopAuth implements TokenSource {
  private accessToken = '';
  private expiresAt = 0;
  private pending: Promise<string> | undefined;
  private entry: AsyncEntry;
  constructor(private clientId: string, profile = 'default', private clientSecret = process.env.BRANCH_DESKTOP_CLIENT_SECRET ?? process.env.SKILL_DESKTOP_CLIENT_SECRET ?? process.env.POCKET_DESKTOP_CLIENT_SECRET) {
    if (!clientId?.endsWith('.apps.googleusercontent.com')) throw new BranchError('SETUP_REQUIRED', 'Set BRANCH_DESKTOP_CLIENT_ID to the Desktop OAuth client ID. See docs/SETUP.md.');
    this.entry = new AsyncEntry('branch-drive-file-v2', `${clientId}:${profile}`);
  }
  async login(pick = false, ids: string[] = [], folders = false) {
    ids.forEach(id => idSchema.parse(id));
    const verifier = randomBytes(48).toString('base64url');
    const state = randomBytes(32).toString('hex');
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not start the local OAuth callback.');
    const redirect = `http://127.0.0.1:${address.port}/oauth/callback`;
    const callback = new Promise<{ code: string; picked: string[] }>((resolve, reject) => {
      const timer = setTimeout(() => { server.close(); reject(new BranchError('AUTH_TIMEOUT', 'Sign-in timed out. Run the command again.')); }, 180000);
      server.on('request', (req, res) => {
        const url = new URL(req.url ?? '/', redirect);
        if (url.pathname !== '/oauth/callback') { res.writeHead(404).end(); return; }
        const incoming = Buffer.from(url.searchParams.get('state') ?? '');
        if (incoming.length !== state.length || !timingSafeEqual(incoming, Buffer.from(state))) { res.writeHead(400).end('Invalid sign-in state.'); return; }
        clearTimeout(timer);
        res.setHeader('Content-Type', 'text/plain');
        res.setHeader('Cache-Control', 'no-store');
        const code = url.searchParams.get('code');
        if (!code || url.searchParams.has('error')) { res.end('Sign-in cancelled. Return to your terminal.'); reject(new BranchError('AUTH_CANCELLED', 'Google sign-in was cancelled.')); }
        else { res.end('Connected. You can close this tab and return to Codex.'); resolve({ code, picked: (url.searchParams.get('picked_file_ids') ?? '').split(',').filter(Boolean) }); }
        server.close();
      });
    });
    const params = new URLSearchParams({ client_id: this.clientId, redirect_uri: redirect, response_type: 'code', scope: DRIVE_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    if (pick) { params.set('trigger_onepick', 'true'); params.set('allow_multiple', 'true'); if (folders) params.set('allow_folder_selection', 'true'); if (ids.length) params.set('file_ids', ids.join(',')); }
    console.log('Opening Google sign-in in your browser…');
    void open(`https://accounts.google.com/o/oauth2/v2/auth?${params}`).catch(() => console.error('Could not open the browser. Check your default browser and retry.'));
    const { code, picked } = await callback;
    const tokens = await this.exchange({ code, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code' });
    if (!tokens.refresh_token) throw new BranchError('AUTH_REQUIRED', 'Google did not issue offline access. Revoke the existing runner grant and reconnect.');
    const scopes = selectedFileScopes(tokens.scope);
    await this.entry.setPassword(JSON.stringify({ format: 2, refreshToken: tokens.refresh_token, clientId: this.clientId, clientSecret: this.clientSecret, scopes } satisfies Credentials));
    this.use(tokens); return picked;
  }
  private async exchange(fields: Record<string, string>, secret = this.clientSecret) {
    const body = new URLSearchParams({ client_id: this.clientId, ...fields, ...(secret ? { client_secret: secret } : {}) });
    const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(25000) });
    if (!response.ok) throw new BranchError('AUTH_REQUIRED', 'Google authorization failed or expired. Run branch auth again.');
    return await response.json() as { access_token: string; expires_in: number; refresh_token?: string; scope?: string };
  }
  private use(tokens: { access_token: string; expires_in: number }) { this.accessToken = tokens.access_token; this.expiresAt = Date.now() + (tokens.expires_in - 60) * 1000; }
  async get() {
    if (this.accessToken && Date.now() < this.expiresAt) return this.accessToken;
    if (this.pending) return this.pending;
    this.pending = this.refresh();
    try { return await this.pending; } finally { this.pending = undefined; }
  }
  private async refresh() {
    const stored = await this.entry.getPassword();
    if (!stored) { await this.login(); return this.accessToken; }
    const credentials = JSON.parse(stored) as Credentials;
    if (credentials.format !== 2 || credentials.clientId !== this.clientId) throw new BranchError('DRIVE_PERMISSION_REQUIRED', 'Reconnect this publisher using selected-file access.');
    selectedFileScopes(undefined, credentials.scopes);
    const tokens = await this.exchange({ refresh_token: credentials.refreshToken, grant_type: 'refresh_token' }, credentials.clientSecret);
    selectedFileScopes(tokens.scope, credentials.scopes);
    this.use(tokens); return this.accessToken;
  }
  async invalidate() { this.accessToken = ''; this.expiresAt = 0; }
  async logout() { await this.entry.deleteCredential(); await this.invalidate(); }
}
