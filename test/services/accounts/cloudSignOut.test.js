/**
 * Signing out on purpose, and a sign-in that ends on its own.
 *
 *  - On purpose: this account's cloud universes on the device are kept
 *    (closed until the same account signs in again) or removed from the
 *    device. Their cloud copies stay either way, and what's waiting is sent
 *    first.
 *  - Ended by the server (expired, revoked): nothing closes. Work goes on
 *    here and saves to the cloud again once the same account is back.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { universeBackend } from '../../../src/services/universeBackend.js';
import { exportToRedstring, importFromRedstring } from '../../../src/formats/redstringFormat.js';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import { __resetAccountsForTests, SESSION_SECRET, refreshAccount } from '../../../src/services/accounts/accountsClient.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import {
  prepareSignOut, closeCloudUniversesForSignOut, ownCloudUniverses, queueCloudPush, cloudStatusFor, __resetCloudSlotForTests
} from '../../../src/services/accounts/cloudSlot.js';
import { signOutHere } from '../../../src/components/settings/AccountSection.jsx';
import { setAppDialogHostMounted, useAppDialogStore, answerAppDialog, DISMISSED } from '../../../src/components/shared/appDialogs.js';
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

const signIn = (id) => useAccountStore.setState({ status: 'signed-in', me: { user: { id }, identities: [], plan: { id: 'cloud' } }, notice: null });
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

let online = true;
let putCount = 0;
function server() {
  globalThis.fetch = vi.fn(async (url, init = {}) => {
    const path = String(url).replace(BASE, '');
    if (!online && path.startsWith('/v1/universes/')) throw new TypeError('offline');
    if (init.method === 'PUT') { putCount += 1; return json(200, { universe: {} }, { ETag: `"v${putCount}"` }); }
    if (path === '/v1/auth/logout') return json(200, { signed_out: true });
    return json(200, { user: { id: useAccountStore.getState().me?.user?.id || ADA }, identities: [], plan: { id: 'cloud' } });
  });
}

const cloudUniverse = (slug, name, accountId, extra = {}) => [slug, {
  slug, name, sourceOfTruth: 'cloud', localFile: { enabled: false }, gitRepo: { enabled: false }, browserStorage: { enabled: true },
  cloud: { enabled: true, slug, accountId, etag: '"v0"', lastSavedUserNodes: 1 }, ...extra
}];

function fakeBackend(rows, active) {
  const b = Object.create(UniverseBackend.prototype);
  b.rows = new Map(rows);
  b.active = active;
  b.fileHandles = new Map();
  b.pendingConflict = null;
  b.pendingPrimarySelection = new Set();
  b.secondarySyncTimestamps = new Map();
  b.notifyStatus = vi.fn();
  b.loadFromBrowserStorage = vi.fn(async () => buildState(['kept-here']));
  b.loadFromGit = vi.fn(async () => { throw new Error('git must not be read'); });
  b.syncAndReturn = vi.fn(async (_u, state) => state);
  b.getUniverse = (slug) => b.rows.get(slug);
  b.getAllUniverses = () => [...b.rows.values()];
  b.getActiveUniverse = () => b.rows.get(b.active) || null;
  b.updateUniverse = vi.fn(async (slug, updates) => { b.rows.set(slug, { ...(b.rows.get(slug) || {}), ...updates }); });
  b.deleteUniverse = vi.fn(async (slug) => { b.rows.delete(slug); });
  b.switchActiveUniverse = vi.fn(async (slug) => { b.active = slug; });
  b.createUniverse = vi.fn(async (name) => { b.rows.set('blank', { slug: 'blank', name }); b.active = 'blank'; return { slug: 'blank' }; });
  return b;
}

/** Ada's two cloud universes, a local universe of hers with a cloud copy, and Bob's cloud universe, all on one computer. */
const computer = () => fakeBackend([
  cloudUniverse('journal', 'Journal', ADA),
  cloudUniverse('recipes', 'Recipes', ADA),
  ['notes', { slug: 'notes', name: 'Notes', sourceOfTruth: 'local', localFile: { enabled: true }, cloud: { enabled: true, slug: 'notes', accountId: ADA } }],
  cloudUniverse('bobs', 'Bob Map', BOB)
], 'journal');

beforeEach(async () => {
  __setAccountsUrlForTests(BASE);
  __setSecretBackendForTests(null);
  localStorage.clear();
  __resetAccountsForTests({ open: () => {} });
  await setSecret(SESSION_SECRET, `rss_${'c'.repeat(43)}`);
  __resetCloudSlotForTests({ delay: 5000 });
  online = true;
  putCount = 0;
  server();
  signIn(ADA);
});

afterEach(() => {
  __resetCloudSlotForTests();
  setAppDialogHostMounted(false);
  useAppDialogStore.setState({ queue: [] });
});

