/**
 * Universe Backend Service
 *
 * This is the TRUE backend for universe management that should run independently
 * of any UI components. All universe operations should go through this service.
 *
 * The UI (UniverseManager.jsx) should ONLY display data and call these methods.
 */

// `saveCoordinator` is imported statically (alongside GitSyncEngine, which
// already pulls this module into the graph) specifically so the load gate can
// be armed SYNCHRONOUSLY at the top of loadUniverseData. A dynamic import would
// yield first, leaving a window where a store mutation could still schedule a
// save against pre-load content.
import { GitSyncEngine, saveCoordinator as loadGateCoordinator } from '../backend/sync/index.js';
import { persistentAuth } from '../backend/auth/index.js';
import { SemanticProviderFactory } from '../backend/git/index.js';
import startupCoordinator from './startupCoordinator.js';
import { exportToRedstring, importFromRedstring, downloadRedstringFile, validateFormatVersion, getRedstringStats } from '../formats/redstringFormat.js';
import { deriveNewUniverse, nameUniverseThing } from '../formats/universeIdentity.js';
import { syncMerge, summarizeSide, documentChanged } from '../formats/syncMerge.js';
import { planMerge, mergeOntoCanvas, bringInRemote, primeImageRefs } from './remoteMerge.js';
import { slotsHaveEqualKnowledge } from './semanticHash.js';
import { serializeRedstring, parseRedstringBytes, bytesToTextIfSmall, isBlankBytes } from '../formats/universeBytes.js';
import { countUserPrototypes, isRecognizedShape, isEffectivelyEmpty } from '../formats/userDataCounts.js';
import { checkDestinationBeforeEmptyWrite, isConfirmedNotFound } from './emptyWriteGuard.js';
import { queueCloudPush, loadFromCloud, readCloudCopy, decideCloudLoad, markCloudConflict, markCloudOffline, pushCloudNow, cloudOwnership, noteCloudSaved, currentAccountId } from './accounts/cloudSlot.js';
import { noteMirrorEdit, clearMirrorEdit } from './gitMirror.js';
import { decideSlotConflict } from './slotConflictDecision.js';
import repoDiscoveryCache from './repoDiscoveryCache.js';
import { freeRepoTarget } from './universeUpload.js';
import { noteUniverseSaved, backUpNow, readBackup } from './universeBackups.js';
import {
  createUniverseConfigFromDiscovered,
  listUniverseFiles,
  withCounts,
  hydrateUniverseCounts
} from './universeDiscovery.js';
import { v4 as uuidv4 } from 'uuid';
import {
  getCurrentDeviceConfig,
  shouldUseGitOnlyMode,
  getOptimalDeviceConfig,
  hasCapability
} from '../utils/deviceDetection.js';
import { oauthFetch } from './bridgeConfig.js';
import { storageWrapper } from '../utils/storageWrapper.js';
import { clearSharedLinkFromAddress, parseSharedLink, readSharedLinkFromAddress, replaceSharedLinkInAddress } from './sharedLink.js';
import { describeSharedLinkFailure, fetchSharedUniverse, suggestUniverseNameFromUrl } from './externalUniverseLoader.js';
import { isReadOnlyUniverseOpen, setReadOnlyFailure, setReadOnlyUniverse } from '../store/readOnlyUniverse.js';
import {
  storeFileHandleMetadata,
  getFileHandleMetadata,
  getAllFileHandleMetadata,
  attemptRestoreFileHandle,
  verifyFileHandleAccess,
  checkFileHandlePermission,
  requestFileHandlePermission,
  touchFileHandle,
  removeFileHandleMetadata
} from './fileHandlePersistence.js';
import {
  isElectron,
  hasFileSystemAccess,
  pickFile,
  pickSaveLocation,
  readFileBytes,
  writeFile,
  fileExists,
  statFile,
  getFileIdentifier,
  getFileName
} from '../utils/fileAccessAdapter.js';
import { askConfirm, hasAppDialogHost } from '../components/shared/appDialogs.js';
import { isVerbose } from '../utils/verboseLog.js';
import {
  isCapacitor,
  isCapacitorHandle,
  usesPathHandles,
  usesDeviceFlowAuth,
  universeFileHandle,
  ensureUniversesFolder
} from '../utils/capacitorAdapter.js';

const { log: __umNativeLog, warn: __umNativeWarn, error: __umNativeError } = console;
// Routine lifecycle chatter is gated (see utils/verboseLog.js); the load-timing
// line, warnings and errors always print.
/** How often the active universe's repository is checked for others' saves. */
const REMOTE_WATCH_INTERVAL_MS = 30000;

/**
 * Development only: send every Git-linked universe on this origin to a local
 * test host instead of GitHub (scripts/fake-forge.mjs, set up by
 * src/dev/devForge.js), through either the Gitea or the GitHub provider
 * (`api`). Each dev-server port is its own origin with its own storage, so two
 * ports are two devices sharing one repository. Never active in a build: Vite
 * replaces import.meta.env.DEV with false.
 */
export function usesDevForge() {
  return !!devForgeConfig();
}

/** Provider settings for the dev host (see devForgeConfig). */
export function devForgeProvider(forge) {
  return forge.api === 'github'
    ? { type: 'github', apiBase: `${forge.endpoint}/github`, token: forge.token, authMethod: 'oauth' }
    : { type: 'gitea', endpoint: forge.endpoint, token: forge.token, authMethod: 'gitea' };
}

function devForgeConfig() {
  try {
    if (!import.meta.env?.DEV || typeof window === 'undefined') return null;
    const config = JSON.parse(window.localStorage.getItem('redstring:dev-forge') || 'null');
    return config?.endpoint && config?.token ? config : null;
  } catch (_) {
    return null;
  }
}

const umLog = (...args) => { if (isVerbose()) __umNativeLog.call(console, '[UniverseBackend]', ...args); };
const umInfo = (...args) => __umNativeLog.call(console, '[UniverseBackend]', ...args);
const umWarn = (...args) => __umNativeWarn.call(console, '[UniverseBackend]', ...args);
const umError = (...args) => __umNativeError.call(console, '[UniverseBackend]', ...args);

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * One log line per universe load saying where the time went, e.g.
 * `[LoadTiming] my-universe: check reads 1180ms, compare 420ms, reads 3ms
 * (reused), sync 40ms — total 1650ms`. Loading a large universe linked to
 * both a file and a repository takes seconds, and without this the only
 * evidence is a stopwatch.
 */
const createLoadTiming = (label) => {
  const start = nowMs();
  let last = start;
  const steps = [];
  return {
    step(name, note) {
      const now = nowMs();
      steps.push(`${name} ${Math.round(now - last)}ms${note ? ` (${note})` : ''}`);
      last = now;
    },
    done(outcome) {
      const total = Math.round(nowMs() - start);
      umInfo(`[LoadTiming] ${label}: ${steps.join(', ') || 'no steps'} — total ${total}ms${outcome ? ` (${outcome})` : ''}`);
    }
  };
};

// Storage keys
const STORAGE_KEYS = {
  UNIVERSES_LIST: 'unified_universes_list',
  ACTIVE_UNIVERSE: 'active_universe_slug',
  UNIVERSE_FILE_HANDLES: 'universe_file_handles'
};

// Source of truth constants
const SOURCE_OF_TRUTH = {
  LOCAL: 'local',
  GIT: 'git',
  BROWSER: 'browser',
  // Redstring Cloud (src/services/accounts/cloudSlot.js). This device's copy is
  // the local file if one is linked, otherwise browser storage; the cloud copy
  // is the truth, and every upload carries a version check.
  CLOUD: 'cloud'
};

/** How long a state Git refused for size waits before it's kept in browser storage. */
const HELD_SAVE_DEBOUNCE_MS = 3000;

const LOCAL_FILE_ERROR = {
  PERMISSION: 'LOCAL_FILE_PERMISSION',
  MISSING: 'LOCAL_FILE_MISSING',
  NOT_FOUND: 'LOCAL_FILE_NOT_FOUND',
  // The file is there but couldn't be read or understood (half-synced by a
  // cloud drive, cut off mid-write, written by a newer Redstring).
  UNREADABLE: 'LOCAL_FILE_UNREADABLE',
  // The browser never answered a call on the file (finding, opening or
  // reading it), so after LOCAL_FILE_STALL_MS the read gave up.
  UNRESPONSIVE: 'LOCAL_FILE_UNRESPONSIVE'
};

/**
 * The longest a browser file call in a local read may go unanswered. A healthy
 * read of even a large universe takes a second or two; a call the browser
 * never answers used to keep the loading screen up for good. It bounds only
 * the browser's own calls, never a permission prompt (that waits on the person)
 * and never parsing.
 */
export const LOCAL_FILE_STALL_MS = 20000;

/** SHA-256 of a file's bytes, as hex, or null where WebCrypto isn't available. */
async function hashFileBytes(content) {
  try {
    // Tagged rather than instanceof: bytes can come from another realm (a worker).
    const bytes = Object.prototype.toString.call(content) === '[object Uint8Array]' ? content
      : typeof content === 'string' ? new TextEncoder().encode(content) : null;
    const subtle = globalThis.crypto?.subtle;
    if (!bytes || !subtle) return null;
    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    let hex = '';
    for (const b of digest) hex += b.toString(16).padStart(2, '0');
    return hex;
  } catch (_) {
    return null;
  }
}

function createLocalFileError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Do two gitRepo configs point at the same file in the same repository?
 * Both repo and file must match; a missing side is never "the same".
 */
export function isSameGitTarget(a, b) {
  const repoKey = (gitRepo) => {
    const linked = gitRepo?.linkedRepo;
    if (typeof linked === 'string' && linked.includes('/')) return linked.toLowerCase();
    if (linked?.user && linked?.repo) return `${linked.user}/${linked.repo}`.toLowerCase();
    return null;
  };
  const fileKey = (gitRepo) => {
    const folder = String(gitRepo?.universeFolder || '').replace(/^\/+|\/+$/g, '');
    const file = String(gitRepo?.universeFile || '').replace(/^\/+/, '');
    if (!file) return null;
    return `${folder}/${file}`.toLowerCase();
  };
  const repoA = repoKey(a);
  const repoB = repoKey(b);
  const fileA = fileKey(a);
  const fileB = fileKey(b);
  return !!(repoA && repoB && fileA && fileB && repoA === repoB && fileA === fileB);
}

/** A finished universe file handed over by autosave: non-empty bytes, or (from an older caller) text. */
const isUsableSerializedFile = (data) => {
  if (typeof data === 'string') return data.length > 0;
  return Object.prototype.toString.call(data) === '[object Uint8Array]' && data.length > 0;
};

class UniverseBackend {
  constructor() {

    // Core universe state (from universeManager)
    this.universes = new Map(); // slug -> universe config
    this.activeUniverseSlug = null;

    // File and Git engine management
    this.fileHandles = new Map(); // slug -> FileSystemFileHandle
    // slug -> reason. The linked file is there but its last read failed, so
    // nothing may write to it: the other copy loaded in its place may be older,
    // and writing it would replace whatever the file holds. Cleared when the
    // file reads again or the person picks a file (setFileHandle).
    this.unreadableLocalFiles = new Map();
    // slug -> { size, mtimeMs, hash }: the linked file as this device last read
    // or wrote it. A different file on disk at the next save means something
    // else saved it (another device through a synced folder, another app).
    this.localFileStamps = new Map();
    // Slugs whose linked file holds a save from elsewhere that the person
    // hasn't chosen between: nothing writes to it until they do.
    this.changedLocalFiles = new Set();
    this._askingAboutLocalFile = new Set();
    // slug -> promise: a check, its write and the new stamp run one at a time,
    // so a check never lands between a write and its stamp.
    this._localFileQueues = new Map();
    this.gitSyncEngines = new Map(); // slug -> GitSyncEngine
    // slug -> { sha, nodeCount, ts } from direct provider reads that bypass
    // the engine (loadFromGitDirect). Seeded into the engine at creation so
    // its first-contact check knows the remote was already read this session.
    this.remoteObservations = new Map();

    // Status and initialization
    this.statusHandlers = new Set();
    this.isInitialized = false;
    this.initializationPromise = null;
    this.autoSetupScheduled = false;
    this.authStatus = null;
    this.loggedMergeWarning = false;

    // Background load tracking to prevent race conditions
    this.pendingBackgroundLoadId = null;

    // Refcount of in-flight loadUniverseData reads. Refcounted, not boolean:
    // the boot race deliberately runs two overlapping loads when the first
    // exceeds LOAD_TIMEOUT_MS. See `_isLoadInFlight`.
    this.loadsInFlight = 0;

    // A universe open read-only, from a shared link: its content, by slug, what
    // to come back to, and whether this page booted straight into one.
    this.readOnlyStates = new Map();
    this.readOnlyReturnSlug = null;
    this.bootVisit = false;
    // slug -> { promise, allowPermissionPrompt } for reads currently running,
    // so two callers asking for the same universe share one read instead of
    // racing two. See loadUniverseData.
    this._inFlightLoads = new Map();

    // Device configuration
    this.deviceConfig = null;
    this.isGitOnlyMode = false;

    // Process watchdog
    this.watchdogInterval = null;
    this.watchdogDelay = 60000;

    // Store operations (injected)
    this.storeOperations = null;

    // Git operation tracking for dashboard
    this.gitOperationStatus = new Map();
    this.globalGitStatus = {
      isConnected: false,
      lastConnection: null,
      totalUniverses: 0,
      syncedUniverses: 0,
      pendingOperations: 0,
      lastGlobalSync: null
    };

    this.persistentStorageRequested = false;
    this.lastAuthEngineSetup = 0;
    this.pendingPrimarySelection = new Set();
    // Set when a universe loads empty but its repository history still holds
    // work. Keeps the offer from being raised twice for the same universe.
    this.pendingRestoreOffer = null;
    this.secondarySyncTimestamps = new Map();
    this.restoreHandlesPromise = null;

    // Load universes from storage

    this.loadFromStorage();


    // Initialize device config after a brief delay
    setTimeout(() => {
      this.initializeDeviceConfig();
    }, 100);

    // Attempt to restore file handles immediately (reduced delay to prevent race conditions)
    // File handles need to be restored before the UI tries to access them
    this.scheduleRestoreFileHandles(10);

  }

  scheduleRestoreFileHandles(delay = 200) {
    if (this.restoreHandlesPromise) {
      return;
    }
    this.restoreHandlesPromise = new Promise((resolve) => {
      setTimeout(() => {
        this.restoreFileHandles()
          .catch(error => {
            umWarn('[UniverseBackend] Delayed restoreFileHandles failed:', error);
          })
          .finally(() => {
            resolve();
          });
      }, delay);
    });
  }

  // ========== CORE UNIVERSE MANAGEMENT METHODS (from universeManager) ==========

  /**
   * Load universes from storage
   */
  loadFromStorage() {
    try {
      const saved = storageWrapper.getItem(STORAGE_KEYS.UNIVERSES_LIST);
      const activeSlug = storageWrapper.getItem(STORAGE_KEYS.ACTIVE_UNIVERSE);

      if (saved) {
        let universesList;
        try {
          universesList = JSON.parse(saved);
        } catch (parseError) {
          // The registry JSON is corrupt. Back it up before anything can
          // overwrite it — files and IndexedDB blobs still exist on disk and
          // can be recovered by hand from this backup. Losing the registry
          // silently orphans every universe.
          const backupKey = `${STORAGE_KEYS.UNIVERSES_LIST}_corrupt_${Date.now()}`;
          try { storageWrapper.setItem(backupKey, saved); } catch (_) { /* best effort */ }
          umError(`[UniverseBackend] Universe registry is corrupt — backed up to ${backupKey} before recovery`);
          throw parseError;
        }
        if (Array.isArray(universesList)) {
          universesList.forEach(universe => {
            // Isolate per-entry normalization: one malformed universe (e.g. a
            // non-string localFile.path that throws in sanitizeFileName) must
            // not take down the whole list and trigger createSafeDefaultUniverse,
            // which would overwrite every other universe's registry entry.
            try {
              this.universes.set(universe.slug, this.safeNormalizeUniverse(universe));
            } catch (entryError) {
              umWarn(`[UniverseBackend] Skipping malformed universe entry "${universe?.slug}":`, entryError?.message || entryError);
            }
          });
        }
      }

      // Load file handles info
      try {
        const fileHandlesInfo = storageWrapper.getItem(STORAGE_KEYS.UNIVERSE_FILE_HANDLES);
        if (fileHandlesInfo) {
          const handlesData = JSON.parse(fileHandlesInfo);
          Object.keys(handlesData).forEach(slug => {
            const universe = this.universes.get(slug);
            if (universe && handlesData[slug]) {
              this.updateUniverse(slug, {
                localFile: {
                  ...universe.localFile,
                  hadFileHandle: true,
                  lastFilePath: handlesData[slug].path || universe.localFile.path,
                  displayPath: handlesData[slug].displayPath || handlesData[slug].path || universe.localFile.displayPath
                }
              });
            }
          });
        }
      } catch (error) {
        umWarn('[UniverseBackend] Failed to load file handles info:', error);
      }

      // Recovery only: if a returning user's registry vanished (cleared
      // storage, key migration), recreate a default so their session works.
      // First-time users get NO preloaded universe — onboarding must create
      // one through an explicit linking choice (folder, git, or browser).
      // A preloaded empty universe interferes with linking flows: it races
      // git imports and can save empty state over real data.
      if (this.universes.size === 0 && this.hasCompletedOnboarding()) {
        this.createSafeDefaultUniverse();
      }

      // Set active universe (null when no universes exist yet)
      this.activeUniverseSlug = activeSlug && this.universes.has(activeSlug)
        ? activeSlug
        : (this.universes.keys().next().value || null);

      umLog('[UniverseBackend] Loaded', this.universes.size, 'universes, active:', this.activeUniverseSlug);
    } catch (error) {
      umError('[UniverseBackend] Failed to load from storage:', error);
      if (this.hasCompletedOnboarding()) {
        this.createSafeDefaultUniverse();
      }
    }
  }

  /**
   * Save universes to storage
   */
  saveToStorage() {
    try {
      // A universe open read-only is never remembered: it only lives in this session.
      const universesList = Array.from(this.universes.values()).filter(universe => !universe.readOnly).map(universe => {
        const { localFile, ...rest } = universe;
        return {
          ...rest,
          localFile: {
            enabled: localFile.enabled,
            path: localFile.path,
            displayPath: localFile.displayPath,
            hadFileHandle: localFile.hadFileHandle,
            lastFilePath: localFile.lastFilePath,
            lastSaved: localFile.lastSaved,
            lastSavedUserNodes: localFile.lastSavedUserNodes,
            fileHandleStatus: localFile.fileHandleStatus,
            unavailableReason: localFile.unavailableReason
          }
        };
      });

      storageWrapper.setItem(STORAGE_KEYS.UNIVERSES_LIST, JSON.stringify(universesList));
      // The next launch comes back to your universe, not the one you're viewing.
      const viewing = this.bootVisit || this.getActiveUniverse()?.readOnly;
      storageWrapper.setItem(STORAGE_KEYS.ACTIVE_UNIVERSE, viewing ? this.readOnlyReturnSlug : this.activeUniverseSlug);

      // Save file handles info
      const fileHandlesInfo = {};
      this.fileHandles.forEach((handle, slug) => {
        // handle is a string path in Electron, FileSystemFileHandle in browser, or null
        // null can be stored when a universe is created in browser mode (no file.path)
        const handleName = handle && typeof handle === 'object' ? handle.name : undefined;
        fileHandlesInfo[slug] = {
          path: handleName || this.universes.get(slug)?.localFile?.path || `${slug}.redstring`,
          displayPath: this.universes.get(slug)?.localFile?.displayPath || handleName || `${slug}.redstring`,
          hasHandle: !!handle
        };
      });
      storageWrapper.setItem(STORAGE_KEYS.UNIVERSE_FILE_HANDLES, JSON.stringify(fileHandlesInfo));

      if (storageWrapper.shouldUseMemoryStorage()) {
        storageWrapper.warnAboutDataLoss();
      }
    } catch (error) {
      umError('[UniverseBackend] Failed to save to storage:', error);
    }
  }

  /**
   * Safe universe normalization (prevents startup recursion)
   */
  safeNormalizeUniverse(universe = {}) {
    const {
      raw: incomingRaw,
      localFile: incomingLocalFile = {},
      gitRepo: incomingGitRepo = {},
      browserStorage: incomingBrowserStorage = {},
      metadata: incomingMetadata = {},
      sources: incomingSources,
      created: createdAt,
      lastModified: lastModifiedAt,
      ...rest
    } = universe || {};

    const slug = rest.slug || universe.slug || 'universe';
    const name = rest.name || universe.name || 'Universe';

    const rawLocalPath = incomingLocalFile?.path || `${name}.redstring`;
    // Preserve absolute filesystem paths in Electron — sanitizeFileName replaces
    // slashes and other path separators, corrupting "/Users/..." → "Users-..."
    const isAbsolutePath = typeof rawLocalPath === 'string' &&
      (rawLocalPath.startsWith('/') || /^[A-Z]:[\\\/]/i.test(rawLocalPath));
    // Capacitor handles ('capacitor://Documents/...') are equally path-like and
    // must survive sanitizeFileName untouched.
    const sanitizedLocalPath = ((isElectron() && isAbsolutePath) || isCapacitorHandle(rawLocalPath))
      ? rawLocalPath
      : this.sanitizeFileName(rawLocalPath);

    const normalizedLocalFile = {
      enabled: incomingLocalFile?.enabled ?? true,
      path: sanitizedLocalPath,
      displayPath: incomingLocalFile?.displayPath || incomingLocalFile?.lastFilePath || incomingLocalFile?.path || sanitizedLocalPath,
      hadFileHandle: incomingLocalFile?.hadFileHandle ?? false,
      lastFilePath: incomingLocalFile?.lastFilePath || sanitizedLocalPath,
      lastSaved: incomingLocalFile?.lastSaved
        ?? rest?.localFile?.lastSaved
        ?? incomingRaw?.localFile?.lastSaved
        ?? null,
      // How many things the user had made at the last successful write (see
      // _hasSavedContent). Absent on universes saved before it was recorded.
      lastSavedUserNodes: incomingLocalFile?.lastSavedUserNodes
        ?? rest?.localFile?.lastSavedUserNodes
        ?? incomingRaw?.localFile?.lastSavedUserNodes,
      fileHandleStatus: incomingLocalFile?.fileHandleStatus || null,
      unavailableReason: incomingLocalFile?.unavailableReason || null
    };

    const resolvedGitRepo = typeof incomingGitRepo === 'object' && incomingGitRepo !== null
      ? incomingGitRepo
      : {};

    const resolvedLinkedRepo = resolvedGitRepo.linkedRepo || rest.linkedRepo || null;
    // Invariant: if a repo is linked, the slot is enabled. Self-heals universes
    // corrupted by a prior bug where setPrimaryStorage('local') disabled the git
    // slot while leaving linkedRepo set, which later caused removeLocalFileLink
    // to fall through to BROWSER and show "Connect" instead of restoring git.
    const baseEnabled = resolvedGitRepo.enabled ?? false;
    const healedEnabled = !!resolvedLinkedRepo || baseEnabled;
    if (healedEnabled && !baseEnabled) {
      umWarn(`[UniverseBackend] Healed gitRepo.enabled for ${slug}: linkedRepo set but enabled was false`);
    }

    const normalizedGitRepo = {
      ...resolvedGitRepo,
      enabled: healedEnabled,
      linkedRepo: resolvedLinkedRepo,
      schemaPath: resolvedGitRepo.schemaPath || rest.schemaPath || 'schema',
      universeFolder: resolvedGitRepo.universeFolder !== undefined
        ? resolvedGitRepo.universeFolder
        : rest.universeFolder !== undefined
          ? rest.universeFolder
          : slug,
      universeFile: resolvedGitRepo.universeFile !== undefined
        ? resolvedGitRepo.universeFile
        : rest.universeFile !== undefined
          ? rest.universeFile
          : `${slug}.redstring`,
      priority: resolvedGitRepo.priority || 'secondary'
    };

    const resolvedBrowserStorage = typeof incomingBrowserStorage === 'object' && incomingBrowserStorage !== null
      ? incomingBrowserStorage
      : {};

    const normalizedBrowserStorage = {
      ...resolvedBrowserStorage,
      enabled: resolvedBrowserStorage.enabled ?? true,
      role: resolvedBrowserStorage.role || 'fallback',
      key: resolvedBrowserStorage.key || `universe_${slug}`
    };

    const resolvedMetadata = typeof incomingMetadata === 'object' && incomingMetadata !== null
      ? incomingMetadata
      : {};

    const created = createdAt || resolvedMetadata.created || (incomingRaw?.created) || new Date().toISOString();
    const lastModified = lastModifiedAt || resolvedMetadata.lastModified || (incomingRaw?.lastModified) || created;

    const normalizedMetadata = {
      ...resolvedMetadata,
      created,
      lastModified
    };

    const rawBase = (typeof incomingRaw === 'object' && incomingRaw !== null)
      ? incomingRaw
      : {};

    const mergedRaw = {
      ...rawBase,
      ...rest,
      localFile: {
        ...(rawBase.localFile || {}),
        ...incomingLocalFile,
        ...normalizedLocalFile
      },
      gitRepo: {
        ...(rawBase.gitRepo || {}),
        ...resolvedGitRepo,
        ...normalizedGitRepo
      },
      browserStorage: {
        ...(rawBase.browserStorage || {}),
        ...resolvedBrowserStorage,
        ...normalizedBrowserStorage
      },
      metadata: {
        ...(rawBase.metadata || {}),
        ...resolvedMetadata,
        ...normalizedMetadata
      }
    };
    delete mergedRaw.raw;

    const sources = Array.isArray(incomingSources)
      ? incomingSources
      : Array.isArray(rawBase.sources)
        ? rawBase.sources
        : [];
    mergedRaw.sources = sources;
    mergedRaw.created = created;
    mergedRaw.lastModified = lastModified;
    mergedRaw.sourceOfTruth = rest.sourceOfTruth || rawBase.sourceOfTruth || 'local';

    return {
      slug,
      name,
      sourceOfTruth: rest.sourceOfTruth || rawBase.sourceOfTruth || 'local',
      localFile: normalizedLocalFile,
      gitRepo: normalizedGitRepo,
      browserStorage: normalizedBrowserStorage,
      metadata: normalizedMetadata,
      sources,
      created,
      lastModified,
      raw: mergedRaw,
      // Redstring Cloud slot (src/services/accounts/cloudSlot.js). Only kept when set.
      ...(mergedRaw.cloud && typeof mergedRaw.cloud === 'object' ? { cloud: mergedRaw.cloud } : {}),
      ...(mergedRaw.readOnly ? { readOnly: mergedRaw.readOnly } : {})
    };
  }

  /**
   * True when this browser has completed (or dismissed) onboarding before.
   * Distinguishes "returning user whose registry was lost" (recreate a
   * default universe) from "genuine first launch" (create nothing — the
   * onboarding flow owns universe creation).
   *
   * The welcome flag is written both unscoped and scoped (session/test-mode
   * prefixes), so scan for any key ending in the base name.
   */
  hasCompletedOnboarding() {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    try {
      if (localStorage.getItem('redstring-welcome-seen') === 'true') return true;
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.endsWith('redstring-welcome-seen') || key.endsWith('redstring_workspace_folder_path'))) {
          return true;
        }
      }
    } catch (_) { /* storage unavailable — treat as first launch */ }
    return false;
  }

  /**
   * Create safe default universe
   */
  createSafeDefaultUniverse() {
    // Check if we are in an isolated session
    let sessionParam = null;
    if (typeof window !== 'undefined') {
      sessionParam = new URLSearchParams(window.location.search).get('session');
    }

    if (sessionParam) {
      umLog(`[UniverseBackend] Session parameter '${sessionParam}' detected, suppressing default universe auto-load`);
      return;
    }

    const defaultUniverse = {
      slug: 'universe',
      name: 'Universe',
      sourceOfTruth: 'local',
      localFile: { enabled: true, path: 'Universe.redstring' },
      gitRepo: { enabled: false, linkedRepo: null, schemaPath: 'schema' },
      browserStorage: { enabled: true, role: 'fallback' },
      sources: []
    };

    this.universes.set('universe', this.safeNormalizeUniverse(defaultUniverse));
    this.activeUniverseSlug = 'universe';
    this.saveToStorage();

    if (this.storeOperations?.loadUniverseFromFile) {
      const emptyState = this.createEmptyState();
      emptyState._universeSlug = 'universe';
      try {
        this.storeOperations.loadUniverseFromFile(emptyState);
        umLog('[UniverseBackend] Initialized graph store with empty state for safe default universe');
      } catch (error) {
        umWarn('[UniverseBackend] Failed to initialize graph store for safe default universe:', error);
      }
    }

    umLog('[UniverseBackend] Created safe default universe during startup');
  }

  /**
   * Sanitize file names
   */
  sanitizeFileName(name) {
    return name
      .replace(/[^a-zA-Z0-9-_\.]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .replace(/\.redstring$/, '') + '.redstring';
  }

  /**
   * Generate a universe filename that no other universe is already using.
   *
   * Slugs are deduped but filenames were not — two universes named "Universe"
   * would both target `Universe.redstring`, and the workspace-folder save
   * fallback (which looks files up by name) would let one universe overwrite
   * the other's file.
   */
  generateUniqueFileName(name) {
    const taken = new Set();
    for (const u of this.universes.values()) {
      const p = u?.localFile?.path || u?.localFile?.fileName;
      if (typeof p === 'string' && p) {
        taken.add(p.split(/[/\\]/).pop().toLowerCase());
      }
    }
    const base = this.sanitizeFileName(name);
    if (!taken.has(base.toLowerCase())) return base;
    const stem = base.replace(/\.redstring$/, '');
    for (let i = 1; i < 1000; i++) {
      const candidate = `${stem}-${i}.redstring`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${stem}-${Date.now()}.redstring`;
  }

  /**
   * Generate unique slug
   */
  generateUniqueSlug(name) {
    let baseSlug = String(name || 'universe').toLowerCase()
      .replace(/[^a-z0-9-_]/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .substring(0, 50) || 'universe';

    const existingLower = new Set();
    for (const key of this.universes.keys()) {
      if (typeof key === 'string') {
        existingLower.add(key.toLowerCase());
      }
    }

    if (!existingLower.has(baseSlug)) {
      return baseSlug;
    }

    let slug = baseSlug;
    let counter = 1;
    while (existingLower.has(slug.toLowerCase())) {
      slug = `${baseSlug}-${counter}`;
      counter++;
    }

    return slug;
  }

  /**
   * Resolve universe entry (case-insensitive)
   */
  resolveUniverseEntry(slug) {
    if (!slug) return null;
    if (this.universes.has(slug)) {
      return { key: slug, universe: this.universes.get(slug) };
    }

    const target = String(slug).toLowerCase();
    for (const [key, value] of this.universes.entries()) {
      if (typeof key === 'string' && key.toLowerCase() === target) {
        return { key, universe: value };
      }
    }
    return null;
  }

  /**
   * Create empty universe state
   */
  createEmptyState() {
    return {
      graphs: new Map(),
      nodePrototypes: new Map(),
      edges: new Map(),
      openGraphIds: [],
      activeGraphId: null,
      activeDefinitionNodeId: null,
      expandedGraphIds: new Set(),
      rightPanelTabs: [{ type: 'home', isActive: true }],
      savedNodeIds: new Set(),
      savedGraphIds: new Set(),
      showConnectionNames: true
    };
  }

  /**
   * Initialize device configuration
   */
  initializeDeviceConfig() {
    if (this._initializingDeviceConfig) {
      umWarn('[UniverseBackend] Device config initialization already in progress, skipping');
      return;
    }

    this._initializingDeviceConfig = true;

    try {
      const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
      const screenWidth = window.screen?.width || 1920;
      const isMobile = /android|webos|iphone|ipod|blackberry|iemobile|opera mini/i.test(navigator.userAgent.toLowerCase());
      const isTablet = /ipad|android(?!.*mobile)|kindle|silk|playbook|bb10/i.test(navigator.userAgent.toLowerCase()) ||
        (/macintosh/i.test(navigator.userAgent.toLowerCase()) && isTouch);
      const isSmallScreen = screenWidth <= 768;
      const isMediumScreen = screenWidth <= 1024;

      // Capacitor/iOS looks like a phone to every heuristic below, but it has
      // real native file access via the app's Documents container — it must
      // keep the touch UI while staying on local-file storage.
      const nativeShell = isCapacitor();
      const hasFileAccess = isElectron() || nativeShell || hasFileSystemAccess();
      const shouldUseGitOnly = !nativeShell &&
        (isMobile || isTablet || !hasFileAccess || (isTouch && isMediumScreen));

      this.deviceConfig = {
        gitOnlyMode: shouldUseGitOnly,
        sourceOfTruth: shouldUseGitOnly ? 'git' : 'local',
        enableLocalFileStorage: !shouldUseGitOnly && hasFileAccess,
        touchOptimizedUI: isTouch,
        compactInterface: isMobile,
        autoSaveFrequency: isMobile ? 2000 : 1000,
        deviceInfo: {
          type: isMobile ? 'mobile' : isTablet ? 'tablet' : 'desktop',
          isMobile,
          isTablet,
          isTouchDevice: isTouch,
          screenWidth,
          supportsFileSystemAPI: hasFileAccess,
          isElectron: isElectron(),
          isCapacitor: nativeShell
        }
      };

      this.isGitOnlyMode = shouldUseGitOnly;
      this.watchdogDelay = this.deviceConfig.autoSaveFrequency * 60;

      umLog('[UniverseBackend] Device config initialized:', {
        deviceType: this.deviceConfig.deviceInfo.type,
        gitOnlyMode: this.isGitOnlyMode,
        sourceOfTruth: this.deviceConfig.sourceOfTruth
      });
    } catch (error) {
      umError('[UniverseBackend] Device config initialization failed:', error);
      this.deviceConfig = {
        gitOnlyMode: false,
        sourceOfTruth: 'local',
        touchOptimizedUI: false,
        autoSaveFrequency: 1000,
        enableLocalFileStorage: true,
        compactInterface: false,
        deviceInfo: { isMobile: false, isTablet: false, type: 'desktop', isTouchDevice: false, screenWidth: 1920, supportsFileSystemAPI: true }
      };
      this.isGitOnlyMode = false;
    } finally {
      this._initializingDeviceConfig = false;
    }
  }

  /**
   * Initialize background sync
   */
  async initializeBackgroundSync() {
    umLog('[UniverseBackend] ========== INITIALIZE BACKGROUND SYNC CALLED ==========');
    try {
      umLog('[UniverseBackend] Initializing background sync services...');

      // Request persistent storage early — without this, iOS WebKit (and
      // Chrome on iOS, which is WebKit-based) can evict IndexedDB after 7
      // days of inactivity, or under storage pressure. On mobile / git-only
      // mode there's no file handle, so the original call site at
      // setLinkedLocalFile is never reached, leaving IndexedDB unprotected.
      if (!isElectron() && typeof navigator !== 'undefined' && navigator.storage?.persist && !this.persistentStorageRequested) {
        try {
          const granted = await navigator.storage.persist();
          umLog(`[UniverseBackend] Persistent storage ${granted ? 'granted' : 'not granted (storage may be evicted)'}`);
        } catch (err) {
          umWarn('[UniverseBackend] navigator.storage.persist failed:', err);
        } finally {
          this.persistentStorageRequested = true;
        }
      }

      // Ensure auth state is fully loaded before proceeding
      await persistentAuth.ensureAuthStateLoaded().catch(err => {
        umWarn('[UniverseBackend] Failed to load auth state in background sync:', err);
      });

      if (!persistentAuth.initializeCalled) {
        umLog('[UniverseBackend] About to call persistentAuth.initialize()...');
        await persistentAuth.initialize();
      } else {
        umLog('[UniverseBackend] PersistentAuth already initialized');
      }

      const authStatus = persistentAuth.getAuthStatus();
      umLog('[UniverseBackend] Auth status:', authStatus);

      const hasAccessToken = persistentAuth.hasValidTokens();
      if (!authStatus.isAuthenticated && !hasAccessToken) {
        umLog('[UniverseBackend] No valid auth token, skipping Git sync setup');
        return;
      }

      const activeUniverse = this.getActiveUniverse();
      umLog('[UniverseBackend] Active universe:', activeUniverse?.slug || 'none');

      if (activeUniverse && activeUniverse.gitRepo?.linkedRepo && activeUniverse.gitRepo?.enabled) {
        umLog('[UniverseBackend] Active universe has Git repo, will set up sync engine');
      }

    } catch (error) {
      umError('[UniverseBackend] Background sync initialization failed:', error);
      throw error;
    }
  }

  async updateLocalFileState(universeOrSlug, patch, options = {}) {
    const slug = typeof universeOrSlug === 'string' ? universeOrSlug : universeOrSlug?.slug;
    if (!slug) return;

    const current = typeof universeOrSlug === 'object' && universeOrSlug
      ? universeOrSlug
      : this.getUniverse(slug);
    if (!current) return;

    const mergedLocal = {
      ...current.localFile,
      ...patch
    };

    const mergedRaw = {
      ...(current.raw || {}),
      localFile: {
        ...(current.raw?.localFile || {}),
        ...mergedLocal
      }
    };

    const updatedUniverse = {
      ...current,
      localFile: mergedLocal,
      raw: mergedRaw
    };

    this.universes.set(slug, this.safeNormalizeUniverse(updatedUniverse));
    this.saveToStorage();

    if (options.notify?.message) {
      this.notifyStatus(options.notify.type || 'info', options.notify.message);
    }
  }

  async ensureLocalFileHandle(universe, options = {}) {
    if (!universe?.slug) {
      return { success: false, message: 'Universe missing slug' };
    }

    const slug = universe.slug;
    const metadataHint = options.metadata || null;

    let existingHandle = this.fileHandles.get(slug);
    if (existingHandle) {
      const access = await verifyFileHandleAccess(existingHandle);
      if (access?.isValid && access.needsPermissionPrompt) {
        const viaFolder = await this._openThroughWorkspace(universe, existingHandle, metadataHint);
        if (viaFolder) return viaFolder;
      }
      if (access?.isValid) {
        const displayPath = metadataHint?.displayPath || metadataHint?.fileName || universe.localFile.displayPath;
        await this.updateLocalFileState(universe, {
          fileHandleStatus: access.needsPermissionPrompt ? 'permission_needed' : 'connected',
          displayPath: displayPath || universe.localFile.displayPath,
          reconnectMessage: access.needsPermissionPrompt
            ? 'Grant file access permission to resume saving.'
            : null,
          unavailableReason: access.needsPermissionPrompt
            ? 'Grant file access permission to resume saving.'
            : null,
          hadFileHandle: true,
          lastAccessed: Date.now()
        });

        return {
          success: true,
          handle: existingHandle,
          needsPermission: !!access.needsPermissionPrompt,
          permission: access.permission,
          metadata: metadataHint || null
        };
      }

      if (access?.reason === 'file_missing') {
        await this.updateLocalFileState(universe, {
          hadFileHandle: false,
          fileHandleStatus: 'needs_reconnect',
          reconnectMessage: 'Local file not found. Reconnect the file to continue.',
          unavailableReason: 'Local file not found. Reconnect the file to continue.'
        });
      } else if (access?.reason === 'permission_denied') {
        await this.updateLocalFileState(universe, {
          fileHandleStatus: 'permission_needed',
          reconnectMessage: 'Grant file access permission to resume saving.',
          unavailableReason: 'Grant file access permission to resume saving.'
        });
      } else if (access && !access.isValid && this.isInitialized) {
        // Conservative catch-all: unknown failure reason. Retry once after a short
        // delay to dodge transient IPC/filesystem races. Only classify as
        // needs_reconnect if the second attempt also fails. Gated on
        // isInitialized so startup-time races never flip a working file.
        const retryAccess = await new Promise((resolve) => {
          setTimeout(() => {
            verifyFileHandleAccess(existingHandle).then(resolve).catch(() => resolve(null));
          }, 500);
        });

        if (retryAccess?.isValid) {
          umLog(`[UniverseBackend] Transient verify failure for ${slug} self-healed on retry`);
          // Fall through; the restore path below will re-run and mark connected.
        } else {
          const reason = retryAccess?.reason || access.reason || 'unknown';
          const msg = `Local file unavailable (${reason}). Click Reconnect to locate it.`;
          await this.updateLocalFileState(universe, {
            fileHandleStatus: 'needs_reconnect',
            hadFileHandle: false,
            reconnectMessage: msg,
            unavailableReason: msg
          });
        }
      }

      this.fileHandles.delete(slug);
    }

    // 1. Try to restore specific handle from IndexedDB first (most accurate)
    const restore = await attemptRestoreFileHandle(slug, existingHandle);
    if (restore.needsPermission) {
      const viaFolder = await this._openThroughWorkspace(
        universe,
        restore.handle || restore.metadata?.handle,
        restore.metadata || metadataHint
      );
      if (viaFolder) return viaFolder;
    }
    if (restore.success && restore.handle) {
      this.fileHandles.set(slug, restore.handle);

      const displayPath =
        restore.metadata?.displayPath ||
        restore.metadata?.fileName ||
        universe.localFile?.displayPath;

      await this.updateLocalFileState(universe, {
        fileHandleStatus: 'connected',
        hadFileHandle: true,
        reconnectMessage: null,
        unavailableReason: null,
        displayPath: displayPath || universe.localFile.displayPath,
        lastAccessed: Date.now()
      });

      return {
        success: true,
        handle: restore.handle,
        metadata: restore.metadata || null
      };
    }

    // 2a. Capacitor: universe files are app-managed at a deterministic location,
    // so a lost link (e.g. WKWebView evicted IndexedDB) is always recoverable —
    // and if the file doesn't exist yet, the next save creates it there.
    if (isCapacitor() && !this.fileHandles.get(slug)) {
      try {
        await ensureUniversesFolder();
        const derived = universeFileHandle(
          universe.localFile?.fileName ||
          universe.localFile?.displayPath?.split('/').pop() ||
          slug
        );
        this.fileHandles.set(slug, derived);
        await this.updateLocalFileState(universe, {
          fileHandleStatus: 'connected',
          hadFileHandle: true,
          reconnectMessage: null,
          unavailableReason: null,
          displayPath: derived,
          lastAccessed: Date.now()
        });
        try {
          await storeFileHandleMetadata(slug, derived, { lastAccessed: Date.now() });
        } catch (metaError) {
          umWarn(`[UniverseBackend] Failed to persist derived Capacitor handle for ${slug}:`, metaError);
        }
        umLog(`[UniverseBackend] Capacitor: resolved managed file handle for ${slug}: ${derived}`);
        return { success: true, handle: derived, source: 'capacitor-managed' };
      } catch (error) {
        umWarn(`[UniverseBackend] Capacitor handle resolution failed for ${slug}:`, error);
      }
    }

    // 2. If restore failed, try workspace folder as fallback
    if (!this.fileHandles.get(slug)) {
      const { getFileFromWorkspace } = await import('./workspaceFolderService.js');
      const fileName = universe.localFile?.fileName ||
        universe.localFile?.path?.split(/[/\\]/).pop() ||
        universe.localFile?.displayPath?.split(/[/\\]/).pop() ||
        `${universe.slug}.redstring`;

      const workspaceHandle = await getFileFromWorkspace(fileName);
      if (workspaceHandle) {
        this.fileHandles.set(slug, workspaceHandle);
        await this.updateLocalFileState(universe, {
          fileHandleStatus: 'connected',
          hadFileHandle: true,
          reconnectMessage: null,
          unavailableReason: null,
          lastAccessed: Date.now()
        });

        umLog(`[UniverseBackend] Restored file handle for ${slug} from workspace folder`);
        return { success: true, handle: workspaceHandle, source: 'workspace' };
      }
    }


    if (restore.needsPermission) {
      await this.updateLocalFileState(universe, {
        fileHandleStatus: 'permission_needed',
        reconnectMessage: restore.message || 'Grant file access permission to resume saving.',
        unavailableReason: restore.message || 'Grant file access permission to resume saving.'
      });
    } else if (restore.needsReconnect) {
      const lastKnown = universe.localFile?.displayPath || universe.localFile?.path;
      const fileName = universe.localFile?.fileName ||
        (typeof lastKnown === 'string' ? lastKnown.split(/[/\\]/).pop() : null);
      const fallbackMsg = fileName
        ? `Could not find ${fileName}${lastKnown && lastKnown !== fileName ? ` (last known path: ${lastKnown})` : ''}. Click Reconnect to locate it.`
        : 'Reconnect the local file to continue.';
      await this.updateLocalFileState(universe, {
        fileHandleStatus: 'needs_reconnect',
        reconnectMessage: restore.message || fallbackMsg,
        unavailableReason: restore.message || fallbackMsg,
        hadFileHandle: false
      });
    }

    return restore;
  }

  /**
   * The universe's file reached through the workspace folder, when the folder
   * is allowed and holds it: linked and connected, with no ask. Null otherwise.
   * See fileThroughWorkspace for why a folder grant doesn't reach a handle
   * picked on its own.
   * @private
   */
  async _openThroughWorkspace(universe, handle, metadata = null) {
    if (usesPathHandles() || !handle || typeof handle !== 'object') return null;
    const { fileThroughWorkspace } = await import('./workspaceFolderService.js');
    const viaFolder = await fileThroughWorkspace(handle);
    if (!viaFolder) return null;

    this.fileHandles.set(universe.slug, viaFolder);
    try {
      await storeFileHandleMetadata(universe.slug, viaFolder, { lastAccessed: Date.now() });
    } catch (error) {
      umWarn(`[FileHandles] Could not remember ${universe.slug}'s file through the workspace folder:`, error);
    }
    await this.updateLocalFileState(universe, {
      fileHandleStatus: 'connected',
      hadFileHandle: true,
      reconnectMessage: null,
      unavailableReason: null,
      lastAccessed: Date.now()
    });
    umLog(`[FileHandles] ${universe.slug}: opened ${viaFolder.name} through the workspace folder`);
    return { success: true, handle: viaFolder, metadata: metadata || null, source: 'workspace' };
  }

  /**
   * Restore file handles from persistence
   */
  async restoreFileHandles() {
    try {
      umLog('[UniverseBackend] Attempting to restore file handles from persistence...');

      const allMetadata = await getAllFileHandleMetadata();

      if (allMetadata.length === 0) {
        umLog('[FileHandles] No file handle metadata to restore');
        return;
      }

      umLog(`[FileHandles] ▶ Starting restoration of ${allMetadata.length} file handle entries...`);
      let restoredAny = false;

      for (const metadata of allMetadata) {
        const { universeSlug } = metadata;
        const universe = this.getUniverse(universeSlug);
        if (!universe) {
          umLog(`[FileHandles] ⊘ Skipping ${universeSlug}: Universe not found`);
          continue;
        }

        // One file the browser never answers for must not hold up the rest.
        const result = await this._boundLocalFileCall(universe, this.ensureLocalFileHandle(universe, { metadata }))
          .catch((error) => {
            umWarn(`[FileHandles] Restoring ${universeSlug} stopped: ${error?.message || error}`);
            return null;
          });
        if (result?.success && result.handle) {
          umLog(`[FileHandles] ✓ Successfully restored file handle for ${universeSlug}: ${result.displayPath || 'unknown'}`);
          restoredAny = true;
        } else if (result?.needsReconnect) {
          umLog(`[FileHandles] ⚠ File handle for ${universeSlug} needs reconnection: ${result.message}`);

          // If file is stored as relative filename, try to locate it
          if (isElectron() && metadata?.displayPath && !metadata.displayPath.includes('/') && !metadata.displayPath.includes('\\') && metadata.fileName) {
            umLog(`[FileHandles] 🔍 Relative filename detected for ${universeSlug}: "${metadata.displayPath}". Attempting to locate...`);

            const { fileExists: checkFileExists } = await import('../utils/fileAccessAdapter.js');
            let foundPath = null;

            // Skip workspace folder service in Electron - it's browser-only (uses IndexedDB)
            // Strategy 1 would be workspace folder, but it doesn't work in Electron

            // Strategy 2: Try common Electron and browser locations.
            // Only probe metadata.displayPath directly if it's ABSOLUTE — a
            // bare filename ("1.redstring") would be resolved against the
            // main-process CWD by file:exists and could match an unrelated
            // file in the launch directory, cementing the wrong handle.
            const displayIsAbsolute = typeof metadata.displayPath === 'string' &&
              (metadata.displayPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(metadata.displayPath) || metadata.displayPath.startsWith('\\\\'));
            if (!foundPath) {
              const possiblePaths = [];
              if (displayIsAbsolute) {
                possiblePaths.push(metadata.displayPath);
              }

              // Only use Electron APIs if in Electron environment
              if (isElectron() && window.electron?.storage?.getPaths) {
                try {
                  const paths = await window.electron.storage.getPaths();
                  if (paths?.documents) {
                    // Default Redstring documents subdir — where `file:pick`/`file:saveAs`
                    // default to, so the most likely place for relinked files.
                    possiblePaths.push(`${paths.documents}/Redstring/${metadata.displayPath}`);
                    possiblePaths.push(`${paths.documents}/${metadata.displayPath}`);
                  }
                  if (paths?.downloads) {
                    possiblePaths.push(`${paths.downloads}/${metadata.displayPath}`);
                  }
                } catch (pathErr) {
                  umWarn(`[FileHandles] Failed to get Electron paths for ${universeSlug}:`, pathErr.message);
                }
              }

              for (const testPath of possiblePaths) {
                try {
                  const exists = await checkFileExists(testPath);
                  if (exists) {
                    foundPath = testPath;
                    umLog(`[FileHandles] ✓ Found file at: ${testPath}`);
                    break;
                  }
                } catch (err) {
                  // Continue to next path
                }
              }
            }

            if (foundPath) {
              this.fileHandles.set(universeSlug, foundPath);
              // Update metadata to store absolute path (skip store update during initialization to avoid deadlock)
              try {
                const { storeFileHandleMetadata } = await import('./fileHandlePersistence.js');
                await storeFileHandleMetadata(universeSlug, foundPath, {
                  universeSlug,
                  lastAccessed: Date.now(),
                  fileName: foundPath.split(/[/\\]/).pop(),
                  displayPath: foundPath
                });
              } catch (metaErr) {
                umWarn(`[FileHandles] Failed to update metadata for ${universeSlug}:`, metaErr.message);
              }
              this.saveToStorage();
              umLog(`[FileHandles] ✓ Successfully located and reconnected file for ${universeSlug}`);
              restoredAny = true;
            } else {
              umLog(`[FileHandles] ✗ Could not locate file "${metadata.displayPath}" for ${universeSlug}. File may have been moved or deleted.`);
            }
          }
        } else if (result?.needsPermission) {
          umLog(`[FileHandles] ⚠ File handle for ${universeSlug} needs permission refresh: ${result.message || 'Permission required'}`);
        }
      }

      umLog(`[FileHandles] ✓ Restoration complete (${restoredAny ? 'restored some files' : 'no files to restore or all skipped'})`);
      if (restoredAny) {
        await this.ensureSaveCoordinator();
      }
    } catch (error) {
      umError(`[FileHandles] ✗ CRITICAL: Failed to restore file handles:`, error);
      umError(`[FileHandles] Error message: ${error?.message || 'unknown'}`);
      umError(`[FileHandles] Error stack:`, error?.stack);
    }
  }

  /**
   * Re-run local file resolution after the workspace folder is linked (or its
   * permission re-granted).
   *
   * Linking the folder only wrote the directory handle — nothing re-ran
   * ensureLocalFileHandle, so universes stuck at `needs_reconnect` stayed
   * disconnected and the canvas sat on the loading gate until the user
   * manually reloaded the app. This walks every local-enabled universe so the
   * workspace fallback in ensureLocalFileHandle gets its chance, then loads
   * the active universe if it reconnected and the store is still empty.
   *
   * @returns {Promise<{reconnected: string[], reloaded: boolean}>}
   */
  async reconnectFromWorkspaceFolder() {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const reconnected = [];

    for (const universe of this.getAllUniverses()) {
      if (!universe?.slug || !universe.localFile?.enabled) continue;

      const previous = this.fileHandles.get(universe.slug) || null;
      try {
        const result = await this.ensureLocalFileHandle(universe);
        // New, or the old handle traded for the folder's: either way it opens now.
        if (result?.success && result.handle && !result.needsPermission && result.handle !== previous) {
          reconnected.push(universe.slug);
        }
      } catch (error) {
        umWarn(`[UniverseBackend] Workspace reconnect failed for ${universe.slug}:`, error);
      }
    }

    if (reconnected.length > 0) {
      this.saveToStorage();
      await this.ensureSaveCoordinator();
    }

    // Only reload when the active universe is one of the ones we just
    // reconnected AND the store has nothing in it. reloadUniverse has its own
    // race guard, but checking here keeps us from touching a store the user
    // has already been working in.
    const activeSlug = this.activeUniverseSlug;
    let reloaded = false;
    if (activeSlug && reconnected.includes(activeSlug)) {
      const counts = this._countStoreItems(this.storeOperations?.getState?.());
      if (counts.nodes === 0 && counts.graphs <= 1) {
        try {
          const result = await this.reloadUniverse(activeSlug);
          reloaded = !!result?.success;
        } catch (error) {
          umWarn(`[UniverseBackend] Failed to load ${activeSlug} after workspace link:`, error);
        }
      }
    }

    umLog(`[UniverseBackend] Workspace reconnect: ${reconnected.length} reconnected, active ${reloaded ? 'reloaded' : 'untouched'}`);
    return { reconnected, reloaded };
  }

  // ========== END CORE UNIVERSE MANAGEMENT METHODS ==========

  /**
   * Initialize the backend service
   */
  async initialize() {
    if (this.isInitialized) {
      umLog('[UniverseBackend] Backend already initialized, skipping...');
      return;
    }

    if (this.initializationPromise) {
      umLog('[UniverseBackend] Initialization already in progress, waiting...');
      return this.initializationPromise;
    }

    this.initializationPromise = this._doInitialize();
    try {
      await this.initializationPromise;
    } finally {
      this.initializationPromise = null;
    }
  }

  async _doInitialize() {
    umLog('[UniverseBackend] Initializing backend service...');

    // Watchdog: if init stalls past 12s for any reason, release the loading
    // gate so the UI never gets permanently stuck. Cleared on normal completion.
    // Imports the store directly to handle the case where setupStoreOperations
    // itself is what's hanging.
    let initWatchdogFired = false;
    const initWatchdog = setTimeout(async () => {
      initWatchdogFired = true;
      umWarn('[UniverseBackend] Init watchdog fired after 12s — forcing UI loaded');
      try {
        if (this.storeOperations?.setUniverseLoaded) {
          this.storeOperations.setUniverseLoaded(true, false);
        } else {
          const { default: useGraphStore } = await import('../store/graphStore.js');
          useGraphStore.getState().setUniverseLoaded?.(true, false);
        }
      } catch (e) {
        umError('[UniverseBackend] Watchdog failed to release UI loading gate:', e);
      }
    }, 12000);

    const bootTiming = createLoadTiming('boot');
    try {
      umLog('[UniverseBackend] Ensuring auth state is loaded...');

      // 3s ceiling — auth can finish lazily; first paint shouldn't depend on it.
      await Promise.race([
        persistentAuth.ensureAuthStateLoaded().catch(err => {
          umWarn('[UniverseBackend] Failed to load auth state:', err);
        }),
        new Promise(resolve => setTimeout(() => {
          umWarn('[UniverseBackend] Auth state load timed out after 3s; continuing');
          resolve();
        }, 3000))
      ]);


      bootTiming.step('auth');
      umLog('[UniverseBackend] Getting authentication status...');
      this.authStatus = persistentAuth.getAuthStatus();

      umLog('[UniverseBackend] Setting up store operations...');

      await this.setupStoreOperations();
      bootTiming.step('store setup');


      umLog('[UniverseBackend] Setting up event listeners...');
      this.setupAuthEvents();

      umLog('[UniverseBackend] Initializing background sync (auth + active universe)...');
      const syncStartTime = Date.now();

      // Add timeout to prevent hanging
      try {

        await Promise.race([
          this.initializeBackgroundSync(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Background sync timeout after 8s')), 8000)
          )
        ]);

        const syncEndTime = Date.now();
        umLog(`[UniverseBackend] Background sync completed in ${syncEndTime - syncStartTime}ms`);
      } catch (error) {
        umWarn('[UniverseBackend] Background sync failed or timed out:', error.message);
        umLog('[UniverseBackend] Continuing with backend initialization...');
      }
      bootTiming.step('background sync');

      umLog('[UniverseBackend] Skipping auto-setup of ALL existing universes to avoid hanging...');
      // await this.autoSetupExistingUniverses(); // DISABLED - can hang during initialization

      // Opened on a shared link: that universe is what this page is for, and
      // yours stays unread and untouched.
      const bootLink = readSharedLinkFromAddress();
      if (bootLink) {
        this.bootVisit = true;
        this.readOnlyReturnSlug = this.activeUniverseSlug;
        this.activeUniverseSlug = null;
      }

      // CRITICAL: Load active universe data into store
      const activeUniverse = this.getActiveUniverse();

      if (bootLink) {
        umLog('[UniverseBackend] Opening a shared link instead of the active universe');
      } else if (activeUniverse) {
        umLog(`[UniverseBackend] Loading active universe into store: ${activeUniverse.name || activeUniverse.slug}`);
        try {
          if (this.restoreHandlesPromise) {
            // 3s ceiling — file handles can finish restoring in background.
            // Electron IPC calls inside restoreFileHandles have no per-call timeout,
            // so a hung IPC could otherwise strand the loading screen.
            try {
              await Promise.race([
                this.restoreHandlesPromise,
                new Promise(resolve => setTimeout(() => {
                  umWarn('[UniverseBackend] File handle restore exceeded 3s; continuing in background');
                  resolve();
                }, 3000))
              ]);
            } catch (restoreError) {
              umWarn('[UniverseBackend] Waiting for file handle restoration failed:', restoreError);
            }
          }
          bootTiming.step('file handles');
          /*
           * The five-second timer here did TWO things, and only one of them
           * was harmful. Removing both was the mistake.
           *
           *   1. It stopped backend initialization blocking on the universe
           *      read. That is load-bearing: everything downstream waits on
           *      `initialize()`, so awaiting a multi-megabyte read outright
           *      stalls the whole backend behind it.
           *   2. It marked the UI LOADED while the read was still running.
           *      That is the harmful one — it put an empty canvas and a
           *      "create something" button in front of a universe that was
           *      still on its way, and the guard below then discarded the
           *      arriving universe to protect any edits made into it.
           *
           * So the ceiling is back, doing only (1). When it fires, init walks
           * on and the read continues, but nothing claims the universe has
           * arrived: `isUniverseLoading` stays true and the loading screen
           * stays up until the read lands or fails.
           *
           * The load promise is created ONCE and reused by the continuation
           * below. The old path issued a second, redundant read of the same
           * multi-megabyte file.
           */
          const INIT_UNBLOCK_MS = 5000;
          const STILL_RUNNING = Symbol('LOAD_STILL_RUNNING');

          const loadPromise = this.loadUniverseData(activeUniverse, { allowPermissionPrompt: false });
          const timedResult = await Promise.race([
            loadPromise,
            new Promise((resolve) => setTimeout(() => resolve(STILL_RUNNING), INIT_UNBLOCK_MS))
          ]);
          bootTiming.step('universe', timedResult === STILL_RUNNING
            ? `still reading after ${INIT_UNBLOCK_MS}ms, continues in background`
            : undefined);

          if (timedResult === STILL_RUNNING) {
            // Init walks on; the loading screen stays up until the read lands.
            umWarn(`[UniverseBackend] Universe read still running after ${INIT_UNBLOCK_MS}ms; continuing init while it finishes`);

            // CRITICAL: Track background load to cancel if needed
            const bgLoadId = Date.now();
            this.pendingBackgroundLoadId = bgLoadId;

            // Same read, not a new one — apply it when it lands.
            loadPromise
              .then((bgState) => {
                // CRITICAL: Check if this background load has been superseded
                if (this.pendingBackgroundLoadId !== bgLoadId) {
                  umLog('[UniverseBackend] Background load superseded by newer load, discarding');
                  return;
                }

                if (bgState && this.storeOperations?.loadUniverseFromFile) {
                  try {
                    // CRITICAL: Check if a load is already in progress before applying
                    const currentState = this.storeOperations.getState?.();
                    if (currentState?._isLoadingUniverse) {
                      umWarn('[UniverseBackend] Another load in progress, skipping background load');
                      return;
                    }

                    // CRITICAL: If the user already has data in the store (e.g.
                    // they started editing during the timeout fast-path because
                    // the store was empty / mostly empty), refuse to overwrite
                    // it with the background load result. The bg load was
                    // racing the user — they won. Their edits stay; the bg
                    // load is discarded. This was the "edits up to a certain
                    // point where it fully loads and then wipes those edits"
                    // class of bug.
                    try {
                      /*
                       * User counts, not raw ones, and the distinction decides
                       * whether a whole universe is thrown away.
                       *
                       * The store seeds `base-thing-prototype` as soon as the
                       * canvas comes up. Counting raw prototypes made that
                       * seed read as "the user has data", so an arriving
                       * universe of 1,830 things was discarded to protect a
                       * store containing nothing but its own default.
                       */
                      const currentNodes = countUserPrototypes(currentState);
                      const currentGraphs = currentState?.graphs
                        ? (currentState.graphs instanceof Map
                          ? currentState.graphs.size
                          : Object.keys(currentState.graphs || {}).length)
                        : 0;
                      const userHasData = currentNodes > 0 || currentGraphs > 1;
                      if (userHasData) {
                        umWarn(`[UniverseBackend] Skipping background load: user has ${currentNodes} nodes / ${currentGraphs} graphs already in the store. Bg load would wipe live edits.`);
                        this.notifyStatus('info', `Kept your edits. Background load discarded.`);
                        // The remote was READ but its content was NOT applied —
                        // the store holds the user's racing edits instead. The
                        // engine-path load seeds the SHA at read time, which
                        // would let the next autosave overwrite repo content
                        // that never reached this store. Un-observe so the next
                        // commit goes through first-contact pull-and-compare
                        // and surfaces the choice to the user.
                        try {
                          this.remoteObservations.delete(activeUniverse.slug);
                          const engine = this.gitSyncEngines.get(activeUniverse.slug);
                          if (engine) engine.invalidateRemoteObservation();
                        } catch (_) { /* non-fatal */ }
                        return;
                      }
                    } catch (_) { /* if counts fail, conservatively allow the load */ }

                    // The camera and the web the person is on carry across
                    // this reload in loadUniverseFromFile (see graphViews).

                    const success = this.storeOperations.loadUniverseFromFile(bgState);
                    if (!success) {
                      umWarn('[UniverseBackend] Background load rejected by store (concurrent load in progress)');
                    } else {
                      umLog('[UniverseBackend] Background load completed successfully');
                    }
                  } catch (e) {
                    umWarn('[UniverseBackend] Background universe load failed to apply:', e);
                  }
                } else if (!bgState) {
                  // bgLoad resolved with no data — file was unavailable. Surface
                  // it so the user knows the universe is loaded-but-empty rather
                  // than stuck. This also flags the data-loss guard in
                  // SaveCoordinator to keep blocking saves.
                  umError('[UniverseBackend] Background load returned no state — universe data not loaded');
                  this.notifyStatus('warning', `Could not load ${activeUniverse.name}. Reconnect the file or reload to retry.`);
                  this.storeOperations?.setUniverseError?.(`Could not load ${activeUniverse.name}. Reconnect the linked file or reload to retry.`);
                }
              })
              .catch((e) => {
                umError('[UniverseBackend] Background universe load failed:', e);
                this.notifyStatus('warning', `Could not load ${activeUniverse.name}: ${e?.message || 'unknown error'}. Reconnect or reload.`);
                this.storeOperations?.setUniverseError?.(e?.message || 'Failed to load universe in background.');
              });
            // Proceed with init; status already updated
          } else if (timedResult && this.storeOperations?.loadUniverseFromFile) {
            const storeState = timedResult;
            const success = this.storeOperations.loadUniverseFromFile(storeState);
            if (success) {
              const loadedState = this.storeOperations.getState();
              const nodeCount = loadedState?.nodePrototypes ? (loadedState.nodePrototypes instanceof Map ? loadedState.nodePrototypes.size : Object.keys(loadedState.nodePrototypes).length) : 0;
              const graphCount = loadedState?.graphs ? (loadedState.graphs instanceof Map ? loadedState.graphs.size : Object.keys(loadedState.graphs).length) : 0;

              umLog(`[UniverseBackend] Active universe loaded: ${nodeCount} nodes, ${graphCount} graphs`);

              // Check if we loaded from cache due to missing auth
              const authStatus = this.getAuthStatus();
              if (!authStatus?.isAuthenticated && activeUniverse.gitRepo?.enabled) {
                this.notifyStatus('info', `Loaded ${activeUniverse.name} from cache. Connect GitHub to sync latest.`);
              } else {
                this.notifyStatus('success', `Loaded ${activeUniverse.name}: ${nodeCount} nodes, ${graphCount} graphs`);
              }
            } else {
              umWarn('[UniverseBackend] Failed to load active universe into store');
              // Ensure UI is not stuck in loading state
              this.storeOperations?.setUniverseLoaded(true, false);
            }
          } else {
            /*
             * The load settled without producing a state.
             *
             * Nothing here used to handle this, because the five-second timer
             * always won the race first and released the UI on the way past.
             * With the timer gone this became a silent hang: a load that had
             * already finished, and a loading screen waiting for it forever.
             * Every settlement path must release the screen — that is what
             * makes "no timer" safe rather than merely patient.
             */
            umError('[UniverseBackend] Active universe load settled with no state');
            this.notifyStatus('warning', `Could not load ${activeUniverse.name}. Reload to retry.`);
            this.storeOperations?.setUniverseError?.(
              `Could not load ${activeUniverse.name}. Reload to retry.`
            );
          }
        } catch (error) {
          umWarn('[UniverseBackend] Failed to load active universe data:', error);
          if (
            error?.code === LOCAL_FILE_ERROR.PERMISSION ||
            error?.code === LOCAL_FILE_ERROR.MISSING ||
            error?.code === LOCAL_FILE_ERROR.NOT_FOUND
          ) {
            this.notifyStatus('warning', error.message);
            // Mark universe as loaded with error so UI remains interactive
            this.storeOperations?.setUniverseError(error.message);
          } else {
            // Any other failure should also release loading gate
            this.storeOperations?.setUniverseError(error?.message || 'Failed to load universe');
          }
        }
      } else {
        umLog('[UniverseBackend] No active universe to load');
        // Ensure UI isn't stuck in loading state when there is no active universe yet
        this.storeOperations?.setUniverseLoaded(true, false);
      }

      this.isInitialized = true;
      // Every universe with a linked file, Git or not.
      this._startLocalFileWatch();
      this.notifyStatus('info', 'Universe backend initialized');

      umLog('[UniverseBackend] Backend service initialized successfully');

      if (bootLink) this.openReadOnlyUniverse(bootLink);

      // Desktop: a redstring:// link, at launch or while running.
      if (typeof window !== 'undefined' && window.electron?.sharedLinks && !this.sharedLinksRegistered) {
        this.sharedLinksRegistered = true;
        const takeLink = async () => {
          const source = parseSharedLink(await window.electron.sharedLinks.take());
          if (source) this.openReadOnlyUniverse(source);
        };
        window.electron.sharedLinks.onAvailable(takeLink);
        takeLink().catch((error) => umWarn('[UniverseBackend] Could not read the launch link:', error?.message || error));
      }

      // iOS: a .redstring opened from Files / Mail / AirDrop arrives as a URL
      // (cold launch or while running) and opens as a new universe. A shared
      // link arrives the same way, on both mobile platforms.
      if (isCapacitor() && !this.fileOpenRegistered) {
        this.fileOpenRegistered = true;
        import('./capacitorFileOpen.js')
          .then(({ registerCapacitorFileOpen }) => registerCapacitorFileOpen({
            importText: (text, fileName) => this.importUniverseFromText(text, fileName),
            openLink: (sourceUrl) => this.openReadOnlyUniverse(sourceUrl),
            notify: (type, message) => this.notifyStatus(type, message)
          }))
          .catch((error) => umWarn('[UniverseBackend] Could not register the file-open handler:', error?.message || error));
      }

      // After successful init, attempt to auto-setup sync engine for the active universe (non-blocking)
      // Only do this once, avoid duplicate engine creation
      if (!this.autoSetupScheduled) {
        this.autoSetupScheduled = true;
        try {
          setTimeout(() => {
            this.autoSetupEnginesForActiveUniverse().catch(err => {
              umWarn('[UniverseBackend] Auto-setup for active universe failed:', err?.message || err);
            });
          }, 150);
        } catch (_) { }
      }
    } catch (error) {
      umError('[UniverseBackend] Failed to initialize backend:', error);
      this.notifyStatus('error', `Backend initialization failed: ${error.message}`);
      // Release the loading gate so user sees the Reload / Go to Universes
      // escape hatches instead of a stuck spinner.
      try {
        if (this.storeOperations?.setUniverseError) {
          this.storeOperations.setUniverseError(error?.message || 'Initialization failed');
        } else {
          const { default: useGraphStore } = await import('../store/graphStore.js');
          const s = useGraphStore.getState();
          if (typeof s.setUniverseError === 'function') {
            s.setUniverseError(error?.message || 'Initialization failed');
          } else if (typeof s.setUniverseLoaded === 'function') {
            s.setUniverseLoaded(true, false);
          }
        }
      } catch (releaseErr) {
        umError('[UniverseBackend] Failed to release loading gate after init error:', releaseErr);
      }
      throw error;
    } finally {
      clearTimeout(initWatchdog);
      bootTiming.done();
      if (initWatchdogFired) {
        umLog('[UniverseBackend] Init completed after watchdog had already released UI');
      }
    }
  }

  /**
   * Set up store operations to avoid circular dependencies
   */
  async setupStoreOperations() {
    let retryCount = 0;
    const maxRetries = 3;

    while (retryCount < maxRetries) {
      try {
        // Dynamically import graphStore from backend (outside the circular dependency)
        const { default: useGraphStore, onUniverseLoaded } = await import('../store/graphStore.js');
        if (!this._unsubscribeStoreLoads && typeof onUniverseLoaded === 'function') {
          this._unsubscribeStoreLoads = onUniverseLoaded((state) => {
            this._onStoreLoaded(state);
            this._markSyncedIfShared(this.activeUniverseSlug);
          });
        }

        // Validate that the store is properly initialized
        const testState = useGraphStore.getState();
        if (!testState || typeof testState.loadUniverseFromFile !== 'function') {
          throw new Error('GraphStore not properly initialized - missing loadUniverseFromFile method');
        }

        this.storeOperations = {
          getState: () => useGraphStore.getState(),
          // Mark the UI as loaded with an error so spinners stop and UI remains usable
          setUniverseError: (message) => {
            try {
              const store = useGraphStore.getState();
              if (typeof store.setUniverseError === 'function') {
                store.setUniverseError(message);
              }
            } catch (_) { }
          },
          // Explicitly flip loading flags when we fall back to empty state
          setUniverseLoaded: (loaded = true, hasFile = false) => {
            try {
              const store = useGraphStore.getState();
              if (typeof store.setUniverseLoaded === 'function') {
                store.setUniverseLoaded(loaded, hasFile);
              }
            } catch (_) { }
          },
          applyRemoteDocument: (docState) => {
            const store = useGraphStore.getState();
            return typeof store.applyRemoteDocument === 'function' ? store.applyRemoteDocument(docState) : false;
          },
          markDocumentSynced: () => {
            const store = useGraphStore.getState();
            if (typeof store.markDocumentSynced === 'function') store.markDocumentSynced();
          },
          loadUniverseFromFile: (storeState) => {
            try {
              const store = useGraphStore.getState();
              umLog('[UniverseBackend] Loading universe data into store:', {
                hasStoreState: !!storeState,
                storeStateType: typeof storeState,
                hasGraphs: storeState?.graphs ? (storeState.graphs instanceof Map ? storeState.graphs.size : Object.keys(storeState.graphs).length) : 0,
                hasNodes: storeState?.nodePrototypes ? (storeState.nodePrototypes instanceof Map ? storeState.nodePrototypes.size : Object.keys(storeState.nodePrototypes).length) : 0
              });

              // Stamp the state with the universe it belongs to so the save
              // adapter's stale-slug guard works for EVERY load path (startup,
              // background, reload, auth-triggered, conflict-resolve) — not
              // just the switch/create paths that stamped it explicitly.
              // Not while read-only: what that takes is its own load, already
              // stamped by the switch, and a stamp here would pass anything off as it.
              if (storeState && typeof storeState === 'object' && !storeState._universeSlug && this.activeUniverseSlug && !isReadOnlyUniverseOpen()) {
                storeState._universeSlug = this.activeUniverseSlug;
              }

              this._wrapperLoadState = storeState;
              let applied;
              try {
                applied = store.loadUniverseFromFile(storeState);
              } finally {
                this._wrapperLoadState = null;
              }
              umLog('[UniverseBackend] Successfully loaded universe data into store');

              // The git-read observation attached to this state (sha + node
              // count) is promoted to the engine ONLY here — at actual apply.
              // Promoting at read time reopened the wipe race: a background
              // load that gets DISCARDED (user edited during the timeout)
              // would have seeded the SHA, letting the next autosave push
              // the near-empty store over the repo without first-contact.
              if (applied !== false && storeState?._gitObservation?.universeSlug) {
                const observation = storeState._gitObservation;
                this._recordRemoteObservation(observation.universeSlug, {
                  ...observation,
                  // What the store now holds = what the repository holds, so
                  // the engine has nothing to commit until a real edit —
                  // unless this is a merge made at load, which it still has to push.
                  contentHash: observation.unpushed ? null : this._contentHashOf(useGraphStore.getState()),
                  // What each commit after this says it changed is measured from here.
                  state: observation.unpushed ? null : useGraphStore.getState()
                });
                if (observation.unpushed) this._flushPendingPush(observation.universeSlug);
              } else if (applied !== false && storeState?._universeSlug) {
                // Not a Git read: the store came from this device's copy (with
                // the base its record names) or from nowhere known. Either way
                // that is now the only lineage a merge may assume.
                this._adoptStoreLineage(storeState._universeSlug, storeState._localCopyBase || null);
              }
              return true;
            } catch (error) {
              umError('[UniverseBackend] Failed to load universe data into store:', error);
              this.notifyStatus('error', `Failed to load universe data: ${error.message}`);
              throw error;
            }
          }
        };

        umLog('[UniverseBackend] Store operations set up successfully for backend');
        return; // Success, exit retry loop

      } catch (error) {
        retryCount++;
        umWarn(`[UniverseBackend] Failed to set up store operations (attempt ${retryCount}/${maxRetries}):`, error);

        if (retryCount >= maxRetries) {
          umError('[UniverseBackend] CRITICAL: Failed to set up store operations after all retries. Universe data loading will not work properly.');
          this.notifyStatus('error', 'Critical system error: Store operations failed to initialize');
          // Don't throw here - let the system continue but mark as degraded
          this.storeOperations = null;
          return;
        }

        // Wait before retrying
        await new Promise(resolve => setTimeout(resolve, 1000 * retryCount));
      }
    }
  }

  /**
   * Set up authentication event listeners
   */
  setupAuthEvents() {
    // Listen for auth changes and update status
    if (typeof window !== 'undefined') {
      let lastAuthProcessTime = 0;
      let authDebounceTimer = null;
      const authDebounceDelay = 5000; // 5 second debounce to prevent rapid auth processing

      const processAuthEvent = async (trigger = 'immediate') => {
        if (authDebounceTimer) {
          clearTimeout(authDebounceTimer);
          authDebounceTimer = null;
        }

        lastAuthProcessTime = Date.now();
        umLog(`[UniverseBackend] Processing auth event (${trigger})`);

        this.authStatus = persistentAuth.getAuthStatus();
        this.notifyStatus('success', 'Authentication updated');

        // CRITICAL: Reload active universe from Git now that auth is ready
        const activeUniverse = this.getActiveUniverse();
        if (activeUniverse?.gitRepo?.enabled) {
          umLog('[UniverseBackend] Auth connected, checking Git for latest data...');
          try {
            // Get current store state before loading
            const currentState = this.storeOperations?.getState();
            const currentNodeCount = countUserPrototypes(currentState);
            const currentGraphCount = currentState?.graphs ? (currentState.graphs instanceof Map ? currentState.graphs.size : Object.keys(currentState.graphs).length) : 0;

            // Already open and synced: bring in only what others changed,
            // merged with whatever was edited here. Reloading would replace
            // the store wholesale, dropping edits that haven't saved yet.
            const engine = this.gitSyncEngines.get(activeUniverse.slug);
            const openAndSynced = currentState?._universeSlug === activeUniverse.slug
              && currentState?.isUniverseLoaded && !currentState?.universeLoadingError
              && currentNodeCount > 0
              && typeof engine?.checkRemote === 'function' && engine.syncBaseSha
              && typeof engine.lastKnownRemoteSha === 'string';
            if (openAndSynced && this._syncMergeEnabled()) {
              const result = await this.checkForRemoteChanges('auth');
              umLog('[UniverseBackend] Auth connected; checked Git for others\' changes instead of reloading', result);
              return;
            }

            /*
             * `allowPermissionPrompt: false`, and it matters for two reasons.
             *
             * This is a background refresh triggered by auth connecting, not
             * something the user asked for — throwing a file-permission picker
             * at them out of nowhere would be wrong on its own.
             *
             * It is also what lets this share the read that boot already has
             * running. Both fire on a cold start, and a read that cannot
             * prompt is not allowed to stand in for one that can, so while
             * this defaulted to `true` the two could never be coalesced: the
             * log showed two load gates on the same slug and, on a
             * doubly-connected universe, the 6.9 MB local file and the 6.9 MB
             * remote each read, imported and semantically hashed twice over.
             */
            const storeState = await this.loadUniverseData(activeUniverse, { allowPermissionPrompt: false });
            if (storeState && this.storeOperations?.loadUniverseFromFile) {
              /*
               * What Git has, counted the way every other guard counts it.
               *
               * This block decides whether to REPLACE what is in the store, so
               * it was the 2026-09-12 bug in miniature and it survived the
               * first pass: counting raw prototypes means a re-seeded
               * `base-thing-prototype` reads as 1, the guard below sees
               * "Git has data", and the user's work is replaced by an empty
               * universe. It runs when auth connects, which is during boot.
               */
              const gitNodeCount = countUserPrototypes(storeState);
              const gitGraphCount = storeState?.graphs ? (storeState.graphs instanceof Map ? storeState.graphs.size : Object.keys(storeState.graphs || {}).length) : 0;

              /*
               * Don't replace real work with an empty remote.
               *
               * `gitGraphCount` is deliberately NOT part of this condition any
               * more. A universe can lose every Thing and keep its Webs — the
               * live remote is 194 Webs with 1,830 Things, and the shape that
               * loses the Things keeps the Webs — so requiring BOTH to be zero
               * meant the one failure mode worth catching sailed straight
               * through. Things are what this is protecting.
               */
              if (gitNodeCount === 0 && (currentNodeCount > 0 || currentGraphCount > 0)) {
                // Only log this warning once per session to avoid spam
                if (!this.loggedMergeWarning) {
                  umWarn(`[UniverseBackend] Git has no data, but you have ${currentNodeCount} nodes and ${currentGraphCount} graphs locally`);
                  this.notifyStatus('warning', `Using browser storage backup (${currentNodeCount} nodes). Push to Git to sync.`);
                  this.loggedMergeWarning = true;
                }
                // Don't overwrite! User's local work is preserved
              } else {
                // Git has data or both are empty - safe to load
                // CRITICAL: Cancel any pending background loads before loading
                this.pendingBackgroundLoadId = null;

                const success = this.storeOperations.loadUniverseFromFile(storeState);
                if (!success) {
                  umWarn('[UniverseBackend] Failed to reload from Git - concurrent load in progress');
                  return;
                }

                const loadedState = this.storeOperations.getState();
                const nodeCount = countUserPrototypes(loadedState);
                umLog(`[UniverseBackend] Reloaded from Git after auth: ${nodeCount} things`);

                if (nodeCount === 0) {
                  /*
                   * "Universe is empty — create some nodes!" used to go here,
                   * which is a cheerful way to describe a universe that may
                   * simply have failed to arrive. The app cannot tell the two
                   * apart from the count alone, so it stops asserting the
                   * happy one. The restore offer raised elsewhere is what
                   * actually answers the question, by looking at history.
                   */
                  this.notifyStatus('warning', `${activeUniverse.name} opened with nothing in it.`);
                } else {
                  this.notifyStatus('success', `Synced ${activeUniverse.name} from GitHub (${nodeCount} things)`);
                }
              }
            }
          } catch (error) {
            umWarn('[UniverseBackend] Failed to reload from Git after auth:', error);
          }
        }

        // Ensure Git sync engine is active now that auth is ready
        if (activeUniverse?.gitRepo?.enabled && activeUniverse?.gitRepo?.linkedRepo) {
          const now = Date.now();
          const recentlyScheduled = now - this.lastAuthEngineSetup < authDebounceDelay;
          if (!this.gitSyncEngines.has(activeUniverse.slug) && !recentlyScheduled) {
            this.lastAuthEngineSetup = now;
            setTimeout(() => {
              umLog('[UniverseBackend] Auth ready, ensuring Git engine for active universe');
              this.ensureGitSyncEngine(activeUniverse.slug).catch(error => {
                umWarn('[UniverseBackend] Git engine setup after auth failed:', error);
                this.notifyStatus('warning', `Git sync setup failed: ${error.message}`);
              });
            }, 250);
          }
        }
      };

      const scheduleAuthEvent = (delayMs) => {
        if (authDebounceTimer) {
          clearTimeout(authDebounceTimer);
        }
        authDebounceTimer = setTimeout(() => {
          processAuthEvent('deferred').catch(error => {
            umWarn('[UniverseBackend] Deferred auth processing failed:', error);
          });
        }, delayMs);
      };

      window.addEventListener('redstring:auth-token-stored', () => {
        const now = Date.now();
        const elapsed = now - lastAuthProcessTime;

        if (elapsed < authDebounceDelay) {
          const waitMs = authDebounceDelay - elapsed;
          umLog(`[UniverseBackend] Auth event debounced - scheduling in ${waitMs}ms`);
          scheduleAuthEvent(waitMs);
          return;
        }

        processAuthEvent('immediate').catch(error => {
          umWarn('[UniverseBackend] Auth processing failed:', error);
        });
      });
    }
  }

  /**
   * Auto-setup Git sync engines for existing universes
   */
  async autoSetupExistingUniverses() {
    // Check if authentication is ready before attempting Git sync setup
    const authStatus = this.getAuthStatus();
    if (!authStatus?.isAuthenticated) {
      umLog('[UniverseBackend] Skipping auto-setup for existing universes: authentication not ready');
      return;
    }

    const universes = this.getAllUniverses();

    for (const universe of universes) {
      if (universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo) {
        try {
          await this.ensureGitSyncEngine(universe.slug);
        } catch (error) {
          // Don't block initialization if one universe fails
          umWarn(`[UniverseBackend] Failed to setup engine for ${universe.slug}:`, error.message);
        }
      }
    }
  }

  /**
   * Auto-setup engine for currently active universe
   */
  async autoSetupEnginesForActiveUniverse() {
    // Check if authentication is ready before attempting Git sync setup
    const authStatus = this.getAuthStatus();
    if (!authStatus?.isAuthenticated) {
      umLog('[UniverseBackend] Skipping auto-setup: authentication not ready');
      return;
    }

    const activeUniverse = this.getActiveUniverse();
    if (activeUniverse?.gitRepo?.enabled && activeUniverse?.gitRepo?.linkedRepo) {
      try {
        umLog('[UniverseBackend] Auto-setting up Git sync for active universe:', activeUniverse.slug);
        await this.ensureGitSyncEngine(activeUniverse.slug);
      } catch (error) {
        // Don't throw - just log and continue. User can manually retry.
        umWarn(`[UniverseBackend] Failed to auto-setup engine for active universe:`, error.message);
        // Notify user but don't block
        this.notifyStatus('warning', `Git sync setup skipped: ${error.message}. You can enable it manually.`);
      }
    }
  }

  /**
   * Ensure a Git sync engine exists for a universe
   */
  /**
   * Refreshes a live engine provider's GitHub App token when it is expired
   * or about to expire, updating the provider in place. No-op for OAuth
   * providers (long-lived tokens) and in Electron (stored user-to-server
   * token is managed elsewhere).
   */
  async _refreshEngineTokenIfNeeded(engine) {
    const provider = engine?.provider;
    if (!provider || provider.authMethod !== 'github-app') return;
    if (typeof provider.updateToken !== 'function') return;

    const app = persistentAuth.getAppInstallation?.();
    if (!app?.installationId) return;

    const tokenExpiresAt = app.tokenExpiresAt ? new Date(app.tokenExpiresAt) : null;
    const fiveMinutesFromNow = new Date(Date.now() + 5 * 60 * 1000);
    const stillFresh = app.accessToken && tokenExpiresAt && tokenExpiresAt > fiveMinutesFromNow;

    if (stillFresh) {
      // A newer token may have been minted elsewhere (e.g. loadFromGitDirect)
      // — make sure the engine's provider uses it.
      if (provider.token !== app.accessToken) {
        provider.updateToken(app.accessToken);
      }
      return;
    }

    // Native shells (Electron, Capacitor) hold self-managed device-flow tokens
    if (usesDeviceFlowAuth()) return;

    const tokenResp = await oauthFetch('/api/github/app/installation-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ installation_id: app.installationId })
    });
    if (!tokenResp.ok) return;
    const tokenData = await tokenResp.json();
    if (!tokenData?.token) return;

    provider.updateToken(tokenData.token);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await persistentAuth.storeAppInstallation({
      ...app,
      accessToken: tokenData.token,
      tokenExpiresAt: expiresAt.toISOString()
    });
    umLog('[UniverseBackend] Refreshed GitHub App token for live engine');
  }

  async ensureGitSyncEngine(universeSlug) {
    umLog(`[UniverseBackend] Ensuring Git sync engine for universe: ${universeSlug}`);

    // Check if engine already exists and is healthy
    if (this.gitSyncEngines.has(universeSlug)) {
      const existingEngine = this.gitSyncEngines.get(universeSlug);
      if (existingEngine && existingEngine.provider) {
        umLog(`[UniverseBackend] Using existing healthy engine for ${universeSlug}`);
        // GitHub App installation tokens expire in ~1h. The token was baked
        // into the provider at engine creation — refresh it in place so a
        // long-lived session doesn't spend hour 2+ failing every commit
        // with a dead token.
        await this._refreshEngineTokenIfNeeded(existingEngine).catch((e) => {
          umWarn('[UniverseBackend] Token freshness check failed (continuing):', e?.message || e);
        });
        return existingEngine;
      } else {
        umLog(`[UniverseBackend] Existing engine for ${universeSlug} is unhealthy, removing`);
        this._keepLineageOf(universeSlug, existingEngine);
        this.gitSyncEngines.delete(universeSlug);
      }
    }

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    if (!universe?.gitRepo?.enabled) {
      throw new Error(`Universe ${universeSlug} does not have Git repo enabled`);
    }

    if (!universe?.gitRepo?.linkedRepo) {
      throw new Error(`Universe ${universeSlug} does not have a linked repository`);
    }

    umLog(`[UniverseBackend] Creating new Git sync engine for ${universeSlug}`, {
      linkedRepo: universe.gitRepo.linkedRepo,
      sourceOfTruth: universe.sourceOfTruth,
      schemaPath: universe.gitRepo.schemaPath
    });

    if (this.requiresPrimarySelection(universe)) {
      umWarn(`[UniverseBackend] Source of truth not set for ${universeSlug}. Prompting user selection before enabling sync.`);
      await this.promptForPrimarySelection(universe);
      throw new Error('Primary storage must be selected before enabling Git sync');
    }

    // Create provider with validation
    let provider;
    try {
      provider = await this.createProviderForUniverse(universe);
      if (!provider) {
        throw new Error(`Failed to create provider for universe ${universeSlug}`);
      }

      // Test provider availability with retry logic for transient network errors
      let isAvailable = false;
      let lastError = null;

      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          isAvailable = await provider.isAvailable();
          if (isAvailable) break;

          // If not available but no error, wait and retry
          if (attempt < 3) {
            umLog(`[UniverseBackend] Provider check attempt ${attempt} returned false, retrying...`);
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
          }
        } catch (error) {
          lastError = error;
          // Network errors are often transient, retry
          if (error.message?.includes('network') || error.message?.includes('fetch') || attempt < 3) {
            umLog(`[UniverseBackend] Provider check attempt ${attempt} failed (${error.message}), retrying...`);
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
            continue;
          }
          throw error;
        }
      }

      if (!isAvailable) {
        // Provider records the specific reason for each false-return; surface
        // it so the user / diagnostic panel sees the actual cause (401 vs 404
        // vs 403 vs network) instead of a generic "not available" message.
        const reason = provider.lastUnavailableReason || lastError?.message || 'unknown reason';

        // Auto-fallback: when the App-minted token successfully authenticates
        // but doesn't have access to the linked repo (404/403), retry with
        // OAuth. This is the structural fix for the "App works on desktop,
        // fails on mobile" class of failure — the server picks App
        // credentials by NODE_ENV, so dev and prod servers use different
        // GitHub Apps with different repo grants, even when the client
        // caches the same install_id. OAuth has `repo` scope and reliably
        // sees any private repo the user owns.
        const isRepoAccessFailure = typeof reason === 'string'
          && (reason.startsWith('404 ') || reason.startsWith('403 '));
        if (provider.authMethod === 'github-app' && isRepoAccessFailure) {
          umWarn(`[UniverseBackend] App provider unavailable (${reason.slice(0, 80)}…); retrying with OAuth`);
          this.notifyStatus('warning', 'GitHub App lacks repo access. Falling back to OAuth.');
          try {
            const oauthProvider = await this.createProviderForUniverse(universe, { forceOauth: true });
            if (oauthProvider && await oauthProvider.isAvailable()) {
              umLog(`[UniverseBackend] OAuth fallback succeeded for ${universeSlug}`);
              provider = oauthProvider;
              isAvailable = true;
            } else {
              const oauthReason = oauthProvider?.lastUnavailableReason || 'OAuth provider also unavailable';
              throw new Error(`App auth: ${reason} | OAuth fallback: ${oauthReason}`);
            }
          } catch (fallbackError) {
            // Propagate the combined context so the diagnostic panel shows
            // both branches' failure reasons, not just whichever fired last.
            throw new Error(`Provider for ${universeSlug} unavailable: ${fallbackError.message}`);
          }
        } else {
          throw new Error(`Provider for ${universeSlug} unavailable after 3 attempts: ${reason}`);
        }
      }

      umLog(`[UniverseBackend] Provider created and validated for ${universeSlug}`);
    } catch (error) {
      umError(`[UniverseBackend] Failed to create/validate provider for ${universeSlug}:`, error);
      this.notifyStatus('error', `Git sync setup failed: ${error.message}`);
      throw error;
    }

    // Create and configure engine
    // CRITICAL: Pass actual sourceOfTruth from universe, don't default to 'git'
    // This prevents Git from overriding local files when local is source of truth
    const sourceOfTruth = universe.sourceOfTruth || 'local';
    const fileName = universe.gitRepo.universeFile || `${universeSlug}.redstring`;
    const universeFolder = universe.gitRepo.universeFolder || universeSlug;
    // GitSyncEngine signature: (provider, sourceOfTruth, universeSlug, fileBaseName, universeFolder)
    const engine = new GitSyncEngine(provider, sourceOfTruth, universeSlug, fileName, universeFolder);

    // Redstring Cloud as primary: the repository is a one-way copy of it.
    this._wireGitMirror(engine, universeSlug);
    if (sourceOfTruth === SOURCE_OF_TRUTH.CLOUD) {
      engine.setMirror(true, { mirrorSha: (universe.cloud || universe.raw?.cloud)?.gitMirrorSha || null });
    }

    // Set up event handlers
    engine.onStatusChange((status) => {
      const universeName = universe.name || universeSlug;
      this.notifyStatus(status.type, `${universeName}: ${status.status}`);
    });

    // Too large for Git: remember that the repository holds an older copy,
    // and keep what Git won't take on this device (_keepHeldState).
    engine.onSyncHeld = (held) => {
      this._setGitSyncHeld(universeSlug, held).catch((error) => {
        umWarn('[UniverseBackend] Could not record the Git hold:', error);
      });
    };
    engine.onHeldState = (state) => this._keepHeldState(universeSlug, state);

    // Remote-divergence handler (optimistic concurrency). Called when a push
    // discovers the remote moved since our last sync — i.e. another device
    // committed. Decides 'overwrite' (contents equivalent — safe to push) or
    // 'conflict' (real divergence — surface the slot-conflict dialog and
    // block pushes until the user chooses).
    engine.onRemoteDivergence = async ({ remoteData }) => {
      try {
        const localState = this.storeOperations?.getState?.();
        if (!localState) return 'conflict';

        const verdict = await this._decideRemoteDivergence(localState, remoteData);
        if (verdict.decision === 'overwrite') return 'overwrite';

        const { remoteState } = verdict;
        // Unreadable remote: there is nothing to show the user in a diff, and
        // nothing we may overwrite. Block pushes and let the conflict UI
        // surface the raw situation.
        if (!remoteState) {
          this.notifyStatus('warning', `The repository copy of "${universe.name || universeSlug}" could not be read. Saving is paused so it is not overwritten.`);
          return 'conflict';
        }

        const remoteInfo = this.analyzeStoreData(remoteState);
        const localInfo = this.analyzeStoreData(localState);
        const liveUniverse = this.getUniverse(universeSlug) || universe;
        const conflict = {
          universeSlug,
          universeName: liveUniverse.name || universeSlug,
          sourceOfTruth: liveUniverse.sourceOfTruth,
          localData: {
            storeState: localState,
            nodeCount: localInfo.nodeCount,
            userNodeCount: localInfo.userNodeCount,
            graphCount: localInfo.graphCount,
            timestamp: localInfo.timestamp
          },
          gitData: {
            storeState: remoteState,
            nodeCount: remoteInfo.nodeCount,
            userNodeCount: remoteInfo.userNodeCount,
            graphCount: remoteInfo.graphCount,
            timestamp: remoteInfo.timestamp
          },
          primaryData: localState,
          requiresPrimarySelection: false,
          areIdentical: false,
          riskOverwriteEmptyPrimary: false,
          isRemoteDivergence: true
        };
        this.pendingConflict = conflict;
        this.notifyStatus('warning', `"${liveUniverse.name || universeSlug}" was changed on another device. Choose which version to keep.`);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('redstring:slot-conflict', { detail: conflict }));
        }
        return 'conflict';
      } catch (handlerError) {
        umWarn('[UniverseBackend] Remote-divergence handler failed — defaulting to conflict:', handlerError);
        return 'conflict';
      }
    };

    // Shared universes: someone else saved since this device last synced.
    // Merge instead of asking which version to keep; the dialog above stays
    // for what a merge can't settle (documentation/core-system/SHARED_UNIVERSE_SYNC.md).
    engine.onMergeRemote = (input) => this._planRemoteMerge(universeSlug, input);
    engine.onRemoteUpdate = (input) => this._applyRemoteUpdate(universeSlug, input);
    engine.onSaved = (timestamp) => {
      this._markSyncedIfShared(universeSlug);
      this._recordGitSaveTime(universeSlug, timestamp);
    };
    // Don't bring others' changes in while a local save is mid-flight.
    engine.isLocalBusy = () => {
      try {
        return !!(loadGateCoordinator?.isSaving || loadGateCoordinator?.hasUnsavedChanges?.());
      } catch (_) {
        return false;
      }
    };

    // Register engine
    this.gitSyncEngines.set(universeSlug, engine);
    this._startRemoteWatch();
    // A merge made at load (before this engine existed) waiting to be pushed.
    setTimeout(() => this._flushPendingPush(universeSlug), 0);

    // Seed first-contact state from any direct provider read that happened
    // before the engine existed (loadFromGitDirect during boot). A stale SHA
    // is safe — the write path detects divergence and pull-and-compares.
    const priorObservation = this.remoteObservations.get(universeSlug);
    if (!priorObservation && this.storeLineage?.has(universeSlug)) {
      engine.adoptBase(this.storeLineage.get(universeSlug));
    }
    if (priorObservation) {
      engine.markRemoteObserved(priorObservation);
      // Handed over: the engine keeps the state, this record keeps first contact.
      if (priorObservation.state) this.remoteObservations.set(universeSlug, { ...priorObservation, state: null });
      umLog(`[UniverseBackend] Seeded engine with prior remote observation for ${universeSlug}`, {
        sha: priorObservation.sha ? String(priorObservation.sha).substring(0, 8) : priorObservation.sha,
        nodeCount: priorObservation.nodeCount
      });
    }

    // Start engine
    try {
      engine.start();
      umLog(`[UniverseBackend] Git sync engine started for universe: ${universeSlug}`);
      this.notifyStatus('success', `Git sync enabled for ${universe.name || universeSlug}`);

      await this.ensureSaveCoordinator(engine);

      try {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('redstring:git-engine-ready', {
            detail: { slug: universeSlug }
          }));
        }
      } catch (eventError) {
        umWarn('[UniverseBackend] Failed to dispatch git-engine-ready event:', eventError);
      }
    } catch (startError) {
      umError(`[UniverseBackend] Failed to start engine for ${universeSlug}:`, startError);
      this.notifyStatus('error', `Failed to start Git sync: ${startError.message}`);
      throw startError;
    }

    return engine;
  }

  async ensureSaveCoordinator(engine = null) {
    try {
      const { saveCoordinator } = await import('../backend/sync/index.js');
      if (!saveCoordinator) {
        return null;
      }

      const fileStorage = await import('../store/fileStorage.js');
      const resolvedEngine = engine || saveCoordinator.gitSyncEngine || null;

      // Return contract (consumed by SaveCoordinator._normalizeSaveOutcome):
      //   { success: true }          — bytes confirmed on disk
      //   { skipped|blocked: true }  — a data-loss guard refused; data NOT persisted
      //   { failed: true, reason }   — local file expected but the write can't happen
      //   false                      — no local save target applicable (legacy no-op)
      // A throw is treated as failed by the coordinator.
      const saveToSlots = async (state, showSuccess = true, options = {}) => {
          const slug = this.activeUniverseSlug;

          // GUARD: Reject stale saves from a different universe
          if (state?._universeSlug && slug && state._universeSlug !== slug) {
            umWarn(`[UniverseBackend] Rejected stale save: state belongs to "${state._universeSlug}" but active is "${slug}"`);
            return { blocked: true, reason: 'state belongs to a different universe' };
          }

          // GUARD: A slot conflict is awaiting the user's decision — the
          // store holds temporary fallback data from one slot, and writing
          // it now would destroy the OTHER slot's divergent content while
          // the dialog asking which to keep is still open.
          if (this.pendingConflict?.universeSlug === slug) {
            umLog(`[UniverseBackend] Autosave suppressed: slot conflict pending for ${slug}`);
            return { blocked: true, reason: 'storage conflict awaiting resolution' };
          }

          const universe = slug ? this.getUniverse(slug) : null;

          if (universe?.localFile?.enabled) {
            if (!this.fileHandles.get(slug)) {
              if (universe?.localFile?.hadFileHandle) {
                // The universe HAS a real file but we lost the handle
                // (restart, revoked permission). This is a genuine failure
                // the user must see — not a silent skip: their edits are not
                // reaching the file they believe is being saved.
                umWarn(`[UniverseBackend] Local file disconnected for ${slug}. Save NOT persisted to file.`);
                return { failed: true, reason: 'local file disconnected. Reconnect the file to resume saving.' };
              }
              // Never had a file yet — nothing to write to. Not an error;
              // file creation happens through explicit link/create flows.
              return false;
            }

            const blocked = this._localSaveBlocked(slug, universe, state);
            if (blocked) return blocked;

            return this.saveToLinkedLocalFile(slug, state, {
              suppressNotification: showSuccess === false,
              // The save worker's serialization of this same state, so the
              // export and stringify don't run again on the main thread.
              serializedData: options?.preSerialized ? options.serializedData : null
            });
          }

          // A Git-linked universe with no local file: this browser's copy of
          // it is the device's local copy — what a restart reads back, and
          // where edits made offline live until they reach Git. Autosave used
          // to skip it (the legacy single-slot store below is never read by
          // any universe load), so a restart dropped those edits. A universe
          // kept only in this browser is the same case, with no Git to reach.
          const browserIsItsCopy = universe?.gitRepo?.enabled
            || universe?.sourceOfTruth === SOURCE_OF_TRUTH.BROWSER
            || universe?.sourceOfTruth === SOURCE_OF_TRUTH.CLOUD;
          if (browserIsItsCopy && universe?.browserStorage?.enabled && universe?.browserStorage?.key) {
            const blocked = this._localSaveBlocked(slug, universe, state);
            if (blocked) return blocked;
            try {
              const data = options?.preSerialized && options.serializedData ? options.serializedData : exportToRedstring(state);
              await this.saveToBrowserStorage(universe, data, { syncBase: this._baseForSavedState(slug, state) });
              return true;
            } catch (error) {
              return { failed: true, reason: `browser storage: ${error?.message || error}` };
            }
          }

          if (typeof fileStorage?.saveToFile === 'function') {
            return fileStorage.saveToFile(state, showSuccess);
          }

          return false;
        };
      const localSaveAdapter = {
        saveToFile: async (state, showSuccess = true, options = {}) => {
          const result = await saveToSlots(state, showSuccess, options);
          // The cloud slot follows a save that landed on this device, never
          // one that a guard refused.
          if (result === true || result?.success === true) {
            const slug = this.activeUniverseSlug;
            if (slug && (!state?._universeSlug || state._universeSlug === slug)) queueCloudPush(this, slug, state);
          }
          return result;
        }
      };

      if (!saveCoordinator.isEnabled) {
        saveCoordinator.initialize(localSaveAdapter, resolvedEngine);
        umLog('[UniverseBackend] SaveCoordinator initialized', {
          hasGitEngine: !!resolvedEngine
        });
      } else {
        saveCoordinator.fileStorage = localSaveAdapter;
        saveCoordinator.setGitSyncEngine(resolvedEngine);

        umLog('[UniverseBackend] SaveCoordinator dependencies refreshed', {
          hasGitEngine: !!resolvedEngine
        });
      }

      return saveCoordinator;
    } catch (error) {
      umWarn('[UniverseBackend] ensureSaveCoordinator failed:', error);
      return null;
    }
  }

  /**
   * Create a Git provider for a universe.
   *
   * options.forceOauth — skip the GitHub App branch for this call only.
   * Used by ensureGitSyncEngine to retry with OAuth when the App-minted
   * token returns 404/403 on the linked repo (the App install can't see
   * the repo from this server's environment, e.g. dev App on a Cloud Run
   * deployment where the user's repo is granted to the prod App).
   */
  async createProviderForUniverse(universe, options = {}) {
    const linkedRepo = universe.gitRepo.linkedRepo;
    let user, repo;

    if (typeof linkedRepo === 'string') {
      const parts = linkedRepo.split('/');
      user = parts[0];
      repo = parts[1];
    } else if (linkedRepo && typeof linkedRepo === 'object') {
      user = linkedRepo.user;
      repo = linkedRepo.repo;
    }

    if (!user || !repo) {
      throw new Error('Invalid repository configuration');
    }

    const forge = devForgeConfig();
    if (forge) {
      return SemanticProviderFactory.createProvider({
        ...devForgeProvider(forge), user, repo,
        semanticPath: universe.gitRepo.schemaPath || 'schema'
      });
    }

    // Get authentication with better error handling
    let token, authMethod, installationId;

    try {
      // Try GitHub App first (preferred) unless caller forced OAuth.
      const app = options.forceOauth ? null : persistentAuth.getAppInstallation?.();
      if (app?.installationId) {
        if (usesDeviceFlowAuth()) {
          // Native shells (Electron, Capacitor/iOS): stored accessToken is a
          // long-lived user-to-server token from device flow. No oauth-server
          // to mint installation tokens — and we don't need one. Use the
          // stored token directly. (Must match the branch in the direct-load
          // provider path below, or loads work on iOS while sync never
          // starts: "Awaiting sync engine".)
          if (app.accessToken) {
            token = app.accessToken;
            authMethod = 'github-app';
            installationId = app.installationId;
          }
        } else {
          // Check if cached token is still valid (expires in 1 hour, refresh if < 5 min remaining)
          const tokenExpiresAt = app.tokenExpiresAt ? new Date(app.tokenExpiresAt) : null;
          const now = new Date();
          const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60 * 1000);
          const needsRefresh = !app.accessToken || !tokenExpiresAt || tokenExpiresAt < fiveMinutesFromNow;

          if (needsRefresh) {
            umLog('[UniverseBackend] Refreshing GitHub App token...');
            const { oauthFetch } = await import('./bridgeConfig.js');
            // No answer (no network yet after coming back from the
            // background, or the server's cooldown after one failure) falls
            // back to OAuth like a refused mint, rather than throwing: a throw
            // here left the engine unmade and the indicator on "Syncing...".
            const tokenResp = await oauthFetch('/api/github/app/installation-token', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ installation_id: app.installationId })
            }).catch((mintError) => {
              umWarn(`[UniverseBackend] Could not reach the server for a GitHub App token (${mintError?.message || mintError}), falling back to OAuth`);
              return null;
            });

            if (tokenResp?.ok) {
              const tokenData = await tokenResp.json();
              token = tokenData.token;
              authMethod = 'github-app';
              installationId = app.installationId;

              // Calculate expiry time (1 hour from now)
              const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

              // Update stored installation with fresh token and expiry
              const updatedApp = { ...app, accessToken: token, tokenExpiresAt: expiresAt.toISOString() };
              await persistentAuth.storeAppInstallation(updatedApp);
              umLog('[UniverseBackend] GitHub App token refreshed');
            } else if (tokenResp) {
              umWarn(`[UniverseBackend] Failed to get GitHub App token (${tokenResp.status}), falling back to OAuth`);
            }
          } else {
            // Use cached token (no log spam)
            token = app.accessToken;
            authMethod = 'github-app';
            installationId = app.installationId;
          }
        }
      }

      // Fallback to OAuth if GitHub App failed
      if (!token) {
        umLog(`[UniverseBackend] Using OAuth authentication for ${user}/${repo}`);
        token = await persistentAuth.getAccessToken();
        authMethod = 'oauth';

        if (!token) {
          throw new Error('No valid authentication token available');
        }
      }
    } catch (error) {
      umError('[UniverseBackend] Authentication failed:', error);
      throw new Error(`Authentication required for Git operations: ${error.message}`);
    }

    if (!token) {
      throw new Error('No valid authentication token available');
    }

    const providerConfig = {
      type: 'github',
      user,
      repo,
      token,
      authMethod,
      semanticPath: universe.gitRepo.schemaPath || 'schema'
    };

    if (installationId) {
      providerConfig.installationId = installationId;
    }

    // Saves made with the GitHub App's token are otherwise all signed by the
    // app: name the person, so History shows who saved what. GitHub links a
    // commit to an account by its noreply address.
    const me = persistentAuth.getUserData?.();
    if (me?.login && me?.id) {
      providerConfig.commitAuthor = { name: me.login, email: `${me.id}+${me.login}@users.noreply.github.com` };
    }

    return SemanticProviderFactory.createProvider(providerConfig);
  }

  /**
   * Stop and remove Git sync engine for a universe
   */
  async removeGitSyncEngine(universeSlug) {
    const engine = this.gitSyncEngines.get(universeSlug);
    if (engine) {
      this._keepLineageOf(universeSlug, engine);
      engine.stop();
      this.gitSyncEngines.delete(universeSlug);
      umLog(`[UniverseBackend] Removed Git sync engine for universe: ${universeSlug}`);
    }
  }

  /**
   * Set Git sync engine for universe with STRICT singleton protection
   */
  setGitSyncEngine(slug, gitSyncEngine) {
    // Check if we already have an engine for this universe
    const existingEngine = this.gitSyncEngines.get(slug);
    // If it's the same engine instance, do nothing to avoid log spam
    if (existingEngine && existingEngine === gitSyncEngine) {
      return true;
    }
    if (existingEngine && existingEngine !== gitSyncEngine) {
      // STRICT: Never allow replacement during startup to prevent loops
      umWarn(`[UniverseBackend] STRICTLY REJECTING duplicate engine for ${slug} - one already exists`);
      gitSyncEngine.stop(); // Stop the duplicate engine immediately
      return false;
    }

    this.gitSyncEngines.set(slug, gitSyncEngine);
    umLog(`[UniverseBackend] Git sync engine registered for universe: ${slug}`);
    return true;
  }

  /**
   * Get Git sync engine for universe
   */
  getGitSyncEngine(slug) {
    return this.gitSyncEngines.get(slug);
  }

  /**
   * Get file handle for universe
   */
  getFileHandle(slug) {
    return this.fileHandles.get(slug);
  }

  /**
   * Ensure GitHub App access token (with refresh)
   */
  async ensureGitHubAppAccessToken(forceRefresh = false) {
    if (!persistentAuth?.getAppInstallation) {
      return null;
    }

    const installation = persistentAuth.getAppInstallation();
    if (!installation?.installationId) {
      return null;
    }

    const { installationId } = installation;
    let token = installation.accessToken || null;
    const lastUpdated = installation.lastUpdated || 0;
    const TOKEN_STALE_AFTER_MS = 45 * 60 * 1000; // refresh 15 minutes before expiry
    const tokenStale = forceRefresh || !token || (Date.now() - lastUpdated) > TOKEN_STALE_AFTER_MS;

    if (!tokenStale && token) {
      return { token, installationId };
    }

    // Native shells: device-flow user-to-server tokens aren't refreshed via
    // oauth-server. Trust the stored token; if it's been revoked,
    // downstream API calls will surface the failure.
    if (usesDeviceFlowAuth()) {
      return token ? { token, installationId } : null;
    }

    try {
      const response = await oauthFetch('/api/github/app/installation-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installation_id: installationId })
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(`status ${response.status} ${errorText}`);
      }

      const data = await response.json();
      token = data?.token || null;

      if (token) {
        const updated = {
          ...installation,
          accessToken: token,
          lastUpdated: Date.now()
        };
        try {
          await persistentAuth.storeAppInstallation(updated);
        } catch (error) {
          umWarn('[UniverseBackend] Failed to persist refreshed GitHub App token:', error);
        }
        return { token, installationId };
      }
    } catch (error) {
      umWarn('[UniverseBackend] GitHub App token refresh failed:', error);
    }

    return token ? { token, installationId } : null;
  }

  /**
   * Ensure OAuth access token (with refresh)
   */
  async ensureOAuthAccessToken(forceRefresh = false) {
    if (!persistentAuth?.getAccessToken) {
      return null;
    }

    try {
      if (forceRefresh && typeof persistentAuth.refreshAccessToken === 'function') {
        await persistentAuth.refreshAccessToken();
      }

      let token = await persistentAuth.getAccessToken();
      if (!token && typeof persistentAuth.refreshAccessToken === 'function') {
        await persistentAuth.refreshAccessToken();
        token = await persistentAuth.getAccessToken();
      }
      return token || null;
    } catch (error) {
      umWarn('[UniverseBackend] OAuth token retrieval failed:', error);
      return null;
    }
  }

  /**
   * Discover universes in a repository.
   *
   * Cache-first and two-pass: the file list lands (and paints) before any file
   * is downloaded, then counts fill in for files whose content we haven't read
   * before. Results are written through `repoDiscoveryCache`, so the UI can
   * render the last-known list synchronously on mount and watch this refresh it.
   *
   * @param {Object} repoConfig - { user, repo, authMethod }
   * @param {Object} [options]
   * @param {boolean} [options.skipCounts] - list only; leave counts as-is
   * @param {boolean} [options.silent] - suppress status banners (background sweeps)
   */
  async discoverUniversesInRepository(repoConfig, options = {}) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const repoKey = `${repoConfig.user}/${repoConfig.repo}`;
    repoDiscoveryCache.markLoading(repoConfig.user, repoConfig.repo, true);

    try {
      umLog(`[UniverseBackend] Discovering universes in ${repoKey}...`);

      const resolveDiscoveryAuth = async (preferredMethod = null) => {
        if (!preferredMethod || preferredMethod === 'github-app') {
          const appToken = await this.ensureGitHubAppAccessToken(preferredMethod === 'github-app');
          if (appToken?.token) {
            return { token: appToken.token, authMethod: 'github-app', installationId: appToken.installationId };
          }
        }
        const oauthToken = await this.ensureOAuthAccessToken(false);
        if (oauthToken) {
          return { token: oauthToken, authMethod: 'oauth' };
        }
        return { token: null, authMethod: null };
      };

      const refreshDiscoveryAuth = async (currentContext) => {
        if (!currentContext) return null;
        if (currentContext.authMethod === 'github-app') {
          const refreshed = await this.ensureGitHubAppAccessToken(true);
          if (refreshed?.token) {
            return { token: refreshed.token, authMethod: 'github-app', installationId: refreshed.installationId };
          }
          const fallback = await this.ensureOAuthAccessToken(true);
          if (fallback) {
            return { token: fallback, authMethod: 'oauth' };
          }
          return null;
        }
        const refreshedOAuth = await this.ensureOAuthAccessToken(true);
        return refreshedOAuth ? { token: refreshedOAuth, authMethod: 'oauth' } : null;
      };

      const authContext = await resolveDiscoveryAuth(repoConfig.authMethod || null);
      if (!authContext?.token) {
        throw new Error('Authentication required to discover universes');
      }

      const providerBaseConfig = {
        type: repoConfig.type || 'github',
        user: repoConfig.user,
        repo: repoConfig.repo,
        semanticPath: repoConfig.semanticPath || 'schema'
      };

      const runDiscovery = async (context, allowRetry = true) => {
        const providerConfig = { ...providerBaseConfig, token: context.token, authMethod: context.authMethod || 'oauth' };
        if (context.installationId) {
          providerConfig.installationId = context.installationId;
        }
        const provider = SemanticProviderFactory.createProvider(providerConfig);
        try {
          return { result: await listUniverseFiles(provider), provider };
        } catch (error) {
          const message = error?.message || '';
          const isAuthError = message.includes('401') || message.toLowerCase().includes('unauthorized');
          if (allowRetry && isAuthError) {
            const refreshedContext = await refreshDiscoveryAuth(context);
            if (refreshedContext?.token && refreshedContext.token !== context.token) {
              umLog('[UniverseBackend] Retrying universe discovery with refreshed credentials');
              return runDiscovery(refreshedContext, false);
            }
          }
          throw error;
        }
      };

      // Pass 1 — listing. Cheap, and it carries each file's blob sha.
      const { result: { universes: listed, stats }, provider } = await runDiscovery(authContext, true);
      umLog(`[UniverseBackend] Listed ${listed.length} universe files in ${repoKey}`);

      // Anything we've already read at this exact sha resolves with no network
      // work at all, so the first paint usually arrives fully populated.
      const seeded = listed.map((file) => {
        const cached = repoDiscoveryCache.getCountsForSha(repoConfig.user, repoConfig.repo, file.path, file.sha);
        return cached ? withCounts(file, cached) : file;
      });
      repoDiscoveryCache.setRepoItems(repoConfig.user, repoConfig.repo, seeded);

      if (listed.length === 0) {
        if (!options.silent) this.notifyStatus('info', `No universes found in ${repoKey}`);
        return seeded;
      }

      if (options.skipCounts) {
        return seeded;
      }

      // Pass 2 — counts for anything not already cached. Each resolved file is
      // written straight back to the cache so rows lose their "?" one by one.
      const { files: hydrated, downloads, cacheHits } = await hydrateUniverseCounts(
        provider,
        repoConfig,
        seeded,
        (partial) => repoDiscoveryCache.setRepoItems(repoConfig.user, repoConfig.repo, [...partial])
      );

      repoDiscoveryCache.setRepoItems(repoConfig.user, repoConfig.repo, hydrated);
      umLog(`[UniverseBackend] Discovered ${hydrated.length} universes in ${repoKey} (${cacheHits} cached, ${downloads} downloaded)`);
      // Background sweeps stay quiet — a status banner per repo on panel open
      // is exactly the intrusion auto-discovery is supposed to avoid.
      if (!options.silent) {
        this.notifyStatus('info', `Discovery: ${hydrated.length} found • scanned ${stats.scannedDirs} dirs • ${cacheHits} cached • ${downloads} read`);
      }

      return hydrated;
    } catch (error) {
      umError('[UniverseBackend] Universe discovery failed:', error);
      // Keep the last known list on screen with an error marker — a failed scan
      // must not read as "this repository is empty".
      repoDiscoveryCache.setRepoItems(repoConfig.user, repoConfig.repo, null, {
        error: error?.message || 'Discovery failed',
        scanned: false
      });
      throw error;
    }
  }

  /**
   * Discover across every repository linked to any universe, plus any extra
   * repos the caller names. Runs on panel mount so the lists are already
   * populated; cached repos cost a listing call and no downloads.
   */
  async discoverAllLinkedRepositories(extraRepos = []) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const targets = new Map();
    const add = (user, repo, authMethod) => {
      if (!user || !repo) return;
      const key = `${user}/${repo}`;
      if (!targets.has(key)) targets.set(key, { user, repo, authMethod: authMethod || 'oauth' });
    };

    for (const universe of this.universes.values()) {
      const linked = universe?.gitRepo?.linkedRepo;
      if (typeof linked === 'string' && linked.includes('/')) {
        const [user, repo] = linked.split('/');
        add(user, repo, universe.gitRepo.authMethod);
      } else if (linked?.user && linked?.repo) {
        add(linked.user, linked.repo, linked.authMethod || universe.gitRepo?.authMethod);
      }
    }

    for (const entry of extraRepos || []) {
      add(entry?.user || entry?.owner?.login || entry?.owner, entry?.repo || entry?.name, entry?.authMethod);
    }

    if (targets.size === 0) return [];

    // Sequential: discovery is bounded by GitHub rate limits, and a burst of
    // parallel scans on mount is exactly the intrusive behavior to avoid.
    const results = [];
    for (const target of targets.values()) {
      try {
        const items = await this.discoverUniversesInRepository(target, { silent: true });
        results.push({ ...target, items });
      } catch (error) {
        umWarn(`[UniverseBackend] Background discovery failed for ${target.user}/${target.repo}:`, error?.message || error);
        results.push({ ...target, items: [], error: error?.message });
      }
    }
    return results;
  }

  /**
   * Link to a discovered universe
   */
  async linkToDiscoveredUniverse(discoveredUniverse, repoConfig) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    try {
      // If this is a brand new universe (from creating a new repo), create it locally first
      if (discoveredUniverse.isNew) {
        umLog(`[UniverseBackend] Creating new universe from new repository: ${discoveredUniverse.name}`);

        // Create the universe locally
        const result = await this.createUniverse(discoveredUniverse.name, {
          enableGit: true,
          enableLocal: false
        });

        const slug = result.createdUniverse?.slug || discoveredUniverse.slug;

        // Now link it to the repository
        const universeConfig = createUniverseConfigFromDiscovered({
          ...discoveredUniverse,
          slug: slug
        }, repoConfig);

        // Update the universe with git config
        const existing = this.universes.get(slug);
        if (existing) {
          const updated = {
            ...existing,
            ...universeConfig,
            sourceOfTruth: 'git',
            metadata: {
              ...existing.metadata,
              ...universeConfig.metadata,
              createdWithRepo: new Date().toISOString()
            }
          };
          this.universes.set(slug, this.safeNormalizeUniverse(updated));
          this.saveToStorage();

          // Setup Git sync engine
          try {
            await this.ensureGitSyncEngine(slug);
          } catch (error) {
            umWarn(`[UniverseBackend] Failed to setup engine for new universe ${slug}:`, error);
          }

          // Switch to the new universe
          await this.switchActiveUniverse(slug);

          this.notifyStatus('success', `Created universe "${discoveredUniverse.name}" linked to repository`);
          return slug;
        }
      }

      umLog(`[UniverseBackend] Linking to discovered universe: ${discoveredUniverse.name}`);
      const universeConfig = createUniverseConfigFromDiscovered(discoveredUniverse, repoConfig);

      // A slug is a local name, not an identity. Updating in place is only a
      // relink when the existing universe already points at this same repo
      // file. Anything else — a local-only universe, or one linked to another
      // repo or file — merely shares a name, and overwriting its gitRepo
      // would aim that universe's saves at someone else's file. It gets its
      // own slug instead.
      let existingEntry = this.resolveUniverseEntry(universeConfig.slug);
      if (existingEntry && !isSameGitTarget(existingEntry.universe?.gitRepo, universeConfig.gitRepo)) {
        const freshSlug = this.generateUniqueSlug(universeConfig.slug || universeConfig.name);
        umLog(`[UniverseBackend] Slug "${universeConfig.slug}" belongs to a different universe; linking discovered universe as "${freshSlug}"`);
        universeConfig.slug = freshSlug;
        existingEntry = null;
      }
      if (existingEntry) {
        const { key, universe: existing } = existingEntry;
        const updated = {
          ...existing,
          ...universeConfig,
          metadata: {
            ...existing.metadata,
            ...universeConfig.metadata,
            relinked: new Date().toISOString()
          }
        };
        this.universes.set(key, this.safeNormalizeUniverse(updated));
        this.saveToStorage();
        this.notifyStatus('info', `Updated universe link: ${universeConfig.name}`);

        // Remove old engine and create new one with updated config
        if (this.gitSyncEngines.has(key)) {
          umLog(`[UniverseBackend] Removing old Git sync engine for relinked universe: ${key}`);
          await this.removeGitSyncEngine(key);
        }

        // Ensure Git sync engine is set up for the updated universe
        try {
          await this.ensureGitSyncEngine(key);
        } catch (error) {
          umWarn(`[UniverseBackend] Failed to setup engine for updated universe ${key}:`, error);
        }

        return key;
      }

      const slug = universeConfig.slug;
      this.universes.set(slug, this.safeNormalizeUniverse(universeConfig));
      this.saveToStorage();
      this.notifyStatus('success', `Linked universe: ${universeConfig.name}`);

      // Auto-setup Git sync engine
      try {
        await this.ensureGitSyncEngine(slug);
      } catch (error) {
        umWarn(`[UniverseBackend] Failed to setup engine for new universe ${slug}:`, error);
      }

      return slug;
    } catch (error) {
      umError('[UniverseBackend] Failed to link discovered universe:', error);
      throw error;
    }
  }

  /**
   * Switch active universe
   */
  /**
   * Everything owed to the active universe before the store stops holding it:
   * its save, and the timers and caches still holding its data.
   */
  async _releaseOutgoingUniverse({ saveCurrent } = {}) {
    // Save current universe before switching (unless explicitly disabled)
    // Check if active universe actually exists before trying to save (it might have been deleted)
    if (saveCurrent !== false && this.activeUniverseSlug && this.universes.has(this.activeUniverseSlug)) {
      try {
        const saved = await this.saveActiveUniverse();
        // A refused save returns its reasons rather than throwing. The pending
        // saves are cancelled next, so say it now: nothing else will.
        if (saved && !Array.isArray(saved) && saved.results?.length === 0) {
          const outgoing = this.getUniverse(this.activeUniverseSlug);
          umWarn('[UniverseBackend] Save before switch refused:', saved.errors);
          this.notifyStatus('warning', `"${outgoing?.name || this.activeUniverseSlug}" wasn't saved before switching (${String(saved.errors?.[0] || '').replace(/^Save suppressed: /, '')}). Its saved copy is unchanged.`);
        } else {
          umLog('[UniverseBackend] Saved current universe before switching');
        }
      } catch (error) {
        umWarn('[UniverseBackend] Failed to save current universe before switch:', error);
        this.notifyStatus('warning', `Could not save "${this.getUniverse(this.activeUniverseSlug)?.name || this.activeUniverseSlug}" before switching. Its latest changes may not be persisted.`);
      }
    }

    // Cancel any debounced save still holding the OUTGOING universe's
    // snapshot. Without this, a save timer scheduled with universe A's state
    // can fire after the slug flips and write A's data into B's file. Same
    // for the Git autosave policy's idle/max timers.
    try {
      const { saveCoordinator } = await import('../backend/sync/index.js');
      saveCoordinator?.cancelPendingSaves?.();
    } catch (e) {
      umWarn('[UniverseBackend] Could not cancel pending saves before switch:', e);
    }
    try {
      const { gitAutosavePolicy } = await import('./GitAutosavePolicy.js');
      gitAutosavePolicy?.clearPending?.();
    } catch (e) {
      umWarn('[UniverseBackend] Could not clear git autosave batch before switch:', e);
    }
    // Release the outgoing universe's images: the Wikipedia thumbnails and the
    // uploaded originals cached for viewing. Nothing else frees them, so every
    // universe opened in a session stayed resident.
    try {
      const [{ default: useImageCache }, { clearImageBlobCache }] = await Promise.all([
        import('./imageCache.js'),
        import('./imageBlobStore.js'),
      ]);
      useImageCache.getState().clearAll();
      clearImageBlobCache();
    } catch (e) {
      umWarn('[UniverseBackend] Could not release image caches before switch:', e);
    }
  }

  async switchActiveUniverse(slug, options = {}) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    umLog(`[UniverseBackend] Switching to universe: ${slug}`);

    const resolved = this.resolveUniverseEntry(slug);
    if (!resolved) {
      throw new Error(`Universe not found: ${slug}`);
    }
    const { key, universe } = resolved;

    if (this.activeUniverseSlug === key) {
      return { universe, storeState: null }; // Already active
    }

    // Your universes haven't been read on a page opened from a shared link.
    // Going to one is an ordinary launch, with this universe as the active one.
    if (this.bootVisit && !universe.readOnly) {
      this.bootVisit = false;
      this.activeUniverseSlug = key;
      this.saveToStorage();
      clearSharedLinkFromAddress();
      window.location.reload();
      return { universe, storeState: null };
    }

    // A read-only universe has nothing to save, and nothing to come back to.
    const leavingReadOnly = this.getActiveUniverse()?.readOnly ? this.activeUniverseSlug : null;
    if (leavingReadOnly) options = { ...options, saveCurrent: false };

    await this._releaseOutgoingUniverse(options);

    // CRITICAL: Cancel any pending background loads to prevent overwriting
    this.pendingBackgroundLoadId = null;

    // Load the universe data BEFORE flipping the active slug. If the load
    // fails, the store still holds the previous universe's data — and with
    // the slug already flipped, a "Save Now" would write the OLD universe's
    // content into the NEW universe's file. Flip only on success.
    let storeState;
    try {
      storeState = await this.loadUniverseData(universe);

      // Update universe metadata with current metrics after loading
      if (storeState) {
        const nodeCount = storeState.nodePrototypes
          ? (storeState.nodePrototypes instanceof Map ? storeState.nodePrototypes.size : Object.keys(storeState.nodePrototypes).length)
          : 0;

        const graphCount = storeState.graphs
          ? (storeState.graphs instanceof Map ? storeState.graphs.size : Object.keys(storeState.graphs).length)
          : 0;

        let connectionCount = 0;
        if (storeState.edges) {
          connectionCount = storeState.edges instanceof Map ? storeState.edges.size : Object.keys(storeState.edges).length;
        } else if (storeState.graphs) {
          const graphs = storeState.graphs instanceof Map ? Array.from(storeState.graphs.values()) : Object.values(storeState.graphs || {});
          connectionCount = graphs.reduce((total, g) => total + (Array.isArray(g?.edgeIds) ? g.edgeIds.length : 0), 0);
        }

        // The universe list orders by lastOpened, most recent first. Stamp the
        // one we're leaving too (a hair earlier than the incoming one) so it
        // lands second rather than falling back to whenever it was opened —
        // a universe restored at boot was never stamped at all.
        const now = Date.now();
        const outgoing = this.activeUniverseSlug && this.universes.get(this.activeUniverseSlug);
        if (outgoing) {
          this.updateUniverse(this.activeUniverseSlug, {
            metadata: { ...outgoing.metadata, lastOpened: new Date(now - 1).toISOString() }
          }, { silent: true });
        }

        this.updateUniverse(key, {
          nodeCount,
          connectionCount,
          graphCount,
          metadata: {
            ...universe.metadata,
            nodeCount,
            connectionCount,
            graphCount,
            lastOpened: new Date(now).toISOString()
          }
        });
      }
    } catch (error) {
      umError('[UniverseBackend] Failed to load universe data:', error);
      this.notifyStatus('error', `Failed to load universe "${universe.name || key}": ${error.message}. Still on the previous universe.`);
      // The active slug was NOT flipped — the previous universe remains
      // active and its data in the store remains saveable to its own file.
      throw error;
    }

    // Load succeeded — NOW commit the switch.
    if (universe.readOnly && !leavingReadOnly && !this.bootVisit) this.readOnlyReturnSlug = this.activeUniverseSlug;
    if (leavingReadOnly) {
      this.universes.delete(leavingReadOnly);
      this.readOnlyStates.delete(leavingReadOnly);
    }
    this.activeUniverseSlug = key;
    // Before the store loads: the load is not an edit, and nothing after it saves.
    setReadOnlyUniverse(universe.readOnly
      ? { slug: key, name: universe.name, sourceUrl: universe.readOnly.sourceUrl }
      : null);
    if (!universe.readOnly) clearSharedLinkFromAddress();
    this.saveToStorage();
    this.notifyStatus('info', `Switched to universe: ${universe.name}`);

    const result = { universe, storeState };

    // CRITICAL: Load the new universe data into the graph store
    if (result?.storeState) {
      if (this.storeOperations?.loadUniverseFromFile) {
        umLog('[UniverseBackend] Loading new universe data into graph store...');
        result.storeState._universeSlug = key;
        try {
          const success = this.storeOperations.loadUniverseFromFile(result.storeState);
          if (success) {
            // Validate that data was actually loaded
            const storeState = this.storeOperations.getState();
            const nodeCount = storeState?.nodePrototypes ? (storeState.nodePrototypes instanceof Map ? storeState.nodePrototypes.size : Object.keys(storeState.nodePrototypes).length) : 0;
            const graphCount = storeState?.graphs ? (storeState.graphs instanceof Map ? storeState.graphs.size : Object.keys(storeState.graphs).length) : 0;

            umLog('[UniverseBackend] Successfully loaded universe data into graph store:', {
              nodeCount,
              graphCount,
              isUniverseLoaded: storeState?.isUniverseLoaded,
              hasUniverseFile: storeState?.hasUniverseFile
            });

            const universeName = result.universe?.name || slug;
            if (nodeCount > 0 || graphCount > 0) {
              this.notifyStatus('success', `Loaded ${universeName}: ${nodeCount} nodes, ${graphCount} graphs`);
            } else {
              this.notifyStatus('info', `Switched to empty universe: ${universeName}`);
            }
          } else {
            throw new Error('Store loading returned false');
          }
        } catch (error) {
          umError('[UniverseBackend] Failed to load universe data into graph store:', error);
          this.notifyStatus('error', `Failed to load universe data: ${error.message}`);
          throw error; // Re-throw to surface the error to UI
        }
      } else {
        umError('[UniverseBackend] CRITICAL: Cannot load universe data - store operations not available');
        this.notifyStatus('error', 'Critical error: Store operations not initialized. Please refresh the page.');

        // Try to re-setup store operations
        try {
          await this.setupStoreOperations();
          if (this.storeOperations?.loadUniverseFromFile) {
            umLog('[UniverseBackend] Store operations recovered, retrying data load...');
            this.storeOperations.loadUniverseFromFile(result.storeState);
            this.notifyStatus('success', `Universe switched after recovery: ${result.universe?.name || slug}`);
          }
        } catch (recoveryError) {
          umError('[UniverseBackend] Failed to recover store operations:', recoveryError);
          throw new Error(`Universe data loading failed: Store operations unavailable. Please refresh the page.`);
        }
      }
    } else {
      umWarn('[UniverseBackend] No storeState returned from universe switch - universe may be empty');
      this.notifyStatus('info', `Switched to empty universe: ${slug}`);
    }

    // Ensure engine is set up for the new active universe if Git is enabled
    const switchedUniverse = this.getUniverse(slug);
    if (switchedUniverse?.gitRepo?.enabled && switchedUniverse?.gitRepo?.linkedRepo) {
      try {
        await this.ensureGitSyncEngine(slug);
      } catch (error) {
        umWarn(`[UniverseBackend] Failed to setup engine after universe switch:`, error);
      }
    }

    return result;
  }

  /**
   * Save active universe
   */
  async saveActiveUniverse(storeState = null, options = {}) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    // Get current store state if not provided
    if (!storeState && this.storeOperations?.getState) {
      storeState = this.storeOperations.getState();
    }

    umLog('[UniverseBackend] Saving active universe with store state:', {
      hasStoreState: !!storeState,
      hasGraphs: storeState?.graphs ? (storeState.graphs instanceof Map ? storeState.graphs.size : Object.keys(storeState.graphs).length) : 0,
      hasNodes: storeState?.nodePrototypes ? (storeState.nodePrototypes instanceof Map ? storeState.nodePrototypes.size : Object.keys(storeState.nodePrototypes).length) : 0
    });

    // Implementation is below - calling the full saveActiveUniverse implementation
    return this.saveActiveUniverseInternal(storeState, options);
  }

  /**
   * Internal save implementation
   */
  async saveActiveUniverseInternal(storeState, options = {}) {
    let universe = this.getActiveUniverse();
    if (!universe) {
      throw new Error('No active universe to save');
    }

    if (universe.readOnly) {
      return { results: [], errors: ['Save suppressed: this universe is read only'] };
    }

    // Don't auto-save while a slot conflict is pending user resolution.
    // The store may contain temporary safe-fallback data that should not
    // be persisted until the user resolves the conflict.
    // Allow explicit conflict resolution saves via isConflictResolution flag.
    if (this.pendingConflict?.universeSlug === universe.slug && !options.isConflictResolution) {
      umLog('[UniverseBackend] Save suppressed: slot conflict pending for', universe.slug);
      return { results: [], errors: ['Save suppressed: conflict pending'] };
    }

    // Get store state if not provided
    if (!storeState) {
      if (this.storeOperations?.getState) {
        storeState = this.storeOperations.getState();
      } else {
        throw new Error('No store state provided and store operations not available');
      }
    }

    // Identity/load-state guards — same protections the SaveCoordinator
    // adapter applies, enforced here because direct callers (switch pre-save,
    // periodic saves) bypass the adapter.
    if (storeState?._universeSlug && storeState._universeSlug !== universe.slug) {
      umWarn(`[UniverseBackend] Save suppressed: state belongs to "${storeState._universeSlug}" but active universe is "${universe.slug}"`);
      return { results: [], errors: ['Save suppressed: state belongs to a different universe'] };
    }
    if (storeState?.universeLoadingError) {
      umWarn(`[UniverseBackend] Save suppressed: universe load failed (${storeState.universeLoadingError})`);
      return { results: [], errors: ['Save suppressed: universe failed to load'] };
    }
    // This path writes to local + Git directly, bypassing SaveCoordinator — so
    // it has to consult the load gate itself. Without this a switch/periodic
    // save landing mid-read persists the pre-load store over the file being
    // read. Conflict resolution is exempt: writing a chosen state is the point.
    if (this._isLoadInFlight() && !options.isConflictResolution) {
      umWarn(`[UniverseBackend] Save suppressed: a universe load is still in flight for ${universe.slug}`);
      return { results: [], errors: ['Save suppressed: universe load in flight'] };
    }
    // Autosave refuses a state that collapsed against what was last loaded or
    // saved (an emptied store, a wiped web). This path skips autosave, so a
    // switch or a merge used to write exactly that state to the file and Git.
    if (!options.isConflictResolution && loadGateCoordinator?.refusesAsShrinkage?.(storeState)) {
      umWarn(`[UniverseBackend] Save suppressed: ${universe.slug} shrank unexpectedly against its last saved copy`);
      return { results: [], errors: ['Save suppressed: data shrank unexpectedly'] };
    }

    // Export data asynchronously to prevent UI blocking
    const redstringData = await new Promise((resolve) => {
      if (typeof requestIdleCallback !== 'undefined') {
        requestIdleCallback(() => {
          resolve(exportToRedstring(storeState));
        });
      } else {
        setTimeout(() => {
          resolve(exportToRedstring(storeState));
        }, 0);
      }
    });

    const results = [];
    const errors = [];
    const {
      skipGit = false,
      skipLocal = false,
      skipBrowser = false,
      suppressNotification = false
    } = options || {};

    umLog('[UniverseBackend] saveActiveUniverseInternal options:', {
      skipGit,
      skipLocal,
      skipBrowser,
      suppressNotification
    });

    if (!skipLocal) {
      if (universe.localFile.enabled && !!this.fileHandles.get(universe.slug)) {
        try {
          umLog('[UniverseBackend] Saving to linked local file (autosave)');
          await this.saveToLinkedLocalFile(universe.slug, storeState, {
            suppressNotification,
            isConflictResolution: options?.isConflictResolution === true
          });
          results.push('local');
        } catch (error) {
          umWarn('[UniverseBackend] Local file save failed during autosave:', error);
          errors.push(`Local: ${error.message}`);
        }
      } else if (universe.localFile.enabled) {
        umWarn('[UniverseBackend] Local file enabled but missing handle during autosave');
      }
    } else {
      umLog('[UniverseBackend] Local file save skipped by options');
    }

    // Save to Git if enabled and sync engine is available
    if (!skipGit && universe.gitRepo.enabled && this.gitSyncEngines.has(universe.slug)) {
      try {
        await this.saveToGit(universe, redstringData, {
          isConflictResolution: options?.isConflictResolution === true
        });
        results.push('git');
      } catch (error) {
        umError('[UniverseBackend] Git save failed:', error);
        errors.push(`Git: ${error.message}`);
      }
    } else if (skipGit && universe.gitRepo.enabled) {
      umLog('[UniverseBackend] Git save skipped by options');
    } else if (universe.gitRepo.enabled && !this.gitSyncEngines.has(universe.slug)) {
      umLog('[UniverseBackend] Git enabled but sync engine not configured yet - skipping Git save');
      errors.push('Git: Sync engine not ready');
    }

    // Save to browser storage if enabled (always try as fallback)
    if (!skipBrowser && (universe.browserStorage.enabled || results.length === 0)) {
      try {
        await this.saveToBrowserStorage(universe, redstringData, { syncBase: this._baseForSavedState(universe.slug, storeState) });
        results.push('browser');
      } catch (error) {
        umError('[UniverseBackend] Browser storage save failed:', error);
        errors.push(`Browser: ${error.message}`);
      }
    } else if (skipBrowser) {
      umLog('[UniverseBackend] Browser save skipped by options');
    }

    if (results.length > 0) {
      // Update universe metrics + lastSaved/lastSync after every successful
      // autosave so the universe list reflects fresh counts and timestamps.
      // Runs silently to avoid notification spam on the autosave cadence.
      await this._persistPostSaveTelemetry(universe.slug, storeState);
      // The Redstring Cloud slot follows this save too (coalesced, version-checked).
      queueCloudPush(this, universe.slug, storeState);

      if (errors.length > 0) {
        if (!suppressNotification) {
          this.notifyStatus('warning', `Saved to: ${results.join(', ')} (${errors.length} failed)`);
        } else {
          umWarn('[UniverseBackend] Silent save completed with warnings', {
            results,
            errors
          });
        }
      } else if (!suppressNotification) {
        this.notifyStatus('success', `Saved to: ${results.join(', ')}`);
      } else {
        umLog('[UniverseBackend] Silent save completed successfully', { results });
      }
    } else {
      // Always surface total failure
      this.notifyStatus('error', `All save methods failed: ${errors.join('; ')}`);
      throw new Error(`All save methods failed: ${errors.join('; ')}`);
    }

    return results;
  }

  /**
   * Save to Git repository
   */
  async saveToGit(universe, redstringData, options = {}) {
    const gitSyncEngine = this.gitSyncEngines.get(universe.slug);
    if (!gitSyncEngine) {
      throw new Error('Git sync engine not configured for this universe');
    }

    umLog('[UniverseBackend] Saving to Git via existing sync engine (no restart)');
    const commitOptions = { isConflictResolution: options?.isConflictResolution === true };

    try {
      // Use the GitSyncEngine's existing export logic
      if (this.storeOperations?.getState) {
        const storeState = this.storeOperations.getState();
        // Force commit through the existing GitSyncEngine which handles SHA conflicts properly
        const committed = await gitSyncEngine.forceCommit(storeState, commitOptions);
        if (committed === false) {
          // forceCommit returns false for "content already committed"
          // (fine — remote is current), "rate-limited skip", and "conflict
          // pending" (both NOT fine — nothing was pushed). Reporting a
          // skip as success updates lastSync for a commit that never
          // happened.
          if (gitSyncEngine.remoteConflictPending) {
            throw new Error('Commit blocked: repository version conflict awaiting resolution');
          }
          const currentHash = gitSyncEngine.generateStateHash(storeState);
          if (gitSyncEngine.lastCommittedHash !== currentHash) {
            throw new Error('Commit skipped (rate limited). Changes not yet pushed.');
          }
        }
      } else {
        throw new Error('Store operations not available for Git sync');
      }
    } catch (error) {
      // If force commit fails with 409, retry with a fresh SHA — but DO NOT
      // overwrite local store state with the Git version. The previous
      // implementation called loadFromGit() and clobbered the in-memory
      // store on every 409, which on mobile (where every save is git-only)
      // silently discarded the user's edits the moment a transient conflict
      // appeared. forceCommit() already refetches SHA and retries 5 times
      // internally; if we still get a 409 here, surface it as a save error
      // and leave the local state intact. The user's data stays in
      // IndexedDB (browser-storage save runs in parallel) and the next
      // save cycle will retry.
      if (error.message && error.message.includes('409')) {
        umLog('[UniverseBackend] 409 conflict after retries, scheduling one more attempt without clobbering local state');
        await new Promise(resolve => setTimeout(resolve, 2000));

        try {
          if (this.storeOperations?.getState) {
            const storeState = this.storeOperations.getState();
            await gitSyncEngine.forceCommit(storeState, commitOptions);
            this.notifyStatus('success', 'Conflict resolved with retry');
          } else {
            throw new Error('Store operations not available for retry');
          }
        } catch (retryError) {
          throw new Error(`Persistent 409 conflict: ${retryError.message}`);
        }
      } else {
        throw error; // Re-throw non-409 errors
      }
    }
  }

  /**
   * Save to local file
   */
  async saveToLocalFile(universe, redstringData) {
    let fileHandle = this.fileHandles.get(universe.slug);

    if (!fileHandle) {
      // If no file handle but local storage is enabled, auto-prompt to set one up
      if (universe.localFile.enabled && (isElectron() || isCapacitor() || hasFileSystemAccess())) {
        try {
          umLog('[UniverseBackend] No file handle for local save, prompting user to select file location');

          const suggestedName = universe.localFile.lastFilePath || universe.localFile.path;
          const hadPreviousHandle = universe.localFile.hadFileHandle;

          const message = hadPreviousHandle
            ? `Re-establish file connection for ${universe.name} (previously: ${suggestedName})`
            : `Set up local file for ${universe.name}`;

          this.notifyStatus('info', message);

          fileHandle = await pickSaveLocation({
            suggestedName: suggestedName
          });

          // Store the file handle
          this.setFileHandle(universe.slug, fileHandle);

          const fileName = (usesPathHandles() && typeof fileHandle === 'string')
            ? fileHandle.split(/[/\\]/).pop()
            : (await getFileName(fileHandle));
          this.notifyStatus('success', `Local file ${hadPreviousHandle ? 're-' : ''}connected: ${fileName}`);

        } catch (error) {
          if (error.message?.includes('cancelled') || error.name === 'AbortError') {
            throw new Error('Local file setup cancelled by user');
          } else {
            throw new Error(`Failed to set up local file: ${error.message}`);
          }
        }
      } else if (universe.localFile.enabled) {
        throw new Error('No local file selected. Use the Universe Manager to pick a file location.');
      } else {
        throw new Error('Local file storage not enabled for this universe');
      }
    }

    if (this._unreadableLocalFileReason(universe.slug) !== null) {
      throw new Error('The local file could not be read, so it was not saved over. Fix the file, or choose a file for this universe again.');
    }
    if (this.changedLocalFiles?.has(universe.slug)) {
      throw new Error('The local file was saved by something else since Redstring last did, so it was not saved over.');
    }

    // Electron: fileHandle is a string path, Browser: fileHandle is a FileHandle object
    const ensurePermission = async () => {
      if (usesPathHandles()) {
        // Electron/Capacitor: path handles are already granted
        return;
      }
      const permission = await checkFileHandlePermission(fileHandle);
      if (permission === 'granted') return;
      const viaFolder = await this._openThroughWorkspace(universe, fileHandle, null);
      if (viaFolder) {
        fileHandle = viaFolder.handle;
        return;
      }
      // Never asked from a save. An autosave has no click behind it, and one
      // that lands just after a click raised the browser's prompt out of
      // nowhere, for a universe the person wasn't opening. Asking is left to
      // Allow access and to opening a universe.
      await this.updateLocalFileState(universe, {
        fileHandleStatus: 'permission_needed',
        reconnectMessage: 'Grant file access permission to resume saving.',
        unavailableReason: 'Grant file access permission to resume saving.'
      });
      throw new Error('Permission denied for local file access');
    };

    const isPermissionError = (error) => {
      if (!error) return false;
      const name = String(error.name || '');
      const message = String(error.message || '').toLowerCase();
      return name === 'NotAllowedError' ||
        name === 'SecurityError' ||
        message.includes('permission') ||
        message.includes('denied');
    };

    const fileContent = serializeRedstring(redstringData);
    try {
      await ensurePermission();
      await writeFile(fileHandle, fileContent);

      try {
        // Only touch metadata for browser FileHandles; path-handle platforms
        // (Electron, Capacitor) use path-based tracking
        if (!usesPathHandles()) {
          await touchFileHandle(universe.slug, fileHandle);
        }
      } catch (error) {
        umWarn('[UniverseBackend] Failed to touch file handle after save:', error);
      }
    } catch (error) {
      if (isPermissionError(error)) {
        this.notifyStatus('warning', 'Reauthorize local file access to continue saving this universe');
        throw new Error('Local file access was denied');
      }

      throw error;
    }
  }

  /**
   * Save to browser storage with size limits
   */
  /**
   * Whether the repository is holding an older copy of this universe than
   * this device, because the universe grew past what Git can carry. Recorded
   * on this device only: another device never had the newer copy, so the
   * repository's is the current one there.
   */
  isGitSyncHeld(universe) {
    return !!(universe?.gitRepo?.enabled && universe?.metadata?.gitSyncHeld);
  }

  /** @private */
  async _setGitSyncHeld(slug, held) {
    const universe = this.getUniverse(slug);
    if (!universe) return;
    const current = universe.metadata?.gitSyncHeld || null;
    if (!!held === !!current) return;
    await this.updateUniverse(slug, {
      metadata: {
        ...(universe.metadata || {}),
        gitSyncHeld: held ? { reason: 'too-large', bytes: held.bytes, at: new Date().toISOString() } : null,
      },
    }, { silent: true });
    // Once, as the hold starts: the status line alone was easy to miss, and
    // the next thing the person would see is another device opening the old copy.
    if (held) this._announceGitTooLarge(universe, { phase: 'save', bytes: held.bytes, limit: held.limit });
  }

  /**
   * Say, in a dialog, that a universe is too large for Git
   * (GitTooLargeDialog, mounted by UniverseManagerBootstrap). `phase` is
   * 'save' when sync paused, 'open' when the repository's copy was refused.
   *
   * @private
   */
  _announceGitTooLarge(universe, { phase, bytes, limit }) {
    if (typeof window === 'undefined') return;
    try {
      window.dispatchEvent(new CustomEvent('redstring:git-too-large', {
        detail: {
          universeSlug: universe?.slug,
          universeName: universe?.name || universe?.slug,
          phase,
          bytes,
          limit,
          hasLocalFile: !!universe?.localFile?.enabled,
        },
      }));
    } catch (error) {
      umWarn('[UniverseBackend] Could not announce the Git size limit:', error);
    }
  }

  /**
   * Keep a state Git refused for size, for a universe kept only in the
   * repository: its one copy on this device is browser storage, and autosave
   * hands states straight to the Git engine. Debounced; a universe with a
   * local file has its file and needs none of this.
   *
   * @private
   */
  _keepHeldState(slug, storeState) {
    const universe = this.getUniverse(slug);
    if (!universe || (universe.localFile?.enabled && this.fileHandles.get(slug))) return;
    if (!this._heldSaves) this._heldSaves = new Map();
    const entry = this._heldSaves.get(slug) || { timer: null, state: null };
    entry.state = storeState;
    if (!entry.timer) {
      entry.timer = setTimeout(async () => {
        entry.timer = null;
        const state = entry.state;
        entry.state = null;
        try {
          await this.saveToBrowserStorage(this.getUniverse(slug) || universe, exportToRedstring(state), { syncBase: this._baseForSavedState(slug, state) });
        } catch (error) {
          umError('[UniverseBackend] Could not keep the universe on this device while Git is held:', error);
          this.notifyStatus('error', `${universe.name || slug} is too large for Git and could not be saved on this device: ${error.message}`);
        }
      }, HELD_SAVE_DEBOUNCE_MS);
    }
    this._heldSaves.set(slug, entry);
  }

  async saveToBrowserStorage(universe, redstringData, { syncBase = null } = {}) {
    try {
      const db = await this.openBrowserDB();

      // Check storage quota before saving
      if ('storage' in navigator && 'estimate' in navigator.storage) {
        const estimate = await navigator.storage.estimate();
        // A universe too large for one string can't be measured this way;
        // the write below still tells us if it doesn't fit.
        let dataSize = 0;
        if (redstringData instanceof Uint8Array) dataSize = redstringData.byteLength;
        else if (typeof redstringData === 'string') dataSize = redstringData.length;
        else {
          try { dataSize = JSON.stringify(redstringData).length; } catch { dataSize = 0; }
        }
        const availableSpace = estimate.quota - estimate.usage;

        if (dataSize > availableSpace) {
          // Try to clean up old data first
          await this.cleanupBrowserStorage(db, universe.browserStorage.key);

          // Check again
          const newEstimate = await navigator.storage.estimate();
          const newAvailableSpace = newEstimate.quota - newEstimate.usage;

          if (dataSize > newAvailableSpace) {
            throw new Error(`Data too large for browser storage: ${Math.round(dataSize / 1024)}KB needed, ${Math.round(newAvailableSpace / 1024)}KB available`);
          }
        }
      }

      const tx = db.transaction(['universes'], 'readwrite');
      const store = tx.objectStore('universes');

      store.put({
        id: universe.browserStorage.key,
        data: redstringData,
        savedAt: Date.now(),
        // The remote version this copy grew from (shared universes): written in
        // the same record so the two can never disagree. Device-local, never
        // part of the universe file. `syncRecord` marks a record written by a
        // build that autosaves here; older builds only ever mirrored Git into it.
        syncRecord: 1,
        syncBase: syncBase || null
      });

      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      db.close();
    } catch (error) {
      umError('[UniverseBackend] Browser storage save failed:', error);
      throw error;
    }
  }

  /**
   * Clean up browser storage under quota pressure.
   *
   * CRITICAL: each record here is one universe's ENTIRE data (keyed by its
   * browserStorage.key), and on mobile / git-only mode IndexedDB is the real
   * local persistence layer. The old "keep 3 most recent, delete the rest"
   * logic therefore deleted OTHER universes' only copies. We now evict ONLY
   * orphaned records — those whose key belongs to no currently-registered
   * universe — and never the one being saved. If that doesn't free enough
   * space, the caller surfaces a quota error rather than sacrificing data.
   *
   * @param {IDBDatabase} db - Open browser DB.
   * @param {string} [preserveKey] - Storage key of the universe being saved.
   */
  async cleanupBrowserStorage(db, preserveKey = null) {
    try {
      const tx = db.transaction(['universes'], 'readwrite');
      const store = tx.objectStore('universes');
      // Keys only: getAll() read every stored universe into memory just to
      // look at its id, at exactly the moment storage was short.
      const request = store.getAllKeys();

      const allKeys = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

      // Build the set of storage keys still referenced by a live universe.
      const liveKeys = new Set();
      for (const u of this.universes.values()) {
        if (u?.browserStorage?.key) liveKeys.add(u.browserStorage.key);
      }
      if (preserveKey) liveKeys.add(preserveKey);

      // Delete only records that no live universe references (orphans from
      // deleted/renamed universes). A registered universe's data is never
      // evicted — losing it is the exact data-loss we're preventing.
      const toDelete = allKeys.filter(id => !liveKeys.has(id));

      if (toDelete.length > 0) {
        const deleteTx = db.transaction(['universes'], 'readwrite');
        const deleteStore = deleteTx.objectStore('universes');
        toDelete.forEach(id => deleteStore.delete(id));
        await new Promise((resolve, reject) => {
          deleteTx.oncomplete = () => resolve();
          deleteTx.onerror = () => reject(deleteTx.error);
        });
        umLog(`[UniverseBackend] Evicted ${toDelete.length} orphaned browser storage entries (no live universe references them)`);
      } else {
        umWarn('[UniverseBackend] Browser storage under pressure but all entries belong to live universes — refusing to evict user data');
      }
    } catch (error) {
      umWarn('[UniverseBackend] Browser storage cleanup failed:', error);
    }
  }

  /**
   * Delete a specific browser storage entry by key (cleanup on universe deletion)
   */
  async deleteBrowserStorageEntry(storageKey) {
    try {
      const db = await this.openBrowserDB();
      const tx = db.transaction(['universes'], 'readwrite');
      tx.objectStore('universes').delete(storageKey);
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      umLog(`[UniverseBackend] Cleaned up browser storage entry: ${storageKey}`);
    } catch (error) {
      umWarn('[UniverseBackend] Failed to clean up browser storage entry:', error);
    }
  }

  /**
   * Open browser storage database
   */
  openBrowserDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('RedstringUniverses', 1);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains('universes')) {
          db.createObjectStore('universes', { keyPath: 'id' });
        }
      };

      request.onsuccess = (event) => resolve(event.target.result);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Open (and lazily create) the IndexedDB database that holds pre-migration
   * format backups for browser installs. Records are keyed by a composite
   * `{slug}:{version}:{isoTimestamp}` string with a `slug` index for eviction.
   */
  openBackupsDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('RedstringBackups', 1);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains('backups')) {
          const store = db.createObjectStore('backups', { keyPath: 'key' });
          store.createIndex('slug', 'slug', { unique: false });
        }
      };

      request.onsuccess = (event) => resolve(event.target.result);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Format-backup invariant (P0.5 / decision D4).
   *
   * Called at load time, AFTER raw bytes are parsed but BEFORE import/migration
   * reshapes anything. If the file's format version is older than the current
   * version, the original bytes are preserved so a migration bug can never be an
   * unrecoverable loss. Best-effort: any failure here warns and returns — it must
   * never block loading the universe.
   *
   * @param {Object} universe - universe descriptor (provides slug)
   * @param {FileHandle|string} fileHandle - Electron path string or browser FileHandle
   * @param {string} rawText - the exact original file contents
   * @param {Object} parsedData - JSON.parse(rawText), used only for version detection
   */
  /** `rawText`: the original file, as text or as bytes. */
  async backupBeforeMigrationIfNeeded(universe, fileHandle, rawText, parsedData) {
    try {
      const validation = validateFormatVersion(parsedData);
      const detectedVersion = validation?.version || 'unknown';
      const isOlder = validation?.needsMigration === true || validation?.tooOld === true;
      const isNewer = validation?.tooNew === true;

      // Back up older-than-current files (a migration could harm them) AND
      // future-version files: a tooNew file fails the import in this app
      // version, and any subsequent write against that universe slot would
      // replace content this build can't even read. The backup makes that
      // recoverable.
      if (!isOlder && !isNewer) {
        return;
      }

      const slug = universe?.slug || 'unknown';

      if (usesPathHandles() && typeof fileHandle === 'string') {
        await this.backupToSiblingFile(fileHandle, detectedVersion, rawText);
      } else {
        await this.backupToIndexedDB(slug, detectedVersion, rawText);
      }
    } catch (error) {
      umWarn('[FormatBackup] ✗ Backup-before-migration failed (continuing load):', error);
    }
  }

  /**
   * Electron path: write a sibling backup file next to the universe file.
   * Naming: `{nameWithoutExt}.v{detectedVersion}.bak.redstring`. Skipped if it
   * already exists so repeated loads of the same old file don't pile up backups.
   */
  async backupToSiblingFile(filePath, detectedVersion, rawText) {
    const safeVersion = String(detectedVersion).replace(/[^A-Za-z0-9._-]/g, '_');
    const nameWithoutExt = filePath.replace(/\.redstring$/i, '');
    const backupPath = `${nameWithoutExt}.v${safeVersion}.bak.redstring`;

    const exists = await fileExists(backupPath);
    if (exists) {
      umLog(`[FormatBackup] Sibling backup already exists, skipping: ${backupPath}`);
      return;
    }

    await writeFile(backupPath, rawText);
    umLog(`[FormatBackup] ✓ Wrote pre-migration backup: ${backupPath}`);
  }

  /**
   * Browser path: store a pre-migration backup in IndexedDB (no directory handle
   * is available to write a sibling). Keeps at most 3 backups per slug, evicting
   * the oldest by timestamp.
   */
  async backupToIndexedDB(slug, detectedVersion, rawText) {
    const db = await this.openBackupsDB();
    try {
      const timestamp = new Date().toISOString();
      const key = `${slug}:${detectedVersion}:${timestamp}`;

      await new Promise((resolve, reject) => {
        const tx = db.transaction(['backups'], 'readwrite');
        const store = tx.objectStore('backups');
        // Text, as always, unless the original is too big to hold as text.
        const content = typeof rawText === 'string' ? rawText : (bytesToTextIfSmall(rawText) ?? rawText);
        store.put({ key, slug, version: detectedVersion, timestamp, content });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      // Evict oldest beyond the 3-per-slug cap.
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['backups'], 'readwrite');
        const store = tx.objectStore('backups');
        const index = store.index('slug');
        const req = index.getAll(slug);
        req.onsuccess = () => {
          const records = (req.result || []).sort((a, b) =>
            String(a.timestamp).localeCompare(String(b.timestamp)));
          const excess = records.length - 3;
          for (let i = 0; i < excess; i++) {
            store.delete(records[i].key);
          }
          resolve();
        };
        req.onerror = () => reject(req.error);
      });

      umLog(`[FormatBackup] ✓ Stored pre-migration backup in IndexedDB: ${key}`);
    } finally {
      db.close();
    }
  }

  /**
   * Set file handle for a universe
   */
  async setFileHandle(slug, fileHandle, options = {}) {
    this.fileHandles.set(slug, fileHandle);
    this.unreadableLocalFiles?.delete(slug);
    this.localFileStamps?.delete(slug);
    this.changedLocalFiles?.delete(slug);

    let displayPath = options.displayPath || options.originalPath || null;
    let fileName = options.fileName || null;

    // Handle path-string handles (Electron absolute paths, Capacitor
    // capacitor:// handles) vs browser FileHandles
    if (usesPathHandles() && typeof fileHandle === 'string') {
      displayPath = displayPath || fileHandle;
      fileName = fileName || fileHandle.split(/[/\\]/).pop();
      umLog(`[UniverseBackend] Setting ${isCapacitor() ? 'Capacitor' : 'Electron'} file handle for ${slug}: ${displayPath}`);
    } else if (fileHandle?.name) {
      // Browser: fileHandle is a FileSystemFileHandle
      fileName = fileName || fileHandle.name;

      if (!displayPath && fileHandle?.getFile) {
        try {
          const fileForPath = await fileHandle.getFile();
          displayPath = fileForPath?.path || fileForPath?.webkitRelativePath || fileForPath?.name || fileHandle?.name || null;
        } catch (error) {
          umLog('[UniverseBackend] Unable to derive display path from file handle:', error);
          displayPath = fileHandle?.name || null;
        }
      }
    }

    if (!displayPath) {
      displayPath = fileName || null;
    }

    // Request persistent storage (browser only)
    if (!isElectron() && typeof navigator !== 'undefined' && navigator.storage?.persist && !this.persistentStorageRequested) {
      try {
        const granted = await navigator.storage.persist();
        umLog(`[UniverseBackend] Persistent storage ${granted ? 'enabled' : 'already granted'} for file handles`);
      } catch (error) {
        umWarn('[UniverseBackend] Failed to request persistent storage:', error);
      } finally {
        this.persistentStorageRequested = true;
      }
    }

    // Store file handle metadata for persistence
    let metadataStored = false;
    try {
      await storeFileHandleMetadata(slug, fileHandle, {
        universeSlug: slug,
        lastAccessed: Date.now(),
        fileName,
        displayPath
      });
      umLog(`[UniverseBackend] Stored file handle metadata for ${slug}${isElectron() ? ' (Electron)' : ''}`);
      metadataStored = true;
    } catch (error) {
      // Log the error but don't fail the operation - file was created successfully
      umError(`[UniverseBackend] Failed to store file handle metadata for ${slug}:`, {
        error: error.message,
        fileName,
        displayPath,
        isElectron: isElectron()
      });
      // Continue anyway - we'll retry on next access
    }

    // Also update the universe configuration
    const universe = this.getUniverse(slug);
    if (universe) {
      const hasActiveGitLink = !!(universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo);
      // A file linked to a cloud-primary universe is a copy of it, never its primary.
      const shouldPromoteLocal = !hasActiveGitLink && universe.sourceOfTruth !== SOURCE_OF_TRUTH.LOCAL && universe.sourceOfTruth !== SOURCE_OF_TRUTH.CLOUD;
      await this.updateUniverse(slug, {
        localFile: {
          ...universe.localFile,
          enabled: true,
          path: usesPathHandles() ? displayPath : this.sanitizeFileName(fileName || universe.localFile.path || slug),
          displayPath: displayPath || universe.localFile.displayPath || fileName || universe.localFile.path,
          hadFileHandle: true,
          lastFilePath: usesPathHandles() ? displayPath : (fileName || universe.localFile.path),
          fileHandleStatus: 'connected',
          unavailableReason: null
        },
        ...(shouldPromoteLocal ? { sourceOfTruth: SOURCE_OF_TRUTH.LOCAL } : {})
      });
    }

    // Persist file handle information to storage
    this.saveToStorage();
    await this.ensureSaveCoordinator();

    if (!options.suppressNotification) {
      const universe = this.getUniverse(slug);
      const displayLabel = displayPath || fileName || universe?.localFile?.displayPath || universe?.localFile?.path || slug;
      this.notifyStatus('success', `Linked local file: ${displayLabel}`);
    }

    return { success: true, fileName, displayPath, metadataStored };
  }

  /**
   * Setup file handle for universe (user picks file)
   */
  async setupFileHandle(slug) {
    try {
      // Get metadata to suggest the last known file name
      const metadata = await getFileHandleMetadata(slug);
      const universe = this.getUniverse(slug);
      const suggestedName = metadata?.fileName || universe?.localFile?.lastFilePath || `${slug}.redstring`;

      // Use the file access adapter (works in both browser and Electron)
      const fileHandle = await pickFile({
        suggestedName
      });

      await this.setFileHandle(slug, fileHandle);

      // Get filename for display
      const fileName = usesPathHandles() ?
        (typeof fileHandle === 'string' ? fileHandle.split(/[/\\]/).pop() : suggestedName) :
        fileHandle?.name || suggestedName;

      const wasReconnecting = metadata?.fileName && !this.fileHandles.has(slug);
      this.notifyStatus('success', `${wasReconnecting ? 'Reconnected' : 'Linked'} local file: ${fileName}`);
      return fileHandle;
    } catch (error) {
      if (error.name !== 'AbortError' && !error.message?.includes('cancelled')) {
        this.notifyStatus('error', `Failed to setup file handle: ${error.message}`);
        throw error;
      }
    }
  }

  /**
   * Reload active universe
   */
  async reloadActiveUniverse() {
    try {
      const universe = this.getActiveUniverse();
      if (!universe) return false;

      umLog('[UniverseBackend] Reloading active universe:', universe.name);

      let storeState = null;
      let loadMethod = 'unknown';

      try {
        storeState = await this.loadUniverseData(universe);
        loadMethod = universe.sourceOfTruth;
      } catch (primaryError) {
        umWarn('[UniverseBackend] Primary load failed:', primaryError);
        if (
          primaryError?.code === LOCAL_FILE_ERROR.PERMISSION ||
          primaryError?.code === LOCAL_FILE_ERROR.MISSING ||
          primaryError?.code === LOCAL_FILE_ERROR.NOT_FOUND
        ) {
          this.notifyStatus('warning', primaryError.message);
          return false;
        }
      }

      if (storeState) {
        if (this.storeOperations?.loadUniverseFromFile) {
          this.storeOperations.loadUniverseFromFile(storeState);
        }

        this.notifyStatus('success', `Reloaded universe from ${loadMethod}`);
        return true;
      }

      this.notifyStatus('warning', 'Could not reload universe from any source');
      return false;
    } catch (error) {
      umError('[UniverseBackend] Failed to reload active universe:', error);
      this.notifyStatus('error', `Reload failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Retry the active universe's load after it failed, for the reconnect modal.
   *
   * Unlike reloadActiveUniverse this throws, so the modal can say why it
   * failed again rather than just that it did. It takes the same path as
   * boot (loadUniverseData → loadUniverseFromFile), so a success clears
   * universeLoadingError and re-arms saves exactly as a clean boot would.
   */
  async retryActiveUniverseLoad(options = {}) {
    const universe = this.getActiveUniverse();
    if (!universe) throw new Error('There is no active universe to load.');

    // A background read from boot may still be settling; it must not land on
    // top of this one.
    this.pendingBackgroundLoadId = null;

    const storeState = await this.loadUniverseData(universe, options);
    if (!storeState) throw new Error(`Could not load ${universe.name}.`);
    if (!this.storeOperations?.loadUniverseFromFile) {
      throw new Error('The app is still starting up. Try again in a moment.');
    }
    const errorBefore = this.storeOperations.getState?.()?.universeLoadingError || null;
    this.storeOperations.loadUniverseFromFile(storeState);

    const errorAfter = this.storeOperations.getState?.()?.universeLoadingError || null;
    if (errorAfter) {
      // Unchanged means the store refused the apply (it rejects a load while
      // another is in flight) rather than failing on this data.
      throw new Error(errorAfter === errorBefore
        ? 'Another load was still finishing. Try again in a moment.'
        : errorAfter);
    }
    this.notifyStatus('success', `Loaded ${universe.name}`);
    return true;
  }

  /**
   * Get all universes
   */
  getAllUniverses() {
    return Array.from(this.universes.values());
  }

  /**
   * Get active universe
   */
  getActiveUniverse() {
    const resolved = this.resolveUniverseEntry(this.activeUniverseSlug);
    return resolved ? resolved.universe : null;
  }

  /**
   * Get universe by slug
   */
  getUniverse(slug) {
    const resolved = this.resolveUniverseEntry(slug);
    return resolved ? resolved.universe : null;
  }

  /**
   * Load universe data based on source of truth priority
   * Now with proactive conflict detection between slots
   */
  /**
   * Load a universe, sharing a read that is already running.
   *
   * Boot and the auth-connected handler both load the active universe, and on
   * a cold start they overlap: the log shows two gates armed for the same slug
   * and the 6.9 MB file probed and fetched twice, concurrently. Two identical
   * reads is the visible half. The worse half is that each arms the save gate,
   * so `loadInFlight` reaches 2, every save is deferred behind both, and the
   * status indicator reports syncing until the slower one lands — or until the
   * gate's two-minute watchdog gives up on it.
   *
   * Sharing is only safe when the running read is at least as permissive as
   * this one. A read started without permission prompts cannot stand in for a
   * caller that needs to ask for local file access, so that case starts its own.
   */
  async loadUniverseData(universe, options = {}) {
    if (universe?.readOnly) return this.readOnlyStates.get(universe.slug) ?? null;
    const slug = universe?.slug;
    const wantsPrompt = options.allowPermissionPrompt !== false;
    const existing = slug ? this._inFlightLoads?.get(slug) : null;
    if (existing && (existing.allowPermissionPrompt || !wantsPrompt)) {
      umLog(`[UniverseBackend] Joining the load already in flight for ${slug}`);
      return existing.promise;
    }

    const promise = this._loadUniverseDataGated(universe, options);
    if (slug) {
      if (!this._inFlightLoads) this._inFlightLoads = new Map();
      const entry = { promise, allowPermissionPrompt: wantsPrompt };
      this._inFlightLoads.set(slug, entry);
      // Settled either way — a failed read must not leave the slug latched.
      promise.then(
        () => { if (this._inFlightLoads.get(slug) === entry) this._inFlightLoads.delete(slug); },
        () => { if (this._inFlightLoads.get(slug) === entry) this._inFlightLoads.delete(slug); }
      );
    }
    return promise;
  }

  async _loadUniverseDataGated(universe, options = {}) {
    // Arm the save gate for the ENTIRE read. Every guard that came before this
    // was an inference about whether the store looked loaded — and on
    // mobile/tablet with Git they all read "fine" during a slow fetch, because
    // the 5s LOAD_TIMEOUT_MS fast path releases `isUniverseLoading` to free the
    // UI spinner while the network read is still running. Gating here covers
    // every caller (boot race, its background continuation, universe switch,
    // reload) without each one having to remember.
    this.loadsInFlight += 1;

    let loadGateToken = null;
    try {
      loadGateToken = loadGateCoordinator?.beginLoad?.(`load:${universe?.slug || 'unknown'}`) ?? null;
    } catch (gateError) {
      umWarn('[UniverseBackend] Could not arm save gate for load (continuing):', gateError);
    }

    const timing = createLoadTiming(universe?.slug || 'unknown');
    let outcome = 'failed';
    try {
      const result = await this._loadUniverseDataInner(universe, options, timing);
      outcome = result ? 'loaded' : 'nothing loaded';
      return result;
    } finally {
      timing.done(outcome);
      this.loadsInFlight = Math.max(0, this.loadsInFlight - 1);
      if (loadGateToken !== null) {
        try { loadGateCoordinator.endLoad(loadGateToken); }
        catch (e) { umWarn('[UniverseBackend] Failed to release save gate after load:', e); }
      }
    }
  }

  /**
   * True while at least one `loadUniverseData` call is still reading. Used by
   * the direct-write save paths, which never touch SaveCoordinator and so
   * cannot rely on its load gate.
   *
   * @private
   * @returns {boolean}
   */
  _isLoadInFlight() {
    return this.loadsInFlight > 0;
  }

  /**
   * Load implementation. Always call through `loadUniverseData`, which holds
   * the SaveCoordinator load gate around this for the duration of the read.
   *
   * @private
   */
  /**
   * Load a universe whose primary is Redstring Cloud. Reads this device's copy
   * (the local file, else browser storage) and the cloud copy together, then
   * opens one as decideCloudLoad says. Never returns an empty state: with
   * neither copy readable it throws, like every other load.
   */
  /** This device's copy of a cloud-primary universe: the local file, else browser storage. */
  async _readCloudPrimaryDevice(universe, { allowPermissionPrompt = true } = {}) {
    if (universe.localFile?.enabled) {
      try {
        const fromFile = await this.loadFromLocalFile(universe, { allowPermissionPrompt });
        if (fromFile) return { state: fromFile, source: SOURCE_OF_TRUTH.LOCAL };
      } catch (error) {
        umWarn(`[UniverseBackend] Cloud-primary ${universe.slug}: local file copy unreadable, trying browser storage:`, error?.message || error);
      }
    }
    const fromBrowser = universe.browserStorage?.enabled ? await this.loadFromBrowserStorage(universe) : null;
    return fromBrowser ? { state: fromBrowser, source: SOURCE_OF_TRUTH.BROWSER } : null;
  }

  /**
   * A clash on a cloud-primary universe: the cloud copy is the source of
   * truth, so it wins. Before it replaces anything here, the edits on this
   * device that never reached it are kept as a universe of their own,
   * "Name (backup, Dec 30, 2:14 PM)", in this browser's storage, and read
   * back. Nothing is merged. If the backup can't be written and read back,
   * this throws and nothing is replaced.
   */
  async _keepClashBackup(universe, deviceState) {
    if (!deviceState) throw new Error('Nothing on this device to keep.');
    const when = new Date();
    const label = when.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const name = `${universe.name || universe.slug} (backup, ${label})`;
    const slug = this.generateUniqueSlug(name);
    this.universes.set(slug, this.safeNormalizeUniverse({
      slug,
      name,
      sourceOfTruth: SOURCE_OF_TRUTH.BROWSER,
      localFile: { enabled: false },
      gitRepo: { enabled: false },
      browserStorage: { enabled: true },
      // Belongs to the same account as the universe: it closes or goes when that account signs out.
      clashBackupOf: { slug: universe.slug, at: when.toISOString(), accountId: universe.cloud?.accountId || universe.raw?.cloud?.accountId || null }
    }));
    this.saveToStorage();
    try {
      await this._writeClashBackup(slug, deviceState);
    } catch (error) {
      this.universes.delete(slug);
      this.saveToStorage();
      throw error;
    }
    return this.getUniverse(slug);
  }

  async _writeClashBackup(slug, state) {
    const backup = this.getUniverse(slug);
    await this.saveToBrowserStorage(backup, exportToRedstring({ ...state, _universeSlug: slug }));
    const back = await this.loadFromBrowserStorage(backup);
    if (!back || countUserPrototypes(back) !== countUserPrototypes(state)) {
      throw new Error('The backup could not be read back from this browser.');
    }
  }

  async _noteClashBackup(universe, backup, cloudEtag) {
    const meta = this.getUniverse(universe.slug)?.cloud || universe.cloud || {};
    await this.updateUniverse(universe.slug, {
      cloud: { ...meta, etag: cloudEtag || null, dirty: false, lastBackup: { slug: backup.slug, name: backup.name, at: new Date().toISOString() } }
    }, { silent: true });
    this.notifyStatus('info', `Another device saved a newer copy of ${universe.name || universe.slug} to Redstring Cloud, and that copy is open now. Your changes here that hadn't uploaded are kept in “${backup.name}”.`);
    if (typeof window !== 'undefined') {
      try { window.dispatchEvent(new CustomEvent('redstring:cloud-clash-backup', { detail: { slug: universe.slug, backupSlug: backup.slug } })); } catch { /* non-fatal */ }
    }
  }

  /**
   * A clash found while working (an upload refused because another device
   * saved first) on a cloud-primary universe: keep this device's edits as a
   * backup universe, then bring in the cloud copy. Edits made while the
   * backup is being written go into it too. Without a readable cloud copy,
   * or if the backup fails, nothing changes and the slot keeps showing the
   * clash.
   */
  async resolveCloudClash(slug) {
    let universe = this.getUniverse(slug);
    if (!universe || universe.sourceOfTruth !== SOURCE_OF_TRUTH.CLOUD) return { ok: false, skipped: 'not_cloud_primary' };
    if (cloudOwnership(universe) !== 'mine') return { ok: false, skipped: 'not_mine' };
    this._resolvingClash = this._resolvingClash || new Set();
    if (this._resolvingClash.has(slug)) return { ok: false, skipped: 'busy' };
    this._resolvingClash.add(slug);
    try {
      const cloud = await readCloudCopy(universe, { backend: this });
      if (cloud.state !== 'ok') {
        markCloudConflict(slug);
        return { ok: false, skipped: cloud.code || cloud.state };
      }
      const active = this.activeUniverseSlug === slug && typeof this.storeOperations?.getState === 'function';
      let snapshot = active ? this.storeOperations.getState() : (await this._readCloudPrimaryDevice(universe, { allowPermissionPrompt: false }))?.state;
      if (!snapshot || (snapshot._universeSlug && snapshot._universeSlug !== slug)) {
        markCloudConflict(slug);
        return { ok: false, skipped: 'no_device_copy' };
      }
      const backup = await this._keepClashBackup(universe, snapshot);
      if (active) {
        // Edits made while the backup was written go into it as well.
        for (let tries = 0; tries < 3 && this.storeOperations.getState() !== snapshot; tries += 1) {
          snapshot = this.storeOperations.getState();
          await this._writeClashBackup(backup.slug, snapshot);
        }
        if (this.storeOperations.getState() !== snapshot || this.activeUniverseSlug !== slug) {
          markCloudConflict(slug);
          return { ok: false, skipped: 'still_editing', backup: backup.slug };
        }
      }
      universe = this.getUniverse(slug);
      await this._noteClashBackup(universe, backup, cloud.etag);
      if (active) this.storeOperations.loadUniverseFromFile({ ...cloud.storeState, _universeSlug: slug });
      await this.syncSecondaryStorage(this.getUniverse(slug), cloud.storeState, { source: SOURCE_OF_TRUTH.CLOUD, allowPermissionPrompt: false });
      noteCloudSaved(slug);
      return { ok: true, backup: backup.slug };
    } catch (error) {
      umWarn(`[UniverseBackend] Couldn't settle the cloud clash for ${slug}:`, error?.message || error);
      markCloudConflict(slug);
      return { ok: false, error: error?.message || String(error) };
    } finally {
      this._resolvingClash.delete(slug);
    }
  }

  async _loadCloudPrimary(universe, options = {}) {
    const { allowPermissionPrompt = true } = options;
    const slug = universe.slug;
    const readDevice = () => this._readCloudPrimaryDevice(universe, { allowPermissionPrompt });
    // Another account's universe stays closed here: the list is on this device,
    // but the universe belongs to whoever saved it to their cloud.
    // Closed by signing out on purpose: it stays shut until its own account
    // signs in here again, and then opens as usual.
    if (universe.cloud?.closed) {
      if (cloudOwnership(universe) !== 'mine') {
        const error = new Error(`${universe.name || slug} was closed when you signed out. Sign in to Redstring Cloud again to open it.`);
        error.code = 'CLOUD_CLOSED_SIGNED_OUT';
        throw error;
      }
      const { closed: _closed, ...open } = universe.cloud;
      await this.updateUniverse(slug, { cloud: open }, { silent: true });
      universe = this.getUniverse(slug) || { ...universe, cloud: open };
    }
    if (cloudOwnership(universe) === 'other') {
      const error = new Error(`${universe.name || slug} is saved in another Redstring account. Sign in as that account to open it.`);
      error.code = 'CLOUD_OTHER_ACCOUNT';
      throw error;
    }
    const [device, cloud] = await Promise.all([readDevice(), readCloudCopy(universe, { backend: this })]);
    const meta = universe.cloud || universe.raw?.cloud || {};
    const decision = decideCloudLoad({ device: device?.state || null, cloud, meta });
    umLog(`[UniverseBackend] Cloud-primary load for ${slug}:`, { cloud: cloud.state, device: device?.source || null, ...decision });

    if (decision.use === 'none') {
      const error = new Error(decision.offline
        ? `Couldn't reach Redstring Cloud, and this device has no copy of ${universe.name || slug} yet.`
        : `${universe.name || slug} has no copy in Redstring Cloud or on this device.`);
      error.code = 'CLOUD_PRIMARY_UNAVAILABLE';
      throw error;
    }

    if (decision.clash) {
      // The cloud is the source of truth: it wins, once this device's edits are kept as a backup.
      try {
        const backup = await this._keepClashBackup(universe, device.state);
        await this._noteClashBackup(universe, backup, cloud.etag);
        return this.syncAndReturn(this.getUniverse(slug) || universe, cloud.storeState, { source: SOURCE_OF_TRUTH.CLOUD, allowPermissionPrompt });
      } catch (error) {
        umWarn(`[UniverseBackend] Cloud-primary ${slug}: couldn't keep a backup of this device's copy:`, error?.message || error);
        markCloudConflict(slug);
        this.notifyStatus('warning', `Another device saved a newer copy of ${universe.name || slug} to Redstring Cloud, but this device's changes couldn't be kept as a backup. This device's copy is open and nothing uploads until you choose in the universe's Storage.`);
        return device.state;
      }
    }

    if (decision.use === 'cloud') {
      await this.updateUniverse(slug, { cloud: { ...meta, etag: cloud.etag, dirty: false } }, { silent: true });
      // Writes this device's copies (local file, browser storage) from the cloud's.
      return this.syncAndReturn(universe, cloud.storeState, { source: SOURCE_OF_TRUTH.CLOUD, allowPermissionPrompt });
    }

    if (decision.offline === 'owner_unknown') {
      // The slot already says why it's paused; this device's copy opens and nothing uploads.
      this.notifyStatus('warning', `Opened this device's copy of ${universe.name || slug}. Saving to Redstring Cloud is paused until the account that saved it signs in.`);
    } else if (decision.offline) {
      markCloudOffline(slug, decision.offline);
      this.notifyStatus('warning', decision.offline === 'signed_out'
        ? 'Signed out of Redstring Cloud. Opened this device\'s copy; changes upload when you sign in.'
        : 'Couldn\'t reach Redstring Cloud. Opened this device\'s copy; changes upload when you\'re back online.');
    } else if (decision.push) {
      // Edits from before this load that never reached the cloud.
      pushCloudNow(this, slug, device.state).catch(() => {});
    }
    return device.state;
  }

  async _loadUniverseDataInner(universe, options = {}, timing = createLoadTiming(universe?.slug || 'unknown')) {
    // A clash backup closed when its account signed out stays shut until that account is back.
    const backupOf = universe?.clashBackupOf || universe?.raw?.clashBackupOf || null;
    if (backupOf?.closed) {
      if (!backupOf.accountId || backupOf.accountId !== currentAccountId()) {
        const error = new Error(`${universe.name || universe.slug} was closed when you signed out. Sign in to Redstring Cloud again to open it.`);
        error.code = 'CLOUD_CLOSED_SIGNED_OUT';
        throw error;
      }
      const { closed: _closed, ...open } = backupOf;
      await this.updateUniverse(universe.slug, { clashBackupOf: open }, { silent: true });
      universe = this.getUniverse(universe.slug) || universe;
    }
    // Redstring Cloud as primary: this device's copy against the cloud's, two
    // ways only (cloudSlot.decideCloudLoad). Local file and Git are copies.
    if (universe?.sourceOfTruth === SOURCE_OF_TRUTH.CLOUD) {
      return this._loadCloudPrimary(universe, options);
    }
    // While Git is held (isGitSyncHeld), the repository's copy is older than
    // this device's: read this device's copy first, the local file or else
    // browser storage. Everything else about the load is unchanged.
    const gitHeld = this.isGitSyncHeld(universe);
    let { sourceOfTruth } = universe;
    if (gitHeld && sourceOfTruth === SOURCE_OF_TRUTH.GIT) {
      sourceOfTruth = universe.localFile?.enabled ? SOURCE_OF_TRUTH.LOCAL : SOURCE_OF_TRUTH.BROWSER;
      umLog('[UniverseBackend] Git is holding an older copy; loading this device\'s copy first:', sourceOfTruth);
    }
    const {
      skipConflictDetection = false,
      allowPermissionPrompt = true
    } = options;

    const hasLocal = universe.localFile?.enabled;
    const hasGit = universe.gitRepo?.enabled;
    const primaryDefined = sourceOfTruth === SOURCE_OF_TRUTH.LOCAL || sourceOfTruth === SOURCE_OF_TRUTH.GIT;

    // What the conflict check already read, for the load below to reuse. On a
    // universe linked to both a file and a repository this used to read both
    // twice in a row — and the repository read is the whole universe over the
    // network, which `no-store` (rightly) keeps any cache from answering.
    const slotReads = {};

    // If both local and Git are enabled, check for conflicts or missing primary selection
    // While Git is held its copy is known to be the older one: nothing to ask.
    if (!skipConflictDetection && hasLocal && hasGit && !gitHeld) {
      try {
        let conflict = await this.detectSlotConflict(universe, {
          forcePrompt: !primaryDefined,
          reads: slotReads
        });
        timing.step('check (reads + compare)', slotReads.identical ? 'slots identical' : undefined);
        // The file and the repository differ. If this device knows which
        // version its file grew from, merge them: the file's edits (made
        // offline, or not pushed before the app closed) and whatever others
        // saved. Picking one used to silently drop the other side's work.
        if (conflict && conflict.areIdentical !== true) {
          const merged = await this._mergeLocalCopyOnLoad(universe, conflict.localData?.storeState, conflict.gitData?.storeState);
          if (merged) {
            this.pendingConflict = null;
            this.pendingPrimarySelection.delete(universe.slug);
            return this.syncAndReturn(universe, merged, { force: true, source: SOURCE_OF_TRUTH.GIT, allowPermissionPrompt });
          }
        }
        if (conflict) {
          // Auto-resolve when source of truth is defined AND has data.
          // Only show conflict dialog when:
          //   - No source of truth defined, OR
          //   - Source of truth slot is empty but the other slot has data
          const primaryHasData = sourceOfTruth === SOURCE_OF_TRUTH.GIT
            ? conflict.gitData.userNodeCount > 0
            : conflict.localData.userNodeCount > 0;

          // Never auto-resolve onto a meaningfully NEWER secondary. A user
          // who worked offline (local newer than git) or on another device
          // (git newer than local) must get the dialog, not a silent
          // force-overwrite of their most recent work. 5-minute slack
          // absorbs normal dual-write skew between the two slots.
          const primaryTs = sourceOfTruth === SOURCE_OF_TRUTH.GIT
            ? conflict.gitData.timestamp
            : conflict.localData.timestamp;
          const secondaryTs = sourceOfTruth === SOURCE_OF_TRUTH.GIT
            ? conflict.localData.timestamp
            : conflict.gitData.timestamp;
          const TIMESTAMP_SLACK_MS = 5 * 60 * 1000;
          const secondaryIsNewer = !!(primaryTs && secondaryTs &&
            (new Date(secondaryTs).getTime() - new Date(primaryTs).getTime()) > TIMESTAMP_SLACK_MS);

          const canAutoResolve = primaryDefined && !conflict.riskOverwriteEmptyPrimary && (
            conflict.areIdentical === true || (primaryHasData && !secondaryIsNewer)
          );
          if (canAutoResolve) {
            const primaryState = sourceOfTruth === SOURCE_OF_TRUTH.GIT
              ? conflict.gitData?.storeState
              : conflict.localData?.storeState;

            if (primaryState) {
              try {
                umLog('[UniverseBackend] Auto-resolving slot conflict using source of truth', {
                  sourceOfTruth,
                  areIdentical: conflict.areIdentical,
                  primaryNodeCount: sourceOfTruth === SOURCE_OF_TRUTH.GIT ? conflict.gitData.nodeCount : conflict.localData.nodeCount,
                  secondaryNodeCount: sourceOfTruth === SOURCE_OF_TRUTH.GIT ? conflict.localData.nodeCount : conflict.gitData.nodeCount
                });
                await this.syncSecondaryStorage(universe, primaryState, {
                  source: sourceOfTruth,
                  force: true,
                  throttleMs: 0
                });

                const recheck = await this.detectSlotConflict(universe, { forcePrompt: false });
                if (!recheck) {
                  this.pendingConflict = null;
                  this.pendingPrimarySelection.delete(universe.slug);
                  umLog('[UniverseBackend] Conflict resolved automatically');
                  return primaryState;
                }
                conflict = recheck;
              } catch (autoError) {
                umWarn('[UniverseBackend] Auto-resolution of slot conflict failed:', autoError);
              }
            }
          }

          umLog('[UniverseBackend] Slot conflict detected, notifying UI');
          // Store conflict for UI to handle
          this.pendingConflict = conflict;
          if (conflict.requiresPrimarySelection) {
            const alreadyPrompted = this.pendingPrimarySelection.has(universe.slug);
            this.pendingPrimarySelection.add(universe.slug);
            if (!alreadyPrompted) {
              const needsConsent = conflict.areIdentical !== true;
              const extra = conflict.riskOverwriteEmptyPrimary ? ' The selected source appears empty and would overwrite existing data.' : '';
              this.notifyStatus('warning', `${needsConsent ? 'Review required: potential overwrite.' : 'Select a primary storage'} for ${universe.name || universe.slug} to continue.${extra}`);

              // Only emit event if not already prompted to prevent duplicate modals
              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('redstring:slot-conflict', {
                  detail: conflict
                }));
              }
            }
          } else {
            // Non-primary selection conflicts should always show modal
            if (typeof window !== 'undefined') {
              const alreadyPrompted = this.pendingPrimarySelection.has(universe.slug);
              if (!alreadyPrompted) {
                this.pendingPrimarySelection.add(universe.slug);
                window.dispatchEvent(new CustomEvent('redstring:slot-conflict', {
                  detail: conflict
                }));
              }
            }
          }

          // Return safe data while conflict dialog is pending.
          // If primary is empty but secondary has data, use the non-empty
          // slot to prevent loading empty state (which auto-save could propagate).
          if (conflict.riskOverwriteEmptyPrimary) {
            const safeData = sourceOfTruth === SOURCE_OF_TRUTH.GIT
              ? conflict.localData.storeState
              : conflict.gitData.storeState;
            if (safeData) {
              umLog('[UniverseBackend] Returning non-empty secondary data as safe temporary state during conflict');
              return safeData;
            }
          }
          return conflict.primaryData;
        }
      } catch (error) {
        umWarn('[UniverseBackend] Conflict detection failed:', error);
        // Continue with normal load if conflict detection fails
      }
    }

    // Race loading strategies for maximum speed
    // Strategy:
    // 1. If Local is enabled and has handle, try it immediately (fastest path)
    // 2. Concurrently try Git if enabled
    // 3. Concurrently try Browser Storage as backup
    // 4. Return the first successful 'authoritative' result if possible, or best available

    const loadPromies = [];
    const reused = [];

    // 1. Local Load (High Priority)
    if (universe.localFile?.enabled) {
      if (slotReads.local) reused.push('local');
      loadPromies.push(
        (slotReads.local
          ? Promise.resolve(slotReads.local)
          : this.loadFromLocalFile(universe, { allowPermissionPrompt }))
          .then(data => ({ source: SOURCE_OF_TRUTH.LOCAL, data, error: null }))
          .catch(error => ({ source: SOURCE_OF_TRUTH.LOCAL, data: null, error }))
      );
    }

    // 2. Git Load (Medium Priority - Network bound)
    // Only fetch if Git is explicitly enabled AND has a linked repository
    const hasLinkedGitRepo = universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo;

    if (hasLinkedGitRepo) {
      if (slotReads.git) reused.push('git');
      const gitPromise = (slotReads.git ? Promise.resolve(slotReads.git) : this.loadFromGit(universe))
        .catch(async (engineError) => {
          // Direct provider read gets one shot as a fallback — but if it
          // ALSO can't produce data, the original error must surface as an
          // error, not as "no git data". Swallowing it here let a stale
          // browser-storage copy load instead and later overwrite a newer
          // remote the engine merely failed to read (auth blip, 5xx,
          // truncation, corrupt JSON).
          const direct = await this.loadFromGitDirect(universe).catch(() => null);
          if (direct) return direct;
          throw engineError;
        })
        .then(data => ({ source: SOURCE_OF_TRUTH.GIT, data, error: null }))
        .catch(error => {
          if (error?.code === 'FILE_TOO_LARGE') {
            this._announceGitTooLarge(universe, { phase: 'open', bytes: error.size, limit: error.limit });
          }
          return { source: SOURCE_OF_TRUTH.GIT, data: null, error };
        });
      loadPromies.push(gitPromise);
    }

    // 3. Browser Storage (Low Priority / Backup; this device's copy while Git is held)
    if (universe.browserStorage?.enabled || gitHeld) {
      loadPromies.push(
        this.loadFromBrowserStorage(universe)
          .then(data => ({ source: SOURCE_OF_TRUTH.BROWSER, data, error: null }))
          .catch(error => ({ source: SOURCE_OF_TRUTH.BROWSER, data: null, error }))
      );
    }

    if (loadPromies.length === 0) {
      // Don't silently return empty state. If we do, the caller will
      // loadUniverseFromFile(empty) which latches SaveCoordinator's
      // hasLoadedFromFile=true with baseline {nodes:0, graphs:0}, neutering
      // every downstream data-loss guard. The next incidental autosave then
      // overwrites the real file on disk with empty content.
      umError('[UniverseBackend] No storage methods enabled for universe');
      throw createLocalFileError(LOCAL_FILE_ERROR.MISSING, 'No storage method is enabled for this universe.');
    }

    // Wait for all attempts to settle, but we can be smart about which one we pick
    // (In a future iteration we could use Promise.race for even faster UI, but we need to respect Source of Truth)
    const results = await Promise.all(loadPromies);
    const resultsMap = new Map(results.map(r => [r.source, r]));
    timing.step('reads', reused.length ? `reused ${reused.join(' + ')}` : undefined);

    // Write the other slots, timed as its own step.
    const syncTimed = async (state, syncOptions) => {
      try {
        return await this.syncAndReturn(universe, state, syncOptions);
      } finally {
        timing.step('sync other copies');
      }
    };

    // Decision Logic:

    // A. If Source of Truth is LOCAL and it succeeded, use it directly.
    if (sourceOfTruth === SOURCE_OF_TRUTH.LOCAL) {
      const localRes = resultsMap.get(SOURCE_OF_TRUTH.LOCAL);
      if (localRes?.data) {
        // Mirror of branch B: never apply an empty primary while the other
        // slot holds data, in either direction.
        const gitSlot = resultsMap.get(SOURCE_OF_TRUTH.GIT);
        if (isEffectivelyEmpty(localRes.data) && gitSlot?.data && !isEffectivelyEmpty(gitSlot.data)) {
          umWarn('[UniverseBackend] Local primary is empty but the repository holds data — refusing to apply the empty primary.');
          return this._surfaceEmptyPrimaryConflict(universe, sourceOfTruth, localRes.data, gitSlot.data, SOURCE_OF_TRUTH.GIT);
        }

        // Both slots empty, but the repository may remember better. The case
        // that matters: a universe wiped in BOTH places, which is exactly
        // what happened on 2026-09-12.
        if (isEffectivelyEmpty(localRes.data)) {
          await this._offerRestoreIfHistoryHasData(universe);
        }

        return syncTimed(localRes.data, {
          force: true,
          source: SOURCE_OF_TRUTH.LOCAL,
          allowPermissionPrompt
        });
      } else if (localRes?.error) {
        // If local failed with specific permission/missing error, rethrow to trigger UI prompt
        if (
          localRes.error?.code === LOCAL_FILE_ERROR.PERMISSION ||
          localRes.error?.code === LOCAL_FILE_ERROR.MISSING ||
          localRes.error?.code === LOCAL_FILE_ERROR.NOT_FOUND
        ) {
          umWarn('[UniverseBackend] Primary Local load blocked:', localRes.error.message);
          throw localRes.error;
        }
      }
    }

    // B. If Source of Truth is GIT and it succeeded, use it.
    if (sourceOfTruth === SOURCE_OF_TRUTH.GIT) {
      const gitRes = resultsMap.get(SOURCE_OF_TRUTH.GIT);
      if (gitRes?.data) {
        // Never apply an empty primary while the other slot holds data. Same
        // rule `detectSlotConflict` enforces, repeated here because this
        // branch is also reached when conflict detection was skipped or
        // threw — exactly how the empty git primary was applied over a
        // populated local file on 2026-09-12.
        const localSlot = resultsMap.get(SOURCE_OF_TRUTH.LOCAL);
        if (isEffectivelyEmpty(gitRes.data) && localSlot?.data && !isEffectivelyEmpty(localSlot.data)) {
          umWarn('[UniverseBackend] Git primary is empty but the local file holds data — refusing to apply the empty primary.');
          return this._surfaceEmptyPrimaryConflict(universe, sourceOfTruth, gitRes.data, localSlot.data, SOURCE_OF_TRUTH.LOCAL);
        }

        // The repository copy has nothing in it. It may always have been
        // empty — or it may have held work until recently, which the history
        // can answer. Asking costs nothing when the universe is genuinely new
        // (a repository with one commit has nothing to offer).
        if (isEffectivelyEmpty(gitRes.data)) {
          await this._offerRestoreIfHistoryHasData(universe);
        }

        // No local file: this browser's copy is the device's local copy, and
        // may hold edits that never reached the repository (offline, or the
        // app closed first). Merge them in rather than mirroring Git over it.
        if (!hasLocal) {
          const browserRes = resultsMap.get(SOURCE_OF_TRUTH.BROWSER);
          const merged = browserRes?.data
            ? await this._mergeLocalCopyOnLoad(universe, browserRes.data, gitRes.data)
            : null;
          if (merged) {
            return syncTimed(merged, { force: true, source: SOURCE_OF_TRUTH.GIT, allowPermissionPrompt });
          }
          // It couldn't be merged, and the repository copy is about to be
          // mirrored over it. If it holds anything the repository doesn't,
          // keep it as a backup first: it may be the only copy of offline work.
          if (browserRes?.data && !isEffectivelyEmpty(browserRes.data)) {
            await this._backUpUnmergedBrowserCopy(universe, browserRes.data, gitRes.data);
          }
        }

        return syncTimed(gitRes.data, {
          force: true,
          source: SOURCE_OF_TRUTH.GIT,
          allowPermissionPrompt,
          // The conflict check just proved the local file holds the same
          // knowledge as this repository copy, so rewriting it would change
          // nothing. It was a full re-export and write on every load.
          localKnownEqual: slotReads.identical === true && gitRes.data === slotReads.git
        });
      }
      // Hard error from Git (auth, network) — surface it rather than silently
      // falling through to stale browser cache. The user explicitly linked a repo;
      // showing them old cached data masquerading as the loaded content is worse
      // than a clear "failed to load" error.
      if (hasLinkedGitRepo && gitRes?.error) {
        umError('[UniverseBackend] Git load failed for git-primary universe:', gitRes.error);
        throw new Error(`Failed to load from repository: ${gitRes.error.message || gitRes.error}`);
      }
    }

    // B2. Git is held and this device's copy is in browser storage (the
    // universe has no local file, or its file didn't load): newer than the
    // repository's, so it's the one to load, ahead of the Git fallback below.
    if (gitHeld) {
      const heldRes = resultsMap.get(SOURCE_OF_TRUTH.BROWSER);
      if (heldRes?.data && !isEffectivelyEmpty(heldRes.data)) {
        umLog('[UniverseBackend] Loading the copy on this device; Git holds an older one');
        this.notifyStatus('warning', `${universe.name || universe.slug} is larger than Git can sync, so it was loaded from this device. The repository still has an older copy.`);
        return this.syncAndReturn(universe, heldRes.data, {
          source: SOURCE_OF_TRUTH.BROWSER,
          allowPermissionPrompt
        });
      }
    }

    // C. Fallbacks (Cross-Loading):
    // If Source of Truth failed, try the backups in order of speed/reliability: Local > Git > Browser

    // Try Local fallback
    const localRes = resultsMap.get(SOURCE_OF_TRUTH.LOCAL);
    if (localRes?.data) {
      umLog('[UniverseBackend] Using Local fallback (Primary unavailable)');
      this.notifyStatus('warning', 'Primary storage unavailable. Loaded from local backup.');
      // If dual-connected but no source of truth set, adopt this source
      if (!primaryDefined && hasLocal && hasGit) {
        umLog('[UniverseBackend] Auto-setting source of truth to local (loaded from local fallback)');
        await this.updateUniverse(universe.slug, { sourceOfTruth: SOURCE_OF_TRUTH.LOCAL });
      }
      return this.syncAndReturn(universe, localRes.data, {
        source: SOURCE_OF_TRUTH.LOCAL,
        allowPermissionPrompt
      });
    }

    // Try Git fallback
    const gitRes = resultsMap.get(SOURCE_OF_TRUTH.GIT);
    if (gitRes?.data) {
      umLog('[UniverseBackend] Using Git fallback (Primary unavailable)');
      if (this._unreadableLocalFileReason(universe.slug) !== null) {
        this.notifyStatus('warning', `Couldn't read the local file for ${universe.name || universe.slug}. Opened the copy from Git, and the file won't be saved over until it reads again.`);
      } else {
        this.notifyStatus('warning', 'Primary storage unavailable. Loaded from Git backup.');
      }
      // If dual-connected but no source of truth set, adopt this source
      if (!primaryDefined && hasLocal && hasGit) {
        umLog('[UniverseBackend] Auto-setting source of truth to git (loaded from git fallback)');
        await this.updateUniverse(universe.slug, { sourceOfTruth: SOURCE_OF_TRUTH.GIT });
      }
      return this.syncAndReturn(universe, gitRes.data, {
        source: SOURCE_OF_TRUTH.GIT,
        allowPermissionPrompt
      });
    }

    // Browser fallback rules:
    //  - Desktop with a writable local file or working Git: skip browser cache
    //    (it's a stale snapshot; showing it after a primary-load failure is
    //    misleading).
    //  - Mobile / git-only mode (no writable local file): IndexedDB IS the
    //    real local persistence layer — it's where every save lands as the
    //    safety net while Git commits are batched/debounced. Refusing to
    //    read it back makes every refresh look like data loss when the most
    //    recent edits haven't been committed yet, or when previous sessions
    //    failed to commit (e.g. App-auth 404 before the OAuth fallback).
    // The file is there but the browser never answered for it. Its browser
    // cache may be older than it, so say why instead of opening the cache.
    if (localRes?.error?.code === LOCAL_FILE_ERROR.UNRESPONSIVE) {
      throw localRes.error;
    }

    const browserRes = resultsMap.get(SOURCE_OF_TRUTH.BROWSER);
    const hasWritableLocalFile =!!universe.localFile?.enabled && !!this.fileHandles.get(universe.slug);
    const browserIsRealPersistence = !hasWritableLocalFile;
    if (browserRes?.data && browserIsRealPersistence) {
      umLog('[UniverseBackend] Using Browser Storage fallback (git-only / no local file handle)');
      this.notifyStatus('warning', 'Loaded from local browser cache. Git had no data yet.');
      return this.syncAndReturn(universe, browserRes.data, {
        source: SOURCE_OF_TRUTH.BROWSER,
        allowPermissionPrompt
      });
    }
    if (browserRes?.data && hasWritableLocalFile) {
      umWarn('[UniverseBackend] Skipping stale browser cache: writable local file is configured but failed to load');
    }

    // Redstring Cloud, last: only when every slot on this device failed.
    const cloudRes = await loadFromCloud(universe);
    if (cloudRes?.storeState) {
      umLog('[UniverseBackend] Using Redstring Cloud fallback (no slot on this device could be read)');
      this.notifyStatus('warning', 'Opened the copy from Redstring Cloud. No copy on this device could be read.');
      if (cloudRes.etag) {
        await this.updateUniverse(universe.slug, { cloud: { ...universe.cloud, etag: cloudRes.etag } }, { silent: true });
      }
      return this.syncAndReturn(universe, cloudRes.storeState, {
        source: 'cloud',
        allowPermissionPrompt
      });
    }

    // Total load failure. Throw instead of returning empty state — silently
    // returning empty would cause loadUniverseFromFile(empty) to fire the
    // 'load' context, latching SaveCoordinator's hasLoadedFromFile=true with
    // a zero baseline and disabling both data-loss guards. The next user
    // edit would then autosave the empty state over the real file. The
    // caller handles this throw via setUniverseError, which keeps the UI
    // interactive and preserves the on-disk file.
    umError('[UniverseBackend] All parallel load methods failed for universe', {
      slug: universe.slug,
      sourceOfTruth: universe.sourceOfTruth
    });
    if (!universe.localFile?.enabled && !hasLinkedGitRepo) {
      // Only this browser's copy was left to read (its file was unlinked, say),
      // and there isn't one.
      throw createLocalFileError(LOCAL_FILE_ERROR.NOT_FOUND, `${universe.name || universe.slug} isn't stored in this browser. Link its file to open it.`);
    }
    throw createLocalFileError(LOCAL_FILE_ERROR.NOT_FOUND, 'Failed to load universe from any configured source. Reconnect the file or check your network.');
  }

  /**
   * Detect conflicts between local file and Git repository slots
   * Returns conflict data if slots have diverged, null if they match or one is missing
   */
  async detectSlotConflict(universe, options = {}) {
    const { forcePrompt = false, reads = null } = options;
    umLog('[UniverseBackend] Checking for slot conflicts...');

    // Load data from both slots in parallel
    const [localResult, gitResult] = await Promise.allSettled([
      this.loadFromLocalFile(universe, { allowPermissionPrompt: false }).catch(() => null),
      this.loadFromGit(universe).catch(() => null)
    ]);

    const localData = localResult.status === 'fulfilled' ? localResult.value : null;
    const gitData = gitResult.status === 'fulfilled' ? gitResult.value : null;

    // Hand the reads back to a load that is about to make the same two reads.
    // Only successes: a failed read is re-made by the caller, which needs the
    // error (and, for the local file, may be allowed to prompt).
    if (reads) {
      reads.local = localData;
      reads.git = gitData;
      reads.identical = false;
    }

    // If either slot is missing, no conflict
    if (!localData || !gitData) {
      umLog('[UniverseBackend] No conflict - one or both slots empty');
      return null;
    }

    // Compare data to detect divergence
    const localInfo = this.analyzeStoreData(localData);
    const gitInfo = this.analyzeStoreData(gitData);

    // Emptiness first: it is decidable without the expensive semantic hash,
    // and it is the case the old early return got wrong. An empty PRIMARY
    // beside a populated secondary is a conflict, not a shortcut.
    let decision = decideSlotConflict({ localInfo, gitInfo, sourceOfTruth: universe.sourceOfTruth, forcePrompt });

    let isDifferent = false;
    if (decision.needsComparison) {
      // Semantic comparison (P4.2/D5): migrate both slots to canonical form in memory
      // and compare tier-1 hashes. Equal = same knowledge regardless of format version
      // (v3-in-git / v4-in-local with identical knowledge reports no conflict).
      // Falls back to count heuristic if canonicalization throws (e.g. non-browser env).
      try {
        const equal = await slotsHaveEqualKnowledge(localData, gitData);
        isDifferent = !equal;
        umLog('[UniverseBackend] Semantic hash comparison:', { isDifferent });
      } catch (hashError) {
        umWarn('[UniverseBackend] Semantic hash failed, falling back to count heuristic:', hashError);
        isDifferent = (
          localInfo.userNodeCount !== gitInfo.userNodeCount ||
          localInfo.graphCount !== gitInfo.graphCount ||
          Math.abs(localInfo.userNodeCount - gitInfo.userNodeCount) > 5 ||
          Math.abs(localInfo.graphCount - gitInfo.graphCount) > 1
        );
      }
      decision = decideSlotConflict({
        localInfo, gitInfo, sourceOfTruth: universe.sourceOfTruth, forcePrompt, isDifferent
      });
    }

    if (!decision.conflict) {
      umLog(`[UniverseBackend] No conflict (${decision.reason})`, {
        localNodes: localInfo.userNodeCount, gitNodes: gitInfo.userNodeCount
      });
      if (reads) reads.identical = decision.reason === 'equal';
      return null;
    }

    const requiresPrimarySelection = !!decision.requiresPrimarySelection;

    umLog('[UniverseBackend] Conflict detected:', {
      local: localInfo,
      git: gitInfo
    });

    // Build conflict object
    let primaryData;
    if (universe.sourceOfTruth === SOURCE_OF_TRUTH.LOCAL) {
      primaryData = localData;
    } else if (universe.sourceOfTruth === SOURCE_OF_TRUTH.GIT) {
      primaryData = gitData;
    } else {
      primaryData = (gitInfo.timestamp || 0) >= (localInfo.timestamp || 0) ? gitData : localData;
    }

    return {
      universeSlug: universe.slug,
      universeName: universe.name || universe.slug,
      sourceOfTruth: universe.sourceOfTruth,
      localData: {
        storeState: localData,
        nodeCount: localInfo.nodeCount,
        userNodeCount: localInfo.userNodeCount,
        graphCount: localInfo.graphCount,
        timestamp: localInfo.timestamp
      },
      gitData: {
        storeState: gitData,
        nodeCount: gitInfo.nodeCount,
        userNodeCount: gitInfo.userNodeCount,
        graphCount: gitInfo.graphCount,
        timestamp: gitInfo.timestamp
      },
      primaryData,
      requiresPrimarySelection,
      areIdentical: !!decision.areIdentical,
      riskOverwriteEmptyPrimary: !!decision.riskOverwriteEmptyPrimary
    };
  }

  requiresPrimarySelection(universe) {
    if (!universe) return false;
    const localEnabled = !!universe.localFile?.enabled;
    const gitEnabled = !!universe.gitRepo?.enabled;
    const source = universe.sourceOfTruth;
    const hasValidSource = source === SOURCE_OF_TRUTH.LOCAL || source === SOURCE_OF_TRUTH.GIT || source === SOURCE_OF_TRUTH.CLOUD;
    return localEnabled && gitEnabled && !hasValidSource;
  }

  async promptForPrimarySelection(universe) {
    if (!universe) return null;

    try {
      const conflict = await this.detectSlotConflict(universe, { forcePrompt: true });
      if (conflict) {
        this.pendingConflict = conflict;
        const alreadyPrompted = this.pendingPrimarySelection.has(universe.slug);

        // Only dispatch event and notify if not already prompted to prevent duplicates
        if (!alreadyPrompted) {
          this.pendingPrimarySelection.add(universe.slug);

          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('redstring:slot-conflict', {
              detail: conflict
            }));
          }

          this.notifyStatus('warning', `Select a primary storage for ${universe.name || universe.slug} to continue syncing.`);
        }
      }
      return conflict;
    } catch (error) {
      umWarn('[UniverseBackend] Failed to prompt for primary selection:', error);
      return null;
    }
  }

  getSecondarySyncState(slug) {
    return this.secondarySyncTimestamps.get(slug) || { local: 0, browser: 0 };
  }

  setSecondarySyncState(slug, next) {
    this.secondarySyncTimestamps.set(slug, next);
  }

  async syncSecondaryStorage(universe, storeState, options = {}) {
    if (!universe || !storeState) return;

    const slug = universe.slug;

    // Don't sync secondary storage while a slot conflict is pending resolution
    if (this.pendingConflict?.universeSlug === slug) {
      umLog('[UniverseBackend] Secondary sync suppressed: conflict pending for', slug);
      return;
    }
    const now = Date.now();
    const {
      force = false,
      throttleMs = 0,
      source = universe.sourceOfTruth,
      allowPermissionPrompt = true,
      // The caller has just compared the local file with `storeState` and
      // found the same knowledge: there is nothing to write there.
      localKnownEqual = false
    } = options;

    const syncState = this.getSecondarySyncState(slug);
    let updated = false;
    const nextState = { ...syncState };

    const shouldSync = (last) => force || throttleMs <= 0 || !last || (now - last) >= throttleMs;

    // Never propagate an empty/near-empty state to secondary slots implicitly.
    // A state with graphs but no nodes is effectively empty from the user's perspective.
    const { userNodeCount: srcNodeCount, graphCount: srcGraphCount } = this.analyzeStoreData(storeState);
    // User prototypes only: a state holding nothing but the seeded base Thing
    // is empty for the purpose of overwriting another slot.
    const isSourceEmpty = (srcNodeCount === 0);

    const handle = this.fileHandles.get(slug);

    if (universe.localFile?.enabled && handle && source !== SOURCE_OF_TRUTH.LOCAL) {
      if (localKnownEqual) {
        umLog('[UniverseBackend] Secondary sync: local file already matches, not rewriting it');
        nextState.local = now;
        updated = true;
      } else if (isSourceEmpty) {
        umLog('[UniverseBackend] Secondary sync skipped: source state is empty, not overwriting local file implicitly');
      } else if (shouldSync(syncState.local)) {
        let saved = false;
        if (!allowPermissionPrompt) {
          try {
            const permission = await checkFileHandlePermission(handle);
            if (permission !== 'granted') {
              umLog('[UniverseBackend] Secondary local sync skipped: permission not granted and prompts disabled');
              saved = false;
            } else {
              const outcome = await this.saveToLinkedLocalFile(slug, storeState, { suppressNotification: true });
              saved = !(outcome?.blocked || outcome?.skipped);
            }
          } catch (permError) {
            umWarn('[UniverseBackend] Permission check failed for secondary local sync:', permError);
          }
        } else {
          try {
            const outcome = await this.saveToLinkedLocalFile(slug, storeState, { suppressNotification: true });
            saved = !(outcome?.blocked || outcome?.skipped);
          } catch (error) {
            umWarn('[UniverseBackend] Secondary local sync failed:', error);
          }
        }

        if (saved) {
          nextState.local = now;
          updated = true;
          umLog(`[UniverseBackend] Secondary sync: updated local file for ${slug}`);
        }
      }
    }

    if (universe.browserStorage?.enabled && source !== SOURCE_OF_TRUTH.BROWSER) {
      if (isSourceEmpty) {
        umLog('[UniverseBackend] Secondary sync skipped: source state is empty, not overwriting browser cache implicitly');
      } else if (shouldSync(syncState.browser)) {
        try {
          const redstringData = exportToRedstring(storeState);
          await this.saveToBrowserStorage(universe, redstringData, { syncBase: this._baseForSavedState(universe.slug, storeState) });
          nextState.browser = now;
          updated = true;
          umLog(`[UniverseBackend] Secondary sync: updated browser cache for ${slug}`);
        } catch (error) {
          umWarn('[UniverseBackend] Secondary browser sync failed:', error);
        }
      }
    }

    if (updated) {
      this.setSecondarySyncState(slug, nextState);
    }
  }

  async syncAndReturn(universe, storeState, options = {}) {
    await this.syncSecondaryStorage(universe, storeState, options);
    return storeState;
  }

  /**
   * Analyze store data to extract metadata
   */
  /**
   * May we push our local state over a remote that moved since we last synced?
   *
   * Extracted from the `onRemoteDivergence` handler so it can be tested
   * directly. Returns `{ decision, remoteState }` — the caller builds and
   * surfaces the conflict UI when the decision is 'conflict'.
   *
   * 'overwrite' is granted only on positive evidence that nothing is lost:
   * the two sides are semantically equal, or the remote is a readable
   * document holding no user data. An import failure is NOT such evidence —
   * it used to return 'overwrite' on the theory that git history retains the
   * blob, but on 2026-09-12 the thing that failed to import was the real
   * universe misread as an API envelope, and "history retains it" is a poor
   * trade for the user's live file.
   *
   * @returns {Promise<{decision: 'overwrite'|'conflict', remoteState: Object|null}>}
   */
  /**
   * At load: this device's saved copy (`localState`) and the repository's
   * (`gitState`) differ. Merge them, with the version the saved copy grew from
   * as the base. Returns the merged state (tagged so applying it records the
   * repository version, and queued to push), or null to fall back to the old
   * decision — no known base, the copies already agree, the base can't be
   * read, or the merge refuses (a mass deletion).
   */
  async _mergeLocalCopyOnLoad(universe, localState, gitState) {
    if (!this._syncMergeEnabled() || !localState?.graphs || !gitState?.graphs) return null;
    const slug = universe.slug;
    const gitSha = gitState._gitObservation?.sha;
    // The base this very copy grew from, from its own record (see _writeFileBaseRecord).
    const baseSha = localState._localCopyBase || null;
    if (typeof gitSha !== 'string' || !gitSha || !baseSha) return null;
    try {
      if (await slotsHaveEqualKnowledge(localState, gitState)) return null;
    } catch (_) { /* compare below */ }

    let baseState;
    try {
      if (baseSha === gitSha) {
        baseState = gitState; // only this device moved since: its copy is the merge
      } else {
        const provider = await this.createProviderForUniverse(universe);
        const { sanitizeGitFileBaseName } = await import('./gitSyncEngine.js');
        const folder = universe.gitRepo?.universeFolder || slug;
        const fileName = universe.gitRepo?.universeFile || `${slug}.redstring`;
        const path = `universes/${folder}/${sanitizeGitFileBaseName(fileName)}.redstring`;
        if (typeof provider?.readFileAtSha !== 'function') return null;
        baseState = importFromRedstring(JSON.parse(await provider.readFileAtSha(path, baseSha))).storeState;
      }
    } catch (error) {
      umWarn(`Could not read the version this device last synced (${baseSha.slice(0, 8)}); not merging at load:`, error?.message || error);
      return null;
    }

    await primeImageRefs(baseState, localState, gitState);
    const { merged, report, safe, reason } = syncMerge(baseState, localState, gitState);
    if (!safe) {
      umWarn(`Not merging at load: ${reason}`);
      return null;
    }

    // This device's copy had nothing the repository lacks (it often differs
    // only in holding pictures inline): load the repository's version as it
    // is. Pushing the merge would be a commit that changes nothing, on every load.
    if (!documentChanged(gitState, merged)) return gitState;

    const nodeCount = this.analyzeStoreData(merged).userNodeCount;
    // Applying it records the repository version this merge is built on…
    this._tagGitObservation(merged, slug, { sha: gitSha, nodeCount, unpushed: true });
    // …and the merge itself still has to reach the repository.
    this._pendingPushAfterLoad = this._pendingPushAfterLoad || new Set();
    this._pendingPushAfterLoad.add(slug);
    umLog(`Merged this device's copy of ${slug} with the repository at load`);
    this._announceRemoteChanges(slug, report);
    return merged;
  }

  /**
   * A Git-only universe's browser copy differs from the repository and could
   * not be merged at load. Before it is overwritten, keep it as a backup
   * (History panel) and say so. Never blocks or fails the load.
   */
  async _backUpUnmergedBrowserCopy(universe, browserState, gitState) {
    // A copy an older build wrote only ever mirrored Git; it holds no edits of its own.
    if (browserState?._mirrorOnlyCopy) return;
    try {
      if (await slotsHaveEqualKnowledge(browserState, gitState)) return;
      await backUpNow(universe.slug, { content: serializeRedstring(exportToRedstring(browserState)) });
      this.notifyStatus('warning', `This device had changes to ${universe.name || universe.slug} that couldn't be merged with the repository. They're kept as a backup in History.`);
    } catch (error) {
      umWarn('Could not back up the browser copy before loading the repository version:', error?.message || error);
    }
  }

  /** Queue the merged-at-load state for Git once the universe's engine exists. */
  _flushPendingPush(slug) {
    if (!this._pendingPushAfterLoad?.has(slug) || this.activeUniverseSlug !== slug) return;
    const engine = this.gitSyncEngines.get(slug);
    const state = this.storeOperations?.getState?.();
    if (!engine || !state?.graphs) return;
    this._pendingPushAfterLoad.delete(slug);
    try {
      engine.updateState(state, true);
    } catch (error) {
      umWarn('Could not queue the merged universe for Git:', error?.message || error);
    }
  }

  /**
   * Defense-in-depth wipe guard for the device's local copy (file or browser
   * storage). SaveCoordinator has its own shrinkage/load guards upstream, but
   * this is where bytes actually leave for disk. Returns a `{ blocked }`
   * result, or null when the save may go ahead:
   *  1. universeLoadingError is set — the boot/reload attempt failed, the real
   *     on-disk content is unknown, and writing the in-memory state risks
   *     overwriting whatever was actually there.
   *  2. hasUniverseFile=false AND the state is empty — the universe never
   *     finished loading.
   *  3. the universe has been saved before and the state is empty — a
   *     transient zero-node state racing the autosave (GitSyncEngine's
   *     updateState guard does the same on the Git side).
   */
  _localSaveBlocked(slug, universe, state) {
    if (state?.universeLoadingError) {
      umWarn(`[UniverseBackend] Refusing local save for ${slug}: universe load failed (${state.universeLoadingError}). On-disk file preserved.`);
      this.notifyStatus('warning', 'Save blocked: universe load failed. Reload or reconnect the file to recover.');
      return { blocked: true, reason: 'universe load failed' };
    }
    if (state?.hasUniverseFile === false) {
      const counts = this.analyzeStoreData(state);
      if (counts.userNodeCount === 0) {
        umWarn(`[UniverseBackend] Refusing local save for ${slug}: universe never loaded (hasUniverseFile=false) and state has no user content. On-disk file preserved.`);
        this.notifyStatus('warning', 'Save blocked: universe not loaded. Reconnect the file or reload to recover.');
        return { blocked: true, reason: 'universe not loaded' };
      }
    }
    if (this._hasSavedContent(universe)) {
      const counts = this.analyzeStoreData(state);
      if (counts.userNodeCount === 0) {
        umWarn(`[UniverseBackend] Refusing local save for ${slug}: state has 0 nodes but universe has prior saves (lastSaved=${universe.metadata?.lastSaved}). On-disk file preserved.`);
        this.notifyStatus('warning', 'Save blocked: this universe has no things but the saved file does. Reload to recover it. Emptying a universe completely is not supported yet.');
        return { blocked: true, reason: 'empty state with prior saves' };
      }
    }
    return null;
  }

  /**
   * The remote version a state about to be saved locally grew from, or null
   * when unknown (GitSyncEngine.baseForState). The live store's own state may
   * not be stamped yet; it grew from the engine's current base.
   */
  _baseForSavedState(slug, state) {
    try {
      // A state straight from a load names its own lineage: the Git version it
      // is (or was merged onto), or the base of the copy it was read from.
      const observed = state?._gitObservation;
      if (observed && observed.universeSlug === slug && typeof observed.sha === 'string' && observed.sha) return observed.sha;
      if (state && Object.prototype.hasOwnProperty.call(state, '_localCopyBase')) return state._localCopyBase || null;
      const engine = this.gitSyncEngines.get(slug);
      if (!engine) return null;
      const stamped = engine.baseForState?.(state);
      if (stamped) return stamped;
      return state && state === this.storeOperations?.getState?.() ? (engine.syncBaseSha || null) : null;
    } catch (_) {
      return null;
    }
  }

  _fileBaseKey(slug) {
    return `redstring-gitengine-base:${slug}:file`;
  }

  /**
   * Beside a local file save: which remote version that file's content grew
   * from, and its length. A file has no room for this itself (one file, no
   * sidecars), so it lives on the device; the length is how a load tells
   * that the file was since written by something else (another app instance,
   * a synced folder), and then trusts no base.
   */
  _writeFileBaseRecord(slug, state, fileContent) {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const sha = this._baseForSavedState(slug, state);
      if (!sha) {
        window.localStorage.removeItem(this._fileBaseKey(slug));
        return;
      }
      const length = fileContent instanceof Uint8Array ? fileContent.length
        : typeof fileContent === 'string' ? new TextEncoder().encode(fileContent).length : null;
      window.localStorage.setItem(this._fileBaseKey(slug), JSON.stringify({ sha, length, ts: Date.now() }));
    } catch (_) { /* never let bookkeeping fail a save */ }
  }

  /** The base the file record names, if it describes a file of this length. */
  _readFileBaseRecord(slug, length) {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      const record = JSON.parse(window.localStorage.getItem(this._fileBaseKey(slug)) || 'null');
      if (typeof record?.sha !== 'string' || !record.sha) return null;
      if (!Number.isFinite(length) || record.length !== length) return null;
      return record.sha;
    } catch (_) {
      return null;
    }
  }

  /** Mark a state loaded from this device's own copy with the base that copy grew from. */
  _tagLocalCopyBase(storeState, sha) {
    if (!storeState || typeof storeState !== 'object') return;
    try {
      Object.defineProperty(storeState, '_localCopyBase', { value: sha || null, enumerable: false, configurable: true });
    } catch (_) { /* non-fatal */ }
  }

  /** Is this (dev) origin sending Git traffic to the local fake host? See devForgeConfig. */
  usesDevForge() {
    return !!devForgeConfig();
  }

  /** Merging can be switched off on a device (localStorage) while it is new. */
  _syncMergeEnabled() {
    try {
      return typeof window === 'undefined' || window.localStorage?.getItem('redstring:sync-merge') !== 'off';
    } catch (_) {
      return true;
    }
  }

  /**
   * Plan a merge for GitSyncEngine._mergeWithRemote: this device's commit
   * (`localJson`) against what the repository holds now (`remoteData`), with
   * the version both grew from (`baseText`). All three go through the same
   * import, so a difference between them is an edit, not a reading artefact.
   *
   * Returns null when the merge is not safe to apply automatically (a side
   * deleted most of the universe), so the engine falls back to the dialog.
   */
  async _planRemoteMerge(universeSlug, input) {
    if (!this._syncMergeEnabled()) return null;
    const plan = await planMerge(input);
    if (!plan.ok) {
      umWarn(`Not merging automatically: ${plan.reason}`);
      this.notifyStatus('warning', `${plan.reason}. Choose which version to keep.`);
      return null;
    }
    return {
      content: plan.content,
      report: plan.report,
      message: plan.summary || undefined,
      apply: async () => this._applyMergedState(universeSlug, plan.applyBase, plan.merged, plan.report)
    };
  }

  /**
   * Bring a finished merge onto the canvas (see mergeOntoCanvas).
   * @returns {Object|null} the store state now on the canvas, or null if not applied
   */
  async _applyMergedState(universeSlug, applyBase, merged, report) {
    if (this.activeUniverseSlug !== universeSlug || !this.storeOperations?.applyRemoteDocument) return null;
    // Never under a drag in progress (the remote watch waits the same way).
    // The repository already holds the merge; laying it onto the canvas is a
    // merge with what the canvas holds, so the drag's result is kept.
    await this._waitForGestureEnd();
    if (this.activeUniverseSlug !== universeSlug) return null;
    await primeImageRefs(this.storeOperations.getState());
    // Read again after the await, then merge and apply in one go.
    const live = this.storeOperations.getState();
    if (!live?.graphs || this.activeUniverseSlug !== universeSlug) return null;
    if (!this.storeOperations.applyRemoteDocument(mergeOntoCanvas(applyBase, live, merged))) return null;
    this._markSyncedIfShared(universeSlug);
    this._announceRemoteChanges(universeSlug, report);
    return { state: this.storeOperations.getState(), before: live };
  }

  /**
   * Someone else saved and this device has nothing waiting to push
   * (GitSyncEngine.checkRemote). Bring their changes onto the canvas, keeping
   * anything edited here that has not reached the engine yet.
   */
  async _applyRemoteUpdate(universeSlug, input) {
    if (!this._syncMergeEnabled()) return null;
    if (this.activeUniverseSlug !== universeSlug || !this.storeOperations?.applyRemoteDocument) return null;
    if (this.pendingConflict) return null;
    await primeImageRefs(this.storeOperations.getState());
    // Read again after the await, then merge and apply in one go.
    const live = this.storeOperations.getState();
    if (!live?.graphs || this.activeUniverseSlug !== universeSlug) return null;

    const result = bringInRemote(input, live);
    if (!result.ok) {
      // Left for the next save, which asks (the merge refuses the same way there).
      umWarn(`Not bringing in others' changes automatically: ${result.reason}`);
      this.notifyStatus('warning', `${result.reason}. Your next save will ask which version to keep.`);
      return null;
    }
    if (!this.storeOperations.applyRemoteDocument(result.merged)) return null;
    this._markSyncedIfShared(universeSlug);
    this._announceRemoteChanges(universeSlug, result.report);
    return { state: this.storeOperations.getState(), before: live };
  }

  /** "Ana updated 4 Things" — who comes from the repository's latest commit. */
  _announceRemoteChanges(universeSlug, report) {
    const { things, webs, connections } = summarizeSide(report.theirs);
    if (!things && !webs && !connections) return;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const parts = [];
    if (things) parts.push(plural(things, 'Thing'));
    if (webs) parts.push(plural(webs, 'web'));
    if (!things && !webs && connections) parts.push(plural(connections, 'connection'));
    const clashes = report.conflicts.filter((c) => c.banked).length;
    const clashNote = clashes ? ` ${plural(clashes, 'edit')} of yours overlapped; theirs kept, yours saved aside.` : '';

    const say = (who) => {
      const message = `${who} updated ${parts.join(' and ')}.${clashNote}`;
      this.notifyStatus('info', message);
      // The save status in the corner reads "Syncing..." briefly (SaveStatusDisplay).
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('redstring:remote-changes', { detail: { universeSlug, message } }));
      }
    };
    const engine = this.gitSyncEngines.get(universeSlug);
    const provider = engine?.provider;
    if (!provider || typeof provider.listFileHistory !== 'function') {
      say('Someone');
      return;
    }
    provider.listFileHistory(engine.getLatestPath(), { limit: 1, withSize: false })
      .then((revisions) => say(revisions?.[0]?.author || 'Someone'))
      .catch(() => say('Someone'));
  }

  /**
   * Watch the active universe's repository for others' saves: every 30s while
   * the window is visible, and right away on focus or reconnect. One cheap
   * request per check (the file's SHA); the file is read only when it moved.
   */
  _startRemoteWatch() {
    if (this._remoteWatchStarted || typeof window === 'undefined') return;
    this._remoteWatchStarted = true;
    let last = 0;
    const check = (reason) => {
      const now = Date.now();
      if (now - last < 5000) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (!this._syncMergeEnabled()) return;
      last = now;
      this.checkForRemoteChanges(reason).catch(() => {});
    };
    this._remoteWatchTimer = setInterval(() => check('interval'), REMOTE_WATCH_INTERVAL_MS);
    window.addEventListener('focus', () => check('focus'));
    window.addEventListener('online', () => check('online'));
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check('visible');
      });
    }
  }

  /** One check of the active universe's repository for others' saves. */
  async checkForRemoteChanges(reason = 'manual') {
    const slug = this.activeUniverseSlug;
    const engine = slug ? this.gitSyncEngines.get(slug) : null;
    if (!engine || typeof engine.checkRemote !== 'function') return { skipped: 'no-engine' };
    // Never mid-gesture: a drag in progress would have the ground move under it.
    try {
      const coordinator = loadGateCoordinator;
      if (coordinator?.isGlobalDragging || coordinator?.loadInFlight > 0) return { skipped: 'busy' };
      if (coordinator?.isSaving || coordinator?.hasUnsavedChanges?.()) return { skipped: 'saving' };
    } catch (_) { /* ignore */ }
    if (this._isLoadInFlight?.()) return { skipped: 'busy' };
    const result = await engine.checkRemote();
    if (result?.applied) umLog(`Brought in others' changes (${reason})`);
    return result;
  }

  async _decideRemoteDivergence(localState, remoteData) {
    if (!localState) return { decision: 'conflict', remoteState: null };

    let remoteState = null;
    try {
      remoteState = importFromRedstring(remoteData).storeState;
    } catch (importError) {
      umWarn('[UniverseBackend] Diverged remote could not be imported — treating as a CONFLICT, not as safe to overwrite:', importError.message);
      return { decision: 'conflict', remoteState: null };
    }

    try {
      const equal = await slotsHaveEqualKnowledge(localState, remoteState);
      if (equal) return { decision: 'overwrite', remoteState };
    } catch (hashError) {
      umWarn('[UniverseBackend] Semantic comparison of diverged remote failed:', hashError);
    }

    const remoteInfo = this.analyzeStoreData(remoteState);
    // Readable AND holds nothing the user made — pushing over it loses nothing.
    if (remoteInfo.recognized && remoteInfo.userNodeCount === 0) {
      return { decision: 'overwrite', remoteState };
    }

    return { decision: 'conflict', remoteState };
  }

  analyzeStoreData(storeState) {
    if (!storeState) {
      return { nodeCount: 0, graphCount: 0, connectionCount: 0, timestamp: null, userNodeCount: 0, recognized: false };
    }

    // `nodeCount` is the DISPLAY count (includes the seeded Thing/Connection,
    // matching what the UI shows). `userNodeCount` is the SAFETY count — what
    // the user actually made. Guards must use the latter: on 2026-09-12 a
    // wiped universe whose base Thing had been re-seeded reported nodeCount 1,
    // which cleared every `=== 0` check in the save path.
    const userNodeCount = countUserPrototypes(storeState);
    const recognized = isRecognizedShape(storeState);

    // Safety net: callers are supposed to hand us imported store state, but a
    // raw .redstring document (prototypeSpace/spatialGraphs) reads as entirely
    // empty under the store-shape logic below — and "0 nodes" silently means
    // "safe to overwrite" in the conflict paths. Route it to the format reader.
    if (storeState.prototypeSpace || storeState.spatialGraphs) {
      const stats = getRedstringStats(storeState);
      return {
        nodeCount: stats.nodeCount ?? 0,
        graphCount: stats.graphCount ?? 0,
        connectionCount: stats.connectionCount ?? 0,
        timestamp: storeState.metadata?.modified || storeState.metadata?.lastModified || Date.now(),
        userNodeCount,
        recognized
      };
    }

    const nodeCount = storeState.nodePrototypes
      ? (storeState.nodePrototypes instanceof Map
        ? storeState.nodePrototypes.size
        : Object.keys(storeState.nodePrototypes || {}).length)
      : 0;

    const graphCount = storeState.graphs
      ? (storeState.graphs instanceof Map
        ? storeState.graphs.size
        : Object.keys(storeState.graphs || {}).length)
      : 0;

    let connectionCount = 0;
    if (storeState.edges) {
      connectionCount = storeState.edges instanceof Map
        ? storeState.edges.size
        : Object.keys(storeState.edges).length;
    } else if (storeState.graphs) {
      const graphs = storeState.graphs instanceof Map
        ? Array.from(storeState.graphs.values())
        : Object.values(storeState.graphs || {});
      connectionCount = graphs.reduce(
        (total, g) => total + (Array.isArray(g?.edgeIds) ? g.edgeIds.length : 0),
        0
      );
    }

    // Try to extract timestamp from metadata
    const timestamp = storeState.metadata?.lastModified ||
      storeState.metadata?.lastSaved ||
      storeState.lastModified ||
      Date.now();

    return { nodeCount, graphCount, connectionCount, timestamp, userNodeCount, recognized };
  }

  /**
   * Remember when this device last saved to the universe's repository, so the
   * universe card's "Last saved" survives a restart (the engine only holds it
   * in memory). Kept apart from metadata.lastSaved, which any local or
   * browser save also moves.
   */
  async _recordGitSaveTime(universeSlug, timestamp) {
    try {
      const universe = this.getUniverse(universeSlug);
      if (!universe) return;
      await this.updateUniverse(universeSlug, {
        metadata: { ...(universe.metadata || {}), gitLastSaved: new Date(timestamp).toISOString() }
      }, { silent: true });
    } catch (error) {
      umWarn('[UniverseBackend] Failed to record Git save time:', error);
    }
  }

  /**
   * Persist freshly-computed metrics + lastSaved/lastSync timestamps for a
   * universe after a successful save. Writes both root-level convenience
   * fields and the nested metadata object so the universe list reads stay
   * accurate for both active and inactive universes across Electron and web.
   */
  async _persistPostSaveTelemetry(universeSlug, storeState) {
    try {
      const universe = this.getUniverse(universeSlug);
      if (!universe) return;
      const { nodeCount, graphCount, connectionCount } = this.analyzeStoreData(storeState);
      const timestamp = new Date().toISOString();
      await this.updateUniverse(universeSlug, {
        nodeCount,
        connectionCount,
        graphCount,
        metadata: {
          ...(universe.metadata || {}),
          nodeCount,
          connectionCount,
          graphCount,
          lastSync: timestamp,
          lastSaved: timestamp
        }
      }, { silent: true });
    } catch (error) {
      umWarn('[UniverseBackend] Failed to persist post-save telemetry:', error);
    }
  }

  /**
   * Resolve a conflict by choosing which slot to use
   */
  /**
   * The source of truth came back empty while the other slot holds data.
   *
   * Raise the conflict dialog and hand back the POPULATED slot as the working
   * state, so nothing is applied or written until the user decides. Used by
   * both load branches — this case is reachable even when `detectSlotConflict`
   * was skipped or threw, which is how an empty git primary was applied over a
   * populated local file on 2026-09-12.
   *
   * The conflict is built from the states already in hand. Calling
   * `detectSlotConflict` here would re-fetch both slots (a second multi-MB git
   * read) and its local read runs without a permission prompt — so a locked
   * handle would yield no dialog at all, leaving the user a toast they cannot
   * act on.
   *
   * @private
   * @param {Object} universe
   * @param {string} sourceOfTruth - The configured primary.
   * @param {Object} emptyState - The primary slot's (empty) state.
   * @param {Object} populatedState - The other slot's state, which has data.
   * @param {string} populatedSource - Which slot `populatedState` came from.
   * @returns {Object} `populatedState` — the safe state to work from.
   */
  _surfaceEmptyPrimaryConflict(universe, sourceOfTruth, emptyState, populatedState, populatedSource) {
    const populatedIsLocal = populatedSource === SOURCE_OF_TRUTH.LOCAL;
    const localState = populatedIsLocal ? populatedState : emptyState;
    const gitState = populatedIsLocal ? emptyState : populatedState;

    this.notifyStatus(
      'warning',
      populatedIsLocal
        ? 'The repository copy looks empty while your local file has data. Choose which to keep.'
        : 'Your local file looks empty while the repository has data. Choose which to keep.'
    );

    const localInfo = this.analyzeStoreData(localState);
    const gitInfo = this.analyzeStoreData(gitState);
    const conflict = {
      universeSlug: universe.slug,
      universeName: universe.name || universe.slug,
      sourceOfTruth,
      localData: {
        storeState: localState,
        nodeCount: localInfo.nodeCount,
        userNodeCount: localInfo.userNodeCount,
        graphCount: localInfo.graphCount,
        timestamp: localInfo.timestamp
      },
      gitData: {
        storeState: gitState,
        nodeCount: gitInfo.nodeCount,
        userNodeCount: gitInfo.userNodeCount,
        graphCount: gitInfo.graphCount,
        timestamp: gitInfo.timestamp
      },
      primaryData: emptyState,
      requiresPrimarySelection: false,
      areIdentical: false,
      riskOverwriteEmptyPrimary: true
    };
    this.pendingConflict = conflict;
    this.pendingPrimarySelection.add(universe.slug);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('redstring:slot-conflict', { detail: conflict }));
    }
    return populatedState;
  }

  async resolveConflict(universeSlug, chosenSource) {
    const universe = this.universes.get(universeSlug);
    if (!universe) {
      throw new Error(`Universe not found: ${universeSlug}`);
    }

    const conflict = this.pendingConflict;
    if (!conflict || conflict.universeSlug !== universeSlug) {
      throw new Error('No pending conflict for this universe');
    }

    umLog('[UniverseBackend] Resolving conflict, chosen source:', chosenSource);

    // Get the chosen data
    const chosenData = chosenSource === 'local'
      ? conflict.localData.storeState
      : conflict.gitData.storeState;
    const otherData = chosenSource === 'local'
      ? conflict.gitData.storeState
      : conflict.localData.storeState;

    // Choosing the EMPTY side when the other holds data cannot be carried out:
    // every write guard refuses an empty state over a destination with data,
    // by design. This used to proceed anyway — the writes were silently
    // skipped and the user was told "Conflict resolved", with the store left
    // empty and the same dialog waiting on the next reload. Refuse up front
    // and say why, rather than reporting a success that did not happen.
    if (isEffectivelyEmpty(chosenData) && otherData && !isEffectivelyEmpty(otherData)) {
      const message = `The ${chosenSource} copy has nothing in it, and Redstring will not overwrite the copy that does. `
        + 'Keep the other one, or reload and try again if you think this copy should have data.';
      umWarn(`[UniverseBackend] Refusing to resolve conflict for ${universeSlug} onto the empty ${chosenSource} slot.`);
      this.notifyStatus('warning', message);
      const error = new Error(message);
      error.code = 'EMPTY_RESOLUTION_REFUSED';
      throw error;
    }

    // Always set source of truth to the user's explicit choice
    umLog('[UniverseBackend] Setting source of truth to:', chosenSource);
    await this.updateUniverse(universeSlug, {
      sourceOfTruth: chosenSource
    });

    // Load chosen data into store
    if (this.storeOperations?.loadUniverseFromFile) {
      this.storeOperations.loadUniverseFromFile(chosenData);
    }

    // Save to both slots to sync them.
    // Pass isConflictResolution to bypass the pending-conflict save guard.
    await this.saveActiveUniverse(null, { isConflictResolution: true });

    // Clear pending conflict
    if (this.pendingConflict?.universeSlug === universeSlug) {
      this.pendingConflict = null;
    }
    this.pendingPrimarySelection.delete(universeSlug);

    this.notifyStatus('success', `Conflict resolved using ${chosenSource} data`);

    return chosenData;
  }

  /**
   * Cancel a pending conflict without choosing a side.
   * Re-enables saves that were suppressed while the conflict dialog was open.
   */
  cancelPendingConflict(universeSlug) {
    if (this.pendingConflict?.universeSlug === universeSlug) {
      this.pendingConflict = null;
      umLog('[UniverseBackend] Pending conflict cancelled for', universeSlug);
    }
    this.pendingPrimarySelection.delete(universeSlug);
    // Unblock the engine's autosave queue too — otherwise a dismissed
    // divergence dialog leaves Git pushes blocked for the whole session.
    const engine = this.gitSyncEngines.get(universeSlug);
    if (engine) {
      engine.remoteConflictPending = false;
    }
  }

  /**
   * Load from Git repository
   */
  async loadFromGit(universe) {
    const gitSyncEngine = this.gitSyncEngines.get(universe.slug);
    if (!gitSyncEngine) {
      // Try a provider-backed direct read before giving up
      const direct = await this.loadFromGitDirect(universe);
      if (direct) return direct;
      throw new Error('Git sync engine not configured for this universe');
    }

    const redstringData = await gitSyncEngine.loadFromGit();
    if (!redstringData) return null;

    const importResult = importFromRedstring(redstringData);
    const { storeState } = importResult;
    // NO migration write-back here. Loading is strictly read-only: on
    // 2026-09-12 a bad read produced a document that looked "migrated", and
    // the write-back pushed that empty result over the real universe. An
    // older file is migrated in memory on every load (cheap, and a no-op for
    // current files) and reaches disk with the user's next real save.
    if (importResult.version?.migrated) {
      umLog(`[UniverseBackend] Loaded git data migrated in memory (${importResult.version.imported} → ${importResult.version.current}); it will be written on the next save.`);
    }
    // Tag so apply-time promotion keeps this.remoteObservations current —
    // ensureGitSyncEngine seeds a RECREATED engine from it (provider swaps,
    // universe switches), not just the first engine instance.
    this._tagGitObservation(storeState, universe.slug, {
      sha: gitSyncEngine.lastKnownRemoteSha,
      // USER count: this seeds the engine's floor via markRemoteObserved, so
      // it must match the semantics the engine's own guards use.
      nodeCount: this.analyzeStoreData(storeState).userNodeCount
    });
    return storeState;
  }

  /**
   * Record that the remote universe file was read (or created) this session
   * by a path that bypasses the GitSyncEngine. Seeds the engine immediately
   * if it exists, otherwise `ensureGitSyncEngine` applies it at creation.
   * Without this, the engine's first-contact check would compare the remote
   * against a store the user has since edited and flag a false conflict —
   * blocking every save until refresh discards the edits.
   */
  /**
   * Attach a git-read observation to a store-state object (non-enumerable so
   * it never serializes into saves). Promoted to the engine only when the
   * state is actually APPLIED to the store — see the loadUniverseFromFile
   * wrapper in setupStoreOperations.
   */
  _tagGitObservation(storeState, universeSlug, { sha, nodeCount, unpushed = false } = {}) {
    if (!storeState || typeof storeState !== 'object') return;
    try {
      Object.defineProperty(storeState, '_gitObservation', {
        value: { universeSlug, sha, nodeCount, unpushed },
        enumerable: false,
        configurable: true
      });
    } catch (_) { /* non-fatal */ }
  }

  /** The engine's content fingerprint of a store state (null if it can't be taken). */
  _contentHashOf(state) {
    try {
      return state?.graphs instanceof Map ? GitSyncEngine.prototype.generateStateHash.call(null, state) : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * An engine is going away but the store stays: the next engine for this
   * universe starts from the base this one reached, not from the version the
   * universe was loaded at (which would bring back things deleted since).
   */
  _keepLineageOf(universeSlug, engine) {
    if (this.activeUniverseSlug !== universeSlug || !engine?.syncBaseSha) return;
    this.remoteObservations.delete(universeSlug);
    this.storeLineage = this.storeLineage || new Map();
    this.storeLineage.set(universeSlug, engine.syncBaseSha);
  }

  /**
   * The store was replaced by a load this backend didn't make (the menu's
   * Open / Open Recent / New, "Use Linked File", the daemon). Nothing says
   * what that content grew from, so the active universe's sync forgets its
   * base and its last-seen version: the next save reads and asks, exactly as
   * before shared universes. Keeping the old base would merge the new
   * content's gaps as deletions.
   */
  _onStoreLoaded(state) {
    if (state && state === this._wrapperLoadState) return; // the wrapper records lineage itself
    const slug = this.activeUniverseSlug;
    if (!slug) return;
    this._adoptStoreLineage(slug, null);
    this.gitSyncEngines.get(slug)?.invalidateRemoteObservation?.();
  }

  /** Resolves once no drag is in progress (or after a minute, whatever happens). */
  async _waitForGestureEnd(limitMs = 60000) {
    const started = Date.now();
    while (Date.now() - started < limitMs) {
      let dragging = false;
      try { dragging = !!loadGateCoordinator?.isGlobalDragging; } catch (_) { dragging = false; }
      if (!dragging) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * A Git-linked universe's store now matches (or is newer than) its
   * repository: what it holds belongs to everyone who shares the universe,
   * and orphan cleanup must leave it alone (graphStore.markDocumentSynced).
   */
  _markSyncedIfShared(universeSlug) {
    try {
      if (!universeSlug || universeSlug !== this.activeUniverseSlug) return;
      const universe = this.getUniverse(universeSlug);
      if (!universe?.gitRepo?.linkedRepo) return;
      this.storeOperations?.markDocumentSynced?.();
    } catch (error) {
      umWarn('[UniverseBackend] Could not record what the repository holds:', error);
    }
  }

  /** The store now holds a copy grown from `base` (null: unknown). See GitSyncEngine.adoptBase. */
  _adoptStoreLineage(universeSlug, base) {
    this.remoteObservations.delete(universeSlug);
    this.storeLineage = this.storeLineage || new Map();
    this.storeLineage.set(universeSlug, base);
    this.gitSyncEngines.get(universeSlug)?.adoptBase?.(base);
  }

  _recordRemoteObservation(universeSlug, { sha, nodeCount, contentHash = null, state = null } = {}) {
    this.storeLineage?.delete(universeSlug);
    try {
      const observation = {
        sha,
        nodeCount: Number.isFinite(Number(nodeCount)) ? Number(nodeCount) : 0,
        contentHash,
        state,
        ts: Date.now()
      };
      const engine = this.gitSyncEngines.get(universeSlug);
      if (engine) {
        engine.markRemoteObserved(observation);
        // The engine now holds the state it measures commits from. Keeping it
        // here too pinned a whole store per universe loaded from Git, for the
        // rest of the session. The SHA and node count (first contact) stay.
        this.remoteObservations.set(universeSlug, { ...observation, state: null });
      } else {
        this.remoteObservations.set(universeSlug, observation);
      }
    } catch (error) {
      umWarn('[UniverseBackend] Failed to record remote observation:', error);
    }
  }

  /**
   * A universe loaded empty. If its history holds work, say so and offer it.
   *
   * This is the part that matters for trust. A version list nobody opens is
   * no help at the moment data goes missing — the app has to be the one to
   * notice. It runs only on an empty load, so the common path pays nothing,
   * and it stays quiet when the history has nothing better to offer.
   *
   * Deliberately does not block the load or change what gets applied: the
   * user keeps working in whatever state they have, and the offer waits.
   *
   * @private
   */
  async _offerRestoreIfHistoryHasData(universe) {
    if (this.pendingRestoreOffer?.universeSlug === universe.slug) return; // already asked
    try {
      const lastGood = await this.findLastGoodVersion(universe);
      if (!lastGood) return;

      umWarn(`[UniverseBackend] ${universe.slug} loaded empty but ${lastGood.sha.slice(0, 8)} holds ${lastGood.nodeCount} things — offering to restore.`);
      const offer = {
        universeSlug: universe.slug,
        universeName: universe.name || universe.slug,
        sha: lastGood.sha,
        date: lastGood.date,
        nodeCount: lastGood.nodeCount,
        graphCount: lastGood.graphCount
      };
      this.pendingRestoreOffer = offer;
      this.notifyStatus('warning', `"${offer.universeName}" loaded empty. An earlier version holds ${offer.nodeCount} things.`);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('redstring:restore-available', { detail: offer }));
      }
    } catch (error) {
      // Never let a failed lookup interfere with the load it is advising on.
      umWarn('[UniverseBackend] Could not check history for a recoverable version:', error?.message || error);
    }
  }

  /** Dismiss the restore offer without restoring. */
  dismissRestoreOffer(universeSlug) {
    if (this.pendingRestoreOffer?.universeSlug === universeSlug) {
      this.pendingRestoreOffer = null;
    }
  }

  /**
   * The path in the repository where this universe's file lives.
   * Mirrors the construction in `loadFromGitDirect`, using the canonical
   * (sanitized) base name the sync engine reads and writes.
   */
  async gitPathForUniverse(universe) {
    const folder = universe?.gitRepo?.universeFolder || universe?.slug;
    const fileName = universe?.gitRepo?.universeFile || `${universe?.slug}.redstring`;
    const { sanitizeGitFileBaseName } = await import('./gitSyncEngine.js');
    return `universes/${folder}/${sanitizeGitFileBaseName(fileName)}.redstring`;
  }

  /** The account this device saves as, to tell its own saves apart in History; null when unknown. */
  currentAccount() {
    const forge = devForgeConfig();
    if (forge) return forge.token; // the fake host's accounts are their tokens
    return persistentAuth.getUserData?.()?.login || null;
  }

  /**
   * Every revision of this universe's file in the repository, newest first.
   *
   * @param {Object} universe
   * @param {Object} [options]
   * @param {number} [options.limit=20]
   * @param {boolean} [options.withSize=true]
   * @returns {Promise<Array<{sha, date, message, size}>>} Empty when the
   *   universe has no repository, or history cannot be read.
   */
  async listUniverseHistory(universe, { limit = 20, withSize = true } = {}) {
    if (!universe?.gitRepo?.enabled || !universe?.gitRepo?.linkedRepo) return [];
    try {
      const provider = await this.createProviderForUniverse(universe);
      if (!provider || typeof provider.listFileHistory !== 'function') return [];
      const path = await this.gitPathForUniverse(universe);
      return await provider.listFileHistory(path, { limit, withSize });
    } catch (error) {
      umWarn('[UniverseBackend] Could not read universe history:', error?.message || error);
      return [];
    }
  }

  /**
   * The most recent revision of this universe that actually held the user's
   * work, skipping any that are empty.
   *
   * This is the recovery primitive. The repository already keeps every version
   * a universe has ever had — a write that destroys data leaves the previous
   * content in history, intact. On 2026-09-12 that was the only reason a 6.9 MB
   * universe was recoverable at all, and nothing in the app could see it.
   *
   * Size does the filtering so this stays cheap: a revision's byte count comes
   * back without downloading it, and a universe that fell from megabytes to
   * kilobytes is identifiable before a single revision is read. Only candidates
   * that look substantial are actually fetched and counted, newest first, and
   * the search stops at the first one holding real things.
   *
   * @param {Object} universe
   * @param {Object} [options]
   * @param {number} [options.limit=20] - Revisions to consider.
   * @param {number} [options.minBytes=2048] - Skip revisions smaller than this
   *   without reading them. An empty universe file is a couple of kilobytes of
   *   JSON-LD context and nothing else.
   * @returns {Promise<{sha, date, size, nodeCount, graphCount, storeState}|null>}
   */
  async findLastGoodVersion(universe, { limit = 20, minBytes = 2048 } = {}) {
    const revisions = await this.listUniverseHistory(universe, { limit, withSize: true });
    if (!revisions.length) return null;

    let provider;
    let path;
    try {
      provider = await this.createProviderForUniverse(universe);
      path = await this.gitPathForUniverse(universe);
    } catch (error) {
      umWarn('[UniverseBackend] Could not open the repository to search history:', error?.message || error);
      return null;
    }
    if (!provider) return null;

    for (const revision of revisions) {
      // `null` means the size could not be read — worth opening. A known-small
      // revision is not.
      if (typeof revision.size === 'number' && revision.size < minBytes) continue;

      let content;
      try {
        content = await provider.readFileRaw(path, { ref: revision.sha });
      } catch (error) {
        umWarn(`[UniverseBackend] Could not read revision ${revision.sha?.slice(0, 8)}:`, error?.message || error);
        continue;
      }

      let storeState;
      try {
        storeState = importFromRedstring(JSON.parse(content)).storeState;
      } catch (error) {
        // A revision that will not parse is not a recovery candidate.
        umWarn(`[UniverseBackend] Revision ${revision.sha?.slice(0, 8)} is not readable as a universe:`, error?.message || error);
        continue;
      }

      const counts = this.analyzeStoreData(storeState);
      if (counts.userNodeCount > 0) {
        return {
          sha: revision.sha,
          date: revision.date,
          size: revision.size,
          nodeCount: counts.userNodeCount,
          graphCount: counts.graphCount,
          storeState
        };
      }
    }

    return null;
  }

  /**
   * What one revision of a universe actually holds.
   *
   * `listUniverseHistory` reports sizes, which is enough to SCAN a history —
   * a universe that fell from megabytes to kilobytes is legible at a glance,
   * and nothing is downloaded to see it. This is the other half: the revision
   * the user has actually pointed at gets opened and counted, so the decision
   * to restore is made against things and webs rather than a byte count.
   *
   * Deliberately one revision per call. Counting a whole history would mean
   * downloading every version of a file that can be megabytes each.
   *
   * @param {string} universeSlug
   * @param {string} sha
   * @returns {Promise<{sha, nodeCount, graphCount}>}
   */
  async describeUniverseVersion(universeSlug, sha) {
    const universe = this.getUniverse(universeSlug);
    if (!universe) throw new Error(`Universe not found: ${universeSlug}`);
    if (!sha) throw new Error('No revision given');

    const provider = await this.createProviderForUniverse(universe);
    if (!provider) throw new Error('Could not reach the repository');
    const path = await this.gitPathForUniverse(universe);

    const content = await provider.readFileRaw(path, { ref: sha });
    const { storeState } = importFromRedstring(JSON.parse(content));
    const counts = this.analyzeStoreData(storeState);
    return { sha, nodeCount: counts.userNodeCount, graphCount: counts.graphCount };
  }

  /**
   * Put an earlier revision back, as a NEW commit.
   *
   * Never rewrites history: the revision that lost the data stays in the log,
   * which is what made it possible to find the good copy in the first place.
   * The restored state is loaded into the store and saved through the normal
   * write path, so every guard still applies to it.
   *
   * @param {string} universeSlug
   * @param {string} sha - Revision to restore, from `listUniverseHistory`.
   * @param {Object} [options]
   * @param {string} [options.date] - The revision's timestamp, for the
   *   confirmation message. Cosmetic; the restore does not depend on it.
   * @returns {Promise<{nodeCount: number, graphCount: number}>}
   */
  async restoreUniverseVersion(universeSlug, sha, { date = null } = {}) {
    const universe = this.getUniverse(universeSlug);
    if (!universe) throw new Error(`Universe not found: ${universeSlug}`);
    if (!sha) throw new Error('No revision given to restore');
    if (isReadOnlyUniverseOpen()) throw new Error('Close the read-only universe first, then restore');

    const provider = await this.createProviderForUniverse(universe);
    if (!provider) throw new Error('Could not reach the repository to restore from');
    const path = await this.gitPathForUniverse(universe);

    const content = await provider.readFileRaw(path, { ref: sha });
    const { storeState } = importFromRedstring(JSON.parse(content));
    const counts = this.analyzeStoreData(storeState);

    if (counts.userNodeCount === 0) {
      throw new Error('That version has nothing in it');
    }

    umLog(`[UniverseBackend] Restoring ${universeSlug} from ${sha.slice(0, 8)} (${counts.userNodeCount} things)`);

    // A pending conflict would otherwise block the save that follows.
    if (this.pendingConflict?.universeSlug === universeSlug) this.pendingConflict = null;
    this.pendingPrimarySelection.delete(universeSlug);
    const engine = this.gitSyncEngines.get(universeSlug);
    if (engine) {
      engine.remoteConflictPending = false;
      engine.remoteUnrecognized = false;
      // The restored content came from this repository, so the engine may
      // treat the remote as read — but not as WRITTEN. Leaving the SHA unset
      // makes the commit below pull-and-compare rather than assert a version
      // it never wrote.
      engine.invalidateRemoteObservation();
    }

    if (this.storeOperations?.loadUniverseFromFile) {
      this.storeOperations.loadUniverseFromFile(storeState);
    }
    let when = 'an earlier version';
    if (date) {
      try { when = new Date(date).toLocaleString(); } catch { /* keep the fallback */ }
    }
    // History's Git list shows the restore as what it was, not as its edits.
    if (engine) engine.nextCommitMessage = date ? `Restored the version from ${when}` : 'Restored an earlier version';
    await this.saveActiveUniverse(null, { isConflictResolution: true });

    this.notifyStatus('success', `Restored ${counts.userNodeCount} things from ${when}`);
    return { nodeCount: counts.userNodeCount, graphCount: counts.graphCount };
  }

  /**
   * Put a backup from this device back (History → Backups).
   *
   * What is open now is backed up first, unsaved changes included, so a
   * restore can itself be undone from the same list. Then the backup is loaded
   * and saved through the normal write path, so every guard still applies.
   *
   * @param {string} universeSlug - must be the open universe
   * @param {string} backupId - from listBackups
   * @returns {Promise<{nodeCount: number, graphCount: number}>}
   */
  async restoreUniverseBackup(universeSlug, backupId) {
    const universe = this.getUniverse(universeSlug);
    if (!universe) throw new Error(`Universe not found: ${universeSlug}`);
    if (isReadOnlyUniverseOpen()) throw new Error('Close the read-only universe first, then restore');
    if (this.getActiveUniverse()?.slug !== universe.slug) {
      throw new Error('Open this universe to restore one of its backups');
    }
    if (this.pendingConflict?.universeSlug === universe.slug) {
      throw new Error('Choose which copy to keep first, then restore');
    }
    if (!this.storeOperations?.loadUniverseFromFile) {
      throw new Error('The app is still starting up. Try again in a moment.');
    }

    const parsed = await parseRedstringBytes(await readBackup(universe.slug, backupId));
    if (!parsed) throw new Error('That backup is empty');
    const validation = validateFormatVersion(parsed);
    if (!validation.valid) {
      throw new Error(validation.tooNew
        ? `That backup was made by a newer version of Redstring (${validation.version})`
        : (validation.error || 'That backup is not a file this version can open'));
    }
    const { storeState } = importFromRedstring(parsed);
    const counts = this.analyzeStoreData(storeState);
    if (counts.userNodeCount === 0) throw new Error('That backup has nothing in it');

    const current = this.storeOperations.getState?.();
    // The store refuses a load while another is applying, without saying so.
    if (current?._isLoadingUniverse) throw new Error('Another load was still finishing. Try again in a moment.');
    if (current && !isEffectivelyEmpty(current)) {
      await backUpNow(universe.slug, { content: serializeRedstring(exportToRedstring(current)) });
    }

    umLog(`[UniverseBackend] Restoring ${universe.slug} from backup ${backupId} (${counts.userNodeCount} things)`);
    this.storeOperations.loadUniverseFromFile({ ...storeState, _universeSlug: universe.slug });
    await this.saveActiveUniverse(null, { isConflictResolution: true });

    this.notifyStatus('success', `Restored ${counts.userNodeCount} things from ${new Date(this._backupTime(backupId)).toLocaleString()}`);
    return { nodeCount: counts.userNodeCount, graphCount: counts.graphCount };
  }

  /** @private The time in a backup id (20261009T143200123Z). */
  _backupTime(id) {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(String(id));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : Date.now();
  }

  /**
   * Direct Git read without requiring a registered GitSyncEngine
   */
  async loadFromGitDirect(universe) {
    try {
      const linked = universe?.gitRepo?.linkedRepo;
      if (!linked) return null;

      let user, repo;
      if (typeof linked === 'string') {
        const parts = linked.split('/');
        user = parts[0];
        repo = parts[1];
      } else if (linked && typeof linked === 'object') {
        user = linked.user;
        repo = linked.repo;
      }
      if (!user || !repo) return null;

      // Prefer GitHub App installation token when available; fall back to OAuth
      let token;
      let authMethod = 'oauth';
      const forge = devForgeConfig();
      if (forge) {
        ({ token, authMethod } = devForgeProvider(forge));
      } else try {
        const app = persistentAuth.getAppInstallation?.();
        if (app?.installationId) {
          if (usesDeviceFlowAuth()) {
            // Native shell: use the stored user-to-server token directly.
            if (app.accessToken) {
              token = app.accessToken;
              authMethod = 'github-app';
            } else {
              token = await persistentAuth.getAccessToken();
              authMethod = token ? 'oauth' : authMethod;
            }
          } else {
            const tokenExpiresAt = app.tokenExpiresAt ? new Date(app.tokenExpiresAt) : null;
            const now = new Date();
            const fiveMinutesFromNow = new Date(now.getTime() + 5 * 60 * 1000);
            const needsRefresh = !app.accessToken || !tokenExpiresAt || tokenExpiresAt < fiveMinutesFromNow;

            if (needsRefresh) {
              const tokenResp = await oauthFetch('/api/github/app/installation-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ installation_id: app.installationId })
              });

              if (tokenResp.ok) {
                const tokenData = await tokenResp.json();
                token = tokenData.token;
                authMethod = 'github-app';

                const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
                const updatedApp = { ...app, accessToken: token, tokenExpiresAt: expiresAt.toISOString() };
                await persistentAuth.storeAppInstallation(updatedApp);
              } else {
                token = await persistentAuth.getAccessToken();
                authMethod = token ? 'oauth' : authMethod;
              }
            } else {
              token = app.accessToken;
              authMethod = 'github-app';
            }
          }
        } else {
          token = await persistentAuth.getAccessToken();
          authMethod = token ? 'oauth' : authMethod;
        }
      } catch (_) {
        try {
          token = await persistentAuth.getAccessToken();
          authMethod = token ? 'oauth' : authMethod;
        } catch (__) { }
      }
      if (!token) {
        this.notifyStatus('error', 'Git authentication required to access repository');
        return null;
      }

      let provider = SemanticProviderFactory.createProvider({
        type: 'github',
        ...(forge ? devForgeProvider(forge) : {}),
        user,
        repo,
        token,
        authMethod,
        semanticPath: universe?.gitRepo?.schemaPath || 'schema'
      });

      try {
        let ok = await provider.isAvailable();
        // Mirror the auto-fallback used in ensureGitSyncEngine: if the App
        // token mints fine but can't see this repo (404/403), retry with the
        // OAuth token. Necessary here because this is the path used on first
        // load before the sync engine exists — if it returns null, the load
        // pipeline falls through to browser storage (or empty).
        if (!ok && authMethod === 'github-app') {
          const reason = provider.lastUnavailableReason || '';
          if (typeof reason === 'string' && (reason.startsWith('404 ') || reason.startsWith('403 '))) {
            try {
              const oauthToken = await persistentAuth.getAccessToken();
              if (oauthToken) {
                umWarn('[UniverseBackend] Direct Git read: App provider lacks repo access, retrying with OAuth');
                provider = SemanticProviderFactory.createProvider({
                  type: 'github',
                  user,
                  repo,
                  token: oauthToken,
                  authMethod: 'oauth',
                  semanticPath: universe?.gitRepo?.schemaPath || 'schema'
                });
                ok = await provider.isAvailable();
              }
            } catch (oauthErr) {
              umWarn('[UniverseBackend] OAuth retry for direct Git read failed:', oauthErr?.message || oauthErr);
            }
          }
        }
        if (!ok) {
          umWarn('[UniverseBackend] Provider unavailable or unauthorized; skipping direct Git access');
          return null;
        }
      } catch (e) {
        umWarn('[UniverseBackend] Provider availability check failed; skipping direct Git access:', e?.message || e);
        return null;
      }

      // universeFolder is just the folder name (e.g., "default"), not the full path
      const universeFolder = universe?.gitRepo?.universeFolder || universe.slug;
      const fileName = universe?.gitRepo?.universeFile || `${universe.slug}.redstring`;

      // Construct full path: universes/{folder}/{file}
      const filePath = `universes/${universeFolder}/${fileName}`;

      // Canonical path — where the sync engine reads/writes (sanitized base
      // name). All WRITES from this function go here so the engine and the
      // direct path never fork the universe into two files.
      const { sanitizeGitFileBaseName } = await import('./gitSyncEngine.js');
      const canonicalPath = `universes/${universeFolder}/${sanitizeGitFileBaseName(fileName)}.redstring`;

      // Helper: rebuild provider with OAuth, used when an App-based op fails
      // in a way that suggests App grants don't cover this resource. We've
      // observed an App install that can pass isAvailable() (sees the repo)
      // yet still 404s on /contents/... reads — likely a fine-grained
      // permission mismatch — and then PUTs 422 with "sha wasn't supplied"
      // because GitHub knows the file exists but the App couldn't read it
      // to fetch a sha. OAuth with `repo` scope works in all these cases.
      const swapToOauth = async () => {
        if (provider.authMethod !== 'github-app') return false;
        try {
          const oauthToken = await persistentAuth.getAccessToken();
          if (!oauthToken) return false;
          umWarn('[UniverseBackend] loadFromGitDirect: swapping App provider for OAuth after file-level failure');
          provider = SemanticProviderFactory.createProvider({
            type: 'github',
            user,
            repo,
            token: oauthToken,
            authMethod: 'oauth',
            semanticPath: universe?.gitRepo?.schemaPath || 'schema'
          });
          return true;
        } catch (err) {
          umWarn('[UniverseBackend] swapToOauth failed:', err?.message || err);
          return false;
        }
      };

      let content;
      let readFailed = false;
      let confirmedMissing = false;
      // WHICH provider instance saw the 404. A 404 from the App token proves
      // nothing about what the OAuth token can see, and vice versa — creating
      // a fresh empty file on the strength of another identity's 404 is how a
      // universe gets forked or clobbered. Only the provider that confirmed
      // absence may create.
      let confirmedMissingBy = null;
      let lastReadError = null;
      let remoteSha; // SHA of the content we read — seeds the engine's first-contact state
      // Structured codes only, never message text (see isConfirmedNotFound).
      const isNotFound = (err) => isConfirmedNotFound(err);
      // Prefer the meta-read so the engine can be told which remote version
      // this session observed; `provider` may be swapped to OAuth below, so
      // resolve it at call time.
      const readRemote = async (path) => {
        if (typeof provider.readFileRawWithMeta === 'function') {
          const result = await provider.readFileRawWithMeta(path);
          remoteSha = result?.sha;
          return result?.content;
        }
        remoteSha = undefined;
        return provider.readFileRaw(path);
      };
      try {
        content = await readRemote(filePath);
      } catch (readError) {
        content = null;
        readFailed = true;
        lastReadError = readError;
        confirmedMissing = isNotFound(readError);
        confirmedMissingBy = confirmedMissing ? provider : null;
      }

      // Canonical-name fallback: the sync engine writes to the SANITIZED
      // file name (spaces etc. replaced), while gitRepo.universeFile may
      // hold the raw name from discovery. If the raw path 404s, the
      // universe's actual data may live at the sanitized path — read it
      // before concluding the file is missing (otherwise we'd bootstrap an
      // empty file and fork the universe in the repo).
      if (confirmedMissing && canonicalPath !== filePath) {
        try {
          content = await readRemote(canonicalPath);
          confirmedMissing = false;
          confirmedMissingBy = null;
          lastReadError = null;
          umLog(`[UniverseBackend] loadFromGitDirect: found universe at canonical path ${canonicalPath} (raw name ${fileName} was missing)`);
        } catch (sanitizedError) {
          if (isNotFound(sanitizedError)) {
            confirmedMissingBy = provider; // absent at the path we would write
          } else {
            confirmedMissing = false; // ambiguous at the canonical path — do NOT bootstrap
            confirmedMissingBy = null;
            lastReadError = sanitizedError;
          }
        }
      }

      // If the read failed with an App provider, retry once with OAuth before
      // assuming the file doesn't exist. Avoids bootstrapping a fresh empty
      // state on top of a file that actually exists but the App can't see.
      if (readFailed && !content && (await swapToOauth())) {
        try {
          content = await readRemote(filePath);
          confirmedMissing = false;
          confirmedMissingBy = null;
          lastReadError = null;
        } catch (oauthReadError) {
          content = null;
          lastReadError = oauthReadError;
          confirmedMissing = isNotFound(oauthReadError);
          confirmedMissingBy = confirmedMissing ? provider : null;
        }
      }

      if (!content || typeof content !== 'string' || content.trim() === '') {
        if (!confirmedMissing) {
          // Read failed for an ambiguous reason (auth race, FILE_INFO_UNKNOWN,
          // network, etc.) — NOT a confirmed 404. Refusing to bootstrap empty
          // state here, which would otherwise destroy real remote content the
          // current token couldn't see.
          umWarn(`[UniverseBackend] loadFromGitDirect: read returned no content for ${filePath} but file presence is ambiguous (${lastReadError?.message || 'unknown'}). Refusing to bootstrap empty state.`);
          return null;
        }
        // The 404 must come from the identity that is about to write. A swap
        // happened after the 404 was recorded → we no longer know the file is
        // absent for THIS provider.
        if (confirmedMissingBy !== provider) {
          umWarn(`[UniverseBackend] loadFromGitDirect: ${canonicalPath} was reported missing by a different credential than the one that would create it. Refusing to bootstrap.`);
          return null;
        }

        try {
          const initialStoreState = this.createEmptyState();
          const initialRedstring = await new Promise((resolve) => {
            if (typeof requestIdleCallback !== 'undefined') {
              requestIdleCallback(() => resolve(exportToRedstring(initialStoreState)));
            } else {
              setTimeout(() => resolve(exportToRedstring(initialStoreState)), 0);
            }
          });

          // Belt and braces before writing an empty file: ask the destination
          // itself what is there. Cheap (this path runs once, on create) and
          // it is the only check that cannot be stale.
          const verdict = await checkDestinationBeforeEmptyWrite({
            readDestination: async () => {
              if (typeof provider.readFileRawWithMeta === 'function') {
                return (await provider.readFileRawWithMeta(canonicalPath))?.content;
              }
              return provider.readFileRaw(canonicalPath);
            },
            label: canonicalPath
          });
          if (!verdict.safe) {
            umWarn(`[UniverseBackend] loadFromGitDirect: refusing to create ${canonicalPath} — ${verdict.reason}`);
            return null;
          }

          // `expectedSha: null` asserts "this file does not exist yet", so
          // GitHub itself refuses if a blob is actually there. Previously a
          // 422/409 (file exists, we just couldn't read it) triggered an
          // OAuth swap and a RETRY of the create — writing an empty universe
          // precisely when the evidence said one already existed.
          const createResult = await provider.writeFileRaw(
            canonicalPath,
            JSON.stringify(initialRedstring, null, 2),
            { expectedSha: null }
          );
          this.notifyStatus('success', `Created new universe file at ${canonicalPath}`);
          const { storeState } = importFromRedstring(initialRedstring);
          // We just created the file — once this state is APPLIED to the
          // store, the engine may treat the remote as observed. (Tag, don't
          // record: promotion happens at the loadUniverseFromFile choke
          // point so a discarded load never seeds the engine.)
          this._tagGitObservation(storeState, universe.slug, {
            sha: createResult?.content?.sha,
            nodeCount: 0
          });
          return storeState;
        } catch (createErr) {
          umWarn('[UniverseBackend] Failed to create initial universe file on Git:', createErr);
          return null;
        }
      }

      let redstringData;
      try {
        redstringData = JSON.parse(content);
      } catch (e) {
        umWarn('[UniverseBackend] Direct Git read parse failed:', e.message);
        return null;
      }

      const importResult = importFromRedstring(redstringData);
      const { storeState } = importResult;
      // NO migration write-back. This was THE wipe path on 2026-09-12: a
      // cached API envelope imported as an empty, apparently-migrated
      // universe, and this block wrote it straight to the remote with
      // `provider.writeFileRaw` — bypassing _commitToRemote, the
      // first-contact check and the node-count floor. Loading never writes.
      if (importResult.version?.migrated) {
        umLog(`[UniverseBackend] Direct git read migrated in memory (${importResult.version.imported} → ${importResult.version.current}); it will be written on the next save.`);
      }
      // This session HAS read the remote. Tag the state so that WHEN it is
      // applied to the store, the engine learns the remote was observed
      // (sha + node-count floor) and its first-contact check doesn't later
      // flag a false conflict against a store the user has since edited.
      // Tagging (not recording) matters: if this load result is discarded
      // in favor of live user edits, the engine must stay unobserved so the
      // first commit still pulls-and-compares.
      this._tagGitObservation(storeState, universe.slug, {
        sha: remoteSha,
        nodeCount: this.analyzeStoreData(storeState).userNodeCount
      });
      return storeState;
    } catch (error) {
      umWarn('[UniverseBackend] Direct Git read failed:', error);
      return null;
    }
  }

  /**
   * Load from local file
   */
  async loadFromLocalFile(universe, options = {}) {
    const { allowPermissionPrompt = true } = options;
    const slug = universe.slug;
    const ensureResult = await this._boundLocalFileCall(universe, this.ensureLocalFileHandle(universe));
    let fileHandle = this.fileHandles.get(slug);

    if (!fileHandle) {
      const message = ensureResult?.message || 'Local file connection not available. Reconnect the file to continue.';
      const code = ensureResult?.needsPermission ? LOCAL_FILE_ERROR.PERMISSION : LOCAL_FILE_ERROR.MISSING;
      throw createLocalFileError(code, message);
    }

    // Path-handle platforms (Electron, Capacitor) don't need permission checks
    if (ensureResult?.needsPermission && !usesPathHandles()) {
      const message = ensureResult?.message || 'Grant file access permission to resume saving.';

      if (!allowPermissionPrompt) {
        throw createLocalFileError(LOCAL_FILE_ERROR.PERMISSION, message);
      }

      if (typeof fileHandle.requestPermission !== 'function') {
        throw createLocalFileError(LOCAL_FILE_ERROR.PERMISSION, message);
      }

      // A file in the workspace folder: ask for the folder, so this one ask
      // covers every universe there instead of one prompt per universe.
      const viaFolder = await this._askForWorkspaceCovering(universe, fileHandle);
      if (viaFolder) {
        fileHandle = viaFolder.handle;
      } else {
        let permission = 'denied';
        try {
          permission = await requestFileHandlePermission(fileHandle);
        } catch (error) {
          umWarn('[UniverseBackend] Permission request failed for local file:', error);
          throw createLocalFileError(LOCAL_FILE_ERROR.PERMISSION, error?.message || message);
        }

        if (permission !== 'granted') {
          await this.updateLocalFileState(universe, {
            fileHandleStatus: 'permission_needed',
            reconnectMessage: message,
            unavailableReason: message
          });
          throw createLocalFileError(LOCAL_FILE_ERROR.PERMISSION, message);
        }

        await this.updateLocalFileState(universe, {
          fileHandleStatus: 'connected',
          reconnectMessage: null,
          unavailableReason: null,
          hadFileHandle: true,
          lastAccessed: Date.now()
        });

        try {
          await storeFileHandleMetadata(slug, fileHandle, {
            lastAccessed: Date.now()
          });
        } catch (metadataError) {
          umWarn('[UniverseBackend] Failed to persist metadata after permission grant:', metadataError);
        }
      }
    }

    // Electron/Capacitor: fileHandle is a path string, Browser: FileHandle object
    let bytes;
    let statBeforeRead = null;
    try {
      if (usesPathHandles()) {
        // Check if file exists first
        const exists = await fileExists(fileHandle);
        if (!exists) {
          await this.updateLocalFileState(universe, {
            hadFileHandle: false,
            fileHandleStatus: 'needs_reconnect',
            reconnectMessage: 'Local file not found. Reconnect the file to continue.',
            unavailableReason: 'Local file not found. Reconnect the file to continue.'
          });
          throw createLocalFileError(LOCAL_FILE_ERROR.NOT_FOUND, 'Local file not found. Reconnect the file to continue.');
        }
      }

      // Taken before the read: a save from elsewhere landing during the read
      // then shows as a change at the next save (asked about) rather than
      // being taken for what was read (and written over).
      statBeforeRead = await this._boundLocalFileCall(universe, statFile(fileHandle));
      // As bytes: a big universe is more than one string can hold.
      bytes = await this._boundLocalFileCall(universe, readFileBytes(fileHandle));
    } catch (error) {
      if (error?.code === LOCAL_FILE_ERROR.UNRESPONSIVE) throw error;
      const name = String(error?.name || '');
      const message = String(error?.message || '');

      if (name === 'NotAllowedError' || name === 'SecurityError' || message.includes('Permission')) {
        await this.updateLocalFileState(universe, {
          fileHandleStatus: 'permission_needed',
          reconnectMessage: 'Grant file access permission to resume saving.',
          unavailableReason: 'Grant file access permission to resume saving.'
        });
        throw createLocalFileError(LOCAL_FILE_ERROR.PERMISSION, 'Permission denied for local file access.');
      }
      if (name === 'NotFoundError' || message.includes('not found')) {
        await this.updateLocalFileState(universe, {
          hadFileHandle: false,
          fileHandleStatus: 'needs_reconnect',
          reconnectMessage: 'Local file not found. Reconnect the file to continue.',
          unavailableReason: 'Local file not found. Reconnect the file to continue.'
        });
        throw createLocalFileError(LOCAL_FILE_ERROR.NOT_FOUND, 'Local file not found. Reconnect the file to continue.');
      }
      umWarn('[UniverseBackend] Failed to read local file contents:', error);
      this._markLocalFileUnreadable(universe, message || 'read failed');
      throw createLocalFileError(LOCAL_FILE_ERROR.MISSING, 'Failed to read the linked local file.');
    }

    try {
      // A big file is parsed a slice at a time (formats/universeBytes.js);
      // empty or blank comes back null.
      const redstringData = await parseRedstringBytes(bytes);
      // Empty or blank: nothing there to lose.
      if (redstringData === null) {
        this.unreadableLocalFiles?.delete(slug);
        await this._recordLocalFileStamp(slug, fileHandle, bytes, statBeforeRead);
        return null;
      }
      // Format-backup invariant (P0.5/D4): before any import or migration reshapes the
      // data, preserve the original bytes of any older-than-current file. Local files have
      // no other safety net (git keeps history, browser storage keeps revisions; a freshly
      // opened local file does not). Best-effort — must never block the load.
      await this.backupBeforeMigrationIfNeeded(universe, fileHandle, bytes, redstringData);
      const importResult = importFromRedstring(redstringData);
      const { storeState } = importResult;
      try {
        // Update file handle metadata after successful load
        await touchFileHandle(slug, fileHandle);
      } catch (touchError) {
        umWarn('[UniverseBackend] Failed to update file handle metadata after load:', touchError);
      }
      // NO migration write-back — loading is read-only. The migration re-runs
      // in memory on each load (a no-op for current-version files) until the
      // user's next save carries it to disk. `backupBeforeMigrationIfNeeded`
      // above already preserved the original bytes.
      if (importResult.version?.migrated) {
        umLog(`[UniverseBackend] Local file migrated in memory (${importResult.version.imported} → ${importResult.version.current}); it will be written on the next save.`);
      }
      this._tagLocalCopyBase(storeState, this._readFileBaseRecord(slug, bytes?.length));
      this.unreadableLocalFiles?.delete(slug);
      await this._recordLocalFileStamp(slug, fileHandle, bytes, statBeforeRead);
      return storeState;
    } catch (error) {
      umWarn('[UniverseBackend] Failed to parse local file JSON:', error);
      this._markLocalFileUnreadable(universe, error?.message || 'unreadable');
      throw createLocalFileError(LOCAL_FILE_ERROR.UNREADABLE, `Invalid local file format: ${error.message}`);
    }
  }

  /**
   * From a click: when the file lives in the workspace folder and the folder
   * isn't allowed, ask for the folder and open the file through it. Null when
   * the file isn't in the folder or the folder was refused.
   * @private
   */
  async _askForWorkspaceCovering(universe, fileHandle) {
    if (usesPathHandles()) return null;
    const { workspacePathOf, checkWorkspacePermission, requestWorkspacePermission } = await import('./workspaceFolderService.js');
    if (!(await workspacePathOf(fileHandle))) return null;
    if ((await checkWorkspacePermission()) !== 'granted') {
      // Refused once: not asked again from opening a universe this session,
      // or every open would raise two prompts. Allow access can still ask.
      if (this._workspaceAskRefused) return null;
      const state = await requestWorkspacePermission().catch(() => null);
      if (state !== 'granted') {
        this._workspaceAskRefused = true;
        return null;
      }
    }
    return this._openThroughWorkspace(universe, fileHandle, null);
  }

  /** @private The linked file is there but couldn't be read: stop writing to it. */
  /**
   * Wait on one browser call of a local read, for at most LOCAL_FILE_STALL_MS.
   * One the browser never answers fails the read as UNRESPONSIVE and marks the
   * file unreadable, so nothing is written over a file that was never read.
   * Path-handle platforms (Electron, Capacitor) are left as they were.
   * @private
   */
  async _boundLocalFileCall(universe, call) {
    if (usesPathHandles()) return call;
    const STALLED = Symbol('stalled');
    let timer = null;
    try {
      const result = await Promise.race([
        call,
        new Promise((resolve) => { timer = setTimeout(() => resolve(STALLED), LOCAL_FILE_STALL_MS); })
      ]);
      if (result !== STALLED) return result;
    } finally {
      clearTimeout(timer);
    }
    const fileName = universe?.localFile?.fileName
      || universe?.localFile?.displayPath?.split(/[/\\]/).pop()
      || `${universe?.slug}.redstring`;
    umWarn(`[UniverseBackend] The browser did not answer for ${fileName} within ${LOCAL_FILE_STALL_MS}ms; giving up on this read`);
    this._markLocalFileUnreadable(universe, 'browser did not answer');
    throw createLocalFileError(
      LOCAL_FILE_ERROR.UNRESPONSIVE,
      `Your browser didn't open ${fileName}. Nothing has been changed.`
    );
  }

  _markLocalFileUnreadable(universe, reason) {
    if (!universe?.slug) return;
    if (!this.unreadableLocalFiles) this.unreadableLocalFiles = new Map();
    this.unreadableLocalFiles.set(universe.slug, reason);
  }

  /**
   * Why the linked file of `slug` may not be written, or null when it may.
   * @private
   */
  _unreadableLocalFileReason(slug) {
    return this.unreadableLocalFiles?.get(slug) ?? null;
  }

  // ── A linked file saved by something else ─────────────────────────────
  //
  // A file in a synced folder (Dropbox, iCloud Drive) can be saved on another
  // machine while this one has it open, and the next autosave here used to
  // write over that save without a word. Each read and write records the
  // file's size, time and hash; a save first checks the file is still that
  // one. When it isn't, the save is refused and the person chooses which
  // version to keep, the other going to History as a backup. A focused
  // window, and every 30 s while visible, checks too, so a stale canvas is
  // noticed before it is edited.

  /** @private One check-write-stamp at a time per universe. */
  _withLocalFile(slug, op) {
    if (!this._localFileQueues) this._localFileQueues = new Map();
    const prior = this._localFileQueues.get(slug) || Promise.resolve();
    const run = prior.catch(() => {}).then(op);
    this._localFileQueues.set(slug, run);
    run.catch(() => {}).finally(() => {
      if (this._localFileQueues.get(slug) === run) this._localFileQueues.delete(slug);
    });
    return run;
  }

  /**
   * @private Remember the linked file as this device just read or wrote it.
   * `stat` is passed when it was taken before a read; otherwise it is taken now.
   */
  async _recordLocalFileStamp(slug, handle, content, stat = undefined) {
    if (!this.localFileStamps) this.localFileStamps = new Map();
    const now = stat === undefined ? await statFile(handle) : stat;
    const hash = now ? await hashFileBytes(content) : null;
    if (now && hash) this.localFileStamps.set(slug, { size: now.size, mtimeMs: now.mtimeMs, hash });
    else this.localFileStamps.delete(slug);
  }

  /**
   * @private Has something else saved the linked file since this device last
   * read or wrote it? Size and time first, which reads nothing; only when they
   * differ is the file read and hashed, so a touch that left the content alone
   * is not a change. Unknown (no record, a platform that can't say) is no.
   */
  async _localFileChangedElsewhere(slug, handle) {
    const known = this.localFileStamps?.get(slug);
    if (!known || !handle) return false;
    const now = await statFile(handle);
    if (!now) return false;
    if (now.size === known.size && now.mtimeMs === known.mtimeMs) return false;
    let bytes;
    try {
      bytes = await readFileBytes(handle);
    } catch (_) {
      return false;
    }
    const hash = await hashFileBytes(bytes);
    if (!hash) return false;
    if (hash === known.hash) {
      this.localFileStamps.set(slug, { size: now.size, mtimeMs: now.mtimeMs, hash });
      return false;
    }
    return true;
  }

  /** @private The linked file holds a save from elsewhere: stop writing it, and ask. */
  _onLocalFileChangedElsewhere(slug) {
    if (!this.changedLocalFiles) this.changedLocalFiles = new Set();
    if (!this.changedLocalFiles.has(slug)) {
      umWarn(`[UniverseBackend] The linked file of ${slug} was saved elsewhere since this device last read or wrote it; not writing over it.`);
      this.changedLocalFiles.add(slug);
    }
    this._askAboutChangedLocalFile(slug).catch((error) => {
      umWarn('[UniverseBackend] Could not ask about the changed file:', error?.message || error);
    });
  }

  /**
   * @private Which version to keep. Closing the question without choosing
   * leaves the file alone and asks again the next time the window is focused.
   */
  async _askAboutChangedLocalFile(slug) {
    if (!this._askingAboutLocalFile) this._askingAboutLocalFile = new Set();
    if (this._askingAboutLocalFile.has(slug)) return;
    const name = this.getUniverse(slug)?.name || slug;
    if (!hasAppDialogHost()) {
      this.notifyStatus('warning', `"${name}" was saved elsewhere, so it isn't being saved over. Reload to open that version.`);
      return;
    }
    this._askingAboutLocalFile.add(slug);
    try {
      const answer = await askConfirm({
        title: 'Saved Elsewhere',
        message: `"${name}" was saved by something else since Redstring last saved it: another device through a synced folder, or another app.`,
        details: 'The version you don\'t keep goes to History as a backup.',
        confirmLabel: 'Open That Version',
        cancelLabel: 'Keep Mine',
        variant: 'warning',
        dismissed: null,
      });
      if (answer === true) await this._openChangedLocalFile(slug);
      else if (answer === false) await this._keepMineOverChangedLocalFile(slug);
    } finally {
      this._askingAboutLocalFile.delete(slug);
    }
  }

  /** @private Open the version on disk. What was open here goes to History first. */
  async _openChangedLocalFile(slug) {
    const state = slug === this.activeUniverseSlug ? this.storeOperations?.getState?.() : null;
    if (state?.graphs) {
      try {
        await backUpNow(slug, { content: serializeRedstring(exportToRedstring(state)) });
      } catch (error) {
        umWarn('[UniverseBackend] Could not back up the open version before opening the saved one:', error?.message || error);
        this.notifyStatus('warning', `Couldn't keep a backup of what's open, so nothing was replaced. ${error?.message || ''}`.trim());
        return false;
      }
    }
    this.changedLocalFiles?.delete(slug);
    this.localFileStamps?.delete(slug);
    if (slug !== this.activeUniverseSlug) return true;
    return this._reopenActiveFromFile(slug, `Opened the version of "${this.getUniverse(slug)?.name || slug}" saved elsewhere. Yours is in History.`);
  }

  /** @private Keep what is open and save it over the file. The file's version goes to History first. */
  async _keepMineOverChangedLocalFile(slug) {
    const handle = this.fileHandles.get(slug);
    let onDisk = null;
    try {
      onDisk = handle ? await readFileBytes(handle) : null;
    } catch (_) { /* gone or unreadable: nothing of theirs to keep */ }
    if (onDisk && !isBlankBytes(onDisk)) {
      try {
        await backUpNow(slug, { content: onDisk });
      } catch (error) {
        umWarn('[UniverseBackend] Could not back up the version on disk before saving over it:', error?.message || error);
        this.notifyStatus('warning', `Couldn't keep a backup of the version on disk, so it wasn't saved over. ${error?.message || ''}`.trim());
        return false;
      }
    }
    // What is on disk now is known (and kept), so the next save may replace it.
    await this._withLocalFile(slug, () => this._recordLocalFileStamp(slug, handle, onDisk || new Uint8Array()));
    this.changedLocalFiles?.delete(slug);
    this.notifyStatus('info', `Keeping yours. The version saved elsewhere is in History.`);
    if (slug === this.activeUniverseSlug) {
      try {
        await loadGateCoordinator?.flush?.('keep-mine');
      } catch (_) { /* autosave picks it up */ }
    }
    return true;
  }

  /** @private Load the active universe again and put it on the canvas. */
  async _reopenActiveFromFile(slug, message) {
    const universe = this.getUniverse(slug);
    if (!universe) return false;
    // Pending saves hold the state being replaced: they must not land after it.
    try { loadGateCoordinator?.cancelPendingSaves?.(); } catch (_) { /* ignore */ }
    try {
      const storeState = await this.loadUniverseData(universe);
      if (!storeState) return false;
      this.storeOperations?.loadUniverseFromFile?.(storeState);
      this.notifyStatus('info', message);
      return true;
    } catch (error) {
      umWarn('[UniverseBackend] Reopening the file failed:', error?.message || error);
      this.notifyStatus('warning', `Couldn't open the file: ${error?.message || error}`);
      return false;
    }
  }

  /**
   * One check of the active universe's linked file for a save from
   * elsewhere. With nothing unsaved here the file is simply opened again, as
   * an editor reopens a file changed underneath it; otherwise the person chooses.
   */
  async checkLocalFileForChanges() {
    const slug = this.activeUniverseSlug;
    const universe = slug ? this.getUniverse(slug) : null;
    const handle = slug ? this.fileHandles.get(slug) : null;
    if (!universe?.localFile?.enabled || !handle) return { skipped: 'no-file' };
    if (this._isLoadInFlight?.()) return { skipped: 'busy' };
    const coordinator = loadGateCoordinator;
    if (coordinator?.isGlobalDragging || coordinator?.loadInFlight > 0 || coordinator?.isSaving) return { skipped: 'busy' };
    if (this.changedLocalFiles?.has(slug)) {
      await this._askAboutChangedLocalFile(slug);
      return { asked: true };
    }
    const changed = await this._withLocalFile(slug, () => this._localFileChangedElsewhere(slug, handle));
    if (!changed) return { changed: false };
    if (coordinator?.hasUnsavedChanges?.() || this.activeUniverseSlug !== slug) {
      this._onLocalFileChangedElsewhere(slug);
      return { changed: true, asked: true };
    }
    this.localFileStamps?.delete(slug);
    const reopened = await this._reopenActiveFromFile(slug, `Opened "${universe.name || slug}" again: it was saved elsewhere.`);
    return { changed: true, reopened };
  }

  /** Check the linked file on focus, on becoming visible, and every 30 s while visible. */
  _startLocalFileWatch() {
    if (this._localFileWatchStarted || typeof window === 'undefined') return;
    this._localFileWatchStarted = true;
    let last = 0;
    const check = () => {
      const now = Date.now();
      if (now - last < 2000) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      last = now;
      this.checkLocalFileForChanges().catch(() => {});
    };
    this._localFileWatchTimer = setInterval(check, REMOTE_WATCH_INTERVAL_MS);
    window.addEventListener('focus', check);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check();
      });
    }
  }

  /**
   * Load from browser storage
   */
  async loadFromBrowserStorage(universe) {
    try {
      const db = await this.openBrowserDB();
      const tx = db.transaction(['universes'], 'readonly');
      const store = tx.objectStore('universes');
      const req = store.get(universe.browserStorage.key);

      const result = await new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });

      db.close();

      if (!result) return null;

      // Autosave stores the save worker's bytes; older records hold the
      // exported object itself.
      let data = result.data;
      if (data instanceof Uint8Array || data instanceof ArrayBuffer) data = await parseRedstringBytes(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      else if (typeof data === 'string') data = JSON.parse(data);
      const importResult = importFromRedstring(data);
      const { storeState } = importResult;
      // The base this copy grew from, written in the same record as the copy.
      this._tagLocalCopyBase(storeState, typeof result.syncBase === 'string' ? result.syncBase : null);
      if (!result.syncRecord) {
        // Written by an older build, which only mirrored Git into it: never edits of its own.
        try { Object.defineProperty(storeState, '_mirrorOnlyCopy', { value: true, enumerable: false, configurable: true }); } catch (_) { /* non-fatal */ }
      }
      // NO migration write-back — loading is read-only. See loadFromGitDirect.
      if (importResult.version?.migrated) {
        umLog(`[UniverseBackend] Browser-storage data migrated in memory (${importResult.version.imported} → ${importResult.version.current}); it will be written on the next save.`);
      }
      return storeState;
    } catch (error) {
      umError('[UniverseBackend] Browser storage load failed:', error);
      return null;
    }
  }

  /**
   * Create new universe
   */
  async createUniverse(name, options = {}) {
    umLog(`[UniverseBackend] createUniverse called with name: "${name}", options:`, options);

    try {
      if (!this.isInitialized) {
        umLog('[UniverseBackend] Backend not initialized, initializing now...');
        await this.initialize();
        umLog('[UniverseBackend] Backend initialization completed');
      }
    } catch (error) {
      umWarn('[UniverseBackend] Initialization failed, continuing anyway:', error);
    }

    umLog('[UniverseBackend] Creating universe via direct implementation...');

    this._forgetReadOnlyUniverse();

    const slug = this.generateUniqueSlug(name);
    const safeName = (typeof name === 'string' && name.trim().length > 0) ? name : slug;
    const universe = this.safeNormalizeUniverse({
      slug,
      name: safeName,
      sourceOfTruth: options.sourceOfTruth || (this.isGitOnlyMode ? SOURCE_OF_TRUTH.GIT : SOURCE_OF_TRUTH.LOCAL),
      localFile: {
        enabled: options.enableLocal ?? true,
        path: this.generateUniqueFileName(safeName)
      },
      gitRepo: {
        enabled: options.enableGit ?? false,
        linkedRepo: options.linkedRepo || null,
        schemaPath: options.schemaPath || 'schema'
      }
    });

    this.universes.set(slug, universe);
    this.saveToStorage();

    // Capacitor: universe storage is fully app-managed — link the file inside
    // the Universes folder immediately so the user never sees a picker and the
    // first autosave lands in the right place.
    if (isCapacitor() && universe.localFile?.enabled) {
      try {
        await ensureUniversesFolder();
        const handle = universeFileHandle(slug);
        await this.setFileHandle(slug, handle, { suppressNotification: true });
        umLog(`[UniverseBackend] Capacitor: auto-linked managed file for ${slug}: ${handle}`);
      } catch (error) {
        umWarn(`[UniverseBackend] Capacitor: failed to auto-link managed file for ${slug}:`, error);
      }
    }

    umLog('[UniverseBackend] Universe created:', universe.slug);

    // Set as active universe and ensure store is updated
    try {
      umLog('[UniverseBackend] Setting new universe as active...');
      this.activeUniverseSlug = slug;
      this.saveToStorage();

      // Ensure the graph store is properly initialized with empty state
      if (this.storeOperations?.loadUniverseFromFile && !options.loadsOwnState) {
        const emptyState = this.createEmptyState();
        emptyState._universeSlug = slug;
        this.storeOperations.loadUniverseFromFile(emptyState);
        umLog('[UniverseBackend] Graph store initialized with empty state for new active universe');
      }
    } catch (error) {
      umWarn('[UniverseBackend] Failed to activate new universe:', error);
    }

    this.notifyStatus('success', `Created universe: ${name}`);

    // Auto-setup engine if Git is enabled
    if (universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo) {
      umLog('[UniverseBackend] Setting up Git sync engine for new universe...');
      try {
        await this.ensureGitSyncEngine(universe.slug);
      } catch (error) {
        umWarn(`[UniverseBackend] Failed to auto-setup engine for new universe:`, error);
      }
    }

    umLog('[UniverseBackend] createUniverse completed successfully, returning universe');
    return universe;
  }

  /**
   * Delete linked local file for a universe (before deleting the universe entry)
   */
  async deleteLinkedFile(slug) {
    const resolved = this.resolveUniverseEntry(slug);
    if (!resolved) {
      umWarn('[UniverseBackend] deleteLinkedFile: universe not found:', slug);
      return;
    }
    const { key, universe } = resolved;

    // Try to get the file handle (absolute path in Electron). Prefer the live
    // handle; fall back to localFile.path ONLY if it is absolute — a bare
    // filename would resolve against the process CWD and could trash an
    // unrelated file that happens to share the name.
    const fileHandle = this.fileHandles.get(key);
    const localPath = universe.localFile?.path;
    const isAbs = (p) => typeof p === 'string' && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
    const filePath = (typeof fileHandle === 'string' && isAbs(fileHandle)) ? fileHandle
      : (isAbs(localPath) ? localPath : null);

    if (!filePath || typeof filePath !== 'string') {
      umWarn('[UniverseBackend] deleteLinkedFile: no absolute file path available for', key, '— refusing to delete a relative/unknown path');
      return;
    }

    // Electron: use IPC to delete file
    if (typeof window !== 'undefined' && window.electron?.fileSystem?.deleteFile) {
      try {
        await window.electron.fileSystem.deleteFile(filePath);
        umLog(`[UniverseBackend] Deleted linked file: ${filePath}`);
      } catch (err) {
        umWarn(`[UniverseBackend] Failed to delete file ${filePath}:`, err);
        throw err;
      }
    } else {
      umWarn('[UniverseBackend] File deletion not available in this environment (browser)');
    }
  }

  /**
   * Delete universe
   */
  async deleteUniverse(slug) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const resolved = this.resolveUniverseEntry(slug);
    if (!resolved) {
      throw new Error(`Universe not found: ${slug}`);
    }
    const { key, universe } = resolved;

    // Nothing of it is stored, so deleting it is just leaving it, back to where you came from.
    if (universe.readOnly) return this.closeReadOnlyUniverse();

    const isDeletingActive = (this.activeUniverseSlug === key);

    // Remove engine first
    this.removeGitSyncEngine(slug);

    // CRITICAL: Cancel pending saves BEFORE deletion to prevent stale data
    // from being written to the next universe's file during the async switch gap
    if (isDeletingActive) {
      try {
        const { saveCoordinator } = await import('../backend/sync/index.js');
        if (saveCoordinator) {
          saveCoordinator.cancelPendingSaves();
        }
      } catch (e) {
        umWarn('[UniverseBackend] Could not cancel pending saves:', e);
      }
    }

    // Delete from universes
    this.universes.delete(key);
    this.fileHandles.delete(key);

    this.saveToStorage();
    this.notifyStatus('info', `Deleted universe: ${universe.name}`);

    // Clean up browser storage for deleted universe
    if (universe.browserStorage?.key) {
      this.deleteBrowserStorageEntry(universe.browserStorage.key).catch(err => {
        umWarn('[UniverseBackend] Browser storage cleanup failed:', err);
      });
    }

    // If we deleted the active universe, switch to another or create a fresh one
    if (isDeletingActive) {
      if (this.universes.size > 0) {
        const nextSlug = Array.from(this.universes.keys())[0];
        umLog(`[UniverseBackend] Active universe deleted, switching to: ${nextSlug}`);
        await this.switchActiveUniverse(nextSlug, { saveCurrent: false });
      } else {
        umLog('[UniverseBackend] Last universe deleted, creating fresh blank universe');
        await this.createUniverse('Untitled Universe');
      }
    }
  }

  /**
   * Update universe
   */
  async updateUniverse(slug, updates, options = {}) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const { silent = false } = options || {};

    if (!silent) {
      umLog(`[UniverseBackend] Updating universe ${slug}:`, updates);
    }

    const resolved = this.resolveUniverseEntry(slug);
    if (!resolved) {
      throw new Error(`Universe not found: ${slug}`);
    }
    const { key, universe } = resolved;

    const updated = {
      ...universe,
      ...updates,
      lastModified: new Date().toISOString()
    };

    this.universes.set(key, this.safeNormalizeUniverse(updated));
    this.saveToStorage();

    if (!silent) {
      this.notifyStatus('info', `Updated universe: ${universe.name}`);
    }

    const result = updated;

    // Get universe for potential use below
    const updatedUniverse = this.getUniverse(slug);

    // If Git repo was enabled or linked repo was updated, ensure sync engine is set up
    if (updates.gitRepo) {
      if (updatedUniverse?.gitRepo?.enabled && updatedUniverse?.gitRepo?.linkedRepo) {
        umLog(`[UniverseBackend] Git repo updated for ${slug}, ensuring sync engine is set up`);
        setTimeout(() => {
          this.ensureGitSyncEngine(slug).catch(error => {
            umWarn(`[UniverseBackend] Failed to setup engine after repo update:`, error);
            this.notifyStatus('warning', `Git sync setup failed: ${error.message}`);
          });
        }, 100);
      } else if (updates.gitRepo.enabled === false) {
        // Git was disabled, remove the engine
        umLog(`[UniverseBackend] Git disabled for ${slug}, removing sync engine`);
        this.removeGitSyncEngine(slug);
      }
    }

    // If sources were updated, notify about the change
    if (updates.sources) {
      this.notifyStatus('info', `Data sources updated for universe: ${updatedUniverse?.name || slug}`);
    }

    // Signal update to UI components (e.g. SaveStatusDisplay)
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('redstring:universe-updated', {
          detail: { slug, action: 'update' }
        }));
      } catch (_) { }
    }

    return result;
  }

  /**
   * Get authentication status
   */
  getAuthStatus() {
    if (!this.isInitialized) {
      this.initialize();
    }
    // Always read fresh auth status from persistentAuth to avoid stale cache
    const freshStatus = persistentAuth.getAuthStatus();
    this.authStatus = freshStatus;
    return freshStatus;
  }

  /**
   * Re-verify the active universe's file handle and auth state.
   * Called on tab visibility change / window focus to catch state that has
   * gone stale during sleep, idle, or token expiry. Safe to call repeatedly
   * — does no work if init hasn't completed or no active universe.
   *
   * Returns a summary { fileHandleOk, authOk, issues: string[] }.
   */
  async revalidateOnFocus() {
    if (!this.isInitialized) return { fileHandleOk: null, authOk: null, issues: [] };
    if (this._revalidating) return this._revalidating;

    this._revalidating = (async () => {
      const issues = [];
      let fileHandleOk = null;
      let authOk = null;

      try {
        const universe = this.getActiveUniverse();
        if (!universe) return { fileHandleOk, authOk, issues };

        // 1) File handle re-verification (if local file enabled)
        if (universe.localFile?.enabled) {
          const handle = this.fileHandles.get(universe.slug);
          if (handle) {
            try {
              const access = await Promise.race([
                verifyFileHandleAccess(handle),
                new Promise(resolve => setTimeout(() => resolve(null), 2000))
              ]);
              if (access === null) {
                issues.push('File handle check timed out');
                fileHandleOk = false;
              } else if (!access.isValid) {
                fileHandleOk = false;
                if (access.reason === 'permission_denied' || access.needsPermissionPrompt) {
                  issues.push('File access permission lost. Click Reconnect to restore.');
                  await this.updateLocalFileState(universe, {
                    fileHandleStatus: 'permission_needed',
                    reconnectMessage: 'Grant file access permission to resume saving.',
                    unavailableReason: 'Grant file access permission to resume saving.'
                  });
                } else if (access.reason === 'file_missing') {
                  issues.push('Local file moved or deleted. Click Reconnect to relink.');
                  await this.updateLocalFileState(universe, {
                    fileHandleStatus: 'needs_reconnect',
                    hadFileHandle: false,
                    reconnectMessage: 'Local file not found. Reconnect the file to continue.',
                    unavailableReason: 'Local file not found. Reconnect the file to continue.'
                  });
                } else {
                  issues.push(`Local file unavailable (${access.reason || 'unknown'}).`);
                }
              } else {
                fileHandleOk = true;
              }
            } catch (e) {
              umWarn('[UniverseBackend] File handle revalidation failed:', e);
              issues.push('File handle check failed');
              fileHandleOk = false;
            }
          }
        }

        // 2) Auth re-check (if git enabled)
        if (universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo) {
          try {
            const fresh = persistentAuth.getAuthStatus();
            this.authStatus = fresh;
            authOk = !!(fresh?.isAuthenticated || persistentAuth.hasValidTokens?.());
            if (!authOk) {
              issues.push('GitHub session expired. Sign in again to resume sync.');
            }
          } catch (e) {
            umWarn('[UniverseBackend] Auth revalidation failed:', e);
            authOk = false;
            issues.push('Auth check failed');
          }
        }

        if (issues.length > 0) {
          this.notifyStatus('warning', issues.join(' '));
        }

        return { fileHandleOk, authOk, issues };
      } finally {
        this._revalidating = null;
      }
    })();

    return this._revalidating;
  }

  /**
   * Get sync engine status for a universe
   */
  getSyncStatus(universeSlug) {
    const engine = this.gitSyncEngines.get(universeSlug);
    return engine ? engine.getStatus() : null;
  }

  /**
   * Force save for a universe
   */
  async forceSave(universeSlug, storeState, options = {}) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    // Use active universe if no slug provided
    if (!universeSlug) {
      const activeUniverse = this.getActiveUniverse();
      universeSlug = activeUniverse?.slug;
      if (!universeSlug) {
        throw new Error('No active universe to save');
      }
    }

    // Get store state if not provided
    if (!storeState && this.storeOperations?.getState) {
      storeState = this.storeOperations.getState();
    }

    if (!storeState) {
      throw new Error('No store state available for saving');
    }

    umLog(`[UniverseBackend] Force saving universe ${universeSlug}`);

    let universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    if (universe.readOnly) {
      throw new Error('Refusing to save: this universe is read only. Make a copy to keep it.');
    }

    // Identity guard: never write state that belongs to a different universe
    // (e.g. a failed switch left the previous universe's data in the store).
    if (storeState?._universeSlug && storeState._universeSlug !== universeSlug) {
      throw new Error(`Refusing to save: store holds data for "${storeState._universeSlug}" but the target universe is "${universeSlug}". Reload before saving.`);
    }
    // A universe that failed to load must not be overwritten by whatever is
    // in the store — the on-disk content is unknown to us.
    if (storeState?.universeLoadingError) {
      throw new Error(`Refusing to save: this universe failed to load (${storeState.universeLoadingError}). Reload or reconnect to recover.`);
    }
    // A read is still in flight — the store holds pre-load content. Writing it
    // now overwrites the file we're in the middle of reading.
    if (this._isLoadInFlight() && !options.isConflictResolution) {
      throw new Error('Refusing to save: this universe is still loading. Try again once the load finishes.');
    }
    // Don't persist temporary conflict-fallback state while the user is
    // still choosing which slot to keep.
    if (this.pendingConflict?.universeSlug === universeSlug && !options.isConflictResolution) {
      throw new Error('Refusing to save: a storage conflict for this universe is awaiting your decision.');
    }
    if (this.requiresPrimarySelection(universe)) {
      umWarn(`[UniverseBackend] Force save blocked - primary storage not selected for ${universeSlug}`);
      await this.promptForPrimarySelection(universe);
      throw new Error('Select a primary storage before saving changes');
    }

    // Check what storage is enabled (local-first approach)
    let localConfig = universe.localFile || universe.raw?.localFile || {};
    let hasLocalHandle = !!this.fileHandles.get(universeSlug);
    let hasLocalFileEnabled = localConfig?.enabled !== false;
    let hasLocalFile = hasLocalFileEnabled && hasLocalHandle;
    const skipGit = options?.skipGit === true;
    // The store was just read from the linked file (opening or linking one):
    // the file already holds it, so writing it back would only rewrite it.
    const skipLocal = options?.skipLocal === true;
    const hasGitRepo = universe.raw?.gitRepo?.enabled && (universe.raw?.gitRepo?.linkedRepo || universe.gitRepo?.linkedRepo);
    const sourceOfTruth = universe.sourceOfTruth || 'browser';

    umLog(`[UniverseBackend] Save options for ${universeSlug}:`, {
      sourceOfTruth,
      hasLocalFile,
      hasGitRepo,
      localFilePath: universe.raw?.localFile?.path
    });

    if (!skipLocal && hasLocalFileEnabled && !hasLocalHandle && localConfig?.hadFileHandle) {
      umWarn(`[UniverseBackend] Local file handle missing for ${universeSlug}; marking as needs reconnection`);
      try {
        await this.updateUniverse(universeSlug, {
          localFile: {
            ...localConfig,
            hadFileHandle: false,
            fileHandleStatus: 'needs_reconnect',
            unavailableReason: 'Reauthorize file access to continue saving locally.'
          }
        });
        this.notifyStatus('warning', 'Reconnect local file to continue saving changes locally');
      } catch (updateError) {
        umWarn('[UniverseBackend] Failed to mark local file for reconnection:', updateError);
      }
      universe = this.getUniverse(universeSlug) || universe;
      localConfig = universe.localFile || universe.raw?.localFile || {};
      hasLocalHandle = !!this.fileHandles.get(universeSlug);
      hasLocalFileEnabled = localConfig?.enabled !== false;
      hasLocalFile = hasLocalFileEnabled && hasLocalHandle;
    }

    try {
      const results = {
        localFile: null,
        git: null,
        browser: null
      };
      let hasAnySuccess = false;

      // Save to local file if enabled and has handle
      if (skipLocal) {
        umLog('[UniverseBackend] Local file already holds this state; not rewriting it');
      } else if (hasLocalFile && !!this.fileHandles.get(universeSlug)) {
        umLog(`[UniverseBackend] Saving to local file`);
        try {
          const result = await this.saveToLinkedLocalFile(universeSlug, storeState);
          // A guard can refuse without throwing ({ skipped, reason }); that is
          // not a save, and reporting it as one is how Save Now said "Saved"
          // over a file it never wrote.
          if (result?.skipped || result?.blocked) {
            throw new Error(`save refused (${result.reason || 'guard'})`);
          }
          results.localFile = { success: true, fileName: result.fileName };
          hasAnySuccess = true;
          umLog(`[UniverseBackend] ✓ Local file saved: ${result.fileName}`);
        } catch (error) {
          umWarn(`[UniverseBackend] ✗ Local file save failed:`, error);
          results.localFile = { success: false, error: error.message };
        }
      } else if (hasLocalFileEnabled) {
        results.localFile = {
          success: false,
          error: 'file_handle_missing'
        };
      }

      // Save to Git if enabled (regardless of source of truth)
      if (hasGitRepo && !skipGit) {
        umLog(`[UniverseBackend] Saving to Git repository`);

        // Track operation start for Git
        this.trackGitOperationStart(universeSlug, 'force-save', {
          isConnected: !!this.authStatus?.isAuthenticated,
          hasUnsavedChanges: true
        });

        try {
          let engine = this.gitSyncEngines.get(universeSlug);
          if (!engine) {
            umLog(`[UniverseBackend] Creating Git engine for ${universeSlug}`);
            engine = await this.ensureGitSyncEngine(universeSlug);
          }

          if (engine) {
            // "Save Now" is a user action, but it is not a statement of
            // intent to CLEAR. It used to pass allowEmpty, which waived the
            // node-count floor — so a Save Now during a bad load could push
            // an empty universe. The local leg of this same function has
            // never passed allowEmpty. An explicit clear belongs in its own
            // flow, where the user is told what is about to be deleted.
            const result = await engine.forceCommit(storeState);

            // Track successful completion
            this.trackGitOperationComplete(universeSlug, 'force-save', true, {
              commitHash: result?.commitHash,
              bytesWritten: result?.bytesWritten,
              fileName: `universes/${engine.universeFolder}/${engine.fileBaseName}.redstring`
            });

            results.git = { success: true, commitHash: result?.commitHash };
            hasAnySuccess = true;
            umLog(`[UniverseBackend] ✓ Git saved: ${result?.commitHash}`);
          }
        } catch (error) {
          umWarn(`[UniverseBackend] ✗ Git save failed:`, error);
          this.trackGitOperationComplete(universeSlug, 'force-save', false, {
            error: error.message
          });
          results.git = { success: false, error: error.message };
        }
      } else if (hasGitRepo && skipGit) {
        umLog('[UniverseBackend] Skipping Git save (skipGit flag set)');
      }

      // Always save to browser storage as backup/cache (skip local/git to avoid duplicate writes)
      umLog(`[UniverseBackend] Saving to browser storage`);
      try {
        await this.saveActiveUniverse(storeState, { skipLocal: true, skipGit: true });
        results.browser = { success: true };
        hasAnySuccess = true;
        umLog(`[UniverseBackend] ✓ Browser storage saved`);
      } catch (error) {
        umWarn(`[UniverseBackend] ✗ Browser storage save failed:`, error);
        results.browser = { success: false, error: error.message };
      }

      // Build success message
      const savedTo = [];
      if (results.localFile?.success) savedTo.push(`local file (${results.localFile.fileName})`);
      if (results.git?.success) savedTo.push('Git repository');
      if (results.browser?.success && savedTo.length === 0) savedTo.push('browser storage');

      if (hasAnySuccess) {
        try {
          await this.syncSecondaryStorage(universe, storeState, {
            source: sourceOfTruth,
            throttleMs: 0
          });
        } catch (syncError) {
          umWarn('[UniverseBackend] Secondary sync after save failed:', syncError);
        }

        try {
          await this._persistPostSaveTelemetry(universeSlug, storeState);
        } catch (metaError) {
          umWarn('[UniverseBackend] Failed to update post-save telemetry:', metaError);
        }

        // Tell autosave. It keeps its own record of what is unsaved, and a
        // write made here never reached it (see markSavedExternally).
        const localDurable = results.localFile === null || results.localFile?.success;
        if (localDurable && universeSlug === this.activeUniverseSlug) {
          try {
            const { saveCoordinator } = await import('../backend/sync/index.js');
            saveCoordinator?.markSavedExternally?.(storeState);
          } catch (coordError) {
            umWarn('[UniverseBackend] Could not update autosave after a forced save:', coordError);
          }
        }

        const message = savedTo.length > 0
          ? `Saved to ${savedTo.join(' and ')}`
          : 'Saved successfully';
        this.notifyStatus('success', message);
        return {
          success: true,
          savedTo: results,
          sourceOfTruth // For reference on which one is authoritative
        };
      } else {
        throw new Error('All save methods failed');
      }

    } catch (error) {
      umError(`[UniverseBackend] All save methods failed for ${universeSlug}:`, error);
      this.notifyStatus('error', `Save failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Reload universe from its source of truth
   */
  async reloadUniverse(universeSlug) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    umLog(`[UniverseBackend] Reloading universe: ${universeSlug}`);

    // CRITICAL: Cancel any pending background loads to prevent overwriting
    this.pendingBackgroundLoadId = null;

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    // Determine the source of truth
    const sourceOfTruth = universe.sourceOfTruth || 'browser';
    umLog(`[UniverseBackend] Reloading from source of truth: ${sourceOfTruth}`);

    // Snapshot the store BEFORE the await. The load-from-repo flow can take
    // multiple seconds; during that window the canvas is interactive and the
    // user can add nodes. Without this snapshot, the load completes and
    // clobbers everything they typed in the meantime. We compare counts again
    // before applying — if the user grew the store while we were fetching,
    // their edits win and we discard the load. Same contract as the
    // background-load guard at ~line 1348.
    let preloadSnapshot = { nodes: 0, graphs: 0 };
    try {
      const preState = this.storeOperations?.getState?.();
      preloadSnapshot = this._countStoreItems(preState);
    } catch { /* if snapshot fails, the guard below still has the empty baseline */ }

    try {
      // Use loadUniverseData method which handles all sources
      const data = await this.loadUniverseData(universe);

      if (data) {
        umLog(`[UniverseBackend] Loading universe data into store:`, {
          nodeCount: data.nodePrototypes ? (data.nodePrototypes instanceof Map ? data.nodePrototypes.size : Object.keys(data.nodePrototypes).length) : 0,
          graphCount: data.graphs ? (data.graphs instanceof Map ? data.graphs.size : Object.keys(data.graphs).length) : 0
        });

        // Race guard: did the user edit while we were fetching? If the store
        // has more data now than when we started, they did — preserve their
        // edits and discard the loaded data. They can manually reload from
        // the panel if they actually wanted the repo data.
        try {
          const postState = this.storeOperations?.getState?.();
          const postCounts = this._countStoreItems(postState);
          const userGrew = postCounts.nodes > preloadSnapshot.nodes
            || postCounts.graphs > preloadSnapshot.graphs;
          if (userGrew) {
            umWarn(`[UniverseBackend] Discarding repo load: user edited during fetch (snapshot ${preloadSnapshot.nodes}n/${preloadSnapshot.graphs}g → ${postCounts.nodes}n/${postCounts.graphs}g).`);
            this.notifyStatus('info', 'Kept your edits. Repository load discarded.');
            return { success: false, source: sourceOfTruth, discardedDueToEdits: true };
          }
        } catch { /* on guard failure, fall through to load (preserving old behavior) */ }

        if (this.storeOperations?.loadUniverseFromFile) {
          // Prefer the same pathway used on universe switch
          this.storeOperations.loadUniverseFromFile(data);
        } else if (this.storeOperations?.loadState) {
          await this.storeOperations.loadState(data);
        } else {
          throw new Error('Store operations not available');
        }

        umLog(`[UniverseBackend] Universe reloaded successfully from ${sourceOfTruth}`);
        this.notifyStatus('success', `Universe reloaded from ${sourceOfTruth}`);
        return { success: true, source: sourceOfTruth };
      } else {
        umWarn(`[UniverseBackend] No data found`);
        return { success: false, source: sourceOfTruth };
      }
    } catch (error) {
      umError(`[UniverseBackend] Failed to reload universe:`, error);
      this.notifyStatus('error', `Failed to reload universe: ${error.message}`);
      throw error;
    }
  }

  // Shared store-item counter used by reload + background-load guards. Mirrors
  // the inline counters they used to do independently, with the same "is this
  // user-meaningful data?" semantics: prototypes are counted as-is, graphs
  // get the >1 baseline (the implicit default graph).
  _countStoreItems(state) {
    let nodes = 0;
    let graphs = 0;
    try {
      if (state?.nodePrototypes) {
        nodes = state.nodePrototypes instanceof Map
          ? state.nodePrototypes.size
          : Object.keys(state.nodePrototypes || {}).length;
      }
      if (state?.graphs) {
        graphs = state.graphs instanceof Map
          ? state.graphs.size
          : Object.keys(state.graphs || {}).length;
      }
    } catch { /* fall through to zeros */ }
    return { nodes, graphs };
  }

  /**
   * Download universe as local .redstring file
   */
  async downloadLocalFile(universeSlug, storeState = null) {
    umLog(`[UniverseBackend] Downloading local file for universe: ${universeSlug}`);

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    // Read this universe's OWN file when no state was handed in.
    //
    // This used to fall back to `useGraphStore.getState()` — the ACTIVE
    // universe — while still naming the file after `universe` below. Called for
    // any universe other than the one on screen, it wrote a correctly-named
    // file full of the wrong work and reported success. `downloadGitUniverse`
    // immediately below has always read its own source; this now does the same.
    if (!storeState) {
      storeState = await this.loadFromLocalFile(universe);
    }
    if (!storeState) {
      throw new Error(`Could not read the local file for ${universe.name || universeSlug}`);
    }

    const fileName = `${universe.name || universeSlug}.redstring`;

    try {
      downloadRedstringFile(storeState, fileName);
      this.notifyStatus('success', `Downloaded ${fileName}`);
      return { success: true, fileName };
    } catch (error) {
      umError(`[UniverseBackend] Failed to download ${fileName}:`, error);
      this.notifyStatus('error', `Download failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Download universe data directly from linked Git repository
   */
  async downloadGitUniverse(universeSlug) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    if (!universe.gitRepo?.enabled || !universe.gitRepo?.linkedRepo) {
      throw new Error('No linked Git repository available for this universe');
    }

    const fileName = universe.gitRepo?.universeFile || `${universeSlug}.redstring`;
    let storeState = null;

    try {
      storeState = await this.loadFromGitDirect(universe);
    } catch (error) {
      umWarn('[UniverseBackend] Direct Git download failed, attempting via sync engine:', error);
    }

    if (!storeState) {
      try {
        await this.ensureGitSyncEngine(universeSlug);
        storeState = await this.loadFromGit(universe);
      } catch (error) {
        umError('[UniverseBackend] Unable to load universe from Git sync engine:', error);
        throw new Error(`Failed to load data from Git repository: ${error.message}`);
      }
    }

    if (!storeState) {
      throw new Error('Git repository did not return any universe data');
    }

    try {
      downloadRedstringFile(storeState, fileName);
      this.notifyStatus('success', `Downloaded ${fileName} from Git`);
      return { success: true, fileName };
    } catch (error) {
      umError(`[UniverseBackend] Failed to download ${fileName} from Git:`, error);
      this.notifyStatus('error', `Download failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Prompt user to select a file handle and store it (pick or saveAs)
   */
  async setupLocalFileHandle(universeSlug, options = {}) {
    const mode = options?.mode === 'saveAs' ? 'saveAs' : 'pick';
    const universe = this.getUniverse(universeSlug);

    // Get metadata to suggest the last known file name
    const metadata = await getFileHandleMetadata(universeSlug);
    const suggestedName = options?.suggestedName || metadata?.fileName || universe?.localFile?.path || `${universe?.name || universeSlug}.redstring`;

    let handle;
    if (mode === 'pick') {
      handle = await pickFile({
        types: [{ description: 'Redstring Files', accept: { 'application/json': ['.redstring'] } }],
        multiple: false
      });
    } else {
      handle = await pickSaveLocation({
        suggestedName,
        types: [{ description: 'Redstring Files', accept: { 'application/json': ['.redstring'] } }]
      });
    }
    return this.setFileHandle(universeSlug, handle);
  }

  /**
   * Request permission for an existing local file handle without relinking
   */
  async requestLocalFilePermission(universeSlug) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    let handle = this.fileHandles.get(universeSlug);
    if (!handle) {
      const restore = await attemptRestoreFileHandle(universeSlug);
      if (restore?.success && restore.handle) {
        handle = restore.handle;
        this.fileHandles.set(universeSlug, handle);
      }
    }

    if (!handle) {
      throw new Error('No linked local file handle found. Reconnect the file to continue.');
    }

    let permission = await checkFileHandlePermission(handle);
    if (permission !== 'granted') {
      permission = await requestFileHandlePermission(handle);
    }

    if (permission !== 'granted') {
      throw new Error('File access permission was denied.');
    }

    try {
      await handle.getFile();
    } catch (error) {
      const name = String(error?.name || '');
      if (name === 'NotFoundError') {
        throw new Error('The linked file could not be found. Reconnect the file to continue.');
      }
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new Error('Permission was not granted for the linked file.');
      }
      throw error;
    }

    const metadata = await getFileHandleMetadata(universeSlug);
    try {
      await storeFileHandleMetadata(universeSlug, handle, {
        ...(metadata || {}),
        lastAccessed: Date.now()
      });
    } catch (error) {
      umWarn('[UniverseBackend] Failed to update file handle metadata after permission grant:', error);
    }

    const universe = this.getUniverse(universeSlug);
    if (universe) {
      await this.ensureLocalFileHandle(universe);
    }

    // Proactively reload universe data now that permission is granted
    try {
      if (universe) {
        const storeState = await this.loadUniverseData(universe);
        if (storeState && this.storeOperations?.loadUniverseFromFile) {
          this.storeOperations.loadUniverseFromFile(storeState);
        } else {
          // Ensure UI becomes interactive even if no data is returned
          this.storeOperations?.setUniverseLoaded(true, true);
        }
      } else {
        this.storeOperations?.setUniverseLoaded(true, true);
      }
      // Signal success to user and any listeners
      this.notifyStatus('success', 'Local file access restored. Universe loaded.');
      if (typeof window !== 'undefined') {
        try {
          window.dispatchEvent(new CustomEvent('redstring:universe-reloaded', { detail: { source: 'local-permission' } }));
        } catch (_) { }
      }
    } catch (error) {
      // Do not block UI; mark as loaded with file present and surface message
      umWarn('[UniverseBackend] Reload after permission grant failed:', error);
      this.storeOperations?.setUniverseLoaded(true, true);
      this.notifyStatus('warning', `File access restored, but load failed: ${error.message}`);
    }

    return { granted: true };
  }

  /**
   * Whether this universe's last save held things the user made, which is
   * what the empty-state guards protect: writing an empty universe over a file
   * that has content.
   *
   * "Has it ever been saved" was the old test, and it is true of a universe
   * made a moment ago in onboarding, whose first write is an empty file. Its
   * next empty autosave was then refused as if it would wipe something, and
   * the indicator read "Not saved" before the user had done anything. The
   * last write's own count answers the real question. Universes saved before
   * the count was recorded have none, and stay protected.
   *
   * @param {Object|null} universe
   * @returns {boolean}
   */
  _hasSavedContent(universe) {
    const hasPriorSave = !!(universe?.metadata?.lastSaved || universe?.metadata?.lastSync);
    if (!hasPriorSave) return false;
    const lastCount = universe?.localFile?.lastSavedUserNodes;
    return typeof lastCount === 'number' ? lastCount > 0 : true;
  }

  /**
   * Save current universe store state to the previously linked file handle
  */
  async saveToLinkedLocalFile(universeSlug, storeState = null, options = {}) {
    const {
      suppressNotification = false,
      allowEmpty = false,
      isConflictResolution = false,
      serializedData = null
    } = options || {};

    // 1. Prepare data first (needed for potential file creation)
    if (!storeState && this.storeOperations?.getState) {
      storeState = this.storeOperations.getState();
    }
    if (!storeState) {
      throw new Error('No store state available to save');
    }

    // Never write the local file while a slot conflict for this universe is
    // awaiting the user's decision — the store may hold the OTHER slot's
    // content, and this write would destroy the local side of the divergence
    // the dialog is asking about. Conflict resolution itself opts in.
    if (this.pendingConflict?.universeSlug === universeSlug && !isConflictResolution) {
      umWarn(`[UniverseBackend] saveToLinkedLocalFile blocked for ${universeSlug}: slot conflict pending`);
      return { skipped: true, reason: 'conflict-pending' };
    }

    // The file couldn't be read, so what it holds is unknown and may be newer
    // than this state (a sync still arriving, a newer Redstring's format).
    if (this._unreadableLocalFileReason(universeSlug) !== null) {
      umWarn(`[UniverseBackend] saveToLinkedLocalFile blocked for ${universeSlug}: the file could not be read (${this._unreadableLocalFileReason(universeSlug)})`);
      return { blocked: true, reason: 'the local file could not be read' };
    }

    // Something else saved the file and the person hasn't said which version
    // to keep (_askAboutChangedLocalFile).
    if (this.changedLocalFiles?.has(universeSlug)) {
      return { blocked: true, reason: 'the file was saved elsewhere' };
    }

    // Identity guard at the byte-exit point: state stamped for a different
    // universe must never reach this universe's file.
    if (storeState?._universeSlug && storeState._universeSlug !== universeSlug) {
      umWarn(`[UniverseBackend] saveToLinkedLocalFile blocked: state belongs to "${storeState._universeSlug}", target is "${universeSlug}"`);
      return { skipped: true, reason: 'stale-universe-state' };
    }

    // Central empty-state guard. Every path that writes the local universe
    // file funnels through here (autosave adapter, saveActiveUniverseInternal,
    // secondary sync, forceSave, migration). Without this, only the adapter
    // is guarded — direct callers can still wipe the file when an empty
    // store state arrives during the post-swap / post-refresh handoff.
    // Callers that legitimately need to write empty (e.g. a brand-new
    // universe being created) can pass options.allowEmpty=true.
    if (!allowEmpty) {
      const guardUniverse = this.getUniverse(universeSlug);
      if (this._hasSavedContent(guardUniverse)) {
        const counts = this.analyzeStoreData(storeState);
        if (counts.userNodeCount === 0) {
          umWarn(`[UniverseBackend] saveToLinkedLocalFile blocked for ${universeSlug}: state has 0 nodes but universe has prior saves (lastSaved=${guardUniverse?.metadata?.lastSaved}). On-disk file preserved.`);
          this.notifyStatus('warning', 'Save blocked: this universe has no things but the saved file does. Reload to recover it. Emptying a universe completely is not supported yet.');
          return { skipped: true, reason: 'empty-state-with-prior-saves' };
        }
      }
    }

    // Autosave hands over the worker's file for this exact state, as bytes
    // (the coordinator drops it when the state has moved on); everything else
    // serializes here, a piece at a time, never as one string
    // (formats/universeBytes.js). Text from an older caller still works.
    const fileContent = isUsableSerializedFile(serializedData)
      ? serializedData
      : serializeRedstring(exportToRedstring(storeState));

    // 2. Get file handle
    let handle = this.fileHandles.get(universeSlug);

    if (handle) {
      umLog(`[FileHandles] ✓ Found existing file handle for ${universeSlug}: ${typeof handle === 'string' ? handle : handle?.name || 'FileHandle'}`);
    } else {
      umLog(`[FileHandles] 🔍 No file handle in registry for ${universeSlug}, attempting to locate/create...`);
    }

    // Capacitor fallback: the managed Universes folder holds one file per
    // universe at a deterministic path, so there is nothing to search for and
    // no ambiguity to guard against — resolve it (creating on first write).
    if (!handle && isCapacitor()) {
      try {
        await ensureUniversesFolder();
        const universe = this.getUniverse(universeSlug);
        handle = universeFileHandle(
          universe?.localFile?.fileName ||
          universe?.localFile?.displayPath?.split('/').pop() ||
          universeSlug
        );
        this.fileHandles.set(universeSlug, handle);
        umLog(`[FileHandles] ✓ Capacitor managed handle for ${universeSlug}: ${handle}`);
      } catch (capError) {
        umWarn(`[FileHandles] ⚠ Capacitor handle resolution failed: ${capError.message}`);
      }
    }

    // Fallback: try workspace folder if no individual handle
    if (!handle) {
      const universe = this.getUniverse(universeSlug);
      const fileName = universe?.localFile?.fileName ||
        universe?.localFile?.path?.split(/[/\\]/).pop() ||
        universe?.localFile?.displayPath?.split(/[/\\]/).pop() ||
        `${universeSlug}.redstring`;

      umLog(`[FileHandles] Attempting workspace lookup for: ${fileName}`);

      try {
        const { getFileFromWorkspace, createFileInWorkspace } = await import('./workspaceFolderService.js');

        // Try getting existing file first
        handle = await getFileFromWorkspace(fileName);

        if (handle) {
          // ADOPTION GUARD. A name match is NOT an identity match: two
          // universes can share a filename, and a deleted universe's file can
          // linger in the workspace. Writing to the wrong file destroys it.
          // Verify before adopting:
          //  - a file stamped with a DIFFERENT universeSlug is never adopted;
          //  - a universe with no prior saves (fresh/empty) never adopts a
          //    non-empty existing file — that combination is exactly the
          //    "new empty universe overwrites old data file" wipe.
          try {
            const existingBytes = await readFileBytes(handle);
            if (existingBytes && !isBlankBytes(existingBytes)) {
              let fileSlug = null;
              try { fileSlug = (await parseRedstringBytes(existingBytes))?.metadata?.universeSlug || null; } catch { /* unparseable — treated below */ }
              const hasPriorSaveForAdoption = !!(universe?.metadata?.lastSaved || universe?.metadata?.lastSync || universe?.localFile?.lastSaved);
              if (fileSlug && fileSlug !== universeSlug) {
                umWarn(`[FileHandles] ✗ Refusing to adopt workspace file "${fileName}": it belongs to universe "${fileSlug}", not "${universeSlug}"`);
                handle = null;
              } else if (!fileSlug && !hasPriorSaveForAdoption) {
                umWarn(`[FileHandles] ✗ Refusing to adopt non-empty workspace file "${fileName}" for a universe with no prior saves — it may belong to another universe`);
                handle = null;
              }
            }
          } catch (verifyError) {
            umWarn(`[FileHandles] ✗ Could not verify workspace file identity, refusing adoption: ${verifyError.message}`);
            handle = null;
          }
          if (handle) {
            umLog(`[FileHandles] ✓ Adopted existing workspace file: ${fileName}`);
          }
        } else if (universe?.localFile?.hadFileHandle) {
          // The universe HAS a real file somewhere but we lost the handle and
          // it isn't in the workspace. Creating a NEW file here would silently
          // fork the universe — the user's real file stops updating while
          // saves divert to a file they don't know exists. Surface reconnect
          // instead.
          umWarn(`[FileHandles] ✗ Not creating "${fileName}" in workspace: universe previously had a file elsewhere. Reconnect required.`);
          await this.updateUniverse(universeSlug, {
            localFile: {
              ...universe.localFile,
              fileHandleStatus: 'needs_reconnect',
              reconnectMessage: 'The linked file could not be found. Reconnect it to resume saving.',
              unavailableReason: 'Linked file not found. Reconnect to resume automatic saves.'
            }
          });
        } else {
          umLog(`[FileHandles] Creating file in workspace: ${fileName}`);
          // Use overwrite: false to prevent clobbering if our previous check failed falsely
          handle = await createFileInWorkspace(fileName, fileContent, { overwrite: false });
          // createFileInWorkspace already wrote the content
          umLog(`[FileHandles] ✓ Created file in workspace: ${fileName}`);
        }

        if (handle) {
          this.fileHandles.set(universeSlug, handle);
          umLog(`[FileHandles] ✓ Registered file handle for ${universeSlug}`);
        }
      } catch (wsError) {
        umWarn(`[FileHandles] ⚠ Workspace folder fallback failed: ${wsError.message}`);
      }
    }

    if (!handle) {
      umError(`[FileHandles] ✗ No linked local file found or created for ${universeSlug}`);
      throw new Error('No linked local file. Pick a file first.');
    }

    // Get filename for display/storage
    const fileName = usesPathHandles() ?
      (typeof handle === 'string' ? handle.split(/[/\\]/).pop() : 'unknown') :
      (handle?.name || 'unknown');

    const isPermissionError = (error) => {
      if (!error) return false;
      const name = String(error.name || '');
      const message = String(error.message || '').toLowerCase();
      return name === 'NotAllowedError' ||
        name === 'SecurityError' ||
        message.includes('permission') ||
        message.includes('denied');
    };

    // Last-resort guard, and the only one that reads the thing it is about to
    // destroy. `_hasSavedContent` above is device-local bookkeeping and reads
    // clean on a machine that never saved this universe; the file on disk
    // cannot lie. Runs only when the outgoing state is empty, so normal saves
    // pay nothing.
    if (!allowEmpty && isEffectivelyEmpty(storeState)) {
      const verdict = await checkDestinationBeforeEmptyWrite({
        readDestination: () => readFileBytes(handle),
        label: fileName
      });
      if (!verdict.safe) {
        umWarn(`[UniverseBackend] saveToLinkedLocalFile blocked for ${universeSlug}: outgoing state is empty and ${fileName} — ${verdict.reason}`);
        this.notifyStatus('warning', 'Save blocked: the file on disk holds things this universe does not. Reload to recover them. Emptying a universe completely is not supported yet.');
        return { skipped: true, reason: `empty-write-${verdict.reason}` };
      }
    }

    let savedElsewhere = false;
    try {
      // Written only if the file is still as this device left it.
      savedElsewhere = await this._withLocalFile(universeSlug, async () => {
        if (await this._localFileChangedElsewhere(universeSlug, handle)) return true;
        await writeFile(handle, fileContent);
        await this._recordLocalFileStamp(universeSlug, handle, fileContent);
        return false;
      });
      if (savedElsewhere) {
        this._onLocalFileChangedElsewhere(universeSlug);
        return { blocked: true, reason: 'the file was saved elsewhere' };
      }

      // A backup, if one is due (universeBackups.js). Not awaited: it never
      // holds up a save, and a backup that fails is only logged. Electron
      // copies the file just written; elsewhere the bytes are kept.
      const electronPath = isElectron() && typeof handle === 'string' ? handle : null;
      noteUniverseSaved(universeSlug, electronPath ? { filePath: electronPath } : { content: fileContent });

      // Update last accessed time in persistence
      try {
        await touchFileHandle(universeSlug, handle);
      } catch (error) {
        umWarn('[UniverseBackend] Failed to touch file handle after save:', error);
      }
    } catch (error) {
      if (isPermissionError(error)) {
        umWarn('[UniverseBackend] Local file permission denied during save, flagging reconnect requirement');
        const universe = this.getUniverse(universeSlug);
        if (universe) {
          await this.updateUniverse(universeSlug, {
            localFile: {
              ...universe.localFile,
              hadFileHandle: true,
              fileHandleStatus: 'permission_needed',
              reconnectMessage: 'Permission denied. Grant access to continue saving.',
              unavailableReason: 'Permission denied. Allow access to resume automatic saves.'
            }
          });
        }
        this.notifyStatus('warning', 'Reauthorize local file access to continue saving this universe');
      }

      throw error;
    }

    const universe = this.getUniverse(universeSlug);
    if (universe) {
      await this.updateUniverse(universeSlug, {
        localFile: {
          ...universe.localFile,
          hadFileHandle: true,
          lastFilePath: usesPathHandles() ? handle : fileName,
          lastSaved: new Date().toISOString(),
          lastSavedUserNodes: this.analyzeStoreData(storeState).userNodeCount,
          fileHandleStatus: 'connected',
          unavailableReason: null
        }
      });
    }

    this._writeFileBaseRecord(universeSlug, storeState, fileContent);

    if (!suppressNotification) {
      this.notifyStatus('success', `Saved to ${fileName}`);
    } else {
      umLog('[UniverseBackend] Local file save completed without user notification');
    }
    return { success: true, fileName };
  }



  /**
   * Link local file to universe (for future saves/loads)
   */
  async linkLocalFileToUniverse(universeSlug, filePath, options = {}) {
    umLog(`[UniverseBackend] Linking local file to universe ${universeSlug}: ${filePath}`);

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    // Update universe with local file configuration (preserving existing localFile properties)
    const hasActiveGitLink = !!(universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo);
    const shouldPromoteLocal = !hasActiveGitLink && universe.sourceOfTruth !== SOURCE_OF_TRUTH.LOCAL && universe.sourceOfTruth !== SOURCE_OF_TRUTH.CLOUD;
    const displayPath = options.displayPath || universe.localFile?.displayPath || filePath;

    await this.updateUniverse(universeSlug, {
      localFile: {
        ...universe.localFile, // Preserve existing properties like hadFileHandle
        enabled: true,
        path: filePath,
        displayPath,
        lastFilePath: filePath,
        lastSaved: universe.localFile?.lastSaved || null
      },
      ...(shouldPromoteLocal ? { sourceOfTruth: SOURCE_OF_TRUTH.LOCAL } : {})
    });

    this.notifyStatus('success', `Linked local file to ${universe.name || universeSlug}`);
    return { success: true, filePath };
  }

  /**
   * Remove linked local file from a universe
   */
  async removeLocalFileLink(universeSlug) {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    this.fileHandles.delete(universeSlug);

    try {
      await removeFileHandleMetadata(universeSlug);
      umLog(`[UniverseBackend] Removed file handle metadata for ${universeSlug}`);
    } catch (error) {
      umWarn(`[UniverseBackend] Failed to remove file handle metadata:`, error);
    }

    const updates = {
      localFile: {
        ...universe.localFile,
        enabled: false,
        hadFileHandle: false,
        displayPath: null,
        lastFilePath: null,
        lastSaved: null,
        fileHandleStatus: 'disconnected',
        unavailableReason: 'Local file unlinked'
      }
    };

    if (universe.sourceOfTruth === SOURCE_OF_TRUTH.LOCAL) {
      if (universe.gitRepo?.enabled && universe.gitRepo?.linkedRepo) {
        updates.sourceOfTruth = SOURCE_OF_TRUTH.GIT;
      } else {
        updates.sourceOfTruth = SOURCE_OF_TRUTH.BROWSER;
      }
    }

    await this.updateUniverse(universeSlug, updates);
    this.saveToStorage();
    this.notifyStatus('info', `Unlinked local file from ${universe.name || universeSlug}`);
    return { success: true };
  }

  /**
   * After the person unlinks a universe's file: if the loading screen (or its
   * error) is still waiting on that universe, load it from what is left. The
   * wait was on the read of the file just unlinked, which may never finish.
   * A universe already open is left alone, since its canvas may hold edits a
   * reload would replace. Called by the Unlink action only; swapping the file
   * loads the new one itself.
   */
  async loadAfterUnlinkingFile(universeSlug) {
    const storeState = this.storeOperations?.getState?.();
    const waiting = storeState?.isUniverseLoading || !!storeState?.universeLoadingError;
    if (universeSlug !== this.activeUniverseSlug || !waiting) return false;
    try {
      return await this.retryActiveUniverseLoad();
    } catch (error) {
      umWarn('[UniverseBackend] Loading after unlinking the file failed:', error?.message || error);
      this.storeOperations?.setUniverseError?.(error?.message || `Could not load ${universeSlug}.`);
      return false;
    }
  }

  /**
   * Open a .redstring document handed to the app from outside (iOS "Open in
   * Redstring" from Files, Mail, AirDrop) as a NEW universe.
   *
   * Never replaces an existing universe: the name comes from the file, the
   * slug is made unique, and the content goes through the ordinary import
   * (`validateFormatVersion` + `importFromRedstring`, which sanitizes). An
   * import that yields nothing the user made is refused rather than saved as
   * an empty universe.
   *
   * @param {string} text - File contents.
   * @param {string} fileName - Display name, e.g. "Ideas.redstring".
   * @returns {Promise<{ slug: string, nodeCount: number }>}
   */
  async importUniverseFromText(text, fileName) {
    await this.initialize();

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`${fileName} is not a valid .redstring file: ${error.message}`);
    }
    const validation = validateFormatVersion(parsed);
    if (!validation.valid) {
      throw new Error(validation.tooNew
        ? `${fileName} was made with a newer version of Redstring (${validation.version}). Update the app to open it.`
        : (validation.error || `${fileName} is not a format this version can open.`));
    }

    const importResult = importFromRedstring(parsed);
    const storeState = importResult?.storeState;
    if (importResult?.errors?.length) {
      umWarn(`[UniverseBackend] Import of ${fileName} reported errors:`, importResult.errors);
    }
    const nodeCount = storeState?.nodePrototypes instanceof Map
      ? storeState.nodePrototypes.size
      : Object.keys(storeState?.nodePrototypes || {}).length;
    const graphCount = storeState?.graphs instanceof Map
      ? storeState.graphs.size
      : Object.keys(storeState?.graphs || {}).length;
    if (!storeState || (nodeCount === 0 && graphCount === 0)) {
      throw new Error(`${fileName} contains no things or webs, so nothing was opened.`);
    }
    if (!this.storeOperations?.loadUniverseFromFile) {
      throw new Error('Store operations not initialized');
    }

    const name = String(fileName || '').replace(/\.redstring$/i, '').trim() || 'Opened universe';
    const created = await this.createUniverse(name, { enableGit: false, enableLocal: true });
    const slug = created?.slug;
    if (!slug) throw new Error('Could not create a universe for the opened file');

    this.storeOperations.loadUniverseFromFile({ ...storeState, _universeSlug: slug });
    try {
      await this.forceSave(slug, null, { skipGit: true });
    } catch (error) {
      // The universe is open and autosave will retry; say so rather than fail.
      umWarn(`[UniverseBackend] First save of opened file ${fileName} failed; autosave will retry:`, error);
    }

    this.notifyStatus('success', `Opened ${fileName} as a new universe`);
    return { slug, nodeCount };
  }

  /**
   * Put an uploaded universe in a repository, where a new universe's file goes,
   * and open it. Always a NEW universe: nothing already here is replaced, and
   * the file that lands is an export of the state, which readUniverseUpload has
   * already cleaned.
   *
   * forceSave answers success when any leg saved, so whether the repository got
   * it comes back separately as `gitError`. The universe stays open either way:
   * by then it's the only copy of what was uploaded.
   *
   * @param {Object} storeState - From readUniverseUpload.
   * @param {string} name - The new universe's name.
   * @param {{ user: string, repo: string, authMethod?: string }} repoConfig
   * @returns {Promise<{ slug: string, gitError: string|null }>}
   */
  async addUploadedUniverseToRepository(storeState, name, { user, repo, authMethod = 'oauth' }) {
    await this.initialize();
    if (!this.storeOperations?.loadUniverseFromFile) {
      throw new Error('Store operations not initialized');
    }

    // First, while a refusal still changes nothing here.
    const inRepo = await this.discoverUniversesInRepository({ type: 'github', user, repo, authMethod }, { silent: true });

    // createUniverse takes the store over without any of this. A debounced save
    // left running would write the outgoing universe into the new file.
    await this._releaseOutgoingUniverse({ saveCurrent: !this.getActiveUniverse()?.readOnly });

    const created = await this.createUniverse(name, {
      enableGit: true,
      enableLocal: false,
      sourceOfTruth: SOURCE_OF_TRUTH.GIT
    });
    const slug = created?.slug;
    if (!slug) throw new Error('Could not create a universe for the uploaded file');

    const loaded = this.storeOperations.loadUniverseFromFile({ ...storeState, _universeSlug: slug });
    if (loaded === false) throw new Error('The uploaded file could not be opened');

    const { folder, file } = freeRepoTarget(slug, inRepo);
    await this.updateUniverse(slug, {
      gitRepo: {
        ...created.gitRepo,
        enabled: true,
        linkedRepo: { type: 'github', user, repo, authMethod },
        universeFolder: folder,
        universeFile: file
      },
      sources: [{
        id: `src_${Date.now().toString(36)}`,
        type: 'github',
        user,
        repo,
        name: `@${user}/${repo}`,
        addedAt: new Date().toISOString()
      }]
    });

    const saved = await this.forceSave(slug);
    const git = saved?.savedTo?.git;
    return { slug, gitError: git?.success ? null : (git?.error || 'nothing was written') };
  }

  /**
   * Open a hosted universe read-only, from a shared link. It comes in through
   * the ordinary switch, so whatever is open is saved and let go as it always
   * is. Nothing is written for it, and it's forgotten when it closes. A link
   * that can't be read changes nothing.
   */
  async openReadOnlyUniverse(sourceUrl) {
    // A second link failing during a visit leaves that visit up.
    const atBoot = this.bootVisit === true && !this.getActiveUniverse()?.readOnly;
    // The newest link asked for is the one that opens.
    const opening = (this.readOnlyOpenCount = (this.readOnlyOpenCount || 0) + 1);
    const superseded = () => opening !== this.readOnlyOpenCount;
    try {
      await this.initialize();
      const parsed = await fetchSharedUniverse(sourceUrl, {
        getToken: () => persistentAuth.getAccessToken()
      });
      if (superseded()) return null;
      const validation = validateFormatVersion(parsed);
      if (!validation.valid) {
        throw new Error(validation.tooNew
          ? `This universe was made with a newer version of Redstring (${validation.version}). Update the app to open it.`
          : (validation.error || 'This file is not a format this version can open.'));
      }
      const { storeState, errors } = importFromRedstring(parsed);
      if (errors?.length) umWarn('[UniverseBackend] Import of a shared link reported errors:', errors);
      const nodeCount = storeState?.nodePrototypes?.size ?? 0;
      const graphCount = storeState?.graphs?.size ?? 0;
      if (nodeCount === 0 && graphCount === 0) {
        throw new Error('This universe has no things or webs in it.');
      }

      const name = suggestUniverseNameFromUrl(sourceUrl);
      const slug = this.generateUniqueSlug(name);
      const universe = this.safeNormalizeUniverse({
        slug,
        name,
        sourceOfTruth: SOURCE_OF_TRUTH.LOCAL,
        localFile: { enabled: false, path: `${slug}.redstring` },
        gitRepo: { enabled: false, linkedRepo: null, schemaPath: 'schema' },
        readOnly: { sourceUrl }
      });
      // One at a time: a switch that started before the last one finished would
      // take that link for the universe to come back to.
      await this.readOnlySwitch?.catch(() => {});
      if (superseded()) return null;
      this.universes.set(slug, universe);
      this.readOnlyStates.set(slug, storeState);
      try {
        this.readOnlySwitch = this.switchActiveUniverse(slug);
        await this.readOnlySwitch;
      } catch (error) {
        this.universes.delete(slug);
        this.readOnlyStates.delete(slug);
        // The switch committed before the store refused: what's in the store is
        // still what was open before, and nothing read-only is showing.
        if (this.activeUniverseSlug === slug) {
          this.activeUniverseSlug = this.universes.has(this.readOnlyReturnSlug) ? this.readOnlyReturnSlug : null;
          setReadOnlyUniverse(null);
        }
        throw error;
      }
      replaceSharedLinkInAddress(sourceUrl);
      return { slug };
    } catch (error) {
      umWarn('[UniverseBackend] Could not open a shared link:', error?.message || error);
      setReadOnlyFailure({ message: describeSharedLinkFailure(error), sourceUrl, atBoot });
      if (atBoot && !this.getActiveUniverse()) this.storeOperations?.setUniverseLoaded(true, false);
      return null;
    }
  }

  /** Whatever opens next replaces a read-only universe, with nothing to save. */
  _forgetReadOnlyUniverse() {
    const viewing = this.getActiveUniverse();
    if (viewing?.readOnly) {
      this.universes.delete(viewing.slug);
      this.readOnlyStates.delete(viewing.slug);
      this.activeUniverseSlug = null;
    }
    setReadOnlyUniverse(null);
    this.bootVisit = false;
    clearSharedLinkFromAddress();
  }

  /** Close the read-only universe and go back to what was open before it. */
  async closeReadOnlyUniverse() {
    const viewing = this.getActiveUniverse();
    if (!viewing?.readOnly) return;
    const returnTo = this.readOnlyReturnSlug;
    if (!this.bootVisit && returnTo && this.universes.has(returnTo)) {
      await this.switchActiveUniverse(returnTo, { saveCurrent: false });
      return;
    }
    this.bootVisit = false;
    clearSharedLinkFromAddress();
    window.location.reload();
  }

  /**
   * Make a copy of the open universe and carry on in it: a new universe of
   * your own, saved the way a new one is. From a read-only universe this is
   * the step that makes it yours.
   */
  async makeCopyOfActiveUniverse() {
    await this.initialize();
    const source = this.getActiveUniverse();
    const state = this.storeOperations?.getState?.();
    if (!source || !state) throw new Error('No universe is open to copy.');
    if (state.isUniverseLoading || state.universeLoadingError) {
      throw new Error("This universe hasn't finished loading, so it can't be copied yet.");
    }

    const fromLink = !!source.readOnly;
    if (!fromLink) {
      // As a switch does: the original is saved, and nothing still waiting to
      // be written can land on the copy.
      try {
        await this.saveActiveUniverse();
      } catch (error) {
        umWarn('[UniverseBackend] Save before copying failed; the copy takes what is open:', error);
      }
      const { saveCoordinator } = await import('../backend/sync/index.js');
      saveCoordinator?.cancelPendingSaves?.();
      const { gitAutosavePolicy } = await import('./GitAutosavePolicy.js');
      gitAutosavePolicy?.clearPending?.();
    }

    const { storeState } = importFromRedstring(exportToRedstring(state));
    if (!storeState) throw new Error('This universe could not be copied.');
    // The copy is another universe: a new id, the original recorded as where
    // it came from, and its own universe Thing. Every other Thing keeps its id.
    deriveNewUniverse(storeState);

    // Saved from the first moment, with no file or repo to choose first. On iOS
    // and Android that's the managed file; elsewhere the browser-backed shell
    // onboarding starts from. Either way its slots are there to fill. The store
    // goes from what's open straight to the copy, with no blank canvas between.
    const created = await this.createUniverse(fromLink ? source.name : `Copy of ${source.name}`, {
      loadsOwnState: true,
      ...(isCapacitor()
        ? { enableGit: false, enableLocal: true }
        : { enableGit: false, enableLocal: false, sourceOfTruth: SOURCE_OF_TRUTH.BROWSER })
    });
    nameUniverseThing(storeState, created.name);
    storeState._fileTitle = created.name; // names the Thing the load makes, if it had none
    // A page booted on a link never started autosave: there was nothing to save.
    await this.ensureSaveCoordinator();
    this.storeOperations.loadUniverseFromFile({ ...storeState, _universeSlug: created.slug });
    try {
      await this.forceSave(created.slug, null, { skipGit: true });
    } catch (error) {
      // The copy is open and autosave will retry; say so rather than fail.
      umWarn('[UniverseBackend] First save of a copy failed; autosave will retry:', error);
    }
    if (fromLink && typeof window !== 'undefined') {
      // They have a universe of their own now, so onboarding has nothing to offer.
      try { localStorage.setItem('redstring-welcome-seen', 'true'); } catch { /* storage is off */ }
    }
    this.notifyStatus('success', `Made a copy: ${created.name}`);
    return { slug: created.slug };
  }

  /**
   * Upload and import a local .redstring file to a universe
   */
  async uploadLocalFile(file, targetUniverseSlug) {
    await this.initialize();

    if (!file || !file.name) {
      throw new Error('Please select a file to import');
    }

    if (!file.name.endsWith('.redstring')) {
      umWarn(`[UniverseBackend] Importing non-.redstring file: ${file.name}`);
    }

    umLog(`[UniverseBackend] Uploading local file ${file.name} to universe ${targetUniverseSlug}`);

    // Read the file content
    const fileContent = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result);
      reader.onerror = () => reject(new Error('Failed to read file'));
      reader.readAsText(file);
    });

    // Parse and import the redstring data. importFromRedstring returns a
    // wrapper { storeState, errors, version } — passing the wrapper itself to
    // loadUniverseFromFile would re-import it as a (structurally empty) file
    // and wipe the target universe.
    let storeState;
    try {
      const parsedData = JSON.parse(fileContent);
      const importResult = importFromRedstring(parsedData);
      storeState = importResult.storeState;
      if (importResult.errors && importResult.errors.length > 0) {
        umWarn(`[UniverseBackend] Import of ${file.name} reported errors:`, importResult.errors);
      }
    } catch (error) {
      throw new Error(`Invalid .redstring file format: ${error.message}`);
    }

    // Refuse to replace the target universe with an import that produced no
    // usable content — an empty result here is far more likely a bad file
    // than an intentionally empty universe.
    const importedNodeCount = storeState?.nodePrototypes instanceof Map
      ? storeState.nodePrototypes.size
      : Object.keys(storeState?.nodePrototypes || {}).length;
    const importedGraphCount = storeState?.graphs instanceof Map
      ? storeState.graphs.size
      : Object.keys(storeState?.graphs || {}).length;
    if (importedNodeCount === 0 && importedGraphCount === 0) {
      throw new Error(`${file.name} contains no nodes or graphs. Import aborted to protect the target universe.`);
    }

    // Load the imported data into the target universe
    if (this.storeOperations?.loadUniverseFromFile) {
      // Switch to target universe first if needed
      const currentActiveSlug = this.getActiveUniverse()?.slug;
      if (currentActiveSlug !== targetUniverseSlug) {
        await this.switchActiveUniverse(targetUniverseSlug);
      }

      // Load the imported state
      this.storeOperations.loadUniverseFromFile(storeState);

      // DON'T enable local file storage yet - we don't have a persistent handle
      // Just track that we imported from this file (informational only)
      await this.updateUniverse(targetUniverseSlug, {
        localFile: {
          ...this.getUniverse(targetUniverseSlug)?.localFile,
          enabled: false,  // NOT enabled until we have an actual handle
          pendingConnect: true, // Flag that a handle is needed
          displayPath: file.path || file.name,
          lastImportedFile: file.name
        }
      });


      const nodeCount = storeState?.nodePrototypes ?
        (storeState.nodePrototypes instanceof Map ? storeState.nodePrototypes.size : Object.keys(storeState.nodePrototypes || {}).length) : 0;

      // Note: File input gives us a one-time File object, not a persistent FileSystemFileHandle
      // User needs to use "Pick File" or "Save As" to establish persistent file connection for auto-save
      umLog(`[UniverseBackend] File imported. To enable auto-save, use "Pick File" to establish persistent connection.`);

      this.notifyStatus('success', `Imported ${file.name} with ${nodeCount} nodes. Use "Pick File" to enable auto-save.`);

      return { success: true, nodeCount, fileName: file.name, needsFileHandle: true };
    } else {
      throw new Error('Store operations not initialized');
    }
  }

  /**
   * Set the source of truth for a universe (git or local)
   */
  /**
   * What the slot a source-of-truth switch would migrate into holds, compared
   * with the canvas: 'empty' (nothing there yet: safe to fill), 'same' (the
   * same knowledge: safe), 'different' (another version: the person chooses),
   * or 'unreadable' (unknown: never written blind).
   */
  async _swapDestinationVerdict(universe, sourceType, currentState) {
    let data;
    try {
      if (sourceType === 'git') {
        if (!this.gitSyncEngines.get(universe.slug)) await this.ensureGitSyncEngine(universe.slug);
        data = await this.loadFromGit(universe);
      } else {
        data = await this.loadFromLocalFile(universe, { allowPermissionPrompt: false });
      }
    } catch (error) {
      if (sourceType === 'local' && error?.code === LOCAL_FILE_ERROR.NOT_FOUND) return 'empty';
      umWarn(`[UniverseBackend] Could not read the ${sourceType} slot before switching source of truth:`, error);
      return 'unreadable';
    }
    if (!data || isEffectivelyEmpty(data)) return 'empty';
    try {
      return (await slotsHaveEqualKnowledge(currentState, data)) ? 'same' : 'different';
    } catch {
      return 'different';
    }
  }

  /**
   * Make Redstring Cloud the universe's primary. The open universe is uploaded
   * first, with the version check, and the switch happens only once the cloud
   * holds it. Not while a repository is linked: Git as a one-way copy of the
   * cloud isn't built yet, and two primaries that both sync both ways is the
   * three-way case this design avoids.
   */
  /**
   * The engine's mirror callbacks: remember the version written to the
   * repository (kept with the cloud slot, so a restart knows it), and show an
   * outside edit when one is found.
   */
  _wireGitMirror(engine, universeSlug) {
    engine.onMirrorWrite = (sha) => {
      const live = this.getUniverse(universeSlug);
      const cloud = live?.cloud || live?.raw?.cloud;
      if (!cloud || cloud.gitMirrorSha === sha) return;
      this.updateUniverse(universeSlug, { cloud: { ...cloud, gitMirrorSha: sha } }, { silent: true }).catch(() => {});
    };
    engine.onOutsideEdit = (edit) => {
      noteMirrorEdit(universeSlug, edit);
      const live = this.getUniverse(universeSlug);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('redstring:git-mirror-edit', { detail: { universeSlug, universeName: live?.name || universeSlug, readable: !!edit?.readable } }));
      }
    };
  }

  /**
   * The person's answer to an edit made in a mirrored repository outside
   * Redstring. 'bring-in' loads the repository's version into the open
   * universe and saves it, so it becomes the new cloud version (and the
   * repository's base). 'skip' saves the cloud copy over it; Git history
   * keeps the edit. Only for the open universe.
   */
  async resolveMirrorEdit(universeSlug, choice) {
    if (choice !== 'bring-in' && choice !== 'skip') throw new Error('Choose bring-in or skip.');
    const engine = this.gitSyncEngines.get(universeSlug);
    if (!engine?.outsideEdit) {
      clearMirrorEdit(universeSlug);
      return null;
    }
    if (universeSlug !== this.activeUniverseSlug || !this.storeOperations?.loadUniverseFromFile) {
      const error = new Error('Open the universe first.');
      error.code = 'NOT_ACTIVE';
      throw error;
    }
    const edit = engine.resolveOutsideEdit(choice);
    clearMirrorEdit(universeSlug);
    if (choice === 'bring-in') {
      const { storeState } = importFromRedstring(edit.data);
      if (!storeState) throw new Error('The repository version could not be read.');
      this.storeOperations.loadUniverseFromFile({ ...storeState, _universeSlug: universeSlug });
    }
    await this.forceSave(universeSlug);
    this.notifyStatus('success', choice === 'bring-in'
      ? 'Brought the repository\'s change in. It is the cloud version now.'
      : 'Kept the cloud copy. The repository\'s change stays in its history.');
    return { choice };
  }

  async _makeCloudPrimary(universe) {
    const slug = universe.slug;
    const cloud = universe.cloud || universe.raw?.cloud;
    if (!cloud?.enabled) {
      const error = new Error('Turn on the Redstring Cloud slot first.');
      error.code = 'CLOUD_SLOT_OFF';
      throw error;
    }
    if (slug !== this.activeUniverseSlug || !this.storeOperations?.getState) {
      const error = new Error('Open the universe first.');
      error.code = 'NOT_ACTIVE';
      throw error;
    }
    const result = await pushCloudNow(this, slug, this.storeOperations.getState());
    if (!result?.ok) {
      const error = new Error(result?.error === 'changed_elsewhere'
        ? 'The cloud copy changed on another device. Choose which to keep first.'
        : `Couldn't save to Redstring Cloud (${result?.error || result?.skipped || 'unknown'}). Primary not changed.`);
      error.code = result?.error || result?.skipped || 'CLOUD_UPLOAD_FAILED';
      throw error;
    }
    await this.updateUniverse(slug, { sourceOfTruth: SOURCE_OF_TRUTH.CLOUD });
    // A linked repository becomes a one-way copy, starting from the version this device last synced there.
    const engine = this.gitSyncEngines.get(slug);
    if (engine) {
      const known = typeof engine.lastKnownRemoteSha === 'string' ? engine.lastKnownRemoteSha : null;
      engine.setMirror(true, { mirrorSha: (universe.cloud || universe.raw?.cloud)?.gitMirrorSha || known });
    }
    this.notifyStatus('success', `Redstring Cloud is now the primary for ${universe.name || slug}`);
    return this.getUniverse(slug);
  }

  async setSourceOfTruth(universeSlug, sourceType) {
    await this.initialize();

    const universe = this.getUniverse(universeSlug);
    if (!universe) {
      throw new Error(`Universe ${universeSlug} not found`);
    }

    umLog('[UniverseBackend] setSourceOfTruth - universe structure:', {
      hasRaw: !!universe.raw,
      hasGitRepo: !!universe.gitRepo,
      hasRawGitRepo: !!universe.raw?.gitRepo,
      rawGitRepoEnabled: universe.raw?.gitRepo?.enabled,
      gitRepoEnabled: universe.gitRepo?.enabled,
      hasLinkedRepo: !!universe.gitRepo?.linkedRepo,
      hasRawLinkedRepo: !!universe.raw?.gitRepo?.linkedRepo,
      linkedRepo: universe.gitRepo?.linkedRepo,
      rawLinkedRepo: universe.raw?.gitRepo?.linkedRepo
    });

    if (sourceType === SOURCE_OF_TRUTH.CLOUD) {
      return this._makeCloudPrimary(universe);
    }

    // Validate source type
    if (sourceType !== 'git' && sourceType !== 'local') {
      throw new Error('Source type must be "git", "local" or "cloud"');
    }

    // Check if the requested source is available - check both universe and universe.raw
    const hasGitRepo = universe.gitRepo?.linkedRepo || universe.raw?.gitRepo?.linkedRepo;
    if (sourceType === 'git' && !hasGitRepo) {
      throw new Error('Cannot set git as source of truth - no repository linked');
    }

    const localConfig = universe.raw?.localFile || universe.localFile || {};
    if (sourceType === 'local' && !localConfig.enabled) {
      throw new Error('Cannot set local as source of truth - local storage slot is disabled');
    }

    // Pause SaveCoordinator for the duration of the swap so an autosave can't
    // fire mid-migration and dual-write a transient/empty state to both local
    // and Git. Released in `finally` below regardless of error path.
    let swapSaveCoordinator = null;
    try {
      const { saveCoordinator } = await import('../backend/sync/index.js');
      swapSaveCoordinator = saveCoordinator || null;
      if (swapSaveCoordinator && typeof swapSaveCoordinator.beginSwap === 'function') {
        swapSaveCoordinator.beginSwap(`setSourceOfTruth:${universeSlug}->${sourceType}`);
      }
    } catch (importErr) {
      umWarn('[UniverseBackend] Could not pause SaveCoordinator for swap (continuing):', importErr);
    }

    try {

    // ── Pre-swap migration: save current data TO the new source before flipping ──
    // This prevents data loss when the new source is empty (e.g. newly linked Git repo).
    // If migration fails, we ABORT the swap rather than proceeding silently — otherwise
    // the empty new source becomes primary and wipes the still-valid old source on next load.
    const oldSource = universe.sourceOfTruth || universe.raw?.sourceOfTruth;
    if (oldSource && oldSource !== sourceType && this.storeOperations?.getState) {
      const currentState = this.storeOperations.getState();
      const { userNodeCount: nodeCount, graphCount } = this.analyzeStoreData(currentState);
      const hasData = nodeCount > 0 || graphCount > 0;

      if (hasData) {
        // The migration is for a destination that is new and empty. Pushing the
        // canvas over one that already holds a DIFFERENT universe destroyed it:
        // attaching an existing repository to a local universe, then making Git
        // primary, force-committed the local universe over the repository's
        // (2026-11-18). A different destination is the person's choice, through
        // the conflict dialog; one that can't be read is never written blind.
        const verdict = await this._swapDestinationVerdict(universe, sourceType, currentState);
        const targetLabel = sourceType === 'git' ? 'repository' : 'local file';
        if (verdict === 'unreadable') {
          const message = `Could not read the ${targetLabel} to check what is there. Source of truth not changed.`;
          this.notifyStatus('error', message);
          const error = new Error(message);
          error.code = 'SWAP_DESTINATION_UNREADABLE';
          throw error;
        }
        if (verdict === 'different') {
          const conflict = await this.detectSlotConflict(universe, { forcePrompt: true }).catch(() => null);
          if (conflict) {
            this.pendingConflict = conflict;
            this.pendingPrimarySelection.add(universeSlug);
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('redstring:slot-conflict', { detail: conflict }));
            }
          }
          const message = `The ${targetLabel} already holds a different version of ${universe.name || universeSlug}. Choose which one to keep.`;
          this.notifyStatus('warning', message);
          const error = new Error(message);
          error.code = 'SWAP_DESTINATION_DIFFERS';
          throw error;
        }

        umLog('[UniverseBackend] Pre-swap migration: saving current data to new source before switching', {
          from: oldSource, to: sourceType, nodeCount, graphCount, destination: verdict
        });

        try {
          if (sourceType === 'git') {
            // Switching local → git: push current data to Git first
            let engine = this.gitSyncEngines.get(universeSlug) || null;
            if (!engine) {
              engine = await this.ensureGitSyncEngine(universeSlug);
            }
            if (!engine) {
              throw new Error('No Git sync engine available to migrate data');
            }
            const committed = await engine.forceCommit(currentState);
            // forceCommit returns true on success, false if skipped (rate-limited or redundant).
            // "Redundant" is safe — it means lastCommittedHash already matches current state.
            // "Rate-limited with no prior commit" is unsafe — the repo is still empty.
            if (!committed) {
              const status = typeof engine.getStatus === 'function' ? engine.getStatus() : {};
              if (!status.lastCommittedHash) {
                throw new Error('Git commit was skipped and no prior commit exists in the repository');
              }
              umLog('[UniverseBackend] Pre-swap migration: commit skipped but prior commit exists (data already in Git)');
            } else {
              umLog('[UniverseBackend] Pre-swap migration: successfully saved current data to Git');
            }
          } else if (sourceType === 'local') {
            // Switching git → local: save current data to local file first
            await this.saveToLinkedLocalFile(universeSlug, currentState, { suppressNotification: true });
            umLog('[UniverseBackend] Pre-swap migration: successfully saved current data to local file');
          }
        } catch (migrationErr) {
          umError('[UniverseBackend] Pre-swap migration failed — aborting swap to preserve data:', migrationErr);
          const targetLabel = sourceType === 'git' ? 'repository' : 'local file';
          this.notifyStatus('error', `Could not migrate data to ${targetLabel}: ${migrationErr?.message || migrationErr}. Source of truth NOT changed.`);
          throw new Error(`Pre-swap migration to ${sourceType} failed: ${migrationErr?.message || migrationErr}`);
        }
      } else {
        umLog('[UniverseBackend] Pre-swap migration: current state is empty, no migration needed');
      }
    }

    // Update the universe configuration. When switching to git, self-heal
    // gitRepo.enabled so a stranded slot (linkedRepo set but enabled=false from a
    // prior bug) becomes usable in one atomic update — this also re-triggers
    // ensureGitSyncEngine via updateUniverse's post-write hook.
    const updatePayload = { sourceOfTruth: sourceType };
    if (sourceType === 'git' && universe.gitRepo?.enabled !== true) {
      const baseGitRepo = universe.raw?.gitRepo || universe.gitRepo || {};
      updatePayload.gitRepo = { ...baseGitRepo, enabled: true };
    }
    await this.updateUniverse(universeSlug, updatePayload);
    this.authStatus = persistentAuth.getAuthStatus();
    const updatedUniverse = this.getUniverse(universeSlug);
    umLog('[UniverseBackend] Source of truth updated:', {
      slug: universeSlug,
      sourceType,
      storedSource: updatedUniverse?.sourceOfTruth,
      rawSource: updatedUniverse?.raw?.sourceOfTruth,
      authStatus: this.authStatus,
      timestamp: new Date().toISOString()
    });

    // Ensure Git engine state aligns with the new source of truth
    try {
      let engine = this.gitSyncEngines.get(universeSlug) || null;

      if (sourceType === 'git' && hasGitRepo && !engine) {
        // If Git just became primary and no engine exists yet, create it.
        // Surface failures: a silent swallow here was hiding "Git repo not
        // enabled" / auth / availability errors from the user, leaving
        // universes in a half-connected state with no UI signal.
        try {
          engine = await this.ensureGitSyncEngine(universeSlug);
        } catch (engineErr) {
          umWarn('[UniverseBackend] Failed to ensure Git engine after source-of-truth switch to git:', engineErr);
          this.notifyStatus('error', `Could not start Git sync: ${engineErr?.message || engineErr}`);
          throw engineErr;
        }
      }

      if (engine && typeof engine.setSourceOfTruth === 'function') {
        try {
          engine.setMirror?.(false);
          clearMirrorEdit(universeSlug);
          engine.setSourceOfTruth(sourceType === 'git' ? SOURCE_OF_TRUTH.GIT : SOURCE_OF_TRUTH.LOCAL);
        } catch (modeErr) {
          umWarn('[UniverseBackend] Failed to set Git engine source-of-truth mode:', modeErr);
        }
      }
    } catch (syncAlignErr) {
      umWarn('[UniverseBackend] Engine alignment after source-of-truth change failed:', syncAlignErr);
    }

    this.notifyStatus('success', `Set ${sourceType === 'git' ? 'repository' : 'local file'} as primary source for ${universe.name || universeSlug}`);

    if (sourceType === 'local' && !localConfig.hadFileHandle) {
      this.notifyStatus('warning', 'Local file is primary but no persistent file handle is linked. Use "Pick File" to enable auto-save.');
    }

    if (this.pendingConflict?.universeSlug === universeSlug) {
      this.pendingConflict = null;
    }
    this.pendingPrimarySelection.delete(universeSlug);

    return { success: true, sourceOfTruth: sourceType };

    } finally {
      if (swapSaveCoordinator && typeof swapSaveCoordinator.endSwap === 'function') {
        try {
          swapSaveCoordinator.endSwap(`setSourceOfTruth:${universeSlug}->${sourceType}`);
        } catch (endErr) {
          umWarn('[UniverseBackend] endSwap failed (continuing):', endErr);
        }
      }
    }
  }

  /**
   * Update git operation status for a universe
   */
  updateGitOperationStatus(universeSlug, status) {
    const timestamp = Date.now();
    const existingStatus = this.gitOperationStatus.get(universeSlug) || {};

    const newStatus = {
      ...existingStatus,
      ...status,
      lastUpdated: timestamp,
      universeSlug
    };

    this.gitOperationStatus.set(universeSlug, newStatus);

    // Update global status
    this.updateGlobalGitStatus();

    // Notify status handlers
    this.notifyGitStatus(universeSlug, newStatus);
  }

  /**
   * Update global git status summary
   */
  updateGlobalGitStatus() {
    const allStatuses = Array.from(this.gitOperationStatus.values());
    const connectedUniverses = allStatuses.filter(s => s.isConnected);
    const syncedUniverses = allStatuses.filter(s => s.isSynced && !s.hasUnsavedChanges);
    const pendingOps = allStatuses.filter(s => s.isOperationInProgress).length;

    this.globalGitStatus = {
      ...this.globalGitStatus,
      isConnected: this.authStatus?.isAuthenticated || false,
      totalUniverses: allStatuses.length,
      syncedUniverses: syncedUniverses.length,
      pendingOperations: pendingOps,
      lastGlobalSync: Math.max(...allStatuses.map(s => s.lastSyncTime || 0), 0) || null
    };
  }

  /**
   * Get comprehensive git status for dashboard
   */
  getGitStatusDashboard() {
    return {
      global: this.globalGitStatus,
      universes: Object.fromEntries(this.gitOperationStatus),
      timestamp: Date.now()
    };
  }

  /**
   * Get git status for a specific universe
   */
  getUniverseGitStatus(universeSlug) {
    return this.gitOperationStatus.get(universeSlug) || {
      universeSlug,
      isConnected: false,
      isSynced: false,
      isOperationInProgress: false,
      hasUnsavedChanges: true,
      lastSyncTime: null,
      lastSaveAttempt: null,
      currentOperation: null,
      error: null,
      fileName: `universes/${universeSlug}/${universeSlug}.redstring`,
      commitCount: 0,
      lastCommitHash: null
    };
  }

  /**
   * Track start of git operation
   */
  trackGitOperationStart(universeSlug, operation, details = {}) {
    umLog(`[UniverseBackend] Starting ${operation} for ${universeSlug}`);
    this.updateGitOperationStatus(universeSlug, {
      isOperationInProgress: true,
      currentOperation: operation,
      operationStartTime: Date.now(),
      lastSaveAttempt: Date.now(),
      error: null,
      ...details
    });
  }

  /**
   * Track completion of git operation
   */
  trackGitOperationComplete(universeSlug, operation, success, details = {}) {
    const timestamp = Date.now();
    const status = this.getUniverseGitStatus(universeSlug);
    const duration = status.operationStartTime ? timestamp - status.operationStartTime : null;

    umLog(`[UniverseBackend] ${success ? 'Completed' : 'Failed'} ${operation} for ${universeSlug} ${duration ? `in ${duration}ms` : ''}`);

    this.updateGitOperationStatus(universeSlug, {
      isOperationInProgress: false,
      currentOperation: null,
      operationStartTime: null,
      lastSyncTime: success ? timestamp : status.lastSyncTime,
      isSynced: success,
      hasUnsavedChanges: !success,
      error: success ? null : details.error,
      commitCount: success ? (status.commitCount || 0) + 1 : status.commitCount,
      lastCommitHash: details.commitHash || status.lastCommitHash,
      operationDuration: duration,
      ...details
    });
  }

  /**
   * Event system for git status updates
   */
  notifyGitStatus(universeSlug, status) {
    this.statusHandlers.forEach(handler => {
      try {
        handler({
          type: 'git-status',
          universeSlug,
          status,
          global: this.globalGitStatus
        });
      } catch (error) {
        umWarn('[UniverseBackend] Git status handler error:', error);
      }
    });
  }

  /**
   * Event system for status updates
   */
  onStatusChange(handler) {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  notifyStatus(type, message) {
    this.statusHandlers.forEach(handler => {
      try {
        handler({ type, status: message });
      } catch (error) {
        umWarn('[UniverseBackend] Status handler error:', error);
      }
    });
  }

  /**
   * Cleanup - stop all engines
   */
  async cleanup() {
    umLog('[UniverseBackend] Cleaning up backend service...');

    for (const [slug, engine] of this.gitSyncEngines) {
      try {
        engine.stop();
      } catch (error) {
        umWarn(`[UniverseBackend] Failed to stop engine for ${slug}:`, error);
      }
    }

    this.gitSyncEngines.clear();
    this.statusHandlers.clear();
    this.isInitialized = false;
  }
}

// Export singleton instance
export const universeBackend = new UniverseBackend();
export default universeBackend;
