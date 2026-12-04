/**
 * Looking a file up in the workspace folder never asks the browser for
 * permission.
 *
 * The lookup runs at startup (restoring every linked file) and on autosave,
 * with no click behind it. It used to call requestPermission on the folder
 * whenever the folder's access had lapsed, which after a reload is always, and
 * a request made without a click may never be answered. On redstring.io that
 * held the restore of every linked file, and the load waiting on it, for good:
 * "Starting restoration of 6 file handle entries..." and nothing after.
 */
import { describe, it, expect, vi } from 'vitest';
import { saveWorkspaceHandle, getFileFromWorkspace } from '../../src/services/workspaceFolderService.js';

const folder = (permission) => ({
  kind: 'directory',
  name: 'Redstring',
  queryPermission: vi.fn(async () => permission),
  requestPermission: vi.fn(() => new Promise(() => {})),
  getFileHandle: vi.fn(async (name) => ({ kind: 'file', name })),
});

// Caches the handle before writing it to IndexedDB, which the test
// environment does not have.
const link = async (dir) => { await saveWorkspaceHandle(dir).catch(() => {}); };

describe('getFileFromWorkspace', () => {
  it('a folder whose access lapsed is no match, and nothing is asked', async () => {
    const dir = folder('prompt');
    await link(dir);

    await expect(getFileFromWorkspace('cs.redstring')).resolves.toBeNull();
    expect(dir.requestPermission).not.toHaveBeenCalled();
    expect(dir.getFileHandle).not.toHaveBeenCalled();
  });

  it('a folder still allowed finds the file', async () => {
    const dir = folder('granted');
    await link(dir);

    await expect(getFileFromWorkspace('cs.redstring')).resolves.toMatchObject({ name: 'cs.redstring' });
    expect(dir.requestPermission).not.toHaveBeenCalled();
  });
});
