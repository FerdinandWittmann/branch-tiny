import { z } from 'zod';
import { BranchError, byteLength } from './model';
import { Connection, ConnectionDecision, approvedConnections } from './connections';
import { fromBase64, toBase64 } from './archives';

export const FUNCTION_HTTP_LIMIT = 1024 * 1024;
const base64 = z.string().max(Math.ceil(FUNCTION_HTTP_LIMIT / 3) * 4).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export const functionHttpRequestSchema = z.object({
  id: z.string().regex(/^[0-9]{1,6}$/), url: z.string().max(8192),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  headers: z.array(z.tuple([z.string().max(256), z.string().max(8192)])).max(64),
  body: base64.nullable(), redirect: z.enum(['follow', 'error', 'manual']),
}).strict();
export type FunctionHttpRequest = z.infer<typeof functionHttpRequestSchema>;
export type FunctionHttpResult = { status: number; statusText: string; headers: [string, string][]; body: string; url: string; redirected: boolean };
// Only inject a transport that really disables automatic redirects and cookie handling.
export type FunctionHttpTransport = (url: string, init: { method: string; headers: [string, string][]; body?: Uint8Array; redirect: 'manual'; credentials: 'omit'; signal: AbortSignal }) => Promise<Pick<Response, 'status' | 'statusText' | 'headers' | 'body' | 'url' | 'redirected'>>;
const forbiddenHeader = /^(?:cookie2?|set-cookie2?|host|origin|referer|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|expect|accept-encoding|proxy-.*|sec-.*)$/i;
const redirectStatus = new Set([301, 302, 303, 307, 308]);

export function createFunctionNetwork(connections: Connection[], decisions: ConnectionDecision[], transport: FunctionHttpTransport) {
  const allowed = new Set(approvedConnections(connections, decisions));
  const pending = new Map<string, AbortController>();
  const used = new Set<string>();
  let closed = false;
  function approvedUrl(raw: string, base?: string) {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || url.username || url.password || !allowed.has(url.origin)) {
      throw new BranchError('CONNECTION_DENIED', 'This function request needs a declared and approved HTTPS connection.');
    }
    url.hash = ''; return url.href;
  }
  async function request(raw: unknown): Promise<FunctionHttpResult> {
    const input = functionHttpRequestSchema.parse(raw);
    if (closed) throw new BranchError('FUNCTION_FAILED', 'The function has ended.');
    if (used.has(input.id) || used.size >= 32 || pending.size >= 4) throw new BranchError('BUSY', 'Function request limit reached.');
    let url = approvedUrl(input.url), method: string = input.method;
    let headers = input.headers.map(([name, value]): [string, string] => {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value) || forbiddenHeader.test(name)) throw new BranchError('INVALID_REQUEST', 'This HTTP header is not available to functions.');
      return [name.toLowerCase(), value];
    });
    if (byteLength(JSON.stringify(headers)) > 32 * 1024) throw new BranchError('TOO_LARGE', 'Function HTTP headers must fit within 32 KiB.');
    let body = input.body === null ? undefined : fromBase64(input.body);
    if (body && (body.length > FUNCTION_HTTP_LIMIT || method === 'GET' || method === 'HEAD')) throw new BranchError('INVALID_REQUEST', 'Invalid function request body.');
    used.add(input.id);
    const controller = new AbortController(); pending.set(input.id, controller);
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      for (let hop = 0; ; hop++) {
        if (closed || controller.signal.aborted) throw new BranchError('FUNCTION_FAILED', 'Function request was canceled.');
        const response = await transport(url, { method, headers, body, credentials: 'omit', redirect: 'manual', signal: controller.signal });
        // Fail closed if a transport unexpectedly followed a redirect.
        if (response.redirected || (response.url && new URL(response.url).href !== url)) {
          await response.body?.cancel(); throw new BranchError('INVALID_RESPONSE', 'Unexpected native redirect.');
        }
        const location = response.headers.get('location');
        if (redirectStatus.has(response.status) && location) {
          if (input.redirect !== 'manual') {
            await response.body?.cancel();
            if (input.redirect === 'error') throw new BranchError('CONNECTION_DENIED', 'Function redirects are disabled for this request.');
            if (hop >= 5) throw new BranchError('INVALID_RESPONSE', 'Too many function redirects.');
            const next = approvedUrl(location, url); // Validate before sending any hop.
            if (new URL(next).origin !== new URL(url).origin) {
              // Never forward caller authorization/API-key headers to another origin.
              headers = headers.filter(([name]) => ['accept', 'accept-language', 'content-type'].includes(name));
            }
            if ((response.status === 303 && method !== 'HEAD') || ([301, 302].includes(response.status) && method === 'POST')) {
              method = 'GET'; body = undefined; headers = headers.filter(([name]) => !name.startsWith('content-'));
            }
            url = next; continue;
          }
        }
        const declaredSize = Number(response.headers.get('content-length'));
        if (declaredSize > FUNCTION_HTTP_LIMIT) { await response.body?.cancel(); throw new BranchError('TOO_LARGE', 'Function HTTP response exceeds 1 MiB.'); }
        const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
        let size = 0;
        if (reader) {
          try {
            while (true) {
              const { done, value } = await reader.read(); if (done) break;
              size += value.length;
              if (size > FUNCTION_HTTP_LIMIT) { await reader.cancel(); throw new BranchError('TOO_LARGE', 'Function HTTP response exceeds 1 MiB.'); }
              chunks.push(value);
            }
          } finally { reader.releaseLock(); }
        }
        if (closed || controller.signal.aborted) throw new BranchError('FUNCTION_FAILED', 'Function request was canceled.');
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        const responseHeaders: [string, string][] = [];
        response.headers.forEach((value, name) => { if (!/^set-cookie2?$/i.test(name)) responseHeaders.push([name, value]); });
        if (byteLength(JSON.stringify(responseHeaders)) > 32 * 1024) throw new BranchError('TOO_LARGE', 'Function response headers exceed 32 KiB.');
        return { status: response.status, statusText: response.statusText, headers: responseHeaders, body: toBase64(bytes), url, redirected: hop > 0 };
      }
    } finally { clearTimeout(timer); controller.abort(); pending.delete(input.id); }
  }
  return {
    request,
    cancel(id: string) { pending.get(id)?.abort(); },
    close() { closed = true; for (const controller of pending.values()) controller.abort(); pending.clear(); },
  };
}
