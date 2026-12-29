import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const notices = vi.hoisted(() => []);
vi.mock('../../src/components/shared/appDialogs.js', () => ({
  showNotice: vi.fn(async (notice) => { notices.push(notice); }),
}));

import { isUniverseFileDrag, readDroppedFiles, openDroppedFiles, openUniverseFileOrSay, UNIVERSE_FILE_OPENED_EVENT } from '../../src/services/universeFileDrop.js';

const fileItem = (name, type = '', extra = {}) => ({
  kind: 'file',
  type,
  getAsFile: () => new File(['{}'], name, { type }),
  ...extra,
});
const transfer = (items, types = ['Files']) => ({ types, items, files: items.map((i) => i.getAsFile?.()).filter(Boolean) });

describe('isUniverseFileDrag', () => {
  it('a file with no known type could be a universe, as could JSON', () => {
    expect(isUniverseFileDrag(transfer([fileItem('a.redstring')]))).toBe(true);
    expect(isUniverseFileDrag(transfer([fileItem('a.json', 'application/json')]))).toBe(true);
    expect(isUniverseFileDrag(transfer([fileItem('photo.png', 'image/png'), fileItem('a.redstring')]))).toBe(true);
  });

  it('a photo, a link, or selected text is not', () => {
    expect(isUniverseFileDrag(transfer([fileItem('photo.png', 'image/png')]))).toBe(false);
    expect(isUniverseFileDrag(transfer([], ['text/uri-list']))).toBe(false);
    expect(isUniverseFileDrag(transfer([], ['text/plain']))).toBe(false);
    expect(isUniverseFileDrag(null)).toBe(false);
  });
});

describe('readDroppedFiles', () => {
  it('sorts universes from everything else by name', () => {
    const { universes, others } = readDroppedFiles(transfer([fileItem('a.REDSTRING'), fileItem('b.txt'), fileItem('folder')]));
    expect(universes.map((u) => u.file.name)).toEqual(['a.REDSTRING']);
    expect(others).toBe(2);
  });

  it('asks for the handle during the drop', () => {
    const getAsFileSystemHandle = vi.fn(async () => ({ kind: 'file' }));
    readDroppedFiles(transfer([fileItem('a.redstring', '', { getAsFileSystemHandle })]));
    expect(getAsFileSystemHandle).toHaveBeenCalledTimes(1);
  });
});

describe('openDroppedFiles', () => {
  const file = Object.assign(new File(['{"x":1}'], 'a.redstring'), { text: async () => '{"x":1}' });
  let backend;

  beforeEach(() => {
    notices.length = 0;
    backend = { openUniverseFile: vi.fn(async () => ({ slug: 'a', created: true })), importUniverseFromText: vi.fn(async () => ({ slug: 'c' })) };
  });
  afterEach(() => { delete window.electron; });

  it('desktop: opens the path main approved, the same way a double-click does', async () => {
    window.electron = { openedFiles: { fromDrop: vi.fn(async () => '/real/a.redstring') } };
    const opened = vi.fn();
    window.addEventListener(UNIVERSE_FILE_OPENED_EVENT, opened, { once: true });
    await openDroppedFiles(backend, { universes: [{ file, handle: null }], others: 0 });
    expect(window.electron.openedFiles.fromDrop).toHaveBeenCalledWith(file);
    expect(backend.openUniverseFile).toHaveBeenCalledWith('/real/a.redstring');
    expect(backend.importUniverseFromText).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalled();
  });

  it('desktop: a file main refuses is reported, and never copied in', async () => {
    window.electron = { openedFiles: { fromDrop: vi.fn(async () => null) } };
    await openDroppedFiles(backend, { universes: [{ file, handle: null }], others: 0 });
    expect(backend.openUniverseFile).not.toHaveBeenCalled();
    expect(backend.importUniverseFromText).not.toHaveBeenCalled();
    expect(notices[0].title).toBe('Could Not Open File');
  });

  it('browser: links through the handle', async () => {
    const handle = { kind: 'file', name: 'a.redstring' };
    await openDroppedFiles(backend, { universes: [{ file, handle: Promise.resolve(handle) }], others: 0 });
    expect(backend.openUniverseFile).toHaveBeenCalledWith(handle);
    expect(backend.importUniverseFromText).not.toHaveBeenCalled();
  });

  it('browser: with no handle, or access refused, copies the file into a new universe', async () => {
    await openDroppedFiles(backend, { universes: [{ file, handle: null }], others: 0 });
    expect(backend.importUniverseFromText).toHaveBeenCalledWith('{"x":1}', 'a.redstring');

    backend.importUniverseFromText.mockClear();
    backend.openUniverseFile.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'LOCAL_FILE_PERMISSION' }));
    await openDroppedFiles(backend, { universes: [{ file, handle: Promise.resolve({ kind: 'file' }) }], others: 0 });
    expect(backend.importUniverseFromText).toHaveBeenCalledTimes(1);
  });

  it('browser: a bad file is reported, not copied in', async () => {
    backend.openUniverseFile.mockRejectedValueOnce(new Error('not a valid .redstring file'));
    await openDroppedFiles(backend, { universes: [{ file, handle: Promise.resolve({ kind: 'file' }) }], others: 0 });
    expect(backend.importUniverseFromText).not.toHaveBeenCalled();
    expect(notices[0].details).toMatch(/not a valid/);
  });

  it('says when something dropped was not a universe', async () => {
    await openDroppedFiles(backend, { universes: [], others: 1 });
    expect(notices[0].title).toBe('Not a Universe');
  });

  it('one bad file does not stop the next', async () => {
    window.electron = { openedFiles: { fromDrop: vi.fn(async (f) => (f.name === 'bad.redstring' ? null : '/real/ok.redstring')) } };
    await openDroppedFiles(backend, { universes: [
      { file: new File([''], 'bad.redstring'), handle: null },
      { file: new File([''], 'ok.redstring'), handle: null },
    ], others: 0 });
    expect(backend.openUniverseFile).toHaveBeenCalledWith('/real/ok.redstring');
    expect(notices).toHaveLength(1);
  });
});

describe('openUniverseFileOrSay', () => {
  it('reports a failure by file name instead of throwing', async () => {
    notices.length = 0;
    const backend = { openUniverseFile: vi.fn(async () => { throw new Error('nope'); }) };
    expect(await openUniverseFileOrSay(backend, '/x/y/ideas.redstring')).toBe(null);
    expect(notices[0]).toMatchObject({ message: 'ideas.redstring', details: 'nope', variant: 'error' });
  });
});
