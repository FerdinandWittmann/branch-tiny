import { z } from 'zod';
import { primaryColorSchema } from './identity';
import { connectionsSchema } from './connections';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { StorageManifest } from './storage';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const STATE_LIMIT = 256 * 1024;
export const BUNDLE_LIMIT = 8 * 1024 * 1024;
// Existing Drive workspaces and older runners share this API-v1 filename.
export const MANIFEST_NAME = 'pocket.json';
export const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
// Embedded raster artwork only: no remote requests, SVG scripts, or credentials.
export const appIconSchema = z.string().max(32 * 1024).regex(/^data:image\/(?:png|jpeg|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export const jsonSchema: z.ZodType<Json> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonSchema),
  z.record(jsonSchema).refine(v => !Object.keys(v).some(k => ['__proto__', 'prototype', 'constructor'].includes(k)), 'Unsafe object key'),
]));
export const stateSchema = z.object({ format: z.literal(1), data: jsonSchema }).strict();
export const scheduleConfigSchema = z.object({
  id: idSchema.refine(id => !['__proto__', 'prototype', 'constructor'].includes(id)),
  title: z.string().min(1).max(100), everyMinutes: z.number().int().min(1).max(525600),
  startsAt: z.string().datetime(),
  catchUp: z.enum(['all', 'latest']).optional(),
}).strict();
export const scheduledFunctionSchema = scheduleConfigSchema.extend({ code: z.string().min(1).max(256 * 1024) }).strict();
export const scheduledFunctionsSchema = z.array(scheduledFunctionSchema).max(8).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Schedule IDs must be unique');
export type ScheduledFunction = z.infer<typeof scheduledFunctionSchema>;
export const callableFunctionConfigSchema = scheduleConfigSchema.pick({ id: true, title: true });
export const callableFunctionSchema = callableFunctionConfigSchema.extend({ code: z.string().min(1).max(256 * 1024) }).strict();
export const callableFunctionsSchema = z.array(callableFunctionSchema).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Function IDs must be unique');
export type CallableFunction = z.infer<typeof callableFunctionSchema>;
export const releaseSchema = z.object({
  id: idSchema,
  bundleFileId: idSchema,
  sourceFileId: idSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().datetime(),
}).strict();
export const manifestSchema = z.object({
  format: z.literal(1),
  apiVersion: z.literal(1),
  appId: idSchema,
  title: z.string().min(1).max(100),
  icon: appIconSchema.optional(),
  primaryColor: primaryColorSchema.optional(),
  rootId: idSchema,
  dataFolderId: idSchema,
  filesFolderId: idSchema,
  releasesFolderId: idSchema,
  stateDocId: idSchema,
  published: releaseSchema.nullable(),
}).strict();
export const bundleSchema = z.object({
  format: z.literal(1), apiVersion: z.literal(1), appId: idSchema, releaseId: idSchema,
  html: z.string().min(1).max(BUNDLE_LIMIT),
  connections: connectionsSchema.optional(),
}).strict();
export type Release = z.infer<typeof releaseSchema>;
export type Manifest = z.infer<typeof manifestSchema> & { storage?: StorageManifest };
export type HostAsset = { sha256: string; mimeType: string; bytes: Uint8Array };
export type Bundle = z.infer<typeof bundleSchema> & { staticAssets?: HostAsset[]; assetWarnings?: string[] };
export type Workspace = { manifest: Manifest; manifestFileId: string; isOwner: boolean };
export type StateRead = { data: Json; revision: string };

export class BranchError extends Error {
  constructor(public code: string, message: string, public status?: number) { super(message); this.name = 'BranchError'; }
}
export function hash(text: string) { return bytesToHex(sha256(utf8ToBytes(text))); }
export function byteLength(text: string) { return utf8ToBytes(text).length; }
export function parseJson(text: string, limit = BUNDLE_LIMIT): unknown {
  if (byteLength(text) > limit) throw new BranchError('TOO_LARGE', 'This file exceeds the MVP size limit.');
  try { return JSON.parse(text); } catch { throw new BranchError('INVALID_DATA', 'The file does not contain valid JSON. It has not been modified.'); }
}
export function serializeState(data: Json) {
  const text = JSON.stringify({ format: 1, data: jsonSchema.parse(data) });
  if (byteLength(text) > STATE_LIMIT) throw new BranchError('TOO_LARGE', 'Shared state must be smaller than 256 KB. Store attachments separately.');
  return text;
}
export function folderId(input: string) {
  const match = input.match(/\/folders\/([\w-]+)/);
  return idSchema.parse(match ? match[1] : input.trim());
}
export function validateBundle(text: string, manifest: Manifest): Bundle {
  const release = manifest.published;
  if (!release || hash(text) !== release.sha256) throw new BranchError('INTEGRITY', 'The downloaded release failed its integrity check.');
  const bundle = bundleSchema.parse(parseJson(text));
  if (bundle.appId !== manifest.appId || bundle.releaseId !== release.id) throw new BranchError('INTEGRITY', 'The release belongs to a different app or version.');
  return bundle;
}
export function errorMessage(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong. Please try again.'; }
