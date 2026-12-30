/**
 * A cloud universe's version history, inside its Redstring Cloud slot: the
 * snapshots the server keeps (denser toward now), each one restorable as the
 * current version or openable as a copy beside it.
 */
import React, { useEffect, useRef, useState } from 'react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import { listCloudSnapshots } from '../../services/accounts/accountsClient.js';
import { restoreSnapshot, openSnapshotAsCopy } from '../../services/accounts/cloudSlot.js';
import { formatBytes } from '../../utils/formatBytes.js';
import { askConfirm } from '../shared/appDialogs.js';

const when = (ms) => new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export default function CloudHistory({ backend, universe, cloudSlug, theme, onError }) {
  const [snapshots, setSnapshots] = useState(null);
  const [busy, setBusy] = useState(null);
  // Read once per cloud copy; a new onError each render must not fetch again.
  const errorRef = useRef(onError);
  errorRef.current = onError;

  useEffect(() => {
    let live = true;
    listCloudSnapshots(cloudSlug).then((list) => { if (live) setSnapshots(list); }).catch((error) => { if (live) { setSnapshots([]); errorRef.current?.(error); } });
    return () => { live = false; };
  }, [cloudSlug]);

  const run = async (key, fn) => {
    if (busy) return;
    setBusy(key);
    try { await fn(); } catch (error) { errorRef.current?.(error); } finally { setBusy(null); }
  };
  const isOpen = backend.activeUniverseSlug === universe.slug;

  if (snapshots === null) return <div style={{ fontSize: '0.66rem', color: theme.canvas.textSecondary }}>Loading earlier versions…</div>;
  if (!snapshots.length) return <div style={{ fontSize: '0.66rem', color: theme.canvas.textSecondary }}>No earlier versions yet. They're kept as you save.</div>;
  return (
    <div data-cloud-history={universe.slug} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {snapshots.map((s) => (
        <div key={s.id} data-snapshot={s.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.66rem', color: theme.canvas.textSecondary }}>
          <span style={{ flex: 1 }}>{when(s.saved_at)} · {formatBytes(s.size_bytes) || '0 MB'}</span>
          <PanelIconButton
            label="Restore" size={11} variant="outline" style={{ fontSize: '0.64rem' }}
            disabled={!!busy || !isOpen}
            title={isOpen ? 'Make this the current version' : 'Open the universe first'}
            onClick={() => run(`r-${s.id}`, async () => {
              const ok = await askConfirm({
                title: 'Restore this version?',
                message: `The universe goes back to how it was on ${when(s.saved_at)}. The version you have now stays in the history.`,
                confirmLabel: 'Restore'
              });
              if (ok === true) await restoreSnapshot(backend, universe.slug, s.id);
            })}
          />
          <PanelIconButton
            label="Open a copy" size={11} variant="outline" style={{ fontSize: '0.64rem' }}
            disabled={!!busy}
            onClick={() => run(`o-${s.id}`, () => openSnapshotAsCopy(backend, universe.slug, s.id, `${universe.name || universe.slug} (${when(s.saved_at)})`))}
          />
        </div>
      ))}
    </div>
  );
}
