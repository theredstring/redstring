import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Plus, ChevronDown, Github, Upload, Download, X, Edit, Pencil, Merge, Save, Activity, Link, FileText, ArrowRightLeft, FolderOpen, Folder, RotateCcw, Key, Copy, CopyPlus, Check, ExternalLink, History, Info, Library } from 'lucide-react';
import { useTheme } from '../../hooks/useTheme.js';

import PanelSegment from './shared/PanelSegment.jsx';
import { pillRow, slotLayout } from './shared/slotLayout.js';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import SourceOfTruthPill from './shared/SourceOfTruthPill.jsx';
import { isCapacitor } from '../../utils/capacitorAdapter.js';
import { hasFileSystemAccess, isElectron, pickUniverseFileToOpen } from '../../utils/fileAccessAdapter.js';
import { showContextMenuForElement } from '../GlobalContextMenu.jsx';
import { showNotice } from '../shared/appDialogs.js';
import { buildSharedLink, isInstalledApp, openInApp } from '../../services/sharedLink.js';
import { sharedLinkForUniverse } from '../../services/universeShare.js';
import ShareUniverse from './ShareUniverse.jsx';
import CloudSlot from './CloudSlot.jsx';
import MirrorEditNotice from './MirrorEditNotice.jsx';
import useCopyHandoff from '../../store/copyHandoff.js';
import './CopyHandoff.css';


function formatWhen(timestamp) {
  if (!timestamp) return 'Never';
  try {
    const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;
    const now = Date.now();
    const diff = now - date.getTime();
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) return 'Just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days < 7) return `${days}d ago`;
    return date.toLocaleDateString();
  } catch {
    return 'Unknown';
  }
}

import { saveWorkspaceHandle, getWorkspaceHandle, clearWorkspaceHandle, checkWorkspacePermission, requestWorkspacePermission } from '../../services/workspaceFolderService.js';

// The list's width when the panel is at Panel.jsx's ULTRA_SLIM_WIDTH (320), less its gutters.
const ULTRA_SLIM_CONTAINER = 275;

