/**
 * Reading what the accounts server sends back.
 *
 * A sign-in ends with the server redirecting to the app with the result in the
 * URL fragment: #rs_login=<one-time code>&rs_state=<our state> on success, or
 * #rs_error=<reason>&rs_state=… if it didn't work out. The fragment never
 * reaches a server log, and the code is worthless without the PKCE verifier
 * this app kept, which is what lets a custom-scheme return (redstring://auth)
 * be safe even if another app registered the same scheme (RFC 8252).
 *
 * Everything here is a pure parser. Every value is checked against the exact
 * shape the server produces; anything else is dropped.
 */

const LOGIN_CODE = /^rsl_[A-Za-z0-9_-]{43}$/;
const CLIENT_STATE = /^[A-Za-z0-9_-]{16,128}$/;
const ERROR_CODE = /^[a-z_]{1,40}$/;
const PROVIDERS = new Set(['google', 'github']);

const fragmentOf = (value) => {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const at = value.indexOf('#');
  return at === -1 ? null : value.slice(at + 1);
};

/** True when a URL or fragment looks like an account return, valid or not. */
export function looksLikeAccountReturn(value) {
  const fragment = fragmentOf(value);
  return !!fragment && /(^|&)(rs_login|rs_error)=/.test(fragment);
}

/**
 * @param {string} value a whole URL or just "#…"
 * @returns {{kind:'login', code:string, state:string, linked:string|null}
 *          |{kind:'error', error:string, state:string|null}|null}
 */
export function parseAccountReturn(value) {
  const fragment = fragmentOf(value);
  if (!fragment) return null;
  const params = new URLSearchParams(fragment);
  const state = params.get('rs_state');
  const validState = typeof state === 'string' && CLIENT_STATE.test(state) ? state : null;
  if (params.has('rs_login')) {
    const code = params.get('rs_login');
    if (!LOGIN_CODE.test(code || '') || !validState) return { kind: 'error', error: 'invalid_response', state: validState };
    const linked = params.get('rs_linked');
    return { kind: 'login', code, state: validState, linked: PROVIDERS.has(linked) ? linked : null };
  }
  if (params.has('rs_error')) {
    const error = params.get('rs_error');
    return { kind: 'error', error: ERROR_CODE.test(error || '') ? error : 'unknown', state: validState };
  }
  return null;
}

/** What a Stripe Checkout or billing portal visit came back with (?billing=…). */
export function parseBillingReturn(search) {
  if (typeof search !== 'string') return null;
  const value = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get('billing');
  return value === 'success' || value === 'cancelled' || value === 'portal' ? value : null;
}

/** Plain words for the error codes the server can send back. */
export function describeAccountError(code) {
  switch (code) {
    case 'cancelled': return 'Sign-in was cancelled.';
    case 'link_expired': return 'That took too long. Try linking again.';
    case 'identity_in_use': return 'That account already signs in to a different Redstring account.';
    case 'link_not_yours': return 'That link was started from a different Redstring account, so it was stopped.';
    case 'provider_already_linked': return 'This Redstring account already has one of those linked.';
    case 'state_mismatch':
    case 'invalid_response': return "The sign-in couldn't be checked, so it was stopped. Try again from Redstring.";
    case 'invalid_grant': return 'The sign-in took too long or was already used. Try again.';
    case 'rate_limited': return 'Too many tries. Wait a minute and try again.';
    case 'provider_error': return "The sign-in service didn't answer properly. Try again.";
    default: return "Sign-in didn't work. Try again.";
  }
}
