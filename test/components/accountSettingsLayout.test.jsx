import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { layoutProblems } from '../helpers/settingsLayoutCheck.js';

/**
 * Settings → Account in each of its states holds to the shared Settings
 * layout (settings/SettingsLayout.jsx): sections of items, nothing spacing or
 * ruling itself. The settings layout guard only sees the "not set up in this
 * build" state, because tests run without an accounts server.
 */

vi.mock('../../src/services/accounts/accountsConfig.js', async (orig) => ({
  ...(await orig()),
  accountsEnabled: () => true
}));

vi.mock('../../src/services/accounts/accountsClient.js', async (orig) => ({
  ...(await orig()),
  refreshAccount: vi.fn(async () => {}),
  loadConfig: vi.fn(async () => {}),
  listCloudUniverses: vi.fn(async () => [
    { slug: 'my-map', name: 'My Map', size_bytes: 2048, updated_at: '2026-12-28T12:00:00Z' }
  ])
}));

const { default: AccountSection } = await import('../../src/components/settings/AccountSection.jsx');
const { default: useAccountStore } = await import('../../src/services/accounts/accountStore.js');

const ME = {
  user: { name: 'Ada', email: 'ada@example.com' },
  identities: [{ provider: 'google', email: 'ada@example.com' }],
  plan: { id: 'free', name: 'Free', max_bytes: 50 * 1024 * 1024, max_universes: 1 },
  usage: { bytes: 60 * 1024 * 1024, universes: 1 }
};

const renderIn = async (state) => {
  useAccountStore.setState(state);
  const { container } = render(<div className="settings-modal-content"><AccountSection /></div>);
  await act(async () => {});
  return container.firstChild;
};

beforeEach(() => useAccountStore.setState({ status: 'idle', me: null, config: null, notice: null }));
afterEach(() => cleanup());

describe('Settings → Account layout', () => {
  it('is laid out from the shared pieces while signed out', async () => {
    const content = await renderIn({ status: 'signed-out', notice: { type: 'error', text: 'That did not work' } });
    expect(content.textContent).toContain('Continue with Google');
    expect(layoutProblems(content)).toEqual([]);
  });

  it('is laid out from the shared pieces while signed in, over its limits', async () => {
    const content = await renderIn({ status: 'signed-in', me: ME, config: { billing: true, providers: ['google', 'github'] } });
    expect(content.textContent).toContain('My Map');
    expect(content.textContent).toContain("You're over this plan's limits");
    expect(layoutProblems(content)).toEqual([]);
  });

  it('is laid out from the shared pieces while checking', async () => {
    const content = await renderIn({ status: 'idle' });
    expect(layoutProblems(content)).toEqual([]);
  });
});