const UniversesList = ({
  universes = [],
  activeUniverseSlug,
  isLoading = false,
  syncStatusMap = {},
  liveMetrics,
  onSwitchUniverse,
  onDeleteUniverse,
  onRenameUniverse,
  onMergeUniverse,
  onMakeCopy,
  onCloseReadOnly,
  onLinkRepo,
  onLinkLocalFile,
  onCreateLocalFile,
  onDownloadLocalFile,
  onDownloadRepoFile,
  onRemoveLocalFile,
  onRemoveRepoSource,
  onEditRepoSource,
  onSetMainRepoSource,
  onSaveRepoSource,
  onSetPrimarySource,
  onCreateUniverseFromFile,
  onLoadFromLocal,
  onLoadFromRepo,
  onGrantLocalPermission,
  onSwapLocalFile,
  onWorkspacePermissionGranted,
  onWorkspaceFolderLinked,
  isSlim = false,
  isMobile = false
}) => {
  const theme = useTheme();
  const copyPhase = useCopyHandoff((s) => s.phase);
  const copySlug = useCopyHandoff((s) => s.slug);
  // Whether this browser can hold a universe in a file at all: Firefox, Safari and
  // most mobile browsers have no save picker. Phones stay out even where one exists,
  // since the backend runs them Git-only. The iOS app is also deviceType "mobile"
  // but has real native file access through its own Documents container.
  const canUseLocalFiles = isCapacitor() || isElectron() || (!isMobile && hasFileSystemAccess());
  // No collapsing - active universe is always expanded, others show compact view

  const [copiedSlug, setCopiedSlug] = useState(null); // Slug whose public link was just copied (for icon feedback)
  const [renamingSlug, setRenamingSlug] = useState(null); // Slug whose name is being edited inline
  const [tempName, setTempName] = useState('');
  const [isMergeMode, setIsMergeMode] = useState(false); // Picking a universe to merge into the active one
  const [isHeaderSlim, setIsHeaderSlim] = useState(false); // Track if header should stack at < 480px
  const [isVerySlim, setIsVerySlim] = useState(false); // Track if container is < 320px for aggressive space-saving
  const [isUltraSlim, setIsUltraSlim] = useState(false); // Panel.jsx's ultra slim: a panel of 320px or less
  const [workspaceFolder, setWorkspaceFolder] = useState(() => {
    try {
      return localStorage.getItem('redstring_workspace_folder_name') || null;
    } catch {
      return null;
    }
  });
  const [workspaceFolderHandle, setWorkspaceFolderHandle] = useState(null);
  const [workspaceNeedsPermission, setWorkspaceNeedsPermission] = useState(false);
  const containerRef = useRef(null);
  // Set by Escape so the blur that follows unmounting the input doesn't commit
  // the very edit Escape just abandoned.
  const skipRenameBlurRef = useRef(false);

  // Try to restore workspace folder handle from IndexedDB on mount
  useEffect(() => {
    (async () => {
      try {
        const handle = await getWorkspaceHandle();
        if (handle) {
          setWorkspaceFolderHandle(handle);
          // Extract name safely: string path (Electron) vs DirectoryHandle (web)
          const name = typeof handle === 'string'
            ? handle.split(/[/\\]/).pop()
            : handle.name;
          if (name) setWorkspaceFolder(name);

          // Check if permission was lost after page refresh (web only — Electron always returns 'granted')
          const permState = await checkWorkspacePermission();
          if (permState && permState !== 'granted') {
            setWorkspaceNeedsPermission(true);
          }
        }
      } catch (e) {
        console.warn('[UniversesList] Failed to restore workspace folder handle:', e);
      }
    })();
  }, []);

  // Track container width for responsive header layout. Layout effect with a
  // synchronous first read, so the first paint isn't the wide layout.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const initialWidth = el.clientWidth;
    setIsHeaderSlim(initialWidth < 480);
    setIsVerySlim(initialWidth < 320);
    setIsUltraSlim(initialWidth <= ULTRA_SLIM_CONTAINER);

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect?.width || el.clientWidth || 0;
        setIsHeaderSlim(width < 480);
        setIsVerySlim(width < 320);
        setIsUltraSlim(width <= ULTRA_SLIM_CONTAINER);
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Workspace folder picker
  const handlePickWorkspaceFolder = async () => {
    try {
      // Electron: use native IPC folder picker (returns a path string)
      if (window.electron?.fileSystem?.pickFolder) {
        const folderPath = await window.electron.fileSystem.pickFolder();
        if (!folderPath) return; // user cancelled
        const folderName = folderPath.split(/[/\\]/).pop();
        setWorkspaceFolderHandle(folderPath);
        setWorkspaceFolder(folderName);
        setWorkspaceNeedsPermission(false);
        await saveWorkspaceHandle(folderPath);
        await onWorkspaceFolderLinked?.();
        return;
      }

      // Web: use File System Access API
      if (!('showDirectoryPicker' in window)) {
        await showNotice({ title: 'Folders Not Supported', message: "This browser can't link a folder. Try Chrome, Edge or the desktop app." });
        return;
      }
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      setWorkspaceFolderHandle(handle);
      setWorkspaceFolder(handle.name);
      setWorkspaceNeedsPermission(false);
      await saveWorkspaceHandle(handle);
      await onWorkspaceFolderLinked?.();
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.error('[UniversesList] Failed to pick workspace folder:', e);
      }
    }
  };

  const handleClearWorkspaceFolder = async () => {
    setWorkspaceFolderHandle(null);
    setWorkspaceFolder(null);
    setWorkspaceNeedsPermission(false);
    await clearWorkspaceHandle();
  };

  const handleRegrantWorkspacePermission = async () => {
    try {
      const result = await requestWorkspacePermission();
      if (result === 'granted') {
        setWorkspaceNeedsPermission(false);
        onWorkspacePermissionGranted?.();
      }
    } catch (e) {
      console.error('[UniversesList] Failed to re-grant workspace permission:', e);
    }
  };

  const triggerLocalFilePicker = async () => {
    try {
      const picked = await pickUniverseFileToOpen();
      if (picked && onLoadFromLocal) onLoadFromLocal(picked.file, picked.handle);
    } catch (e) {
      console.error('[UniversesList] Could not open the file picker:', e);
    }
  };

  const handleLoadFromLocalClick = () => {
    triggerLocalFilePicker();
  };

  const handleLoadFromRepoClick = () => {
    if (onLoadFromRepo) {
      onLoadFromRepo();
    }
  };

  const handleLoadFromLinkClick = () => {
    window.dispatchEvent(new CustomEvent('redstring:open-external-link'));
  };

  // Same dialog as File > Import Ontology: it asks whether the ontology goes into
  // the open universe or a new one, starting on the open one from Load and on a
  // new one from New.
  const handleImportOntologyClick = () => {
    window.dispatchEvent(new Event('openOntologyImport'));
  };

  const handleNewFromOntologyClick = () => {
    window.dispatchEvent(new CustomEvent('openOntologyImport', { detail: { destination: 'new' } }));
  };

  const handleNewFromFileClick = () => {
    if (onCreateUniverseFromFile) {
      onCreateUniverseFromFile();
      return;
    }
    triggerLocalFilePicker();
  };

  const handleNewFromRepoClick = () => {
    if (onLoadFromRepo) {
      onLoadFromRepo();
    }
  };

  // These were absolutely-positioned dropdowns of their own, which meant three
  // more hand-styled menus and three more outside-click handlers — and all of
  // them clipped by the panel, which is exactly where this list lives.
  const openLoadMenu = (e) => showContextMenuForElement(e.currentTarget, [
    { label: 'Load from Local File', icon: <FileText size={14} />, action: handleLoadFromLocalClick },
    { label: 'Load from Repository', icon: <Github size={14} />, action: handleLoadFromRepoClick },
    { label: 'Load from Link', icon: <Link size={14} />, action: handleLoadFromLinkClick },
    { label: 'Import Ontology', icon: <Library size={14} />, action: handleImportOntologyClick },
  ]);

  const openNewMenu = (e) => showContextMenuForElement(e.currentTarget, [
    ...(canUseLocalFiles ? [{ label: 'New from Local File', icon: <FileText size={14} />, action: handleNewFromFileClick }] : []),
    { label: 'New from Repository', icon: <Github size={14} />, action: handleNewFromRepoClick },
    { label: 'New from Ontology...', icon: <Library size={14} />, action: handleNewFromOntologyClick },
  ], { align: isHeaderSlim ? 'left' : 'right' });

  // Most-recently-opened first. `lastOpenedAt` is already stamped by
  // switchActiveUniverse on every successful load, so this needs no state of
  // its own — switching a universe in floats it to the top and pushes the one
  // you came from to second.
  //
  // The active universe is pinned first rather than left to its timestamp: a
  // universe restored at boot isn't re-stamped, so on a fresh session its
  // timestamp is merely the newest, and that stops being true if any other
  // record is ever touched out of band. Never-opened universes sort last and
  // keep their incoming order.
  const activeUniverseName = useMemo(
    () => universes.find(u => u.slug === activeUniverseSlug)?.name || 'this universe',
    [universes, activeUniverseSlug]
  );

  const orderedUniverses = useMemo(() => {
    const rank = new Map(universes.map((u, i) => [u.slug, i]));
    return universes.slice().sort((a, b) => {
      if (a.slug === activeUniverseSlug) return -1;
      if (b.slug === activeUniverseSlug) return 1;
      const aOpened = a.lastOpenedAt ? Date.parse(a.lastOpenedAt) : NaN;
      const bOpened = b.lastOpenedAt ? Date.parse(b.lastOpenedAt) : NaN;
      const aValid = Number.isFinite(aOpened);
      const bValid = Number.isFinite(bOpened);
      if (aValid && bValid && aOpened !== bOpened) return bOpened - aOpened;
      if (aValid !== bValid) return aValid ? -1 : 1;
      return rank.get(a.slug) - rank.get(b.slug);
    });
  }, [universes, activeUniverseSlug]);

  // Merge mode is about "merge into the universe I'm working in", so it stops
  // meaning anything the moment that universe changes. Also drop it when the
  // list shrinks to one universe — there is then nothing to merge from.
  useEffect(() => {
    setIsMergeMode(false);
  }, [activeUniverseSlug]);

  useEffect(() => {
    if (universes.length < 2) setIsMergeMode(false);
  }, [universes.length]);

  useEffect(() => {
    if (!isMergeMode) return undefined;
    const onKeyDown = (e) => { if (e.key === 'Escape') setIsMergeMode(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMergeMode]);

  // Inline rename of the active universe's name. Mirrors the node-title editor
  // in SharedPanelContent: double-click or pencil to enter, Enter/blur commits,
  // Escape reverts. Only the display name changes — the slug and the on-disk
  // file name were snapshotted at creation and deliberately stay put.
  const beginRename = (universe) => {
    skipRenameBlurRef.current = false;
    setTempName(universe.name || '');
    setRenamingSlug(universe.slug);
  };

  const commitRename = () => {
    const slug = renamingSlug;
    const nextName = tempName.trim();
    setRenamingSlug(null);
    if (!slug || !nextName) return;
    const current = universes.find(u => u.slug === slug);
    if (current && current.name === nextName) return;
    onRenameUniverse?.(slug, nextName);
  };

  const cancelRename = () => {
    skipRenameBlurRef.current = true;
    setRenamingSlug(null);
  };

  const handleRenameKeyDown = (e) => {
    // Canvas and panel key handlers listen up-tree; without this, Enter and
    // Escape reach them while the caret is in this field.
    e.stopPropagation();
    if (e.key === 'Enter') commitRename();
    else if (e.key === 'Escape') cancelRename();
  };

  const handleRenameBlur = () => {
    if (skipRenameBlurRef.current) {
      skipRenameBlurRef.current = false;
      return;
    }
    commitRename();
  };

  // Helper function for responsive sizing
  const getResponsiveValue = (normalValue, slimValue, verySlimValue) => {
    if (isVerySlim) return verySlimValue;
    if (isSlim) return slimValue;
    return normalValue;
  };

  // Storage slot headers, shared by the repository and local file slots so the
  // two cannot drift apart as the panel narrows. See slotLayout.js.
  const {
    buttonSize: slotButtonSize,
    buttonStyle: slotButtonStyle,
    headerStyle: slotHeaderStyle,
    labelStyle: slotLabelStyle,
    labelTextStyle: slotLabelTextStyle,
    buttonRowStyle: slotButtonRowStyle
  } = slotLayout({ isSlim, isVerySlim, theme });
  const { rowStyle: pillRowStyle, pillProps } = pillRow(isVerySlim);

  return (
    <div ref={containerRef}>
      <PanelSegment
        title="Universes"
        isSlim={isHeaderSlim}
        actions={
          <div style={{ display: 'flex', gap: 6 }}>
            <PanelIconButton
              icon={Upload}
              size={isVerySlim ? 16 : 18}
              label={isVerySlim ? null : (
                <React.Fragment>
                  Load <ChevronDown size={12} style={{ verticalAlign: 'middle', marginBottom: '1px' }} />
                </React.Fragment>
              )}
              variant="outline"
              style={isVerySlim ? { padding: '5px' } : {}}
              onClick={openLoadMenu}
              title={isVerySlim ? "Load" : undefined}
            />
            <PanelIconButton
              icon={Plus}
              size={isVerySlim ? 16 : 18}
              label={isVerySlim ? null : (
                <React.Fragment>
                  New <ChevronDown size={12} style={{ verticalAlign: 'middle', marginBottom: '1px' }} />
                </React.Fragment>
              )}
              variant="solid"
              style={isVerySlim ? { padding: '5px' } : {}}
              onClick={openNewMenu}
              title={isVerySlim ? "New" : undefined}
            />
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* Workspace Folder Section */}
          <div style={{
            padding: isVerySlim ? '8px 10px' : '10px 12px',
            backgroundColor: theme.canvas.bg,
            borderRadius: 6,
            border: `1px solid ${theme.canvas.border}`,
            display: 'flex',
            // At ultra slim the buttons take a row of their own, as a storage
            // slot's do (slotLayout.js), and the text gets the whole width.
            flexDirection: isUltraSlim ? 'column' : 'row',
            alignItems: isUltraSlim ? 'stretch' : 'center',
            justifyContent: 'space-between',
            gap: isUltraSlim ? 8 : 10
          }}>
            <div style={{ display: 'flex', alignItems: isUltraSlim ? 'flex-start' : 'center', gap: 8, flex: 1, minWidth: 0 }}>
              {workspaceFolder ? (
                <FolderOpen size={isVerySlim ? 16 : 18} color={theme.darkMode ? '#CCAAA8' : theme.canvas.brand} style={{ flexShrink: 0 }} />
              ) : (
                <Folder size={isVerySlim ? 16 : 18} color={theme.darkMode ? '#CCAAA8' : theme.canvas.textSecondary} style={{ flexShrink: 0 }} />
              )}
              <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                <span style={{
                  fontSize: isVerySlim ? '0.68rem' : '0.72rem',
                  fontWeight: 600,
                  color: theme.canvas.textPrimary
                }}>
                  Workspace Folder
                </span>
                <span style={{
                  fontSize: isVerySlim ? '0.6rem' : '0.65rem',
                  color: workspaceFolder ? theme.canvas.textPrimary : theme.canvas.textSecondary,
                  ...(isUltraSlim
                    ? { overflowWrap: 'anywhere' }
                    : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })
                }}>
                  {workspaceFolder || 'Not linked. Files may lose permissions on reload.'}
                </span>
              </div>
            </div>
            <div style={{
              display: 'flex',
              gap: isUltraSlim ? 8 : (isVerySlim ? 2 : 4),
              flexShrink: 0
            }}>
              <PanelIconButton
                icon={workspaceFolder ? FolderOpen : Upload}
                size={isVerySlim && !isUltraSlim ? 14 : 18}
                style={isUltraSlim ? { padding: '6px' } : (isVerySlim ? { padding: '5px' } : {})}
                onClick={handlePickWorkspaceFolder}
                title={workspaceFolder ? 'Change workspace folder' : 'Choose workspace folder'}
              />
              {workspaceFolder && (
                <PanelIconButton
                  icon={X}
                  size={isUltraSlim ? 18 : (isVerySlim ? 12 : 16)}
                  style={isVerySlim ? { padding: '6px' } : {}}
                  onClick={handleClearWorkspaceFolder}
                  title="Unlink workspace folder"
                />
              )}
            </div>
          </div>

          {workspaceFolder && workspaceNeedsPermission && (
            <div style={{
              padding: isVerySlim ? '6px 10px' : '8px 12px',
              backgroundColor: theme.alert.warning.bg,
              borderRadius: 6,
              border: `1px solid ${theme.alert.warning.border}`,
              display: 'flex',
              flexDirection: isUltraSlim ? 'column' : 'row',
              alignItems: isUltraSlim ? 'stretch' : 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: isVerySlim ? '0.62rem' : '0.68rem',
              color: theme.alert.warning.text
            }}>
              <span>Workspace folder access was lost on reload. Click to re-authorize.</span>
              <PanelIconButton
                icon={Key}
                label="Re-grant Access"
                variant="outline"
                size={isVerySlim ? 12 : 14}
                style={{
                  fontSize: '0.62rem',
                  padding: '2px 10px',
                  borderColor: theme.alert.warning.text,
                  color: theme.alert.warning.text,
                  flexShrink: isUltraSlim ? 1 : 0
                }}
                onClick={handleRegrantWorkspacePermission}
                title="Re-grant workspace folder access permission"
              />
            </div>
          )}

          {isMergeMode && (
            // Not a StatusBanner: this is a live mode, not a status message, and
            // the banner's info tone is a stock blue that belongs to no palette
            // in this app. It borrows the pie-menu white-and-red instead — the
            // same #DEDADA fill and maroon ring a hovered PanelIconButton uses,
            // and the same language AnchoredPopoverBox uses for a floating
            // attention surface. Theme-independent on purpose, like both.
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: isVerySlim ? 6 : 10,
              padding: isVerySlim ? '6px 6px 6px 10px' : '8px 8px 8px 12px',
              borderRadius: 8,
              backgroundColor: '#DEDADA',
              border: `2px solid ${theme.accent.primary}`,
              color: theme.accent.primary
            }}>
              <Merge size={16} style={{ flexShrink: 0 }} />
              <span style={{
                flex: 1,
                minWidth: 0,
                fontSize: isVerySlim ? '0.75rem' : '0.8rem',
                fontWeight: 600,
                lineHeight: 1.3
              }}>
                Choose a universe to merge with "{activeUniverseName}"
              </span>
              <PanelIconButton
                icon={X}
                size={isVerySlim ? 14 : 18}
                style={isVerySlim ? { padding: '5px' } : {}}
                color={theme.accent.primary}
                onClick={() => setIsMergeMode(false)}
                title="Cancel merge"
              />
            </div>
          )}

          {isLoading ? (
            <div style={{
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              padding: '40px 0',
              color: theme.canvas.textSecondary,
              gap: 12,
              background: theme.canvas.inactive,
              borderRadius: 8
            }}>
              <div style={{
                width: 16,
                height: 16,
                border: `2px solid ${theme.canvas.brand}`,
                borderTopColor: 'transparent',
                borderRadius: '50%',
                animation: 'spin 1s linear infinite'
              }} />
              <span style={{ fontSize: '0.9rem' }}>Loading universes...</span>
              <style>{`@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }`}</style>
            </div>
          ) : universes.length === 0 ? (
            <div style={{
              padding: '30px 20px',
              textAlign: 'left',
              color: theme.canvas.brandText,
              fontSize: '0.9rem',
              background: theme.canvas.inactive,
              borderRadius: 8,
              border: `1px dashed ${theme.canvas.border}`,
              fontStyle: 'italic'
            }}>
              No universes found.<br />Create one to get started.
            </div>
          ) : (
            orderedUniverses.map((universe) => {
              const isActive = universe.slug === activeUniverseSlug;
              const isReadOnly = !!universe.raw?.readOnly;
              const resolvedSource = universe.sourceOfTruth || universe.raw?.sourceOfTruth || universe.storage?.primary?.type || null;
              // `??`, not `||`: a genuine 0 is an answer, and falling through it
              // resurrects a stale count from an older metadata layer (a universe
              // the user just emptied kept reporting its previous totals).
              const storedNodeCount = universe.nodeCount ?? universe.raw?.nodeCount ?? universe.metadata?.nodeCount ?? universe.raw?.metadata?.nodeCount ?? 0;
              const storedConnectionCount = universe.connectionCount ?? universe.raw?.connectionCount ?? universe.metadata?.connectionCount ?? universe.raw?.metadata?.connectionCount ?? 0;
              const storedGraphCount = universe.graphCount ?? universe.raw?.graphCount ?? universe.metadata?.graphCount ?? universe.raw?.metadata?.graphCount ?? 0;

              // For the active universe, use live Zustand-derived metrics
              const nodeCount = (isActive && liveMetrics) ? liveMetrics.nodeCount : storedNodeCount;
              const connectionCount = (isActive && liveMetrics) ? liveMetrics.connectionCount : storedConnectionCount;
              const graphCount = (isActive && liveMetrics) ? liveMetrics.graphCount : storedGraphCount;

              // Only show EMPTY badge when we can be confident the universe has no content.
              // For active universe: liveMetrics is authoritative.
              // For inactive: only when all three counts are explicitly defined in metadata (not just missing).
              const hasExplicitCounts = (isActive && liveMetrics) || (
                (universe.nodeCount !== undefined || universe.raw?.nodeCount !== undefined || universe.metadata?.nodeCount !== undefined || universe.raw?.metadata?.nodeCount !== undefined) &&
                (universe.graphCount !== undefined || universe.raw?.graphCount !== undefined || universe.metadata?.graphCount !== undefined || universe.raw?.metadata?.graphCount !== undefined)
              );
              const isEmpty = hasExplicitCounts && nodeCount === 0 && graphCount === 0 && connectionCount === 0;

              const isRenaming = renamingSlug === universe.slug;
              // Named while editing so a rename doesn't silently imply the file
              // moved: the on-disk name was fixed at creation and never tracks
              // the display name.
              const linkedFilePath = (universe.raw?.localFile?.enabled && universe.raw?.localFile?.path) || null;

              // The copy's row once the list has it; until then, the row it came from.
              const copyLanded = copyPhase === 'landing' && universe.slug === copySlug && !isReadOnly;
              const copyRunning = isActive && !!copyPhase && !copyLanded;

              return (
                <div
                  key={universe.slug}
                  style={{
                    border: isActive ? `2px solid ${theme.canvas.brand}` : `1px solid ${theme.canvas.border}`,
                    borderRadius: 8,
                    backgroundColor: theme.canvas.bg,
                    padding: isVerySlim ? 8 : 12,
                    position: 'relative',
                    pointerEvents: copyPhase ? 'none' : undefined,

                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10
                  }}
                >
                  {/* Header */}
                  <div style={{
                    display: 'flex',
                    flexDirection: isVerySlim ? 'column' : 'row',
                    justifyContent: isVerySlim ? 'flex-start' : 'space-between',
                    alignItems: isVerySlim ? 'flex-start' : 'center',
                    gap: isVerySlim ? 8 : 0
                  }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0, ...(isVerySlim ? { width: '100%' } : {}) }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: isVerySlim ? 4 : 6 }}>
                        {isRenaming ? (
                          <input
                            type="text"
                            value={tempName}
                            onChange={(e) => setTempName(e.target.value)}
                            onKeyDown={handleRenameKeyDown}
                            onBlur={handleRenameBlur}
                            autoFocus
                            onFocus={(e) => e.target.select()}
                            aria-label="Universe name"
                            style={{
                              // flex rather than the node editor's ch-based width
                              // math: this row is already a flex container, so the
                              // field shrinks with it instead of overflowing.
                              flex: 1,
                              minWidth: 0,
                              fontWeight: 600,
                              fontSize: 'inherit',
                              fontFamily: "'EmOne', sans-serif",
                              color: theme.canvas.textPrimary,
                              backgroundColor: theme.canvas.bg,
                              border: `1px solid ${theme.canvas.brand}`,
                              borderRadius: 4,
                              padding: '2px 6px',
                              outline: 'none'
                            }}
                          />
                        ) : (
                          <span
                            style={{
                              fontWeight: 600,
                              color: theme.canvas.textPrimary,
                              maxWidth: '100%',
                              overflowWrap: 'anywhere',
                              // Clear of the close button in the corner.
                              ...(isVerySlim && isReadOnly ? { boxSizing: 'border-box', paddingRight: 24 } : {})
                            }}
                            onDoubleClick={isActive && !isReadOnly ? () => beginRename(universe) : undefined}
                          >
                            {universe.name}
                          </span>
                        )}
                        {isActive && (
                          <span style={{
                            fontSize: '0.6rem',
                            padding: isVerySlim ? '2px 5px' : '2px 6px',
                            borderRadius: 10,
                            backgroundColor: theme.canvas.brand,
                            color: '#DEDADA',
                            fontWeight: 700,
                            whiteSpace: 'nowrap'
                          }}>
                            ACTIVE
                          </span>
                        )}
                        {isReadOnly && (
                          <span className="universe-copy-chip" data-folded={copyRunning || undefined} style={{
                            fontSize: '0.6rem',
                            padding: isVerySlim ? '2px 5px' : '2px 6px',
                            borderRadius: 10,
                            backgroundColor: 'transparent',
                            color: theme.canvas.textPrimary,
                            border: `1px solid ${theme.canvas.border}`,
                            fontWeight: 700,
                            letterSpacing: isVerySlim ? 0 : '0.05em',
                            whiteSpace: 'nowrap'
                          }}>
                            READ ONLY
                          </span>
                        )}
                        {isEmpty && (
                          <span style={{
                            fontSize: '0.6rem',
                            padding: isVerySlim ? '2px 5px' : '2px 6px',
                            borderRadius: 10,
                            backgroundColor: 'transparent',
                            color: theme.canvas.textSecondary,
                            border: `1px solid ${theme.canvas.border}`,
                            fontWeight: 700,
                            letterSpacing: '0.05em',
                            whiteSpace: 'nowrap'
                          }}>
                            EMPTY
                          </span>
                        )}
                      </div>
                      {isRenaming && linkedFilePath && !isVerySlim && (
                        <div style={{
                          fontSize: '0.65rem',
                          color: theme.canvas.textSecondary,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}>
                          File stays {linkedFilePath}
                        </div>
                      )}
                      <div style={{
                        fontSize: isSlim ? '0.65rem' : '0.7rem',
                        color: theme.canvas.textSecondary,
                        display: 'flex',
                        gap: isSlim ? 6 : 8,
                        flexWrap: 'wrap'
                      }}>
                        <span>{graphCount} webs</span>
                        <span>·</span>
                        <span>{nodeCount} things</span>
                        {!isSlim && (
                          <>
                            <span>·</span>
                            <span>{connectionCount} connections</span>
                          </>
                        )}
                      </div>
                    </div>
                    {/* Action buttons - on right in normal mode, below in very-slim mode */}
                    {/* No wrapper guard: the active row always has the rename pencil,
                        and an inactive row always has the switch button. */}
                    <div style={{
                      display: 'flex',
                      gap: isVerySlim ? 2 : (isSlim ? 4 : 6),
                      alignItems: 'center',
                      flexShrink: 0,
                      opacity: copyRunning ? 0.35 : 1,
                      transition: 'opacity 0.15s ease',
                      // A read-only row has one button, the way out: in the
                      // corner, not on a line of its own under the name.
                      ...(isVerySlim && isReadOnly ? { position: 'absolute', top: 4, right: 4 } : {})
                    }}>
                      {/* In merge mode every other row collapses to one button, so
                          there is exactly one thing to do: pick a universe. The
                          active row keeps only its toggle, which is also the exit. */}
                      {isMergeMode ? (
                        isActive ? (
                          <PanelIconButton
                            icon={Merge}
                            size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                            style={isVerySlim ? { padding: '5px' } : {}}
                            active
                            onClick={() => setIsMergeMode(false)}
                            title="Cancel merge"
                          />
                        ) : (
                          <PanelIconButton
                            icon={Merge}
                            size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                            style={isVerySlim ? { padding: '5px' } : {}}
                            onClick={() => { setIsMergeMode(false); onMergeUniverse?.(universe.slug); }}
                            title={`Merge with ${activeUniverseName}`}
                          />
                        )
                      ) : (
                        <>
                          {!isActive && (
                            <PanelIconButton
                              icon={ArrowRightLeft}
                              size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                              style={isVerySlim ? { padding: '5px' } : {}}
                              onClick={() => onSwitchUniverse(universe.slug)}
                              title="Switch to this universe"
                            />
                          )}
                          {isActive && !isReadOnly && (
                            <PanelIconButton
                              icon={CopyPlus}
                              size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                              style={isVerySlim ? { padding: '5px' } : {}}
                              onClick={onMakeCopy}
                              title="Make a copy"
                            />
                          )}
                          {isActive && !isReadOnly && (
                            <PanelIconButton
                              icon={Pencil}
                              size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                              style={isVerySlim ? { padding: '5px' } : {}}
                              // Clicking the pencil mid-edit reads as "done": the
                              // input's blur has already committed by the time this
                              // fires, so skipping the reopen closes the editor.
                              onClick={() => { if (!isRenaming) beginRename(universe); }}
                              title="Rename universe"
                            />
                          )}
                          {isActive && !isReadOnly && universes.length > 1 && (
                            <PanelIconButton
                              icon={Merge}
                              size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                              style={isVerySlim ? { padding: '5px' } : {}}
                              onClick={() => setIsMergeMode(true)}
                              title="Merge with another universe"
                            />
                          )}
                          {isReadOnly && (
                            <PanelIconButton
                              icon={X}
                              size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                              style={isVerySlim ? { padding: '5px' } : {}}
                              onClick={onCloseReadOnly}
                              title="Close"
                            />
                          )}
                          {!isReadOnly && universes.filter((u) => !u.raw?.readOnly).length > 1 && (
                            <PanelIconButton
                              icon={X}
                              size={isVerySlim ? 14 : (isSlim ? 18 : 20)}
                              style={isVerySlim ? { padding: '5px' } : {}}
                              onClick={() => onDeleteUniverse(universe.slug, universe.name)}
                              title="Delete universe"
                            />
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {(copyRunning || copyLanded) && (
                    <div
                      data-testid="copy-handoff"
                      className={`universe-copy-line${copyLanded ? ' is-landed' : ''}`}
                      style={{
                        paddingLeft: isVerySlim ? 0 : (isSlim ? 12 : 24),
                        '--copy-bar-track': theme.canvas.border,
                        '--copy-bar-run': theme.darkMode ? '#CCAAA8' : theme.canvas.brand
                      }}
                    >
                      <div>
                        <div style={{ fontSize: '0.75rem', color: theme.canvas.textSecondary }}>
                          Making a copy
                        </div>
                        <div className="universe-copy-bar" />
                      </div>
                    </div>
                  )}

                  {isActive && isReadOnly && (
                    <div className="universe-copy-fold" data-folded={copyRunning || undefined}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: isVerySlim ? 0 : (isSlim ? 12 : 24) }}>
                      <div style={{ fontSize: '0.75rem', color: theme.canvas.textSecondary }}>
                        Nothing is saved. Make a copy to store and edit.
                      </div>
                      <div style={{ fontSize: '0.65rem', color: theme.canvas.textSecondary, overflowWrap: 'anywhere' }}>
                        {universe.raw?.readOnly?.sourceUrl}
                      </div>
                      <div style={pillRowStyle}>
                        <PanelIconButton
                          icon={CopyPlus}
                          label="Make a Copy"
                          variant="outline"
                          size={12}
                          {...pillProps}
                          onClick={onMakeCopy}
                        />
                        {!isInstalledApp() && (
                          <PanelIconButton
                            icon={ExternalLink}
                            label="Open in App"
                            variant="outline"
                            size={12}
                            {...pillProps}
                            onClick={() => openInApp(universe.raw?.readOnly?.sourceUrl)}
                          />
                        )}
                        <PanelIconButton
                          icon={copiedSlug === universe.slug ? Check : Copy}
                          label={copiedSlug === universe.slug ? 'Copied' : 'Copy Link'}
                          variant="outline"
                          size={12}
                          {...pillProps}
                          onClick={() => {
                            const url = buildSharedLink(universe.raw?.readOnly?.sourceUrl);
                            if (!url) return;
                            navigator.clipboard?.writeText(url).then(() => {
                              setCopiedSlug(universe.slug);
                              setTimeout(() => {
                                setCopiedSlug((prev) => (prev === universe.slug ? null : prev));
                              }, 1500);
                            }).catch(() => { });
                          }}
                        />
                      </div>
                    </div>
                    </div>
                  )}

                  {/* Expanded Content - Only for Active Universe */}
                  {isActive && !isReadOnly && (
                    <div className={copyLanded ? 'universe-copy-opens' : undefined}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: isVerySlim ? 8 : (isSlim ? 12 : 24) }}>
                      <ShareUniverse universe={universe} onLinkRepo={onLinkRepo} isVerySlim={isVerySlim} />

                      {/* Storage Slots */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ fontSize: '0.75rem', fontWeight: 600, color: theme.canvas.textPrimary }}>
                          Storage
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {/* Repository Slot */}
                          {universe.raw?.gitRepo?.linkedRepo ? (
                            <div
                              style={{
                                padding: 8,
                                backgroundColor: theme.canvas.bg,
                                borderRadius: 6,
                                border: `2px solid ${resolvedSource === 'git' ? theme.canvas.brand : theme.canvas.border}`,

                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                                maxWidth: '100%',
                                overflow: 'hidden'
                              }}
                            >
                              <div style={slotHeaderStyle}>
                                <div style={slotLabelStyle}>
                                  <Github size={14} style={{ flexShrink: 0 }} />
                                  <span style={slotLabelTextStyle}>
                                    @{universe.raw.gitRepo.linkedRepo.user}/{universe.raw.gitRepo.linkedRepo.repo}
                                  </span>
                                  {/* Source-of-truth badge removed; button below handles status */}
                                </div>
                                <div style={slotButtonRowStyle}>
                                  <PanelIconButton
                                    icon={copiedSlug === universe.slug ? Check : Copy}
                                    size={slotButtonSize}
                                    style={slotButtonStyle}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const url = sharedLinkForUniverse(universe);
                                      if (!url) return;
                                      try {
                                        navigator.clipboard.writeText(url).then(() => {
                                          setCopiedSlug(universe.slug);
                                          setTimeout(() => {
                                            setCopiedSlug((prev) => (prev === universe.slug ? null : prev));
                                          }, 1500);
                                        });
                                      } catch { }
                                    }}
                                    title={copiedSlug === universe.slug ? 'Copied!' : 'Copy link'}
                                  />
                                  {onDownloadRepoFile && (
                                    <PanelIconButton
                                      icon={Download}
                                      size={slotButtonSize}
                                      style={slotButtonStyle}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onDownloadRepoFile(universe.slug);
                                      }}
                                      title="Export the repository's copy…"
                                    />
                                  )}
                                  {/*
                                    Straight to this universe's committed
                                    versions. The repository keeps every one, so
                                    this is where an emptied universe is
                                    recovered from — it should be reachable from
                                    the repository row itself rather than only
                                    when something has already gone wrong.
                                  */}
                                  <PanelIconButton
                                    icon={History}
                                    size={slotButtonSize}
                                    style={slotButtonStyle}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      window.dispatchEvent(new CustomEvent('redstring:open-git-history', {
                                        detail: { universeSlug: universe.slug }
                                      }));
                                    }}
                                    title="Version history"
                                  />
                                  <PanelIconButton
                                    icon={X}
                                    size={slotButtonSize}
                                    style={slotButtonStyle}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (onRemoveRepoSource && universe.raw.gitRepo?.linkedRepo) {
                                        onRemoveRepoSource(universe.slug, {
                                          user: universe.raw.gitRepo.linkedRepo.user,
                                          repo: universe.raw.gitRepo.linkedRepo.repo
                                        });
                                      }
                                    }}
                                    title="Remove repository"
                                  />
                                </div>
                              </div>

                              {/* Git Status Information */}
                              {(() => {
                                // The status summary built from this universe's sync
                                // engine (universeManagerService buildSyncInfo).
                                const sync = universe.sync || {};
                                const gitFolder = universe.raw?.gitRepo?.universeFolder || universe.slug;
                                const gitFile = universe.raw?.gitRepo?.universeFile || `${universe.slug}.redstring`;
                                const fileName = `${gitFolder}/${gitFile}`;
                                const statusText = sync.label || 'Unknown';
                                const lastSync = sync.lastSync ? formatWhen(sync.lastSync) : 'Never';
                                const hasError = sync.state === 'error';
                                return (
                                  <div style={{
                                    fontSize: '0.65rem',
                                    color: theme.canvas.textSecondary,
                                    marginTop: '4px',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 2
                                  }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                      <span style={{ fontWeight: 600, color: theme.canvas.textPrimary }}>File:</span>
                                      <span style={{ wordBreak: 'break-word' }}>
                                        {fileName}
                                      </span>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                      <span style={{ fontWeight: 600, color: theme.canvas.textPrimary }}>Status:</span>
                                      <span style={{
                                        color: hasError ? theme.alert.error.text : sync.state === 'idle' && !theme.darkMode ? theme.canvas.brand : theme.canvas.textSecondary,
                                        fontWeight: 500
                                      }}>
                                        {statusText}
                                      </span>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                      <span style={{ fontWeight: 600, color: theme.canvas.textPrimary }}>Last saved:</span>
                                      <span style={{ color: theme.canvas.textSecondary }}>{lastSync}</span>
                                    </div>
                                    {hasError && (
                                      <div style={{
                                        marginTop: 4,
                                        padding: '3px 6px',
                                        backgroundColor: theme.alert.error.bg,
                                        borderRadius: 3,
                                        border: `1px solid ${theme.alert.error.border}`
                                      }}>
                                        <span style={{ color: theme.alert.error.text, fontSize: '0.6rem' }}>
                                          {sync.description}
                                        </span>
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}

                              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                                {(() => {
                                  const isSourceOfTruth = resolvedSource === 'git';
                                  const hasOtherStorage = !!(universe.raw?.localFile?.enabled);
                                  const canToggle = hasOtherStorage;

                                  return onSetPrimarySource && (
                                    <SourceOfTruthPill
                                      isSourceOfTruth={isSourceOfTruth}
                                      canToggle={canToggle}
                                      onSelect={() => onSetPrimarySource(universe.slug, 'git')}
                                    />
                                  );
                                })()}
                                {onSaveRepoSource && (
                                  <PanelIconButton
                                    icon={Save}
                                    size={slotButtonSize}
                                    style={slotButtonStyle}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSaveRepoSource(universe.slug);
                                    }}
                                    title="Save to repository"
                                  />
                                )}
                              </div>
                            </div>
                          ) : (
                            <div style={{
                              padding: 12,
                              backgroundColor: 'transparent',
                              borderRadius: 6,
                              border: `2px dashed ${theme.canvas.border}`,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center'
                            }}>
                                <PanelIconButton
                                  icon={Plus}
                                  label={isVerySlim ? null : "Add Repository"}
                                  variant="outline"
                                  size={isVerySlim ? 14 : 12}
                                  strokeWidth={2}
                                  hoverStrokeWidth={4}
                                  hoverTextColor={theme.accent.primary}
                                  style={{
                                    fontSize: '0.7rem',
                                    color: theme.canvas.textSecondary,
                                    borderColor: theme.canvas.border,
                                    ...(isVerySlim && { padding: '5px' })
                                  }}
                                  onClick={() => onLinkRepo && onLinkRepo(universe.slug)}
                                  title={isVerySlim ? "Add Repository" : undefined}
                                />
                            </div>
                          )}

                          {/* Local File Slot — hidden where the browser can't use
                              one. Hiding it on the iOS app meant local files were
                              written, tracked and autosaved while the slot they
                              belong to never appeared in the UI. */}
                          {canUseLocalFiles && (universe.raw?.localFile?.enabled || universe.raw?.localFile?.pendingConnect ? (
                            <div
                              style={{
                                padding: 8,
                                backgroundColor: theme.canvas.bg,
                                borderRadius: 6,
                                border: `2px solid ${resolvedSource === 'local' ? theme.canvas.brand : theme.canvas.border}`,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                                maxWidth: '100%',
                                overflow: 'hidden'
                              }}
                            >
                              {(() => {
                                const localFile = universe.raw?.localFile || {};
                                const lastSavedLabel = localFile.lastSaved
                                  ? formatWhen(localFile.lastSaved)
                                  : 'Never';
                                const lastSavedColor = localFile.lastSaved ? theme.canvas.textPrimary : theme.canvas.textSecondary;

                                return (
                                  <>
                                    <div style={slotHeaderStyle}>
                                      <div style={slotLabelStyle}>
                                        <Save size={14} style={{ flexShrink: 0 }} />
                                        <span style={slotLabelTextStyle}>
                                          Local File
                                        </span>
                                        {/* Source-of-truth badge removed; button below handles status */}
                                      </div>
                                      <div style={slotButtonRowStyle}>
                                        {onSwapLocalFile && (
                                          <PanelIconButton
                                            icon={ArrowRightLeft}
                                            size={slotButtonSize}
                                            style={slotButtonStyle}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              onSwapLocalFile(universe.slug);
                                            }}
                                            title="Swap file"
                                          />
                                        )}
                                        {onDownloadLocalFile && (
                                          <PanelIconButton
                                            icon={Download}
                                            size={slotButtonSize}
                                            style={slotButtonStyle}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              onDownloadLocalFile(universe.slug);
                                            }}
                                            title="Export this file…"
                                          />
                                        )}
                                        {onRemoveLocalFile && (
                                          <PanelIconButton
                                            icon={X}
                                            size={slotButtonSize}
                                            style={slotButtonStyle}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              onRemoveLocalFile(universe.slug);
                                            }}
                                            title="Unlink local file"
                                          />
                                        )}
                                      </div>
                                    </div>

                                    <div style={{
                                      fontSize: '0.65rem',
                                      color: theme.canvas.textSecondary,
                                      marginTop: '4px',
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: 2
                                    }}>
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                        <span style={{ fontWeight: 600, color: theme.canvas.textPrimary }}>File:</span>
                                        <span style={{ wordBreak: 'break-word' }}>
                                          {localFile.displayPath || localFile.path || localFile.lastFilePath || localFile.suggestedPath || `${universe.slug}.redstring`}
                                        </span>
                                      </div>
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                        <span style={{ fontWeight: 600, color: theme.canvas.textPrimary }}>Last saved:</span>
                                        <span style={{ color: lastSavedColor }}>
                                          {lastSavedLabel}
                                        </span>
                                      </div>
                                    </div>

                                    {localFile.pendingConnect && (
                                      <div
                                        style={{
                                          marginTop: 6,
                                          padding: '6px 8px',
                                          borderRadius: 6,
                                          backgroundColor: theme.alert.warning.bg,
                                          border: `1px solid ${theme.alert.warning.border}`,
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: 6
                                        }}
                                      >
                                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                                          <Info size={14} color={theme.alert.warning.text} style={{ marginTop: 2, flexShrink: 0 }} />
                                          <span style={{ fontSize: '0.65rem', color: theme.alert.warning.text, lineHeight: 1.3 }}>
                                            File imported but not linked. Connect to enable auto-save.
                                          </span>
                                        </div>
                                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                          <PanelIconButton
                                            icon={FileText}
                                            label="Pick File / Save As"
                                            variant="solid"
                                            size={12}
                                            style={{ 
                                              fontSize: '0.65rem',
                                              padding: '4px 10px',
                                              backgroundColor: theme.alert.warning.text,
                                              border: 'none',
                                              width: 'auto'
                                            }}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              if (onGrantLocalPermission) {
                                                onGrantLocalPermission(universe.slug, { mode: 'saveAs', suggestedName: localFile.lastImportedFile || localFile.displayPath });
                                              }
                                            }}
                                          />
                                        </div>
                                      </div>
                                    )}

                                    {(localFile.fileHandleStatus === 'needs_reconnect' ||
                                      (!!localFile.unavailableReason && localFile.fileHandleStatus !== 'permission_needed' && localFile.fileHandleStatus !== 'connected')) && (
                                      <div
                                        style={{
                                          marginTop: 6,
                                          padding: '6px 8px',
                                          borderRadius: 6,
                                          backgroundColor: theme.alert.error.bg,
                                          border: `1px solid ${theme.alert.error.border}`,
                                          color: theme.alert.error.text,
                                          fontSize: '0.65rem',
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 8,
                                          flexWrap: 'wrap'
                                        }}
                                      >
                                        <span style={{ flex: '1 1 60%', minWidth: 0, wordBreak: 'break-word' }}>
                                          {localFile.reconnectMessage || localFile.unavailableReason || 'Reconnect this file to continue saving locally.'}
                                        </span>
                                        {onLinkLocalFile && (
                                            <PanelIconButton
                                              icon={RotateCcw}
                                              label="Reconnect"
                                              variant="solid"
                                              size={12}
                                              style={{
                                                fontSize: '0.62rem',
                                                padding: '4px 10px',
                                                backgroundColor: theme.alert.error.text,
                                                borderColor: theme.alert.error.text,
                                                color: '#fff',
                                                flexShrink: 0
                                              }}
                                              onClick={(e) => {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                onLinkLocalFile(universe.slug);
                                              }}
                                            />
                                        )}
                                      </div>
                                    )}
                                    {localFile.fileHandleStatus === 'permission_needed' && (
                                      <div
                                        style={{
                                          marginTop: 6,
                                          padding: '6px 8px',
                                          borderRadius: 6,
                                          backgroundColor: theme.alert.warning.bg,
                                          border: `1px solid ${theme.alert.warning.border}`,
                                          color: theme.alert.warning.text,
                                          fontSize: '0.65rem',
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 8,
                                          flexWrap: 'wrap'
                                        }}
                                      >
                                        <span>
                                          {localFile.reconnectMessage || 'Grant file access permission to resume auto-saving.'}
                                        </span>
                                        {onGrantLocalPermission && (
                                            <PanelIconButton
                                              icon={Key}
                                              label="Grant Access"
                                              variant="outline"
                                              size={12}
                                              style={{
                                                fontSize: '0.62rem',
                                                padding: '2px 8px',
                                                borderColor: theme.alert.warning.text,
                                                color: theme.alert.warning.text
                                              }}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                onGrantLocalPermission(universe.slug);
                                              }}
                                            />
                                        )}
                                      </div>
                                    )}

                                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                                      {(() => {
                                        const isSourceOfTruth = resolvedSource === 'local';
                                        const hasOtherStorage = !!(universe.raw?.gitRepo?.linkedRepo) || !!(universe.raw?.cloud?.enabled);
                                        const canToggle = hasOtherStorage;

                                        return onSetPrimarySource && (
                                          <SourceOfTruthPill
                                            isSourceOfTruth={isSourceOfTruth}
                                            canToggle={canToggle}
                                            onSelect={() => onSetPrimarySource(universe.slug, 'local')}
                                          />
                                        );
                                      })()}
                                    </div>
                                  </>
                                );
                              })()}
                            </div>
                          ) : (
                            <div
                              style={{
                                padding: 12,
                                backgroundColor: 'transparent',
                                borderRadius: 6,
                                border: `2px dashed ${theme.canvas.border}`,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center'
                              }}
                            >
                              <PanelIconButton
                                icon={Plus}
                                label={isVerySlim ? null : (
                                  <React.Fragment>
                                    Add Local File <ChevronDown size={10} style={{ verticalAlign: 'middle', marginBottom: '1px' }} />
                                  </React.Fragment>
                                )}
                                variant="outline"
                                size={isVerySlim ? 14 : 12}
                                strokeWidth={2}
                                hoverStrokeWidth={4}
                                hoverTextColor={theme.accent.primary}
                                style={{
                                  fontSize: '0.7rem',
                                  color: theme.canvas.textSecondary,
                                  borderColor: theme.canvas.border,
                                  ...(isVerySlim && { padding: '5px' })
                                }}
                                onClick={(e) => showContextMenuForElement(e.currentTarget, [
                                  {
                                    label: 'Create New File',
                                    icon: <FileText size={14} />,
                                    // Triggers the save dialog, which is what links the file handle
                                    action: () => onCreateLocalFile?.(universe.slug),
                                  },
                                  // iOS has no open-picker: pickFile() throws there by
                                  // design, since universes live in the app-managed
                                  // folder and outside files arrive through import.
                                  ...(isCapacitor() ? [] : [{
                                    label: 'Link Existing File',
                                    icon: <Link size={14} />,
                                    action: () => onLinkLocalFile?.(universe.slug),
                                  }]),
                                ])}
                                title={isVerySlim ? "Add Local File" : undefined}
                              />
                            </div>
                          ))}

                          {/* Redstring Cloud Slot (signed-in accounts only) */}
                          <CloudSlot universe={universe} theme={theme} isSlim={isSlim} isVerySlim={isVerySlim} />
                          <MirrorEditNotice universe={universe} theme={theme} />
                        </div>
                      </div>

                    </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </PanelSegment>
    </div>
  );
};

export default UniversesList;