describe('signing out on purpose', () => {
  it("lists only this account's cloud universes, and sends what's waiting first", async () => {
    const b = computer();
    expect(ownCloudUniverses(b).map((u) => u.slug)).toEqual(['journal', 'recipes']);
    queueCloudPush(b, 'journal', { ...buildState(['a', 'b']), _universeSlug: 'journal' });
    await vi.waitFor(() => expect(b.getUniverse('journal').cloud.dirty).toBe(true));
    const { universes, unsent } = await prepareSignOut(b);
    expect(universes.map((u) => u.slug)).toEqual(['journal', 'recipes']);
    expect(putCount).toBe(1);
    expect(unsent).toEqual([]);
  });

  it('says which universes would lose changes when the last upload fails', async () => {
    const b = computer();
    online = false;
    queueCloudPush(b, 'recipes', { ...buildState(['a']), _universeSlug: 'recipes' });
    await vi.waitFor(() => expect(b.getUniverse('recipes').cloud.dirty).toBe(true));
    const { unsent } = await prepareSignOut(b);
    expect(unsent).toEqual([{ slug: 'recipes', name: 'Recipes' }]);
  });

  it('keep: they stay here closed, the open one switches away, and nothing else changes', async () => {
    const b = computer();
    const result = await closeCloudUniversesForSignOut(b, { remove: false });
    expect(result.closed).toEqual(['journal', 'recipes']);
    expect(b.getUniverse('journal').cloud.closed).toBe(true);
    expect(b.getUniverse('recipes').cloud.closed).toBe(true);
    expect(b.getUniverse('notes').cloud.closed).toBeUndefined();
    expect(b.getUniverse('bobs').cloud.closed).toBeUndefined();
    expect(b.deleteUniverse).not.toHaveBeenCalled();
    expect(b.active).toBe('notes');
    expect(cloudStatusFor('journal').status).toBe('closed');
  });

  it("keep: a closed universe opens for no one until Ada signs in again, then opens as usual", async () => {
    const b = computer();
    await closeCloudUniversesForSignOut(b, { remove: false });
    useAccountStore.setState({ status: 'signed-out', me: null });
    await expect(b._loadUniverseDataInner(b.getUniverse('journal'), { allowPermissionPrompt: false })).rejects.toMatchObject({ code: 'CLOUD_CLOSED_SIGNED_OUT' });
    signIn(BOB);
    await expect(b._loadUniverseDataInner(b.getUniverse('journal'), { allowPermissionPrompt: false })).rejects.toMatchObject({ code: 'CLOUD_CLOSED_SIGNED_OUT' });
    expect(b.loadFromBrowserStorage).not.toHaveBeenCalled();
    signIn(ADA);
    online = false; // opens from this device's copy, as any cloud universe offline does
    const state = await b._loadUniverseDataInner(b.getUniverse('journal'), { allowPermissionPrompt: false });
    expect(state.nodePrototypes.size).toBeGreaterThan(0);
    expect(b.getUniverse('journal').cloud.closed).toBeUndefined();
  });

  it('keep, with nothing else on the device: a new blank universe opens', async () => {
    const b = fakeBackend([cloudUniverse('journal', 'Journal', ADA)], 'journal');
    await closeCloudUniversesForSignOut(b, { remove: false });
    expect(b.createUniverse).toHaveBeenCalledWith('Untitled Universe');
  });

  it("remove: deletes this account's cloud universes from the device only", async () => {
    const b = computer();
    const result = await closeCloudUniversesForSignOut(b, { remove: true });
    expect(result.removed).toEqual(['journal', 'recipes']);
    expect(b.deleteUniverse.mock.calls.map(([slug]) => slug)).toEqual(['journal', 'recipes']);
    expect([...b.rows.keys()]).toEqual(['notes', 'bobs']);
    expect(putCount).toBe(0);
  });

  // A clash left a backup of Ada's Journal; Bob has one of his own.
  const withBackups = () => {
    const b = computer();
    const backup = (slug, name, of, accountId) => [slug, { slug, name, sourceOfTruth: 'browser', localFile: { enabled: false }, gitRepo: { enabled: false }, browserStorage: { enabled: true }, raw: { clashBackupOf: { slug: of, at: '2026-12-30T01:00:00Z', accountId } } }];
    for (const [slug, row] of [backup('journal-backup', 'Journal (backup, Dec 30)', 'journal', ADA), backup('bob-backup', 'Bob Map (backup, Dec 30)', 'bobs', BOB)]) b.rows.set(slug, row);
    return b;
  };

  it("a clash backup of Ada's universe goes with them: listed as unsent, removed with them", async () => {
    const b = withBackups();
    const { universes, unsent } = await prepareSignOut(b);
    expect(universes.map((u) => u.slug)).toEqual(['journal', 'recipes', 'journal-backup']);
    expect(unsent.map((u) => u.slug)).toEqual(['journal-backup']);
    await closeCloudUniversesForSignOut(b, { remove: true });
    expect([...b.rows.keys()].sort()).toEqual(['bob-backup', 'bobs', 'notes']);
  });

  it('kept, a clash backup closes too, and opens again only for the same account', async () => {
    const b = withBackups();
    b.active = 'journal-backup';
    const result = await closeCloudUniversesForSignOut(b, { remove: false });
    expect(result.closed).toContain('journal-backup');
    expect(b.active).toBe('notes');
    useAccountStore.setState({ status: 'signed-out', me: null });
    const closed = b.getUniverse('journal-backup');
    expect(closed.clashBackupOf.closed).toBe(true);
    await expect(b._loadUniverseDataInner(closed, { allowPermissionPrompt: false })).rejects.toMatchObject({ code: 'CLOUD_CLOSED_SIGNED_OUT' });
    signIn(BOB);
    await expect(b._loadUniverseDataInner(closed, { allowPermissionPrompt: false })).rejects.toMatchObject({ code: 'CLOUD_CLOSED_SIGNED_OUT' });
    expect(b.getUniverse('bob-backup').raw.clashBackupOf.closed).toBeUndefined();
  });

  it('the dialog: keep is one press; remove asks again and names what would be lost; closing it keeps you signed in', async () => {
    setAppDialogHostMounted(true);
    const answer = async (value) => {
      await vi.waitFor(() => expect(useAppDialogStore.getState().queue.length).toBeGreaterThan(0));
      const [q] = useAppDialogStore.getState().queue;
      answerAppDialog(q.id, value);
      return q;
    };

    // Closed without choosing: still signed in, nothing changed.
    const b = computer();
    let run = signOutHere({ backend: b });
    const first = await answer(DISMISSED);
    expect(first.message).toMatch(/2 universes saved in Redstring Cloud/);
    expect(await run).toEqual({ cancelled: true });
    expect(useAccountStore.getState().status).toBe('signed-in');
    expect(b.deleteUniverse).not.toHaveBeenCalled();

    // Remove, with an upload that couldn't go: the second question names it. Backing out changes nothing.
    online = false;
    queueCloudPush(b, 'recipes', { ...buildState(['a']), _universeSlug: 'recipes' });
    await vi.waitFor(() => expect(b.getUniverse('recipes').cloud.dirty).toBe(true));
    run = signOutHere({ backend: b });
    await answer(false);
    const second = await answer(false);
    expect(second.title).toMatch(/Remove 2 universes/);
    expect(second.message).toMatch(/“Recipes” has changes that haven't reached the cloud/);
    expect(await run).toEqual({ cancelled: true });
    expect(b.deleteUniverse).not.toHaveBeenCalled();
    expect(useAccountStore.getState().status).toBe('signed-in');

    // Remove, confirmed: removed here, then signed out.
    online = true;
    run = signOutHere({ backend: b });
    await answer(false);
    await answer(true);
    expect(await run).toEqual({ signedOut: true });
    expect([...b.rows.keys()]).toEqual(['notes', 'bobs']);
    expect(useAccountStore.getState().status).toBe('signed-out');
  });

  it('the dialog: keep closes them and signs out', async () => {
    setAppDialogHostMounted(true);
    const b = computer();
    const run = signOutHere({ backend: b });
    await vi.waitFor(() => expect(useAppDialogStore.getState().queue.length).toBe(1));
    answerAppDialog(useAppDialogStore.getState().queue[0].id, true);
    expect(await run).toEqual({ signedOut: true });
    expect(b.getUniverse('journal').cloud.closed).toBe(true);
    expect(useAccountStore.getState().status).toBe('signed-out');
  });
});

describe('a sign-in that ends on its own', () => {
  it('closes nothing, keeps the work here, and says so', async () => {
    const b = computer();
    globalThis.fetch = vi.fn(async () => json(401, { error: 'unauthorized' }));
    await refreshAccount();
    expect(useAccountStore.getState()).toMatchObject({ status: 'signed-out', me: null });
    expect(useAccountStore.getState().notice.text).toMatch(/stays on this device/);
    expect(await getSecret(SESSION_SECRET)).toBeFalsy();
    expect(b.getUniverse('journal').cloud.closed).toBeUndefined();
    // It opens from this device; uploads wait for the same account.
    const state = await b._loadUniverseDataInner(b.getUniverse('journal'), { allowPermissionPrompt: false });
    expect(state.nodePrototypes.size).toBeGreaterThan(0);
    expect(b.notifyStatus).toHaveBeenCalledWith('warning', expect.stringMatching(/Signed out of Redstring Cloud/));
  });
});
