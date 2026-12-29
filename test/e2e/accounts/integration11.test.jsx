// @vitest-environment-options {"url":"http://localhost:4001/"}
/**
 * Redstring 1.1 together: a universe that uses canvas views, has its own id
 * and universe Thing, and lists its format features, goes through the
 * Redstring Cloud slot and back, against a running accounts server.
 *
 * Skipped unless ACCOUNTS_E2E_URL points at a server (see accountsFlow.test.jsx).
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { waitFor } from '@testing-library/react';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import * as accounts from '../../../src/services/accounts/accountsClient.js';
import * as cloudSlot from '../../../src/services/accounts/cloudSlot.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import { __setSecretBackendForTests } from '../../../src/utils/secureStore.js';
import { SAMPLES } from '../../fixtures/format-changes/samples.js';
import { ensureUniverseThing, mintUniverseId, deriveNewUniverse } from '../../../src/formats/universeIdentity.js';
import { exportToRedstring } from '../../../src/formats/redstringFormat.js';
import { serializeRedstring } from '../../../src/formats/universeBytes.js';
import { LATEST_FORMAT_REVISION } from '../../../src/formats/formatChanges.js';

const SERVER = process.env.ACCOUNTS_E2E_URL;

async function browseSignIn(startUrl, who) {
  const r1 = await fetch(startUrl, { redirect: 'manual' });
  const cookie = (r1.headers.get('set-cookie') || '').split(';')[0];
  const page = await (await fetch(r1.headers.get('location'))).text();
  const link = new RegExp(`id="${who}" href="([^"]+)"`).exec(page)[1].replace(/&amp;/g, '&');
  const r2 = await fetch(link, { redirect: 'manual', headers: { Cookie: cookie } });
  return r2.headers.get('location');
}

let opened = [];

const oneOneState = () => {
  const { state } = SAMPLES['canvas-views']();
  state.universeId = mintUniverseId();
  ensureUniverseThing(state, { name: 'Pressure notes' });
  return state;
};

const device = (cloud) => {
  const rows = new Map([['u1', { slug: 'u1', name: 'Pressure notes', ...(cloud ? { cloud } : {}) }]]);
  return { getUniverse: (s) => rows.get(s), updateUniverse: async (s, u) => { rows.set(s, { ...rows.get(s), ...u }); } };
};

describe.skipIf(!SERVER)('Redstring 1.1 through the cloud slot', () => {
  beforeAll(() => __setAccountsUrlForTests(SERVER));

  beforeEach(async () => {
    opened = [];
    __setSecretBackendForTests(null);
    localStorage.clear();
    sessionStorage.clear();
    accounts.__resetAccountsForTests({ open: (url) => { opened.push(url); } });
    useAccountStore.setState({ status: 'idle', me: null, config: null, notice: null, busy: null });
    for (let i = 0; i < 2; i += 1) {
      await accounts.startSignIn('google', { from: 'settings' });
      expect((await accounts.completeSignIn(await browseSignIn(opened[opened.length - 1], 'as-ada'))).ok).toBe(true);
      if (i === 0) await accounts.deleteAccount(); // start Ada fresh
    }
    cloudSlot.__resetCloudSlotForTests({ delay: 10 });
  });

  it('keeps views, list order, the universe id and its Thing, and the feature list through a cloud save and reopen', async () => {
    const state = oneOneState();
    const laptop = device(null);
    expect((await cloudSlot.attachCloud(laptop, 'u1', state)).ok).toBe(true);

    const back = await cloudSlot.loadFromCloud(laptop.getUniverse('u1'));
    const s = back.storeState;
    expect(s.universeId).toBe(state.universeId);
    expect(s.universeThingId).toBe(state.universeThingId);
    expect(s.nodePrototypes.get(state.universeThingId)?.name).toBe('Pressure notes');
    expect(s.graphs.get('g-main').instances.get('i-a').view).toBe('list');
    expect(s.graphs.get('g-main').instances.get('i-b').view).toBe('text');
    expect(s.graphs.get('g-def').listOrder).toEqual(['i-d-c', 'i-d-b']);

    // What the cloud holds says what it is made of.
    const { text } = await accounts.downloadCloudCopy(laptop.getUniverse('u1').cloud.slug);
    const doc = JSON.parse(text);
    expect(doc.metadata.features).toEqual(expect.arrayContaining(['canvas-views', 'universe-identity']));
    expect(doc.metadata.formatRevision).toBe(LATEST_FORMAT_REVISION);
  });

  it('counts the upload against the plan, and frees it when the copy is deleted', async () => {
    const state = oneOneState();
    const laptop = device(null);
    const before = (await accounts.refreshAccount()).usage;
    expect((await cloudSlot.attachCloud(laptop, 'u1', state)).ok).toBe(true);
    const size = serializeRedstring(exportToRedstring(state)).length ?? serializeRedstring(exportToRedstring(state)).byteLength;
    const after = (await accounts.refreshAccount()).usage;
    expect(after.universes).toBe(before.universes + 1);
    const grew = (after.bytes ?? after.storageBytes) - (before.bytes ?? before.storageBytes);
    expect(grew).toBeGreaterThan(0);
    expect(Math.abs(grew - size)).toBeLessThan(size * 0.5 + 1024);

    // A second save of the same universe replaces, it doesn't add.
    state.nodePrototypes.set('p-extra', { id: 'p-extra', name: 'Extra', definitionGraphIds: [] });
    const savedThings = laptop.getUniverse('u1').cloud.lastSavedUserNodes;
    cloudSlot.queueCloudPush(laptop, 'u1', state);
    await waitFor(() => expect(laptop.getUniverse('u1').cloud.lastSavedUserNodes).toBe(savedThings + 1));
    const again = (await accounts.refreshAccount()).usage;
    expect(again.universes).toBe(after.universes);
    expect((again.bytes ?? again.storageBytes)).toBeLessThan((after.bytes ?? after.storageBytes) * 1.5);

    await accounts.deleteCloudCopy(laptop.getUniverse('u1').cloud.slug);
    const freed = (await accounts.refreshAccount()).usage;
    expect(freed.universes).toBe(before.universes);
    expect((freed.bytes ?? freed.storageBytes)).toBe((before.bytes ?? before.storageBytes));
  });

  it('a universe derived as a copy keeps where it came from through the cloud', async () => {
    const state = oneOneState();
    const origin = state.universeId;
    deriveNewUniverse(state);
    const laptop = device(null);
    expect((await cloudSlot.attachCloud(laptop, 'u1', state)).ok).toBe(true);
    const s = (await cloudSlot.loadFromCloud(laptop.getUniverse('u1'))).storeState;
    expect(s.universeId).not.toBe(origin);
    expect(s.universeDerivedFrom).toBe(origin);
  });
});
