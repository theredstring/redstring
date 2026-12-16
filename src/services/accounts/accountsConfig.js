/**
 * Where Redstring accounts live, if anywhere.
 *
 * Accounts (sign-in, Redstring Cloud storage, paid plans) are served by a
 * separate server that isn't part of this repository. A build points at one
 * with VITE_ACCOUNTS_URL. Without it, every account surface stays out of the
 * way: onboarding skips the account step and Settings → Account says accounts
 * aren't set up in this build. Self-hosted and from-source builds work exactly
 * as they always have. See documentation/accounts/ACCOUNTS_API.md.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The accounts server's origin, normalised, or null when accounts are off.
 * Plain http is accepted only for a server on this machine (development and
 * the end-to-end tests); anything else must be https.
 */
export function normaliseAccountsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) return null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  return url.origin;
}

let override; // tests only

export function getAccountsUrl() {
  if (override !== undefined) return override;
  let raw;
  try {
    raw = import.meta.env?.VITE_ACCOUNTS_URL;
  } catch {
    raw = undefined;
  }
  return normaliseAccountsUrl(raw);
}

export const accountsEnabled = () => !!getAccountsUrl();

export function __setAccountsUrlForTests(value) {
  override = value === undefined ? undefined : normaliseAccountsUrl(value);
}
