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
 *   enabled, slug (its name in the cloud), accountId (the Redstring account
 *   whose cloud holds it), etag (of the copy last written or read), lastSaved,
 *   lastSavedUserNodes, dirty.
 *
 * One account's cloud universe never reaches another account. The universe
 * list lives on the device, so a second person signing in on the same
 * computer sees the first person's universes there; their slots stay paused
 * (status 'other-account'): nothing uploads, nothing is read from the second
 * account's cloud under that name, and a clash can't be resolved by writing
 * the first account's universe into the second account. A slot linked before
 * owners were recorded ('owner-unknown') is paused the same way until the
 * signed-in account proves it holds that exact version (its cloud copy has
 * the etag this device last saw); no owner is ever guessed.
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
import { uploadCloudCopy, downloadCloudCopy, listCloudUniverses, cloudSlugFor, AccountError, downloadCloudSnapshot } from './accountsClient.js';

export const CLOUD_PUSH_DELAY_MS = 4000;
/** A clash found while uploading settles itself at most this often; past that, by hand. */
export const CLASH_BACKUP_GAP_MS = 60 * 1000;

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

/** The signed-in account's id, or null. */
export const currentAccountId = () => {
  const s = useAccountStore.getState();
  return s.status === 'signed-in' && typeof s.me?.user?.id === 'string' && s.me.user.id ? s.me.user.id : null;
};

