/**
 * A browser file call that never answers must not hold the loading screen
 * forever.
 *
 * On redstring.io a universe linked to a local file sat on "Loading cs" with
 * the boot log reading "file handles 3001ms, universe 5002ms (still reading
 * after 5000ms, continues in background)", and stayed there, because nothing
 * bounded the wait on the browser's file calls. Unlinking the file didn't free
 * it either: the screen was still waiting on the read of the file just
 * unlinked.
 *
 * Now the read gives up after a ceiling, as a load failure that leaves the
 * file untouched, and unlinking the file being waited on loads the universe
 * from what is left.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const disk = { read: null, writes: [] };
vi.mock('../../src/utils/fileAccessAdapter.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readFileBytes: vi.fn(() => disk.read()),
  statFile: vi.fn(async () => null),
  fileExists: vi.fn(async () => true),
  writeFile: vi.fn(async (_handle, content) => { disk.writes.push(content); }),
}));
vi.mock('../../src/services/fileHandlePersistence.js', async (importOriginal) => ({
  ...(await importOriginal()),
  touchFileHandle: vi.fn(async () => {}),
  removeFileHandleMetadata: vi.fn(async () => {}),
  checkFileHandlePermission: vi.fn(async () => 'granted'),
}));

const { universeBackend, LOCAL_FILE_STALL_MS } = await import('../../src/services/universeBackend.js');
const { exportToRedstring, importFromRedstring } = await import('../../src/formats/redstringFormat.js');

const UniverseBackend = Object.getPrototypeOf(universeBackend).constructor;
const SLUG = 'cs';
const never = () => new Promise(() => {});

const buildState = (names) => {
  const nodePrototypes = new Map(
    names.map((n) => [n, { id: n, name: n, description: '', definitionGraphIds: [], abstractionChains: {} }]),
  );
  const graphs = new Map([
    ['g1', { id: 'g1', name: 'Main', description: '', instances: new Map([['i1', { id: 'i1', prototypeId: names[0], x: 0, y: 0, scale: 1 }]]), edgeIds: [], definingNodeIds: [] }],
  ]);
  return importFromRedstring(exportToRedstring({
    graphs, nodePrototypes, edges: new Map(),
    openGraphIds: ['g1'], activeGraphId: 'g1', activeDefinitionNodeId: null,
    expandedGraphIds: new Set(), rightPanelTabs: [],
    savedNodeIds: new Set(), savedGraphIds: new Set(), showConnectionNames: false,
  }), {}).storeState;
};

const universe = () => ({
  slug: SLUG,
  name: 'cs',
  sourceOfTruth: 'local',
  localFile: { enabled: true, hadFileHandle: true },
  gitRepo: { enabled: false, linkedRepo: null },
  browserStorage: { enabled: true, key: 'universe_cs' },
  metadata: {},
});

const makeBackend = () => {
  const backend = Object.create(UniverseBackend.prototype);
  backend.isInitialized = true;
  backend.universes = new Map([[SLUG, universe()]]);
  backend.activeUniverseSlug = SLUG;
  backend.fileHandles = new Map([[SLUG, { name: 'cs.redstring' }]]);
  backend.unreadableLocalFiles = new Map();
  backend.pendingConflict = null;
  backend.pendingPrimarySelection = new Set();
  backend.secondarySyncTimestamps = new Map();
  backend.notifications = [];
  backend.notifyStatus = (level, message) => backend.notifications.push({ level, message });
  backend.getUniverse = (slug) => backend.universes.get(slug);
  backend.resolveUniverseEntry = (slug) => backend.universes.get(slug);
  backend.saveToStorage = () => {};
  backend.updateUniverse = vi.fn(async (slug, updates) => {
    backend.universes.set(slug, { ...backend.universes.get(slug), ...updates });
  });
  backend.updateLocalFileState = vi.fn(async () => {});
  backend.ensureLocalFileHandle = vi.fn(async () => ({}));
  backend.backupBeforeMigrationIfNeeded = vi.fn(async () => {});
  backend.loadFromBrowserStorage = vi.fn(async () => null);
  backend._hasSavedContent = () => true;
  return backend;
};

describe('a browser file call that never answers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    disk.read = never;
    disk.writes.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the read gives up after the ceiling, and says so', async () => {
    const backend = makeBackend();
    const read = backend.loadFromLocalFile(backend.getUniverse(SLUG), { allowPermissionPrompt: false });
    const outcome = read.then(() => 'loaded', (e) => e);

    await vi.advanceTimersByTimeAsync(LOCAL_FILE_STALL_MS + 10);
    const error = await outcome;
    expect(error).toMatchObject({ code: 'LOCAL_FILE_UNRESPONSIVE' });
    expect(error.message).toMatch(/cs\.redstring/);
    // Nothing may be written over a file that was never read.
    expect(backend.unreadableLocalFiles.has(SLUG)).toBe(true);
  });

  it('finding the file is bounded too', async () => {
    const backend = makeBackend();
    backend.ensureLocalFileHandle = vi.fn(never);
    const outcome = backend.loadFromLocalFile(backend.getUniverse(SLUG), { allowPermissionPrompt: false })
      .then(() => 'loaded', (e) => e);

    await vi.advanceTimersByTimeAsync(LOCAL_FILE_STALL_MS + 10);
    expect(await outcome).toMatchObject({ code: 'LOCAL_FILE_UNRESPONSIVE' });
  });

  it('a local-only universe fails with that reason, not the generic one', async () => {
    const backend = makeBackend();
    const outcome = backend._loadUniverseDataInner(backend.getUniverse(SLUG), { allowPermissionPrompt: false })
      .then(() => 'loaded', (e) => e);

    await vi.advanceTimersByTimeAsync(LOCAL_FILE_STALL_MS + 10);
    const error = await outcome;
    expect(error).toMatchObject({ code: 'LOCAL_FILE_UNRESPONSIVE' });
    expect(disk.writes).toHaveLength(0);
  });

  it('a slow read that does answer still loads', async () => {
    const backend = makeBackend();
    const { serializeRedstring } = await import('../../src/formats/universeBytes.js');
    const s = serializeRedstring(exportToRedstring(buildState(['kept'])));
    const bytes = typeof s === 'string' ? new TextEncoder().encode(s) : s;
    disk.read = () => new Promise((resolve) => setTimeout(() => resolve(bytes), LOCAL_FILE_STALL_MS - 1000));

    const outcome = backend.loadFromLocalFile(backend.getUniverse(SLUG), { allowPermissionPrompt: false });
    let settled = false;
    outcome.then(() => { settled = true; }, () => { settled = true; });
    // Parsing yields on timers too, so keep the clock moving until it lands.
    for (let i = 0; i < 400 && !settled; i++) await vi.advanceTimersByTimeAsync(100);
    const loaded = await outcome;
    expect(loaded.nodePrototypes.has('kept')).toBe(true);
  });
});

describe('unlinking the file the loading screen is waiting on', () => {
  it('loads the universe from what is left', async () => {
    const backend = makeBackend();
    let storeState = { isUniverseLoading: true, isUniverseLoaded: false, universeLoadingError: null };
    backend.storeOperations = { getState: () => storeState };
    backend.pendingBackgroundLoadId = 123;
    backend.retryActiveUniverseLoad = vi.fn(async () => true);

    await backend.removeLocalFileLink(SLUG);
    expect(backend.getUniverse(SLUG).localFile.enabled).toBe(false);
    await backend.loadAfterUnlinkingFile(SLUG);

    expect(backend.retryActiveUniverseLoad).toHaveBeenCalledTimes(1);
  });

  it('leaves a universe that is already open alone', async () => {
    const backend = makeBackend();
    backend.storeOperations = { getState: () => ({ isUniverseLoading: false, isUniverseLoaded: true, universeLoadingError: null }) };
    backend.retryActiveUniverseLoad = vi.fn(async () => true);

    await backend.removeLocalFileLink(SLUG);
    await backend.loadAfterUnlinkingFile(SLUG);

    expect(backend.retryActiveUniverseLoad).not.toHaveBeenCalled();
  });
});
