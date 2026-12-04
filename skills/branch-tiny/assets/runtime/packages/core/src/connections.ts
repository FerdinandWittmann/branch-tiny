import { z } from 'zod';

// Exact HTTPS origins only. The restricted alphabet is also safe in a CSP attribute.
export const connectionOriginSchema = z.string().max(280).refine(value => {
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.origin === value && url.hostname.length <= 253 && url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch { return false; }
}, 'Use an exact HTTPS origin, such as https://api.example.com (no path, wildcard, or trailing slash).');
export const connectionSchema = z.object({ origin: connectionOriginSchema, reason: z.string().trim().min(1).max(240) }).strict();
export const connectionsSchema = z.array(connectionSchema).max(32).refine(items => new Set(items.map(item => item.origin)).size === items.length, 'Connection origins must be unique');
export type Connection = z.infer<typeof connectionSchema>;
export const connectionDecisionsSchema = z.array(connectionSchema.extend({ allowed: z.boolean() }).strict()).max(128)
  .refine(items => new Set(items.map(item => item.origin)).size === items.length, 'Connection decisions must be unique');
export type ConnectionDecision = z.infer<typeof connectionDecisionsSchema>[number];
export function unreviewedConnections(requested: Connection[], decisions: ConnectionDecision[]) {
  return requested.filter(item => !decisions.some(d => d.origin === item.origin && d.reason === item.reason));
}
export function approvedConnections(requested: Connection[], decisions: ConnectionDecision[]) {
  return requested.filter(item => decisions.some(d => d.origin === item.origin && d.reason === item.reason && d.allowed)).map(item => item.origin);
}
export function mergeConnectionDecisions(previous: ConnectionDecision[], reviewed: ConnectionDecision[]) {
  return connectionDecisionsSchema.parse([...previous.filter(d => !reviewed.some(r => r.origin === d.origin)), ...reviewed].slice(-128));
}
