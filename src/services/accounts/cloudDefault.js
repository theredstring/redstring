/**
 * Where a universe you create starts (Settings › Account › New universes).
 * A preference of this device, not of the universe.
 *
 * - 'cloud' (the default): signed in, a new universe starts with Redstring
 *   Cloud as its source of truth, while the plan has room for it. Free holds
 *   one cloud universe; past that, a new universe stays on this device, and
 *   says why.
 * - 'device': new universes start on this device, as without an account.
 *
 * Only creating a universe from scratch follows this. Opening a file,
 * linking a repository or importing keeps the place you chose.
 */
import useAccountStore from './accountStore.js';
import { startUniverseInCloud } from './cloudSlot.js';

export const NEW_UNIVERSE_HOMES = ['cloud', 'device'];
export const DEFAULT_NEW_UNIVERSE_HOME = 'cloud';

const STORAGE_KEY = 'redstring_new_universe_home';

const readStored = () => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return NEW_UNIVERSE_HOMES.includes(saved) ? saved : DEFAULT_NEW_UNIVERSE_HOME;
  } catch {
    return DEFAULT_NEW_UNIVERSE_HOME;
  }
};

let home = readStored();
const listeners = new Set();

/** @returns {'cloud'|'device'} */
export const getNewUniverseHome = () => home;

/** @param {'cloud'|'device'} next */
export function setNewUniverseHome(next) {
  if (!NEW_UNIVERSE_HOMES.includes(next) || next === home) return;
  home = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch { /* kept for this session */ }
  for (const listener of listeners) {
    try { listener(next); } catch (error) { console.warn('[cloudDefault] listener failed:', error); }
  }
}

/** @returns {Function} unsubscribe */
export function subscribeNewUniverseHome(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function __resetNewUniverseHomeForTests() {
  home = readStored();
  listeners.clear();
}

/**
 * Whether a new universe starts in the cloud now. Pure apart from the
 * preference: `account` is the account store's state.
 *
 * @returns {{ cloud: boolean, reason?: 'signed_out'|'preference'|'plan_full'|'over_limit' }}
 */
export function newUniverseStartsInCloud(account = useAccountStore.getState(), preference = home) {
  if (account?.status !== 'signed-in' || !account?.me?.user?.id) return { cloud: false, reason: 'signed_out' };
  if (preference !== 'cloud') return { cloud: false, reason: 'preference' };
  const me = account.me;
  if (me.over_limit) return { cloud: false, reason: 'over_limit' };
  const max = me.plan?.max_universes;
  const used = me.usage?.universes ?? 0;
  if (max != null && used >= max) return { cloud: false, reason: 'plan_full' };
  return { cloud: true };
}

/** One line for after creating, when the preference was Cloud but the universe stayed here. */
export function stayedOnDeviceText(reason) {
  switch (reason) {
    case 'plan_full': return 'Your plan holds one cloud universe, so this one is on this device. Upgrade in Settings › Account to keep more in the cloud.';
    case 'over_limit': return 'Your cloud is over your plan’s limits, so this one is on this device.';
    case 'name_taken': return 'Your cloud already has a universe with this name, so this one is on this device.';
    case 'cloud_error': return "Couldn't reach Redstring Cloud, so this one is on this device. You can save it to the cloud from its Storage.";
    default: return null;
  }
}

/**
 * Create a universe from scratch where the preference says. `create(name)`
 * makes it on this device and returns its slug; when it goes to the cloud,
 * the cloud becomes its source of truth with the same universe.
 *
 * @returns {Promise<{ slug: string, cloud: boolean, reason?: string }>}
 */
export async function createUniverseWhereDefault(backend, name, { create, getState }) {
  const choice = newUniverseStartsInCloud();
  if (!choice.cloud) {
    const slug = await create(name);
    return { slug, cloud: false, reason: choice.reason };
  }
  let made = null;
  try {
    const result = await startUniverseInCloud(backend, {
      universeName: name,
      ensureUniverse: async (n) => { made = await create(n); return made; },
      getState
    });
    return { slug: result.slug, cloud: true };
  } catch (error) {
    // A name the cloud already has, or the cloud out of reach: the universe is
    // made here (or kept here, if it already was) and says why.
    const slug = made || error?.slug || await create(name);
    const reason = error?.code === 'cloud_name_taken' ? 'name_taken'
      : error?.code === 'universe_limit' ? 'plan_full'
        : error?.code === 'over_limit' || error?.code === 'universe_locked' ? 'over_limit'
          : 'cloud_error';
    return { slug, cloud: false, reason };
  }
}
