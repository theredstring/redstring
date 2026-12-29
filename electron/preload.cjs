const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Set by main through webPreferences.additionalArguments: development builds,
// and packaged builds started with REDSTRING_ENABLE_DEBUG_DOWNGRADE=1.
const argv = (typeof process !== 'undefined' && Array.isArray(process.argv)) ? process.argv : [];
const isDevBuild = argv.includes('--redstring-dev');
const debugDowngradeEnabled = argv.includes('--redstring-debug-downgrade');

const updater = {
  onUpdateAvailable: (callback) => {
    ipcRenderer.on('updater:update-available', (_event, info) => callback(info));
  },
  onUpdateNotAvailable: (callback) => {
    ipcRenderer.on('updater:update-not-available', (_event, info) => callback(info));
  },
  onDownloadProgress: (callback) => {
    ipcRenderer.on('updater:download-progress', (_event, data) => callback(data));
  },
  onUpdateReady: (callback) => {
    ipcRenderer.on('updater:update-ready', (_event, info) => callback(info));
  },
  onError: (callback) => {
    ipcRenderer.on('updater:error', (_event, payload) => callback(payload));
  },
  onDiagnosticsUpdated: (callback) => {
    ipcRenderer.on('updater:diagnostics-updated', (_event, payload) => callback(payload));
  },
  onOpenDiagnostics: (callback) => {
    ipcRenderer.on('updater:open-diagnostics', () => callback());
  },
  checkPending: () => ipcRenderer.invoke('updater:check-pending'),
  installUpdate: () => ipcRenderer.send('updater:install'),
  openReleases: () => ipcRenderer.invoke('updater:open-releases'),
  checkNow: () => ipcRenderer.invoke('updater:check-now'),
  clearCache: () => ipcRenderer.invoke('updater:clear-cache'),
  getDiagnostics: () => ipcRenderer.invoke('updater:get-diagnostics'),
  openLog: () => ipcRenderer.invoke('updater:open-log'),
};
if (debugDowngradeEnabled) {
  updater.debugDowngrade = () => ipcRenderer.invoke('updater:debug-downgrade');
}
if (isDevBuild) {
  // Dev-only simulator; main registers its handler only in development.
  updater.__devSimulate = (kind, payload) => ipcRenderer.invoke('updater:__dev:simulate', kind, payload);
}

