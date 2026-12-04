import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * readFileAccess must never ask, and grantFileAccess must ask for the folder
 * before the file: a file inside the allowed folder is then opened through
 * it, which is what keeps this to one browser prompt for a universe in the
 * workspace. The folder's grant does not reach the file's own handle (in
 * Chrome a picked file's handle stays 'prompt' after its folder is allowed),
 * so it is the folder route that covers it, not the grant.
 */

const calls = [];
const perms = { folder: 'prompt', file: 'prompt', inFolder: true };

const makeHandle = (key, name) => ({
  name,
  kind: key === 'folder' ? 'directory' : 'file',
  queryPermission: async () => perms[key],
  requestPermission: async () => {
    calls.push(`request:${key}`);
    perms[key] = 'granted';
    return perms[key];
  }
});

const folderHandle = makeHandle('folder', 'Redstring');
const fileHandle = makeHandle('file', 'nerd.redstring');

const universe = {
  slug: 'nerd',
  name: 'Nerd',
  sourceOfTruth: 'local',
  localFile: { enabled: true, fileName: 'nerd.redstring', fileHandleStatus: 'permission_needed' }
};

const backend = {
  fileHandles: new Map([['nerd', fileHandle]]),
  getActiveUniverse: () => universe,
  reconnectFromWorkspaceFolder: vi.fn(async () => { calls.push('reconnect:folder'); }),
  ensureLocalFileHandle: vi.fn(async () => { calls.push('reconnect:file'); })
};

vi.mock('../../src/services/universeBackend.js', () => ({ default: backend }));
vi.mock('../../src/services/workspaceFolderService.js', () => ({
  getWorkspaceHandle: async () => folderHandle,
  saveWorkspaceHandle: async () => {},
  checkWorkspacePermission: async () => perms.folder,
  requestWorkspacePermission: async () => folderHandle.requestPermission(),
  fileThroughWorkspace: async (h) =>
    (perms.folder === 'granted' && perms.inFolder ? { name: h.name, throughFolder: true } : null)
}));
vi.mock('../../src/services/fileHandlePersistence.js', () => ({
  checkFileHandlePermission: async (h) => h.queryPermission(),
  requestFileHandlePermission: async (h) => h.requestPermission(),
  getFileHandleMetadata: async () => null
}));

const {
  readFileAccess,
  askForFileAccess,
  grantFileAccess,
  fileAccessNeeded,
  activeLoadBlockedByFileAccess
} = await import('../../src/services/fileAccessRecovery.js');

beforeEach(() => {
  calls.length = 0;
  perms.folder = 'prompt';
  perms.file = 'prompt';
  perms.inFolder = true;
});

describe('fileAccessRecovery', () => {
  it('reads what is locked without asking for anything', async () => {
    const access = await readFileAccess();
    expect(access.folder).toEqual({ name: 'Redstring', state: 'prompt' });
    expect(access.file).toMatchObject({ name: 'nerd.redstring', state: 'prompt', isSourceOfTruth: true });
    expect(fileAccessNeeded(access)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('asks for the folder first, and skips the file the folder already covered', async () => {
    const after = await grantFileAccess();
    expect(calls).toEqual(['request:folder', 'reconnect:folder']);
    expect(fileAccessNeeded(after)).toBe(false);
  });

  it('asks for the file itself when it is not in the folder', async () => {
    perms.folder = 'granted';
    perms.inFolder = false;
    await grantFileAccess();
    expect(calls).toEqual(['request:file', 'reconnect:folder']);
  });

  it('asks for nothing when the allowed folder already holds the file', async () => {
    perms.folder = 'granted';
    const after = await grantFileAccess();
    expect(calls).toEqual(['reconnect:folder']);
    expect(fileAccessNeeded(after)).toBe(false);
  });

  it('asking only asks: reconnecting waits until the browser has answered', async () => {
    const asked = await askForFileAccess();
    expect(calls).toEqual(['request:folder']);
    expect(fileAccessNeeded(asked)).toBe(false);
  });

  it('treats a locked local-first file as the reason the load failed', async () => {
    expect(await activeLoadBlockedByFileAccess()).toBe(true);
  });
});

describe('a workspace folder the browser stopped answering for', () => {
  it('is chosen again rather than asked, since asking on it never answers', async () => {
    const { queryPermissionWithin, forgetUnansweredPermissions } = await import('../../src/utils/answerWithin.js');
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const silent = { kind: 'directory', name: 'Redstring', queryPermission: () => new Promise(() => {}) };
    const q = queryPermissionWithin(silent, 'readwrite', 2000, 'the workspace folder permission');
    await vi.advanceTimersByTimeAsync(2000);
    await q;
    vi.useRealTimers();

    const fresh = makeHandle('folder', 'Redstring');
    window.showDirectoryPicker = vi.fn(async () => { calls.push('pick:folder'); return fresh; });

    const access = await readFileAccess();
    expect(access.folder).toMatchObject({ state: 'prompt', unresponsive: true });

    await askForFileAccess();
    expect(calls).toContain('pick:folder');
    expect(calls).not.toContain('request:folder');
    forgetUnansweredPermissions();
    delete window.showDirectoryPicker;
  });
});
