import React, { useSyncExternalStore } from 'react';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import { getNewUniverseHome, setNewUniverseHome, subscribeNewUniverseHome } from '../../services/accounts/cloudDefault.js';

/**
 * Settings › Account › New universes: where a universe you create starts.
 * Only shown signed in. See src/services/accounts/cloudDefault.js.
 */
const OPTIONS = [
  { value: 'cloud', label: 'Redstring Cloud' },
  { value: 'device', label: 'This device' }
];

export const newUniverseHomeText = (me) => {
  const max = me?.plan?.max_universes;
  return max === 1
    ? 'Where a universe you create starts. Your plan holds one cloud universe; past that, new ones start on this device.'
    : 'Where a universe you create starts. Opening a file or a repository keeps the place you chose.';
};

export default function NewUniverseHomeRow({ me }) {
  const home = useSyncExternalStore(subscribeNewUniverseHome, getNewUniverseHome);
  return (
    <div className="settings-row" data-new-universe-home={home}>
      <div className="settings-row-label">
        New universes
        <div className="settings-row-description">{newUniverseHomeText(me)}</div>
      </div>
      <div className="settings-option-group">
        {OPTIONS.map((opt) => (
          <PanelIconButton
            key={opt.value}
            label={opt.label}
            labelFontSize={11}
            variant="outline"
            active={home === opt.value}
            onClick={() => setNewUniverseHome(opt.value)}
            style={{ padding: '5px 12px' }}
          />
        ))}
      </div>
    </div>
  );
}
