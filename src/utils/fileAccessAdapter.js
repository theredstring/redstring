/**
 * File Access Adapter
 *
 * Provides a unified interface for file system access across browser (File
 * System Access API), Electron (Node.js fs via IPC), and Capacitor/iOS
 * (@capacitor/filesystem against the app's Documents container).
 *
 * Handle shapes by platform:
 *   Browser   — FileSystemFileHandle / FileSystemDirectoryHandle objects
 *   Electron  — absolute POSIX path strings
 *   Capacitor — 'capacitor://Documents/Universes/<name>.redstring' strings
 *
 * On Capacitor there are no pickers: universe files live in an app-managed
 * Universes folder, so pick* functions resolve deterministically instead of
 * prompting. See src/utils/capacitorAdapter.js.
 */

import {
  isCapacitor,
  isCapacitorHandle,
  usesPathHandles,
  makeCapacitorHandle,
  parseCapacitorHandle,
  universeFileHandle,
  sanitizeFileBaseName,
  ensureUniversesFolder,
  capReadTextFile,
  capWriteTextFile,
  capFileExists,
  capStatFile,
  capListFiles,
  UNIVERSES_FOLDER
} from './capacitorAdapter.js';
import { vlog } from './verboseLog.js';

export { isCapacitor, isCapacitorHandle, usesPathHandles } from './capacitorAdapter.js';

/**
 * Check if we're running in Electron
 */
export const isElectron = () => {
  const result = typeof window !== 'undefined' && window.electron?.isElectron === true;
  // Debug: uncomment to trace Electron detection
  // console.log('[FileAccessAdapter] isElectron check:', { 
  //   result, 
  //   hasWindow: typeof window !== 'undefined',
  //   hasElectron: !!window?.electron,
  //   isElectronFlag: window?.electron?.isElectron 
  // });
  return result;
};

// Log once on load to confirm Electron detection
if (typeof window !== 'undefined') {
  vlog('[FileAccessAdapter] Electron detection on load:', {
    isElectron: window.electron?.isElectron === true,
    hasElectronAPI: !!window.electron,
    electronAPIs: window.electron ? Object.keys(window.electron) : []
  });
}

/**
 * Check if we're running in a browser with File System Access API support
 */
export const hasFileSystemAccess = () => {
  return typeof window !== 'undefined' &&
    'showOpenFilePicker' in window &&
    'showSaveFilePicker' in window;
};

/**
 * Pick a file to open
 * @param {Object} options - File picker options
 * @returns {Promise<FileHandle|string>} - Browser: FileHandle, Electron: file path string
 */
export const pickFile = async (options = {}) => {
  if (isCapacitor()) {
    // Native mobile (iOS and Android) has no open-picker in this flow: universes
    // live in the app-managed Universes folder, and external files come in via
    // the <input type="file"> upload path (universeBackend.uploadLocalFile).
    throw new Error('File picking is not used on mobile. Universes are managed automatically. Use import to bring in an external .redstring file.');
  }
  if (isElectron()) {
    const filePath = await window.electron.fileSystem.pickFile(options);
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('File picker returned no file');
    }
    return filePath;
  } else if (hasFileSystemAccess()) {
    const [fileHandle] = await window.showOpenFilePicker({
      types: [{ description: 'Redstring Files', accept: { 'application/json': ['.redstring'] } }],
      multiple: false,
      ...options
    });
    if (!fileHandle) {
      throw new Error('File picker returned no file');
    }
    return fileHandle;
  } else {
    throw new Error('File System Access API not available. Use Electron build or modern browser.');
  }
};

/**
 * A .redstring file to open as a new universe, as `{ file, handle }`, or null
 * when the picker is cancelled.
 *
 * Where the browser has the File System Access API, the picker hands back the
 * file's handle as well, so the universe made from it can save back into it.
 * A plain file input gives only the file's contents: the universe was linked to
 * a name it could never write to, and asked for file access straight after
 * opening. Electron and mobile keep the input (Electron reads `file.path`).
 */
