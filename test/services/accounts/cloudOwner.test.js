/**
 * One account's cloud universe never reaches another account.
 *
 * The universe list lives on the device, so when a second person signs in on
 * the same computer they see the first person's universes there. Those
 * universes' cloud slots stay paused for them: nothing uploads, nothing is
 * read from their cloud under that name, a clash can't be "kept" into their
 * account, and a cloud-primary universe doesn't open. A slot linked before
 * owners were recorded gets an owner only from proof, never a guess.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { universeBackend } from '../../../src/services/universeBackend.js';
import { exportToRedstring, importFromRedstring } from '../../../src/formats/redstringFormat.js';
import { serializeRedstring } from '../../../src/formats/universeBytes.js';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import { __resetAccountsForTests, SESSION_SECRET, refreshAccount, signOut } from '../../../src/services/accounts/accountsClient.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import {
  attachCloud, pushCloudNow, queueCloudPush, readCloudCopy, openCloudUniverse, cloudOwnership, cloudStatusFor,
  markCloudConflict, __resetCloudSlotForTests
} from '../../../src/services/accounts/cloudSlot.js';
import { __setSecretBackendForTests, setSecret, getSecret } from '../../../src/utils/secureStore.js';

const UniverseBackend = Object.getPrototypeOf(universeBackend).constructor;
const BASE = 'https://accounts.example.test';
const ADA = 'acct-ada';
const BOB = 'acct-bob';

const buildState = (names) => {
  const nodePrototypes = new Map(names.map((n) => [n, { id: n, name: n, description: '', definitionGraphIds: [], abstractionChains: {} }]));
  const graphs = new Map([['g1', { id: 'g1', name: 'Main', description: '', instances: new Map(), edgeIds: [], definingNodeIds: [] }]]);
  const state = {
    graphs, nodePrototypes, edges: new Map(), openGraphIds: ['g1'], activeGraphId: 'g1', activeDefinitionNodeId: null,
    expandedGraphIds: new Set(), rightPanelTabs: [], savedNodeIds: new Set(), savedGraphIds: new Set(), showConnectionNames: false,
  };
  return importFromRedstring(exportToRedstring(state), {}).storeState;
};

const signIn = (id) => useAccountStore.setState({ status: 'signed-in', me: { user: { id }, identities: [], plan: { id: 'cloud' } } });

/** The server, as each account sees its own cloud. */
let clouds;
const requests = [];
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function fakeServer() {
  clouds = { [ADA]: new Map(), [BOB]: new Map() };
  let n = 0;
  globalThis.fetch = vi.fn(async (url, init = {}) => {
    const who = useAccountStore.getState().me?.user?.id;
    const mine = clouds[who] || new Map();
    const path = String(url).replace(BASE, '');
    requests.push({ who, method: init.method || 'GET', path, ifMatch: init.headers?.['If-Match'] || null });
    if (path === '/v1/universes') {
      return json(200, { universes: [...mine.entries()].map(([slug, u]) => ({ slug, name: slug, etag: u.etag.replace(/"/g, '') })) });
    }
    const slug = decodeURIComponent(path.replace('/v1/universes/', ''));
    if (init.method === 'PUT') {
      const existing = mine.get(slug);
      if (init.headers?.['If-Match'] && init.headers['If-Match'] !== existing?.etag) return json(412, { error: 'changed_elsewhere' });
      n += 1;
      const etag = `"${who}-v${n}"`;
      mine.set(slug, { etag, body: init.body });
      return json(existing ? 200 : 201, { universe: { slug } }, { ETag: etag });
    }
    if (path.startsWith('/v1/universes/')) {
      const u = mine.get(slug);
      return u ? new Response(u.body, { status: 200, headers: { ETag: u.etag } }) : json(404, { error: 'not_found' });
    }
    return json(200, { user: { id: who }, identities: [], plan: { id: 'cloud' }, usage: { bytes: 0, universes: 0 } });
  });
}

function fakeBackend(rows) {
  const b = Object.create(UniverseBackend.prototype);
  b.rows = new Map(rows);
  b.fileHandles = new Map();
  b.pendingConflict = null;
  b.pendingPrimarySelection = new Set();
  b.secondarySyncTimestamps = new Map();
  b.notifyStatus = vi.fn();
  b.loadFromBrowserStorage = vi.fn(async () => buildState(['ada-private']));
  b.loadFromGit = vi.fn(async () => { throw new Error('git must not be read'); });
  b.syncAndReturn = vi.fn(async (_u, state) => state);
  b.getUniverse = (slug) => b.rows.get(slug);
  b.getAllUniverses = () => [...b.rows.values()];
  b.updateUniverse = vi.fn(async (slug, updates) => { b.rows.set(slug, { ...(b.rows.get(slug) || {}), ...updates }); });
  b.switchActiveUniverse = vi.fn(async () => {});
  b.createUniverse = vi.fn(async (name) => {
    const slug = `new-${b.rows.size}`;
    b.rows.set(slug, { slug, name });
    return { slug };
  });
  b.storeOperations = { loadUniverseFromFile: vi.fn() };
  b.forceSave = vi.fn(async () => {});
  return b;
}

const puts = (who) => requests.filter((r) => r.method === 'PUT' && (!who || r.who === who));

/** Ada saves "Field Notes" to her cloud on this computer. */
async function adasUniverse(extra = {}) {
  signIn(ADA);
  const b = fakeBackend([['field', { slug: 'field', name: 'Field Notes', localFile: { enabled: false }, gitRepo: { enabled: false }, browserStorage: { enabled: true }, ...extra }]]);
  expect((await attachCloud(b, 'field', buildState(['ada-private']))).ok).toBe(true);
  // Let the account read that follows an upload land before anyone else signs in.
  await vi.waitFor(() => expect(requests.some((r) => r.path === '/v1/me')).toBe(true));
  await new Promise((r) => setTimeout(r, 10));
  return b;
}

beforeEach(async () => {
  __setAccountsUrlForTests(BASE);
  __setSecretBackendForTests(null);
  localStorage.clear();
  __resetAccountsForTests({ open: () => {} });
  await setSecret(SESSION_SECRET, `rss_${'c'.repeat(43)}`);
  __resetCloudSlotForTests({ delay: 5 });
  requests.length = 0;
  fakeServer();
});

afterEach(() => __resetCloudSlotForTests());

describe('a cloud universe belongs to the account that saved it', () => {
  it('records the owner when the slot is turned on', async () => {
    const b = await adasUniverse();
    expect(b.getUniverse('field').cloud).toMatchObject({ enabled: true, slug: 'field-notes', accountId: ADA });
    expect(cloudOwnership(b.getUniverse('field'))).toBe('mine');
    expect(clouds[ADA].has('field-notes')).toBe(true);
  });

  it("doesn't upload Ada's universe into Bob's cloud when Bob signs in on the same computer", async () => {
    const b = await adasUniverse();
    signIn(BOB);
    expect(cloudOwnership(b.getUniverse('field'))).toBe('other');
    queueCloudPush(b, 'field', buildState(['ada-private', 'more']));
    await vi.waitFor(() => expect(cloudStatusFor('field').status).toBe('other-account'));
    expect(await pushCloudNow(b, 'field', buildState(['ada-private', 'more']))).toEqual({ ok: false, skipped: 'other_account' });
    expect(puts(BOB)).toHaveLength(0);
    expect(clouds[BOB].size).toBe(0);
  });

  it('"Keep this one" on a clash writes nothing into the other account', async () => {
    const b = await adasUniverse();
    // Bob happens to have a universe with the same name; Ada's copy clashes with it.
    signIn(BOB);
    clouds[BOB].set('field-notes', { etag: '"bob-v1"', body: serializeRedstring(exportToRedstring(buildState(['bob-own']))) });
    markCloudConflict('field');
    expect(await pushCloudNow(b, 'field', buildState(['ada-private']), { replace: true })).toEqual({ ok: false, skipped: 'other_account' });
    expect(puts(BOB)).toHaveLength(0);
    expect(clouds[BOB].get('field-notes').etag).toBe('"bob-v1"');
  });

  it("won't turn the slot back on for Bob, or read Bob's cloud under Ada's name", async () => {
    const b = await adasUniverse();
    signIn(BOB);
    clouds[BOB].set('field-notes', { etag: '"bob-v1"', body: serializeRedstring(exportToRedstring(buildState(['bob-own']))) });
    await expect(attachCloud(b, 'field', buildState(['ada-private']), { replace: true })).rejects.toMatchObject({ code: 'other_account' });
    expect(b.getUniverse('field').cloud.accountId).toBe(ADA);
    const read = await readCloudCopy(b.getUniverse('field'), { backend: b });
    expect(read).toEqual({ state: 'unreachable', code: 'other_account' });
    expect(requests.filter((r) => r.who === BOB && r.path === '/v1/universes/field-notes')).toHaveLength(0);
  });

  it("doesn't open a cloud-primary universe of Ada's for Bob", async () => {
    const b = await adasUniverse({ sourceOfTruth: 'cloud' });
    signIn(BOB);
    await expect(b._loadUniverseDataInner(b.getUniverse('field'), { allowPermissionPrompt: false }))
      .rejects.toMatchObject({ code: 'CLOUD_OTHER_ACCOUNT' });
    expect(b.loadFromBrowserStorage).not.toHaveBeenCalled();
  });

  it("opening Bob's own cloud universe of the same name makes his own universe, not Ada's", async () => {
    const b = await adasUniverse();
    signIn(BOB);
    clouds[BOB].set('field-notes', { etag: '"bob-v1"', body: serializeRedstring(exportToRedstring(buildState(['bob-own']))) });
    const opened = await openCloudUniverse(b, 'field-notes', 'Field Notes');
    expect(opened.existing).toBeUndefined();
    expect(b.switchActiveUniverse).not.toHaveBeenCalled();
    expect(b.getUniverse(opened.slug).cloud).toMatchObject({ slug: 'field-notes', accountId: BOB, etag: '"bob-v1"' });
    expect(b.getUniverse('field').cloud.accountId).toBe(ADA);
  });

  it('carries on for Ada once she signs back in', async () => {
    const b = await adasUniverse();
    signIn(BOB);
    await pushCloudNow(b, 'field', buildState(['ada-private', 'more']));
    signIn(ADA);
    expect((await pushCloudNow(b, 'field', buildState(['ada-private', 'more']))).ok).toBe(true);
    expect(puts(ADA)).toHaveLength(2);
    expect(puts(BOB)).toHaveLength(0);
  });

  it('pushes nothing for an owned universe while no one is signed in', async () => {
    const b = await adasUniverse();
    useAccountStore.setState({ status: 'signed-out', me: null });
    expect(cloudOwnership(b.getUniverse('field'))).toBe('signed-out');
    expect((await pushCloudNow(b, 'field', buildState(['ada-private']))).ok).toBe(false);
    expect(puts()).toHaveLength(1);
  });
});

describe('a slot linked before owners were recorded', () => {
  const legacy = (cloud) => fakeBackend([['field', {
    slug: 'field', name: 'Field Notes', localFile: { enabled: false }, gitRepo: { enabled: false }, browserStorage: { enabled: true },
    cloud: { enabled: true, slug: 'field-notes', lastSavedUserNodes: 1, ...cloud }
  }]]);

  it('gets an owner only when the signed-in cloud holds exactly the version this device last saw', async () => {
    clouds[ADA].set('field-notes', { etag: '"ada-v7"', body: serializeRedstring(exportToRedstring(buildState(['ada-private']))) });
    const b = legacy({ etag: '"ada-v7"' });
    signIn(ADA);
    expect(cloudOwnership(b.getUniverse('field'))).toBe('unknown');
    expect((await pushCloudNow(b, 'field', buildState(['ada-private', 'more']))).ok).toBe(true);
    expect(b.getUniverse('field').cloud.accountId).toBe(ADA);
    expect(puts(ADA)[0].ifMatch).toBe('"ada-v7"');
  });

  it('stays paused, with no owner guessed, for an account that holds a different version or none', async () => {
    clouds[BOB].set('field-notes', { etag: '"bob-v1"', body: serializeRedstring(exportToRedstring(buildState(['bob-own']))) });
    const b = legacy({ etag: '"ada-v7"' });
    signIn(BOB);
    expect(await pushCloudNow(b, 'field', buildState(['ada-private']), { replace: true })).toEqual({ ok: false, skipped: 'owner_unknown' });
    expect(cloudStatusFor('field').status).toBe('owner-unknown');
    expect(b.getUniverse('field').cloud.accountId).toBeUndefined();
    expect(puts()).toHaveLength(0);

    // Never uploaded at all: nothing can prove whose it is.
    const fresh = legacy({ etag: null });
    expect(await pushCloudNow(fresh, 'field', buildState(['x']))).toEqual({ ok: false, skipped: 'owner_unknown' });
    expect(puts()).toHaveLength(0);
  });

  it("opens this device's copy without uploading, and says why", async () => {
    const b = legacy({ etag: '"ada-v7"' });
    b.rows.set('field', { ...b.getUniverse('field'), sourceOfTruth: 'cloud' });
    signIn(BOB);
    const state = await b._loadUniverseDataInner(b.getUniverse('field'), { allowPermissionPrompt: false });
    expect(state.nodePrototypes.size).toBeGreaterThan(0);
    expect(cloudStatusFor('field').status).toBe('owner-unknown');
    expect(b.notifyStatus).toHaveBeenCalledWith('warning', expect.stringMatching(/paused until the account that saved it signs in/));
    expect(puts()).toHaveLength(0);
  });

  it('can be saved again on purpose, which records the account doing it', async () => {
    const b = legacy({ etag: '"ada-v7"', enabled: false });
    signIn(BOB);
    expect((await attachCloud(b, 'field', buildState(['mine-now']))).ok).toBe(true);
    expect(b.getUniverse('field').cloud.accountId).toBe(BOB);
  });
});

describe('the account read during a switch', () => {
  it("doesn't put the old account back after signing out while it was on its way", async () => {
    signIn(ADA);
    let release;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).endsWith('/v1/me')) {
        await new Promise((r) => { release = r; });
        return json(200, { user: { id: ADA }, identities: [], plan: { id: 'cloud' } });
      }
      return json(200, {});
    });
    const reading = refreshAccount();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await signOut();
    release();
    await reading;
    expect(useAccountStore.getState()).toMatchObject({ status: 'signed-out', me: null });
  });

  it("a refusal for a session that's already been replaced doesn't sign the new one out", async () => {
    signIn(ADA);
    let release;
    globalThis.fetch = vi.fn(async () => {
      await new Promise((r) => { release = r; });
      return json(401, { error: 'unauthenticated' });
    });
    const reading = refreshAccount();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // A new sign-in lands while the old session's request is out.
    await setSecret(SESSION_SECRET, `rss_${'n'.repeat(43)}`);
    __resetAccountsForTests({ open: () => {} });
    signIn(BOB);
    release();
    await reading;
    expect(useAccountStore.getState()).toMatchObject({ status: 'signed-in', me: { user: { id: BOB } } });
    expect(await getSecret(SESSION_SECRET)).toBe(`rss_${'n'.repeat(43)}`);
  });
});
