/**
 * The Redstring Cloud slot in a universe's Storage section, a slot of its own
 * beside the repository and local file slots. Builds with accounts turned on
 * always show it: signed in, it's ready to save with one press; signed out,
 * it says to sign in. Builds without accounts never show it.
 *
 * The cloud is either the universe's source of truth or a copy of it; see
 * src/services/accounts/cloudSlot.js for what it writes and when. As the
 * source of truth it wins a clash, with this device's edits kept as a backup
 * universe first.
 */
import React, { useState } from 'react';
import { Cloud, X, Upload, Download, LogIn, History } from 'lucide-react';
import CloudHistory from './CloudHistory.jsx';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import { slotLayout } from './shared/slotLayout.js';
import useAccountStore from '../../services/accounts/accountStore.js';
import { accountsEnabled } from '../../services/accounts/accountsConfig.js';
import {
  useCloudSlotStore, attachCloud, detachCloud, pushCloudNow, openCloudUniverse, describeCloudStatus,
  isCloudPrimary, noteCloudPrimary, cloudOwnership
} from '../../services/accounts/cloudSlot.js';
import SourceOfTruthPill from './shared/SourceOfTruthPill.jsx';
import universeBackend from '../../services/universeBackend.js';
import useGraphStore from '../../store/graphStore.js';
import { askConfirm, showNotice } from '../shared/appDialogs.js';

const ERROR_WORDS = {
  universe_limit: 'Your plan holds one cloud universe. Upgrade in Settings › Account for more.',
  storage_limit: 'Your cloud storage is full.',
  signed_out: 'Sign in to Redstring Cloud first, in Settings › Account.',
  network_error: "Couldn't reach Redstring Cloud.",
  other_account: 'This universe is saved in another Redstring account. Make a copy of it to save it to yours.',
};

