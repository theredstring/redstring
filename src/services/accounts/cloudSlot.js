/**
 * Redstring Cloud as a storage slot for a universe.
 *
 * A universe with the slot turned on keeps a copy in its owner's cloud
 * storage. The copy follows the universe's own saves: each successful save
 * queues a push, and pushes are coalesced so a burst of edits sends one
 * upload. The cloud copy is a secondary slot. It never decides what loads,
 * except as a last resort when every other slot fails, and for a universe
 * that was opened from the cloud and lives only in this browser.
 *
 * What is kept on the universe (universe.cloud, saved with the registry):
 *   enabled, slug (its name in the cloud), etag (of the copy last written or
 *   read), lastSaved, lastSavedUserNodes.
 * What is only live (useCloudSlotStore): status and the last error, for the UI.
 *
 * Safety, in the same spirit as the other slots:
 *  - Uploads carry If-Match with the etag this device last saw, so a copy
 *    changed on another device is never overwritten. That stops the slot
 *    with status 'conflict' until the person chooses.
 *  - An empty universe never replaces a cloud copy that had things in it.
 *  - Read-only universes, a pending slot conflict and signed-out sessions
 *    push nothing.
 *  - Attaching to a cloud name that already holds a copy asks first.
 */
import { create } from 'zustand';
import { exportToRedstring, importFromRedstring } from '../../formats/redstringFormat.js';
import { serializeRedstring, parseRedstringBytes } from '../../formats/universeBytes.js';
import { countUserPrototypes } from '../../formats/userDataCounts.js';
import useAccountStore from './accountStore.js';
import { uploadCloudCopy, downloadCloudCopy, listCloudUniverses, cloudSlugFor, AccountError } from './accountsClient.js';

export const CLOUD_PUSH_DELAY_MS = 4000;

/**
 * Live status per universe slug: { status: 'idle'|'saving'|'saved'|'conflict'|'error'|'offline'|'signed-out',
 * error, at, enabled? }. `enabled` is set when the slot is turned on or off here, so the UI shows the
 * change before the universe list next refreshes.
 */
export const useCloudSlotStore = create(() => ({ bySlug: {} }));

const setStatus = (slug, status, error = null, extra = {}) => {
  useCloudSlotStore.setState((s) => ({
    bySlug: { ...s.bySlug, [slug]: { ...(s.bySlug[slug] || {}), status, error, at: Date.now(), ...extra } }
  }));
};

export const cloudStatusFor = (slug) => useCloudSlotStore.getState().bySlug[slug] || { status: 'idle', error: null };

const signedIn = () => useAccountStore.getState().status === 'signed-in';

const pending = new Map(); // universe slug -> { timer, state }
let delayMs = CLOUD_PUSH_DELAY_MS;

/** Tests only. */
export function __resetCloudSlotForTests({ delay = CLOUD_PUSH_DELAY_MS } = {}) {
  for (const { timer } of pending.values()) clearTimeout(timer);
  pending.clear();
  delayMs = delay;
  useCloudSlotStore.setState({ bySlug: {} });
}

const cloudOf = (universe) => (universe?.cloud || universe?.raw?.cloud || null);

/** Called after a successful save of a universe. Coalesces, then pushes. */
export function queueCloudPush(backend, slug, state) {
  if (!slug || !state) return;
  const universe = backend.getUniverse?.(slug);
  if (!cloudOf(universe)?.enabled) return;
  const prior = pending.get(slug);
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(() => {
    pending.delete(slug);
    pushCloudNow(backend, slug, state).catch(() => { /* status already set */ });
  }, delayMs);
  pending.set(slug, { timer, state });
}

/** Push any queued copy now (before the page closes, or from a button). */
export async function flushCloudPushes(backend) {
  const jobs = [...pending.entries()];
  pending.clear();
  for (const [slug, { timer, state }] of jobs) {
    clearTimeout(timer);
    await pushCloudNow(backend, slug, state).catch(() => {});
  }
}

const statusForError = (error) => {
  const code = error?.code || 'request_failed';
  if (code === 'changed_elsewhere') return ['conflict', code];
  if (code === 'network_error') return ['offline', code];
  if (code === 'signed_out') return ['signed-out', code];
  return ['error', code];
};

/**
 * Write the universe's state to its cloud copy now.
 * @param {Object} [options]
 * @param {boolean} [options.replace] - write even over a copy changed elsewhere (the person chose to)
 * @returns {Promise<{ok: boolean, skipped?: string, error?: string}>}
 */
