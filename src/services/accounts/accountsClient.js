/**
 * Redstring accounts, the app side.
 *
 * Sign-in follows the native-app OAuth pattern (RFC 8252) end to end:
 *
 *   1. The app makes a PKCE verifier and a random state, keeps both in
 *      sessionStorage, and opens <accounts>/auth/start with the challenge.
 *      On the web that's a same-tab redirect; on the desktop and phone apps
 *      it's the system browser, so the user signs in to Google or GitHub on
 *      the real page with their real cookies, never inside our webview.
 *   2. The accounts server does its own OAuth with Google or GitHub and sends
 *      the browser back to the app with a one-time code in the fragment:
 *      <origin>/#rs_login=… on the web, redstring://auth#rs_login=… for apps.
 *   3. The app checks the state, then trades code + verifier for a session
 *      token (POST /auth/exchange). The token goes to secureStore (Keychain,
 *      Keystore or Electron safeStorage where there is one).
 *
 * Nothing here ever sees a Google or GitHub token; the server doesn't keep
 * them either. Sign-in with GitHub asks only for the account's name and
 * email; Git sync keeps its own, separate GitHub connection.
 */

import { getAccountsUrl } from './accountsConfig.js';
import { parseAccountReturn, parseBillingReturn, looksLikeAccountReturn, describeAccountError } from './accountReturn.js';
import useAccountStore from './accountStore.js';
import { getSecret, setSecret, deleteSecret } from '../../utils/secureStore.js';
import { isCapacitor } from '../../utils/capacitorAdapter.js';
import { safeExternalHref } from '../../utils/safeUrl.js';

export const SESSION_SECRET = 'account-session';
const PENDING_KEY = 'redstring_account_pending';
const PENDING_TTL_MS = 10 * 60 * 1000;
const TOKEN_SHAPE = /^rss_[A-Za-z0-9_-]{43}$/;
const REQUEST_TIMEOUT_MS = 20000;
// Universe files can be large and connections slow; these get much longer.
const TRANSFER_TIMEOUT_MS = 10 * 60 * 1000;

const isElectronApp = () => {
  try { return typeof window !== 'undefined' && window.electron?.isElectron === true; } catch { return false; }
};

const isDevBuild = () => {
  try { return !!import.meta.env?.DEV; } catch { return false; }
};

/** Where the accounts server sends the browser back to. Must be on the server's allowlist. */
export function accountReturnUrl() {
  if (isElectronApp()) return isDevBuild() ? 'redstring-dev://auth' : 'redstring://auth';
  if (isCapacitor()) return 'redstring://auth';
  return `${window.location.origin}/`;
}

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

const b64url = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const randomString = (bytes = 32) => {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return b64url(buf);
};

export async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// The sign-in in flight
// ---------------------------------------------------------------------------

function readPending() {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const pending = JSON.parse(raw);
    if (!pending || typeof pending !== 'object' || Date.now() - pending.createdAt > PENDING_TTL_MS) {
      sessionStorage.removeItem(PENDING_KEY);
      return null;
    }
    return pending;
  } catch {
    return null;
  }
}

function takePending() {
  const pending = readPending();
  try { sessionStorage.removeItem(PENDING_KEY); } catch { /* storage blocked */ }
  return pending;
}

/** Where the sign-in was started from ('onboarding' | 'settings'), while one is in flight. */
export const pendingSignInOrigin = () => readPending()?.from || null;

// ---------------------------------------------------------------------------
// Opening pages outside the app
// ---------------------------------------------------------------------------

const allowedOutside = (url, base) => {
  try {
    const parsed = new URL(url);
    if (parsed.origin === base) return true;
    // Stripe Checkout and the billing portal.
    return parsed.protocol === 'https:' && (parsed.hostname === 'checkout.stripe.com' || parsed.hostname === 'billing.stripe.com');
  } catch {
    return false;
  }
};

let openOverride = null; // tests only

/**
 * Sends the user to a page outside the app: the sign-in start, Stripe
 * Checkout or the billing portal. Only those hosts, only over https (or the
 * local accounts server in development).
 */
