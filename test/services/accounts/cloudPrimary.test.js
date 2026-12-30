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

  it("keeps this device's copy and flags a clash when both changed; nothing is uploaded", async () => {
    cloudAnswers(buildState(['a', 'b', 'c']), '"e2"');
    const b = makeBackend(buildState(['a', 'd']));
    const u = universe({ etag: '"e1"', dirty: true });
    rows.set('cp', u);
    const state = await b._loadUniverseDataInner(u, { allowPermissionPrompt: false });
    expect(names(state)).toEqual(['a', 'd']);
    expect(cloudStatusFor('cp').status).toBe('conflict');
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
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
