/**
 * The Redstring Cloud slot in a universe's Storage section, beside the
 * repository and local file slots. Shown only to someone signed in to
 * Redstring Cloud, or on a universe that already has the slot on.
 *
 * The slot is a backup that follows the universe's saves; see
 * src/services/accounts/cloudSlot.js for what it writes and when.
 */
import React, { useState } from 'react';
import { Cloud, Plus, X, Upload, Download } from 'lucide-react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import { slotLayout } from './shared/slotLayout.js';
import useAccountStore from '../../services/accounts/accountStore.js';
import { accountsEnabled } from '../../services/accounts/accountsConfig.js';
import {
  useCloudSlotStore, attachCloud, detachCloud, pushCloudNow, openCloudUniverse, describeCloudStatus
} from '../../services/accounts/cloudSlot.js';
import universeBackend from '../../services/universeBackend.js';
import useGraphStore from '../../store/graphStore.js';
import { askConfirm, showNotice } from '../shared/appDialogs.js';

const ERROR_WORDS = {
  universe_limit: 'Your plan holds one cloud universe. Upgrade in Settings › Account for more.',
  storage_limit: 'Your cloud storage is full.',
  signed_out: 'Sign in to Redstring Cloud first, in Settings › Account.',
  network_error: "Couldn't reach Redstring Cloud.",
};

export default function CloudSlot({ universe, theme, isSlim = false, isVerySlim = false }) {
  const accountStatus = useAccountStore((s) => s.status);
  const live = useCloudSlotStore((s) => s.bySlug[universe.slug]);
  const [busy, setBusy] = useState(false);
  const cloud = universe.raw?.cloud || universe.cloud || null;
  const enabled = typeof live?.enabled === 'boolean' ? live.enabled : !!cloud?.enabled;
  const signedIn = accountStatus === 'signed-in';

  if (!accountsEnabled() || (!signedIn && !enabled)) return null;

  const layout = slotLayout({ isSlim, isVerySlim, theme });
  const run = async (fn) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (error) {
      await showNotice({ title: "Redstring Cloud didn't answer as expected", message: ERROR_WORDS[error?.code] || error?.message || 'Try again in a moment.', variant: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const state = () => useGraphStore.getState();

  const addToCloud = () => run(async () => {
    let result = await attachCloud(universeBackend, universe.slug, state());
    if (result?.exists) {
      const replace = await askConfirm({
        title: `Replace “${result.exists.name || result.exists.slug}” in your cloud?`,
        message: 'Your cloud already has a universe saved under this name. Saving here replaces it.',
        confirmLabel: 'Replace it',
        variant: 'warning'
      });
      if (replace !== true) return;
      result = await attachCloud(universeBackend, universe.slug, state(), { replace: true });
    }
    if (result && !result.ok && result.error) {
      await showNotice({ title: "Couldn't save to the cloud", message: describeCloudStatus({ status: 'error', error: result.error }), variant: 'error' });
    }
  });

  const remove = () => run(async () => {
    const ok = await askConfirm({
      title: 'Stop saving to Redstring Cloud?',
      message: 'The copy already in your cloud stays there. You can delete it in Settings › Account.',
      confirmLabel: 'Stop saving'
    });
    if (ok === true) await detachCloud(universeBackend, universe.slug);
  });

  const keepThis = () => run(async () => {
    const ok = await askConfirm({
      title: 'Replace the cloud copy with this one?',
      message: 'The changes made on the other device are lost from the cloud.',
      confirmLabel: 'Replace cloud copy',
      variant: 'warning'
    });
    if (ok === true) await pushCloudNow(universeBackend, universe.slug, state(), { replace: true });
  });

  const openTheirs = () => run(async () => {
    // Opened beside this one, not saving anywhere in the cloud, so the two never write the same copy.
    await openCloudUniverse(universeBackend, cloud.slug, `${universe.name || cloud.slug} (cloud copy)`, { asCopy: true });
  });

  if (!enabled) {
    return (
      <div style={{ padding: 12, borderRadius: 6, border: `2px dashed ${theme.canvas.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <PanelIconButton
          icon={Plus}
          label={isVerySlim ? null : 'Add to Redstring Cloud'}
          variant="outline"
          size={isVerySlim ? 14 : 12}
          strokeWidth={2}
          hoverStrokeWidth={4}
          hoverTextColor={theme.accent?.primary}
          disabled={busy}
          style={{ fontSize: '0.7rem', color: theme.canvas.textSecondary, borderColor: theme.canvas.border, ...(isVerySlim && { padding: '5px' }) }}
          onClick={addToCloud}
          title={isVerySlim ? 'Add to Redstring Cloud' : undefined}
        />
      </div>
    );
  }

  const status = live?.status || 'idle';
  const description = status === 'idle' && cloud.lastSaved
    ? `Last saved to the cloud ${new Date(cloud.lastSaved).toLocaleString()}`
    : describeCloudStatus(live || { status: 'idle' });

  return (
    <div
      data-cloud-slot={universe.slug}
      style={{ padding: 8, backgroundColor: theme.canvas.bg, borderRadius: 6, border: `2px solid ${theme.canvas.border}`, display: 'flex', flexDirection: 'column', gap: 6, maxWidth: '100%', overflow: 'hidden' }}
    >
      <div style={layout.headerStyle}>
        <div style={layout.labelStyle}>
          <Cloud size={14} style={{ flexShrink: 0 }} />
          <span style={layout.labelTextStyle}>Redstring Cloud</span>
        </div>
        <div style={layout.buttonRowStyle}>
          <PanelIconButton
            icon={Upload}
            size={layout.buttonSize}
            style={layout.buttonStyle}
            title="Save to the cloud now"
            disabled={busy || !signedIn || status === 'conflict'}
            onClick={() => run(() => pushCloudNow(universeBackend, universe.slug, state()))}
          />
          <PanelIconButton
            icon={X}
            size={layout.buttonSize}
            style={layout.buttonStyle}
            title="Stop saving to the cloud"
            disabled={busy}
            onClick={remove}
          />
        </div>
      </div>
      <div style={{ fontSize: '0.68rem', color: status === 'conflict' || status === 'error' ? theme.canvas.brand : theme.canvas.textSecondary }}>
        {description}
      </div>
      {status === 'conflict' && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <PanelIconButton icon={Upload} label="Keep this one" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={keepThis} />
          <PanelIconButton icon={Download} label="Open the cloud copy" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={openTheirs} />
        </div>
      )}
    </div>
  );
}