async function openOutside(url) {
  const base = getAccountsUrl();
  if (!base || !allowedOutside(url, base)) throw new Error('blocked_url');
  if (openOverride) return openOverride(url);
  if (isCapacitor()) {
    const { Browser } = await import('@capacitor/browser');
    await Browser.open({ url });
    return;
  }
  if (isElectronApp() && window.electron?.github?.openExternal) {
    const opened = await window.electron.github.openExternal(url);
    if (opened === false) throw new Error('blocked_url');
    return;
  }
  // Already limited to the accounts server and Stripe above; the shared
  // sanitiser also keeps any non-http(s) scheme out of the navigation.
  const href = safeExternalHref(url);
  if (!href) throw new Error('blocked_url');
  window.location.assign(safeExternalHref(href));
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export class AccountError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

let tokenCache; // undefined = not read yet

async function readToken() {
  if (tokenCache !== undefined) return tokenCache;
  let stored = null;
  try { stored = await getSecret(SESSION_SECRET); } catch { stored = null; }
  tokenCache = typeof stored === 'string' && TOKEN_SHAPE.test(stored) ? stored : null;
  return tokenCache;
}

async function writeToken(token) {
  tokenCache = token;
  if (token) await setSecret(SESSION_SECRET, token);
  else {
    try { await deleteSecret(SESSION_SECRET); } catch { /* already gone */ }
  }
}

async function request(path, { method = 'GET', body, auth = true, headers = {}, raw = false, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const base = getAccountsUrl();
  if (!base) throw new AccountError('accounts_disabled', 0);
  const init = { method, headers: { ...headers }, credentials: 'omit', cache: 'no-store', redirect: 'error' };
  let sentToken = null;
  if (auth) {
    const token = await readToken();
    if (!token) throw new AccountError('signed_out', 401);
    sentToken = token;
    init.headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    if ((typeof Blob !== 'undefined' && body instanceof Blob) || typeof body === 'string' || ArrayBuffer.isView(body)) {
      init.body = body;
    } else {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (controller) init.signal = controller.signal;
  let res;
  try {
    res = await fetch(`${base}${path}`, init);
  } catch {
    throw new AccountError('network_error', 0);
  } finally {
    if (timer) clearTimeout(timer);
  }
  // A refusal of a session that's already gone (signed out, or another sign-in
  // since) says nothing about the session there is now: leave it alone.
  if (res.status === 401 && auth && tokenCache !== sentToken) throw new AccountError('signed_out', 401);
  if (res.status === 401 && auth) {
    // The session ended on the server (signed out elsewhere, expired, revoked).
    // Nothing on this device is closed or removed: work goes on here, and its
    // cloud universes save again once the same account signs back in.
    const hadAccount = !!useAccountStore.getState().me;
    await writeToken(null);
    useAccountStore.setState({
      status: 'signed-out', me: null,
      ...(hadAccount ? { notice: { type: 'info', text: 'Your Redstring sign-in ended. Your work stays on this device and saves to the cloud again once you sign back in.' } } : {})
    });
    throw new AccountError('signed_out', 401);
  }
  if (!res.ok) {
    let code = 'request_failed';
    try {
      const data = await res.json();
      if (typeof data?.error === 'string' && /^[a-z_]{1,40}$/.test(data.error)) code = data.error;
    } catch { /* not json */ }
    throw new AccountError(code, res.status);
  }
  if (raw) return res;
  return res.json();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const setNotice = (type, text) => useAccountStore.setState({ notice: text ? { type, text } : null });

export async function loadConfig() {
  const config = await request('/v1/config', { auth: false });
  useAccountStore.setState({ config });
  return config;
}

export async function refreshAccount() {
  if (!getAccountsUrl()) {
    useAccountStore.setState({ status: 'disabled', me: null });
    return null;
  }
  const token = await readToken();
  if (!token) {
    useAccountStore.setState({ status: 'signed-out', me: null });
    return null;
  }
  if (useAccountStore.getState().status !== 'signed-in') useAccountStore.setState({ status: 'loading' });
  try {
    const me = await request('/v1/me');
    // Signed out, or another account signed in, while this was on its way:
    // its answer is about a session that's gone, so it must not name the account.
    if (tokenCache !== token) return null;
    useAccountStore.setState({ status: 'signed-in', me });
    return me;
  } catch (error) {
    if (error.code !== 'signed_out') {
      // Offline or the server is down: keep the session, show it as unknown.
      useAccountStore.setState({ status: useAccountStore.getState().me ? 'signed-in' : 'signed-out' });
      setNotice('error', "Couldn't reach Redstring accounts. Check your connection.");
    }
    return null;
  }
}

/**
 * Start signing in (or linking another provider to the signed-in account).
 * @param {'google'|'github'} provider
 * @param {{ from?: 'onboarding'|'settings', linkTicket?: string }} options
 */
export async function startSignIn(provider, { from = 'settings', linkTicket = null } = {}) {
  const base = getAccountsUrl();
  if (!base) throw new AccountError('accounts_disabled', 0);
  if (provider !== 'google' && provider !== 'github') throw new AccountError('invalid_provider', 0);
  const verifier = randomString(32);
  const state = randomString(24);
  const challenge = await pkceChallenge(verifier);
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ verifier, state, provider, from, link: !!linkTicket, createdAt: Date.now() }));
  const url = new URL('/auth/start', base);
  url.searchParams.set('provider', provider);
  url.searchParams.set('return_to', accountReturnUrl());
  url.searchParams.set('challenge', challenge);
  url.searchParams.set('client_state', state);
  if (linkTicket) url.searchParams.set('link_ticket', linkTicket);
  useAccountStore.setState({ busy: 'signing-in', notice: null });
  try {
    await openOutside(url.toString());
  } catch (error) {
    useAccountStore.setState({ busy: null });
    throw error;
  }
}

const deviceLabel = () => {
  if (isElectronApp()) return 'Redstring desktop';
  if (isCapacitor()) return 'Redstring mobile';
  return 'Redstring web';
};

/**
 * Finish a sign-in from the URL the server sent back. Returns
 * { ok: true, from } or { ok: false, error, from }.
 */
export async function completeSignIn(returnedUrl) {
  useAccountStore.setState({ busy: 'finishing' });
  try {
    return await finishSignIn(returnedUrl);
  } finally {
    useAccountStore.setState({ busy: null });
  }
}

async function finishSignIn(returnedUrl) {
  const parsed = parseAccountReturn(returnedUrl);
  if (!parsed) return { ok: false, error: 'invalid_response', from: null };
  const pending = readPending();
  const from = pending?.from || null;
  // A return we didn't start, or one meant for a different attempt, is dropped
  // without being used: this is what stops a login code planted by someone
  // else (login CSRF) from signing this app in to their account. The real
  // attempt stays pending, so a stray link can't cancel it either.
  if (!pending || !parsed.state || parsed.state !== pending.state) {
    setNotice('error', describeAccountError('state_mismatch'));
    return { ok: false, error: 'state_mismatch', from };
  }
  takePending();
  closeInAppBrowser();
  if (parsed.kind === 'error') {
    if (parsed.error !== 'cancelled') setNotice('error', describeAccountError(parsed.error));
    return { ok: false, error: parsed.error, from };
  }
  if (pending.link) {
    // Linking another provider: the existing session stays. The server holds
    // the link until this signed-in app confirms it with the code and the
    // verifier only this attempt has.
    try {
      const me = await request('/v1/auth/link/complete', { method: 'POST', body: { code: parsed.code, verifier: pending.verifier } });
      useAccountStore.setState({ me, status: 'signed-in' });
      setNotice('info', 'Linked.');
      return { ok: true, from, linked: parsed.linked };
    } catch (error) {
      setNotice('error', describeAccountError(error.code));
      return { ok: false, error: error.code, from };
    }
  }
  try {
    const result = await request('/auth/exchange', {
      method: 'POST',
      auth: false,
      body: { code: parsed.code, verifier: pending.verifier, label: deviceLabel() }
    });
    if (!TOKEN_SHAPE.test(result?.token || '')) throw new AccountError('invalid_response', 0);
    await writeToken(result.token);
    await refreshAccount();
    setNotice(null);
    return { ok: true, from };
  } catch (error) {
    setNotice('error', describeAccountError(error.code));
    return { ok: false, error: error.code, from };
  }
}

async function closeInAppBrowser() {
  if (!isCapacitor()) return;
  try {
    const { Browser } = await import('@capacitor/browser');
    await Browser.close();
  } catch { /* already closed, or Android, where it closes itself */ }
}

export async function signOut({ everywhere = false } = {}) {
  try {
    await request(everywhere ? '/v1/auth/logout-all' : '/v1/auth/logout', { method: 'POST' });
  } catch { /* signed out locally regardless */ }
  await writeToken(null);
  useAccountStore.setState({ status: getAccountsUrl() ? 'signed-out' : 'disabled', me: null, notice: null });
}

export async function linkProvider(provider) {
  const { ticket } = await request('/v1/auth/link', { method: 'POST', body: { provider } });
  await startSignIn(provider, { from: 'settings', linkTicket: ticket });
}

export async function unlinkProvider(provider) {
  const me = await request(`/v1/me/identities/${encodeURIComponent(provider)}`, { method: 'DELETE' });
  useAccountStore.setState({ me });
  return me;
}

export async function deleteAccount() {
  await request('/v1/me', { method: 'DELETE', body: { confirm: 'delete my account' } });
  await writeToken(null);
  useAccountStore.setState({ status: 'signed-out', me: null, notice: { type: 'info', text: 'Your account and its cloud universes were deleted.' } });
}

export async function startCheckout(plan) {
  const { url } = await request('/v1/billing/checkout', { method: 'POST', body: { plan } });
  await openOutside(url);
}

export async function openBillingPortal() {
  const { url } = await request('/v1/billing/portal', { method: 'POST' });
  await openOutside(url);
}

export async function listCloudUniverses() {
  const { universes } = await request('/v1/universes');
  return Array.isArray(universes) ? universes : [];
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A cloud slug from a universe's name: lower-case letters, digits and dashes. */
export function cloudSlugFor(name) {
  const slug = String(name || 'universe').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return SLUG.test(slug) ? slug : 'universe';
}

/**
 * Put a copy of a universe file in Redstring Cloud. `etag` (from the last
 * upload or download) makes the server refuse to overwrite a newer copy.
 */
export async function uploadCloudCopy({ slug, name, text, body = null, etag = null }) {
  if (!SLUG.test(slug)) throw new AccountError('invalid_slug', 0);
  const headers = { 'Content-Type': 'application/octet-stream', 'X-Redstring-Name': encodeURIComponent(String(name || slug).slice(0, 200)) };
  if (etag) headers['If-Match'] = etag;
  const res = await request(`/v1/universes/${slug}`, { method: 'PUT', body: body ?? String(text), headers, raw: true, timeoutMs: TRANSFER_TIMEOUT_MS });
  const data = await res.json();
  refreshAccount();
  return { universe: data.universe, etag: res.headers.get('ETag') };
}

const SNAPSHOT_ID = /^snp_[A-Za-z0-9_-]{16,40}$/;

/** A cloud universe's version history, newest first: [{ id, saved_at, size_bytes }]. */
export async function listCloudSnapshots(slug) {
  if (!SLUG.test(slug)) throw new AccountError('invalid_slug', 0);
  const { snapshots } = await request(`/v1/universes/${slug}/snapshots`);
  return Array.isArray(snapshots) ? snapshots.filter((s) => SNAPSHOT_ID.test(s?.id || '')) : [];
}

/** One past version of a cloud universe, as the universe file's bytes. */
export async function downloadCloudSnapshot(slug, snapshotId) {
  if (!SLUG.test(slug)) throw new AccountError('invalid_slug', 0);
  if (!SNAPSHOT_ID.test(snapshotId || '')) throw new AccountError('invalid_snapshot', 0);
  const res = await request(`/v1/universes/${slug}/snapshots/${snapshotId}`, { raw: true, timeoutMs: TRANSFER_TIMEOUT_MS });
  return { bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** Over the plan's universe count after a downgrade: the universe that keeps Redstring Cloud. */
export async function keepCloudUniverse(slug) {
  if (!SLUG.test(slug)) throw new AccountError('invalid_slug', 0);
  const result = await request(`/v1/universes/${slug}/keep`, { method: 'POST' });
  await refreshAccount();
  return result;
}

/** The person dismissed a notice the app showed. */
export async function dismissNotice(id) {
  if (!/^ntc_[A-Za-z0-9_-]{16,40}$/.test(id || '')) throw new AccountError('invalid_notice', 0);
  await request(`/v1/notices/${id}/seen`, { method: 'POST' });
  await refreshAccount();
}

/** The text of a cloud copy, for opening as a new universe. */
export async function downloadCloudCopy(slug, { bytes = false } = {}) {
  if (!SLUG.test(slug)) throw new AccountError('invalid_slug', 0);
  const res = await request(`/v1/universes/${slug}`, { raw: true, timeoutMs: TRANSFER_TIMEOUT_MS });
  const etag = res.headers.get('ETag');
  if (bytes) return { bytes: new Uint8Array(await res.arrayBuffer()), etag };
  return { text: await res.text(), etag };
}

export async function deleteCloudCopy(slug) {
  if (!SLUG.test(slug)) throw new AccountError('invalid_slug', 0);
  await request(`/v1/universes/${slug}`, { method: 'DELETE' });
  refreshAccount();
}

// ---------------------------------------------------------------------------
// Returns from the browser
// ---------------------------------------------------------------------------

let capturedWebReturn = null;
let capturedBilling = null;

/**
 * Web only, as early in boot as possible: lift an account return or billing
 * result out of the address bar before anything else can read it, and remove
 * it so it isn't left in history, a bookmark or a shared screenshot.
 */
export function captureWebReturn() {
  if (typeof window === 'undefined' || isElectronApp() || isCapacitor()) return;
  try {
    const { hash, search, pathname } = window.location;
    let cleanSearch = search;
    if (parseBillingReturn(search)) {
      capturedBilling = parseBillingReturn(search);
      const params = new URLSearchParams(search);
      params.delete('billing');
      const rest = params.toString();
      cleanSearch = rest ? `?${rest}` : '';
    }
    if (looksLikeAccountReturn(hash)) capturedWebReturn = hash;
    if (capturedWebReturn || capturedBilling) {
      window.history.replaceState(window.history.state, '', `${pathname}${cleanSearch}${capturedWebReturn ? '' : hash}`);
    }
  } catch { /* nothing to capture */ }
}

/** Whether boot found a sign-in coming back, so onboarding can resume at the account step. */
export const hasCapturedSignIn = () => !!capturedWebReturn;

let started = false;

/**
 * Start the accounts client once the app is up: finish a sign-in or checkout
 * that came back, listen for app returns, and read the current account.
 */
export async function initAccounts() {
  if (started) return;
  started = true;
  if (!getAccountsUrl()) {
    useAccountStore.setState({ status: 'disabled' });
    return;
  }
  loadConfig().catch(() => {});

  if (capturedWebReturn) {
    const returned = capturedWebReturn;
    capturedWebReturn = null;
    const result = await completeSignIn(returned);
    announce(result);
  } else {
    await refreshAccount();
  }

  if (capturedBilling) {
    const billing = capturedBilling;
    capturedBilling = null;
    if (billing === 'success') setNotice('info', 'Thanks! Your plan updates as soon as the payment goes through.');
    if (billing === 'cancelled') setNotice('info', 'Checkout was cancelled. Nothing was charged.');
    // The webhook may land a moment after the redirect.
    setTimeout(() => { refreshAccount(); }, 2500);
  }

  if (isElectronApp() && window.electron?.accountLinks) {
    const take = async () => {
      const link = await window.electron.accountLinks.take();
      if (link) announce(await completeSignIn(link));
    };
    window.electron.accountLinks.onAvailable(take);
    take().catch(() => {});
  }

  if (isCapacitor()) {
    try {
      const { App } = await import('@capacitor/app');
      const seen = new Set();
      const handle = async (url) => {
        if (!url || seen.has(url) || !url.startsWith('redstring://auth')) return;
        seen.add(url);
        announce(await completeSignIn(url));
      };
      App.addListener('appUrlOpen', (event) => handle(event?.url));
      App.addListener('appStateChange', ({ isActive }) => {
        // Back from Stripe or the browser: pick up any plan change.
        if (isActive && useAccountStore.getState().status === 'signed-in') refreshAccount();
      });
      const launch = await App.getLaunchUrl();
      handle(launch?.url);
    } catch { /* not available */ }
  }

  if (typeof window !== 'undefined' && (isElectronApp() || isCapacitor())) {
    window.addEventListener('focus', () => {
      if (useAccountStore.getState().status === 'signed-in') refreshAccount();
    });
  }
}

/** Tells the rest of the app (onboarding, Settings) a sign-in finished. */
function announce(result) {
  try {
    window.dispatchEvent(new CustomEvent('redstring:account-return', { detail: { ok: result.ok, from: result.from, error: result.error || null } }));
  } catch { /* no window */ }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

export function __resetAccountsForTests({ open = null } = {}) {
  tokenCache = undefined;
  capturedWebReturn = null;
  capturedBilling = null;
  started = false;
  openOverride = open;
  try { sessionStorage.removeItem(PENDING_KEY); } catch { /* none */ }
}
