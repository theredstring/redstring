/**
 * Opening a universe on the web after the browser has taken file access back.
 *
 * Two things went wrong on redstring.io. A browser call in the file lookup
 * sometimes never answered, and the open waited on it behind "Loading" for
 * good. And a universe linked by picking its file asked for that file on every
 * visit, even with the workspace folder already allowed: in Chrome a folder's
 * grant does not reach a file handle picked on its own (checked in real
 * Chrome: the picked handle stays 'prompt' after the folder is granted, while
 * the same file reached through the folder is 'granted').
 *
 * So each browser call in the lookup is bounded, a file in the allowed folder
 * is opened through the folder, and a save never asks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  queryPermissionWithin,
  forgetUnansweredPermissions,
  answerWithin,
} from '../../src/utils/answerWithin.js';
import {
  saveWorkspaceHandle,
  fileThroughWorkspace,
  workspacePathOf,
} from '../../src/services/workspaceFolderService.js';

vi.mock('../../src/utils/fileAccessAdapter.js', async (importOriginal) => ({
  ...(await importOriginal()),
  writeFile: vi.fn(async () => {}),
}));

const { universeBackend } = await import('../../src/services/universeBackend.js');
const UniverseBackend = Object.getPrototypeOf(universeBackend).constructor;

const never = () => new Promise(() => {});

const picked = (name, permission = 'prompt') => ({
  kind: 'file',
  name,
  picked: true,
  queryPermission: vi.fn(async () => permission),
  requestPermission: vi.fn(never),
  getFile: vi.fn(async () => ({ size: 1 })),
});

const folder = ({ permission = 'granted', holds = [] } = {}) => {
  const dir = {
    kind: 'directory',
    name: 'Redstring',
    queryPermission: vi.fn(async () => permission),
    requestPermission: vi.fn(never),
    resolve: vi.fn(async (handle) => (holds.includes(handle.name) ? [handle.name] : null)),
    getFileHandle: vi.fn(async (name) => ({ ...picked(name, 'granted'), picked: false, throughFolder: true })),
    getDirectoryHandle: vi.fn(),
  };
  return dir;
};

// Caches the handle before writing it to IndexedDB, which the test
// environment does not have.
const link = async (dir) => { await saveWorkspaceHandle(dir).catch(() => {}); };

describe('a browser call that never answers', () => {
  beforeEach(() => { vi.useFakeTimers(); forgetUnansweredPermissions(); });
  afterEach(() => vi.useRealTimers());

  it('is given up on, named, and counted as locked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handle = { kind: 'file', name: 'Adam Druid.redstring', queryPermission: vi.fn(never) };
    const state = queryPermissionWithin(handle, 'readwrite', 2000, 'the permission of Adam Druid.redstring');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(state).resolves.toBe('prompt');
    expect(warn.mock.calls.flat().join(' ')).toContain('Adam Druid.redstring');
    warn.mockRestore();
  });

  it('is not waited on again for the same file, until a click asks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = { kind: 'file', name: 'a.redstring', queryPermission: vi.fn(never) };
    const p = queryPermissionWithin(first, 'readwrite', 2000, 'a');
    await vi.advanceTimersByTimeAsync(2000);
    await p;

    // A fresh handle for the same file, as IndexedDB hands back each time.
    const again = { kind: 'file', name: 'a.redstring', queryPermission: vi.fn(async () => 'granted') };
    await expect(queryPermissionWithin(again, 'readwrite', 2000, 'a')).resolves.toBe('prompt');
    expect(again.queryPermission).not.toHaveBeenCalled();

    forgetUnansweredPermissions();
    await expect(queryPermissionWithin(again, 'readwrite', 2000, 'a')).resolves.toBe('granted');
  });

  it('a call that answers in time is passed through', async () => {
    await expect(answerWithin(Promise.resolve(7), 1000, 'x')).resolves.toBe(7);
  });
});

describe('a file in the allowed workspace folder', () => {
  beforeEach(() => forgetUnansweredPermissions());

  it('is reached through the folder, with no ask', async () => {
    const dir = folder({ holds: ['Adam Druid.redstring'] });
    await link(dir);
    const file = picked('Adam Druid.redstring');

    const via = await fileThroughWorkspace(file);
    expect(via).toMatchObject({ name: 'Adam Druid.redstring', throughFolder: true });
    expect(file.requestPermission).not.toHaveBeenCalled();
    expect(dir.requestPermission).not.toHaveBeenCalled();
  });

  it('is not reached while the folder itself is locked', async () => {
    const dir = folder({ permission: 'prompt', holds: ['Adam Druid.redstring'] });
    await link(dir);
    await expect(fileThroughWorkspace(picked('Adam Druid.redstring'))).resolves.toBeNull();
    // Where it sits is still known, so a click can ask for the folder instead.
    await expect(workspacePathOf(picked('Adam Druid.redstring'))).resolves.toEqual(['Adam Druid.redstring']);
  });

  it('a file outside the folder is not swapped for one of the same name inside it', async () => {
    const dir = folder({ holds: [] });
    await link(dir);
    await expect(fileThroughWorkspace(picked('Adam Druid.redstring'))).resolves.toBeNull();
    expect(dir.getFileHandle).not.toHaveBeenCalled();
  });
});

const makeBackend = (handle) => {
  const backend = Object.create(UniverseBackend.prototype);
  const universe = {
    slug: 'adam-druid',
    name: 'Adam Druid',
    sourceOfTruth: 'local',
    localFile: { enabled: true, hadFileHandle: true, fileName: 'Adam Druid.redstring' },
    gitRepo: { enabled: false },
    browserStorage: { enabled: true },
    metadata: {},
  };
  backend.isInitialized = true;
  backend.universes = new Map([[universe.slug, universe]]);
  backend.fileHandles = new Map([[universe.slug, handle]]);
  backend.unreadableLocalFiles = new Map();
  backend.notifications = [];
  backend.notifyStatus = (level, message) => backend.notifications.push({ level, message });
  backend.getUniverse = (slug) => backend.universes.get(slug);
  backend.saveToStorage = () => {};
  backend.safeNormalizeUniverse = (u) => u;
  return { backend, universe };
};

describe('the backend', () => {
  beforeEach(() => forgetUnansweredPermissions());

  it('opens a picked file through the allowed folder instead of asking for it', async () => {
    await link(folder({ holds: ['Adam Druid.redstring'] }));
    const file = picked('Adam Druid.redstring');
    const { backend, universe } = makeBackend(file);

    const result = await backend.ensureLocalFileHandle(universe);

    expect(result).toMatchObject({ success: true, source: 'workspace' });
    expect(result.needsPermission).toBeFalsy();
    expect(backend.fileHandles.get('adam-druid')).toMatchObject({ throughFolder: true });
    expect(backend.getUniverse('adam-druid').localFile.fileHandleStatus).toBe('connected');
    expect(file.requestPermission).not.toHaveBeenCalled();
  });

  it('a save never asks for a locked file; it waits for Allow access', async () => {
    await link(folder({ permission: 'prompt', holds: ['Adam Druid.redstring'] }));
    const file = picked('Adam Druid.redstring');
    const { backend, universe } = makeBackend(file);

    await expect(backend.saveToLocalFile(universe, {})).rejects.toThrow(/denied/i);
    expect(file.requestPermission).not.toHaveBeenCalled();
    expect(backend.getUniverse('adam-druid').localFile.fileHandleStatus).toBe('permission_needed');
  });

  it('a save to a picked file in the allowed folder goes through the folder', async () => {
    await link(folder({ holds: ['Adam Druid.redstring'] }));
    const file = picked('Adam Druid.redstring');
    const { backend, universe } = makeBackend(file);
    const { writeFile } = await import('../../src/utils/fileAccessAdapter.js');
    writeFile.mockClear();

    await backend.saveToLocalFile(universe, {});
    expect(file.requestPermission).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.calls[0][0]).toMatchObject({ throughFolder: true });
  });
});

describe('a folder or file the browser stopped answering for', () => {
  beforeEach(() => { vi.useFakeTimers(); forgetUnansweredPermissions(); });
  afterEach(() => vi.useRealTimers());

  it('a file whose handle went silent is still found in the folder by name', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = folder({ holds: [] });
    dir.resolve = vi.fn(never);
    await link(dir);
    const file = { ...picked('Blingy.redstring'), queryPermission: vi.fn(never) };

    const via = fileThroughWorkspace(file);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(via).resolves.toMatchObject({ name: 'Blingy.redstring', throughFolder: true });
  });
});

describe('opening a universe from a local file', () => {
  beforeEach(() => forgetUnansweredPermissions());

  it('picks the file with its handle where the browser can give one', async () => {
    const { pickUniverseFileToOpen } = await import('../../src/utils/fileAccessAdapter.js');
    const handle = picked('Gumshoo.redstring', 'granted');
    window.showOpenFilePicker = vi.fn(async () => [handle]);
    window.showSaveFilePicker = vi.fn();
    try {
      const result = await pickUniverseFileToOpen();
      expect(result.handle).toBe(handle);
      expect(result.file).toEqual({ size: 1 });
    } finally {
      delete window.showOpenFilePicker;
      delete window.showSaveFilePicker;
    }
  });

  it('a cancelled picker opens nothing', async () => {
    const { pickUniverseFileToOpen } = await import('../../src/utils/fileAccessAdapter.js');
    window.showOpenFilePicker = vi.fn(async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); });
    window.showSaveFilePicker = vi.fn();
    try {
      await expect(pickUniverseFileToOpen()).resolves.toBeNull();
    } finally {
      delete window.showOpenFilePicker;
      delete window.showSaveFilePicker;
    }
  });

  it('the save straight after opening leaves the file alone and asks for nothing', async () => {
    const file = picked('Gumshoo.redstring', 'granted');
    const { backend, universe } = makeBackend(null);
    backend.fileHandles = new Map();
    universe.localFile.hadFileHandle = true;
    backend.storeOperations = { getState: () => ({ graphs: new Map(), nodePrototypes: new Map(), edges: new Map() }) };
    backend._isLoadInFlight = () => false;
    backend.requiresPrimarySelection = () => false;
    backend.updateUniverse = vi.fn(async () => {});
    backend.saveActiveUniverse = vi.fn(async () => {});
    backend.saveToLinkedLocalFile = vi.fn(async () => ({ fileName: file.name }));
    const { writeFile } = await import('../../src/utils/fileAccessAdapter.js');
    writeFile.mockClear();

    await backend.forceSave('adam-druid', undefined, { skipGit: true, skipLocal: true }).catch(() => {});
    expect(backend.saveToLinkedLocalFile).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(backend.updateUniverse).not.toHaveBeenCalledWith('adam-druid', expect.objectContaining({
      localFile: expect.objectContaining({ fileHandleStatus: 'needs_reconnect' }),
    }));
  });
});
