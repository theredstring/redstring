import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { isAppLink, appLinkFromArgv } = require('../../../electron/appLink.cjs');

describe('redstring:// links reaching the desktop app', () => {
  it('holds only open links', () => {
    expect(isAppLink('redstring://open?gh=a/b/main/f.redstring')).toBe(true);
    expect(isAppLink('redstring://auth?code=1')).toBe(false);
    expect(isAppLink('https://redstring.io/open?gh=a/b/main/f.redstring')).toBe(false);
    expect(isAppLink(`redstring://open?${'x'.repeat(9000)}`)).toBe(false);
    expect(isAppLink(null)).toBe(false);
  });

  it('takes staging\'s scheme only in a dev app', () => {
    const link = 'redstring-dev://open?gh=a/b/main/f.redstring';
    expect(isAppLink(link)).toBe(false);
    expect(isAppLink(link, { dev: true })).toBe(true);
    expect(isAppLink('redstring-dev://auth?code=1', { dev: true })).toBe(false);
    expect(appLinkFromArgv(['/app', link])).toBe(null);
    expect(appLinkFromArgv(['/app', link], { dev: true })).toBe(link);
  });

  it('finds the link among the arguments', () => {
    expect(appLinkFromArgv(['/app', '--flag', 'redstring://open?url=x'])).toBe('redstring://open?url=x');
    expect(appLinkFromArgv(['/app', '--flag'])).toBe(null);
    expect(appLinkFromArgv(undefined)).toBe(null);
  });
});

describe('redstring://auth links (account sign-in returning to the desktop app)', () => {
  const { isAuthLink, authLinkFromArgv } = require('../../../electron/appLink.cjs');

  it('holds only auth links with a fragment, and never as shared links', () => {
    expect(isAuthLink('redstring://auth#rs_login=x&rs_state=y')).toBe(true);
    expect(isAuthLink('redstring://auth?rs_login=x')).toBe(false);
    expect(isAuthLink('redstring://open?gh=a/b/main/f.redstring')).toBe(false);
    expect(isAppLink('redstring://auth#rs_login=x')).toBe(false);
    expect(isAuthLink(`redstring://auth#${'x'.repeat(3000)}`)).toBe(false);
    expect(isAuthLink(undefined)).toBe(false);
  });

  it('takes the dev scheme only in a dev app', () => {
    const link = 'redstring-dev://auth#rs_login=x';
    expect(isAuthLink(link)).toBe(false);
    expect(isAuthLink(link, { dev: true })).toBe(true);
    expect(authLinkFromArgv(['/app', link], { dev: true })).toBe(link);
    expect(authLinkFromArgv(['/app', 'redstring://open?x'])).toBe(null);
  });
});
