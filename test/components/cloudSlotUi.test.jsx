import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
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

  it('shows a slot that is on, and the choice when the cloud is only a copy and it changed elsewhere', () => {
    useCloudSlotStore.setState({ bySlug: { u1: { status: 'conflict', error: 'changed_elsewhere' } } });
    render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' })} theme={theme} />);
    expect(screen.getByText('Redstring Cloud')).toBeTruthy();
    expect(screen.getByText(/changed on another device/)).toBeTruthy();
    expect(screen.getByText('Save this one to the cloud')).toBeTruthy();
    expect(screen.getByText('Open the cloud copy')).toBeTruthy();
  });

  it("with the cloud as source of truth, a clash offers no way to write over it, only to keep a backup and take the cloud's", async () => {
    const { default: backend } = await import('../../src/services/universeBackend.js');
    const settle = vi.spyOn(backend, 'resolveCloudClash').mockResolvedValue({ ok: true, backup: 'b1' });
    useCloudSlotStore.setState({ bySlug: { u1: { status: 'conflict', error: 'changed_elsewhere' } } });
    render(<CloudSlot universe={{ ...universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' }), sourceOfTruth: 'cloud' }} theme={theme} />);
    expect(screen.queryByText('Save this one to the cloud')).toBeNull();
    expect(screen.queryByText('Keep this one')).toBeNull();
    fireEvent.click(screen.getByText('Keep my changes as a backup, then open the cloud copy'));
    await waitFor(() => expect(settle).toHaveBeenCalledWith('u1'));
    settle.mockRestore();
  });

  it('points to the backup a clash left, and opens it', async () => {
    const { default: backend } = await import('../../src/services/universeBackend.js');
    const get = vi.spyOn(backend, 'getUniverse').mockImplementation((slug) => (slug === 'b1' ? { slug: 'b1', name: 'My Map (backup, Dec 30, 2:14 PM)' } : null));
    const open = vi.spyOn(backend, 'switchActiveUniverse').mockResolvedValue(undefined);
    const { container } = render(<CloudSlot universe={{ ...universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada', lastBackup: { slug: 'b1', name: 'My Map (backup, Dec 30, 2:14 PM)' } }), sourceOfTruth: 'cloud' }} theme={theme} />);
    expect(container.querySelector('[data-cloud-clash-backup="b1"]')).toBeTruthy();
    expect(screen.getByText(/are in “My Map \(backup, Dec 30, 2:14 PM\)”/)).toBeTruthy();
    fireEvent.click(screen.getByText('Open it'));
    await waitFor(() => expect(open).toHaveBeenCalledWith('b1'));
    get.mockRestore(); open.mockRestore();
  });
  it("shows another account's universe as theirs, with nothing to press that writes", () => {
    useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-bob' } } });
    useCloudSlotStore.setState({ bySlug: { u1: { status: 'conflict', error: 'changed_elsewhere' } } });
    const { container } = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' })} theme={theme} />);
    expect(container.querySelector('[data-cloud-slot-state="other-account"]')).toBeTruthy();
    expect(screen.getByText(/Saved in another Redstring account/)).toBeTruthy();
    expect(screen.queryByText('Save this one to the cloud')).toBeNull();
    expect(screen.queryByText('Open the cloud copy')).toBeNull();
    expect(container.querySelector('button[title="Save to the cloud now"]').disabled).toBe(true);
  });

  it('says a slot linked before owners were recorded is paused', () => {
    const { container } = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', etag: '"e1"' })} theme={theme} />);
    expect(container.querySelector('[data-cloud-slot-state="owner-unknown"]')).toBeTruthy();
    expect(screen.getByText(/paused until the account that saved it signs in/)).toBeTruthy();
  });
  it('lists earlier versions on request, with Restore only for the open universe', async () => {
    const { __resetAccountsForTests, SESSION_SECRET } = await import('../../src/services/accounts/accountsClient.js');
    const { __setSecretBackendForTests, setSecret } = await import('../../src/utils/secureStore.js');
    __setSecretBackendForTests(null);
    __resetAccountsForTests({ open: () => {} });
    await setSecret(SESSION_SECRET, `rss_${'d'.repeat(43)}`);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ snapshots: [
      { id: 'snp_aaaaaaaaaaaaaaaaaaaa', saved_at: Date.UTC(2026, 11, 28, 15), size_bytes: 2048 },
      { id: 'snp_bbbbbbbbbbbbbbbbbbbb', saved_at: Date.UTC(2026, 11, 21, 15), size_bytes: 1024 }
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const { container } = render(<CloudSlot universe={universe({ enabled: true, slug: 'my-map', accountId: 'acct-ada' })} theme={theme} />);
    expect(container.querySelector('[data-cloud-history]')).toBeNull();
    fireEvent.click(container.querySelector('button[title="Earlier versions"]'));
    await waitFor(() => expect(container.querySelectorAll('[data-snapshot]').length).toBe(2));
    expect(String(fetch.mock.calls[0][0])).toMatch(/\/v1\/universes\/my-map\/snapshots$/);
    expect(screen.getAllByText('Restore')[0].closest('button').disabled).toBe(true);
    expect(screen.getAllByText('Open a copy')).toHaveLength(2);
  });
});


describe('an edit made in a mirrored repository', () => {
  it('shows only when there is one, offers both choices for a readable one and only Skip otherwise', async () => {
    const { default: MirrorEditNotice } = await import('../../src/components/universe-manager/MirrorEditNotice.jsx');
    const { useGitMirrorStore } = await import('../../src/services/gitMirror.js');
    useGitMirrorStore.setState({ bySlug: {} });
    const first = render(<MirrorEditNotice universe={{ slug: 'u1' }} theme={theme} />);
    expect(first.container.textContent).toBe('');
    first.unmount();
    useGitMirrorStore.setState({ bySlug: { u1: { sha: 'x', readable: true } } });
    const second = render(<MirrorEditNotice universe={{ slug: 'u1' }} theme={theme} />);
    expect(screen.getByText(/changed outside Redstring/)).toBeTruthy();
    expect(screen.getByText('Bring it in')).toBeTruthy();
    expect(screen.getByText('Skip it')).toBeTruthy();
    second.unmount();
    useGitMirrorStore.setState({ bySlug: { u1: { sha: 'x', readable: false } } });
    render(<MirrorEditNotice universe={{ slug: 'u1' }} theme={theme} />);
    expect(screen.queryByText('Bring it in')).toBeNull();
    expect(screen.getByText(/can only be skipped/)).toBeTruthy();
  });
});
