/**
 * Shown in a cloud-primary universe's Storage when its repository was
 * changed outside Redstring. Saving to the repository is paused until the
 * person brings the change in (it becomes the cloud version) or skips it
 * (the cloud copy goes on top; Git history keeps the change).
 */
import React, { useState } from 'react';
import { Download, Upload } from 'lucide-react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import { useGitMirrorStore } from '../../services/gitMirror.js';
import universeBackend from '../../services/universeBackend.js';
import { askConfirm, showNotice } from '../shared/appDialogs.js';

export default function MirrorEditNotice({ universe, theme }) {
  const edit = useGitMirrorStore((s) => s.bySlug[universe.slug]);
  const [busy, setBusy] = useState(false);
  if (!edit) return null;

  const run = async (choice) => {
    if (busy) return;
    if (choice === 'skip') {
      const ok = await askConfirm({
        title: 'Skip the change made in the repository?',
        message: 'The cloud copy is saved over it. Git history keeps the change, so it can be brought back from there.',
        confirmLabel: 'Skip it'
      });
      if (ok !== true) return;
    }
    setBusy(true);
    try {
      await universeBackend.resolveMirrorEdit(universe.slug, choice);
    } catch (error) {
      await showNotice({ title: "Couldn't settle the repository change", message: error?.code === 'NOT_ACTIVE' ? 'Open the universe first.' : (error?.message || 'Try again in a moment.'), variant: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-git-mirror-edit={universe.slug}
      role="alert"
      style={{ padding: 8, borderRadius: 6, border: `2px solid ${theme.canvas.brand}`, backgroundColor: theme.canvas.bg, display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      <div style={{ fontSize: '0.68rem', color: theme.canvas.brand }}>
        The repository was changed outside Redstring, so saving to it is paused.
        {edit.readable ? ' Bring the change in to make it the cloud version, or skip it to keep the cloud copy.' : " The file there isn't a universe Redstring can read, so it can only be skipped."}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {edit.readable && (
          <PanelIconButton icon={Download} label="Bring it in" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={() => run('bring-in')} />
        )}
        <PanelIconButton icon={Upload} label="Skip it" size={12} variant="outline" style={{ fontSize: '0.7rem' }} disabled={busy} onClick={() => run('skip')} />
      </div>
    </div>
  );
}
