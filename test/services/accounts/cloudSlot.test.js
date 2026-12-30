import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import { __resetAccountsForTests, SESSION_SECRET } from '../../../src/services/accounts/accountsClient.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import {
  queueCloudPush, pushCloudNow, attachCloud, detachCloud, cloudStatusFor, __resetCloudSlotForTests, startUniverseInCloud
} from '../../../src/services/accounts/cloudSlot.js';
import { __setSecretBackendForTests, setSecret } from '../../../src/utils/secureStore.js';

const BASE = 'https://accounts.example.test';
const TOKEN = `rss_${'c'.repeat(43)}`;

const makeState = (names) => ({
  graphs: new Map([['g1', { id: 'g1', name: 'Graph1', instances: new Map(), edgeIds: [] }]]),
  nodePrototypes: new Map(names.map((n) => [n, { id: n, name: n }])),
  edges: new Map()
});

const jsonResponse = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function fakeBackend(cloud) {
  const universes = new Map([['u1', { slug: 'u1', name: 'My Map', ...(cloud ? { cloud } : {}) }]]);
  return {
    pendingConflict: null,
    getUniverse: (slug) => universes.get(slug),
    updateUniverse: vi.fn(async (slug, updates) => { universes.set(slug, { ...universes.get(slug), ...updates }); })
  };
}

const puts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT');

beforeEach(async () => {
  __setAccountsUrlForTests(BASE);
  __setSecretBackendForTests(null);
  localStorage.clear();
  __resetAccountsForTests({ open: () => {} });
  await setSecret(SESSION_SECRET, TOKEN);
  useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } }, config: null, notice: null, busy: null });
  __resetCloudSlotForTests({ delay: 20 });
  globalThis.fetch = vi.fn(async (url, init) => {
    if (init?.method === 'PUT') return jsonResponse(201, { universe: { slug: 'my-map' } }, { ETag: '"e2"' });
    if (String(url).endsWith('/v1/universes')) return jsonResponse(200, { universes: [] });
    return jsonResponse(200, { user: { id: 'acct-ada' }, identities: [], plan: { id: 'free' }, usage: { bytes: 0, universes: 0 } });
  });
});

afterEach(() => {
  __resetCloudSlotForTests();
});

describe('Redstring Cloud slot', () => {
  it('turns on, writes the universe as bytes, and keeps the new etag', async () => {
    const backend = fakeBackend(null);
    const result = await attachCloud(backend, 'u1', makeState(['a', 'b']));
    expect(result.ok).toBe(true);
    const [url, init] = puts()[0];
    expect(url).toBe(`${BASE}/v1/universes/my-map`);
    expect(ArrayBuffer.isView(init.body)).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(init.body))).toBeTypeOf('object');
    expect(init.headers['If-Match']).toBeUndefined();
    expect(backend.getUniverse('u1').cloud).toMatchObject({ enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: '"e2"', lastSavedUserNodes: 2 });
  });

  it('asks before taking over a cloud name that already holds a copy', async () => {
    fetch.mockImplementation(async (url) => (String(url).endsWith('/v1/universes')
      ? jsonResponse(200, { universes: [{ slug: 'my-map', name: 'my-map' }] })
      : jsonResponse(500, {})));
    const backend = fakeBackend(null);
    const result = await attachCloud(backend, 'u1', makeState(['a']));
    expect(result.exists.slug).toBe('my-map');
    expect(puts()).toHaveLength(0);
    expect(backend.getUniverse('u1').cloud).toBeUndefined();
  });

  it('coalesces saves into one upload that sends the last etag it saw', async () => {
    const backend = fakeBackend({ enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: '"e1"', lastSavedUserNodes: 1 });
    queueCloudPush(backend, 'u1', makeState(['a']));
    queueCloudPush(backend, 'u1', makeState(['a', 'b']));
    queueCloudPush(backend, 'u1', makeState(['a', 'b', 'c']));
    await vi.waitFor(() => expect(cloudStatusFor('u1').status).toBe('saved'));
    expect(puts()).toHaveLength(1);
    expect(puts()[0][1].headers['If-Match']).toBe('"e1"');
    expect(backend.getUniverse('u1').cloud.lastSavedUserNodes).toBe(3);
  });

  it('never replaces a cloud copy that has things with an empty universe', async () => {
    const backend = fakeBackend({ enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: '"e1"', lastSavedUserNodes: 40 });
    const result = await pushCloudNow(backend, 'u1', makeState([]));
    expect(result.error).toBe('empty_refused');
    expect(puts()).toHaveLength(0);
  });

  it('stops on a copy changed elsewhere, and only writes over it when asked to', async () => {
    fetch.mockImplementation(async (url, init) => (init?.method === 'PUT' && init.headers['If-Match']
      ? jsonResponse(412, { error: 'changed_elsewhere' })
      : init?.method === 'PUT' ? jsonResponse(200, { universe: {} }, { ETag: '"e9"' }) : jsonResponse(200, {})));
    const backend = fakeBackend({ enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: '"old"', lastSavedUserNodes: 1 });
    expect((await pushCloudNow(backend, 'u1', makeState(['a']))).error).toBe('changed_elsewhere');
    expect(cloudStatusFor('u1').status).toBe('conflict');
    // Later saves wait for the person's choice.
    expect((await pushCloudNow(backend, 'u1', makeState(['a', 'b']))).skipped).toBe('conflict');
    const replaced = await pushCloudNow(backend, 'u1', makeState(['a', 'b']), { replace: true });
    expect(replaced.ok).toBe(true);
    expect(backend.getUniverse('u1').cloud.etag).toBe('"e9"');
  });

  it('pushes nothing when signed out, read only, slot off or a slot conflict is open', async () => {
    const on = { enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: null };
    useAccountStore.setState({ status: 'signed-out' });
    expect((await pushCloudNow(fakeBackend(on), 'u1', makeState(['a']))).skipped).toBe('signed_out');
    useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } } });
    const other = await pushCloudNow(fakeBackend(on), 'u1', { ...makeState(['a']), _universeSlug: 'u2' });
    expect(other.skipped).toBe('wrong_universe');
    const ro = fakeBackend(on);
    ro.getUniverse('u1').readOnly = true;
    expect((await pushCloudNow(ro, 'u1', makeState(['a']))).skipped).toBe('read_only');
    const pending = fakeBackend(on);
    pending.pendingConflict = { universeSlug: 'u1' };
    expect((await pushCloudNow(pending, 'u1', makeState(['a']))).skipped).toBe('conflict_pending');
    const off = fakeBackend({ ...on, enabled: false });
    queueCloudPush(off, 'u1', makeState(['a']));
    await new Promise((r) => setTimeout(r, 40));
    expect(puts()).toHaveLength(0);
  });

  it('turning it off cancels a queued upload and keeps the cloud copy', async () => {
    const backend = fakeBackend({ enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: '"e1"' });
    queueCloudPush(backend, 'u1', makeState(['a']));
    await detachCloud(backend, 'u1');
    await new Promise((r) => setTimeout(r, 40));
    expect(puts()).toHaveLength(0);
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(backend.getUniverse('u1').cloud.enabled).toBe(false);
  });
});

