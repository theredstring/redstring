// @vitest-environment-options {"url":"http://localhost:4001/"}
/**
 * End to end: the app's accounts client and Account page against a running
 * Redstring accounts server, with every browser hop (sign-in pages, Stripe
 * Checkout) followed for real over HTTP.
 *
 * Skipped unless ACCOUNTS_E2E_URL points at a server. The accounts server
 * isn't in this repository; any server that implements
 * documentation/accounts/ACCOUNTS_API.md with its test providers works. For
 * Redstring's own: `npm run dev:e2e` in redstring-cloud, then
 *   ACCOUNTS_E2E_URL=http://localhost:8788 npx vitest run test/e2e/accounts
 */
import React from 'react';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import * as accounts from '../../../src/services/accounts/accountsClient.js';
import * as cloudSlot from '../../../src/services/accounts/cloudSlot.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import { __setSecretBackendForTests, getSecret } from '../../../src/utils/secureStore.js';

const SERVER = process.env.ACCOUNTS_E2E_URL;

// The browser, played by hand: follows redirects, keeps the one cookie the
// sign-in uses, and picks the test account on the fake provider page.
async function browseSignIn(startUrl, who) {
  const r1 = await fetch(startUrl, { redirect: 'manual' });
  expect(r1.status).toBe(302);
  const cookie = (r1.headers.get('set-cookie') || '').split(';')[0];
  const page = await (await fetch(r1.headers.get('location'))).text();
  const link = new RegExp(`id="${who}" href="([^"]+)"`).exec(page)[1].replace(/&amp;/g, '&');
  const r2 = await fetch(link, { redirect: 'manual', headers: { Cookie: cookie } });
  expect(r2.status).toBe(302);
  return r2.headers.get('location');
}

async function browseCheckout(checkoutUrl) {
  const id = new URL(checkoutUrl).pathname.split('/').pop();
  const r = await fetch(`${SERVER}/__fake/checkout/${id}/pay`, { method: 'POST', redirect: 'manual' });
  expect(r.status).toBe(303);
  return r.headers.get('location');
}

let opened = [];
const lastOpened = () => opened[opened.length - 1];

