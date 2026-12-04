import { describe, expect, it } from 'vitest';
import { appImportLink, parseAppImportLink, validateAppImportLink, createSectionedWorkspace, findSelectedSource } from '@branch/core';
import { SectionedDrive } from './sectioned-fixtures';

const files = { rootId: 'folder', sourceDocId: 'source', stateDocId: 'state', assetsDocId: 'assets' };

describe('combined Drive app import link', () => {
  it('carries all three file IDs in one ordinary Drive folder URL', () => {
    const url = appImportLink(files);
    expect(url).toBe('https://drive.google.com/drive/folders/folder?file_ids=source,state,assets');
    expect(parseAppImportLink(url)).toEqual({ rootId: 'folder', fileIds: ['source', 'state', 'assets'] });
  });

  it('accepts encoded commas, Drive account paths, sharing parameters and arbitrary selection order', () => {
    const link = parseAppImportLink(' https://drive.google.com/drive/u/2/folders/folder/?usp=sharing&file_ids=assets%2Csource%2Cstate ');
    expect(link.fileIds).toEqual(['assets', 'source', 'state']);
    expect(() => validateAppImportLink(link, files)).not.toThrow();
  });

  it.each([
    '', 'https://drive.google.com/drive/folders/folder',
    'https://docs.google.com/document/d/source/edit?file_ids=source,state,assets',
    'https://accounts.google.com/o/oauth2/v2/auth?file_ids=source,state,assets',
    'http://drive.google.com/drive/folders/folder?file_ids=source,state,assets',
    'https://drive.google.com.attacker.test/drive/folders/folder?file_ids=source,state,assets',
    'https://user:password@drive.google.com/drive/folders/folder?file_ids=source,state,assets',
    'https://drive.google.com:444/drive/folders/folder?file_ids=source,state,assets',
    'https://drive.google.com/drive/folders/folder?file_ids=source,state,assets#extra',
    'https://drive.google.com/drive/folders/folder?file_ids=source,state,assets&file_ids=other,state,assets',
    'https://drive.google.com/drive/folders/folder?file_ids=source,state',
    'https://drive.google.com/drive/folders/folder?file_ids=source,state,assets,other',
    'https://drive.google.com/drive/folders/folder?file_ids=source,source,assets',
    'https://drive.google.com/drive/folders/folder?file_ids=folder,state,assets',
    'https://drive.google.com/drive/folders/folder?file_ids=source,,assets',
    'https://drive.google.com/drive/folders/folder?file_ids=source,state,..%2Fassets',
    'https://drive.google.com/drive/folders/folder?file_ids=source,%0Astate,assets',
    `${appImportLink(files)}\n${appImportLink(files)}`,
  ])('rejects ambiguous or malformed input before Google authorization: %s', value => {
    expect(() => parseAppImportLink(value)).toThrowError(expect.objectContaining({ code: 'INVALID_APP_LINK' }));
  });

  it('pins the folder and every referenced file to the selected Source manifest', () => {
    const link = parseAppImportLink(appImportLink(files));
    for (const changed of ['rootId', 'sourceDocId', 'stateDocId', 'assetsDocId'] as const) {
      expect(() => validateAppImportLink(link, { ...files, [changed]: 'different' })).toThrowError(expect.objectContaining({ code: 'APP_LINK_MISMATCH' }));
    }
    expect(() => appImportLink({ ...files, assetsDocId: 'state' })).toThrow();
    expect(() => appImportLink({ ...files, assetsDocId: undefined })).toThrow();
    expect(() => appImportLink({ ...files, rootId: 'source' })).toThrow();
  });

  it('identifies a real selected Source in any order, then rejects stale file references', async () => {
    const drive = new SectionedDrive();
    const workspace = await createSectionedWorkspace(drive.client, 'Image Drop', 'app', { images: [] });
    const manifest = workspace.manifest.storage!;
    const link = parseAppImportLink(appImportLink(manifest));
    const selected = await findSelectedSource(drive.client, [...link.fileIds].reverse());
    expect(selected.source.manifest.appId).toBe('app');
    expect(() => validateAppImportLink(link, selected.source.manifest)).not.toThrow();
    expect(() => validateAppImportLink(link, { ...selected.source.manifest, assetsDocId: 'replacement' })).toThrow();
  });
});
