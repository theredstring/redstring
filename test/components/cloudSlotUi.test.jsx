import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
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
  useAccountStore.setState({ status: 'signed-in', me: null });
});

describe('the Redstring Cloud storage slot', () => {
  it('offers to add the universe when signed in', () => {
    render(<CloudSlot universe={universe(null)} theme={theme} />);
    expect(screen.getByText('Add to Redstring Cloud')).toBeTruthy();
  });

  it('is hidden when signed out and the slot is off, and when accounts are off', () => {
    useAccountStore.setState({ status: 'signed-out' });
    const { container } = render(<CloudSlot universe={universe(null)} theme={theme} />);
    expect(container.textContent).toBe('');
    cleanup();
    __setAccountsUrlForTests(null);
    useAccountStore.setState({ status: 'signed-in' });
    const again = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map' })} theme={theme} />);
    expect(again.container.textContent).toBe('');
  });

  it('shows a slot that is on, and the choice when the cloud copy changed elsewhere', () => {
    useCloudSlotStore.setState({ bySlug: { u1: { status: 'conflict', error: 'changed_elsewhere' } } });
    render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map' })} theme={theme} />);
    expect(screen.getByText('Redstring Cloud')).toBeTruthy();
    expect(screen.getByText(/changed on another device/)).toBeTruthy();
    expect(screen.getByText('Keep this one')).toBeTruthy();
    expect(screen.getByText('Open the cloud copy')).toBeTruthy();
  });
});
