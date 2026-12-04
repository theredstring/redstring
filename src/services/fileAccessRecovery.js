/**
 * File access the browser took back, read and restored in one place.
 *
 * On the web the workspace folder and each universe's file are handles kept in
 * IndexedDB. The handles survive between visits; the permission to use them
 * does not. Chrome drops it once every Redstring tab has closed, and on the
 * next visit `queryPermission` answers 'prompt'. Asking again needs a click,
 * so nothing here can run on load: `readFileAccess` only looks, and
 * `grantFileAccess` must be called from inside the click that asked for it.
 *
 * Electron and Capacitor hold plain path strings with no permission model, so
 * every check here passes over them and they never see the prompt.
 */

import {
  getWorkspaceHandle,
  saveWorkspaceHandle,
  checkWorkspacePermission,
  requestWorkspacePermission,
  fileThroughWorkspace
} from './workspaceFolderService.js';
import { wasUnanswered, forgetUnansweredPermissions } from '../utils/answerWithin.js';
import {
  checkFileHandlePermission,
  requestFileHandlePermission,
  getFileHandleMetadata
} from './fileHandlePersistence.js';

const isBrowserHandle = (handle) =>
  !!handle && typeof handle === 'object' && typeof handle.queryPermission === 'function';

const loadBackend = async () => (await import('./universeBackend.js')).default;

// The live handle if this session has one, else the one persisted for the
// universe. Read only: restoring it into the backend is ensureLocalFileHandle's
// job, and that runs after access is back.
async function fileHandleFor(backend, slug) {
  const live = backend.fileHandles?.get?.(slug);
  if (live) return live;
  try {
    const metadata = await getFileHandleMetadata(slug);
    return metadata?.handle || null;
  } catch {
    return null;
  }
}

/**
 * What the browser currently allows, without asking for anything.
 *
 * @returns {Promise<{
 *   slug: string|null,
 *   universeName: string|null,
 *   folder: { name: string, state: 'granted'|'prompt'|'denied' }|null,
 *   file: { name: string, state: 'granted'|'prompt'|'denied', isSourceOfTruth: boolean }|null
 * }>} `folder` / `file` are null when there is nothing in the browser to ask for.
 */
export async function readFileAccess() {
  const backend = await loadBackend();
  const universe = backend.getActiveUniverse?.() || null;
  const access = {
    slug: universe?.slug || null,
    universeName: universe?.name || null,
    folder: null,
    file: null
  };

  const folderHandle = await getWorkspaceHandle().catch(() => null);
  if (isBrowserHandle(folderHandle)) {
    const state = await checkWorkspacePermission();
    access.folder = { name: folderHandle.name, state };
    // The browser never answered for it: it has to be chosen again.
    if (state !== 'granted' && wasUnanswered(folderHandle)) access.folder.unresponsive = true;
  }

  if (universe?.localFile?.enabled) {
    const fileHandle = await fileHandleFor(backend, universe.slug);
    if (isBrowserHandle(fileHandle)) {
      let state = await checkFileHandlePermission(fileHandle);
      // A file the allowed folder reaches is allowed, whatever its own handle says.
      if (state !== 'granted' && (await fileThroughWorkspace(fileHandle))) state = 'granted';
      access.file = {
        name: fileHandle.name || universe.localFile.fileName || `${universe.slug}.redstring`,
        state,
        isSourceOfTruth: universe.sourceOfTruth === 'local'
      };
    }
  }

  return access;
}

/** True when the folder or the file is waiting on the browser. */
export const fileAccessNeeded = (access) =>
  !!access && [access.folder, access.file].some((entry) => entry && entry.state !== 'granted');

/**
 * Whether the active universe failed to load because its own file is locked,
 * as opposed to anything Git could fix. The Git reconnect modal steps aside
 * for this: a local-first universe whose file is locked is not a GitHub
 * problem, even when it also has a repository.
 */
export async function activeLoadBlockedByFileAccess() {
  const backend = await loadBackend();
  const universe = backend.getActiveUniverse?.();
  return universe?.sourceOfTruth === 'local'
    && universe?.localFile?.fileHandleStatus === 'permission_needed';
}