export async function pushCloudNow(backend, slug, state, { replace = false } = {}) {
  const universe = backend.getUniverse?.(slug);
  const cloud = cloudOf(universe);
  if (!cloud?.enabled || !cloud.slug) return { ok: false, skipped: 'not_enabled' };
  if (universe.readOnly || universe.raw?.readOnly) return { ok: false, skipped: 'read_only' };
  if (backend.pendingConflict?.universeSlug === slug) return { ok: false, skipped: 'conflict_pending' };
  if (!signedIn()) {
    setStatus(slug, 'signed-out');
    return { ok: false, skipped: 'signed_out' };
  }
  if (!replace && cloudStatusFor(slug).status === 'conflict') return { ok: false, skipped: 'conflict' };
  // A state stamped for another universe is never written under this one.
  if (!state || (state._universeSlug && state._universeSlug !== slug)) return { ok: false, skipped: 'wrong_universe' };

  const userNodes = countUserPrototypes(state);
  if (userNodes === 0 && (cloud.lastSavedUserNodes || 0) > 0) {
    // Same rule as every other slot: an empty state never replaces real content.
    setStatus(slug, 'error', 'empty_refused');
    return { ok: false, error: 'empty_refused' };
  }

  setStatus(slug, 'saving');
  try {
    const body = serializeRedstring(exportToRedstring(state));
    const { etag } = await uploadCloudCopy({
      slug: cloud.slug,
      name: universe.name || cloud.slug,
      body,
      etag: replace ? null : (cloud.etag || null)
    });
    await backend.updateUniverse(slug, {
      cloud: { ...cloud, etag: etag || null, lastSaved: new Date().toISOString(), lastSavedUserNodes: userNodes }
    }, { silent: true });
    setStatus(slug, 'saved');
    return { ok: true };
  } catch (error) {
    const [status, code] = statusForError(error);
    setStatus(slug, status, code);
    return { ok: false, error: code };
  }
}

/**
 * Turn the slot on for a universe and write its first copy.
 * When the cloud already holds a copy under that name, nothing is written and
 * { exists } comes back, so the caller can ask before replacing it.
 */
export async function attachCloud(backend, slug, state, { replace = false } = {}) {
  const universe = backend.getUniverse?.(slug);
  if (!universe) throw new AccountError('no_universe', 0);
  if (!signedIn()) throw new AccountError('signed_out', 401);
  const cloudSlug = cloudOf(universe)?.slug || cloudSlugFor(universe.name || slug);
  if (!replace) {
    const existing = (await listCloudUniverses()).find((u) => u.slug === cloudSlug);
    if (existing) return { ok: false, exists: existing };
  }
  const prior = cloudOf(universe) || {};
  await backend.updateUniverse(slug, { cloud: { ...prior, enabled: true, slug: cloudSlug, etag: null } });
  if (!state) {
    // Nothing loaded for it yet: its first save writes the first copy.
    setStatus(slug, 'idle', null, { enabled: true });
    return { ok: true, pending: true };
  }
  setStatus(slug, 'saving', null, { enabled: true });
  return pushCloudNow(backend, slug, state, { replace: true });
}

/**
 * Onboarding: the new universe starts with its copy in Redstring Cloud.
 * Refuses a name the cloud already holds (open that one instead), and turns
 * the slot back off when the first copy can't be written, so nothing keeps
 * failing in the background.
 */
export async function startUniverseInCloud(backend, { universeName, ensureUniverse, getState, reuseSlug = null }) {
  if (!signedIn()) throw new AccountError('signed_out', 401);
  const cloudSlug = cloudSlugFor(universeName);
  const reused = reuseSlug ? backend.getUniverse?.(reuseSlug) : null;
  if (cloudOf(reused)?.enabled && cloudOf(reused)?.slug === cloudSlug) return { slug: reuseSlug, cloudSlug };
  const existing = (await listCloudUniverses()).find((u) => u.slug === cloudSlug);
  if (existing) {
    throw Object.assign(new AccountError('cloud_name_taken', 409), { existingName: existing.name || cloudSlug });
  }
  const slug = await ensureUniverse(universeName, reuseSlug);
  const state = getState?.();
  const result = await attachCloud(backend, slug, state?._universeSlug === slug ? state : null, { replace: true });
  if (!result?.ok && result?.error) {
    await detachCloud(backend, slug);
    throw Object.assign(new AccountError(result.error, 0), { slug });
  }
  return { slug, cloudSlug };
}

