import { describe, it, expect } from 'vitest';
import { parseAccountReturn, parseBillingReturn, looksLikeAccountReturn } from '../../../src/services/accounts/accountReturn.js';
import { normaliseAccountsUrl } from '../../../src/services/accounts/accountsConfig.js';

const CODE = `rsl_${'a'.repeat(43)}`;
const STATE = 'abcdefghijklmnop1234';

describe('account return parsing', () => {
  it('reads a login from the fragment', () => {
    expect(parseAccountReturn(`https://redstring.io/#rs_login=${CODE}&rs_state=${STATE}`))
      .toEqual({ kind: 'login', code: CODE, state: STATE, linked: null });
    expect(parseAccountReturn(`redstring://auth#rs_login=${CODE}&rs_state=${STATE}&rs_linked=github`).linked).toBe('github');
  });

  it('never reads the code from the query string', () => {
    expect(parseAccountReturn(`https://redstring.io/?rs_login=${CODE}&rs_state=${STATE}`)).toBe(null);
  });

  it('refuses codes and states of the wrong shape', () => {
    expect(parseAccountReturn(`#rs_login=rsl_short&rs_state=${STATE}`)).toEqual({ kind: 'error', error: 'invalid_response', state: STATE });
    expect(parseAccountReturn(`#rs_login=${CODE}&rs_state=x`).kind).toBe('error');
    expect(parseAccountReturn(`#rs_login=${CODE}`).kind).toBe('error');
    expect(parseAccountReturn(`#rs_login=${CODE}&rs_state=${STATE}&rs_linked=evil`).linked).toBe(null);
  });

  it('keeps error codes to a known shape', () => {
    expect(parseAccountReturn(`#rs_error=cancelled&rs_state=${STATE}`)).toEqual({ kind: 'error', error: 'cancelled', state: STATE });
    expect(parseAccountReturn('#rs_error=<script>').error).toBe('unknown');
  });

  it('ignores ordinary fragments and huge input', () => {
    expect(parseAccountReturn('https://redstring.io/#web=abc')).toBe(null);
    expect(looksLikeAccountReturn('#web=abc')).toBe(false);
    expect(looksLikeAccountReturn(`#rs_login=${CODE}`)).toBe(true);
    expect(parseAccountReturn(`#rs_login=${'x'.repeat(5000)}`)).toBe(null);
  });

  it('reads billing results', () => {
    expect(parseBillingReturn('?billing=success')).toBe('success');
    expect(parseBillingReturn('?billing=pwned')).toBe(null);
    expect(parseBillingReturn('')).toBe(null);
  });
});

describe('accounts server URL', () => {
  it('needs https except on this machine', () => {
    expect(normaliseAccountsUrl('https://accounts.redstring.io')).toBe('https://accounts.redstring.io');
    expect(normaliseAccountsUrl('https://accounts.redstring.io/')).toBe('https://accounts.redstring.io');
    expect(normaliseAccountsUrl('http://localhost:8788')).toBe('http://localhost:8788');
    expect(normaliseAccountsUrl('http://accounts.redstring.io')).toBe(null);
    expect(normaliseAccountsUrl('https://user:pw@accounts.redstring.io')).toBe(null);
    expect(normaliseAccountsUrl('https://accounts.redstring.io/api')).toBe(null);
    expect(normaliseAccountsUrl('javascript:alert(1)')).toBe(null);
    expect(normaliseAccountsUrl('')).toBe(null);
    expect(normaliseAccountsUrl(undefined)).toBe(null);
  });
});