contextBridge.exposeInMainWorld('electron', {
  sharedLinks: {
    take: () => ipcRenderer.invoke('shared-link:take'),
    onAvailable: (callback) => {
      ipcRenderer.on('shared-link:available', () => callback());
    }
  },
  // .redstring files opened with the app: double-clicked (main holds them until
  // taken) or dropped on the window. Takes a File, never a path: only a File from
  // a real drop has one, so page script can't get a path approved through this.
  openedFiles: {
    take: () => ipcRenderer.invoke('opened-file:take'),
    onAvailable: (callback) => {
      ipcRenderer.on('opened-file:available', () => callback());
    },
    fromDrop: async (file) => ipcRenderer.invoke('opened-file:drop', webUtils.getPathForFile(file))
  },
  // Platform check
  isElectron: true,

  // File System Access. Paths are reachable only inside the Redstring folders
  // or after the user picked them in one of these dialogs.
  fileSystem: {
    pickFile: (options) => ipcRenderer.invoke('file:pick', options),
    pickFolder: (options) => ipcRenderer.invoke('file:pickFolder', options),
    saveAs: (options) => ipcRenderer.invoke('file:saveAs', options),
    readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
    readFileBytes: (filePath) => ipcRenderer.invoke('file:readBytes', filePath),
    writeFile: (filePath, content) => ipcRenderer.invoke('file:write', filePath, content),
    deleteFile: (filePath) => ipcRenderer.invoke('file:delete', filePath),
    fileExists: (filePath) => ipcRenderer.invoke('file:exists', filePath),
    statFile: (filePath) => ipcRenderer.invoke('file:stat', filePath),
    isSameFile: (a, b) => ipcRenderer.invoke('file:isSameFile', a, b),
    folderExists: (folderPath) => ipcRenderer.invoke('file:folderExists', folderPath),
    getPathParent: (filePath) => ipcRenderer.invoke('file:getPathParent', filePath),
    mkdir: (folderPath) => ipcRenderer.invoke('file:mkdir', folderPath),
    showItemInFolder: (filePath) => ipcRenderer.invoke('file:showInFolder', filePath),
  },

  // Earlier copies of universe files, kept by main per universe. Named by
  // universe slug and backup id; no paths.
  backups: {
    snapshot: (slug, filePath) => ipcRenderer.invoke('backups:snapshot', slug, filePath),
    write: (slug, bytes) => ipcRenderer.invoke('backups:write', slug, bytes),
    list: (slug) => ipcRenderer.invoke('backups:list', slug),
    read: (slug, id) => ipcRenderer.invoke('backups:read', slug, id),
    remove: (slug, id) => ipcRenderer.invoke('backups:remove', slug, id),
    usage: () => ipcRenderer.invoke('backups:usage'),
    clear: () => ipcRenderer.invoke('backups:clear'),
    reveal: (slug) => ipcRenderer.invoke('backups:reveal', slug),
  },

  // Persistent Storage (replaces localStorage/IndexedDB)
  storage: {
    // Get default paths
    getPaths: () => ipcRenderer.invoke('storage:getPaths'),
    // Key-value operations (storeName = namespace like 'fileHandles', 'settings', etc.)
    getItem: (storeName, key) => ipcRenderer.invoke('storage:getItem', storeName, key),
    setItem: (storeName, key, value) => ipcRenderer.invoke('storage:setItem', storeName, key, value),
    removeItem: (storeName, key) => ipcRenderer.invoke('storage:removeItem', storeName, key),
    getAll: (storeName) => ipcRenderer.invoke('storage:getAll', storeName),
    setAll: (storeName, data) => ipcRenderer.invoke('storage:setAll', storeName, data),
    clear: (storeName) => ipcRenderer.invoke('storage:clear', storeName),
  },

  // Secrets at rest (C-7): encrypted by the OS keychain via safeStorage and
  // kept outside every storage/file location above.
  secrets: {
    isAvailable: () => ipcRenderer.invoke('secrets:isAvailable'),
    get: (key) => ipcRenderer.invoke('secrets:get', key),
    set: (key, value) => ipcRenderer.invoke('secrets:set', key, value),
    delete: (key) => ipcRenderer.invoke('secrets:delete', key),
  },

  // One-time file:// → app://redstring storage handoff (C-5), consumed by
  // src/main.jsx before the app boots. takeLegacyState() is null once done.
  migration: {
    takeLegacyState: () => ipcRenderer.invoke('migration:takeLegacyState'),
    complete: (result) => ipcRenderer.invoke('migration:complete', result),
  },

  // Clipboard Access
  clipboard: {
    writeText: (text) => ipcRenderer.invoke('clipboard:write', text),
  },

  // GitHub Device Flow (no oauth-server, no client_secret).
  // Main-process proxies the two github.com endpoints because they don't
  // send CORS headers. Returns the parsed JSON response shape directly
  // ({ device_code, user_code, verification_uri, interval, expires_in } or
  //  { access_token, token_type, scope } or { error, error_description }).
  github: {
    requestDeviceCode: (clientId, scope) =>
      ipcRenderer.invoke('github:deviceFlow:requestCode', { clientId, scope }),
    pollDeviceToken: (clientId, deviceCode) =>
      ipcRenderer.invoke('github:deviceFlow:pollToken', { clientId, deviceCode }),
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  },

  // Agent server control
  agent: {
    status: () => ipcRenderer.invoke('agent:status'),
    restart: () => ipcRenderer.invoke('agent:restart'),
    // C-6: { baseUrl, token } — every request to the local agent server
    // carries `X-Redstring-Token: <token>`.
    getConnection: () => ipcRenderer.invoke('agent:getConnection'),
  },

  // The Druid's local models, in development only: Apple's on-device model,
  // or a model server on this machine (see electron/druidBridge.cjs).
  ...(isDevBuild ? {
    druid: {
      afm: (request) => ipcRenderer.invoke('druid:afm', request),
      chat: (endpoint, body) => ipcRenderer.invoke('druid:chat', { endpoint, body }),
    },
  } : {}),

  // App lifecycle — quit-flush handshake. Main intercepts window close,
  // asks the renderer to flush unsaved changes, and waits for confirmation
  // (bounded by a main-side timeout) before destroying the window.
  lifecycle: {
    onFlushBeforeQuit: (callback) => {
      ipcRenderer.on('app:flush-before-quit', () => callback());
    },
    notifyFlushComplete: () => ipcRenderer.send('app:flush-complete'),
    // "Save changes?" is up: wait for it, with no deadline.
    holdClose: () => ipcRenderer.send('app:close-hold'),
    // They chose Cancel (or the save they chose didn't land): stay open.
    cancelClose: () => ipcRenderer.send('app:close-cancel'),
  },

  // Native application menu → renderer.
  //
  // The Edit menu's Undo/Redo used to be Chromium's `role: 'undo'`/`'redo'`,
  // which drive the focused text field's edit history and have never had any
  // idea what a graph is. Selecting them with the canvas focused appeared to do
  // nothing — the one visible Undo in the desktop app, silently not undoing
  // your work. They send a command through here instead, and the renderer
  // decides which history is meant.
  menu: {
    onCommand: (callback) => {
      ipcRenderer.on('menu:command', (_event, command) => callback(command));
    },
  },

  // Auto-updater
  updater
});
