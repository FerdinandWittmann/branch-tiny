import { lstat } from 'node:fs/promises';
import path from 'node:path';

// Prefer Branch files, while preserving projects created with earlier names.
export async function projectFile(project: string, kind: 'app' | 'link') {
  for (const prefix of ['branch', 'skill', 'pocket']) {
    const file = path.join(project, `${prefix}.${kind}.json`);
    try { await lstat(file); return file; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return path.join(project, `branch.${kind}.json`);
}