export default function CloudSlot({ universe, theme, isSlim = false, isVerySlim = false }) {
  const accountStatus = useAccountStore((s) => s.status);
  // Read so the slot redraws when a different account signs in.
  useAccountStore((s) => s.me?.user?.id || null);
  const live = useCloudSlotStore((s) => s.bySlug[universe.slug]);
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const cloud = universe.raw?.cloud || universe.cloud || null;
  const enabled = typeof live?.enabled === 'boolean' ? live.enabled : !!cloud?.enabled;
  const signedIn = accountStatus === 'signed-in';
  const primary = typeof live?.primary === 'boolean' ? live.primary : isCloudPrimary(universe) || isCloudPrimary(universe.raw);
  const repoLinked = !!(universe.raw?.gitRepo?.linkedRepo);
  const owner = cloudOwnership(universe.raw || universe);
  // Another account's universe, or one linked before owners were recorded: shown, never written.
  const ownerStop = enabled && signedIn && (owner === 'other' || owner === 'unknown');
  const mine = signedIn && !ownerStop;

  if (!accountsEnabled()) return null;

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
      message: primary
        ? 'This device\'s copy becomes the primary. The copy already in your cloud stays there; you can delete it in Settings › Account.'
        : 'The copy already in your cloud stays there. You can delete it in Settings › Account.',
      confirmLabel: 'Stop saving'
    });
    if (ok === true) {
      await detachCloud(universeBackend, universe.slug);
      noteCloudPrimary(universe.slug, false);
    }
  });

  const makePrimary = () => run(async () => {
    const ok = await askConfirm({
      title: 'Make Redstring Cloud the source of truth?',
      message: 'This universe is uploaded now, and from then on the cloud copy is the one it opens from. A linked local file and a linked repository keep copies of it.',
      confirmLabel: 'Make it primary'
    });
    if (ok !== true) return;
    await universeBackend.setSourceOfTruth(universe.slug, 'cloud');
    noteCloudPrimary(universe.slug, true);
  });

  const settleClash = () => run(async () => {
    const result = await universeBackend.resolveCloudClash(universe.slug);
    if (!result?.ok) {
      await showNotice({ title: "Couldn't keep a backup", message: "This device's copy stays open, and nothing uploads until a backup can be kept. Free some space in this browser and try again.", variant: 'error' });
    }
  });

  const openBackup = () => run(async () => {
    await universeBackend.switchActiveUniverse(cloud.lastBackup.slug);
  });

  const dismissBackup = () => run(async () => {
    const { lastBackup: _seen, ...rest } = cloud;
    await universeBackend.updateUniverse(universe.slug, { cloud: rest });
  });

  const keepThis = () => run(async () => {
    const ok = await askConfirm({
      title: 'Replace the cloud copy with this one?',
      message: "This device is this universe's source of truth. The copy the other device saved stays in the cloud's earlier versions.",
      confirmLabel: 'Replace cloud copy',
      variant: 'warning'
    });
    if (ok === true) await pushCloudNow(universeBackend, universe.slug, state(), { replace: true });
  });

  const openTheirs = () => run(async () => {
    // Opened beside this one, not saving anywhere in the cloud, so the two never write the same copy.
    await openCloudUniverse(universeBackend, cloud.slug, `${universe.name || cloud.slug} (cloud copy)`, { asCopy: true });
  });

  const closedHere = enabled && !!cloud?.closed && owner !== 'mine';
  const status = ownerStop ? (owner === 'other' ? 'other-account' : 'owner-unknown') : closedHere ? 'closed' : (live?.status || 'idle');
  const description = !enabled
    ? (signedIn ? 'Not saving here yet. One press keeps a copy in your cloud as you work.' : 'Sign in to keep this universe in your Redstring Cloud.')
    : !ownerStop && !closedHere && status === 'idle' && cloud.lastSaved
      ? `Saving here. Last saved ${new Date(cloud.lastSaved).toLocaleString()}.`
      : describeCloudStatus(ownerStop || closedHere ? { status } : (live || { status: 'idle' }));
  const openAccount = () => window.dispatchEvent(new CustomEvent('openSettingsModal', { detail: { section: 'account' } }));

  return (
    <div
      data-cloud-slot={universe.slug}
      data-cloud-slot-state={ownerStop || closedHere ? status : enabled ? (primary ? 'primary' : 'on') : signedIn ? 'ready' : 'signed-out'}
      style={{ padding: 8, backgroundColor: theme.canvas.bg, borderRadius: 6, border: `2px solid ${enabled && primary ? theme.canvas.brand : theme.canvas.border}`, display: 'flex', flexDirection: 'column', gap: 6, maxWidth: '100%', overflow: 'hidden' }}
    >
      <div style={layout.headerStyle}>
        <div style={layout.labelStyle}>
          <Cloud size={14} style={{ flexShrink: 0 }} />
          <span style={layout.labelTextStyle}>Redstring Cloud</span>
        </div>
        {!enabled && (
          <div style={layout.buttonRowStyle}>
            <PanelIconButton
              icon={signedIn ? Upload : LogIn}
              label={signedIn ? 'Save here' : 'Sign in'}
              variant="outline"
              size={12}
              disabled={busy}
              style={{ fontSize: '0.7rem' }}
              onClick={signedIn ? addToCloud : openAccount}
            />
          </div>
        )}
        {enabled && <div style={layout.buttonRowStyle}>
          <PanelIconButton
            icon={Upload}
            size={layout.buttonSize}
            style={layout.buttonStyle}
            title="Save to the cloud now"
            disabled={busy || !mine || status === 'conflict'}
            onClick={() => run(() => pushCloudNow(universeBackend, universe.slug, state()))}
          />
          <PanelIconButton
            icon={History}
            size={layout.buttonSize}
            style={layout.buttonStyle}
            title={showHistory ? 'Hide earlier versions' : 'Earlier versions'}
            disabled={!mine || closedHere}
            onClick={() => setShowHistory((v) => !v)}
          />
          <PanelIconButton
            icon={X}
            size={layout.buttonSize}
            style={layout.buttonStyle}
            title="Stop saving to the cloud"
            disabled={busy}
            onClick={remove}
          />
        </div>}
      </div>
      <div style={{ fontSize: '0.68rem', color: status === 'conflict' || status === 'error' || ownerStop ? theme.canvas.brand : theme.canvas.textSecondary }}>
        {description}
      </div>
      {enabled && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <SourceOfTruthPill
            isSourceOfTruth={primary}
            canToggle={!primary && mine && status !== 'conflict' && !busy}
            onSelect={makePrimary}
          />
          {primary && repoLinked && (
            <span style={{ fontSize: '0.66rem', color: theme.canvas.textSecondary }}>
              The repository is a copy of the cloud: saves go out to it, and changes made there are shown to you first.
            </span>
          )}
        </div>
      )}
      {enabled && mine && !closedHere && showHistory && cloud?.slug && (
        <CloudHistory
          backend={universeBackend}
          universe={universe}
          cloudSlug={cloud.slug}
          theme={theme}
          onError={(error) => showNotice({ title: "Couldn't reach the earlier versions", message: ERROR_WORDS[error?.code] || error?.message || 'Try again in a moment.', variant: 'error' })}
        />
      )}
      {status === 'conflict' && mine && primary && (
        // The cloud is the source of truth, so it wins; this is only here when keeping the backup failed.
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <PanelIconButton icon={Download} label="Keep my changes as a backup, then open the cloud copy" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={settleClash} />
        </div>
      )}
      {status === 'conflict' && mine && !primary && (
        // This device is the source of truth here; the cloud only keeps a copy.
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <PanelIconButton icon={Upload} label="Save this one to the cloud" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={keepThis} />
          <PanelIconButton icon={Download} label="Open the cloud copy" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={openTheirs} />
        </div>
      )}
      {enabled && mine && cloud?.lastBackup?.slug && universeBackend.getUniverse?.(cloud.lastBackup.slug) && (
        <div data-cloud-clash-backup={cloud.lastBackup.slug} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: '0.68rem', color: theme.canvas.textSecondary }}>
          <span>Changes from this device that another device's save replaced are in “{cloud.lastBackup.name}”.</span>
          <PanelIconButton label="Open it" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={openBackup} />
          <PanelIconButton label="Got it" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={dismissBackup} />
        </div>
      )}
    </div>
  );
}