describe.skipIf(!SERVER)('accounts end to end', () => {
  beforeAll(() => {
    __setAccountsUrlForTests(SERVER);
  });

  beforeEach(() => {
    cleanup();
    opened = [];
    __setSecretBackendForTests(null);
    localStorage.clear();
    sessionStorage.clear();
    accounts.__resetAccountsForTests({ open: (url) => { opened.push(url); } });
    useAccountStore.setState({ status: 'idle', me: null, config: null, notice: null, busy: null });
  });

  async function signInAs(provider, who) {
    await accounts.startSignIn(provider, { from: 'settings' });
    const result = await accounts.completeSignIn(await browseSignIn(lastOpened(), who));
    expect(result.ok).toBe(true);
  }

  it('keeps a universe in the cloud slot, follows its saves, and stops on a copy changed elsewhere', async () => {
    // A fresh Google account for Bob, on the Free plan.
    await signInAs('google', 'as-bob');
    await accounts.deleteAccount();
    await signInAs('google', 'as-bob');
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });

    const state = (n) => ({
      graphs: new Map([['g1', { id: 'g1', name: 'Main', instances: new Map(), edgeIds: [] }]]),
      nodePrototypes: new Map(Array.from({ length: n }, (_, i) => [`t${i}`, { id: `t${i}`, name: `Thing ${i}` }])),
      edges: new Map()
    });
    const device = (cloud) => {
      const rows = new Map([['u1', { slug: 'u1', name: 'Cloud Map', ...(cloud ? { cloud } : {}) }]]);
      return { getUniverse: (s) => rows.get(s), updateUniverse: async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); } };
    };

    // This device turns the slot on, then saves twice.
    const laptop = device(null);
    expect((await cloudSlot.attachCloud(laptop, 'u1', state(2))).ok).toBe(true);
    cloudSlot.queueCloudPush(laptop, 'u1', state(5));
    await waitFor(() => expect(laptop.getUniverse('u1').cloud.lastSavedUserNodes).toBe(5));
    const [copy] = await accounts.listCloudUniverses();
    expect(copy).toMatchObject({ slug: 'cloud-map', name: 'Cloud Map' });
    expect(useAccountStore.getState().me.usage.universes).toBe(1);

    // Reading it back gives the five things.
    const read = await cloudSlot.loadFromCloud(laptop.getUniverse('u1'));
    expect(read.storeState.nodePrototypes.size).toBeGreaterThanOrEqual(5);

    // A second device that last saw the first copy can't write over the newer one.
    // The same account's phone, which last saw an older copy.
    const phone = device({ enabled: true, slug: 'cloud-map', accountId: useAccountStore.getState().me.user.id, etag: '"stale"', lastSavedUserNodes: 2 });
    phone.getUniverse('u1').slug = 'u1';
    expect((await cloudSlot.pushCloudNow(phone, 'u1', state(1))).error).toBe('changed_elsewhere');
    expect(cloudSlot.cloudStatusFor('u1').status).toBe('conflict');

    // Free holds one cloud universe: a second one is refused.
    const other = device(null);
    other.getUniverse('u1').name = 'Second Map';
    const second = await cloudSlot.attachCloud(other, 'u1', state(1));
    expect(second.error).toBe('universe_limit');

    await accounts.deleteAccount();
  });

  it('starts a universe in the cloud from onboarding, and refuses a name the cloud already has', async () => {
    await signInAs('github', 'as-bob');
    await accounts.deleteAccount();
    await signInAs('github', 'as-bob');
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
    const rows = new Map();
    const backend = { getUniverse: (s) => rows.get(s), updateUniverse: async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); } };
    const ensureUniverse = async (name) => { rows.set('first', { slug: 'first', name }); return 'first'; };
    const empty = { graphs: new Map(), nodePrototypes: new Map(), edges: new Map(), _universeSlug: 'first' };

    const started = await cloudSlot.startUniverseInCloud(backend, { universeName: 'Field Notes', ensureUniverse, getState: () => empty });
    expect(started).toEqual({ slug: 'first', cloudSlug: 'field-notes' });
    expect((await accounts.listCloudUniverses()).map((u) => u.slug)).toEqual(['field-notes']);

    // On another device: the same name is taken, so onboarding offers to open it instead.
    await expect(cloudSlot.startUniverseInCloud({ getUniverse: () => null, updateUniverse: async () => {} }, { universeName: 'Field Notes', ensureUniverse, getState: () => empty }))
      .rejects.toMatchObject({ code: 'cloud_name_taken' });
    await accounts.deleteAccount();
  });

  // Cy, not Ada: the other end-to-end file runs at the same time as Ada, and deleting an account there would sign this one out.
  it('new universes start in the cloud on Free until its one is used, then on this device', async () => {
    const { createUniverseWhereDefault, __resetNewUniverseHomeForTests } = await import('../../../src/services/accounts/cloudDefault.js');
    __resetNewUniverseHomeForTests();
    const rows = new Map();
    let active = null;
    const state = (slug) => ({
      _universeSlug: slug,
      graphs: new Map([['g1', { id: 'g1', name: 'Main', instances: new Map(), edgeIds: [] }]]),
      nodePrototypes: new Map([['t1', { id: 't1', name: 'Thing' }]]),
      edges: new Map()
    });
    const laptop = { getUniverse: (s) => rows.get(s), updateUniverse: async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); } };
    const create = async (name) => { const slug = name.toLowerCase(); rows.set(slug, { slug, name, sourceOfTruth: 'local' }); active = slug; return slug; };

    await signInAs('google', 'as-cy');
    await accounts.deleteAccount();
    await signInAs('google', 'as-cy');
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
    const first = await createUniverseWhereDefault(laptop, 'Atlas', { create, getState: () => state(active) });
    expect(first).toEqual({ slug: 'atlas', cloud: true });
    expect(rows.get('atlas')).toMatchObject({ sourceOfTruth: 'cloud', cloud: { enabled: true, slug: 'atlas' } });
    expect((await accounts.listCloudUniverses()).map((u) => u.slug)).toEqual(['atlas']);

    await accounts.refreshAccount();
    const second = await createUniverseWhereDefault(laptop, 'Basin', { create, getState: () => state(active) });
    expect(second).toEqual({ slug: 'basin', cloud: false, reason: 'plan_full' });
    expect(rows.get('basin').sourceOfTruth).toBe('local');
    expect(rows.get('basin').cloud).toBeUndefined();
    expect((await accounts.listCloudUniverses()).map((u) => u.slug)).toEqual(['atlas']);
    await accounts.deleteAccount();
  });

  it("one computer, two accounts: Cy's cloud universe never reaches Bob's cloud", async () => {
    const state = (n) => ({
      graphs: new Map([['g1', { id: 'g1', name: 'Main', instances: new Map(), edgeIds: [] }]]),
      nodePrototypes: new Map(Array.from({ length: n }, (_, i) => [`t${i}`, { id: `t${i}`, name: `Thing ${i}` }])),
      edges: new Map()
    });
    const rows = new Map([['u1', { slug: 'u1', name: 'Laptop Journal' }]]);
    const laptop = { getUniverse: (s) => rows.get(s), updateUniverse: async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); } };

    await signInAs('google', 'as-bob');
    await accounts.deleteAccount();
    await signInAs('google', 'as-cy');
    await accounts.deleteAccount();
    await signInAs('google', 'as-cy');
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
    expect((await cloudSlot.attachCloud(laptop, 'u1', state(3))).ok).toBe(true);
    const adaId = useAccountStore.getState().me.user.id;
    expect(rows.get('u1').cloud.accountId).toBe(adaId);

    // Ada signs out; Bob signs in on the same computer and has a journal of the same name.
    await accounts.signOut();
    await signInAs('google', 'as-bob');
    expect(useAccountStore.getState().me.user.id).not.toBe(adaId);
    const bobRows = new Map([['b1', { slug: 'b1', name: 'Laptop Journal' }]]);
    const bobs = { getUniverse: (s) => bobRows.get(s), updateUniverse: async (s, u) => { bobRows.set(s, { ...bobRows.get(s), ...u }); } };
    expect((await cloudSlot.attachCloud(bobs, 'b1', state(1))).ok).toBe(true);
    const bobEtag = (await accounts.listCloudUniverses())[0].etag;

    // Ada's universe saves, a forced "Keep this one" and turning it back on all stop before the server.
    expect(await cloudSlot.pushCloudNow(laptop, 'u1', state(4))).toEqual({ ok: false, skipped: 'other_account' });
    expect(await cloudSlot.pushCloudNow(laptop, 'u1', state(4), { replace: true })).toEqual({ ok: false, skipped: 'other_account' });
    await expect(cloudSlot.attachCloud(laptop, 'u1', state(4), { replace: true })).rejects.toMatchObject({ code: 'other_account' });
    expect(await cloudSlot.readCloudCopy(rows.get('u1'))).toEqual({ state: 'unreachable', code: 'other_account' });
    const bobCloud = await accounts.listCloudUniverses();
    expect(bobCloud).toHaveLength(1);
    expect(bobCloud[0].etag).toBe(bobEtag);

    // Back as Ada, her saves carry on to her own copy.
    await accounts.signOut();
    await signInAs('google', 'as-cy');
    expect((await cloudSlot.pushCloudNow(laptop, 'u1', state(4))).ok).toBe(true);
    expect((await accounts.listCloudUniverses()).map((u) => u.slug)).toEqual(['laptop-journal']);

    await accounts.deleteAccount();
    await signInAs('google', 'as-bob');
    await accounts.deleteAccount();
  });

  it('two devices with Cloud as primary: the newer cloud copy opens, and edits on both clash', async () => {
    await signInAs('google', 'as-cy');
    await accounts.deleteAccount();
    await signInAs('google', 'as-cy');
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
    const state = (n) => ({
      graphs: new Map([['g1', { id: 'g1', name: 'Main', instances: new Map(), edgeIds: [] }]]),
      nodePrototypes: new Map(Array.from({ length: n }, (_, i) => [`t${i}`, { id: `t${i}`, name: `Thing ${i}` }])),
      edges: new Map()
    });
    const device = () => {
      const rows = new Map([['u1', { slug: 'u1', name: 'Shared Map', sourceOfTruth: 'cloud' }]]);
      return { rows, getUniverse: (s) => rows.get(s), updateUniverse: async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); } };
    };

    // The laptop starts it in the cloud and saves three things.
    const laptop = device();
    expect((await cloudSlot.attachCloud(laptop, 'u1', state(3))).ok).toBe(true);

    // The phone has seen nothing yet: it opens the cloud copy.
    const phone = device();
    phone.rows.set('u1', { ...phone.rows.get('u1'), cloud: { enabled: true, slug: 'shared-map', accountId: useAccountStore.getState().me.user.id } });
    let read = await cloudSlot.readCloudCopy(phone.getUniverse('u1'));
    expect(cloudSlot.decideCloudLoad({ device: null, cloud: read, meta: phone.getUniverse('u1').cloud })).toEqual({ use: 'cloud' });
    phone.rows.set('u1', { ...phone.getUniverse('u1'), cloud: { ...phone.getUniverse('u1').cloud, etag: read.etag } });

    // The laptop saves again. The phone, with nothing waiting, takes the newer copy.
    expect((await cloudSlot.pushCloudNow(laptop, 'u1', state(5))).ok).toBe(true);
    read = await cloudSlot.readCloudCopy(phone.getUniverse('u1'));
    expect(cloudSlot.decideCloudLoad({ device: state(3), cloud: read, meta: phone.getUniverse('u1').cloud })).toEqual({ use: 'cloud' });
    expect(read.storeState.nodePrototypes.size).toBeGreaterThanOrEqual(5);

    // Both change it: the phone's upload is refused, and its next open is a clash.
    expect((await cloudSlot.pushCloudNow(laptop, 'u1', state(6))).ok).toBe(true);
    expect((await cloudSlot.pushCloudNow(phone, 'u1', state(4))).error).toBe('changed_elsewhere');
    read = await cloudSlot.readCloudCopy(phone.getUniverse('u1'));
    expect(cloudSlot.decideCloudLoad({ device: state(4), cloud: read, meta: { ...phone.getUniverse('u1').cloud, dirty: true } })).toEqual({ use: 'device', clash: true });

    await accounts.deleteAccount();
  });

  it('keeps earlier versions in the cloud: list them, restore one, open one as a copy', async () => {
    const clock = (body) => fetch(`${SERVER}/__fake/clock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      await signInAs('google', 'as-cy');
      await accounts.deleteAccount();
      await signInAs('google', 'as-cy');
      cloudSlot.__resetCloudSlotForTests({ delay: 10 });
      const state = (n) => ({
        graphs: new Map([['g1', { id: 'g1', name: 'Main', instances: new Map(), edgeIds: [] }]]),
        nodePrototypes: new Map(Array.from({ length: n }, (_, i) => [`t${i}`, { id: `t${i}`, name: `Thing ${i}` }])),
        edges: new Map()
      });
      const rows = new Map([['u1', { slug: 'u1', name: 'History Map', sourceOfTruth: 'cloud' }]]);
      let loaded = null;
      const b = {
        activeUniverseSlug: 'u1',
        getUniverse: (sl) => rows.get(sl),
        getAllUniverses: () => [...rows.values()],
        updateUniverse: async (sl, u) => { rows.set(sl, { ...(rows.get(sl) || {}), ...u }); },
        storeOperations: { loadUniverseFromFile: (st) => { loaded = st; } },
        forceSave: async (sl) => cloudSlot.pushCloudNow(b, sl, loaded),
        createUniverse: async (name) => { rows.set('copy', { slug: 'copy', name }); return { slug: 'copy' }; }
      };
      expect((await cloudSlot.attachCloud(b, 'u1', state(2))).ok).toBe(true);
      await clock({ advance_ms: 11 * 60 * 1000 });
      expect((await cloudSlot.pushCloudNow(b, 'u1', state(5))).ok).toBe(true);
      await clock({ advance_ms: 11 * 60 * 1000 });
      expect((await cloudSlot.pushCloudNow(b, 'u1', state(7))).ok).toBe(true);

      const history = await accounts.listCloudSnapshots('history-map');
      expect(history.length).toBe(2);
      const [newest, oldest] = history;
      expect(newest.saved_at).toBeGreaterThan(oldest.saved_at);

      // Restore the two-thing version: it becomes the current one, and the seven-thing one joins the history.
      await cloudSlot.restoreSnapshot(b, 'u1', oldest.id);
      const now = await cloudSlot.readCloudCopy(rows.get('u1'));
      expect(now.storeState.nodePrototypes.size).toBe(2);
      expect((await accounts.listCloudSnapshots('history-map')).length).toBeGreaterThanOrEqual(2);

      // Open the five-thing version beside it, saving nowhere in the cloud.
      const copy = await cloudSlot.openSnapshotAsCopy(b, 'u1', newest.id, 'Earlier');
      expect(copy.slug).toBe('copy');
      expect(loaded.nodePrototypes.size).toBe(5);
      expect(rows.get('copy').cloud).toBeUndefined();

      await accounts.deleteAccount();
    } finally {
      await clock({ reset: true });
    }
  });

  it('after a downgrade: universes are read-only until you pick one, and the notice shows', async () => {
    const fakeCall = (path, body) => fetch(`${SERVER}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await signInAs('google', 'as-bob');
    await accounts.deleteAccount();
    await signInAs('google', 'as-bob');
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
    await accounts.startCheckout('cloud');
    await browseCheckout(lastOpened());
    await accounts.refreshAccount();
    const state = (n) => ({
      graphs: new Map([['g1', { id: 'g1', name: 'Main', instances: new Map(), edgeIds: [] }]]),
      nodePrototypes: new Map(Array.from({ length: n }, (_, i) => [`t${i}`, { id: `t${i}`, name: `Thing ${i}` }])),
      edges: new Map()
    });
    const rows = new Map(['Alpha', 'Beta', 'Gamma'].map((name) => [name.toLowerCase(), { slug: name.toLowerCase(), name, sourceOfTruth: 'cloud' }]));
    const b = { getUniverse: (sl) => rows.get(sl), getAllUniverses: () => [...rows.values()], updateUniverse: async (sl, u) => { rows.set(sl, { ...rows.get(sl), ...u }); } };
    for (const slug of rows.keys()) expect((await cloudSlot.attachCloud(b, slug, state(2))).ok).toBe(true);

    const userId = useAccountStore.getState().me.user.id;
    await fakeCall('/__fake/subscription-event', { type: 'customer.subscription.deleted', latest: true, customer: `cus_${userId}`, price: 'price_cloud_test', user: userId, status: 'canceled' });
    await accounts.refreshAccount();
    const { me } = useAccountStore.getState();
    expect(me.plan.id).toBe('free');
    expect(me.over_limit.locked.map((u) => u.slug).sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(me.notices.map((n) => n.kind)).toEqual(['locked']);

    expect(await cloudSlot.pushCloudNow(b, 'beta', state(3))).toEqual({ ok: false, error: 'universe_locked' });
    expect(cloudSlot.cloudStatusFor('beta').status).toBe('locked');

    // The panel in Settings › Account: the notice, and a pick for each.
    const { default: CloudLimitPanel } = await import('../../../src/components/settings/CloudLimitPanel.jsx');
    render(<CloudLimitPanel me={me} />);
    expect(screen.getByText(/Pick the one that keeps Redstring Cloud below/)).toBeTruthy();
    expect(screen.getAllByText('Keep this one')).toHaveLength(3);
    fireEvent.click(screen.getAllByText('Keep this one')[1]);
    await waitFor(() => expect(useAccountStore.getState().me.over_limit.kept.length).toBe(1));
    const keptSlug = useAccountStore.getState().me.over_limit.kept[0];
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
    expect((await cloudSlot.pushCloudNow(b, keptSlug, state(4))).ok).toBe(true);
    const other = [...rows.keys()].find((sl) => sl !== keptSlug);
    expect((await cloudSlot.pushCloudNow(b, other, state(4))).error).toBe('universe_locked');

    const notice = useAccountStore.getState().me.notices[0];
    await accounts.dismissNotice(notice.id);
    expect(useAccountStore.getState().me.notices).toEqual([]);

    await accounts.deleteAccount();
  });

  it('links GitHub to a Google account from the signed-in app, then unlinks it', async () => {
    // Clear out any GitHub-only account for Bob, and start Bob's Google account fresh.
    await signInAs('github', 'as-bob');
    await accounts.deleteAccount();
    await signInAs('google', 'as-bob');
    await accounts.deleteAccount();
    await signInAs('google', 'as-bob');

    await accounts.linkProvider('github');
    const back = await browseSignIn(lastOpened(), 'as-bob');
    expect(back).toContain('rs_linked=github');
    const result = await accounts.completeSignIn(back);
    expect(result).toMatchObject({ ok: true, linked: 'github' });
    expect(useAccountStore.getState().me.identities.map((i) => i.provider).sort()).toEqual(['github', 'google']);

    // GitHub now signs in to the same account.
    const id = useAccountStore.getState().me.user.id;
    await accounts.signOut();
    await signInAs('github', 'as-bob');
    expect(useAccountStore.getState().me.user.id).toBe(id);

    await accounts.unlinkProvider('google');
    expect(useAccountStore.getState().me.identities.map((i) => i.provider)).toEqual(['github']);
    await accounts.deleteAccount();
  });

  it('signs in with GitHub, sees the Free plan, and keeps one universe in the cloud', async () => {
    await accounts.startSignIn('github', { from: 'onboarding' });
    let back = await browseSignIn(lastOpened(), 'as-ada');
    expect(back.startsWith('http://localhost:4001/#rs_login=')).toBe(true);

    let result = await accounts.completeSignIn(back);
    expect(result).toEqual({ ok: true, from: 'onboarding' });
    if (useAccountStore.getState().me.plan.id !== 'free') {
      // An earlier run left this test account paid; start it over.
      await accounts.deleteAccount();
      await accounts.startSignIn('github', { from: 'onboarding' });
      back = await browseSignIn(lastOpened(), 'as-ada');
      result = await accounts.completeSignIn(back);
      expect(result.ok).toBe(true);
    }
    const { me } = useAccountStore.getState();
    expect(useAccountStore.getState().status).toBe('signed-in');
    expect(me.identities.map((i) => i.provider)).toContain('github');

    // Replaying the same return does nothing: the code and the state are spent.
    expect((await accounts.completeSignIn(back)).ok).toBe(false);

    // Start clean for this account's cloud.
    for (const u of await accounts.listCloudUniverses()) await accounts.deleteCloudCopy(u.slug);

    const first = await accounts.uploadCloudCopy({ slug: 'ideas', name: 'Ideas', text: '{"format":"redstring-v4"}' });
    expect(first.universe.slug).toBe('ideas');
    const { text } = await accounts.downloadCloudCopy('ideas');
    expect(text).toBe('{"format":"redstring-v4"}');

    // Free keeps one universe.
    await expect(accounts.uploadCloudCopy({ slug: 'second', name: 'Second', text: '{}' })).rejects.toMatchObject({ code: 'universe_limit' });

    // A stale copy can't overwrite a newer one.
    await accounts.uploadCloudCopy({ slug: 'ideas', name: 'Ideas', text: '{"v":2}', etag: first.etag });
    await expect(accounts.uploadCloudCopy({ slug: 'ideas', name: 'Ideas', text: '{"v":3}', etag: first.etag })).rejects.toMatchObject({ code: 'changed_elsewhere' });
  });

  it('upgrades to Cloud through checkout, then has room for more universes', async () => {
    await accounts.startSignIn('google');
    await accounts.completeSignIn(await browseSignIn(lastOpened(), 'as-bob'));
    if (useAccountStore.getState().me.plan.id !== 'free') {
      // A previous run left this test account paid; start it over.
      await accounts.deleteAccount();
      await accounts.startSignIn('google');
      await accounts.completeSignIn(await browseSignIn(lastOpened(), 'as-bob'));
    }
    expect(useAccountStore.getState().me.plan.id).toBe('free');

    await accounts.startCheckout('cloud');
    // Stripe's own host, or the local server's own page when it serves test checkout (npm run dev:accounts).
    expect(['checkout.stripe.com', new URL(SERVER).hostname]).toContain(new URL(lastOpened()).hostname);
    const success = await browseCheckout(lastOpened());
    expect(success).toBe('http://localhost:4001/?billing=success');

    await accounts.refreshAccount();
    const { plan } = useAccountStore.getState().me;
    expect(plan.id).toBe('cloud');
    expect(plan.max_universes).toBe(null);

    // Already paying: a second checkout is refused; the billing portal opens instead.
    await expect(accounts.startCheckout('pro')).rejects.toMatchObject({ code: 'use_billing_portal' });
    await accounts.openBillingPortal();
    expect(['billing.stripe.com', new URL(SERVER).hostname]).toContain(new URL(lastOpened()).hostname);

    await accounts.uploadCloudCopy({ slug: 'one', name: 'One', text: '{}' });
    await accounts.uploadCloudCopy({ slug: 'two', name: 'Two', text: '{}' });
    expect((await accounts.listCloudUniverses()).length).toBeGreaterThanOrEqual(2);

    // Deleting the account cancels the plan and empties the cloud.
    await accounts.deleteAccount();
    expect(useAccountStore.getState().status).toBe('signed-out');
  });

  it('shows the account on Settings → Account and signs out from there', async () => {
    const { default: AccountSection } = await import('../../../src/components/settings/AccountSection.jsx');
    await accounts.startSignIn('github');
    await accounts.completeSignIn(await browseSignIn(lastOpened(), 'as-ada'));

    const token = await getSecret(accounts.SESSION_SECRET);
    render(<AccountSection />);
    expect(await screen.findByText('Ada Test')).toBeTruthy();
    expect(await screen.findByText(/of 50 MB used/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(useAccountStore.getState().status).toBe('signed-out'));
    expect(await screen.findByText('Continue with GitHub')).toBeTruthy();

    // Signed out on the server too: the old token no longer works.
    const r = await fetch(`${SERVER}/v1/me`, { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(401);
  });

  it('a cancelled sign-in leaves the app signed out with no error shown', async () => {
    await accounts.startSignIn('google');
    const r1 = await fetch(lastOpened(), { redirect: 'manual' });
    const cookie = (r1.headers.get('set-cookie') || '').split(';')[0];
    const page = await (await fetch(r1.headers.get('location'))).text();
    const cancel = /id="cancel" href="([^"]+)"/.exec(page)[1].replace(/&amp;/g, '&');
    const r2 = await fetch(cancel, { redirect: 'manual', headers: { Cookie: cookie } });
    const result = await accounts.completeSignIn(r2.headers.get('location'));
    expect(result).toMatchObject({ ok: false, error: 'cancelled' });
    expect(useAccountStore.getState().notice).toBe(null);
  });
});