describe('starting a universe in the cloud from onboarding', () => {
  const backendFor = () => {
    const rows = new Map();
    return {
      rows,
      getUniverse: (slug) => rows.get(slug),
      updateUniverse: vi.fn(async (slug, updates) => { rows.set(slug, { ...rows.get(slug), ...updates }); }),
      ensureUniverse: vi.fn(async (name, reuse) => { const slug = reuse || 'new-uni'; if (!rows.has(slug)) rows.set(slug, { slug, name }); return slug; })
    };
  };

  it('creates the universe with the slot on and writes its first copy', async () => {
    const b = backendFor();
    const state = { ...makeState([]), _universeSlug: 'new-uni' };
    const result = await startUniverseInCloud(b, { universeName: 'Field Notes', ensureUniverse: b.ensureUniverse, getState: () => state });
    expect(result).toEqual({ slug: 'new-uni', cloudSlug: 'field-notes' });
    expect(b.rows.get('new-uni').cloud).toMatchObject({ enabled: true, slug: 'field-notes', accountId: 'acct-ada', etag: '"e2"' });
    expect(puts()).toHaveLength(1);
  });

  it("doesn't write another universe's state; the first save does it", async () => {
    const b = backendFor();
    const result = await startUniverseInCloud(b, { universeName: 'Field Notes', ensureUniverse: b.ensureUniverse, getState: () => ({ ...makeState(['x']), _universeSlug: 'some-other' }) });
    expect(result.slug).toBe('new-uni');
    expect(puts()).toHaveLength(0);
    expect(b.rows.get('new-uni').cloud.enabled).toBe(true);
  });

  it('refuses a name the cloud already holds, before making anything', async () => {
    fetch.mockImplementation(async (url) => (String(url).endsWith('/v1/universes')
      ? jsonResponse(200, { universes: [{ slug: 'field-notes', name: 'Field Notes' }] })
      : jsonResponse(500, {})));
    const b = backendFor();
    await expect(startUniverseInCloud(b, { universeName: 'Field Notes', ensureUniverse: b.ensureUniverse, getState: () => null }))
      .rejects.toMatchObject({ code: 'cloud_name_taken', existingName: 'Field Notes' });
    expect(b.ensureUniverse).not.toHaveBeenCalled();
  });

  it('turns the slot back off when the plan has no room', async () => {
    fetch.mockImplementation(async (url, init) => (init?.method === 'PUT'
      ? jsonResponse(403, { error: 'universe_limit' })
      : String(url).endsWith('/v1/universes') ? jsonResponse(200, { universes: [] }) : jsonResponse(200, {})));
    const b = backendFor();
    const state = { ...makeState([]), _universeSlug: 'new-uni' };
    await expect(startUniverseInCloud(b, { universeName: 'Second', ensureUniverse: b.ensureUniverse, getState: () => state }))
      .rejects.toMatchObject({ code: 'universe_limit', slug: 'new-uni' });
    expect(b.rows.get('new-uni').cloud.enabled).toBe(false);
  });
});

describe('the cloud slot on a universe record', () => {
  it('survives normalising, so it is kept with the universe list', async () => {
    const { universeBackend } = await import('../../../src/services/universeBackend.js');
    const cloud = { enabled: true, slug: 'my-map', accountId: 'acct-ada', etag: '"e1"', lastSaved: '2026-12-29T00:00:00.000Z', lastSavedUserNodes: 3 };
    const once = universeBackend.safeNormalizeUniverse({ slug: 'u1', name: 'My Map', cloud });
    expect(once.cloud).toEqual(cloud);
    // As saveToStorage writes it and loadFromStorage reads it back.
    const again = universeBackend.safeNormalizeUniverse(JSON.parse(JSON.stringify(once)));
    expect(again.cloud).toEqual(cloud);
    expect(universeBackend.safeNormalizeUniverse({ slug: 'u2', name: 'Plain' }).cloud).toBeUndefined();
  });
});