/** Turn the slot off. The cloud copy stays; it can be deleted from Settings › Account. */
export async function detachCloud(backend, slug) {
  const universe = backend.getUniverse?.(slug);
  const cloud = cloudOf(universe);
  const queued = pending.get(slug);
  if (queued) {
    clearTimeout(queued.timer);
    pending.delete(slug);
  }
  if (!cloud) return;
  await backend.updateUniverse(slug, { cloud: { ...cloud, enabled: false } });
  setStatus(slug, 'idle', null, { enabled: false });
}

/** The cloud copy as store state, with the etag it was read at. Null when there is none. */
export async function loadFromCloud(universe) {
  const cloud = cloudOf(universe);
  if (!cloud?.enabled || !cloud.slug || !signedIn()) return null;
  try {
    const { bytes, etag } = await downloadCloudCopy(cloud.slug, { bytes: true });
    const data = await parseRedstringBytes(bytes);
    const { storeState } = importFromRedstring(data);
    return storeState ? { storeState, etag } : null;
  } catch (error) {
    const [status, code] = statusForError(error);
    setStatus(universe.slug, status, code);
    return null;
  }
}

/**
 * Open a cloud copy as a universe of its own, kept in this browser with the
 * cloud slot on. Nothing that already exists here is replaced.
 */
export async function openCloudUniverse(backend, cloudSlug, name, { asCopy = false } = {}) {
  // A universe here already saves to this cloud copy: go to it rather than
  // make a second one writing the same copy.
  if (!asCopy) {
    const already = (backend.getAllUniverses?.() || []).find((u) => cloudOf(u)?.enabled && cloudOf(u)?.slug === cloudSlug);
    if (already) {
      await backend.switchActiveUniverse(already.slug);
      return { slug: already.slug, existing: true };
    }
  }
  const { bytes, etag } = await downloadCloudCopy(cloudSlug, { bytes: true });
  const data = await parseRedstringBytes(bytes);
  const { storeState } = importFromRedstring(data);
  if (!storeState || (countUserPrototypes(storeState) === 0 && !storeState.graphs?.size)) {
    throw new AccountError('empty_cloud_copy', 0);
  }
  const created = await backend.createUniverse(name || cloudSlug, {
    enableGit: false,
    enableLocal: false,
    sourceOfTruth: 'browser',
    loadsOwnState: true
  });
  const slug = created?.slug;
  if (!slug) throw new AccountError('no_universe', 0);
  await backend.updateUniverse(slug, {
    cloud: { enabled: !asCopy, slug: cloudSlug, etag: etag || null, lastSaved: new Date().toISOString(), lastSavedUserNodes: countUserPrototypes(storeState) }
  });
  backend.storeOperations?.loadUniverseFromFile?.({ ...storeState, _universeSlug: slug });
  try {
    await backend.forceSave(slug, null, { skipGit: true });
  } catch { /* autosave retries */ }
  setStatus(slug, asCopy ? 'idle' : 'saved', null, { enabled: !asCopy });
  return { slug };
}

/** Plain words for the slot's statuses and errors. */
export function describeCloudStatus({ status, error } = {}) {
  switch (status) {
    case 'saving': return 'Saving to the cloud…';
    case 'saved': return 'Saved to the cloud';
    case 'offline': return "Couldn't reach Redstring Cloud. It will try again on the next save.";
    case 'signed-out': return 'Sign in to Redstring Cloud to keep saving here.';
    case 'conflict': return 'The cloud copy changed on another device. Choose which to keep.';
    case 'error':
      switch (error) {
        case 'empty_refused': return 'This universe is empty, so it was not saved over the cloud copy.';
        case 'universe_limit': return 'Your plan holds one cloud universe. Upgrade in Settings › Account for more.';
        case 'storage_limit': return 'Your cloud storage is full. Upgrade or free up space in Settings › Account.';
        case 'file_too_large': return 'This universe is too big to upload in one piece (95 MB at most for now).';
        case 'upload_in_progress': return 'Another upload is still finishing. It will try again on the next save.';
        default: return "Couldn't save to the cloud.";
      }
    default: return 'Keeps a copy in your Redstring Cloud storage.';
  }
}
