import React, { useSyncExternalStore } from 'react';
import { SettingsRow, OptionGroup } from './SettingsLayout.jsx';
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
    <SettingsRow
      data-new-universe-home={home}
      title="New universes"
      description={newUniverseHomeText(me)}
      control={<OptionGroup options={OPTIONS} value={home} onChange={setNewUniverseHome} />}
    />
  );
}
