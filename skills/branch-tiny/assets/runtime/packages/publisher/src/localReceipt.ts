import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BranchError } from '@branch/core';

// Durable local intent receipts, never an offline mutation queue. Refuse symlinks
// and use a fresh exclusive temporary file before replacing a receipt atomically.
export async function writePrivate(file: string, bytes: string | Uint8Array) {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw new BranchError('UNSAFE_SOURCE', 'The receipt directory cannot be a symlink.');
  const existing = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new BranchError('UNSAFE_SOURCE', 'The receipt must be a regular file.');
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  try { await rename(temporary, file); } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  const parent = await open(directory, 'r');
  try { await parent.sync(); } finally { await parent.close(); }
}
export async function readPrivate(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new BranchError('UNSAFE_SOURCE', 'The receipt must be a regular file.');
  return readFile(file);
}