/**
 * Ask the browser for the folder and the file again, then reconnect.
 *
 * MUST run from a click handler. Both asks go before anything slow, while the
 * click is still fresh enough for the browser to accept them. The folder goes
 * first: the files inside are then opened through it, so a universe that
 * lives in the workspace folder needs no ask of its own and the person sees
 * one prompt, not two. A file outside the folder still gets its own ask; if
 * the browser wants a second click for it, the returned state says so and the
 * modal asks for it.
 *
 * @returns {Promise<ReturnType<typeof readFileAccess>>} the state once the
 *   browser has answered (before anything is reconnected)
 */
export async function askForFileAccess() {
  const backend = await loadBackend();
  const universe = backend.getActiveUniverse?.() || null;

  const folderHandle = await getWorkspaceHandle().catch(() => null);
  if (isBrowserHandle(folderHandle) && (await checkWorkspacePermission()) !== 'granted') {
    if (wasUnanswered(folderHandle)) {
      // A folder the browser has stopped answering for: asking on it waits
      // forever with no prompt (seen on redstring.io; removing the folder and
      // linking it again was the only way out). Choosing it again gives a
      // fresh handle that does answer.
      await chooseWorkspaceFolderAgain(folderHandle);
    } else {
      await requestWorkspacePermission();
    }
  }

  if (universe?.localFile?.enabled) {
    const fileHandle = await fileHandleFor(backend, universe.slug);
    // Only when the folder doesn't reach it: the folder's grant does not
    // unlock a handle picked on its own, but the file reached through the
    // folder needs no second ask.
    if (isBrowserHandle(fileHandle)
      && (await checkFileHandlePermission(fileHandle)) !== 'granted'
      && !(await fileThroughWorkspace(fileHandle))) {
      await requestFileHandlePermission(fileHandle);
    }
  }

  return readFileAccess();
}

async function chooseWorkspaceFolderAgain(previous) {
  if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') return;
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'redstring-workspace', startIn: 'documents' });
    forgetUnansweredPermissions();
    await saveWorkspaceHandle(handle);
    if (previous?.name && handle.name !== previous.name) {
      console.warn(`[FileAccess] Workspace folder changed from ${previous.name} to ${handle.name}`);
    }
  } catch (error) {
    if (error?.name !== 'AbortError') console.warn('[FileAccess] Choosing the workspace folder failed:', error);
  }
}

/**
 * After the browser has answered: resolve again whatever it allowed. With the
 * folder back, every universe that lives in it gets its file resolved again
 * (and the active one reloaded if it came back empty); without it, only the
 * active universe's own file is rechecked. Asks for nothing, so it need not
 * run in the click, and the modal doesn't hold its "waiting for your browser"
 * button on it.
 */
export async function reconnectAfterGrant() {
  const backend = await loadBackend();
  const universe = backend.getActiveUniverse?.() || null;
  const folderHandle = await getWorkspaceHandle().catch(() => null);
  const folderNow = isBrowserHandle(folderHandle) ? await checkWorkspacePermission() : null;
  try {
    if (folderNow === 'granted') {
      await backend.reconnectFromWorkspaceFolder();
    } else if (universe) {
      await backend.ensureLocalFileHandle(universe);
    }
  } catch (error) {
    console.warn('[FileAccess] Reconnect after grant failed:', error);
  }
  return readFileAccess();
}

/** Both: ask, then reconnect. @returns the state afterwards */
export async function grantFileAccess() {
  await askForFileAccess();
  return reconnectAfterGrant();
}

/**
 * Chrome, specifically: it is the browser whose prompt offers "Allow on every
 * visit", which is the one way to stop being asked. Edge, Brave, Opera and the
 * Electron shell are Chromium too but are not promised the same wording.
 */
export function isGoogleChrome() {
  if (typeof navigator === 'undefined') return false;
  const brands = navigator.userAgentData?.brands;
  if (Array.isArray(brands) && brands.length > 0) {
    return brands.some((b) => b.brand === 'Google Chrome');
  }
  const ua = navigator.userAgent || '';
  return /Chrome\//.test(ua) && !/Edg\/|OPR\/|Electron\//.test(ua) && !navigator.brave;
}
