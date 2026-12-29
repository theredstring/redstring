import React, { useRef, useState } from 'react';
import CanvasModal from './CanvasModal';
import MaroonSlider from './MaroonSlider.jsx';
import useGraphStore, { TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT } from '../store/graphStore.js';
import { useTheme } from '../hooks/useTheme.js';
import { DEFAULT_ZOOM_BAR_POSITION } from '../constants.js';
import { Monitor, Grid3x3, Cable, Keyboard, Scaling, PanelBottom, Brain, Info, Bug, X, Database, UserCircle } from 'lucide-react';
import AISection from './settings/AISection.jsx';
import DebugSection from './settings/DebugSection.jsx';
import DataSection from './settings/DataSection.jsx';
import AccountSection from './settings/AccountSection.jsx';
import PanelIconButton from './shared/PanelIconButton.jsx';
import { isDebugSettingsUnlocked, setDebugSettingsUnlocked } from '../utils/debugUnlock.js';
import { useShellPreference, setShellPreference } from '../hooks/useMobileLandscapeShell.js';
import { DEFAULT_CONNECTION_LABEL_COLOR_MODE, DEFAULT_CONNECTION_LABEL_OUTER_RING, DEFAULT_CONNECTION_LABEL_RING_WIDTH, CONNECTION_LABEL_RING_WIDTH_MIN, CONNECTION_LABEL_RING_WIDTH_MAX, DEFAULT_CONNECTION_LABEL_MOVE_FADE, DEFAULT_CONNECTION_LABEL_TRUNCATE, DEFAULT_CONNECTION_LABEL_SPRITES, DEFAULT_EDGE_GLOW_MODE, DEFAULT_EDGE_GLOW_INTENSITY, EDGE_GLOW_INTENSITY_MIN, EDGE_GLOW_INTENSITY_MAX, DEFAULT_LIFTED_THING_SHADOW } from '../utils/colorUtils.js';
import { getAppDownloadLinks } from '../utils/appDownloads.js';
import './ModalChrome.css';

const PRIVACY_POLICY_URL = 'https://redstring.net/privacy';

/**
 * How the Debug page is reached: five taps on About, either on the sidebar item
 * or on the version number — the version is the only one of the two a phone
 * has, since the sidebar collapses to a <select> there and re-picking the
 * option it already shows fires nothing.
 */
const DEBUG_UNLOCK_TAPS = 5;

/**
 * MODULE scope, both of these, and it is not a style preference.
 *
 * Declared inside SettingsModal they were a NEW component type on every render,
 * so React could not match them against the previous tree and unmounted and
 * remounted the whole subtree each time — new DOM nodes, fresh state, on every
 * keystroke and every store update the modal listens to.
 *
 * That broke the pills for a mouse while leaving them working under a finger,
 * which is a strange enough symptom to be worth writing down. A `click` is
 * synthesised only when mousedown and mouseup land on the SAME element; swap
 * the node between them and no click is ever produced. Touch never depended on
 * that pairing — PanelIconButton acts on `touchend` directly — so a finger
 * selected fine while a cursor did nothing. The remount also reset each
 * button's own hover state, which is the flicker that went with it.
 */

/** Checkbox styled as a track-and-thumb switch. */
const Toggle = ({ checked, onChange, disabled = false }) => (
  <label className="settings-toggle" style={disabled ? { opacity: 0.4, pointerEvents: 'none' } : undefined}>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span className="settings-toggle-track" />
    <span className="settings-toggle-thumb" />
  </label>
);

/**
 * A radio group built out of the panel's pill button, `active` marking the
 * chosen one. This is the same construction as the Concepts/Related switch in
 * the Semantic Web Search view: the selected pill wears the pie menu's lit
 * state, so "selected" and "hovered" are one visual idea rather than two.
 */
const OptionGroup = ({ options, value, onChange }) => (
  <div className="settings-option-group">
    {options.map(opt => (
      <PanelIconButton
        key={opt.value}
        label={opt.label}
        labelFontSize={11}
        variant="outline"
        active={value === opt.value}
        onClick={() => onChange(opt.value)}
        style={{ padding: '5px 12px' }}
      />
    ))}
  </div>
);

/**
 * Settings Modal
 * Full-screen overlay with two-column layout for app settings.
 * Reads/writes settings directly via useGraphStore.
 */
// Stable fallback for the gamepad tuning selector. A fresh `{}` inside the
// selector would be a new object on every store read, which Zustand compares by
// identity — so the modal would re-render on every unrelated state change.
const EMPTY_GAMEPAD_TUNING = {};

