import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import useGraphStore from '../../store/graphStore.js';
import useReadOnlyUniverse, { selectReadOnlyOpen } from '../../store/readOnlyUniverse.js';
import { READ_ONLY_HINT } from '../canvas/pie/readOnlyButtons.js';
import { SettingsPage, SettingsSection, SettingsRow, Toggle, OptionGroup } from './SettingsLayout.jsx';
import ActionRow from './ActionRow.jsx';
import FormulaBankRows from './FormulaBankRows.jsx';
import FormulaStarterRows from './FormulaStarterRows.jsx';
import { formatBytes } from '../../utils/formatBytes.js';
import { isCapacitor } from '../../utils/capacitorAdapter.js';
import { getAutoSaveMode, setAutoSaveMode, subscribeAutoSaveMode, AUTO_SAVE_MAX_BYTES } from '../../services/autoSaveMode.js';
import { getBackupMode, setBackupMode, subscribeBackupMode, backupUsage, deleteAllBackups } from '../../services/universeBackups.js';
import { measureCachedData, clearCachedData, measureDiscoveryHistory, clearDiscoveryHistory } from '../../services/localCaches.js';
import { exportSettings, importSettings, resetSettings } from '../../services/devicePreferences.js';

/**
 * Settings → Data: how this device keeps universes, and what it keeps besides.
 * Things that belong to one universe (its file, its repository) stay in
 * Universes; this page is for the device.
 */

const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const DataSection = ({ onCloseSettings }) => {
  const autoSaveMode = useSyncExternalStore(subscribeAutoSaveMode, getAutoSaveMode);
  const backupMode = useSyncExternalStore(subscribeBackupMode, getBackupMode);

  const [backups, setBackups] = useState(null);
  const [cacheBytes, setCacheBytes] = useState(null);
  const [discovery, setDiscovery] = useState(() => measureDiscoveryHistory());
  // A line under a row once its action has run: what happened, or why not.
  const [notes, setNotes] = useState({});
  const readOnly = useReadOnlyUniverse(selectReadOnlyOpen);
  const [busy, setBusy] = useState(null);
  const importInput = useRef(null);

  const measure = useCallback(() => {
    backupUsage().then(setBackups).catch(() => setBackups(null));
    measureCachedData().then(({ bytes }) => setCacheBytes(bytes)).catch(() => setCacheBytes(null));
    setDiscovery(measureDiscoveryHistory());
  }, []);

  useEffect(() => { measure(); }, [measure]);

  const run = async (key, action) => {
    setBusy(key);
    setNotes((n) => ({ ...n, [key]: null }));
    try {
      const note = await action();
      if (note) setNotes((n) => ({ ...n, [key]: note }));
    } catch (error) {
      setNotes((n) => ({ ...n, [key]: error?.message || 'That did not work' }));
    } finally {
      setBusy(null);
      measure();
    }
  };

  const openBackups = () => {
    useGraphStore.getState().setLeftPanelExpanded(true);
    window.dispatchEvent(new CustomEvent('redstring:open-git-history', { detail: { tab: 'backups' } }));
    onCloseSettings?.();
  };

  const backupSummary = backups && backups.count > 0
    ? `${plural(backups.count, 'copy', 'copies')}, ${formatBytes(backups.bytes)}`
    : 'None yet';

  const showSettingsFile = !isCapacitor();

  return (
    <SettingsPage>
      <SettingsSection title="Saving">
        <SettingsRow
          title="Autosave"
          description={autoSaveMode === 'auto'
            ? `Off past ${Math.round(AUTO_SAVE_MAX_BYTES / (1024 * 1024))} MB`
            : autoSaveMode === 'always'
              ? 'After every change'
              : 'Only when you save'}
          control={(
            <OptionGroup
              options={[
                { value: 'auto', label: 'Adaptive' },
                { value: 'always', label: 'Always' },
                { value: 'off', label: 'Never' }
              ]}
              value={autoSaveMode}
              onChange={setAutoSaveMode}
            />
          )}
        />
      </SettingsSection>

      <SettingsSection title="Backups">
        <SettingsRow
          title="Keep Backups"
          description="A copy every 10 minutes while you work. Keeps the last 10, then one a day for two weeks."
          control={<Toggle checked={backupMode === 'on'} onChange={(on) => setBackupMode(on ? 'on' : 'off')} />}
        />
        <ActionRow
          title="Restore a Backup"
          description="In History, under Backups"
          actionLabel="Open"
          onClick={openBackups}
        />
        <ActionRow
          title="Delete Backups"
          description={notes.backups || backupSummary}
          actionLabel="Delete"
          confirmLabel="Delete all?"
          busy={busy === 'backups'}
          busyLabel="Deleting…"
          disabled={!backups || backups.count === 0}
          onClick={() => run('backups', async () => { await deleteAllBackups(); return 'Deleted'; })}
        />
      </SettingsSection>

      <SettingsSection title="Repair">
        <ActionRow
          title="Repair Web Links"
          description={readOnly ? READ_ONLY_HINT : (notes.repair || 'Reconnect Things to the Webs that define them')}
          actionLabel="Repair"
          busy={busy === 'repair'}
          disabled={readOnly}
          onClick={() => run('repair', () => {
            const repaired = useGraphStore.getState().repairGraphLinkages();
            return repaired > 0 ? `Repaired ${plural(repaired, 'link', 'links')}` : 'Nothing needed repair';
          })}
        />
      </SettingsSection>

      <FormulaStarterRows onCloseSettings={onCloseSettings} />
      <FormulaBankRows />

      <SettingsSection title="On This Device">
        <ActionRow
          title="Cached Data"
          description={notes.cache || `Label images and lookups, rebuilt as needed${formatBytes(cacheBytes) ? `. ${formatBytes(cacheBytes)}` : ''}`}
          actionLabel="Clear"
          busy={busy === 'cache'}
          busyLabel="Clearing…"
          onClick={() => run('cache', async () => { await clearCachedData(); return 'Cleared'; })}
        />
        <ActionRow
          title="Discovery History"
          description={notes.discovery || (discovery.entries > 0 ? `${plural(discovery.entries, 'search', 'searches')} in Discover` : 'Nothing yet')}
          actionLabel="Clear"
          confirmLabel="Clear all?"
          disabled={discovery.entries === 0 && discovery.bytes === 0}
          onClick={() => run('discovery', () => { clearDiscoveryHistory(); return 'Cleared'; })}
        />
      </SettingsSection>

      {showSettingsFile && (
        <SettingsSection title="Settings">
          <ActionRow
            title="Export Settings"
            description="These preferences, as a file"
            actionLabel="Export"
            onClick={exportSettings}
          />
          <ActionRow
            title="Import Settings"
            description={notes.import || 'Use the preferences in a file. Reloads.'}
            actionLabel="Import"
            busy={busy === 'import'}
            onClick={() => importInput.current?.click()}
          />
          <ActionRow
            title="Reset Settings"
            description={notes.reset || 'Back to defaults. Reloads.'}
            actionLabel="Reset"
            confirmLabel="Reset all?"
            busy={busy === 'reset'}
            onClick={() => run('reset', () => resetSettings())}
          />
        </SettingsSection>
      )}
      {/* The picker Import opens. Last on the page, after every section, so it
          never sits between two of them or between two items. */}
      {showSettingsFile && (
        <input
          ref={importInput}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) run('import', () => importSettings(file));
          }}
        />
      )}
    </SettingsPage>
  );
};

export default DataSection;
