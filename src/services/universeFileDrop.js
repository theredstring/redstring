/**
 * Opening .redstring files handed to the app from outside: a double-click
 * (universeBackend takes those from main) and a drop on the window
 * (UniverseFileDropHost). Both end in the same place, universeBackend's
 * openUniverseFile. A browser that gives a dropped file no lasting handle can
 * only copy it into a new universe.
 */
import { showNotice } from '../components/shared/appDialogs.js';

export const UNIVERSE_FILE_OPENED_EVENT = 'redstring:universe-file-opened';

const UNIVERSE_FILE_NAME = /\.redstring$/i;

/**
 * Is this drag carrying a file that could be a universe? The name isn't readable
 * until the drop, only the type: an OS that knows the type (a photo, a PDF) isn't
 * dragging a universe, and a .redstring has none, or reads as JSON.
 */
export function isUniverseFileDrag(dataTransfer) {
  if (!dataTransfer || !Array.from(dataTransfer.types || []).includes('Files')) return false;
  const items = Array.from(dataTransfer.items || []).filter((item) => item.kind === 'file');
  if (items.length === 0) return true;
  return items.some((item) => !item.type || /json|octet-stream/.test(item.type));
}

/**
 * What was dropped, read now: the browser empties the DataTransfer once the drop
 * event returns, so the handles must be asked for before anything awaits.
 * @returns {{ universes: Array<{ file: File, handle: ?Promise }>, others: number }}
 */
export function readDroppedFiles(dataTransfer) {
  const fileItems = Array.from(dataTransfer?.items || []).filter((item) => item.kind === 'file');
  const universes = [];
  let others = 0;
  const entries = fileItems.length > 0
    ? fileItems.map((item) => ({ item, file: item.getAsFile() }))
    : Array.from(dataTransfer?.files || []).map((file) => ({ item: null, file }));
  for (const { item, file } of entries) {
    if (!file || !UNIVERSE_FILE_NAME.test(file.name)) {
      others += 1;
      continue;
    }
    universes.push({
      file,
      handle: typeof item?.getAsFileSystemHandle === 'function'
        ? item.getAsFileSystemHandle().catch(() => null)
        : null
    });
  }
  return { universes, others };
}

const announceOpened = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(UNIVERSE_FILE_OPENED_EVENT));
};

const sayCouldNotOpen = (name, error) => {
  console.warn('[UniverseFileOpen] Could not open', name, error?.message || error);
  return showNotice({
    title: 'Could Not Open File',
    message: name,
    details: error?.message || String(error),
    variant: 'error'
  });
};

/** Open a double-clicked or dropped file. Says so if it can't; never throws. */
export async function openUniverseFileOrSay(backend, handle, displayName) {
  try {
    const result = await backend.openUniverseFile(handle);
    announceOpened();
    return result;
  } catch (error) {
    await sayCouldNotOpen(displayName || (typeof handle === 'string' ? handle.split(/[/\\]/).pop() : handle?.name), error);
    return null;
  }
}

async function openDroppedFile(backend, { file, handle }) {
  // Desktop: main approves the file's own path. Nothing a page could name.
  if (window.electron?.openedFiles) {
    const filePath = await window.electron.openedFiles.fromDrop(file);
    if (!filePath) throw new Error('This file could not be opened.');
    return backend.openUniverseFile(filePath);
  }
  // Browser: linked through its handle, when the browser gives one and lets it be used.
  const fileHandle = await handle;
  if (fileHandle?.kind === 'file') {
    try {
      return await backend.openUniverseFile(fileHandle);
    } catch (error) {
      const refused = error?.code === 'LOCAL_FILE_PERMISSION' || error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
      if (!refused) throw error;
    }
  }
  return backend.importUniverseFromText(await file.text(), file.name);
}

/** Open everything in a drop, in order. Says what it couldn't. */
export async function openDroppedFiles(backend, { universes, others }) {
  for (const entry of universes) {
    try {
      await openDroppedFile(backend, entry);
      announceOpened();
    } catch (error) {
      await sayCouldNotOpen(entry.file.name, error);
    }
  }
  if (others > 0) {
    await showNotice({
      title: 'Not a Universe',
      message: 'Only .redstring files open here.'
    });
  }
}