const SettingsModal = ({ isVisible, onClose }) => {
  const theme = useTheme();
  // Account is the first page, and the one Settings opens on.
  const [activeSection, setActiveSection] = useState('account');
  const [debugUnlocked, setDebugUnlocked] = useState(isDebugSettingsUnlocked);
  const [aboutTaps, setAboutTaps] = useState(0);
  // The platform doesn't change while the app runs.
  const [downloadLinks] = useState(getAppDownloadLinks);
  // The header logo's context menu can flip this while the modal is mounted but
  // hidden, so re-read on the way in rather than trusting the mount-time value.
  const sectionsRef = useRef(null);
  React.useEffect(() => {
    if (!isVisible) return;
    setDebugUnlocked(isDebugSettingsUnlocked());
    setAboutTaps(0);
  }, [isVisible]);
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' ? window.innerHeight : 900
  }));

  React.useEffect(() => {
    const handleResize = () => {
      setViewportSize({
        width: window.innerWidth,
        height: window.innerHeight
      });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Handle opening to specific section via event
  React.useEffect(() => {
    const handleOpenSettings = (e) => {
      const requested = e.detail?.section;
      if (!requested) return;
      // Debug is asked for by the same gesture that reveals it, so this render
      // has not built the section yet. Trust the stored flag instead.
      if (requested === 'debug') {
        if (!isDebugSettingsUnlocked()) return;
        setDebugUnlocked(true);
        setActiveSection('debug');
        return;
      }
      // Everything else goes through a ref: `sections` changes shape after this
      // listener is bound, and the closure holds the first render's copy.
      if (sectionsRef.current?.[requested]) setActiveSection(requested);
    };
    window.addEventListener('openSettingsModal', handleOpenSettings);
    return () => window.removeEventListener('openSettingsModal', handleOpenSettings);
  }, []);

  // Pull live state from the store for reactive rendering
  const gridMode = useGraphStore(s => s.gridSettings?.mode);
  const gridSize = useGraphStore(s => s.gridSettings?.size);
  const gridSnapMode = useGraphStore(s => s.gridSettings?.snapMode);
  const gridAppearance = useGraphStore(s => s.gridSettings?.appearance);
  const dragZoomEnabled = useGraphStore(s => s.dragZoomSettings?.enabled);
  const dragZoomAmount = useGraphStore(s => s.dragZoomSettings?.zoomAmount);
  const focusOnSelectEnabled = useGraphStore(s => s.focusOnSelectEnabled !== false);
  const focusOnSelectConnectionsEnabled = useGraphStore(s => s.focusOnSelectConnectionsEnabled !== false);
  const focusOnSelectGroupsEnabled = useGraphStore(s => s.focusOnSelectGroupsEnabled !== false);
  const focusOnSelectZoomAmount = useGraphStore(s => s.focusOnSelectZoomAmount ?? 1.0);
  const textSettings = useGraphStore(s => s.textSettings);
  const keyboardSettings = useGraphStore(s => s.keyboardSettings);
  const touchSettings = useGraphStore(s => s.touchSettings);
  const middleMouseZoomEnabled = useGraphStore(s => s.mouseSettings?.middleMouseZoomEnabled ?? false);
  const nodeDragEdgePanEnabled = useGraphStore(s => s.mouseSettings?.nodeDragEdgePanEnabled ?? true);
  const connectionDrawEdgePanEnabled = useGraphStore(s => s.mouseSettings?.connectionDrawEdgePanEnabled ?? true);
  const marqueeEdgePanEnabled = useGraphStore(s => s.mouseSettings?.marqueeEdgePanEnabled ?? true);
  const mouseGlideEnabled = useGraphStore(s => s.mouseSettings?.glideEnabled ?? true);
  const touchGlideEnabled = useGraphStore(s => s.touchSettings?.glideEnabled ?? true);
  const trackpadZoomSensitivity = useGraphStore(s => s.touchSettings?.trackpadZoomSensitivity ?? 0.5);
  const trackpadPanSensitivity = useGraphStore(s => s.touchSettings?.trackpadPanSensitivity ?? 0.5);
  const trackpadZoomGlideEnabled = useGraphStore(s => s.touchSettings?.trackpadZoomGlideEnabled ?? true);
  const trackpadZoomGlideStrength = useGraphStore(s => s.touchSettings?.trackpadZoomGlideStrength ?? 0.5);
  const trackpadPanGlideEnabled = useGraphStore(s => s.touchSettings?.trackpadPanGlideEnabled ?? true);
  const trackpadPanGlideStrength = useGraphStore(s => s.touchSettings?.trackpadPanGlideStrength ?? TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT);
  const mouseGlideStrength = useGraphStore(s => s.mouseSettings?.glideStrength ?? 0.5);
  const nodeLiftDelay = useGraphStore(s => s.mouseSettings?.nodeLiftDelay ?? 250);
  const gamepadScheme = useGraphStore(s => s.gamepadSettings?.scheme ?? 'default');
  // One subscription for the whole numeric family: they are set from the same
  // section, they change together, and seven selectors for seven numbers off
  // one object is seven chances to forget one.
  const gamepadTuning = useGraphStore(s => s.gamepadSettings) ?? EMPTY_GAMEPAD_TUNING;
  const gamepadPanelResizeBinding = useGraphStore(s => s.gamepadSettings?.panelResizeBinding ?? 'stick');
  const touchGlideStrength = useGraphStore(s => s.touchSettings?.glideStrength ?? 0.5);
  const touchPinchGlideEnabled = useGraphStore(s => s.touchSettings?.pinchGlideEnabled ?? true);
  const touchPinchGlideStrength = useGraphStore(s => s.touchSettings?.pinchGlideStrength ?? 0.5);
  // These live under autoLayoutSettings, like lombardiCurvature below. Reading
  // them off the store root returned undefined every time, so the Routing Style
  // control always rendered its 'straight' fallback no matter what was set.
  const routingStyle = useGraphStore(s => s.autoLayoutSettings?.routingStyle ?? 'straight');
  const cleanLaneSpacing = useGraphStore(s => s.autoLayoutSettings?.cleanLaneSpacing ?? 200);
  const manhattanBends = useGraphStore(s => s.autoLayoutSettings?.manhattanBends ?? 'auto');
  const lombardiCurvature = useGraphStore(s => s.autoLayoutSettings?.lombardiCurvature ?? 1.0);
  const multiConnectionCurve = useGraphStore(s => s.autoLayoutSettings?.multiConnectionCurve ?? 1.0);
  const showConnectionNames = useGraphStore(s => s.showConnectionNames);
  const connectionLabelSize = useGraphStore(s => s.connectionLabelSize ?? 1.0);
  const connectionLabelColorMode = useGraphStore(s => s.connectionLabelColorMode ?? DEFAULT_CONNECTION_LABEL_COLOR_MODE);
  const connectionLabelMoveFade = useGraphStore(s => s.connectionLabelMoveFade ?? DEFAULT_CONNECTION_LABEL_MOVE_FADE);
  const connectionLabelOuterRing = useGraphStore(s => s.connectionLabelOuterRing ?? DEFAULT_CONNECTION_LABEL_OUTER_RING);
  const connectionLabelRingWidth = useGraphStore(s => s.connectionLabelRingWidth ?? DEFAULT_CONNECTION_LABEL_RING_WIDTH);
  const connectionLabelTruncate = useGraphStore(s => s.connectionLabelTruncate ?? DEFAULT_CONNECTION_LABEL_TRUNCATE);
  const connectionLabelSprites = useGraphStore(s => s.connectionLabelSprites ?? DEFAULT_CONNECTION_LABEL_SPRITES);
  const edgeGlowMode = useGraphStore(s => s.edgeGlowMode) ?? DEFAULT_EDGE_GLOW_MODE;
  const edgeGlowIntensity = useGraphStore(s => s.edgeGlowIntensity) ?? DEFAULT_EDGE_GLOW_INTENSITY;
  const liftedThingShadow = useGraphStore(s => s.liftedThingShadow) ?? DEFAULT_LIFTED_THING_SHADOW;
  const showZoomBar = useGraphStore(s => s.showZoomBar !== false);
  const zoomBarPosition = useGraphStore(s => s.zoomBarPosition ?? DEFAULT_ZOOM_BAR_POSITION);
  const darkMode = useGraphStore(s => s.darkMode);
  const canvasColor = useGraphStore(s => s.canvasColor ?? 'auto');
  // Lives outside the store on purpose — the shell decision has to be correct
  // before React mounts. See hooks/useMobileLandscapeShell.js.
  const shellPreference = useShellPreference();
  const showHoverPreview = useGraphStore(s => s.showHoverPreview ?? true);
  const hoverPreviewZoomOnly = useGraphStore(s => s.hoverPreviewZoomOnly ?? true);
  const hoverPreviewSize = useGraphStore(s => s.hoverPreviewSize ?? 1.0);
  const showNodeControlPanel = useGraphStore(s => s.showNodeControlPanel ?? false);
  const showMultipleNodesControlPanel = useGraphStore(s => s.showMultipleNodesControlPanel ?? true);
  const showConnectionControlPanel = useGraphStore(s => s.showConnectionControlPanel ?? false);
  const showGroupControlPanel = useGraphStore(s => s.showGroupControlPanel ?? false);
  const showEquationControlPanel = useGraphStore(s => s.showEquationControlPanel ?? false);
  const showAbstractionControlPanel = useGraphStore(s => s.showAbstractionControlPanel ?? false);

  // Counting happens on the way in, so the fifth tap is the one that reveals it.
  const registerAboutTap = () => {
    if (debugUnlocked) return;
    const next = aboutTaps + 1;
    if (next >= DEBUG_UNLOCK_TAPS) {
      setDebugSettingsUnlocked(true);
      setDebugUnlocked(true);
      setAboutTaps(0);
      return;
    }
    setAboutTaps(next);
  };

  const relockDebug = () => {
    setDebugSettingsUnlocked(false);
    // Leave first — the section this is called from is about to stop existing.
    setActiveSection('about');
    setDebugUnlocked(false);
    setAboutTaps(0);
  };

  const isCompactLayout = viewportSize.width <= 768;
  const modalWidth = isCompactLayout
    ? Math.min(Math.max(viewportSize.width - 24, 320), 600)
    : 750;
  const modalHeight = isCompactLayout
    ? Math.min(Math.max(viewportSize.height * 0.85, 400), 600)
    : 600;

  // Icon map for sidebar navigation
  const sectionIcons = {
    account: <UserCircle size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    ai: <Brain size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    display: <Monitor size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    size: <Scaling size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    panels: <PanelBottom size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    grid: <Grid3x3 size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    connections: <Cable size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    keyboard: <Keyboard size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    data: <Database size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    about: <Info size={16} style={{ minWidth: '16px', flexShrink: 0 }} />,
    debug: <Bug size={16} style={{ minWidth: '16px', flexShrink: 0 }} />
  };

  const tapsRemaining = DEBUG_UNLOCK_TAPS - aboutTaps;

  const sections = {
    account: {
      title: 'Account',
      content: <AccountSection />
    },
    display: {
      title: 'Display',
      content: (
        <div>
          <div className="settings-row">
            <div className="settings-row-label">
              Dark Mode
              <div className="settings-row-description">Use dark background color</div>
            </div>
            <Toggle
              checked={!!darkMode}
              onChange={() => useGraphStore.getState().toggleDarkMode?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Canvas Color
              <div className="settings-row-description">Grid recommended for Blueprint.</div>
            </div>
            <OptionGroup
              options={[
                { label: 'Auto', value: 'auto' },
                { label: 'Blueprint', value: 'blueprint' }
              ]}
              value={canvasColor}
              onChange={(v) => useGraphStore.getState().setCanvasColor?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Fullscreen Landscape
              <div className="settings-row-description">Hide the header and Type footer in landscape. Adaptive enables this on phones only, and stands down when a controller is connected.</div>
            </div>
            <OptionGroup
              options={[
                { label: 'Off', value: 'off' },
                { label: 'On', value: 'on' },
                { label: 'Adaptive', value: 'adaptive' }
              ]}
              value={shellPreference}
              onChange={(v) => setShellPreference(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">Offscreen Thing Glow</div>
            <OptionGroup
              options={[
                { label: 'Off', value: 'off' },
                { label: 'Fast', value: 'fast' },
                { label: 'Fancy', value: 'fancy' },
                { label: 'Adaptive', value: 'adaptive' }
              ]}
              value={edgeGlowMode}
              onChange={(v) => useGraphStore.getState().setEdgeGlowMode?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Glow Strength"
              value={edgeGlowIntensity}
              min={EDGE_GLOW_INTENSITY_MIN}
              max={EDGE_GLOW_INTENSITY_MAX}
              step={0.05}
              suffix="x"
              disabled={edgeGlowMode === 'off'}
              onChange={(v) => useGraphStore.getState().setEdgeGlowIntensity?.(v)}
            />
          </div>
          <div className="settings-row settings-row--ruled">
            <div className="settings-row-label">Lifted Thing Shadow</div>
            <OptionGroup
              options={[
                { label: 'Off', value: 'off' },
                { label: 'Fast', value: 'fast' },
                { label: 'Fancy', value: 'fancy' }
              ]}
              value={liftedThingShadow}
              onChange={(v) => useGraphStore.getState().setLiftedThingShadow?.(v)}
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">Zoom Bar</div>
            <Toggle
              checked={showZoomBar}
              onChange={() => useGraphStore.getState().setShowZoomBar?.(!showZoomBar)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">Zoom Bar Position</div>
            <OptionGroup
              options={[
                { label: 'Bottom', value: 'bottom' },
                { label: 'Left', value: 'left' },
                { label: 'Right', value: 'right' }
              ]}
              value={zoomBarPosition}
              onChange={(v) => useGraphStore.getState().setZoomBarPosition?.(v)}
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Hover Preview
              <div className="settings-row-description">Show a preview of the hovered Thing when hovering inside an expanded Thing's network.</div>
            </div>
            <Toggle
              checked={!!showHoverPreview}
              onChange={() => useGraphStore.getState().toggleShowHoverPreview?.()}
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Only When Zoomed Out
              <div className="settings-row-description">Only show the hover preview when zoomed out far enough that on-canvas text is small. When off, it shows at any zoom level.</div>
            </div>
            <Toggle
              checked={!!hoverPreviewZoomOnly}
              disabled={!showHoverPreview}
              onChange={() => useGraphStore.getState().toggleHoverPreviewZoomOnly?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Hover Preview Size"
              value={hoverPreviewSize ?? 1.0}
              min={0.5}
              max={1.5}
              step={0.05}
              suffix="x"
              disabled={!showHoverPreview}
              onChange={(v) => useGraphStore.getState().setHoverPreviewSize?.(v)}
            />
          </div>
        </div>
      )
    },
    size: {
      title: 'Size',
      content: (
        <div>
          <div className="settings-section-subtitle">Nodes &amp; Menus</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Node Size"
              value={textSettings?.nodeScale ?? 1.0}
              min={0.5}
              max={2.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setNodeScale?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Plus Sign Size"
              value={textSettings?.plusSignScale ?? 1.0}
              min={0.25}
              max={3.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setPlusSignScale?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Pie Menu Size"
              value={textSettings?.pieMenuScale ?? 1.0}
              min={0.25}
              max={3.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setPieMenuScale?.(v)}
            />
          </div>

          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Text</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Font Size"
              value={textSettings?.fontSize ?? 1.0}
              min={0.7}
              max={2.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setTextFontSize?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Line Spacing"
              value={textSettings?.lineSpacing ?? 0.85}
              min={0.7}
              max={2.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setTextLineSpacing?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Group Title Size"
              value={textSettings?.groupTitleScale ?? 1.0}
              min={0.5}
              max={3.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setGroupTitleScale?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Titles Grow With Groups
              <div className="settings-row-description">Wider groups get larger titles.</div>
            </div>
            <Toggle
              checked={!!textSettings?.groupTitleGrow}
              onChange={(on) => useGraphStore.getState().setGroupTitleGrow?.(on)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Largest Title"
              value={textSettings?.groupTitleGrowMax ?? 8.0}
              min={1.25}
              max={12.0}
              step={0.05}
              suffix="x"
              disabled={!textSettings?.groupTitleGrow}
              onChange={(v) => useGraphStore.getState().setGroupTitleGrowMax?.(v)}
            />
          </div>

          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Connections</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Label Size"
              value={connectionLabelSize}
              min={0.5}
              max={2.0}
              step={0.05}
              suffix="x"
              disabled={!showConnectionNames}
              onChange={(v) => useGraphStore.getState().setConnectionLabelSize?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Connection Width"
              value={textSettings?.connectionWidth ?? 1.0}
              min={0.25}
              max={4.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setConnectionWidth?.(v)}
            />
          </div>
        </div>
      )
    },
    panels: {
      title: 'Panels',
      content: (
        <div>
          <div className="settings-row">
            <div className="settings-row-label">
              Thing Panel
              <div className="settings-row-description">Show the bottom control panel when a single Thing is selected</div>
            </div>
            <Toggle
              checked={showNodeControlPanel}
              onChange={() => useGraphStore.getState().toggleShowNodeControlPanel?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Multiple Things Panel
              <div className="settings-row-description">Show the bottom control panel when multiple Things are selected</div>
            </div>
            <Toggle
              checked={showMultipleNodesControlPanel}
              onChange={() => useGraphStore.getState().toggleShowMultipleNodesControlPanel?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Connection Panel
              <div className="settings-row-description">Show the bottom control panel when a connection is selected</div>
            </div>
            <Toggle
              checked={showConnectionControlPanel}
              onChange={() => useGraphStore.getState().toggleShowConnectionControlPanel?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Group Panel
              <div className="settings-row-description">Show the bottom control panel when a group is selected</div>
            </div>
            <Toggle
              checked={showGroupControlPanel}
              onChange={() => useGraphStore.getState().toggleShowGroupControlPanel?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Equation Panel
              <div className="settings-row-description">Show the bottom control panel when an equation is selected</div>
            </div>
            <Toggle
              checked={showEquationControlPanel}
              onChange={() => useGraphStore.getState().toggleShowEquationControlPanel?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Abstraction Panel
              <div className="settings-row-description">Show the bottom control panel when the abstraction carousel is open</div>
            </div>
            <Toggle
              checked={showAbstractionControlPanel}
              onChange={() => useGraphStore.getState().toggleShowAbstractionControlPanel?.()}
            />
          </div>
        </div>
      )
    },
    grid: {
      title: 'Grid',
      content: (
        <div>
          <div className="settings-row">
            <div className="settings-row-label">Grid Mode</div>
            <OptionGroup
              options={[
                { label: 'Off', value: 'off' },
                { label: 'On Move', value: 'move' },
                { label: 'Always', value: 'always' }
              ]}
              value={gridMode || 'off'}
              onChange={(v) => useGraphStore.getState().setGridMode?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">Grid Appearance</div>
            <OptionGroup
              options={[
                { label: 'Lattice', value: 'lattice' },
                { label: 'Dot', value: 'dot' }
              ]}
              value={gridAppearance || 'lattice'}
              onChange={(v) => useGraphStore.getState().setGridAppearance?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Grid Size"
              value={gridSize || 200}
              min={20}
              max={400}
              step={5}
              suffix="px"
              onChange={(v) => useGraphStore.getState().setGridSize?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Snap to Grid
              <div className="settings-row-description">When auto-layout aligns nodes to grid vertices</div>
            </div>
            <OptionGroup
              options={[
                { label: 'If Grid Enabled', value: 'if-enabled' },
                { label: 'Always', value: 'always' },
                { label: 'Never', value: 'never' }
              ]}
              value={gridSnapMode || 'if-enabled'}
              onChange={(v) => useGraphStore.getState().setGridSnapMode?.(v)}
            />
          </div>
        </div>
      )
    },
    connections: {
      title: 'Connections',
      content: (
        <div>
          {/* Each routing style brings its own one control, and it belongs
              directly under the style that reveals it rather than stranded at
              the foot of the page where it used to sit. */}
          <div className="settings-section-subtitle">Routing</div>
          <div className="settings-row">
            <div className="settings-row-label">Routing Style</div>
            <OptionGroup
              options={[
                { label: 'Straight', value: 'straight' },
                { label: 'Lombardi', value: 'lombardi' },
                { label: 'Manhattan', value: 'manhattan' },
                { label: 'Clean', value: 'clean' }
              ]}
              value={routingStyle || 'straight'}
              onChange={(v) => useGraphStore.getState().setRoutingStyle?.(v)}
            />
          </div>
          {routingStyle === 'lombardi' && (
            <div className="settings-slider-row">
              <MaroonSlider
                label="Arc Curvature"
                value={lombardiCurvature}
                min={0}
                max={2}
                step={0.05}
                suffix="x"
                onChange={(v) => useGraphStore.getState().setLombardiCurvature?.(v)}
              />
            </div>
          )}
          {routingStyle === 'manhattan' && (
            <div className="settings-row">
              <div className="settings-row-label">
                Bends
                <div className="settings-row-description">How many corners a routed connection may turn</div>
              </div>
              <OptionGroup
                options={[
                  { label: 'Auto', value: 'auto' },
                  { label: 'One', value: 'one' },
                  { label: 'Two', value: 'two' }
                ]}
                value={manhattanBends}
                onChange={(v) => useGraphStore.getState().setManhattanBends?.(v)}
              />
            </div>
          )}
          {routingStyle === 'clean' && (
            <div className="settings-slider-row">
              <MaroonSlider
                label="Connection Spacing"
                value={cleanLaneSpacing || 200}
                min={100}
                max={400}
                step={10}
                suffix="px"
                onChange={(v) => useGraphStore.getState().setCleanLaneSpacing?.(v)}
              />
            </div>
          )}
          <div className="settings-slider-row">
            <MaroonSlider
              label="Multi Connection Curve"
              value={multiConnectionCurve}
              min={0}
              max={3.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setMultiConnectionCurve?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Connection Width"
              value={textSettings?.connectionWidth ?? 1.0}
              min={0.25}
              max={4.0}
              step={0.05}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setConnectionWidth?.(v)}
            />
          </div>

          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Labels</div>
          <div className="settings-row">
            <div className="settings-row-label">
              Show Connection Names
              <div className="settings-row-description">Display labels on connections</div>
            </div>
            <Toggle
              checked={!!showConnectionNames}
              onChange={() => useGraphStore.getState().toggleShowConnectionNames?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Label Size"
              value={connectionLabelSize}
              min={0.5}
              max={2.0}
              step={0.05}
              suffix="x"
              disabled={!showConnectionNames}
              onChange={(v) => useGraphStore.getState().setConnectionLabelSize?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">Label Color</div>
            <OptionGroup
              options={[
                { label: 'Always Light', value: 'light' },
                { label: 'Connection Color', value: 'connection' },
                { label: 'Theme', value: 'theme' }
              ]}
              value={connectionLabelColorMode}
              onChange={(v) => useGraphStore.getState().setConnectionLabelColorMode?.(v)}
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">Label Ring</div>
            <Toggle
              checked={!!connectionLabelOuterRing}
              onChange={() => useGraphStore.getState().toggleConnectionLabelOuterRing?.()}
            />
          </div>
          <div className="settings-slider-row settings-slider-row--unlabeled">
            <MaroonSlider
              ariaLabel="Label Ring Width"
              value={connectionLabelRingWidth}
              min={CONNECTION_LABEL_RING_WIDTH_MIN}
              max={CONNECTION_LABEL_RING_WIDTH_MAX}
              step={0.05}
              suffix="x"
              disabled={!connectionLabelOuterRing}
              onChange={(v) => useGraphStore.getState().setConnectionLabelRingWidth?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Truncate Long Labels
              <div className="settings-row-description">Ends a name too long for its connection in an ellipsis instead of letting it overhang</div>
            </div>
            <Toggle
              checked={!!connectionLabelTruncate}
              disabled={!showConnectionNames}
              onChange={() => useGraphStore.getState().toggleConnectionLabelTruncate?.()}
            />
          </div>

          <hr className="settings-section-divider" />

          {/* Both of these trade some part of how labels look for how cheaply
              they draw, which is what separates them from the group above
              rather than any difference in what they act on. */}
          <div className="settings-section-subtitle">Performance</div>
          <div className="settings-row">
            <div className="settings-row-label">
              Fade Labels While Moving
              <div className="settings-row-description">Hides connection labels while panning or zooming, where they cost the most to draw</div>
            </div>
            <OptionGroup
              options={[
                { label: 'Off', value: 'off' },
                { label: 'Large Webs', value: 'large' },
                { label: 'Always', value: 'always' }
              ]}
              value={connectionLabelMoveFade}
              onChange={(v) => useGraphStore.getState().setConnectionLabelMoveFade?.(v)}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Rasterize Labels
              <div className="settings-row-description">Pre-renders connection labels, saving processing time.</div>
            </div>
            <Toggle
              checked={!!connectionLabelSprites}
              disabled={!showConnectionNames}
              onChange={() => useGraphStore.getState().toggleConnectionLabelSprites?.()}
            />
          </div>
        </div>
      )
    },
    keyboard: {
      title: 'Input',
      content: (
        <div>
          <div className="settings-section-subtitle">Touch</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Zoom Sensitivity"
              value={touchSettings?.zoomSensitivity ?? 0.7}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTouchZoomSensitivity?.(v)}
              suffix=""
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Pan Sensitivity"
              value={touchSettings?.panSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTouchPanSensitivity?.(v)}
              suffix=""
            />
          </div>
          {/* Zoom before pan, same as the Trackpad section below. The store
              names are older than these labels: the touch zoom glide is
              `pinchGlide*` and the touch pan glide is the unqualified
              `glide*`. */}
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Zoom Glide
              <div className="settings-row-description">Keep zooming with momentum after you release a two-finger pinch</div>
            </div>
            <Toggle
              checked={!!touchPinchGlideEnabled}
              onChange={() => useGraphStore.getState().toggleTouchPinchGlide?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={touchPinchGlideStrength ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTouchPinchGlideStrength?.(v)}
              disabled={!touchPinchGlideEnabled}
              suffix=""
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Pan Glide
              <div className="settings-row-description">Keep panning with momentum after you flick and lift your finger</div>
            </div>
            <Toggle
              checked={!!touchGlideEnabled}
              onChange={() => useGraphStore.getState().toggleTouchGlide?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={touchGlideStrength ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTouchGlideStrength?.(v)}
              disabled={!touchGlideEnabled}
              suffix=""
            />
          </div>

          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Trackpad</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Zoom Sensitivity"
              value={trackpadZoomSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTrackpadZoomSensitivity?.(v)}
              suffix=""
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Pan Sensitivity"
              value={trackpadPanSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTrackpadPanSensitivity?.(v)}
              suffix=""
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Zoom Glide
              <div className="settings-row-description">Keep zooming with momentum after you stop a trackpad pinch</div>
            </div>
            <Toggle
              checked={!!trackpadZoomGlideEnabled}
              onChange={() => useGraphStore.getState().toggleTrackpadZoomGlide?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={trackpadZoomGlideStrength ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTrackpadZoomGlideStrength?.(v)}
              disabled={!trackpadZoomGlideEnabled}
              suffix=""
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Pan Glide
              <div className="settings-row-description">Keep panning with momentum after you lift a two-finger swipe</div>
            </div>
            <Toggle
              checked={!!trackpadPanGlideEnabled}
              onChange={() => useGraphStore.getState().toggleTrackpadPanGlide?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={trackpadPanGlideStrength ?? TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setTrackpadPanGlideStrength?.(v)}
              disabled={!trackpadPanGlideEnabled}
              suffix=""
            />
          </div>

          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Mouse</div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Pan Glide
              <div className="settings-row-description">Keep panning with momentum after you release a click-drag pan</div>
            </div>
            <Toggle
              checked={!!mouseGlideEnabled}
              onChange={() => useGraphStore.getState().toggleMouseGlide?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={mouseGlideStrength ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setMouseGlideStrength?.(v)}
              disabled={!mouseGlideEnabled}
              suffix=""
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Hold Middle Click to Zoom
              <div className="settings-row-description">Press and drag with the middle mouse button to zoom in and out</div>
            </div>
            <Toggle
              checked={!!middleMouseZoomEnabled}
              onChange={() => useGraphStore.getState().toggleMiddleMouseZoom?.()}
            />
          </div>
          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Keyboard</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Zoom Sensitivity"
              value={keyboardSettings?.zoomSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setKeyboardZoomSensitivity?.(v)}
              suffix=""
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Pan Sensitivity"
              value={keyboardSettings?.panSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setKeyboardPanSensitivity?.(v)}
              suffix=""
            />
          </div>

          <hr className="settings-section-divider" />

          <div className="settings-section-subtitle">Dragging</div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Lift Delay"
              value={nodeLiftDelay ?? 250}
              min={50}
              max={600}
              step={25}
              suffix="ms"
              onChange={(v) => useGraphStore.getState().setNodeLiftDelay?.(v)}
            />
          </div>
          <div className="settings-row-description" style={{ marginTop: '-8px', marginBottom: '12px', fontSize: '0.78em', color: 'var(--text-secondary, #888)' }}>
            How long to hold before a node is picked up for dragging
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Edge Pan While Dragging Nodes
              <div className="settings-row-description">Automatically pan the canvas when the pointer reaches the viewport edge while moving a Thing. Applies to mouse and touch.</div>
            </div>
            <Toggle
              checked={!!nodeDragEdgePanEnabled}
              onChange={() => useGraphStore.getState().toggleNodeDragEdgePan?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Edge Pan While Drawing Connections
              <div className="settings-row-description">Automatically pan the canvas when the pointer reaches the viewport edge while drawing a connection. Applies to mouse and touch.</div>
            </div>
            <Toggle
              checked={!!connectionDrawEdgePanEnabled}
              onChange={() => useGraphStore.getState().toggleConnectionDrawEdgePan?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Edge Pan While Box Selecting
              <div className="settings-row-description">Automatically pan the canvas when the pointer reaches the viewport edge while dragging a selection box.</div>
            </div>
            <Toggle
              checked={!!marqueeEdgePanEnabled}
              onChange={() => useGraphStore.getState().toggleMarqueeEdgePan?.()}
            />
          </div>

          <hr className="settings-section-divider" />

          {/* A toggle over its own amount, laid out the way the glide settings
              above are: an attached header row, then the bar it governs. */}
          <div className="settings-section-subtitle">Zoom</div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Zoom on Drag
              <div className="settings-row-description">Zoom out when dragging a node</div>
            </div>
            <Toggle
              checked={!!dragZoomEnabled}
              onChange={() => useGraphStore.getState().toggleDragZoomEnabled?.()}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={dragZoomAmount ?? 0.45}
              min={0.0}
              max={0.9}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setDragZoomAmount?.(v)}
              disabled={!dragZoomEnabled}
              suffix=""
            />
          </div>

          <hr className="settings-section-divider" />

          {/* What selecting something frames, each on its own, over one shared
              tightness: a Thing (with its pie), a connection (its menu), a
              Thing-group or equation (the whole group with its menu). */}
          <div className="settings-section-subtitle">Zoom on Select</div>
          <div className="settings-row">
            <div className="settings-row-label">
              Things
              <div className="settings-row-description">Frame a single Thing when you select it. Ignored when multiple Things are selected.</div>
            </div>
            <Toggle
              checked={!!focusOnSelectEnabled}
              onChange={() => useGraphStore.getState().toggleFocusOnSelectEnabled?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Connections
              <div className="settings-row-description">Frame a connection's menu when you select it.</div>
            </div>
            <Toggle
              checked={!!focusOnSelectConnectionsEnabled}
              onChange={() => useGraphStore.getState().toggleFocusOnSelectConnectionsEnabled?.()}
            />
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              Groups and Equations
              <div className="settings-row-description">Frame the whole group when you select it.</div>
            </div>
            <Toggle
              checked={!!focusOnSelectGroupsEnabled}
              onChange={() => useGraphStore.getState().toggleFocusOnSelectGroupsEnabled?.()}
            />
          </div>
          <div className="settings-row settings-row--attached">
            <div className="settings-row-label">
              Tightness
              <div className="settings-row-description">How closely selecting frames what you picked.</div>
            </div>
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              value={focusOnSelectZoomAmount ?? 1.0}
              min={0.5}
              max={1.5}
              step={0.05}
              suffix="x"
              disabled={!focusOnSelectEnabled && !focusOnSelectConnectionsEnabled && !focusOnSelectGroupsEnabled}
              onChange={(v) => useGraphStore.getState().setFocusOnSelectZoomAmount?.(v)}
            />
          </div>

          <hr className="settings-section-divider" />

          {/* A connected controller switches the canvas into a discrete mode —
              a fixed screen-centre crosshair that the world moves under, rather
              than a pointer moving over a still world. Nothing here turns that
              on: it engages the moment a pad is actually used and hands back to
              the mouse as soon as the mouse moves. Only the scheme is a choice,
              and there is exactly one of those so far. */}
          <div className="settings-section-subtitle">Controller</div>
          <div className="settings-row">
            <div className="settings-row-label">
              Control Scheme
              <div className="settings-row-description">Button layout for a connected game controller. Controller mode engages automatically when you use one.</div>
            </div>
            <OptionGroup
              options={[
                { label: 'Default', value: 'default' }
              ]}
              value={gamepadScheme || 'default'}
              onChange={(v) => useGraphStore.getState().setGamepadScheme?.(v)}
            />
          </div>
          {/* Zoom before pan, and on the same 0.1-1.0 scale, because that is
              the shape the Touch, Trackpad and Mouse sections above use. A
              number learned in one of them should still mean something here. */}
          <div className="settings-slider-row">
            <MaroonSlider
              label="Zoom Sensitivity"
              value={gamepadTuning.zoomSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setGamepadTuning?.('zoomSensitivity', v)}
              suffix=""
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Pan Sensitivity"
              value={gamepadTuning.panSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setGamepadTuning?.('panSensitivity', v)}
              suffix=""
            />
          </div>
          {/* How fast a held direction repeats when walking menus, lists and
              panels. A sensitivity in the same sense as the two above — how
              much a given input produces — even though what it scales is a
              rate of repeats rather than a distance. */}
          <div className="settings-slider-row">
            <MaroonSlider
              label="Menu Repeat Speed"
              value={gamepadTuning.menuRepeatSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setGamepadTuning?.('menuRepeatSensitivity', v)}
              suffix=""
            />
          </div>
          {/* The one number here that is NOT on the 0.1-1.0 scale, on purpose.
              A deadzone is a measurement of the hardware rather than a
              preference about response: sticks wear, and a drifting one needs
              this raised until the drift stops. Stated in the units the
              controller itself reports. */}
          <div className="settings-slider-row">
            <MaroonSlider
              label="Stick Deadzone"
              value={gamepadTuning.stickDeadzone ?? 0.18}
              min={0.02}
              max={0.45}
              step={0.01}
              onChange={(v) => useGraphStore.getState().setGamepadTuning?.('stickDeadzone', v)}
              suffix=""
            />
          </div>
          {/* The reticle sits ON what it is aiming at, so its size is a trade
              against how much of the thing underneath it covers — which is a
              matter of display and taste rather than something to hardcode. */}
          <div className="settings-slider-row">
            <MaroonSlider
              label="Crosshair Size"
              value={gamepadTuning.crosshairScale ?? 1.0}
              min={0.5}
              max={2.5}
              step={0.1}
              suffix="x"
              onChange={(v) => useGraphStore.getState().setGamepadTuning?.('crosshairScale', v)}
            />
          </div>
          {/* Which control holds the resize. Hold it and push the stick on that
              side; a tap does what the control does otherwise — stick clicks
              toggle their panel, bumpers step through open webs. */}
          <div className="settings-row">
            <div className="settings-row-label">
              Panel Resize Control
              <div className="settings-row-description">Hold and push the stick sideways to resize that side's panel. Stick clicks keep the thumb on one control; bumpers leave the stick its full range.</div>
            </div>
            <OptionGroup
              options={[
                { label: 'Stick Click', value: 'stick' },
                { label: 'Bumper', value: 'bumper' }
              ]}
              value={gamepadPanelResizeBinding || 'stick'}
              onChange={(v) => useGraphStore.getState().setGamepadPanelResizeBinding?.(v)}
            />
          </div>
          <div className="settings-slider-row">
            <MaroonSlider
              label="Panel Resize Sensitivity"
              value={gamepadTuning.panelResizeSensitivity ?? 0.5}
              min={0.1}
              max={1.0}
              step={0.05}
              onChange={(v) => useGraphStore.getState().setGamepadTuning?.('panelResizeSensitivity', v)}
              suffix=""
            />
          </div>
        </div>
      )
    },
    data: {
      title: 'Data',
      content: <DataSection onCloseSettings={onClose} />
    },
    ai: {
      title: 'AI & API Keys',
      content: <AISection />
    },
    about: {
      title: 'About',
      content: (
        <div>
          <div style={{ marginBottom: '16px' }}>
            <span style={{
              fontSize: '1.4rem',
              fontWeight: 'bold',
              color: theme.canvas.brandText
            }}>
              Redstring
            </span>
            {/* Also the way in to the Debug page, and the only way in on a
                phone. Styled as plain text — it is meant to be found, not
                advertised. */}
            <span
              role="button"
              tabIndex={0}
              onClick={registerAboutTap}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); registerAboutTap(); } }}
              style={{
                fontSize: '0.75rem',
                color: theme.canvas.textSecondary,
                marginLeft: '10px',
                cursor: 'default',
                userSelect: 'none',
                WebkitTapHighlightColor: 'transparent'
              }}
            >
              v{import.meta.env.VITE_APP_VERSION}
            </span>
            {!debugUnlocked && aboutTaps > 0 && tapsRemaining <= 3 && (
              <div style={{ marginTop: '6px', fontSize: '0.72rem', color: theme.canvas.textSecondary }}>
                {tapsRemaining} more to show debug settings
              </div>
            )}
            {debugUnlocked && (
              <div style={{ marginTop: '6px', fontSize: '0.72rem', color: theme.canvas.textSecondary }}>
                Debug settings are showing at the bottom of the list.
              </div>
            )}
          </div>
          <div style={{
            fontSize: '0.8rem',
            color: theme.canvas.textSecondary,
            lineHeight: '1.7',
            marginBottom: '16px'
          }}>
            A semantic knowledge graph that bridges human cognition and machine intelligence through visual node-based interfaces, W3C semantic web standards, and AI-powered knowledge discovery.
          </div>
          <ul style={{
            fontSize: '0.78rem',
            color: theme.canvas.textSecondary,
            lineHeight: '1.8',
            margin: 0,
            paddingLeft: '18px',
            listStyleType: 'disc'
          }}>
            <li><strong style={{ color: theme.canvas.textPrimary }}>Visual Knowledge Graphs:</strong> hierarchical, expandable nodes with contextual definitions</li>
            <li><strong style={{ color: theme.canvas.textPrimary }}>Semantic Web:</strong> W3C compliant with RDF, OWL, and JSON-LD; integrates Wikidata, DBpedia, and Wikipedia</li>
            <li><strong style={{ color: theme.canvas.textPrimary }}>Local-First:</strong> your data lives on your machine; Git and cloud sync are opt-in</li>
            <li><strong style={{ color: theme.canvas.textPrimary }}>Git Federation:</strong> real-time sync with hot-swappable providers and multi-provider redundancy</li>
            <li><strong style={{ color: theme.canvas.textPrimary }}>AI-Native:</strong> first-class AI integration via MCP and HTTP tool framework</li>
          </ul>
          {/* The Help item the Redstring menu used to hold. The guide is also
              the header's help button. It closes Settings first — it raises a
              modal, and it would otherwise open behind this one. */}
          <div style={{
            marginTop: '20px',
            paddingTop: '6px',
            borderTop: `1px solid ${theme.canvas.border}`
          }}>
            <div className="settings-row">
              <div className="settings-row-label">
                Redstring Guide
                <div className="settings-row-description">How the interface works, and what the pieces are called.</div>
              </div>
              <PanelIconButton
                label="Open"
                labelFontSize={11}
                variant="outline"
                onClick={() => {
                  onClose?.();
                  window.dispatchEvent(new Event('openHelpModal'));
                }}
                style={{ padding: '5px 12px', flexShrink: 0 }}
              />
            </div>
            <div className="settings-row">
              <div className="settings-row-label">
                Privacy Policy
                <div className="settings-row-description">What Redstring keeps, and where your data goes.</div>
              </div>
              <PanelIconButton
                label="Open"
                labelFontSize={11}
                variant="outline"
                href={PRIVACY_POLICY_URL}
                style={{ padding: '5px 12px', flexShrink: 0 }}
              />
            </div>
          </div>
          {/* Redstring on other devices. Not in the phone apps: see
              appDownloads.js. */}
          {downloadLinks.length > 0 && (
            <>
              <hr className="settings-section-divider" />
              <div className="settings-section-subtitle">Downloads</div>
              {downloadLinks.map((link) => (
                <div className="settings-row" key={link.id}>
                  <div className="settings-row-label">
                    {link.label}
                    <div className="settings-row-description">{link.description}</div>
                  </div>
                  <PanelIconButton
                    label="Open"
                    labelFontSize={11}
                    variant="outline"
                    href={link.url}
                    style={{ padding: '5px 12px', flexShrink: 0 }}
                  />
                </div>
              ))}
            </>
          )}
        </div>
      )
    }
  };

  // Last in the list, and only once it has been asked for.
  if (debugUnlocked) {
    sections.debug = {
      title: 'Debug',
      content: <DebugSection onCloseSettings={onClose} onRelock={relockDebug} />
    };
  }

  sectionsRef.current = sections;

  // A relock drops the section out from under the page rendering it, and the
  // event listener above can be handed any string at all.
  const activeSectionData = sections[activeSection] || sections.account;

  const modalContent = (
    <div
      className={theme.darkMode ? 'modal-dark' : ''}
      style={{
        display: 'flex',
        height: '100%',
        fontFamily: "'EmOne', sans-serif",
        fontSize: isCompactLayout ? '0.85rem' : '0.9rem'
      }}
    >
      {/* Close button */}
      <PanelIconButton
        icon={X}
        size={18}
        title="Close"
        onClick={onClose}
        style={{
          position: 'absolute',
          top: isCompactLayout ? '12px' : '16px',
          right: isCompactLayout ? '32px' : '40px',
          zIndex: 10,
          touchAction: 'manipulation'
        }}
      />

      {/* Sidebar Navigation */}
      {!isCompactLayout && (
        <div
          className="settings-modal-sidebar modal-scroll"
          style={{
            width: '180px',
            borderRight: `1px solid ${theme.canvas.border}`,
            padding: '20px 12px',
            overflowY: 'auto',
            flexShrink: 0
          }}
        >
          <h3 className="modal-nav-heading">
            Settings
          </h3>
          {Object.keys(sections).map((key) => (
            <button
              key={key}
              type="button"
              className={`modal-nav-item ${activeSection === key ? 'active' : ''}`}
              aria-current={activeSection === key ? 'true' : undefined}
              onClick={() => {
                // Any other destination is the user going somewhere, which
                // means the run of About taps is over.
                if (key === 'about') registerAboutTap(); else setAboutTaps(0);
                setActiveSection(key);
              }}
            >
              {sectionIcons[key]}
              {sections[key].title}
            </button>
          ))}
        </div>
      )}

      {/* Main Content Area */}
      <div
        className="settings-modal-content modal-scroll"
        style={{
          flex: 1,
          padding: isCompactLayout ? '16px' : '24px',
          paddingTop: isCompactLayout ? '40px' : '24px',
          paddingRight: isCompactLayout ? '24px' : '32px',
          overflowY: 'auto'
        }}
      >
        {/* Mobile Section Selector */}
        {isCompactLayout && (
          <div style={{ marginBottom: '20px' }}>
            <select
              className="modal-input"
              aria-label="Settings section"
              value={activeSection}
              onChange={(e) => {
                if (e.target.value !== 'about') setAboutTaps(0);
                setActiveSection(e.target.value);
              }}
            >
              {Object.keys(sections).map((key) => (
                <option key={key} value={key}>
                  {sections[key].title}
                </option>
              ))}
            </select>
          </div>
        )}

        <h2 style={{
          margin: '0 0 20px 0',
          color: theme.canvas.textPrimary,
          fontSize: isCompactLayout ? '1.3rem' : '1.5rem'
        }}>
          {activeSectionData.title}
        </h2>

        <div style={{
          lineHeight: '1.6',
          color: theme.canvas.textSecondary
        }}>
          {activeSectionData.content}
        </div>
      </div>
    </div>
  );

  return (
    <CanvasModal
      isVisible={isVisible}
      onClose={onClose}
      title=""
      width={modalWidth}
      height={modalHeight}
      position="center"
      margin={isCompactLayout ? 12 : 20}
      fullScreenOverlay={true}
    >
      {modalContent}
    </CanvasModal>
  );
};

export default SettingsModal;
