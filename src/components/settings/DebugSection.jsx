import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import useGraphStore from '../../store/graphStore.js';
import { getStorageKey } from '../../utils/storageUtils.js';
import debugConfig from '../../utils/debugConfig.js';
import { SettingsPage, SettingsSection, SettingsRow, Toggle, OptionGroup } from './SettingsLayout.jsx';
import ActionRow from './ActionRow.jsx';
import DialogGallery from './DialogGallery.jsx';
import ModalGallery from './ModalGallery.jsx';
import PaletteEditor from './PaletteEditor.jsx';
import DruidWarningDialog from './DruidWarningDialog.jsx';
import ConfirmDialog from '../shared/ConfirmDialog.jsx';
import WhatsNewRehearsal from './WhatsNewRehearsal.jsx';

/**
 * Debug settings, moved here from the Debug submenu in RedstringMenu.
 *
 * Same switches, one surface, and reachable on a phone — the menu version was a
 * hover-driven cascade, which is why half of these were console-only in
 * practice. Hidden behind five taps on About, the way a build-number easter egg
 * works, so it is out of the way without being developer-only.
 */

const LAYOUT_ALGORITHMS = [
  { label: 'Best', value: 'best' },
  { label: 'Pattern', value: 'pattern' },
  { label: 'Force', value: 'node-driven' },
  { label: 'Euler', value: 'euler' },
  { label: 'Hybrid', value: 'hybrid' }
];