export const pickUniverseFileToOpen = async () => {
  if (!usesPathHandles() && hasFileSystemAccess()) {
    try {
      const handle = await pickFile();
      return { file: await handle.getFile(), handle };
    } catch (error) {
      if (error?.name === 'AbortError') return null;
      throw error;
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.redstring';
    input.onchange = (e) => {
      const file = e.target.files?.[0];
      resolve(file ? { file, handle: null } : null);
    };
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
};

/**
 * Pick a file location to save
 * @param {Object} options - Save dialog options
 * @param {string} options.suggestedName - Suggested filename
 * @param {string} options.defaultPath - Default path (Electron only)
 * @returns {Promise<FileHandle|string>} - Browser: FileHandle, Electron: file path string
 */
export const pickSaveLocation = async (options = {}) => {
  if (isCapacitor()) {
    // No save dialog on native mobile — resolve deterministically inside the
    // managed Universes folder so universe creation never prompts.
    await ensureUniversesFolder();
    return universeFileHandle(sanitizeFileBaseName(options.suggestedName || 'universe'));
  }
  if (isElectron()) {
    const filePath = await window.electron.fileSystem.saveAs({
      suggestedName: options.suggestedName,
      defaultPath: options.defaultPath
    });
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('Save dialog returned no path');
    }
    return filePath;
  } else if (hasFileSystemAccess()) {
    const fileHandle = await window.showSaveFilePicker({
      suggestedName: options.suggestedName || 'untitled.redstring',
      types: [{ description: 'Redstring Files', accept: { 'application/json': ['.redstring'] } }]
    });
    if (!fileHandle) {
      throw new Error('Save dialog returned no handle');
    }
    return fileHandle;
  } else {
    throw new Error('File System Access API not available. Use Electron build or modern browser.');
  }
};

/**
 * Read file contents
 * @param {FileHandle|string} fileHandleOrPath - Browser: FileHandle, Electron: file path or FileHandle
 * @returns {Promise<string>} - File contents as string
 */
export const readFile = async (fileHandleOrPath) => {
  if (!fileHandleOrPath) {
    throw new Error('readFile: no file handle or path provided');
  }
  if (isCapacitorHandle(fileHandleOrPath)) {
    return await capReadTextFile(fileHandleOrPath);
  }
  if (isElectron() && typeof fileHandleOrPath === 'string') {
    // Electron string path
    const result = await window.electron.fileSystem.readFile(fileHandleOrPath);
    return result.content;
  }
  if (fileHandleOrPath && typeof fileHandleOrPath.getFile === 'function') {
    // Browser or Electron with FileHandle object
    const file = await fileHandleOrPath.getFile();
    return await file.text();
  }
  throw new Error(`readFile: unsupported handle/path (got ${typeof fileHandleOrPath})`);
};

/**
 * Read a file's contents as bytes, without ever holding them as one string
 * where the platform allows: a universe file can be too big for a string
 * (formats/universeBytes.js parses the bytes). Capacitor reads text through
 * its bridge either way, so there the text is encoded; mobile files stay
 * within the git read cap (95 MB, gitNativeProvider.js).
 *
 * @param {FileHandle|string} fileHandleOrPath
 * @returns {Promise<Uint8Array>}
 */
export const readFileBytes = async (fileHandleOrPath) => {
  if (!fileHandleOrPath) {
    throw new Error('readFileBytes: no file handle or path provided');
  }
  if (isCapacitorHandle(fileHandleOrPath)) {
    return new TextEncoder().encode(await capReadTextFile(fileHandleOrPath));
  }
  if (isElectron() && typeof fileHandleOrPath === 'string') {
    const fsApi = window.electron.fileSystem;
    // A window reloaded onto an older preload (main and preload change only on
    // restart) has no bytes channel yet: read text as before.
    if (typeof fsApi.readFileBytes !== 'function') {
      return new TextEncoder().encode((await fsApi.readFile(fileHandleOrPath)).content);
    }
    const result = await fsApi.readFileBytes(fileHandleOrPath);
    return result.bytes;
  }
  if (fileHandleOrPath && typeof fileHandleOrPath.getFile === 'function') {
    const file = await fileHandleOrPath.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }
  throw new Error(`readFileBytes: unsupported handle/path (got ${typeof fileHandleOrPath})`);
};

// Capacitor handles are strings, so they can't key a WeakMap — chain them by
// value instead. Same ordering guarantee as serializeHandleWrite below.
const stringWriteChains = new Map();
const serializeStringWrite = (key, operation) => {
  const prior = stringWriteChains.get(key) || Promise.resolve();
  const chained = prior.catch(() => { /* prior failure doesn't block this write */ }).then(operation);
  stringWriteChains.set(key, chained);
  chained.catch(() => { }).finally(() => {
    if (stringWriteChains.get(key) === chained) stringWriteChains.delete(key);
  });
  return chained;
};

// Per-handle write chains. FSA writables commit atomically on close() with
// last-close-wins semantics — two overlapping writes to the same handle can
// finish out of order and leave the OLDER snapshot as the file's final
// content. Chaining guarantees writes to a given handle land in call order.
// (Electron string-path writes are serialized in main.cjs's file:write.)
const handleWriteChains = new WeakMap();

/**
 * Runs an async write operation serialized against all other writes to the
 * same FileHandle. Prior failures don't block subsequent writes.
 *
 * @param {FileSystemFileHandle} handle - Handle to serialize on.
 * @param {function(): Promise<*>} operation - The write to perform.
 * @returns {Promise<*>} Result of the operation.
 */
export const serializeHandleWrite = (handle, operation) => {
  const prior = handleWriteChains.get(handle) || Promise.resolve();
  const chained = prior.catch(() => { /* prior failure doesn't block this write */ }).then(operation);
  handleWriteChains.set(handle, chained);
  return chained;
};

/**
 * Write file contents
 * @param {FileHandle|string} fileHandleOrPath - Browser: FileHandle, Electron: file path or FileHandle
 * @param {string|Uint8Array} content - Content to write: text, or its UTF-8 bytes
 * @returns {Promise<void>}
 */
export const writeFile = async (fileHandleOrPath, content) => {
  if (!fileHandleOrPath) {
    throw new Error('writeFile: no file handle or path provided');
  }
  if (isCapacitorHandle(fileHandleOrPath)) {
    // The native side writes text; autosave may hand over UTF-8 bytes.
    const text = content instanceof Uint8Array ? new TextDecoder().decode(content) : content;
    await serializeStringWrite(fileHandleOrPath, () => capWriteTextFile(fileHandleOrPath, text));
    return;
  }
  if (isElectron() && typeof fileHandleOrPath === 'string') {
    // Electron string path
    await window.electron.fileSystem.writeFile(fileHandleOrPath, content);
    return;
  }
  if (fileHandleOrPath && typeof fileHandleOrPath.createWritable === 'function') {
    // Browser or Electron with FileHandle object
    await serializeHandleWrite(fileHandleOrPath, async () => {
      const writable = await fileHandleOrPath.createWritable();
      await writable.write(content);
      await writable.close();
    });
    return;
  }
  throw new Error(`writeFile: unsupported handle/path (got ${typeof fileHandleOrPath})`);
};

/**
 * Check if a file exists (Electron only, browsers use FileHandle directly)
 * @param {string|FileHandle} fileHandleOrPath - File path or handle
 * @returns {Promise<boolean>}
 */
export const fileExists = async (fileHandleOrPath) => {
  if (!fileHandleOrPath) return false;
  if (isCapacitorHandle(fileHandleOrPath)) {
    return await capFileExists(fileHandleOrPath);
  }
  if (isElectron() && typeof fileHandleOrPath === 'string') {
    try {
      const result = await window.electron.fileSystem.fileExists(fileHandleOrPath);
      vlog(`[fileAccessAdapter] fileExists check for "${fileHandleOrPath}":`, result);
      return result;
    } catch (error) {
      console.error(`[fileAccessAdapter] fileExists error for "${fileHandleOrPath}":`, error);
      return false;
    }
  }
  // In browser, having a FileHandle object means we have a reference.
  // For robust checking we might try to getFile(), but usually this suffices.
  return !!fileHandleOrPath;
};

/**
 * A file's size and last-modified time, without reading it, or null where the
 * platform can't say (a window still on an older preload, a handle that no
 * longer resolves). universeBackend uses it to notice a linked file that
 * something else saved since this device last read or wrote it.
 * @param {FileHandle|string} fileHandleOrPath
 * @returns {Promise<{size: number, mtimeMs: number}|null>}
 */
export const statFile = async (fileHandleOrPath) => {
  if (!fileHandleOrPath) return null;
  try {
    if (isCapacitorHandle(fileHandleOrPath)) return await capStatFile(fileHandleOrPath);
    if (isElectron() && typeof fileHandleOrPath === 'string') {
      const fsApi = window.electron?.fileSystem;
      if (typeof fsApi?.statFile !== 'function') return null;
      return await fsApi.statFile(fileHandleOrPath);
    }
    if (typeof fileHandleOrPath.getFile === 'function') {
      const file = await fileHandleOrPath.getFile();
      return { size: file.size, mtimeMs: file.lastModified };
    }
  } catch {
    // Unknown, not "changed": the caller writes as it always has.
  }
  return null;
};

/**
 * Get a stable identifier for a file handle/path
 * Used for tracking which file is associated with which universe
 * @param {FileHandle|string} fileHandleOrPath - Browser: FileHandle, Electron: file path
 * @returns {Promise<string>} - Stable identifier
 */
export const getFileIdentifier = async (fileHandleOrPath) => {
  if (!fileHandleOrPath) {
    throw new Error('getFileIdentifier: no file handle or path provided');
  }
  if (isCapacitorHandle(fileHandleOrPath) || (isElectron() && typeof fileHandleOrPath === 'string')) {
    // Path-string platforms: the path itself is the stable identifier
    return fileHandleOrPath;
  }
  if (fileHandleOrPath && typeof fileHandleOrPath.getFile === 'function') {
    // Browser: use FileHandle's name and lastModified as identifier
    const file = await fileHandleOrPath.getFile();
    return `${file.name}-${file.lastModified}`;
  }
  throw new Error(`getFileIdentifier: unsupported handle/path (got ${typeof fileHandleOrPath})`);
};

/**
 * Get file name
 * @param {FileHandle|string} fileHandleOrPath - Browser: FileHandle, Electron: file path
 * @returns {Promise<string>} - File name
 */
export const getFileName = async (fileHandleOrPath) => {
  if (!fileHandleOrPath) {
    throw new Error('getFileName: no file handle or path provided');
  }
  if (isCapacitorHandle(fileHandleOrPath) || (isElectron() && typeof fileHandleOrPath === 'string')) {
    // Path-string platforms: extract filename from the path
    const parts = fileHandleOrPath.split(/[/\\]/);
    return parts[parts.length - 1];
  }
  if (fileHandleOrPath && typeof fileHandleOrPath.getFile === 'function') {
    // Browser: get name from FileHandle
    const file = await fileHandleOrPath.getFile();
    return file.name;
  }
  if (typeof fileHandleOrPath?.name === 'string') {
    return fileHandleOrPath.name;
  }
  throw new Error(`getFileName: unsupported handle/path (got ${typeof fileHandleOrPath})`);
};

/**
 * Pick a folder (directory)
 * @param {Object} options - Folder picker options
 * @param {string} options.suggestedName - Suggested folder name (Electron only)
 * @param {string} options.defaultPath - Default path (Electron only)
 * @returns {Promise<DirectoryHandle|string>} - Browser: DirectoryHandle, Electron: folder path string
 */
export const pickFolder = async (options = {}) => {
  if (isCapacitor()) {
    // The Universes folder inside the app container IS the workspace — no dialog.
    return await ensureUniversesFolder();
  }
  if (isElectron()) {
    const folderPath = await window.electron.fileSystem.pickFolder(options);
    return folderPath;
  } else if ('showDirectoryPicker' in window) {
    const directoryHandle = await window.showDirectoryPicker({
      mode: 'readwrite',
      ...options
    });
    return directoryHandle;
  } else {
    throw new Error('Directory Picker API not available. Use Electron build or modern browser.');
  }
};

/**
 * List files in a folder matching a pattern
 * @param {DirectoryHandle|string} folderHandleOrPath - Browser: DirectoryHandle, Electron: folder path
 * @param {string} pattern - File pattern to match (e.g., '*.redstring')
 * @returns {Promise<Array<{name: string, handle: FileHandle|string}>>} - List of files
 */
export const listFilesInFolder = async (folderHandleOrPath, pattern = '*') => {
  if (isCapacitorHandle(folderHandleOrPath)) {
    const extension = pattern === '*' ? '' : pattern.replace('*', '');
    return await capListFiles(folderHandleOrPath, extension);
  }
  if (isElectron()) {
    // NOTE: window.electron.fileSystem.listFiles is not exposed in
    // electron/preload.cjs — this Electron branch currently throws.
    // Electron: use fs to list files
    const files = await window.electron.fileSystem.listFiles(folderHandleOrPath, pattern);
    return files.map(fileName => ({
      name: fileName,
      handle: `${folderHandleOrPath}/${fileName}` // Full path as handle
    }));
  } else {
    // Browser: iterate DirectoryHandle
    const files = [];
    for await (const entry of folderHandleOrPath.values()) {
      if (entry.kind === 'file') {
        // Simple pattern matching (e.g., '*.redstring')
        if (pattern === '*' || entry.name.endsWith(pattern.replace('*', ''))) {
          files.push({
            name: entry.name,
            handle: entry // FileHandle
          });
        }
      }
    }
    return files;
  }
};

/**
 * Get or create a file in a folder
 * @param {DirectoryHandle|string} folderHandleOrPath - Browser: DirectoryHandle, Electron: folder path
 * @param {string} filename - Name of the file
 * @param {boolean} create - Whether to create if it doesn't exist (default: true)
 * @returns {Promise<FileHandle|string>} - Browser: FileHandle, Electron: file path string
 */
export const getFileInFolder = async (folderHandleOrPath, filename, create = true) => {
  if (isCapacitorHandle(folderHandleOrPath)) {
    const { directory, path } = parseCapacitorHandle(folderHandleOrPath);
    const handle = makeCapacitorHandle(directory, path ? `${path}/${filename}` : filename);
    if (create && !(await capFileExists(handle))) {
      await capWriteTextFile(handle, '');
    }
    return handle;
  }
  if (isElectron()) {
    // Electron: construct full path
    const filePath = `${folderHandleOrPath}/${filename}`;

    // Check if file exists
    const exists = await window.electron.fileSystem.fileExists(filePath);

    if (!exists && create) {
      // Create empty file
      await window.electron.fileSystem.writeFile(filePath, '');
    }

    return filePath;
  } else {
    // Browser: get FileHandle from DirectoryHandle
    const fileHandle = await folderHandleOrPath.getFileHandle(filename, { create });
    return fileHandle;
  }
};

/**
 * Validate folder access (check read/write permissions)
 * Web only - Electron always has access
 * @param {DirectoryHandle|string} folderHandleOrPath - Browser: DirectoryHandle, Electron: folder path
 * @returns {Promise<boolean>} - True if folder is accessible
 */
export const validateFolderAccess = async (folderHandleOrPath) => {
  if (isCapacitorHandle(folderHandleOrPath)) {
    // Inside our own app container there is no permission model — just make
    // sure the folder exists.
    try {
      await ensureUniversesFolder();
      return true;
    } catch (error) {
      console.error('[FileAccessAdapter] Capacitor folder validation failed:', error);
      return false;
    }
  }
  if (isElectron()) {
    // Electron: check if folder exists and is accessible
    try {
      const exists = await window.electron.fileSystem.folderExists(folderHandleOrPath);
      return exists;
    } catch (error) {
      console.error('[FileAccessAdapter] Folder validation failed:', error);
      return false;
    }
  } else {
    // Browser: check permission state
    try {
      const permission = await folderHandleOrPath.queryPermission({ mode: 'readwrite' });
      return permission === 'granted';
    } catch (error) {
      console.error('[FileAccessAdapter] Folder permission check failed:', error);
      return false;
    }
  }
};

/**
 * Request folder permissions (for restored DirectoryHandles)
 * Web only - Electron doesn't need permission requests
 * @param {DirectoryHandle|string} folderHandleOrPath - Browser: DirectoryHandle, Electron: folder path
 * @returns {Promise<boolean>} - True if permission granted
 */
export const requestFolderPermission = async (folderHandleOrPath) => {
  if (isCapacitorHandle(folderHandleOrPath)) {
    return await validateFolderAccess(folderHandleOrPath);
  }
  if (isElectron()) {
    // Electron: no permission needed, just validate folder exists
    return await validateFolderAccess(folderHandleOrPath);
  } else {
    // Browser: request permission
    try {
      const permission = await folderHandleOrPath.requestPermission({ mode: 'readwrite' });
      return permission === 'granted';
    } catch (error) {
      console.error('[FileAccessAdapter] Permission request failed:', error);
      return false;
    }
  }
};

/**
 * Get folder name from handle/path
 * @param {DirectoryHandle|string} folderHandleOrPath - Browser: DirectoryHandle, Electron: folder path
 * @returns {Promise<string>} - Folder name
 */
export const getFolderName = async (folderHandleOrPath) => {
  if (isCapacitorHandle(folderHandleOrPath)) {
    return UNIVERSES_FOLDER;
  }
  if (isElectron()) {
    // Electron: extract folder name from path
    const parts = folderHandleOrPath.split(/[/\\]/);
    return parts[parts.length - 1] || parts[parts.length - 2]; // Handle trailing slash
  } else {
    // Browser: get name from DirectoryHandle
    return folderHandleOrPath.name;
  }
};

