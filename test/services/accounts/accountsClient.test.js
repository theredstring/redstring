import { describe, it, expect, beforeEach, vi } from 'vitest';
import { __setAccountsUrlForTests } from '../../../src/services/accounts/accountsConfig.js';
import {
  startSignIn, completeSignIn, refreshAccount, signOut, pkceChallenge, cloudSlugFor, linkProvider,
  __resetAccountsForTests, SESSION_SECRET
} from '../../../src/services/accounts/accountsClient.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import { __setSecretBackendForTests, getSecret, setSecret } from '../../../src/utils/secureStore.js';

const BASE = 'https://accounts.example.test';
const CODE = `rsl_${'b'.repeat(43)}`;
const TOKEN = `rss_${'c'.repeat(43)}`;

const me = { user: { id: 'u1', name: 'Ada', email: 'ada@example.test' }, identities: [{ provider: 'github', login: 'ada' }], plan: { id: 'free', name: 'Free', max_bytes: 1, max_universes: 1 }, usage: { bytes: 0, universes: 0 } };

const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let opened;

beforeEach(() => {
  opened = [];
  __setAccountsUrlForTests(BASE);
  __setSecretBackendForTests(null);
  localStorage.clear();
  sessionStorage.clear();
  __resetAccountsForTests({ open: (url) => { opened.push(url); } });
  useAccountStore.setState({ status: 'idle', me: null, config: null, notice: null, busy: null });
  globalThis.fetch = vi.fn();
});

const pendingState = () => JSON.parse(sessionStorage.getItem('redstring_account_pending'));

describe('signing in', () => {
  it('starts with PKCE and a state, and opens only the accounts server', async () => {
    await startSignIn('github', { from: 'onboarding' });
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0]);
    expect(url.origin).toBe(BASE);
    expect(url.pathname).toBe('/auth/start');
    expect(url.searchParams.get('provider')).toBe('github');
    expect(url.searchParams.get('return_to')).toBe(`${window.location.origin}/`);
    const pending = pendingState();
    expect(url.searchParams.get('client_state')).toBe(pending.state);
    expect(url.searchParams.get('challenge')).toBe(await pkceChallenge(pending.verifier));
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('refuses unknown providers', async () => {
    await expect(startSignIn('facebook')).rejects.toThrow();
    expect(opened).toHaveLength(0);
  });

  it('exchanges the code with the kept verifier and stores the session token', async () => {
    await startSignIn('google', { from: 'settings' });
    const { state, verifier } = pendingState();
    fetch.mockResolvedValueOnce(jsonResponse(200, { token: TOKEN, expires_at: 1 }))
      .mockResolvedValueOnce(jsonResponse(200, me));
    const result = await completeSignIn(`${window.location.origin}/#rs_login=${CODE}&rs_state=${state}`);
    expect(result).toEqual({ ok: true, from: 'settings' });
    const [exchangeUrl, init] = fetch.mock.calls[0];
    expect(exchangeUrl).toBe(`${BASE}/auth/exchange`);
    expect(JSON.parse(init.body)).toMatchObject({ code: CODE, verifier });
    expect(init.credentials).toBe('omit');
    expect(await getSecret(SESSION_SECRET)).toBe(TOKEN);
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(useAccountStore.getState().status).toBe('signed-in');
    expect(sessionStorage.getItem('redstring_account_pending')).toBe(null);
  });

  it('drops a return whose state it did not start (login CSRF)', async () => {
    await startSignIn('google');
    const result = await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=someoneelsesstate123`);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('state_mismatch');
    expect(fetch).not.toHaveBeenCalled();
  });

  it("doesn't let a stray return cancel the real sign-in", async () => {
    await startSignIn('google');
    const { state } = pendingState();
    await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=someoneelsesstate123`);
    fetch.mockResolvedValueOnce(jsonResponse(200, { token: TOKEN, expires_at: 1 }))
      .mockResolvedValueOnce(jsonResponse(200, me));
    const result = await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=${state}`);
    expect(result.ok).toBe(true);
  });

  it('finishes a link with the signed-in session, never as a new sign-in', async () => {
    await setSecret(SESSION_SECRET, TOKEN);
    __resetAccountsForTests({ open: (url) => { opened.push(url); } });
    fetch.mockResolvedValueOnce(jsonResponse(200, { ticket: `rst_${'d'.repeat(43)}` }));
    await linkProvider('github');
    const { state, verifier } = pendingState();
    fetch.mockResolvedValueOnce(jsonResponse(200, me));
    const result = await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=${state}&rs_linked=github`);
    expect(result.ok).toBe(true);
    const [url, init] = fetch.mock.calls[1];
    expect(url).toBe(`${BASE}/v1/auth/link/complete`);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body)).toEqual({ code: CODE, verifier });
    expect(fetch.mock.calls.some(([u]) => u.endsWith('/auth/exchange'))).toBe(false);
  });

  it('drops a return when no sign-in is in flight', async () => {
    const result = await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=abcdefghijklmnop`);
    expect(result.error).toBe('state_mismatch');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses a pending sign-in only once', async () => {
    await startSignIn('google');
    const { state } = pendingState();
    fetch.mockResolvedValueOnce(jsonResponse(400, { error: 'invalid_grant' }));
    await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=${state}`);
    const again = await completeSignIn(`https://x/#rs_login=${CODE}&rs_state=${state}`);
    expect(again.error).toBe('state_mismatch');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('the session', () => {
  it('signs out locally when the server says the session is gone', async () => {
    await setSecret(SESSION_SECRET, TOKEN);
    __resetAccountsForTests();
    fetch.mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized' }));
    await refreshAccount();
    expect(useAccountStore.getState().status).toBe('signed-out');
    expect(await getSecret(SESSION_SECRET)).toBe(null);
  });

  it('keeps the session when offline', async () => {
    await setSecret(SESSION_SECRET, TOKEN);
    __resetAccountsForTests();
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    await refreshAccount();
    expect(await getSecret(SESSION_SECRET)).toBe(TOKEN);
  });

  it('ignores a stored value that is not a session token', async () => {
    await setSecret(SESSION_SECRET, 'not-a-token');
    __resetAccountsForTests();
    await refreshAccount();
    expect(fetch).not.toHaveBeenCalled();
    expect(useAccountStore.getState().status).toBe('signed-out');
  });

  it('forgets the token on sign-out even if the server is unreachable', async () => {
    await setSecret(SESSION_SECRET, TOKEN);
    __resetAccountsForTests();
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    await signOut();
    expect(await getSecret(SESSION_SECRET)).toBe(null);
    expect(useAccountStore.getState().status).toBe('signed-out');
  });
});

describe('with no accounts server', () => {
  it('stays out of the way', async () => {
    __setAccountsUrlForTests('');
    await refreshAccount();
    expect(useAccountStore.getState().status).toBe('disabled');
    await expect(startSignIn('google')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('cloud slugs', () => {
  it('makes a server-safe slug from any name', () => {
    expect(cloudSlugFor('My Ideas!')).toBe('my-ideas');
    expect(cloudSlugFor('Ünïcode Café')).toBe('unicode-cafe');
    expect(cloudSlugFor('***')).toBe('universe');
    expect(cloudSlugFor('a'.repeat(100))).toHaveLength(64);
  });
});
