import { describe, it, expect, beforeEach, vi } from 'vitest';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import * as cloudSlot from '../../../src/services/accounts/cloudSlot.js';
import {
  newUniverseStartsInCloud, createUniverseWhereDefault, getNewUniverseHome, setNewUniverseHome,
  __resetNewUniverseHomeForTests, stayedOnDeviceText
} from '../../../src/services/accounts/cloudDefault.js';

const me = (plan, used, extra = {}) => ({ user: { id: 'acct-ada' }, plan, usage: { universes: used, bytes: 0 }, ...extra });
const FREE = { id: 'free', max_universes: 1 };
const CLOUD = { id: 'cloud', max_universes: null };

beforeEach(() => {
  localStorage.clear();
  __resetNewUniverseHomeForTests();
  vi.restoreAllMocks();
});

describe('where a new universe starts', () => {
  it('in the cloud by default when signed in with room on the plan', () => {
    expect(getNewUniverseHome()).toBe('cloud');
    expect(newUniverseStartsInCloud({ status: 'signed-in', me: me(FREE, 0) })).toEqual({ cloud: true });
    expect(newUniverseStartsInCloud({ status: 'signed-in', me: me(CLOUD, 40) })).toEqual({ cloud: true });
  });

  it('on this device when signed out, when Settings says so, or when Free already holds its one', () => {
    expect(newUniverseStartsInCloud({ status: 'signed-out', me: null })).toEqual({ cloud: false, reason: 'signed_out' });
    expect(newUniverseStartsInCloud({ status: 'signed-in', me: me(CLOUD, 0) }, 'device')).toEqual({ cloud: false, reason: 'preference' });
    expect(newUniverseStartsInCloud({ status: 'signed-in', me: me(FREE, 1) })).toEqual({ cloud: false, reason: 'plan_full' });
    expect(newUniverseStartsInCloud({ status: 'signed-in', me: me(FREE, 3, { over_limit: { locked: [] } }) })).toEqual({ cloud: false, reason: 'over_limit' });
    expect(stayedOnDeviceText('plan_full')).toMatch(/one cloud universe/);
    expect(stayedOnDeviceText('preference')).toBeNull();
  });

  it('keeps the choice on this device', () => {
    setNewUniverseHome('device');
    expect(localStorage.getItem('redstring_new_universe_home')).toBe('device');
    __resetNewUniverseHomeForTests();
    expect(getNewUniverseHome()).toBe('device');
    setNewUniverseHome('nonsense');
    expect(getNewUniverseHome()).toBe('device');
  });

  it('makes it in the cloud, as its source of truth, when the default says so', async () => {
    useAccountStore.setState({ status: 'signed-in', me: me(FREE, 0) });
    const start = vi.spyOn(cloudSlot, 'startUniverseInCloud').mockImplementation(async (_b, { universeName, ensureUniverse }) => ({ slug: await ensureUniverse(universeName), cloudSlug: 'x' }));
    const create = vi.fn(async () => 'u1');
    expect(await createUniverseWhereDefault({}, 'Atlas', { create, getState: () => null })).toEqual({ slug: 'u1', cloud: true });
    expect(start).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('makes it here, once, when the cloud refuses or is out of reach', async () => {
    useAccountStore.setState({ status: 'signed-in', me: me(FREE, 0) });
    const create = vi.fn(async () => 'u1');
    vi.spyOn(cloudSlot, 'startUniverseInCloud').mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'cloud_name_taken' }));
    expect(await createUniverseWhereDefault({}, 'Atlas', { create })).toEqual({ slug: 'u1', cloud: false, reason: 'name_taken' });
    // Made, then the upload was refused: the same universe stays, not a second one.
    vi.spyOn(cloudSlot, 'startUniverseInCloud').mockImplementationOnce(async (_b, { universeName, ensureUniverse }) => {
      await ensureUniverse(universeName);
      throw Object.assign(new Error('limit'), { code: 'universe_limit', slug: 'u1' });
    });
    expect(await createUniverseWhereDefault({}, 'Atlas', { create })).toEqual({ slug: 'u1', cloud: false, reason: 'plan_full' });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("doesn't touch the cloud when signed out", async () => {
    useAccountStore.setState({ status: 'signed-out', me: null });
    const start = vi.spyOn(cloudSlot, 'startUniverseInCloud');
    expect(await createUniverseWhereDefault({}, 'Atlas', { create: async () => 'u1' })).toEqual({ slug: 'u1', cloud: false, reason: 'signed_out' });
    expect(start).not.toHaveBeenCalled();
  });
});