const DebugSection = ({ onCloseSettings, onRelock }) => {
  const [settings, setSettings] = useState(() => debugConfig.getConfig());
  // Switching the Druid on waits for its warning to be confirmed.
  const [askDruid, setAskDruid] = useState(false);
  const [askDisableStorage, setAskDisableStorage] = useState(false);

  useEffect(() => debugConfig.addListener(setSettings), []);

  const groupLayoutAlgorithm = useGraphStore(s => s.autoLayoutSettings?.groupLayoutAlgorithm || 'best');
  const showClusterHulls = useGraphStore(s => s.autoLayoutSettings?.showClusterHulls || false);

  const resetOnboarding = async () => {
    try {
      localStorage.removeItem(getStorageKey('redstring-welcome-seen'));
      localStorage.removeItem(getStorageKey('redstring_workspace_folder_path'));
      indexedDB.deleteDatabase(getStorageKey('RedstringFolderStorage'));
      sessionStorage.clear();
      console.log('[Debug] Onboarding state reset - reloading...');
      window.location.reload();
    } catch (error) {
      console.error('[Debug] Failed to reset onboarding:', error);
    }
  };

  return (
    <SettingsPage>
      <SettingsSection title="Overlays">
        <SettingsRow
          title="Debug Overlay"
          description="On-canvas readout of viewport, selection, and sync state"
          control={<Toggle checked={!!settings.showDebugOverlay} onChange={(v) => debugConfig.setDebugOverlayEnabled(v)} />}
        />
        <SettingsRow
          title="Thing Hitboxes"
          description="Draw the region that actually receives clicks around each Thing"
          control={<Toggle checked={!!settings.showNodeHitboxes} onChange={(v) => debugConfig.setNodeHitboxesEnabled(v)} />}
        />
        <SettingsRow
          title="Cluster Hulls"
          description="Outline each connected group of Things on the canvas"
          control={<Toggle checked={!!showClusterHulls} onChange={() => useGraphStore.getState().toggleShowClusterHulls?.()} />}
        />
      </SettingsSection>

      <SettingsSection title="Layout">
        <SettingsRow
          title="Group Layout Algorithm"
          description="Pattern detects each component's shape and lays it out predictably, falling back to Force for tangled Webs and for Webs with groups. Euler places regions first."
          control={(
            <OptionGroup
              options={LAYOUT_ALGORITHMS}
              value={groupLayoutAlgorithm}
              onChange={(v) => useGraphStore.getState().setGroupLayoutAlgorithm?.(v)}
            />
          )}
        />
        <ActionRow
          title="Generate Test Graph"
          description="Build a throwaway Web of a chosen size and shape"
          actionLabel="Open"
          onClick={() => {
            // Settings is a full-screen overlay, so it has to get out of the way
            // before the generator modal it opens is visible.
            onCloseSettings?.();
            window.dispatchEvent(new Event('redstring:open-auto-graph-modal'));
          }}
        />
      </SettingsSection>

      <SettingsSection title="Features">
        <SettingsRow
          title="The Wizard"
          description="The AI panel and its tool-calling loop"
          control={<Toggle checked={!!settings.enableWizard} onChange={(v) => debugConfig.setWizardEnabled(v)} />}
        />
        <SettingsRow
          title="Tool Call Details"
          description="A chevron on each Wizard tool call that opens its arguments and raw result. Copy Conversation includes them either way."
          control={<Toggle checked={!!settings.showToolCallDetails} onChange={(v) => debugConfig.setToolCallDetailsEnabled(v)} />}
        />
        <SettingsRow
          title="The Druid"
          description="A panel for letting a small local model live in the open universe and watching it think. It writes into whatever universe is open, so give it one of its own."
          control={(
            <Toggle
              checked={!!settings.showDruid}
              onChange={(v) => {
                if (v) { setAskDruid(true); return; }
                debugConfig.setDruidEnabled(false);
                // Switched off while it lives: put it to sleep, rather than leave it
                // writing into the universe from a panel that is no longer there.
                if (globalThis.__redstringDruid?.session) {
                  import('../canvas/druid/druidStore.js').then(m => m.useDruidStore.getState().stop()).catch(() => {});
                }
              }}
            />
          )}
        />
      </SettingsSection>
      {askDruid && typeof document !== 'undefined' && createPortal(
        // Settings sits at z-index 20201 and dialogs ask for 20001, so the
        // warning takes a stacking context above Settings (as DialogGallery does).
        <div style={{ position: 'relative', zIndex: 30000 }}>
          <DruidWarningDialog
            isOpen
            onConfirm={() => debugConfig.setDruidEnabled(true)}
            onClose={() => setAskDruid(false)}
          />
        </div>,
        document.body
      )}

      <SettingsSection title="Storage">
        <SettingsRow
          title="Disable Local Storage"
          description="Everything not already written to a file or a repo is lost on reload. For testing a first-run device."
          control={(
            <Toggle
              checked={!!settings.disableLocalStorage}
              onChange={(v) => {
                if (v) { setAskDisableStorage(true); return; }
                debugConfig.setLocalStorageDisabled(false);
              }}
            />
          )}
        />
        <SettingsRow
          title="Force Git-Only Mode"
          description="Behave as if no local file access exists, whatever the device reports"
          control={<Toggle checked={!!settings.forceGitOnly} onChange={(v) => debugConfig.setForceGitOnly(v)} />}
        />
      </SettingsSection>
      {askDisableStorage && typeof document !== 'undefined' && createPortal(
        // Above Settings, as the Druid warning is.
        <div style={{ position: 'relative', zIndex: 30000 }}>
          <ConfirmDialog
            isOpen
            title="Disable Local Storage?"
            message="Anything not yet saved to a file or a repo is lost on the next reload."
            confirmLabel="Disable"
            variant="warning"
            onConfirm={() => debugConfig.setLocalStorageDisabled(true)}
            onClose={() => setAskDisableStorage(false)}
          />
        </div>,
        document.body
      )}

      <SettingsSection title="Logging">
        <SettingsRow
          title="Debug Logging"
          description="Verbose console output across the save, sync, and layout paths"
          control={<Toggle checked={!!settings.debugMode} onChange={(v) => debugConfig.setDebugMode(v)} />}
        />
        <ActionRow
          title="Print Debug Info"
          description="Current flags and the URL parameters that set them, to the console"
          actionLabel="Print"
          onClick={() => debugConfig.logToConsole()}
        />
      </SettingsSection>

      <SettingsSection title="Maintenance">
        <ActionRow
          title="Reset Onboarding"
          description="Clear the welcome flag, the workspace folder, and session state, then reload"
          actionLabel="Reset"
          onClick={resetOnboarding}
        />
        <ActionRow
          title="Reset Debug Settings"
          description="Return every switch on this page to its default"
          actionLabel="Reset"
          onClick={() => debugConfig.reset()}
        />
      </SettingsSection>

      <SettingsSection title="What's New">
        <WhatsNewRehearsal />
      </SettingsSection>

      <SettingsSection
        title="Dialogs"
        description="Each of these normally appears only when the thing it warns about has already happened. Opening one here uses stand-in data and changes nothing."
      >
        <DialogGallery />
      </SettingsSection>

      <SettingsSection
        title="Modals"
        description="The full-screen ones that stand between someone and their universe. Stand-in data again; nothing is asked of the browser."
      >
        <ModalGallery />
      </SettingsSection>

      <SettingsSection title="Palettes">
        <PaletteEditor />
      </SettingsSection>

      <SettingsSection>
        <ActionRow
          title="Hide This Page"
          description="Tap About five times to bring it back"
          actionLabel="Hide"
          onClick={() => onRelock?.()}
        />
      </SettingsSection>
    </SettingsPage>
  );
};

export default DebugSection;
