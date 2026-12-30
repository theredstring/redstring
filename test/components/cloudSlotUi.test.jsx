import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import CloudSlot from '../../src/components/universe-manager/CloudSlot.jsx';
import useAccountStore from '../../src/services/accounts/accountStore.js';
import { __setAccountsUrlForTests } from '../../src/services/accounts/accountsConfig.js';
import { __resetCloudSlotForTests, useCloudSlotStore } from '../../src/services/accounts/cloudSlot.js';

const theme = { canvas: { bg: '#fff', brand: '#800', textPrimary: '#000', textSecondary: '#333', border: '#999' }, accent: { primary: '#800' }, darkMode: false };
const universe = (cloud) => ({ slug: 'u1', name: 'My Map', raw: cloud ? { cloud } : {} });

beforeEach(() => {
  cleanup();
  __setAccountsUrlForTests('https://accounts.example.test');
  __resetCloudSlotForTests();
  useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } } });
});

describe('the Redstring Cloud storage slot', () => {
  it('is a ready slot of its own when signed in: one press saves here', () => {
    const { container } = render(<CloudSlot universe={universe(null)} theme={theme} />);
    expect(screen.getByText('Redstring Cloud')).toBeTruthy();
    expect(screen.getByText('Save here')).toBeTruthy();
    expect(container.querySelector('[data-cloud-slot-state="ready"]')).toBeTruthy();
    expect(screen.queryByText(/Add to Redstring Cloud|Connect/)).toBeNull();
  });

  it('says to sign in when signed out, and opens Settings › Account', () => {
    useAccountStore.setState({ status: 'signed-out' });
    const seen = [];
    const listen = (e) => seen.push(e.detail?.section);
    window.addEventListener('openSettingsModal', listen);
    render(<CloudSlot universe={universe(null)} theme={theme} />);
    expect(screen.getByText(/Sign in to keep this universe/)).toBeTruthy();
    fireEvent.click(screen.getByText('Sign in'));
    window.removeEventListener('openSettingsModal', listen);
    expect(seen).toEqual(['account']);
  });

  it("isn't there at all in a build without accounts", () => {
    __setAccountsUrlForTests(null);
    useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } } });
    const again = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' })} theme={theme} />);
    expect(again.container.textContent).toBe('');
  });

  it('shows a slot that is on, and the choice when the cloud copy changed elsewhere', () => {
    useCloudSlotStore.setState({ bySlug: { u1: { status: 'conflict', error: 'changed_elsewhere' } } });
    render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' })} theme={theme} />);
    expect(screen.getByText('Redstring Cloud')).toBeTruthy();
    expect(screen.getByText(/changed on another device/)).toBeTruthy();
    expect(screen.getByText('Keep this one')).toBeTruthy();
    expect(screen.getByText('Open the cloud copy')).toBeTruthy();
  });
  it("shows another account's universe as theirs, with nothing to press that writes", () => {
    useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-bob' } } });
    useCloudSlotStore.setState({ bySlug: { u1: { status: 'conflict', error: 'changed_elsewhere' } } });
    const { container } = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' })} theme={theme} />);
    expect(container.querySelector('[data-cloud-slot-state="other-account"]')).toBeTruthy();
    expect(screen.getByText(/Saved in another Redstring account/)).toBeTruthy();
    expect(screen.queryByText('Keep this one')).toBeNull();
    expect(screen.queryByText('Open the cloud copy')).toBeNull();
    expect(container.querySelector('button[title="Save to the cloud now"]').disabled).toBe(true);
  });

  it('says a slot linked before owners were recorded is paused', () => {
    const { container } = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', etag: '"e1"' })} theme={theme} />);
    expect(container.querySelector('[data-cloud-slot-state="owner-unknown"]')).toBeTruthy();
    expect(screen.getByText(/paused until the account that saved it signs in/)).toBeTruthy();
  });
});

