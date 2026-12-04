import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { BranchError, hash, hashBytes } from '@branch/core';
import { FrozenPublication, PublicationJournal, PublicationReceipt } from './sectionedPublish';
import { readPrivate, writePrivate } from './localReceipt';

export function publicationJournal(project: string): PublicationJournal {
  const directory = path.join(project, '.branch'), file = path.join(directory, 'publication-receipt.json');
  const frozenFile = path.join(directory, 'publication-frozen.json'), archive = path.join(directory, 'publication-static.zip');
  const tempFile = path.join(directory, 'asset-temp.json'), lockFile = path.join(directory, 'asset-temp.lock');
  return {
    temp: {
      async get() { try { return JSON.parse((await readPrivate(tempFile)).toString()).id as string; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } },
      async set(id) { if (id) await writePrivate(tempFile, JSON.stringify({ id })); else await unlink(tempFile).catch(error => { if (error.code !== 'ENOENT') throw error; }); },
      async exclusive(work) {
        let lock; try { lock = await open(lockFile, 'wx', 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new BranchError('UPLOAD_BUSY', 'Another publisher is using this temporary image. After a stopped process, review its receipt before removing the local asset-temp.lock.'); throw error; }
        try { return await work(); } finally { await lock.close(); await unlink(lockFile); }
      },
    },
    async read(sourceDocId) {
      let raw: string;
      try { raw = (await readPrivate(file)).toString('utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      const receipt: PublicationReceipt = JSON.parse(raw);
      if (receipt.sourceDocId !== sourceDocId) throw new BranchError('PUBLICATION_RECOVERY_REQUIRED', 'The local receipt belongs to a different source Doc.');
      return receipt;
    },
    async write(receipt) {
      await writePrivate(file, JSON.stringify(receipt) + '\n');
    },
    async freeze(publication) {
      const text = JSON.stringify({ next: publication.next, build: publication.build, stagedSha256: publication.staged ? hashBytes(publication.staged) : null });
      if (publication.staged) await writePrivate(archive, publication.staged);
      await writePrivate(frozenFile, text); return hash(text);
    },
    async frozen(sha256) {
      const text = (await readPrivate(frozenFile)).toString('utf8');
      if (hash(text) !== sha256) throw new BranchError('INTEGRITY', 'The frozen publication receipt changed.');
      const saved = JSON.parse(text), staged = saved.stagedSha256 ? new Uint8Array(await readPrivate(archive)) : null;
      if (staged && hashBytes(staged) !== saved.stagedSha256) throw new BranchError('INTEGRITY', 'The frozen static archive changed.');
      return { next: saved.next, build: saved.build, staged } as FrozenPublication;
    },
    async clear() { for (const saved of [file, frozenFile, archive]) await unlink(saved).catch(error => { if (error.code !== 'ENOENT') throw error; }); },
  };
}