const bareEtag = (etag) => (typeof etag === 'string' ? etag.replace(/^W\//, '').replace(/^"|"$/g, '') : null);

/**
 * Whose cloud a universe's slot belongs to, against who is signed in now.
 * @returns {'none'|'mine'|'other'|'unknown'|'signed-out'}
 *   none: no cloud slot. unknown: linked before owners were recorded.
 *   signed-out: has an owner, and no one is signed in.
 */
export function cloudOwnership(universe) {
  const cloud = cloudOf(universe);
  if (!cloud?.slug) return 'none';
  if (!cloud.accountId) return 'unknown';
  const me = currentAccountId();
  if (!me) return 'signed-out';
  return cloud.accountId === me ? 'mine' : 'other';
}

/**
 * cloudOwnership, after trying once to settle an unknown owner from proof:
 * the signed-in account's cloud holds a copy under this name with exactly the
 * etag this device last saw. Records the owner only then.
 */
async function settleOwner(backend, slug) {
  const universe = backend.getUniverse?.(slug);
  const owner = cloudOwnership(universe);
  if (owner !== 'unknown') return owner;
  const me = currentAccountId();
  const cloud = cloudOf(universe);
  if (!me || !bareEtag(cloud?.etag)) return 'unknown';
  let proven = false;
  try {
    proven = (await listCloudUniverses()).some((u) => u.slug === cloud.slug && bareEtag(u.etag) === bareEtag(cloud.etag));
  } catch { return 'unknown'; }
  if (!proven) return 'unknown';
  const latest = cloudOf(backend.getUniverse?.(slug)) || cloud;
  await backend.updateUniverse(slug, { cloud: { ...latest, accountId: me } }, { silent: true });
  return 'mine';
}

const OWNER_STOP = {
  other: { status: 'other-account', code: 'other_account' },
  unknown: { status: 'owner-unknown', code: 'owner_unknown' }
};

const pending = new Map(); // universe slug -> { timer, state }
const inflight = new Map(); // universe slug -> the upload running now, so uploads go one at a time
const outstanding = new Map(); // universe slug -> uploads started and not yet finished, the running one included

/** The slot's source-of-truth value, beside 'local', 'git' and 'browser'. */
export const CLOUD_SOURCE = 'cloud';
export const isCloudPrimary = (universe) => (universe?.sourceOfTruth || universe?.raw?.sourceOfTruth) === CLOUD_SOURCE;
let delayMs = CLOUD_PUSH_DELAY_MS;

/** Tests only. */
export function __resetCloudSlotForTests({ delay = CLOUD_PUSH_DELAY_MS } = {}) {
  for (const { timer } of pending.values()) clearTimeout(timer);
  pending.clear();
  inflight.clear();
  outstanding.clear();
  delayMs = delay;
  useCloudSlotStore.setState({ bySlug: {} });
}

const cloudOf = (universe) => (universe?.cloud || universe?.raw?.cloud || null);

/** Called after a successful save of a universe. Coalesces, then pushes. */
export function queueCloudPush(backend, slug, state) {
  if (!slug || !state) return;
  const universe = backend.getUniverse?.(slug);
  const cloud = cloudOf(universe);
  if (!cloud?.enabled) return;
  // This device now holds edits the cloud hasn't had. Kept with the universe,
  // so a load after a restart knows not to take a changed cloud copy over them.
  if (!cloud.dirty) {
    Promise.resolve(backend.updateUniverse?.(slug, { cloud: { ...cloud, dirty: true } }, { silent: true })).catch(() => {});
  }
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
  if (code === 'other_account') return ['other-account', code];
  if (code === 'universe_locked') return ['locked', code];
  if (code === 'owner_unknown') return ['owner-unknown', code];
  return ['error', code];
};

/**
 * Write the universe's state to its cloud copy now.
 * @param {Object} [options]
 * @param {boolean} [options.replace] - write even over a copy changed elsewhere (the person chose to)
 * @returns {Promise<{ok: boolean, skipped?: string, error?: string}>}
 */
export function pushCloudNow(backend, slug, state, options = {}) {
  const before = inflight.get(slug) || Promise.resolve();
  outstanding.set(slug, (outstanding.get(slug) || 0) + 1);
  const run = before.catch(() => {}).then(() => pushOnce(backend, slug, state, options));
  inflight.set(slug, run);
  run.finally(() => {
    outstanding.set(slug, Math.max(0, (outstanding.get(slug) || 1) - 1));
    if (inflight.get(slug) === run) inflight.delete(slug);
  }).catch(() => {});
  return run;
}

async function pushOnce(backend, slug, state, { replace = false } = {}) {
  const universe = backend.getUniverse?.(slug);
  const cloud = cloudOf(universe);
  if (!cloud?.enabled || !cloud.slug) return { ok: false, skipped: 'not_enabled' };
  if (universe.readOnly || universe.raw?.readOnly) return { ok: false, skipped: 'read_only' };
  if (backend.pendingConflict?.universeSlug === slug) return { ok: false, skipped: 'conflict_pending' };
  if (!signedIn()) {
    setStatus(slug, 'signed-out');
    return { ok: false, skipped: 'signed_out' };
  }
  // Before anything else, replacing included: only the owning account writes.
  const owner = await settleOwner(backend, slug);
  if (owner !== 'mine') {
    const stop = OWNER_STOP[owner] || { status: 'signed-out', code: 'signed_out' };
    setStatus(slug, stop.status, stop.code);
    return { ok: false, skipped: stop.code };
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
    const latest = cloudOf(backend.getUniverse?.(slug)) || cloud;
    await backend.updateUniverse(slug, {
      cloud: {
        ...latest,
        etag: etag || null,
        lastSaved: new Date().toISOString(),
        lastSavedUserNodes: userNodes,
        // Still waiting if a newer save is queued, or another upload is lined up behind this one.
        dirty: pending.has(slug) || (outstanding.get(slug) || 0) > 1
      }
    }, { silent: true });
    setStatus(slug, 'saved');
    return { ok: true };
  } catch (error) {
    const [status, code] = statusForError(error);
    if (status === 'conflict' && !replace) {
      const now = cloudOf(backend.getUniverse?.(slug));
      // Sent against a version this device has since moved past (a clash already settled): not a new clash.
      if ((now?.etag || null) !== (cloud.etag || null)) {
        setStatus(slug, 'idle');
        return { ok: false, skipped: 'superseded' };
      }
      setStatus(slug, status, code);
      // Cloud is the source of truth: its copy wins, with this device's edits kept as a backup universe.
      // Not again within a minute of the last backup: a server that keeps refusing
      // shouldn't fill this device with backups. The slot offers it by hand then.
      const lastBackupAt = Date.parse(now?.lastBackup?.at || '') || 0;
      const recent = Date.now() - lastBackupAt < CLASH_BACKUP_GAP_MS;
      if (!recent && isCloudPrimary(backend.getUniverse?.(slug)) && typeof backend.resolveCloudClash === 'function') {
        Promise.resolve().then(() => backend.resolveCloudClash(slug)).catch(() => {});
      }
      return { ok: false, error: code };
    }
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
  const me = currentAccountId();
  if (!signedIn() || !me) throw new AccountError('signed_out', 401);
  // Another account's universe stays with that account; make a copy to save it to yours.
  if (cloudOwnership(universe) === 'other') throw new AccountError('other_account', 403);
  const cloudSlug = cloudOf(universe)?.slug || cloudSlugFor(universe.name || slug);
  if (!replace) {
    const existing = (await listCloudUniverses()).find((u) => u.slug === cloudSlug);
    if (existing) return { ok: false, exists: existing };
  }
  const prior = cloudOf(universe) || {};
  await backend.updateUniverse(slug, { cloud: { ...prior, enabled: true, slug: cloudSlug, etag: null, accountId: me } });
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
  if (!signedIn() || !currentAccountId()) throw new AccountError('signed_out', 401);
  const cloudSlug = cloudSlugFor(universeName);
  const reused = reuseSlug ? backend.getUniverse?.(reuseSlug) : null;
  if (cloudOf(reused)?.enabled && cloudOf(reused)?.slug === cloudSlug && cloudOwnership(reused) === 'mine') return { slug: reuseSlug, cloudSlug };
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
  // Started in the cloud, the cloud is its primary.
  await backend.updateUniverse(slug, { sourceOfTruth: CLOUD_SOURCE }, { silent: true });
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
  // The primary moves to this device's file, or the repository, or browser
  // storage, so the universe never points at a slot that's off. A repository
  // that was a one-way copy syncs both ways again as the primary.
  const repoLinked = !!(universe.gitRepo?.linkedRepo || universe.raw?.gitRepo?.linkedRepo);
  const fileLinked = !!(universe.localFile?.enabled || universe.raw?.localFile?.enabled);
  const next = fileLinked ? 'local' : repoLinked ? 'git' : 'browser';
  const primary = isCloudPrimary(universe) ? { sourceOfTruth: next } : {};
  await backend.updateUniverse(slug, { cloud: { ...cloud, enabled: false }, ...primary });
  const engine = backend.gitSyncEngines?.get?.(slug);
  if (engine && primary.sourceOfTruth) {
    engine.setMirror?.(false);
    try { engine.setSourceOfTruth?.(next === 'git' ? 'git' : 'local'); } catch { /* engine keeps its mode */ }
  }
  setStatus(slug, 'idle', null, { enabled: false });
}

/** The UI's live note that the primary moved, before the universe list refreshes. */
export const noteCloudPrimary = (slug, primary) => setStatus(slug, cloudStatusFor(slug).status || 'idle', cloudStatusFor(slug).error || null, { primary });

export const markCloudConflict = (slug) => setStatus(slug, 'conflict', 'changed_elsewhere');
export const noteCloudSaved = (slug) => setStatus(slug, 'saved', null);
export const markCloudOffline = (slug, code = 'network_error') => setStatus(slug, code === 'signed_out' ? 'signed-out' : 'offline', code);

/**
 * Read the cloud copy for a load, saying why when there isn't one.
 * @returns {Promise<{state: 'ok', storeState, etag} | {state: 'missing'} | {state: 'unreachable', code}>}
 */
export async function readCloudCopy(universe, { backend = null } = {}) {
  const cloud = cloudOf(universe);
  if (!cloud?.enabled || !cloud.slug) return { state: 'unreachable', code: 'not_enabled' };
  if (!signedIn()) return { state: 'unreachable', code: 'signed_out' };
  const owner = backend && universe?.slug ? await settleOwner(backend, universe.slug) : cloudOwnership(universe);
  if (owner !== 'mine') {
    const stop = OWNER_STOP[owner] || { status: 'signed-out', code: 'signed_out' };
    setStatus(universe.slug, stop.status, stop.code);
    return { state: 'unreachable', code: stop.code };
  }
  try {
    const { bytes, etag } = await downloadCloudCopy(cloud.slug, { bytes: true });
    const data = await parseRedstringBytes(bytes);
    const { storeState } = importFromRedstring(data);
    if (!storeState) return { state: 'unreachable', code: 'unreadable' };
    return { state: 'ok', storeState, etag: etag || null };
  } catch (error) {
    if (error?.code === 'not_found') return { state: 'missing' };
    return { state: 'unreachable', code: error?.code || 'network_error' };
  }
}

/**
 * Which copy a cloud-primary universe opens with. Pure.
 *
 *  - Cloud unreachable or signed out: this device's copy; uploads wait.
 *  - No cloud copy yet: this device's copy, uploaded.
 *  - No copy on this device: the cloud's.
 *  - Cloud unchanged since this device last saw it: this device's copy (it
 *    may hold edits not yet uploaded; those are sent).
 *  - Cloud changed and nothing waiting here: the cloud's.
 *  - Cloud changed and edits waiting here: a clash. This device's copy opens,
 *    nothing is uploaded, and the person chooses.
 *  - A cloud copy with no things never replaces a device copy that has some:
 *    treated as a clash too.
 *
 * @returns {{ use: 'device'|'cloud'|'none', push?: boolean, clash?: boolean, offline?: string }}
 */
export function decideCloudLoad({ device, cloud, meta }) {
  const deviceThings = device ? countUserPrototypes(device) : 0;
  if (cloud.state === 'unreachable') return device ? { use: 'device', offline: cloud.code } : { use: 'none', offline: cloud.code };
  if (cloud.state === 'missing') return device ? { use: 'device', push: true } : { use: 'none' };
  if (!device) return { use: 'cloud' };
  const unchanged = !!meta?.etag && cloud.etag === meta.etag;
  if (unchanged) return { use: 'device', push: !!meta?.dirty };
  if (countUserPrototypes(cloud.storeState) === 0 && deviceThings > 0) return { use: 'device', clash: true };
  if (meta?.dirty) return { use: 'device', clash: true };
  return { use: 'cloud' };
}

/** The cloud copy as store state, with the etag it was read at. Null when there is none. */
export async function loadFromCloud(universe) {
  const cloud = cloudOf(universe);
  if (!cloud?.enabled || !cloud.slug || !signedIn() || cloudOwnership(universe) !== 'mine') return null;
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
  const me = currentAccountId();
  if (!signedIn() || !me) throw new AccountError('signed_out', 401);
  // A universe here already saves to this account's copy: go to it rather than
  // make a second one writing the same copy. Another account's universe of
  // the same name is not it.
  if (!asCopy) {
    const already = (backend.getAllUniverses?.() || []).find((u) => cloudOf(u)?.enabled && cloudOf(u)?.slug === cloudSlug && cloudOf(u)?.accountId === me);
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
    // Opened from the cloud, the cloud is its primary; a copy opened beside a
    // clash lives on this device only.
    sourceOfTruth: asCopy ? 'browser' : CLOUD_SOURCE,
    loadsOwnState: true
  });
  const slug = created?.slug;
  if (!slug) throw new AccountError('no_universe', 0);
  await backend.updateUniverse(slug, {
    cloud: { enabled: !asCopy, slug: cloudSlug, accountId: me, etag: etag || null, lastSaved: new Date().toISOString(), lastSavedUserNodes: countUserPrototypes(storeState) }
  });
  backend.storeOperations?.loadUniverseFromFile?.({ ...storeState, _universeSlug: slug });
  try {
    await backend.forceSave(slug, null, { skipGit: true });
  } catch { /* autosave retries */ }
  setStatus(slug, asCopy ? 'idle' : 'saved', null, { enabled: !asCopy });
  return { slug };
}

// ---------------------------------------------------------------------------
// Version history
// ---------------------------------------------------------------------------

async function snapshotState(cloudSlug, snapshotId) {
  const { bytes } = await downloadCloudSnapshot(cloudSlug, snapshotId);
  const { storeState } = importFromRedstring(await parseRedstringBytes(bytes));
  if (!storeState) throw new AccountError('unreadable', 0);
  return storeState;
}

/**
 * Bring a past version back as the universe's current one. It's saved like
 * any edit: on this device first, then uploaded with the version check, so a
 * copy changed on another device since stops it as a clash. The version it
 * replaces stays in the history. Only for the open universe of the account
 * that owns it.
 */
export async function restoreSnapshot(backend, slug, snapshotId) {
  const universe = backend.getUniverse?.(slug);
  const cloud = cloudOf(universe);
  if (!cloud?.slug || cloudOwnership(universe) !== 'mine') throw new AccountError('other_account', 403);
  if (backend.activeUniverseSlug !== slug || !backend.storeOperations?.loadUniverseFromFile) throw new AccountError('not_active', 0);
  const state = await snapshotState(cloud.slug, snapshotId);
  if (countUserPrototypes(state) === 0 && (cloud.lastSavedUserNodes || 0) > 0) throw new AccountError('empty_refused', 0);
  backend.storeOperations.loadUniverseFromFile({ ...state, _universeSlug: slug });
  await backend.forceSave(slug, null, { skipGit: false });
  return { ok: true };
}

/** Open a past version beside the universe, as a copy on this device that saves nowhere in the cloud. */
export async function openSnapshotAsCopy(backend, slug, snapshotId, name) {
  const universe = backend.getUniverse?.(slug);
  const cloud = cloudOf(universe);
  if (!cloud?.slug || cloudOwnership(universe) !== 'mine') throw new AccountError('other_account', 403);
  const state = await snapshotState(cloud.slug, snapshotId);
  const created = await backend.createUniverse(name || `${universe.name || slug} (earlier version)`, {
    enableGit: false, enableLocal: false, sourceOfTruth: 'browser', loadsOwnState: true
  });
  if (!created?.slug) throw new AccountError('no_universe', 0);
  backend.storeOperations?.loadUniverseFromFile?.({ ...state, _universeSlug: created.slug });
  try { await backend.forceSave(created.slug, null, { skipGit: true }); } catch { /* autosave retries */ }
  return { slug: created.slug };
}

// ---------------------------------------------------------------------------
// Over the plan's universe count after a downgrade
// ---------------------------------------------------------------------------

/**
 * Save a cloud universe to a new file on this device, which becomes its
 * primary; it stops saving to the cloud. The universe opens first if it
 * isn't open (from this device's copy, or downloaded). The cloud copy stays
 * until the lock runs out.
 */
export async function saveCloudUniverseToNewFile(backend, cloudSlug, name) {
  const me = currentAccountId();
  let universe = (backend.getAllUniverses?.() || []).find((u) => cloudOf(u)?.slug === cloudSlug && cloudOf(u)?.accountId === me);
  if (!universe) {
    const opened = await openCloudUniverse(backend, cloudSlug, name || cloudSlug);
    universe = backend.getUniverse?.(opened.slug);
  } else if (backend.activeUniverseSlug !== universe.slug) {
    await backend.switchActiveUniverse(universe.slug);
  }
  const slug = universe.slug;
  await backend.setupLocalFileHandle(slug, { mode: 'saveAs', suggestedName: `${universe.name || cloudSlug}.redstring` });
  // With the file linked, turning the slot off moves the primary to it.
  await detachCloud(backend, slug);
  await backend.forceSave(slug, null, { skipGit: true });
  return { slug };
}

// ---------------------------------------------------------------------------
// Signing out on purpose
// ---------------------------------------------------------------------------

/**
 * The signed-in account's universes that live in its cloud (Cloud is their
 * primary), on this device. These are what signing out closes or removes.
 */
export function ownCloudUniverses(backend, accountId = currentAccountId()) {
  if (!accountId) return [];
  return (backend.getAllUniverses?.() || []).filter((u) => isCloudPrimary(u) && cloudOf(u)?.accountId === accountId);
}

/** Which universe and account a clash backup came from, or null. */
export const clashBackupOf = (universe) => universe?.clashBackupOf || universe?.raw?.clashBackupOf || null;

/**
 * Backups a clash left of this account's cloud universes. They live only on
 * this device, and go with the account's universes when it signs out.
 */
export function ownClashBackups(backend, accountId = currentAccountId()) {
  if (!accountId) return [];
  return (backend.getAllUniverses?.() || []).filter((u) => clashBackupOf(u)?.accountId === accountId);
}

/** A universe closed by signing out: it opens again once its account signs back in. */
export const isClosedBySignOut = (universe) => !!cloudOf(universe)?.closed || !!clashBackupOf(universe)?.closed;

/**
 * Before a deliberate sign-out: send what's waiting, then say which of this
 * account's cloud universes still hold edits the cloud doesn't have.
 * @returns {Promise<{ universes: Array<{slug, name}>, unsent: Array<{slug, name}> }>}
 */
export async function prepareSignOut(backend) {
  const before = ownCloudUniverses(backend);
  const backups = ownClashBackups(backend);
  if (!before.length && !backups.length) return { universes: [], unsent: [] };
  // The open universe's newest edits may not be saved yet: save them here first, so they're sent too.
  const active = backend.getActiveUniverse?.();
  if (active && before.some((u) => u.slug === active.slug) && typeof backend.forceSave === 'function') {
    try { await backend.forceSave(active.slug, null, { skipGit: true }); } catch { /* counted as unsent below if it didn't go */ }
  }
  await flushCloudPushes(backend);
  await Promise.all([...inflight.values()].map((p) => p.catch(() => {})));
  const mine = ownCloudUniverses(backend);
  const pick = (u) => ({ slug: u.slug, name: u.name || u.slug });
  // A clash backup never reached the cloud: removing it here loses it.
  return { universes: [...mine, ...backups].map(pick), unsent: [...mine.filter((u) => cloudOf(u)?.dirty), ...backups].map(pick) };
}

/**
 * Close (keep) or remove this account's cloud universes on this device, for a
 * deliberate sign-out. Call before the session ends.
 *
 *  - keep: each stays on this device, marked closed. It doesn't open for
 *    anyone until its own account signs in here again.
 *  - remove: each is removed from this device (its browser copy and its place
 *    in the list). The cloud copy stays. A linked local file stays on disk.
 *
 * The active universe never stays open on a closed one: another universe on
 * this device opens instead, or a new blank one.
 */
export async function closeCloudUniversesForSignOut(backend, { remove = false } = {}) {
  const me = currentAccountId();
  const mine = ownCloudUniverses(backend, me);
  for (const u of mine) {
    const queued = pending.get(u.slug);
    if (queued) { clearTimeout(queued.timer); pending.delete(u.slug); }
  }
  const backups = ownClashBackups(backend, me);
  if (remove) {
    for (const u of [...mine, ...backups]) await backend.deleteUniverse(u.slug);
    return { removed: [...mine, ...backups].map((u) => u.slug), closed: [] };
  }
  for (const u of mine) {
    await backend.updateUniverse(u.slug, { cloud: { ...cloudOf(u), closed: true } }, { silent: true });
    setStatus(u.slug, 'closed', null);
  }
  for (const u of backups) {
    await backend.updateUniverse(u.slug, { clashBackupOf: { ...clashBackupOf(u), closed: true } }, { silent: true });
  }
  const closedSlugs = new Set([...mine, ...backups].map((u) => u.slug));
  const active = backend.getActiveUniverse?.();
  if (active && closedSlugs.has(active.slug)) {
    const next = (backend.getAllUniverses?.() || []).find((u) => !closedSlugs.has(u.slug) && !isClosedBySignOut(u) && cloudOwnership(u) !== 'other');
    if (next) await backend.switchActiveUniverse(next.slug);
    else await backend.createUniverse('Untitled Universe');
  }
  return { removed: [], closed: [...closedSlugs] };
}

/** Plain words for the slot's statuses and errors. */
export function describeCloudStatus({ status, error } = {}) {
  switch (status) {
    case 'saving': return 'Saving to the cloud…';
    case 'saved': return 'Saved to the cloud';
    case 'offline': return "Couldn't reach Redstring Cloud. It will try again on the next save.";
    case 'signed-out': return 'Sign in to Redstring Cloud to keep saving here.';
    case 'conflict': return 'The cloud copy changed on another device.';
    case 'locked': return 'Read-only in the cloud since your plan changed. Pick it to keep in Settings › Account, or save it to a file on this device.';
    case 'closed': return 'Closed when you signed out. Sign in again to open it.';
    case 'other-account': return 'Saved in another Redstring account. Sign in as that account to save or open it here.';
    case 'owner-unknown': return 'Linked before Redstring recorded whose cloud it is. Saving is paused until the account that saved it signs in, or turn it off and save it here again.';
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
