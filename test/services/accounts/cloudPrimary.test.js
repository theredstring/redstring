/**
 * Redstring Cloud as a universe's primary: what opens, what uploads, and what
 * never gets overwritten. Two copies only, this device's and the cloud's.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { universeBackend } from '../../../src/services/universeBackend.js';
import { exportToRedstring, importFromRedstring } from '../../../src/formats/redstringFormat.js';
import { serializeRedstring } from '../../../src/formats/universeBytes.js';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import { __resetAccountsForTests, SESSION_SECRET } from '../../../src/services/accounts/accountsClient.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import { decideCloudLoad, cloudStatusFor, __resetCloudSlotForTests, queueCloudPush, pushCloudNow } from '../../../src/services/accounts/cloudSlot.js';
import { __setSecretBackendForTests, setSecret } from '../../../src/utils/secureStore.js';

const UniverseBackend = Object.getPrototypeOf(universeBackend).constructor;
const BASE = 'https://accounts.example.test';

const buildState = (names) => {
  const nodePrototypes = new Map(names.map((n) => [n, { id: n, name: n, description: '', definitionGraphIds: [], abstractionChains: {} }]));
  const graphs = new Map([['g1', { id: 'g1', name: 'Main', description: '', instances: new Map(), edgeIds: [], definingNodeIds: [] }]]);
  const state = {
    graphs, nodePrototypes, edges: new Map(), openGraphIds: ['g1'], activeGraphId: 'g1', activeDefinitionNodeId: null,
    expandedGraphIds: new Set(), rightPanelTabs: [], savedNodeIds: new Set(), savedGraphIds: new Set(), showConnectionNames: false,
  };
  return importFromRedstring(exportToRedstring(state), {}).storeState;
};
const names = (state) => [...state.nodePrototypes.values()].map((p) => p.name).filter((n) => ['a', 'b', 'c', 'd'].includes(n)).sort();

describe('which copy a cloud-primary universe opens with', () => {
  const device = buildState(['a']);
  const cloudCopy = buildState(['a', 'b']);
  const ok = (etag) => ({ state: 'ok', storeState: cloudCopy, etag });

  it('this device, uploading what waits, when the cloud is unchanged', () => {
    expect(decideCloudLoad({ device, cloud: ok('"e1"'), meta: { etag: '"e1"', dirty: true } })).toEqual({ use: 'device', push: true });
    expect(decideCloudLoad({ device, cloud: ok('"e1"'), meta: { etag: '"e1"', dirty: false } })).toEqual({ use: 'device', push: false });
  });
  it('the cloud when it changed and nothing waits here', () => {
    expect(decideCloudLoad({ device, cloud: ok('"e2"'), meta: { etag: '"e1"', dirty: false } })).toEqual({ use: 'cloud' });
  });
  it('a clash when both changed', () => {
    expect(decideCloudLoad({ device, cloud: ok('"e2"'), meta: { etag: '"e1"', dirty: true } })).toEqual({ use: 'device', clash: true });
  });
  it('never an empty cloud copy over this device', () => {
    const empty = { state: 'ok', storeState: buildState([]), etag: '"e2"' };
    expect(decideCloudLoad({ device, cloud: empty, meta: { etag: '"e1"' } })).toEqual({ use: 'device', clash: true });
  });
  it('this device when the cloud is out of reach, and nothing when neither is there', () => {
    expect(decideCloudLoad({ device, cloud: { state: 'unreachable', code: 'network_error' }, meta: {} })).toEqual({ use: 'device', offline: 'network_error' });
    expect(decideCloudLoad({ device: null, cloud: { state: 'unreachable', code: 'signed_out' }, meta: {} })).toEqual({ use: 'none', offline: 'signed_out' });
    expect(decideCloudLoad({ device: null, cloud: { state: 'missing' }, meta: {} })).toEqual({ use: 'none' });
  });
  it('the cloud on a device with no copy, and this device uploaded when the cloud has none', () => {
    expect(decideCloudLoad({ device: null, cloud: ok('"e1"'), meta: {} })).toEqual({ use: 'cloud' });
    expect(decideCloudLoad({ device, cloud: { state: 'missing' }, meta: {} })).toEqual({ use: 'device', push: true });
  });
});

describe('loading a cloud-primary universe', () => {
  const universe = (cloud) => ({
    slug: 'cp', name: 'Cloud Primary', sourceOfTruth: 'cloud',
    localFile: { enabled: false }, gitRepo: { enabled: false }, browserStorage: { enabled: true, key: 'universe_cp' },
    cloud: { enabled: true, slug: 'cloud-primary', accountId: 'acct-ada', ...cloud }
  });
  let rows;
  const makeBackend = (deviceState) => {
    const b = Object.create(UniverseBackend.prototype);
    rows = new Map();
    b.fileHandles = new Map();
    b.pendingConflict = null;
    b.pendingPrimarySelection = new Set();
    b.secondarySyncTimestamps = new Map();
    b.notifyStatus = vi.fn();
    b.loadFromBrowserStorage = vi.fn(async () => deviceState);
    b.loadFromGit = vi.fn(async () => { throw new Error('git must not be read'); });
    b.syncAndReturn = vi.fn(async (_u, state) => state);
    b.getUniverse = (slug) => rows.get(slug);
    b.updateUniverse = vi.fn(async (slug, updates) => { rows.set(slug, { ...(rows.get(slug) || {}), ...updates }); });
    return b;
  };
  const cloudAnswers = (state, etag = '"e2"') => {
    globalThis.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'PUT') return new Response(JSON.stringify({ universe: {} }), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"e3"' } });
      if (String(url).includes('/v1/universes/')) {
        return state
          ? new Response(serializeRedstring(exportToRedstring(state)), { status: 200, headers: { ETag: etag } })
          : new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
  };

  beforeEach(async () => {
    __setAccountsUrlForTests(BASE);
    __setSecretBackendForTests(null);
    localStorage.clear();
    __resetAccountsForTests({ open: () => {} });
    await setSecret(SESSION_SECRET, `rss_${'c'.repeat(43)}`);
    useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } } });
    __resetCloudSlotForTests({ delay: 10 });
  });

  it('opens the newer cloud copy and records its version, without reading Git', async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const b = makeBackend(buildState(['a']));
    const u = universe({ etag: '"e1"', dirty: false });
    rows.set('cp', u);
    const state = await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    expect(names(state)).toEqual(['a', 'b', 'c']);
    expect(rows.get('cp').cloud).toMatchObject({ etag: '"e2"', dirty: false });
    expect(b.loadFromGit).not.toHaveBeenCalled();
  });

  // Backups land in a pretend browser storage, keyed like the real one.
  const withBrowserStore = (b, deviceState, { failWrites = false, readBackWrong = false } = {}) => {
    const saved = new Map();
    b.universes = rows;
    b.saveToStorage = vi.fn();
    b.saveToBrowserStorage = vi.fn(async (u, data) => {
      if (failWrites) throw new Error('QuotaExceededError');
      saved.set(u.browserStorage.key, data);
    });
    b.loadFromBrowserStorage = vi.fn(async (u) => {
      if (u.slug === 'cp') return deviceState;
      const data = saved.get(u.browserStorage.key);
      if (!data) return null;
      return readBackWrong ? buildState([]) : importFromRedstring(data).storeState;
    });
    return saved;
  };

  it("on a clash the cloud copy wins, and this device's edits become a backup universe first", async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const device = buildState(['a', 'd']);
    const b = makeBackend(device);
    withBrowserStore(b, device);
    const u = universe({ etag: '"e1"', dirty: true });
    rows.set('cp', u);
    const state = await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    expect(names(state)).toEqual(['a', 'b', 'c']);
    const backup = [...rows.values()].find((r) => r.slug !== 'cp');
    expect(backup).toMatchObject({ sourceOfTruth: 'browser' });
    expect(backup.raw.clashBackupOf).toMatchObject({ slug: 'cp', accountId: 'acct-ada' });
    expect(backup.name).toMatch(/^Cloud Primary \(backup, /);
    expect(backup.cloud).toBeUndefined();
    expect(backup.localFile?.enabled).toBe(false);
    expect(names(await b.loadFromBrowserStorage(backup))).toEqual(['a', 'd']);
    expect(rows.get('cp').cloud).toMatchObject({ etag: '"e2"', dirty: false, lastBackup: { slug: backup.slug, name: backup.name } });
    // The backup was written before anything here was replaced, and nothing went up.
    expect(b.saveToBrowserStorage.mock.invocationCallOrder[0]).toBeLessThan(b.syncAndReturn.mock.invocationCallOrder[0]);
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    expect(b.notifyStatus).toHaveBeenCalledWith('info', expect.stringContaining(backup.name));
  });

  it("keeps this device's copy, uploads nothing and flags the clash when the backup can't be written", async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const device = buildState(['a', 'd']);
    const b = makeBackend(device);
    withBrowserStore(b, device, { failWrites: true });
    const u = universe({ etag: '"e1"', dirty: true });
    rows.set('cp', u);
    const state = await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    expect(names(state)).toEqual(['a', 'd']);
    expect(cloudStatusFor('cp').status).toBe('conflict');
    expect([...rows.keys()]).toEqual(['cp']);
    expect(b.syncAndReturn).not.toHaveBeenCalled();
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it("doesn't trust a backup that reads back different, and leaves no half backup behind", async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const device = buildState(['a', 'd']);
    const b = makeBackend(device);
    withBrowserStore(b, device, { readBackWrong: true });
    const u = universe({ etag: '"e1"', dirty: true });
    rows.set('cp', u);
    const state = await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    expect(names(state)).toEqual(['a', 'd']);
    expect([...rows.keys()]).toEqual(['cp']);
    expect(cloudStatusFor('cp').status).toBe('conflict');
  });

  const workingOn = (b, first) => {
    let current = first;
    b.activeUniverseSlug = 'cp';
    b.syncSecondaryStorage = vi.fn(async () => {});
    b.storeOperations = {
      getState: vi.fn(() => current),
      loadUniverseFromFile: vi.fn((next) => { current = next; })
    };
    return { edit: (next) => { current = next; }, now: () => current };
  };

  it('a clash found while working: the edits here become a backup, then the cloud copy comes in', async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const b = makeBackend(null);
    withBrowserStore(b, null);
    rows.set('cp', universe({ etag: '"e1"', dirty: true }));
    const store = workingOn(b, { ...buildState(['a', 'd']), _universeSlug: 'cp' });
    const result = await b.resolveCloudClash('cp');
    expect(result.ok).toBe(true);
    expect(names(store.now())).toEqual(['a', 'b', 'c']);
    expect(store.now()._universeSlug).toBe('cp');
    expect(names(await b.loadFromBrowserStorage(b.getUniverse(result.backup)))).toEqual(['a', 'd']);
    expect(rows.get('cp').cloud).toMatchObject({ etag: '"e2"', dirty: false });
    expect(cloudStatusFor('cp').status).toBe('saved');
  });

  it('edits made while the backup is written go into the backup too', async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const b = makeBackend(null);
    const saved = withBrowserStore(b, null);
    rows.set('cp', universe({ etag: '"e1"', dirty: true }));
    const store = workingOn(b, { ...buildState(['a', 'd']), _universeSlug: 'cp' });
    const write = b.saveToBrowserStorage;
    let once = false;
    b.saveToBrowserStorage = vi.fn(async (u, data) => {
      await write(u, data);
      if (!once) { once = true; store.edit({ ...buildState(['a', 'd', 'b']), _universeSlug: 'cp' }); }
    });
    const result = await b.resolveCloudClash('cp');
    expect(result.ok).toBe(true);
    expect(saved.size).toBe(1);
    expect(names(await b.loadFromBrowserStorage(b.getUniverse(result.backup)))).toEqual(['a', 'b', 'd']);
  });

  it("does nothing to another account's universe, or to one whose primary isn't the cloud", async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const b = makeBackend(null);
    withBrowserStore(b, null);
    workingOn(b, { ...buildState(['a', 'd']), _universeSlug: 'cp' });
    rows.set('cp', universe({ etag: '"e1"', accountId: 'acct-bob' }));
    expect((await b.resolveCloudClash('cp')).ok).toBe(false);
    rows.set('cp', { ...universe({ etag: '"e1"' }), sourceOfTruth: 'local' });
    expect((await b.resolveCloudClash('cp')).ok).toBe(false);
    expect([...rows.keys()]).toEqual(['cp']);
    expect(b.storeOperations.loadUniverseFromFile).not.toHaveBeenCalled();
  });

  it('an upload refused because another device saved first settles the clash the same way', async () => {
    const cloudState = buildState(['a', 'b', 'c']);
    globalThis.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'PUT') return new Response(JSON.stringify({ error: 'changed_elsewhere' }), { status: 412, headers: { 'Content-Type': 'application/json' } });
      if (String(url).includes('/v1/universes/')) return new Response(serializeRedstring(exportToRedstring(cloudState)), { status: 200, headers: { ETag: '"e2"' } });
      return new Response(JSON.stringify({ universes: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const b = makeBackend(null);
    withBrowserStore(b, null);
    rows.set('cp', universe({ etag: '"e1"', dirty: true }));
    const edited = { ...buildState(['a', 'd']), _universeSlug: 'cp' };
    const store = workingOn(b, edited);
    expect((await pushCloudNow(b, 'cp', edited)).error).toBe('changed_elsewhere');
    await vi.waitFor(() => expect(names(store.now())).toEqual(['a', 'b', 'c']));
    const backup = [...rows.values()].find((r) => r.slug !== 'cp');
    expect(names(await b.loadFromBrowserStorage(backup))).toEqual(['a', 'd']);
  });

  it("doesn't settle a clash by itself again within a minute of the last backup", async () => {
    globalThis.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'PUT') return new Response(JSON.stringify({ error: 'changed_elsewhere' }), { status: 412, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ universes: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const b = makeBackend(null);
    rows.set('cp', universe({ etag: '"e1"', dirty: true, lastBackup: { slug: 'old', name: 'Old', at: new Date().toISOString() } }));
    b.resolveCloudClash = vi.fn();
    expect((await pushCloudNow(b, 'cp', { ...buildState(['a']), _universeSlug: 'cp' })).error).toBe('changed_elsewhere');
    await new Promise((r) => setTimeout(r, 0));
    expect(b.resolveCloudClash).not.toHaveBeenCalled();
    expect(cloudStatusFor('cp').status).toBe('conflict');
  });

  it('an upload sent against a version this device has moved past is not a new clash', async () => {
    const b = makeBackend(null);
    withBrowserStore(b, null);
    rows.set('cp', universe({ etag: '"e1"', dirty: true }));
    globalThis.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'PUT') {
        // Meanwhile a settled clash moved this device to the cloud's version.
        rows.set('cp', universe({ etag: '"e2"', dirty: false }));
        return new Response(JSON.stringify({ error: 'changed_elsewhere' }), { status: 412, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ universes: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    b.resolveCloudClash = vi.fn();
    expect((await pushCloudNow(b, 'cp', { ...buildState(['a']), _universeSlug: 'cp' })).skipped).toBe('superseded');
    await new Promise((r) => setTimeout(r, 0));
    expect(b.resolveCloudClash).not.toHaveBeenCalled();
    expect(cloudStatusFor('cp').status).not.toBe('conflict');
  });

  it('an empty cloud copy still wins only with the backup kept', async () => {
    cloudAnswers(buildState([]), '"e2"');
    const device = buildState(['a', 'd']);
    const b = makeBackend(device);
    withBrowserStore(b, device);
    const u = universe({ etag: '"e1"', dirty: false });
    rows.set('cp', u);
    await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    const backup = [...rows.values()].find((r) => r.slug !== 'cp');
    expect(names(await b.loadFromBrowserStorage(backup))).toEqual(['a', 'd']);
  });

  it('opens offline from this device when the cloud is out of reach', async () => {
    globalThis.fetch = vi.fn(async () => { throw new TypeError('offline'); });
    const b = makeBackend(buildState(['a']));
    const u = universe({ etag: '"e1"' });
    rows.set('cp', u);
    const state = await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    expect(names(state)).toEqual(['a']);
    expect(cloudStatusFor('cp').status).toBe('offline');
  });

  it('throws rather than open empty when neither copy can be read', async () => {
    globalThis.fetch = vi.fn(async () => { throw new TypeError('offline'); });
    const b = makeBackend(null);
    const u = universe({});
    rows.set('cp', u);
    await expect(b._loadUniverseDataInner(u, { allowPermissionPrompt: false })).rejects.toMatchObject({ code: 'CLOUD_PRIMARY_UNAVAILABLE' });
  });
});

describe('uploads for a cloud-primary universe', () => {
  beforeEach(async () => {
    __setAccountsUrlForTests(BASE);
    __setSecretBackendForTests(null);
    localStorage.clear();
    __resetAccountsForTests({ open: () => {} });
    await setSecret(SESSION_SECRET, `rss_${'c'.repeat(43)}`);
    useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } } });
    __resetCloudSlotForTests({ delay: 10 });
  });

  it('marks edits as waiting until an upload lands, and uploads one at a time', async () => {
    let n = 0;
    const seenIfMatch = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'PUT') {
        seenIfMatch.push(init.headers['If-Match']);
        await new Promise((r) => setTimeout(r, 15));
        n += 1;
        return new Response(JSON.stringify({ universe: {} }), { status: 200, headers: { 'Content-Type': 'application/json', ETag: `"v${n}"` } });
      }
      // Anything else is the account read: the same account stays signed in.
      return new Response(JSON.stringify({ user: { id: 'acct-ada' }, identities: [], plan: { id: 'cloud' }, usage: { bytes: 0, universes: 1 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const rows = new Map([['u1', { slug: 'u1', name: 'One', sourceOfTruth: 'cloud', cloud: { enabled: true, slug: 'one', accountId: 'acct-ada', etag: '"v0"', lastSavedUserNodes: 1 } }]]);
    const b = { getUniverse: (s) => rows.get(s), updateUniverse: vi.fn(async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); }) };
    queueCloudPush(b, 'u1', buildState(['a']));
    await vi.waitFor(() => expect(rows.get('u1').cloud.dirty).toBe(true));
    // Two uploads started together still go one after the other, each with the version the last one left.
    await Promise.all([pushCloudNow(b, 'u1', buildState(['a', 'b'])), pushCloudNow(b, 'u1', buildState(['a', 'b', 'c']))]);
    // The queued save's upload is lined up behind those two; edits stay marked waiting until it lands.
    await vi.waitFor(() => expect(seenIfMatch).toHaveLength(3));
    await vi.waitFor(() => expect(rows.get('u1').cloud.dirty).toBe(false));
    expect(seenIfMatch).toEqual(['"v0"', '"v1"', '"v2"']);
  });
});
