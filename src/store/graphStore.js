import { create } from 'zustand';
import useCanvasUIStore, { setGroupAnchorLookup } from './canvasUIStore.js';
import { isInsidePersonsAct, isReadOnlyUniverseOpen, nudgeReadOnlyUniverse, readOnlyRefusesLoad, withDocumentKept } from './readOnlyUniverse.js';
import { produce as immerProduce, produceWithPatches, applyPatches, enableMapSet, enablePatches, current, isDraft } from 'immer';
import { CONNECTION_LABEL_COLOR_MODES, DEFAULT_CONNECTION_LABEL_COLOR_MODE, DEFAULT_CONNECTION_LABEL_OUTER_RING, DEFAULT_CONNECTION_LABEL_RING_WIDTH, CONNECTION_LABEL_RING_WIDTH_MIN, CONNECTION_LABEL_RING_WIDTH_MAX, CONNECTION_LABEL_MOVE_FADE_MODES, DEFAULT_CONNECTION_LABEL_MOVE_FADE, DEFAULT_CONNECTION_LABEL_TRUNCATE, DEFAULT_CONNECTION_LABEL_SPRITES, EDGE_GLOW_MODES, DEFAULT_EDGE_GLOW_MODE, DEFAULT_EDGE_GLOW_INTENSITY, clampEdgeGlowIntensity, LIFTED_THING_SHADOW_MODES, DEFAULT_LIFTED_THING_SHADOW } from '../utils/colorUtils.js';

// Global listener for patches, used by middleware to capture changes from actions
let patchListener = null;

/**
 * Custom produce wrapper to capture patches from existing actions.
 * This allows us to "spy" on state changes without refactoring all 3500+ lines of action code.
 */
const produce = (arg1, arg2) => {
  // Overload 1: Curried producer -> produce(recipe) => (state) => newState
  // This is the pattern used by 99% of actions: set(produce(draft => ...))
  if (typeof arg1 === 'function' && typeof arg2 === 'undefined') {
    const recipe = arg1;
    return (state) => {
      const [next, patches, inverse] = produceWithPatches(state, recipe);
      if (patchListener) patchListener(patches, inverse);
      return next;
    }
  }
  // Overload 2: Direct producer -> produce(state, recipe) => newState
  else {
    const [next, patches, inverse] = produceWithPatches(arg1, arg2);
    if (patchListener) patchListener(patches, inverse);
    return next;
  }
};
import { v4 as uuidv4 } from 'uuid';
import { NODE_WIDTH, NODE_HEIGHT, NODE_DEFAULT_COLOR, isExclusivePanelMode, ZOOM_BAR_POSITIONS, DEFAULT_ZOOM_BAR_POSITION } from '../constants.js';
import { getFileStatus, restoreLastSession, clearSession, notifyChanges } from './fileStorage.js';
import { importFromRedstring, PERSISTED_STORE_KEYS, WRITTEN_STORE_KEYS, seedUniverseThing } from '../formats/redstringFormat.js';
import { userDataCounts } from '../formats/userDataCounts.js';
import { mergeUniverses } from '../formats/mergeUniverses.js';
import { isUniverseId, mintUniverseId, homeGraphIdOf } from '../formats/universeIdentity.js';
import { restoreFormulaParts } from '../components/canvas/formats/formula/formulaParts.js';
import { MAX_LAYOUT_SCALE_MULTIPLIER } from '../services/graphLayoutService.js';
import {
  PLACEHOLDER_ID_PREFIX,
  buildGroupsByMemberIdIndex,
  buildChildGroupIdsIndex,
  buildParentGroupIdsIndex,
  collectAncestorGroupIds,
  collectDescendantGroupIds,
} from '../services/groupLayout.js';
import { debugLogSync } from '../utils/debugLogger.js';
import { getDeviceInfo } from '../utils/deviceDetection.js';
import { CANVAS_COLORS } from '../utils/themeColors.js';
import {
  mapOpenDefinitions,
  resolveOwner,
  connectionHome,
  anchorIdFromOpenGroupId,
  openGroupId,
  initialOpenOffset,
  openInPlaceBlock,
  projectGraphView,
  storedIdOf,
  storedGroupIdOf,
  viewIdOf,
} from '../core/openDefinitions.js';
import { rightPanelTabKey } from '../utils/rightPanelTabs.js';
import useHistoryStore from './historyStore.js';
import { generateDescription } from '../utils/actionDescriptions.js';
import {
  isDocumentPatch,
  deriveDomain,
  collapseBatch,
  isNonRecordableType,
  POSITION_TYPES,
} from './historyPolicy.js';
import {
  DEFAULT_ABSTRACTION_DIMENSION,
  THING_PROTOTYPE_ID,
  seededChainFor,
  isSeededChain,
  typeLadderFor,
} from '../wizard/tools/utils/abstractionSpec.js';
import { vlog } from '../utils/verboseLog.js';

/**
 * Default coast length for the trackpad two-finger pan glide, on the same 0..1
 * scale as the touch and mouse glide strengths. Calibrated slightly below the
 * touch midpoint: a trackpad swipe releases with more speed than a finger flick
 * of the same intent, so an even 0.5 overshoots where the user meant to stop.
 */
export const TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT = 0.4;

/**
 * @module graphStore
 * @description Zustand store for all Redstring graph state. Uses Immer for immutable
 * updates and a custom `produce` wrapper that captures patches for the undo/redo history system.
 *
 * **Architecture layers:**
 * - **Prototypes** (`nodePrototypes` Map): Node type definitions — name, color, description, definition graph IDs.
 * - **Graphs** (`graphs` Map): Each graph holds node `instances` (position/scale) and `edgeIds`.
 * - **Edges** (`edges` Map): Edge objects referencing source/destination instance IDs.
 * - **UI state**: Active graph, viewport, panel layout, selection, PieMenu, settings.
 *
 * All mutations use `set(produce(draft => ...))` via Immer. The middleware wrapping
 * intercepts every `set` call to capture patches for history and notify SaveCoordinator.
 */

/**
 * @typedef {Object} NodePrototype
 * @property {string} id - UUID.
 * @property {string} name - Display name.
 * @property {string} [description] - Description text.
 * @property {string} color - Hex color string.
 * @property {string|null} typeNodeId - ID of the prototype that types this one (null = base type).
 * @property {string[]} definitionGraphIds - IDs of graphs that define this prototype's interior.
 * @property {boolean} isSpecificityChainNode - Whether this node participates in a specificity chain.
 * @property {boolean} hasSpecificityChain - Whether this node is the root of a specificity chain.
 * @property {Object|null} agentConfig - Agent configuration, or null if not an agent node.
 * @property {Object} [semanticMetadata] - Wikipedia/Wikidata enrichment metadata.
 * @property {boolean} [autoEnriched] - True if this prototype was auto-enriched from semantic web.
 */

/**
 * @typedef {Object} NodeInstance
 * @property {string} id - UUID.
 * @property {string} prototypeId - ID of the NodePrototype this instance renders.
 * @property {number} x - Canvas x-coordinate.
 * @property {number} y - Canvas y-coordinate.
 * @property {number} [scale=1] - Scale multiplier relative to base node size.
 */

/**
 * @typedef {Object} GraphData
 * @property {string} id - UUID.
 * @property {string} name - Display name.
 * @property {string} [description] - Description text.
 * @property {boolean} directed - Whether edges in this graph are directed.
 * @property {Map<string, NodeInstance>} instances - Node instances keyed by instance ID.
 * @property {Map<string, Object>} groups - Visual groupings of instances, keyed by group ID.
 * @property {string[]} edgeIds - IDs of edges whose source/destination instances are in this graph.
 * @property {string[]} definingNodeIds - Prototype IDs that "own" this graph as a definition.
 * @property {string|null} color - Optional color inherited from the owning prototype.
 */

/**
 * @typedef {Object} EdgeData
 * @property {string} id - UUID.
 * @property {string} sourceInstanceId - ID of the source NodeInstance.
 * @property {string} destinationInstanceId - ID of the destination NodeInstance.
 * @property {string} graphId - ID of the graph this edge belongs to.
 * @property {string|null} typeNodeId - Prototype ID for the edge type (null = base Connection).
 * @property {string} [name] - Optional label for the edge.
 * @property {Object} directionality - `{ arrowsToward: Set<string> }` — node IDs that have an arrow pointing toward them.
 */

/**
 * @typedef {Object} GraphState
 * @property {Map<string, NodePrototype>} nodePrototypes - All node prototype definitions.
 * @property {Map<string, GraphData>} graphs - All graphs keyed by graph ID.
 * @property {Map<string, EdgeData>} edges - All edges keyed by edge ID.
 * @property {Map<string, Object>} edgePrototypes - Edge type prototypes (subtypes of Connection).
 * @property {Set<string>} protectedPrototypeIds - Prototype IDs exempt from orphan cleanup.
 * @property {Map<string, Object>} pendingDeletions - Soft-deleted instances awaiting grace period expiry.
 * @property {string|null} activeGraphId - ID of the graph currently displayed on the canvas.
 * @property {string[]} openGraphIds - Ordered list of graph IDs open as tabs.
 * @property {string|null} activeDefinitionNodeId - Prototype ID whose definition is being viewed.
 * @property {string} typeListMode - Left panel type list state: `'closed'|'node'|'connection'|'component'`.
 * @property {Object[]} rightPanelTabs - Array of tab descriptor objects for the right panel.
 * @property {Set<string>} expandedGraphIds - Graph IDs with their tree item expanded in the panel.
 * @property {Set<string>} savedNodeIds - Prototype IDs pinned to the right panel.
 * @property {Set<string>} savedGraphIds - Graph IDs pinned to the right panel.
 * @property {Object} wizardPlansByConversation - Durable wizard plans keyed by conversation ID.
 * @property {Object} wizardGoalsByConversation - Durable Goal Based mode goals keyed by conversation ID.
 * @property {boolean} isUniverseLoaded - True after a universe file has been successfully loaded.
 * @property {boolean} isUniverseLoading - True while a universe file is being loaded.
 * @property {boolean} hasUniverseFile - True if the app is connected to a `.redstring` file.
 * @property {string|null} universeLoadingError - Error message from the last failed load, or null.
 * @property {string} storageMode - `'local'|'git'|'hybrid'` — determines save targets.
 * @property {Object} gitSettings - Git auto-sync preferences: `{ autoSync, defaultRemote, syncOnSave }`.
 * @property {Object|null} gitConnection - Active Git remote connection config, or null.
 * @property {Object|null} gitSyncEngine - Live GitSyncEngine instance, set by UniverseManager.
 * @property {string} gitSourceOfTruth - `'local'|'git'` — which store is authoritative.
 * @property {string} thingNodeId - Always `'base-thing-prototype'`; the root of the type hierarchy.
 * @property {boolean} leftPanelExpanded - Whether the left panel is open.
 * @property {boolean} rightPanelExpanded - Whether the right panel is open.
 * @property {string} inputMode - `'mouse'|'touch'` — current interaction modality (session-only).
 * @property {boolean} darkMode - Dark theme enabled.
 * @property {'auto'|'blueprint'} canvasColor - Canvas surface color; 'auto' follows darkMode.
 * @property {number} connectionLabelSize - Multiplier for connection label text size.
 * @property {boolean} showConnectionNames - Whether connection labels are visible on the canvas.
 * @property {string} connectionLabelColorMode - `'light'|'connection'|'theme'` — what decides a connection label's fill/halo pair: always the light half, the connection's own color, or the app theme.
 * @property {boolean} connectionLabelOuterRing - Whether a connection label wears an outermost ring in the connection's own color.
 * @property {number} connectionLabelRingWidth - How much wider that ring is than the label's halo, as a multiplier.
 * @property {string} connectionLabelMoveFade - `'off'|'large'|'always'` — when connection labels fade out for the duration of a hand-driven pan or zoom, which is the largest saving available on one. `'large'` gates it on how many are on screen.
 * @property {boolean} connectionLabelTruncate - Whether a connection label longer than the connection it names is cut to fit and ellipsed, rather than overhanging into the nodes at either end.
 * @property {boolean} connectionLabelSprites - Whether connection labels are drawn as pre-rasterised bitmaps rather than live stroked <text>. On costs a little crispness between zoom buckets and buys most of the per-frame label cost back.
 * @property {number} edgeGlowIntensity - Multiplier on how strongly those flares read: their size and opacity together, over whatever appearance `edgeGlowMode` picked.
 * @property {string} edgeGlowMode - `'off'|'fast'|'fancy'|'adaptive'` — how the flares that ride the viewport border pointing at off-screen Things are drawn. `'adaptive'` picks between the other two by how many Things the open web holds.
 * @property {string} liftedThingShadow - `'off'|'fast'|'fancy'` — the shadow under a Thing lifted by a drag: none, stacked low-alpha rects, or a blurred drop-shadow filter.
 * @property {boolean} showZoomBar - Whether the canvas zoom bar is shown. Until it is chosen on this device: off on phones and tablets, on elsewhere.
 * @property {string} zoomBarPosition - `'bottom'|'left'|'right'` (default `'right'`) — where the zoom bar sits: horizontal above the TypeList, or vertical down one side under that side's panel toggle.
 * @property {boolean} showHoverPreview - Whether hovering a node shows a preview card.
 * @property {boolean} hoverPreviewZoomOnly - When true, the hover preview only appears while zoomed out (small on-canvas text); when false it appears at any zoom.
 * @property {number} hoverPreviewSize - Scale multiplier for hover preview cards.
 * @property {boolean} showNodeControlPanel - Whether the single-node control panel is visible.
 * @property {boolean} showMultipleNodesControlPanel - Whether the multi-node control panel is visible.
 * @property {boolean} showConnectionControlPanel - Whether the connection control panel is visible.
 * @property {boolean} showGroupControlPanel - Whether the group control panel is visible.
 * @property {boolean} showEquationControlPanel - Whether the equation (format) control panel is visible.
 * @property {boolean} showAbstractionControlPanel - Whether the abstraction chain control panel is visible.
 * @property {Object} gridSettings - `{ mode: 'off'|'move'|'always', size: number, snapMode: 'if-enabled'|'always'|'never', appearance: 'lattice'|'dot' }`.
 * @property {Object} dragZoomSettings - `{ enabled: boolean, zoomAmount: number }`.
 * @property {boolean} focusOnSelectEnabled - Whether selecting a single Thing frames it in view.
 * @property {boolean} focusOnSelectConnectionsEnabled - Whether selecting a connection frames its menu in view.
 * @property {boolean} focusOnSelectGroupsEnabled - Whether selecting a Thing-group or equation frames it in view.
 * @property {number} focusOnSelectZoomAmount - Framing tightness for focus-on-select, in range [0.5, 1.5]; 1.0 is the tuned default.
 * @property {Object} autoLayoutSettings - Force-directed layout parameters.
 * @property {Object} forceTunerSettings - Advanced force tuner parameters (mirrors autoLayoutSettings structure).
 * @property {Object} textSettings - `{ fontSize, lineSpacing, nodeScale, connectionWidth, plusSignScale, pieMenuScale, groupTitleScale, groupTitleGrow, groupTitleGrowMax }`.
 * @property {Object} keyboardSettings - `{ zoomSensitivity, panSensitivity }` in range [0, 1].
 * @property {Object} mouseSettings - Mouse interaction flags: `{ middleMouseZoomEnabled, nodeDragEdgePanEnabled, connectionDrawEdgePanEnabled, marqueeEdgePanEnabled, glideEnabled, glideStrength, nodeLiftDelay }`.
 * @property {Object} touchSettings - Touch/trackpad settings: `{ zoomSensitivity, panSensitivity, glideEnabled, glideStrength, trackpadZoomSensitivity, trackpadPanSensitivity, pinchGlideEnabled, pinchGlideStrength, trackpadZoomGlideEnabled, trackpadZoomGlideStrength, trackpadPanGlideEnabled, trackpadPanGlideStrength }`.
 * @property {Object} gamepadSettings - Game controller settings: `{ scheme, crosshairScale,
 *   zoomSensitivity, panSensitivity, panelResizeSensitivity,
 *   menuRepeatSensitivity, stickDeadzone, panelResizeBinding }`.
 * @property {'mouse'|'touch'|'gamepad'} inputMode - Active input modality. Session-only.
 */

// Enable Immer plugins
enableMapSet();
enablePatches();

// Small helpers so every connection-view preference is restored the same way.
// These run once at module init, before any component mounts, so the canvas
// draws in the saved routing on the very first frame rather than flashing
// 'straight' and correcting.
const readStoredString = (key, allowed, fallback) => {
  try {
    const saved = localStorage.getItem(key);
    return allowed.includes(saved) ? saved : fallback;
  } catch (_) {
    return fallback;
  }
};

const readStoredNumber = (key, min, max, fallback) => {
  try {
    const saved = localStorage.getItem(key);
    if (saved === null) return fallback;
    const value = parseFloat(saved);
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  } catch (_) {
    return fallback;
  }
};

/**
 * The controller's numeric tunings: storage key, valid range, and default.
 *
 * Stated once, and read from BOTH ends — the initial-state block below reads it
 * to load, `setGamepadTuning` reads it to validate. A range written out twice
 * is a range that eventually disagrees with itself, and the failure mode is
 * quiet: a value that saves but won't load, or loads but can't be set back.
 *
 * The four sensitivities sit on the same 0.1–1.0 scale as the Touch, Trackpad
 * and Mouse sections, where 0.5 is neutral and the consuming code doubles it.
 * `stickDeadzone` deliberately does not: it is a physical measurement of the
 * stick's dead region, not a preference about response, so it is stated in the
 * same units the hardware reports.
 */
const GAMEPAD_TUNING = {
  crosshairScale: { key: 'redstring_gamepad_crosshair_scale', min: 0.5, max: 2.5, fallback: 1.0 },
  zoomSensitivity: { key: 'redstring_gamepad_zoom_sensitivity', min: 0.1, max: 1.0, fallback: 0.5 },
  panSensitivity: { key: 'redstring_gamepad_pan_sensitivity', min: 0.1, max: 1.0, fallback: 0.5 },
  panelResizeSensitivity: { key: 'redstring_gamepad_panel_resize', min: 0.1, max: 1.0, fallback: 0.5 },
  menuRepeatSensitivity: { key: 'redstring_gamepad_menu_repeat', min: 0.1, max: 1.0, fallback: 0.5 },
  stickDeadzone: { key: 'redstring_gamepad_stick_deadzone', min: 0.02, max: 0.45, fallback: 0.18 },
};

/**
 * Whether only one panel may be open at a time — see the PANEL LAYOUT section
 * for why controller mode counts alongside a narrow window.
 *
 * @param {{ inputMode?: string }} state
 */
const panelsAreExclusive = (state) => (
  state?.inputMode === 'gamepad' || isExclusivePanelMode()
);

/** Every gamepad tuning, loaded from storage through its own spec. */
const readGamepadTuning = () => Object.fromEntries(
  Object.entries(GAMEPAD_TUNING).map(([name, spec]) => (
    [name, readStoredNumber(spec.key, spec.min, spec.max, spec.fallback)]
  ))
);

const readStoredBool = (key, fallback) => {
  try {
    const saved = localStorage.getItem(key);
    return saved === null ? fallback : saved === 'true';
  } catch (_) {
    return fallback;
  }
};

const getDefaultAutoLayoutSettings = () => ({
  defaultSpacing: 15,
  nodeClearance: 20,
  // Connection-view preferences. These are user choices about how the canvas
  // looks, so they outlive the session — previously only lombardiCurvature and
  // multiConnectionCurve were restored, and everything else reset to its
  // default on every reload.
  enableAutoRouting: readStoredBool('redstring_enable_auto_routing', true),
  showConnectionLabels: true,
  routingStyle: readStoredString(
    'redstring_routing_style',
    ['straight', 'manhattan', 'clean', 'lombardi'],
    'straight'
  ),
  manhattanBends: readStoredString('redstring_manhattan_bends', ['auto', 'one', 'two'], 'auto'),
  cleanLaneSpacing: readStoredNumber('redstring_clean_lane_spacing', 100, 400, 200),
  // Multiplier on the tangent-chord angle every Lombardi arc gets. 1.0 draws the
  // arc the perfect-angular-resolution solve actually asks for; below that the
  // arcs flatten toward straight lines, above that they bow harder than the
  // tangents demand. Clamped in the setter; the routing clamps the resulting
  // angle again so no multiplier can produce a lasso.
  lombardiCurvature: (() => {
    try {
      const saved = localStorage.getItem('redstring_lombardi_curvature');
      return saved === null ? 1.0 : parseFloat(saved);
    } catch (_) {
      return 1.0;
    }
  })(),
  // How much parallel (multi) connections bow out. Multiplier on the app-level
  // base curve spacing (200px — the old "2x" look baked in as the 1.0 baseline).
  // Default 1.0. localStorage key bumped to _v2 so stale values saved against the
  // old 100px baseline don't carry over. Persisted in the setter below.
  multiConnectionCurve: (() => {
    try {
      const saved = localStorage.getItem('redstring_multi_connection_curve_v2');
      return saved === null ? 1.0 : parseFloat(saved);
    } catch (_) {
      return 1.0;
    }
  })(),
  layoutScale: 'balanced',
  layoutScaleMultiplier: 1.0,
  layoutIterations: 'balanced',
  // 'best' lays the graph out several ways and keeps the one that draws most
  // cleanly (graphLayoutService bestLayout) — so straight-routed graphs get the
  // tree / ring / chain / star constructions where they fit, and the force
  // solver where they don't.
  groupLayoutAlgorithm: 'best',
  // When the routing style is manhattan / clean / lombardi, run the shape-aware
  // pattern dispatcher instead of the plain force solver — those styles want
  // layouts built for them (see orthogonalLayout.js and lombardiLayout.js).
  routingDrivesAlgorithm: true,
  // 'force'  — annealing spring embedder (default; the only path supporting
  //            groups, incremental refinement and the force tuner)
  // 'stress' — multilevel coarsening + stress majorization: a descent method
  //            with a real convergence test, and measurably faster
  solver: 'force',
  showClusterHulls: false // Debug visualization for connectivity clusters
});

const getDefaultForceTunerSettings = () => ({
  layoutScale: 'balanced',
  layoutScaleMultiplier: 1.0,
  layoutIterations: 'balanced',
  // Individual force parameters
  repulsionStrength: 2200,
  attractionStrength: 0.05,
  linkDistance: 400,
  minLinkDistance: 280,
  centerStrength: 0.015,
  collisionRadius: 90,
  edgeAvoidance: 0.95,
  alphaDecay: 0.008,
  velocityDecay: 0.85
});

const VALID_LAYOUT_SCALE_PRESETS = ['compact', 'balanced', 'spacious'];
const VALID_LAYOUT_ITERATION_PRESETS = ['fast', 'balanced', 'deep'];

// String similarity calculation using Levenshtein distance
const calculateStringSimilarity = (str1, str2) => {
  if (!str1 || !str2) return 0;

  const s1 = str1.toLowerCase().trim();
  const s2 = str2.toLowerCase().trim();

  if (s1 === s2) return 1.0;

  const len1 = s1.length;
  const len2 = s2.length;

  if (len1 === 0 || len2 === 0) return 0;

  // Create matrix
  const matrix = Array(len1 + 1).fill().map(() => Array(len2 + 1).fill(0));

  // Initialize first row and column
  for (let i = 0; i <= len1; i++) matrix[i][0] = i;
  for (let j = 0; j <= len2; j++) matrix[0][j] = j;

  // Fill the matrix
  for (let i = 1; i <= len1; i++) {
    for (let j = 1; j <= len2; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,     // deletion
        matrix[i][j - 1] + 1,     // insertion
        matrix[i - 1][j - 1] + cost // substitution
      );
    }
  }

  const distance = matrix[len1][len2];
  const maxLength = Math.max(len1, len2);
  return 1 - (distance / maxLength);
};

/**
 * Transcribe a prototype's type into its abstraction chain, so the claim the type
 * already makes is visible on the axis that shows is-a.
 *
 * `typeNodeId` and the carousel say the same thing — "Bakery is a Company" — but only
 * the type field was ever written, leaving the user to re-state it by hand as a rung.
 * This writes [self, type, Thing] at creation, and `setNodeType` keeps it current.
 *
 * Never overwrites: a chain that already exists belongs to whoever wrote it. Callers
 * pass a draft prototype, so this runs inside their existing produce().
 */
/**
 * Turn a node's default-axis ladder into the one the carousel shows before editing it.
 *
 * A seeded chain stores one rung of type ([self, type, Thing]) while the carousel shows
 * the whole ladder the linked types make (typeLadderFor). An edit relative to a rung
 * that only exists in the walked ladder (Add Above "Mammal" on Garfield's carousel)
 * would find nothing to anchor to, so the walked ladder is written first. That makes
 * the chain hand-authored from here on, which is exactly what an edit makes it.
 *
 * Runs inside the caller's produce(); returns the (possibly new) chain array.
 */
const materializeTypeLadder = (draft, node, dimension) => {
  const chains = node.abstractionChains || (node.abstractionChains = {});
  const stored = chains[dimension];
  if (dimension !== DEFAULT_ABSTRACTION_DIMENSION) return stored;
  if (stored && stored.length > 0 && !isSeededChain(node, stored)) return stored;
  const walked = typeLadderFor(node.id, (id) => draft.nodePrototypes.get(id));
  if (walked) chains[dimension] = walked;
  return chains[dimension];
};

/**
 * Gives the universe in an Immer draft its universe Thing, when it has an id,
 * webs and no Thing yet. Built on a plain copy (seedUniverseThing works on
 * plain state, in the shape the file reads back) and set into the draft.
 */
const seedUniverseThingInDraft = (draft) => {
  if (!isUniverseId(draft.universeId)) return;
  if (draft.universeThingId && draft.nodePrototypes.has(draft.universeThingId)) return;
  const plain = {
    universeId: draft.universeId,
    graphs: new Map(current(draft.graphs)),
    nodePrototypes: new Map(current(draft.nodePrototypes)),
    edges: draft.edges instanceof Map ? new Map(current(draft.edges)) : new Map(),
    openGraphIds: [...(draft.openGraphIds || [])],
    savedNodeIds: new Set()
  };
  try {
    if (!seedUniverseThing(plain)) return;
  } catch (e) {
    console.warn('[graphStore] Could not make the universe Thing:', e);
    return;
  }
  const thing = plain.nodePrototypes.get(plain.universeThingId);
  const homeId = thing?.definitionGraphIds?.[0];
  if (!thing || !homeId || !plain.graphs.has(homeId)) return;
  draft.nodePrototypes.set(thing.id, thing);
  const home = plain.graphs.get(homeId);
  // As the store holds every web (sanitizeStoreStateReferences).
  draft.graphs.set(homeId, Array.isArray(home.edgeIds) ? home : { ...home, edgeIds: [] });
  draft.universeThingId = thing.id;
};

const seedTypeRung = (draft, prototypeId) => {
  const prototype = draft.nodePrototypes.get(prototypeId);
  if (!prototype) return;
  // The Orbit catalog materializes through upsertProtectedPrototype in a startup loop;
  // seeding an entire remote index is noise nobody asked for.
  if (prototype.isOrbitCatalog) return;
  const chain = seededChainFor(prototypeId, prototype.typeNodeId);
  if (!chain) return;   // the two roots
  if (!prototype.abstractionChains) prototype.abstractionChains = {};
  if (prototype.abstractionChains[DEFAULT_ABSTRACTION_DIMENSION]) return;
  prototype.abstractionChains[DEFAULT_ABSTRACTION_DIMENSION] = chain;
};

/**
 * Places a web immediately to the RIGHT of the one you are currently in.
 *
 * Every "open this web" path funnels through here — the pie menu's Expand, the
 * panel's expand button, a search result, a freshly created definition — so
 * they all obey one rule: opening a web is a step sideways from where you
 * stand, never a jump to the front of the strip. A web that is already open
 * MOVES to that slot rather than being duplicated or left where it was, which
 * is what makes the strip read as the trail you actually walked instead of a
 * most-recently-touched stack that reshuffles under you.
 *
 * Call BEFORE writing `draft.activeGraphId`: the anchor is the web being left,
 * not the one being entered.
 *
 * @param {Object} draft - Immer draft of the store.
 * @param {string} graphId - Web to place.
 */
const placeTabAfterActive = (draft, graphId) => {
  const from = draft.openGraphIds.indexOf(graphId);
  // Already the active web AND already in the strip: it is by definition where
  // it belongs, and removing it would strand the anchor we measure from. The
  // two halves are separate conditions because `activeGraphId` can name a web
  // that is not open — recovery paths and tests both set it that way — and such
  // a web still has to be inserted.
  if (draft.activeGraphId === graphId && from > -1) return;
  if (from > -1) draft.openGraphIds.splice(from, 1);
  // No active web (or it isn't open): indexOf gives -1, so this lands at 0 —
  // the front, which is the only sensible "after nothing".
  const anchor = draft.openGraphIds.indexOf(draft.activeGraphId);
  draft.openGraphIds.splice(anchor + 1, 0, graphId);
};

const _createAndAssignGraphDefinition = (draft, prototypeId) => {
  const prototype = draft.nodePrototypes.get(prototypeId);
  if (!prototype) {
    console.error(`[Store Helper] Node prototype with ID ${prototypeId} not found.`);
    return null;
  }

  const newGraphId = uuidv4();
  const newGraphName = prototype.name || 'New Thing';

  const newGraphData = {
    id: newGraphId,
    name: newGraphName,
    description: '',
    picture: null,
    color: prototype.color || NODE_DEFAULT_COLOR,
    directed: true,
    instances: new Map(), // Initialize with empty instances map
    groups: new Map(), // Map of groupId to group data
    edgeIds: [],
    definingNodeIds: [prototypeId], // This is the ID of the prototype
  };
  draft.graphs.set(newGraphId, newGraphData);

  if (!Array.isArray(prototype.definitionGraphIds)) {
    prototype.definitionGraphIds = [];
  }
  prototype.definitionGraphIds.push(newGraphId);

  return newGraphId;
};

/**
 * Mirrors a prototype's identity (name/color) onto every node-group linked to it.
 *
 * A node-group is the same Thing as its linked prototype from the user's point of view:
 * whichever surface the edit came from — the group's title on canvas, the node's panel,
 * a pie-menu color swatch — every other surface must show the result. Group records keep
 * their own `name`/`color` fields (they predate the link and are what gets serialized), so
 * they're kept in lockstep rather than dropped.
 *
 * @param {Object} draft - Immer draft of the store state.
 * @param {string} prototypeId - Prototype whose identity is authoritative.
 * @param {Object} prototype - The (already-updated) prototype draft.
 * @param {string} [skipGroupId] - Group that originated the edit and is already correct.
 */
const syncNodeGroupsToPrototype = (draft, prototypeId, prototype, skipGroupId = null) => {
  draft.graphs.forEach((graph) => {
    graph.groups?.forEach((group, groupId) => {
      if (groupId === skipGroupId) return;
      if (group.linkedNodePrototypeId !== prototypeId) return;
      if (prototype.name !== undefined && group.name !== prototype.name) {
        group.name = prototype.name;
      }
      if (prototype.color !== undefined && group.color !== prototype.color) {
        group.color = prototype.color;
      }
    });
  });
};

/**
 * Helper function to normalize edge directionality to ensure arrowsToward is always a Set
 */
const normalizeEdgeDirectionality = (directionality) => {
  if (!directionality || typeof directionality !== 'object') {
    return { arrowsToward: new Set() };
  }

  if (!directionality.arrowsToward) {
    return { arrowsToward: new Set() };
  }

  if (directionality.arrowsToward instanceof Set) {
    return directionality;
  }

  if (Array.isArray(directionality.arrowsToward)) {
    return { arrowsToward: new Set(directionality.arrowsToward) };
  }

  return { arrowsToward: new Set() };
};

/**
 * Copies a set of instances (and any edges fully internal to that set) from one graph
 * into another, generating fresh instance/edge IDs and offsetting positions. Shared by
 * the node-group ⇄ definition-graph sync actions (`updateDefinitionFromNodeGroup`,
 * `refreshNodeGroupFromDefinition`) so both directions remap edges identically.
 *
 * Edges with only one endpoint in `sourceInstanceIds` (i.e. connecting to something
 * outside the copied set) cannot be represented in the target graph and are dropped;
 * `droppedCrossEdgeCount` reports how many so callers can warn the user.
 *
 * @param {Object} draft - Immer draft (for reading/writing draft.edges).
 * @param {Object} params
 * @param {Object} params.sourceGraph - Graph to copy from.
 * @param {Iterable<string>} [params.sourceInstanceIds] - Instance IDs to copy (defaults to all of sourceGraph.instances).
 * @param {Object} params.targetGraph - Graph to copy into (must have `instances` Map and `edgeIds` array).
 * @param {number} [params.offsetX=0] - X offset applied to copied instance positions.
 * @param {number} [params.offsetY=0] - Y offset applied to copied instance positions.
 * @returns {{ instanceIdMap: Map<string,string>, newInstanceIds: string[], droppedCrossEdgeCount: number }}
 */
/**
 * Heal a store state that came from outside the running store, MUTATING it in
 * place: normalize edge directionality, drop UI references to entities that
 * aren't there, and recover a usable activeGraphId.
 *
 * Shared by `loadUniverseFromFile` (a file just parsed off disk) and
 * `mergeUniverseState` (two states just folded together). Both produce the same
 * hazard — references that no longer resolve — and both used to need the same
 * repairs, so they are stated once here rather than drifting apart.
 *
 * @param {Object} storeState - Deserialized store state. Mutated.
 */
const sanitizeStoreStateReferences = (storeState) => {
  // Normalize all edge directionality to ensure arrowsToward is always a Set.
  // An edge already in the live store is frozen (immer), as a merge's base
  // edges are: the entry is replaced, never written into.
  if (storeState.edges) {
    for (const [edgeId, edgeData] of storeState.edges.entries()) {
      let directionality;
      try {
        directionality = normalizeEdgeDirectionality(edgeData.directionality);
      } catch (error) {
        console.warn(`[graphStore] Error normalizing edge ${edgeId} directionality:`, error);
        directionality = { arrowsToward: new Set() };
      }
      if (directionality !== edgeData.directionality) storeState.edges.set(edgeId, { ...edgeData, directionality });
    }
  }

  // A web with no connections reads back from the file with no edgeIds at all,
  // and store actions push onto it (a formula written into an empty web of a
  // reopened universe threw). Copy-on-write, as above: the Map and its webs
  // can be the live store's own.
  if (storeState.graphs instanceof Map) {
    let graphs = null;
    for (const [graphId, graph] of storeState.graphs) {
      if (graph && !Array.isArray(graph.edgeIds)) {
        graphs = graphs || new Map(storeState.graphs);
        graphs.set(graphId, { ...graph, edgeIds: [] });
      }
    }
    if (graphs) storeState.graphs = graphs;
  }

  // Sanitize UI references: drop node tabs pointing to non-existent prototypes
  if (Array.isArray(storeState.rightPanelTabs)) {
    try {
      const tabs = storeState.rightPanelTabs.filter(tab => {
        if (tab?.type === 'graph') return !!storeState.graphs?.has?.(tab.graphId);
        if (!tab || tab.type !== 'node') return true; // keep non-node tabs (e.g., home)
        return storeState.nodePrototypes?.has?.(tab.nodeId);
      });
      // Ensure a home tab exists and is active if none active
      if (tabs.length === 0 || tabs[0]?.type !== 'home') {
        tabs.unshift({ type: 'home', isActive: true });
      }
      if (!tabs.some(t => t && t.isActive)) {
        tabs[0].isActive = true;
      }
      storeState.rightPanelTabs = tabs;
    } catch (e) {
      console.warn('[graphStore] Failed to sanitize rightPanelTabs:', e);
      storeState.rightPanelTabs = [{ type: 'home', isActive: true }];
    }
  }

  // Sanitize saved sets to remove references to missing prototypes
  try {
    if (storeState.savedNodeIds instanceof Set) {
      storeState.savedNodeIds = new Set(Array.from(storeState.savedNodeIds).filter(id => storeState.nodePrototypes?.has?.(id)));
    }
    if (storeState.savedGraphIds instanceof Set) {
      storeState.savedGraphIds = new Set(Array.from(storeState.savedGraphIds).filter(id => storeState.nodePrototypes?.has?.(id)));
    }
  } catch (e) {
    console.warn('[graphStore] Failed to sanitize saved sets:', e);
  }

  // Sanitize and recover activeGraphId / openGraphIds:
  //   - drop dangling references to graphs that don't exist
  //   - drop duplicate entries (a duplicate tab renders two React children
  //     with the same key, which breaks reconciliation). Every store write
  //     site guards against this, but a file written by an older build can
  //     carry duplicates forever unless load heals them.
  //   - if activeGraphId is missing/dangling but valid open or saved graphs
  //     remain, pick one so the canvas doesn't render the empty state
  //     (the "loaded but unlinked" pattern)
  try {
    const graphsMap = storeState.graphs;
    const graphExists = (id) => !!(id && graphsMap && (graphsMap instanceof Map ? graphsMap.has(id) : graphsMap[id]));

    if (Array.isArray(storeState.openGraphIds)) {
      const deduped = [...new Set(storeState.openGraphIds)];
      if (deduped.length !== storeState.openGraphIds.length) {
        console.warn(`[graphStore] openGraphIds contained ${storeState.openGraphIds.length - deduped.length} duplicate entr(ies) — deduplicated.`);
      }
      storeState.openGraphIds = deduped.filter(graphExists);
    } else {
      storeState.openGraphIds = [];
    }

    if (!graphExists(storeState.activeGraphId)) {
      const firstOpen = storeState.openGraphIds[0];
      if (firstOpen) {
        storeState.activeGraphId = firstOpen;
      } else if (graphsMap) {
        const firstGraphId = graphsMap instanceof Map
          ? graphsMap.keys().next().value
          : Object.keys(graphsMap)[0];
        if (firstGraphId) {
          storeState.activeGraphId = firstGraphId;
          if (!storeState.openGraphIds.includes(firstGraphId)) {
            storeState.openGraphIds = [firstGraphId, ...storeState.openGraphIds];
          }
          console.log(`[graphStore] activeGraphId was null/dangling — recovered to ${firstGraphId}`);
        } else {
          storeState.activeGraphId = null;
        }
      } else {
        storeState.activeGraphId = null;
      }
    }
  } catch (e) {
    console.warn('[graphStore] Failed to recover activeGraphId:', e);
  }
};

const copySubgraphInto = (draft, { sourceGraph, sourceInstanceIds, targetGraph, offsetX = 0, offsetY = 0 }) => {
  const instanceIdMap = new Map();
  const newInstanceIds = [];
  const idsToCopy = sourceInstanceIds ? Array.from(sourceInstanceIds) : Array.from(sourceGraph.instances.keys());

  for (const srcId of idsToCopy) {
    const srcInst = sourceGraph.instances.get(srcId);
    if (!srcInst) continue;
    const newId = uuidv4();
    instanceIdMap.set(srcId, newId);
    newInstanceIds.push(newId);
    targetGraph.instances.set(newId, {
      id: newId,
      prototypeId: srcInst.prototypeId,
      x: (srcInst.x ?? 0) + offsetX,
      y: (srcInst.y ?? 0) + offsetY,
      scale: srcInst.scale ?? 1,
      // How this one is written (a formula's q₁ for Electric Charge): the copy is written so too.
      ...(srcInst.labels ? { labels: { ...srcInst.labels } } : {})
    });
  }

  if (!targetGraph.edgeIds) targetGraph.edgeIds = [];
  let droppedCrossEdgeCount = 0;

  for (const edgeId of (sourceGraph.edgeIds || [])) {
    const edge = draft.edges.get(edgeId);
    if (!edge) continue;

    const newSourceId = instanceIdMap.get(edge.sourceId);
    const newDestId = instanceIdMap.get(edge.destinationId);
    if (!newSourceId || !newDestId) {
      if (instanceIdMap.has(edge.sourceId) || instanceIdMap.has(edge.destinationId)) {
        droppedCrossEdgeCount++;
      }
      continue;
    }

    const newEdgeId = uuidv4();
    const normalized = normalizeEdgeDirectionality(edge.directionality);
    const newArrowsToward = new Set(normalized.arrowsToward || []);
    if (newArrowsToward.has(edge.sourceId)) {
      newArrowsToward.delete(edge.sourceId);
      newArrowsToward.add(newSourceId);
    }
    if (newArrowsToward.has(edge.destinationId)) {
      newArrowsToward.delete(edge.destinationId);
      newArrowsToward.add(newDestId);
    }

    const newEdgeData = {
      ...edge,
      id: newEdgeId,
      sourceId: newSourceId,
      destinationId: newDestId,
      directionality: { ...normalized, arrowsToward: newArrowsToward }
    };
    if (Array.isArray(edge.definitionNodeIds)) {
      newEdgeData.definitionNodeIds = [...edge.definitionNodeIds];
    }

    draft.edges.set(newEdgeId, newEdgeData);
    targetGraph.edgeIds.push(newEdgeId);
  }

  return { instanceIdMap, newInstanceIds, droppedCrossEdgeCount };
};

// ─── Open definitions: routing writes to the graph an instance lives in ──────
//
// The canvas addresses everything through the graph being viewed. With a
// definition open in place (src/core/openDefinitions.js), some of the instances it
// shows live in that definition instead, drawn at an offset. These helpers let the
// instance actions take the view's graph id and still write to the right graph,
// in the right coordinates.
//
// A definition open in more than one box shows its instances, connections and
// groups under view ids in the repeats (`box/node`). Actions take view ids and
// write stored ones: an owner carries the stored `instanceId`, and storedIdOf /
// storedGroupIdOf read one off any other id. Nothing saved holds a view id.

// Rebuilt whenever graphs or prototypes change; one walk per view per state.
const openMapCache = { graphs: null, nodePrototypes: null, byView: new Map() };
const openMapFor = (state, viewGraphId) => {
  if (openMapCache.graphs !== state.graphs || openMapCache.nodePrototypes !== state.nodePrototypes) {
    openMapCache.graphs = state.graphs;
    openMapCache.nodePrototypes = state.nodePrototypes;
    openMapCache.byView = new Map();
  }
  let map = openMapCache.byView.get(viewGraphId);
  if (!map) {
    map = mapOpenDefinitions(state.graphs, state.nodePrototypes, viewGraphId);
    openMapCache.byView.set(viewGraphId, map);
  }
  return map;
};

/**
 * The owner of an instance addressed (by view id) through `viewGraphId` when it
 * lives inside an open definition, with its stored `instanceId`. Null for the view
 * graph's own instances and for unknown ids, so callers fall through to their
 * ordinary path.
 */
const openOwnerOf = (state, viewGraphId, instanceId) => {
  if (state.graphs.get(viewGraphId)?.instances?.has(instanceId)) return null;
  const owner = resolveOwner(state.graphs, state.nodePrototypes, viewGraphId, instanceId, openMapFor(state, viewGraphId));
  return owner && owner.graphId !== viewGraphId ? owner : null;
};

/**
 * The graph a group addressed through `viewGraphId` is stored in. The view also
 * draws the groups inside its open definitions, so a group picked on the canvas
 * may live in one of those. Falls back to the view graph, so an unknown group
 * still takes its caller's ordinary not-found path.
 */
const groupHomeGraphId = (state, viewGraphId, groupId) => {
  const storedId = storedGroupIdOf(groupId);
  if (!groupId || state.graphs.get(viewGraphId)?.groups?.has(storedId)) return viewGraphId;
  for (const box of openMapFor(state, viewGraphId).boxes.values()) {
    if (state.graphs.get(box.defGraphId)?.groups?.has(storedId)) return box.defGraphId;
  }
  return viewGraphId;
};

/**
 * The open box a group addressed through `viewGraphId` is drawn inside, or null
 * for the view graph's own groups. A group in a repeated box goes by that box's
 * view id, so the box whose scope it carries is the one.
 */
const groupBoxOf = (state, viewGraphId, groupId) => {
  if (!groupId || anchorIdFromOpenGroupId(groupId)) return null;
  const storedId = storedGroupIdOf(groupId);
  if (state.graphs.get(viewGraphId)?.groups?.has(storedId)) return null;
  for (const box of openMapFor(state, viewGraphId).boxes.values()) {
    if (viewIdOf(box.scope, storedId) === groupId && state.graphs.get(box.defGraphId)?.groups?.has(storedId)) return box;
  }
  return null;
};

/**
 * Runs an instance recipe written for view coordinates against an instance stored
 * in its definition's coordinates. Positions the recipe leaves alone come back
 * exactly as they were, so no rounding creeps into the definition.
 */
const applyInViewCoordinates = (instance, offset, recipe) => {
  const ox = offset?.x ?? 0;
  const oy = offset?.y ?? 0;
  const x0 = instance.x;
  const y0 = instance.y;
  const shownX = (x0 ?? 0) + ox;
  const shownY = (y0 ?? 0) + oy;
  instance.x = shownX;
  instance.y = shownY;
  recipe(instance);
  instance.x = instance.x === shownX ? x0 : instance.x - ox;
  instance.y = instance.y === shownY ? y0 : instance.y - oy;
};

/**
 * Sets an open box's placement from where its definition's origin should land in
 * the view. `openDefinition.offset` is relative to the graph the anchor lives in,
 * so a box nested in another box subtracts the outer box's offset.
 */
const setOpenBoxOrigin = (draft, map, anchorId, viewOrigin) => {
  const box = map.boxes.get(anchorId);
  if (!box) return;
  const anchor = draft.graphs.get(box.ownerGraphId)?.instances?.get(box.instanceId);
  if (!anchor?.openDefinition) return;
  const outer = map.owners.get(anchorId)?.offset || { x: 0, y: 0 };
  anchor.openDefinition.offset = { x: viewOrigin.x - outer.x, y: viewOrigin.y - outer.y };
};

/**
 * Applies the part of a batch of view-coordinate position updates that lands
 * inside open definitions, and returns the rest for the view graph itself.
 *
 * A box whose every instance moved (the box was dragged, or a group around it was)
 * moves as a whole: only its placement changes, so the definition's arrangement,
 * and every other place it is shown, stays put. Anything else inside a box moves
 * within the definition. `parkedAnchors`: the batch only parks anchors under
 * their titles (anchorFlush.js), so no box moves as a whole: a box holding
 * nothing but another box's anchor would otherwise read as dragged, move its
 * title, and be parked and moved again every frame.
 */
const applyOpenDefinitionMoves = (draft, map, updates, parkedAnchors = false) => {
  const handled = new Set();
  const byId = new Map();
  updates.forEach(update => byId.set(update.instanceId, update));

  // An empty box has nothing inside to move it: the drag carries its origin
  // (a placeholder id). Set after the boxes moved whole below, so one inside a
  // box that moved rides with it instead of moving again on top.
  const emptyBoxMoves = [];
  updates.forEach(({ instanceId, x, y }) => {
    if (typeof instanceId !== 'string' || !instanceId.startsWith(PLACEHOLDER_ID_PREFIX)) return;
    const anchorId = anchorIdFromOpenGroupId(instanceId.slice(PLACEHOLDER_ID_PREFIX.length));
    if (anchorId && map.boxes.has(anchorId)) {
      emptyBoxMoves.push({ anchorId, x, y });
      handled.add(instanceId);
    }
  });

  const subtrees = new Map();
  map.owners.forEach((owner, instanceId) => {
    owner.path.forEach(step => {
      if (!subtrees.has(step.anchorId)) subtrees.set(step.anchorId, []);
      subtrees.get(step.anchorId).push(instanceId);
    });
  });
  const outermostFirst = Array.from(map.boxes.values()).sort((a, b) => a.path.length - b.path.length);
  const movedWhole = new Set();
  for (const box of parkedAnchors ? [] : outermostFirst) {
    const inside = subtrees.get(box.anchorId) || [];
    if (inside.length === 0 || !inside.every(id => byId.has(id) && !handled.has(id))) continue;
    const first = inside[0];
    const owner = map.owners.get(first);
    const stored = draft.graphs.get(owner.graphId)?.instances?.get(owner.instanceId);
    if (!stored) continue;
    const dx = byId.get(first).x - ((stored.x ?? 0) + owner.offset.x);
    const dy = byId.get(first).y - ((stored.y ?? 0) + owner.offset.y);
    setOpenBoxOrigin(draft, map, box.anchorId, { x: box.offset.x + dx, y: box.offset.y + dy });
    inside.forEach(id => handled.add(id));
    movedWhole.add(box.anchorId);
  }
  emptyBoxMoves.forEach(({ anchorId, x, y }) => {
    if (map.boxes.get(anchorId).path.some(step => movedWhole.has(step.anchorId))) return;
    setOpenBoxOrigin(draft, map, anchorId, { x, y });
  });

  const rest = [];
  updates.forEach(update => {
    if (handled.has(update.instanceId)) return;
    const owner = map.owners.get(update.instanceId);
    if (!owner) { rest.push(update); return; }
    const stored = draft.graphs.get(owner.graphId)?.instances?.get(owner.instanceId);
    if (stored) {
      stored.x = update.x - owner.offset.x;
      stored.y = update.y - owner.offset.y;
    }
  });
  return rest;
};

/**
 * The instance at the far end of a via chain (for naming a connection that reaches
 * into an open definition). Null without a via.
 */
const openOwnerInstance = (state, graph, instanceId, via) => {
  if (!Array.isArray(via) || via.length === 0) return null;
  for (const candidate of state.graphs.values()) {
    const instance = candidate.instances?.get(instanceId);
    if (instance) return instance;
  }
  return null;
};

/** Removes edge ids from every graph that lists them (a connection can live in an outer graph). */
const dropEdgeIdsEverywhere = (draft, edgeIdSet) => {
  if (edgeIdSet.size === 0) return;
  draft.graphs.forEach(graph => {
    if (Array.isArray(graph.edgeIds) && graph.edgeIds.some(id => edgeIdSet.has(id))) {
      graph.edgeIds = graph.edgeIds.filter(id => !edgeIdSet.has(id));
    }
  });
};

/** Whether a connection reaches any of `idSet`, directly or through a box it sits in. */
const edgeTouches = (edge, idSet) => idSet.has(edge.sourceId) || idSet.has(edge.destinationId)
  || (Array.isArray(edge.sourceVia) && edge.sourceVia.some(id => idSet.has(id)))
  || (Array.isArray(edge.destinationVia) && edge.destinationVia.some(id => idSet.has(id)));

/**
 * A short hash of what a set of instances says: which Things, where they sit
 * relative to each other, and how they connect among themselves. Ids don't enter
 * into it, so a node-group's copy and the definition it was copied from hash the
 * same until one of them is edited.
 *
 * A copy-style node-group records its definition's fingerprint when it is opened
 * (`definitionFingerprint`). Closing it compares: a definition that no longer
 * matches was changed somewhere else meanwhile, and is kept rather than overwritten.
 *
 * @param {Object} draft - State or draft (reads `edges`).
 * @param {Object} graph - Graph holding the instances.
 * @param {Iterable<string>} [instanceIds] - Which instances (default: all of the graph's).
 */
const contentFingerprint = (draft, graph, instanceIds = null) => {
  const ids = new Set(instanceIds ? Array.from(instanceIds) : Array.from(graph?.instances?.keys() || []));
  const instances = Array.from(ids).map(id => graph?.instances?.get(id)).filter(Boolean);
  const minX = instances.length ? Math.min(...instances.map(i => i.x ?? 0)) : 0;
  const minY = instances.length ? Math.min(...instances.map(i => i.y ?? 0)) : 0;
  const protoOf = new Map(instances.map(i => [i.id, i.prototypeId]));
  const parts = instances
    .map(i => `${i.prototypeId}@${Math.round((i.x ?? 0) - minX)},${Math.round((i.y ?? 0) - minY)}`)
    .sort();
  draft.edges?.forEach(edge => {
    if (!ids.has(edge.sourceId) || !ids.has(edge.destinationId)) return;
    parts.push(`${protoOf.get(edge.sourceId)}>${edge.typeNodeId || ''}>${protoOf.get(edge.destinationId)}`);
  });
  parts.sort();
  // FNV-1a, 32-bit
  let hash = 0x811c9dc5;
  const text = parts.join('|');
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${instances.length}:${hash.toString(16)}`;
};

/**
 * Pairs each old instance with the most similar new one, for carrying connections
 * across a wholesale replacement (a node-group refreshed from its definition).
 *
 * Similar means the same prototype first, then the nearest position — each side
 * measured from its own top-left corner, so a box that moved still lines up. Pairing
 * is one-to-one: two old "Wheel"s go to two different new "Wheel"s, closest pairs
 * first. Old instances left over (their prototype is gone, or there are fewer of it
 * now) are absent from the result.
 *
 * @param {Array<{id, prototypeId, x, y}>} oldInstances
 * @param {Array<{id, prototypeId, x, y}>} newInstances
 * @returns {Map<string,string>} oldInstanceId → newInstanceId
 */
const matchSimilarInstances = (oldInstances, newInstances) => {
  const relative = (list) => {
    if (list.length === 0) return [];
    const minX = Math.min(...list.map(i => i.x ?? 0));
    const minY = Math.min(...list.map(i => i.y ?? 0));
    return list.map(i => ({ id: i.id, prototypeId: i.prototypeId, x: (i.x ?? 0) - minX, y: (i.y ?? 0) - minY }));
  };
  const olds = relative(oldInstances);
  const news = relative(newInstances);

  const pairs = [];
  for (const o of olds) {
    for (const n of news) {
      if (o.prototypeId !== n.prototypeId) continue;
      pairs.push({ oldId: o.id, newId: n.id, distance: Math.hypot(o.x - n.x, o.y - n.y) });
    }
  }
  pairs.sort((a, b) => a.distance - b.distance);

  const match = new Map();
  const takenNew = new Set();
  for (const { oldId, newId } of pairs) {
    if (match.has(oldId) || takenNew.has(newId)) continue;
    match.set(oldId, newId);
    takenNew.add(newId);
  }
  return match;
};

/**
 * Copies a source graph's groups into a target graph alongside a just-copied instance
 * set, remapping every instance reference through `instanceIdMap`.
 *
 * Copying instances alone flattens nesting: a node-group living inside a definition
 * graph arrives as a loose anchor node sitting next to its own members, with the group
 * container — and with it the shell, the z-ordering and the group drag behavior —
 * silently dropped. Run this after `copySubgraphInto` to keep the interior structure.
 *
 * Only groups whose entire footprint made the trip are copied. A group with a member
 * (or an anchor) that wasn't copied has no faithful representation in the target graph,
 * so it is skipped and its anchor lands as an ordinary node.
 *
 * @param {Object} draft - Immer draft (unused today; kept for symmetry with copySubgraphInto).
 * @param {Object} params
 * @param {Object} params.sourceGraph - Graph whose `groups` are read.
 * @param {Object} params.targetGraph - Graph to copy into.
 * @param {Map<string,string>} params.instanceIdMap - sourceInstanceId → newInstanceId, from `copySubgraphInto`.
 * @param {number} [params.offsetX=0] - Same offset that was applied to the copied instances.
 * @param {number} [params.offsetY=0] - Same offset that was applied to the copied instances.
 * @param {Set<string>|Array<string>} [params.excludeGroupIds] - Group IDs never to copy.
 * @returns {{ groupIdMap: Map<string,string>, newGroupIds: string[] }}
 */
const copyGroupsInto = (draft, { sourceGraph, targetGraph, instanceIdMap, offsetX = 0, offsetY = 0, excludeGroupIds }) => {
  const groupIdMap = new Map();
  const newGroupIds = [];
  if (!sourceGraph?.groups || sourceGraph.groups.size === 0) return { groupIdMap, newGroupIds };

  const excluded = excludeGroupIds instanceof Set ? excludeGroupIds : new Set(excludeGroupIds || []);

  for (const [srcGroupId, srcGroup] of sourceGraph.groups.entries()) {
    if (excluded.has(srcGroupId)) continue;

    const srcMemberIds = Array.isArray(srcGroup.memberInstanceIds) ? srcGroup.memberInstanceIds : [];
    // Partially-copied groups are skipped: membership is what defines nesting
    // (strict subset), so a group missing members would claim a containment
    // relationship that isn't true of the copied content.
    if (srcMemberIds.some(id => !instanceIdMap.has(id))) continue;

    // The anchor is what a node-group renders as, and the only spatial tie an
    // empty one has. No anchor on the other side means nothing to copy onto.
    const newAnchorId = srcGroup.anchorInstanceId ? instanceIdMap.get(srcGroup.anchorInstanceId) : null;
    if (srcGroup.anchorInstanceId && !newAnchorId) continue;
    if (srcMemberIds.length === 0 && !newAnchorId) continue;

    const newGroupId = uuidv4();
    const newMemberIds = srcMemberIds.map(id => instanceIdMap.get(id));

    // copySubgraphInto rebuilds instances field-by-field, so the copy of an anchor
    // arrives as a plain node — re-flag it or it renders as a duplicate of the
    // thing whose interior is already spread out around it.
    if (newAnchorId) {
      const anchorInstance = targetGraph.instances?.get(newAnchorId);
      if (anchorInstance) {
        anchorInstance.isGroupAnchor = true;
        anchorInstance.anchorForGroupId = newGroupId;
      }
    }

    const timestamp = new Date().toISOString();
    const newGroup = {
      id: newGroupId,
      name: srcGroup.name,
      description: srcGroup.description || '',
      color: srcGroup.color,
      memberInstanceIds: newMemberIds,
      linkedNodePrototypeId: srcGroup.linkedNodePrototypeId,
      linkedDefinitionIndex: srcGroup.linkedDefinitionIndex,
      // Layout is positional, and the copy lands at a different offset in a
      // different graph — let it re-derive rather than inherit a stale box.
      hasCustomLayout: false,
      anchorInstanceId: newAnchorId || undefined,
      semanticMetadata: {
        type: 'Group',
        relationships: newMemberIds.map(memberId => ({
          predicate: 'memberOf',
          subject: memberId,
          object: newGroupId,
          source: 'redstring-grouping'
        })),
        createdAt: timestamp,
        lastModified: timestamp
      }
    };

    if (srcGroup.emptyPlaceholderOrigin) {
      newGroup.emptyPlaceholderOrigin = {
        x: (srcGroup.emptyPlaceholderOrigin.x ?? 0) + offsetX,
        y: (srcGroup.emptyPlaceholderOrigin.y ?? 0) + offsetY
      };
    }

    if (!targetGraph.groups) targetGraph.groups = new Map();
    targetGraph.groups.set(newGroupId, newGroup);
    groupIdMap.set(srcGroupId, newGroupId);
    newGroupIds.push(newGroupId);
  }

  return { groupIdMap, newGroupIds };
};

/**
 * An instance merged away into another in the same web: the groups it was in
 * now hold the one it became (once). Leaving its id behind made the group
 * point at nothing, which a later load or a collaborator's copy then dropped.
 */
const replaceGroupMember = (graph, removedId, keptId) => {
  for (const group of graph.groups?.values?.() || []) {
    const members = group.memberInstanceIds;
    if (!Array.isArray(members) || !members.includes(removedId)) continue;
    group.memberInstanceIds = members.includes(keptId)
      ? members.filter((id) => id !== removedId)
      : members.map((id) => (id === removedId ? keptId : id));
  }
};

/** An instance deleted from a web: the groups it was a member of let it go. */
const dropGroupMember = (graph, removedId) => {
  for (const group of graph.groups?.values?.() || []) {
    const members = group.memberInstanceIds;
    if (Array.isArray(members) && members.includes(removedId)) {
      group.memberInstanceIds = members.filter((id) => id !== removedId);
    }
  }
};

/**
 * Moves how a Thing-group is shown (formats/: `format`, 'formula') and the format
 * it is still linked to while shown as its Things (`linkedFormat`) between the
 * group and its node. The group holds them while it is open; folded, its node
 * does, so opening it again shows it the same way. Per placement: another
 * instance of the same Thing opens as its Things.
 *
 * A formula's size is its node's: folded it is that Size of Thing, open that
 * Size of equation. A group holds it as `formulaSize`, its node as `sizeMul`.
 */
const FORMAT_KEYS = ['format', 'linkedFormat'];
const isGroupRecord = (record) => Array.isArray(record?.memberInstanceIds);
const moveFormat = (from, to) => {
  const formatted = Boolean(from?.format || from?.linkedFormat);
  for (const key of FORMAT_KEYS) {
    if (from?.[key]) to[key] = from[key]; else delete to[key];
    if (from) delete from[key];
  }
  if (!formatted) return;
  const size = isGroupRecord(from) ? from.formulaSize : from.sizeMul;
  const sizeKey = isGroupRecord(to) ? 'formulaSize' : 'sizeMul';
  if (size > 0 && size !== 1) to[sizeKey] = size; else delete to[sizeKey];
  if (isGroupRecord(from)) delete from.formulaSize;
};

/**
 * True when every instance a group hangs on lives in `instanceIdSet` — i.e. the group
 * is nested inside whatever that set represents, rather than merely overlapping it.
 *
 * Used when a set of instances is about to disappear (combine, refresh-from-definition):
 * a nested group has nothing left to hold and must go with them, whereas a *containing*
 * group survives and only needs its membership list patched.
 *
 * @param {Object} group
 * @param {Set<string>} instanceIdSet
 * @returns {boolean}
 */
const isGroupContainedInInstances = (group, instanceIdSet) => {
  if (!group) return false;
  // Anchor first: an empty node-group placeholder has no members to test with.
  if (group.anchorInstanceId && instanceIdSet.has(group.anchorInstanceId)) return true;
  const memberIds = Array.isArray(group.memberInstanceIds) ? group.memberInstanceIds : [];
  return memberIds.length > 0 && memberIds.every(id => instanceIdSet.has(id));
};

/**
 * Freezes a memberless node-group's shell position so it can still be drawn.
 *
 * `computeGroupLayout` derives an empty node-group's box from `emptyPlaceholderOrigin`
 * and deliberately refuses to read the anchor's position itself (that would make the
 * box's output feed its own input — see the placeholder branch in groupLayout.js).
 * Seeding the origin here sidesteps that: it's written once, outside the render pass,
 * from the anchor's *stored* coordinates, which nothing syncs back (the title-tab
 * position lives in `anchorPositionUpdatesRef`, never in the instance). Without a seed
 * the layout returns `ok: false`, the group is skipped, and its anchor — hidden from
 * the node layer because it's flagged — leaves a node that renders only when selected.
 *
 * @param {Object} graph - Immer draft of the graph.
 * @param {Object} group - Immer draft of the node-group.
 * @param {Object} [anchorInstance] - The group's anchor instance, if resolvable.
 */
const seedEmptyPlaceholderOrigin = (graph, group, anchorInstance) => {
  if (!group || group.emptyPlaceholderOrigin || !anchorInstance) return;
  const hasMember = (group.memberInstanceIds || []).some(id => graph.instances?.has(id));
  if (hasMember) return;
  group.emptyPlaceholderOrigin = { x: anchorInstance.x ?? 0, y: anchorInstance.y ?? 0 };
};

/**
 * Group-to-group containment lives in `isGroupInsideGroup` (groupLayout.js) —
 * the single definition shared with render-time depth. These wrappers resolve
 * it against a live Immer draft.
 *
 * Reading draft Maps/arrays to build the indexes is safe (reads don't mark
 * anything modified), but the indexes hold draft references, so they must be
 * rebuilt per call and never cached across a `produce` boundary.
 */
const groupContainmentIndexesInDraft = (graph) => {
  const groupsById = graph?.groups || new Map();
  const childGroupIds = buildChildGroupIdsIndex(groupsById, buildGroupsByMemberIdIndex(groupsById));
  return { groupsById, childGroupIds, parentGroupIds: buildParentGroupIdsIndex(childGroupIds) };
};

/**
 * A node-group IS its linked prototype as far as the user is concerned — editing
 * the group's identity (name/color) edits the Thing itself, everywhere it
 * appears: the prototype, open right-panel tabs, the graphs it defines, and every
 * other node-group bound to it.
 *
 * Call after the group's own name/color have already been written.
 */
const syncNodeGroupIdentity = (draft, group, nameChanged, colorChanged) => {
  if (!group?.linkedNodePrototypeId || (!nameChanged && !colorChanged)) return;
  const prototype = draft.nodePrototypes.get(group.linkedNodePrototypeId);
  if (!prototype) {
    console.warn(`[syncNodeGroupIdentity] Node-group ${group.id} references non-existent prototype ${group.linkedNodePrototypeId}`);
    return;
  }

  if (nameChanged) {
    console.log(`[syncNodeGroupIdentity] Syncing node-group name to prototype ${group.linkedNodePrototypeId}: "${prototype.name}" → "${group.name}"`);
    prototype.name = group.name;
    draft.rightPanelTabs.forEach(tab => {
      if (tab.nodeId === group.linkedNodePrototypeId) tab.title = group.name;
    });
    // Matching updateNodePrototype: the graphs this prototype defines are named after it.
    if (Array.isArray(prototype.definitionGraphIds)) {
      prototype.definitionGraphIds.forEach(defGraphId => {
        const defGraph = draft.graphs.get(defGraphId);
        if (defGraph) defGraph.name = group.name;
      });
    }
  }
  if (colorChanged) {
    console.log(`[syncNodeGroupIdentity] Syncing node-group color to prototype ${group.linkedNodePrototypeId}: "${prototype.color}" → "${group.color}"`);
    prototype.color = group.color;
  }

  // Other node-groups in other graphs linked to the same prototype must follow too.
  syncNodeGroupsToPrototype(draft, group.linkedNodePrototypeId, prototype, group.id);
};

const syncGroupSemanticRelationships = (group, stamp) => {
  if (!group.semanticMetadata) {
    group.semanticMetadata = { type: 'Group', relationships: [], createdAt: stamp, lastModified: stamp };
  }
  group.semanticMetadata.relationships = group.memberInstanceIds.map(memberId => ({
    predicate: 'memberOf',
    subject: memberId,
    object: group.id,
    source: 'redstring-grouping'
  }));
  group.semanticMetadata.lastModified = stamp;
};

/**
 * Adds instances to a group and to every group that contains it, transitively.
 *
 * Containment is implicit — derived from membership, not stored — so adding a
 * member to a nested group *alone* destroys the very relation that made it
 * nested: it stops being contained, loses its depth, and a plain group with no
 * depth drops to the flat bottom render layer, hidden behind the opaque shell
 * that encloses it. Propagating upward keeps the relation intact, and it is
 * also what the gesture meant: a node placed inside a group that sits inside a
 * Thing is inside that Thing too.
 *
 * @returns {boolean} whether anything changed.
 */
const addMembersWithAncestors = (graph, groupId, instanceIds) => {
  const group = graph?.groups?.get(groupId);
  if (!group || !Array.isArray(instanceIds) || instanceIds.length === 0) return false;

  // Resolved against the PRE-ADD state: the containment test compares member
  // sets, and it stops holding the moment the target group has grown.
  const { parentGroupIds } = groupContainmentIndexesInDraft(graph);
  const targets = [group];
  for (const ancestorId of collectAncestorGroupIds(groupId, parentGroupIds)) {
    const ancestor = graph.groups.get(ancestorId);
    if (ancestor && Array.isArray(ancestor.memberInstanceIds)) targets.push(ancestor);
  }

  const stamp = new Date().toISOString();
  let changedAny = false;
  for (const target of targets) {
    const existing = new Set(target.memberInstanceIds);
    let changed = false;
    for (const id of instanceIds) {
      if (existing.has(id)) continue;
      // A group can never be a member of itself. Letting an anchor into its own
      // group's member list is the one way to make containment mutual, which
      // `isGroupInsideGroup` then has to break arbitrarily.
      if (target.anchorInstanceId === id) continue;
      target.memberInstanceIds.push(id);
      existing.add(id);
      changed = true;
    }
    if (changed) {
      syncGroupSemanticRelationships(target, stamp);
      changedAny = true;
    }
  }
  return changedAny;
};

/**
 * Removes instances from a group and from every group nested inside it,
 * transitively — the mirror of `addMembersWithAncestors`. Pulling a node out of
 * an outer group while an inner one keeps it breaks containment exactly the
 * same way, and you cannot be inside a sub-part of a Thing you are not inside.
 *
 * @returns {boolean} whether anything changed.
 */
const removeMembersWithDescendants = (graph, groupId, instanceIds) => {
  const group = graph?.groups?.get(groupId);
  if (!group || !Array.isArray(instanceIds) || instanceIds.length === 0) return false;

  const { childGroupIds } = groupContainmentIndexesInDraft(graph);
  const targets = [group];
  for (const descendantId of collectDescendantGroupIds(groupId, childGroupIds)) {
    const descendant = graph.groups.get(descendantId);
    if (descendant && Array.isArray(descendant.memberInstanceIds)) targets.push(descendant);
  }

  const removing = new Set(instanceIds);
  const stamp = new Date().toISOString();
  let changedAny = false;
  for (const target of targets) {
    const before = target.memberInstanceIds.length;
    target.memberInstanceIds = target.memberInstanceIds.filter(id => !removing.has(id));
    if (target.memberInstanceIds.length !== before) {
      syncGroupSemanticRelationships(target, stamp);
      changedAny = true;
    }
  }
  return changedAny;
};

/**
 * Changes that only move around the universe: which webs are open, which one
 * is active, which panel tab is showing. The file remembers them so a reopened
 * universe comes back where it was left, but none of them is an edit.
 * SaveCoordinator lets a batch made only of these wait a few seconds on a
 * Git-backed universe instead of rewriting the whole file on every click.
 */
const NAVIGATION_CHANGE_TYPES = new Set([
  'tab_open',
  'tab_close',
  'tab_move',
  'tab_activate',
  'active_graph_change',
  'graph_expand_toggle'
]);


// Middleware to integrate with SaveCoordinator
/**
 * A batch of changes that left everything the file is made from as it was
 * (opening a panel, switching a tab or a web, expanding a web) and carries no
 * signal the save coordinator needs (a load, a drag's start or end): nothing to
 * save, so it isn't handed on, and the indicator never says "Saving".
 */
const viewOnlyChange = (context) => context.touchesFile === false
  && context.type !== 'load'
  && context.phase == null
  && !context.isDragging && !context.isPanning && !context.isPinching && !context.isAnimating
  && !context.forceProcess && !context.finalize;

const saveCoordinatorMiddleware = (config) => {
  let saveCoordinator = null;
  let changeContext = { type: 'unknown' };
  let pendingNotification = null;
  let batchedContext = { type: 'unknown' };

  // History batching variables
  let historyTimeout = null;
  // Backstop for a coalesced edit (typing, dragging a colour slider) whose commit
  // boundary never arrives — a blur that never fires, a component unmounted mid-edit.
  let historyIdleTimeout = null;
  const HISTORY_BATCH_MS = 50;
  const HISTORY_IDLE_MS = 2000;

  const emptyHistoryBatch = () => ({
    patches: [],
    inversePatches: [],
    listChanges: new Map(), // path key -> { path, before, after } (see listLocation)
    descriptions: [],
    domain: null,
    actionTypes: new Set(),
    timestamp: 0,
    actionId: null,
    isWizard: false,
    label: null,
    coalesceKey: null
  });

  let historyBatch = emptyHistoryBatch();

  // Active explicit transaction: { id, label, domain }. Set by withHistoryTransaction.
  // Groups a multi-action gesture into one entry without relying on the debounce.
  let historyTxn = null;

  // Lazy load SaveCoordinator to avoid circular dependencies
  const getSaveCoordinator = async () => {
    if (!saveCoordinator) {
      try {
        const module = await import('../services/SaveCoordinator.js');
        saveCoordinator = module.default;
      } catch (error) {
        console.warn('[GraphStore] SaveCoordinator not available:', error);
      }
    }
    return saveCoordinator;
  };

  // In-memory data-collapse tripwire. Snapshots data sizes before/after each
  // `set()` and logs a stack trace if user data has catastrophically shrunk
  // (e.g. nodes went from 50 to 0). Catches surprise resets, broken HMR
  // restores, or any code path that silently wipes the store. Lets the user
  // see WHO cleared the state instead of just discovering an empty file later.
  // One shared counter (src/formats/userDataCounts.js) so this tripwire and
  // every save-path guard agree on what "empty" means.
  const countUserData = (state) => {
    if (!state) return { nodes: 0, graphs: 0 };
    const { nodes, graphs } = userDataCounts(state);
    return { nodes, graphs };
  };

  return (set, get, api) => {
    // Hoisted out of enhancedSet: it was a nested function declaration, so every
    // set() allocated a fresh closure and setTimeout captured whichever one armed
    // it. It only worked because the state it mutates lives out here.
    const clearHistoryTimers = () => {
      if (historyTimeout) { clearTimeout(historyTimeout); historyTimeout = null; }
      if (historyIdleTimeout) { clearTimeout(historyIdleTimeout); historyIdleTimeout = null; }
    };

    const flushHistoryBatch = () => {
      // Always clear the timers first. Previously this only nulled the handle
      // without clearing it, so a synchronous flush (domain switch) orphaned the
      // armed timer, which then fired ~50ms into the NEXT batch and split it.
      clearHistoryTimers();

      if (!historyBatch.patches.length) {
        historyBatch = emptyHistoryBatch();
        return;
      }

      const { patches, inversePatches, isNoop } = collapseBatch(
        historyBatch.patches,
        historyBatch.inversePatches
      );

      // The edit ended where it started — e.g. Escape during a rename live-commits
      // the original name back. Non-empty batch, but nothing to undo.
      if (isNoop || !patches.length) {
        historyBatch = emptyHistoryBatch();
        return;
      }

      let finalDescription = historyBatch.label || historyBatch.descriptions[0];
      if (!historyBatch.label && historyBatch.descriptions.length > 1) {
        const uniqueTypes = historyBatch.actionTypes;
        if (uniqueTypes.has('edge_update') && uniqueTypes.size > 1) {
          finalDescription = `${historyBatch.descriptions[0]} (+ related updates)`;
        } else if (historyBatch.descriptions.length > 3) {
          finalDescription = `${historyBatch.descriptions[0]} (+ ${historyBatch.descriptions.length - 1} actions)`;
        } else {
          finalDescription = [...new Set(historyBatch.descriptions)].join(', ');
        }
      }

      useHistoryStore.getState().pushAction({
        domain: historyBatch.domain,
        // Carried so undo can navigate to the graph it affects rather than
        // silently editing a graph the user isn't looking at.
        graphId: historyBatch.domain?.startsWith('graph-')
          ? historyBatch.domain.slice('graph-'.length)
          : null,
        actionType: Array.from(historyBatch.actionTypes).join('+'),
        description: finalDescription,
        patches,
        inversePatches,
        // Lists of ids the batch changed, before and after: undo applies these
        // by value (applyHistoryPatches), never by position.
        listChanges: [...historyBatch.listChanges.values()].filter((l) => !sameIdList(l.before, l.after)),
        timestamp: historyBatch.timestamp,
        actionId: historyBatch.actionId,
        isWizard: historyBatch.isWizard
      });

      historyBatch = emptyHistoryBatch();
    };

    // Exposed so undo/redo can close any open batch before rewinding, and so
    // withHistoryTransaction can close one explicitly.
    api.flushHistoryBatch = flushHistoryBatch;

    // Enhance the set function to track change context and capture patches
    const enhancedSet = (...args) => {
      // 0. Snapshot for collapse detection, and the state before (for listChanges)
      const prevState = get();
      let preCounts = null;
      try { preCounts = countUserData(prevState); } catch (_) { /* non-fatal */ }

      // 1. Capture patches via the global listener (hooked into our custom produce wrapper)
      let currentPatches = null;
      let currentInverse = null;
      patchListener = (p, i) => {
        currentPatches = p;
        currentInverse = i;
      };

      // 2. Execute the state update.
      // If this throws — immer's applyPatches does, on an unresolvable path — the
      // listener and the change context must still be cleared. Otherwise a leaked
      // `ignore: true` from a failed undo silently suppresses every later
      // recording, which is precisely the class of bug the synchronous reset exists
      // to prevent.
      // A universe open read-only keeps its document; only a load replaces it.
      let readOnlyRefused = false;
      try {
        if (isReadOnlyUniverseOpen() && changeContext.type !== 'load') {
          const [partial, replace] = args;
          set((state) => {
            const kept = withDocumentKept(state, typeof partial === 'function' ? partial(state) : partial);
            readOnlyRefused = kept.refused;
            return kept.state;
          }, replace);
          if (readOnlyRefused) {
            currentPatches = null;
            currentInverse = null;
          }
        } else {
          set(...args);
        }
      } catch (error) {
        patchListener = null;
        changeContext = { type: 'unknown' };
        throw error;
      }

      // 2a. Collapse detection. We allow load and reset contexts to legitimately
      // wipe state. Anything else getting flagged is suspicious — print a stack
      // trace so the offending code path is identifiable.
      try {
        if (preCounts) {
          const postCounts = countUserData(get());
          const ctxType = changeContext?.type || 'unknown';
          // 'undo' legitimately shrinks state — undoing a paste or a bulk wizard
          // build removes exactly what it added.
          const allowedToWipe = ctxType === 'load' || ctxType === 'reset'
            || ctxType === 'clear-universe' || ctxType === 'undo';
          const collapsed = !allowedToWipe && (
            (preCounts.nodes >= 5 && postCounts.nodes <= Math.max(2, Math.floor(preCounts.nodes * 0.1))) ||
            (preCounts.graphs >= 1 && postCounts.graphs === 0)
          );
          if (collapsed) {
            console.error(
              '[graphStore] ⚠ DATA COLLAPSE detected in set()',
              { before: preCounts, after: postCounts, changeContext },
              new Error('stack-trace-for-collapse').stack
            );
          }
        }
      } catch (_) { /* non-fatal — never let the tripwire itself break the store */ }

      // 3. Initialize cleanup and reset listener immediately
      patchListener = null;

      // Did this change touch anything the file is made from? Identity is
      // change (immer), as it is for the save worker's copy.
      let touchesFile = false;
      try {
        const nextState = get();
        touchesFile = WRITTEN_STORE_KEYS.some((key) => prevState[key] !== nextState[key]);
      } catch (_) {
        touchesFile = true;
      }

      // --- History Recording ---
      // Recording is ON BY DEFAULT. A change is recorded unless it opts out, and
      // the patch filter is what makes that default safe: anything touching only
      // UI/settings state filters to zero document patches and records nothing.
      // See historyPolicy.js for why the recorded root set is PERSISTED_STORE_KEYS.
      const docPatches = (currentPatches || []).filter(isDocumentPatch);
      const docInverse = (currentInverse || []).filter(isDocumentPatch);

      const optedOut = changeContext.ignore || isNonRecordableType(changeContext.type, !!historyTxn);
      // Intermediate drag frames are not edits; only the drop is.
      const isUnfinalizedDrag = POSITION_TYPES.has(changeContext.type) && !changeContext.finalize;

      // Answers an edit the person is making, not moving around or a background
      // writer (group anchors settling after a click or a pan write positions).
      if (readOnlyRefused && !optedOut && !POSITION_TYPES.has(changeContext.type) && isInsidePersonsAct()) nudgeReadOnlyUniverse();

      if (!optedOut && !isUnfinalizedDrag && docPatches.length > 0) {
        // An abort belongs to the same coalesce group as the edit it ends: the
        // cancel write (restoring the original value) joins the batch, and the
        // collapse pass then sees the edit ended where it started and drops the
        // whole thing. If the restore was only partial, the real net change is
        // still recorded rather than silently discarded.
        const coalesceKey = changeContext.coalesce
          || changeContext.coalesceCommit
          || changeContext.coalesceAbort
          || null;
        const actionId = historyTxn?.id ?? changeContext.actionId ?? null;
        const writeDomain = deriveDomain(docPatches, changeContext.graphId || get().activeGraphId);
        let domain = writeDomain;

        if (historyTxn) {
          // A transaction pins its domain to the first write, and *widens* to
          // 'global' if a later write in the same gesture is scoped elsewhere.
          // It must never flush on a domain change: splitting on that is exactly
          // what the transaction exists to prevent (creating a prototype is
          // global, adding the edge that uses it is graph-scoped — one gesture).
          if (historyTxn.domain == null) historyTxn.domain = writeDomain;
          else if (historyTxn.domain !== writeDomain) historyTxn.domain = 'global';
          domain = historyTxn.domain;
          if (historyBatch.patches.length > 0) historyBatch.domain = domain;
        }

        // Close the open batch when the gesture genuinely changes — but never
        // mid-transaction and never mid-coalesce, which is what keeps an async
        // enrichment landing during a rename from splitting the user's edit.
        const isDifferentAction = actionId && historyBatch.actionId && actionId !== historyBatch.actionId;
        const isDifferentCoalesce = historyBatch.coalesceKey && historyBatch.coalesceKey !== coalesceKey;
        if (!historyTxn && historyBatch.patches.length > 0 &&
          (historyBatch.domain !== domain || isDifferentAction || isDifferentCoalesce)) {
          flushHistoryBatch();
        }

        if (historyBatch.patches.length === 0) {
          historyBatch.domain = domain;
          historyBatch.timestamp = Date.now();
          historyBatch.coalesceKey = coalesceKey;
        }

        historyBatch.patches.push(...docPatches);
        // Inverse patches prepend: (revert new, then revert old)
        historyBatch.inversePatches.unshift(...docInverse);
        try {
          const nextState = get();
          for (const patch of docPatches) {
            const listPath = listLocation(patch.path, prevState, nextState);
            if (!listPath) continue;
            const key = JSON.stringify(listPath);
            const known = historyBatch.listChanges.get(key);
            historyBatch.listChanges.set(key, {
              path: listPath,
              before: known ? known.before : copyIdList(valueAt(prevState, listPath)),
              after: copyIdList(valueAt(nextState, listPath))
            });
          }
        } catch (_) { /* positional patches still apply */ }
        historyBatch.descriptions.push(generateDescription(changeContext, get()));
        historyBatch.actionTypes.add(changeContext.type);

        if (actionId) historyBatch.actionId = actionId;
        if (changeContext.isWizard) historyBatch.isWizard = changeContext.isWizard;
        if (historyTxn?.label) historyBatch.label = historyTxn.label;
        if (changeContext.historyLabel) historyBatch.label = changeContext.historyLabel;

        clearHistoryTimers();
        if (historyTxn) {
          // The transaction's own flush closes it — no timer.
        } else if (changeContext.coalesce) {
          // Held open until the commit boundary (blur / Enter / picker close).
          // The idle timer only exists so a missed boundary can't wedge it open.
          historyIdleTimeout = setTimeout(flushHistoryBatch, HISTORY_IDLE_MS);
        } else if (changeContext.coalesceCommit || changeContext.coalesceAbort) {
          flushHistoryBatch();
        } else {
          historyTimeout = setTimeout(flushHistoryBatch, HISTORY_BATCH_MS);
        }
      } else if (changeContext.coalesceCommit || changeContext.coalesceAbort) {
        // A commit/abort that produced no patches of its own still has to close
        // (or discard) whatever the edit accumulated.
        if (changeContext.coalesceAbort) {
          clearHistoryTimers();
          historyBatch = emptyHistoryBatch();
        } else {
          flushHistoryBatch();
        }
      }

      // Batch multiple rapid state changes into a single notification (Send to SaveCoordinator)
      if (pendingNotification) {
        clearTimeout(pendingNotification);
      }

      const isMeaningfulType = (t) => t && t !== 'viewport' && t !== 'unknown';
      batchedContext = {
        ...batchedContext,
        ...changeContext,
        type: isMeaningfulType(batchedContext.type) && !isMeaningfulType(changeContext.type)
          ? batchedContext.type
          : changeContext.type,
        // Judged per change, never from the batch's reported `type`: that type
        // is the LAST meaningful one, so an edit sharing a tick with a tab
        // switch would read as navigation. One non-navigation change (an
        // untyped one included) makes the whole batch an ordinary save.
        // Camera moves are neutral.
        navigationOnly: batchedContext.navigationOnly !== false
          && (NAVIGATION_CHANGE_TYPES.has(changeContext.type) || changeContext.type === 'viewport'),
        touchesFile: batchedContext.touchesFile === true || touchesFile,
      };

      pendingNotification = setTimeout(async () => {
        try {
          const coordinator = await getSaveCoordinator();
          if (coordinator && coordinator.isEnabled && !viewOnlyChange(batchedContext)) {
            const currentState = get();
            coordinator.onStateChange(currentState, batchedContext);
          }

          batchedContext = { type: 'unknown' };
          pendingNotification = null;
        } catch (error) {
          console.warn('[GraphStore] SaveCoordinator notification failed:', error);
        }
      }, 0);

      // Reset SYNCHRONOUSLY, not in the timer above. `pendingNotification` is
      // cleared and rescheduled on every enhancedSet, so during any continuous
      // burst of writes that reset never ran at all — and a context-less action
      // silently inherited its neighbour's type, `ignore` and `finalize` flags.
      // Multi-action gestures that relied on that leak now use
      // withHistoryTransaction instead.
      // Must be 'unknown', not {}: generateDescription's default branch calls
      // type.replace() and throws on undefined.
      changeContext = { type: 'unknown' };
    };

    const setChangeContext = (context) => {
      changeContext = { ...changeContext, ...context };
    };

    /**
     * Groups every store write inside `fn` into a single history entry.
     *
     * Replaces the 50ms debounce for multi-action gestures. The debounce cannot
     * do this job: the batch is force-flushed whenever the domain changes,
     * regardless of timing, so any gesture mixing a global action (creating a
     * prototype) with a graph-scoped one (adding an edge) split mid-gesture no
     * matter how fast it ran.
     *
     * @param {string} label - Description shown in the history panel.
     * @param {function} fn - Synchronous function performing the writes.
     */
    const withHistoryTransaction = (label, fn, { domain = null } = {}) => {
      // Nested: the writes join the transaction already open, one undo step.
      if (historyTxn) return fn();
      flushHistoryBatch(); // close whatever was open
      historyTxn = { id: uuidv4(), label, domain };
      try {
        const result = fn();
        if (result && typeof result.then === 'function') {
          console.error('[History] withHistoryTransaction requires a synchronous fn; async writes will not be grouped.');
        }
        return result;
      } finally {
        historyTxn = null;
        flushHistoryBatch();
      }
    };

    const historyApi = { setChangeContext, withHistoryTransaction, flushHistoryBatch };

    const configWithContext = config(enhancedSet, get, { ...api, ...historyApi });

    return { ...configWithContext, ...historyApi };
  };
};

// Create store with async initialization
/**
 * Called with the state handed to every successful loadUniverseFromFile. Sync
 * uses it to forget what the previous store grew from when a universe arrives
 * by a path it didn't make (universeBackend._onStoreLoaded): a stale merge base
 * would read whatever the new store lacks as deleted.
 */
// ---------------------------------------------------------------------------
// Undo by value for lists of ids
//
// Immer records a change to an array by position: a push's inverse is "remove
// index 2", a filter's is "put back this whole array". Once someone else's
// changes have been merged into that list (applyRemoteDocument keeps history),
// both are wrong: undoing a connection removed whichever id now sits at index
// 2, and undoing a removal put back the old list, dropping their additions and
// restoring ids they had deleted. So each history entry also keeps every list
// of ids it touched, before and after, and undo applies the difference: take
// out what the action added, put back what it took out, leave the rest.

const valueAt = (root, path) => {
  let value = root;
  for (const key of path) {
    if (value == null) return undefined;
    value = value instanceof Map ? value.get(key) : value[key];
  }
  return value;
};
const isIdList = (value) => Array.isArray(value) && value.every((v) => typeof v === 'string' || typeof v === 'number');
const copyIdList = (value) => (Array.isArray(value) ? [...value] : undefined);
const sameIdList = (a, b) => (a === b) || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));

/** The list of ids a patch changes (the list itself, an index in it, or its length), or null. */
function listLocation(path, before, after) {
  if (!Array.isArray(path)) return null;
  for (let k = 1; k <= path.length; k++) {
    const prefix = path.slice(0, k);
    const [b, a] = [valueAt(before, prefix), valueAt(after, prefix)];
    if (!Array.isArray(b) && !Array.isArray(a)) continue;
    const rest = path.slice(k);
    const atList = rest.length === 0 || (rest.length === 1 && (typeof rest[0] === 'number' || rest[0] === 'length'));
    if (!atList) return null;
    if ((b !== undefined && !isIdList(b)) || (a !== undefined && !isIdList(a))) return null;
    return prefix;
  }
  return null;
}

/** Apply one list's change in `direction` ('undo' or 'redo') to a draft, by value. */
function applyListChange(draft, { path, before, after }, direction) {
  const from = (direction === 'undo' ? after : before) || [];
  const to = direction === 'undo' ? before : after;
  const target = to || [];
  const parent = valueAt(draft, path.slice(0, -1));
  if (parent == null || typeof parent !== 'object') return;
  const key = path[path.length - 1];
  const current = valueAt(draft, path);
  const take = new Set(from.filter((v) => !target.includes(v)));
  const result = (Array.isArray(current) ? [...current] : []).filter((v) => !take.has(v));
  target.forEach((v, i) => {
    if (!from.includes(v) && !result.includes(v)) result.splice(Math.min(i, result.length), 0, v);
  });
  if (to === undefined && result.length === 0) {
    if (parent instanceof Map) parent.delete(key); else delete parent[key];
  } else if (parent instanceof Map) {
    parent.set(key, result);
  } else {
    parent[key] = result;
  }
}

/** History's patches, with lists of ids changed by value (see above). */
export function applyHistoryPatches(state, patches, { listChanges = [], direction = 'undo' } = {}) {
  if (!listChanges.length) return applyPatches(state, patches);
  const inList = (patch) => listChanges.some(({ path }) => path.length <= patch.path.length && path.every((k, i) => patch.path[i] === k));
  const next = applyPatches(state, patches.filter((patch) => !inList(patch)));
  return immerProduce(next, (draft) => {
    for (const change of listChanges) applyListChange(draft, change, direction);
  });
}

/**
 * The connection types every universe starts with: the base "Connection" and
 * the agent control-flow types. A loaded file's own types are layered on these,
 * never on whatever the previous universe left in the store.
 */
function defaultEdgePrototypes() {
  // Initialize with base "Connection" type
  const connectionId = 'base-connection-prototype';
  const edgePrototypes = new Map();
  edgePrototypes.set(connectionId, {
    id: connectionId,
    name: 'Connection',
    description: 'The base type for all connections. Connections are edges, relationships, verbs, actions, whatever you want them to be. They will always be at the bottom of the connection abstraction stack.',
    color: '#000000', // Black
    typeNodeId: null, // No parent type - this is the most basic connection type
    definitionGraphIds: [],
    isSpecificityChainNode: false, // Not part of any specificity chain
    hasSpecificityChain: false // Does not define a specificity chain
  });

  // Agent control flow edge types (for agent graphs)
  const agentEdgeTypes = [
    { id: 'agent-delegates-to', name: 'Delegates To', color: '#E74C3C', description: 'Parent assigns subtask to child agent' },
    { id: 'agent-reports-to', name: 'Reports To', color: '#2ECC71', description: 'Child returns results to parent agent' },
    { id: 'agent-triggers', name: 'Triggers', color: '#F39C12', description: 'Event causes agent to fire' },
    { id: 'agent-validates', name: 'Validates', color: '#9B59B6', description: 'Checks output of another agent' },
    { id: 'agent-fallback-to', name: 'Fallback To', color: '#1ABC9C', description: 'If primary fails, try this agent' },
    { id: 'agent-depends-on', name: 'Depends On', color: '#3498DB', description: 'Must wait for completion' }
  ];

  agentEdgeTypes.forEach(edgeType => {
    edgePrototypes.set(edgeType.id, {
      id: edgeType.id,
      name: edgeType.name,
      description: edgeType.description,
      color: edgeType.color,
      typeNodeId: connectionId, // All agent edges are subtypes of Connection
      definitionGraphIds: [],
      isSpecificityChainNode: false,
      hasSpecificityChain: false
    });
  });

  return edgePrototypes;
}

const universeLoadListeners = new Set();
export function onUniverseLoaded(listener) {
  universeLoadListeners.add(listener);
  return () => universeLoadListeners.delete(listener);
}

const useGraphStore = create(saveCoordinatorMiddleware((set, get, api) => {
  // Grace period cleanup timer
  let cleanupTimer = null;

  const startCleanupTimer = () => {
    if (cleanupTimer) clearInterval(cleanupTimer);
    // Run cleanup every minute
    cleanupTimer = setInterval(() => {
      const state = get();
      if (state.pendingDeletions.size > 0) {
        state.cleanupExpiredDeletions();
      }
    }, 60 * 1000); // 1 minute intervals
  };

  const stopCleanupTimer = () => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  };

  /**
   * `set` for writes that touch persisted state but are not document edits —
   * opening a tab, expanding a graph, saving a node to the library.
   *
   * These roots (`openGraphIds`, `rightPanelTabs`, `expandedGraphIds`,
   * `savedNodeIds`) are recorded, because deleting a graph or prototype cascades
   * into them and undo has to put them back. So navigation has to say explicitly
   * that it is not an edit; see NON_RECORDABLE_TYPES in historyPolicy.js.
   *
   * @param {string} type - A non-recordable change type.
   * @param {*} updater - The value normally passed straight to `set`.
   */
  const navSet = (type, updater) => {
    api.setChangeContext({ type });
    return set(updater);
  };

  /**
   * `set` that declares a change context inline, for actions written as a single
   * `set(produce(...))` expression. Keeps them one expression instead of forcing
   * a block body just to call setChangeContext first.
   *
   * @param {string|Object} context - A change type, or a full context object.
   * @param {*} updater - The value normally passed straight to `set`.
   */
  const ctxSet = (context, updater) => {
    api.setChangeContext(typeof context === 'string' ? { type: context } : context);
    return set(updater);
  };

  // Start the timer initially
  startCleanupTimer();

  // Return both initial state and actions
  return {
    // Initialize with completely empty state - universe file is required
    graphs: new Map(),

    // PER-GRAPH VIEWPORT, HELD OUTSIDE THE GRAPH OBJECTS.
    //
    // Map<graphId, { panOffset: {x, y}, zoomLevel: number }>. Pan and zoom used
    // to live on the graph itself, which meant persisting them ran an Immer
    // produce over `draft.graphs` — replacing the whole graphs Map, whose
    // identity NodeCanvas subscribes to. Every settled gesture therefore cost a
    // full canvas re-render ~300ms after it ended, purely to record where the
    // camera was pointing.
    //
    // Nothing renders from this slice reactively: NodeCanvas reads it
    // imperatively when restoring a graph's view.
    //
    // NEVER SAVED. Where each web was last looked at lives only for the session:
    // it is not in the file, the save hash or Git, so a pan or zoom never saves
    // and never shows up in a commit. A web with no view here opens framed on
    // its largest cluster (viewPersistence.js). Reloading the same universe
    // (a Git pull) keeps the views of the webs it still has.
    graphViews: new Map(),
    // Prototypes explicitly protected from cleanup (e.g., local Orbit catalog)
    protectedPrototypeIds: new Set(),
    // Things and webs the universe's repository already holds (see
    // markDocumentSynced); orphan cleanup never deletes them.
    syncedDocumentIds: null,
    nodePrototypes: (() => {
      // Initialize with base "Thing" and "Connection" types
      const nodePrototypes = new Map();

      // Base "Thing" type
      const thingId = 'base-thing-prototype';
      nodePrototypes.set(thingId, {
        id: thingId,
        name: 'Thing',
        description: 'The base type for all things. Things are nodes, ideas, nouns, concepts, objects, whatever you want them to be. They will always be at the bottom of the abstraction stack. They are the "atoms" of your Redstring universe.',
        color: '#8B0000', // Dark red/maroon
        typeNodeId: null, // No parent type - this is the most basic type
        definitionGraphIds: [],
        isSpecificityChainNode: false, // Not part of any specificity chain
        hasSpecificityChain: false, // Does not define a specificity chain
        agentConfig: null // Agent configuration (null = not an agent)
      });

      // Base "Connection" type
      const connectionId = 'base-connection-prototype';
      nodePrototypes.set(connectionId, {
        id: connectionId,
        name: 'Connection',
        description: 'The base type for all connections. Connections are edges, relationships, verbs, actions, whatever you want them to be. They will always be at the bottom of the connection abstraction stack.',
        color: '#000000', // Black
        typeNodeId: null, // No parent type - this is the most basic connection type
        definitionGraphIds: [],
        isSpecificityChainNode: false, // Not part of any specificity chain
        hasSpecificityChain: false, // Does not define a specificity chain
        agentConfig: null // Agent configuration (null = not an agent)
      });

      return nodePrototypes;
    })(),
    edgePrototypes: defaultEdgePrototypes(),
    edges: new Map(),

    // Grace period tracking for soft deletion
    pendingDeletions: new Map(), // instanceId -> { timestamp, graphId, instanceData }
    gracePeriodMs: 5 * 60 * 1000, // 5 minutes in milliseconds

    openGraphIds: [],
    activeGraphId: null,
    activeDefinitionNodeId: null, // This now refers to a prototypeId
    // Default order: connections -> nodes -> closed. Unguarded before — a
    // throwing localStorage (private mode, blocked storage) took the whole
    // store construction down with it, not just this one preference.
    typeListMode: readStoredString(
      'redstring_typelist_mode',
      ['closed', 'node', 'connection', 'component'],
      'connection'
    ),
    rightPanelTabs: [{ type: 'home', isActive: true }],
    expandedGraphIds: new Set(),
    savedNodeIds: new Set(), // This now refers to prototype IDs
    savedGraphIds: new Set(), // This is based on the defining prototype ID

    // Durable wizard plans keyed by conversation/tab ID — persists across LLM context clears
    wizardPlansByConversation: {},  // { [conversationId]: { steps, graphId } }
    // Durable Goal Based mode goals, same keying — an open goal outlives the turn
    wizardGoalsByConversation: {},  // { [conversationId]: { goal, graphId } }

    // Pairs of things the user has said are NOT duplicates, keyed "idA|idB"
    // (ids sorted, so the key does not depend on which side the scan picked).
    // Persisted with the universe: "these two are different" is a judgement
    // about the universe, not about this browser or this sitting. Held as a
    // plain object so it round-trips through JSON untouched.
    mergeDismissals: {},  // { [pairKey]: true }

    // Universe file state
    isUniverseLoaded: false,
    isUniverseLoading: true, // Start in loading state
    universeLoadingError: null,
    hasUniverseFile: false,
    _isLoadingUniverse: false, // Internal lock to prevent concurrent loads
    _universeSlug: null, // Identity stamp: which universe this state belongs to

    // Storage mode settings
    storageMode: 'hybrid', // 'local', 'git', 'hybrid'
    gitSettings: {
      autoSync: false,
      defaultRemote: 'origin',
      syncOnSave: true
    },

    // Thing node ID for abstraction system
    thingNodeId: 'base-thing-prototype',

    // UI Settings
    connectionLabelSize: (() => {
      try {
        const saved = localStorage.getItem('redstring_connection_label_size');
        return saved === null ? 1.0 : parseFloat(saved);
      } catch (_) {
        return 1.0;
      }
    })(),
    showConnectionNames: (() => {
      try {
        const saved = localStorage.getItem('redstring_show_connection_names');
        return saved === null ? true : saved === 'true';
      } catch (_) {
        return true;
      }
    })(),
    connectionLabelColorMode: (() => {
      try {
        const saved = localStorage.getItem('redstring_connection_label_color_mode');
        return CONNECTION_LABEL_COLOR_MODES.includes(saved) ? saved : DEFAULT_CONNECTION_LABEL_COLOR_MODE;
      } catch (_) {
        return DEFAULT_CONNECTION_LABEL_COLOR_MODE;
      }
    })(),
    connectionLabelOuterRing: (() => {
      try {
        const saved = localStorage.getItem('redstring_connection_label_outer_ring');
        return saved === null ? DEFAULT_CONNECTION_LABEL_OUTER_RING : saved === 'true';
      } catch (_) {
        return DEFAULT_CONNECTION_LABEL_OUTER_RING;
      }
    })(),
    connectionLabelRingWidth: (() => {
      try {
        const saved = parseFloat(localStorage.getItem('redstring_connection_label_ring_width'));
        return Number.isFinite(saved) ? saved : DEFAULT_CONNECTION_LABEL_RING_WIDTH;
      } catch (_) {
        return DEFAULT_CONNECTION_LABEL_RING_WIDTH;
      }
    })(),
    connectionLabelMoveFade: (() => {
      try {
        // Reads the old zoom-only key as a fallback: the setting covered zoom
        // alone before it covered panning too, and a value already chosen under
        // the narrower name still expresses the same preference.
        const saved = localStorage.getItem('redstring_connection_label_move_fade')
          ?? localStorage.getItem('redstring_connection_label_zoom_fade');
        return CONNECTION_LABEL_MOVE_FADE_MODES.includes(saved) ? saved : DEFAULT_CONNECTION_LABEL_MOVE_FADE;
      } catch (_) {
        return DEFAULT_CONNECTION_LABEL_MOVE_FADE;
      }
    })(),
    connectionLabelTruncate: (() => {
      try {
        const saved = localStorage.getItem('redstring_connection_label_truncate');
        return saved === null ? DEFAULT_CONNECTION_LABEL_TRUNCATE : saved === 'true';
      } catch (_) {
        return DEFAULT_CONNECTION_LABEL_TRUNCATE;
      }
    })(),
    connectionLabelSprites: (() => {
      try {
        const saved = localStorage.getItem('redstring_connection_label_sprites');
        return saved === null ? DEFAULT_CONNECTION_LABEL_SPRITES : saved === 'true';
      } catch (_) {
        return DEFAULT_CONNECTION_LABEL_SPRITES;
      }
    })(),
    edgeGlowMode: (() => {
      try {
        const saved = localStorage.getItem('redstring_edge_glow_mode');
        if (EDGE_GLOW_MODES.includes(saved)) return saved;
        // The setting was a plain on/off switch before it had appearances, and
        // someone who turned the flares off meant it. Anything else — on, or
        // never touched — lands on the default rather than pinning them to the
        // cut-back appearance that was all the switch could offer.
        const legacy = localStorage.getItem('redstring_show_edge_glow');
        if (legacy === 'false') return 'off';
        return DEFAULT_EDGE_GLOW_MODE;
      } catch (_) {
        return DEFAULT_EDGE_GLOW_MODE;
      }
    })(),
    liftedThingShadow: (() => {
      try {
        const saved = localStorage.getItem('redstring_lifted_thing_shadow');
        return LIFTED_THING_SHADOW_MODES.includes(saved) ? saved : DEFAULT_LIFTED_THING_SHADOW;
      } catch (_) {
        return DEFAULT_LIFTED_THING_SHADOW;
      }
    })(),
    showZoomBar: (() => {
      try {
        const saved = localStorage.getItem('redstring_show_zoom_bar');
        if (saved !== null) return saved !== 'false';
        // Never chosen on this device. Phones and tablets have the pinch, so
        // the bar starts off there; turning it on in Settings is remembered.
        const { isMobile, isTablet } = getDeviceInfo();
        return !isMobile && !isTablet;
      } catch (_) {
        return true;
      }
    })(),
    zoomBarPosition: (() => {
      try {
        const saved = localStorage.getItem('redstring_zoom_bar_position');
        return ZOOM_BAR_POSITIONS.includes(saved) ? saved : DEFAULT_ZOOM_BAR_POSITION;
      } catch (_) {
        return DEFAULT_ZOOM_BAR_POSITION;
      }
    })(),
    edgeGlowIntensity: (() => {
      try {
        const saved = parseFloat(localStorage.getItem('redstring_edge_glow_intensity'));
        return Number.isFinite(saved) ? clampEdgeGlowIntensity(saved) : DEFAULT_EDGE_GLOW_INTENSITY;
      } catch (_) {
        return DEFAULT_EDGE_GLOW_INTENSITY;
      }
    })(),
    darkMode: (() => {
      try {
        const saved = localStorage.getItem('redstring_dark_mode');
        return saved === 'true';
      } catch (_) {
        return false;
      }
    })(),
    // What the canvas surface is drawn in: 'auto' follows dark mode, 'blueprint'
    // is a blue ground (utils/themeColors.js getCanvasSurface).
    canvasColor: (() => {
      try {
        const saved = localStorage.getItem('redstring_canvas_color');
        return CANVAS_COLORS.includes(saved) ? saved : 'auto';
      } catch (_) {
        return 'auto';
      }
    })(),
    showHoverPreview: (() => {
      try {
        const saved = localStorage.getItem('redstring_show_hover_preview');
        return saved === null ? true : saved === 'true';
      } catch (_) {
        return true;
      }
    })(),
    hoverPreviewZoomOnly: (() => {
      try {
        const saved = localStorage.getItem('redstring_hover_preview_zoom_only');
        return saved === null ? true : saved === 'true';
      } catch (_) {
        return true;
      }
    })(),
    showNodeControlPanel: (() => { try { const s = localStorage.getItem('redstring_show_node_cp'); return s === null ? false : s === 'true'; } catch (_) { return false; } })(),
    showMultipleNodesControlPanel: (() => { try { const s = localStorage.getItem('redstring_show_multi_node_cp'); return s === null ? true : s === 'true'; } catch (_) { return true; } })(),
    showConnectionControlPanel: (() => { try { const s = localStorage.getItem('redstring_show_connection_cp'); return s === 'true'; } catch (_) { return false; } })(),
    showGroupControlPanel: (() => { try { const s = localStorage.getItem('redstring_show_group_cp'); return s === 'true'; } catch (_) { return false; } })(),
    showEquationControlPanel: (() => { try { const s = localStorage.getItem('redstring_show_equation_cp'); return s === 'true'; } catch (_) { return false; } })(),
    showAbstractionControlPanel: (() => { try { const s = localStorage.getItem('redstring_show_abstraction_cp'); return s === 'true'; } catch (_) { return false; } })(),
    hoverPreviewSize: (() => {
      try {
        const saved = localStorage.getItem('redstring_hover_preview_size');
        const v = saved === null ? 1.0 : parseFloat(saved);
        return Number.isFinite(v) ? v : 1.0;
      } catch (_) {
        return 1.0;
      }
    })(),
    // Grid visualization settings
    gridSettings: (() => {
      try {
        const modeRaw = localStorage.getItem('redstring_grid_mode');
        const sizeRaw = localStorage.getItem('redstring_grid_size');
        const snapRaw = localStorage.getItem('redstring_grid_snap');
        const appearanceRaw = localStorage.getItem('redstring_grid_appearance');
        const allowed = new Set(['off', 'move', 'always']);
        const snapAllowed = new Set(['if-enabled', 'always', 'never']);
        const appearanceAllowed = new Set(['lattice', 'dot']);
        // 'hover' was this mode's name before the rename. It never tracked the
        // cursor — it showed the grid while a node was being dragged — so the
        // menu already called it "On Move" and only the stored value lagged.
        // Map it forward; without this the allow-list below would silently
        // reset an existing preference to 'off'.
        const modeStored = modeRaw === 'hover' ? 'move' : modeRaw;
        const mode = allowed.has(modeStored) ? modeStored : 'off';
        const snapMode = snapAllowed.has(snapRaw) ? snapRaw : 'if-enabled';
        const appearance = appearanceAllowed.has(appearanceRaw) ? appearanceRaw : 'lattice';
        let size = Number.parseInt(sizeRaw, 10);
        if (!Number.isFinite(size)) size = 200;
        size = Math.max(20, Math.min(400, Math.round(size)));
        return { mode, size, snapMode, appearance };
      } catch (_) {
        return { mode: 'off', size: 200, snapMode: 'if-enabled', appearance: 'lattice' };
      }
    })(),
    // Drag zoom settings
    dragZoomSettings: (() => {
      try {
        const enabledRaw = localStorage.getItem('redstring_drag_zoom_enabled');
        const amountRaw = localStorage.getItem('redstring_drag_zoom_amount');
        const enabled = enabledRaw ? enabledRaw === 'true' : true;
        let amount = parseFloat(amountRaw);
        if (!Number.isFinite(amount)) amount = 0.45;
        amount = Math.max(0.0, Math.min(0.9, amount));
        return { enabled, zoomAmount: amount };
      } catch (_) {
        return { enabled: true, zoomAmount: 0.45 };
      }
    })(),
    // Focus-on-select: zoom to frame a single node when it's selected. Persists to localStorage.
    focusOnSelectEnabled: (() => {
      try {
        const raw = localStorage.getItem('redstring_focus_on_select_enabled');
        return raw ? raw === 'true' : true;
      } catch (_) {
        return true;
      }
    })(),
    // The same, for a connection (its menu) and for a Thing-group or equation
    // (the whole group with its menu). Each has its own toggle in Settings.
    focusOnSelectConnectionsEnabled: (() => {
      try {
        const raw = localStorage.getItem('redstring_focus_on_select_connections_enabled');
        return raw ? raw === 'true' : true;
      } catch (_) {
        return true;
      }
    })(),
    focusOnSelectGroupsEnabled: (() => {
      try {
        const raw = localStorage.getItem('redstring_focus_on_select_groups_enabled');
        return raw ? raw === 'true' : true;
      } catch (_) {
        return true;
      }
    })(),
    // How tightly focus-on-select frames its target. A multiplier on the frame
    // zoom the canvas computes, not on the framing geometry: the pie-menu fit
    // that geometry encodes stays correct at every setting, and 1.0 is exactly
    // the tuned behaviour. Below 1 pulls back, above 1 moves in.
    focusOnSelectZoomAmount: (() => {
      try {
        const raw = parseFloat(localStorage.getItem('redstring_focus_on_select_zoom_amount'));
        if (!Number.isFinite(raw)) return 1.0;
        return Math.max(0.5, Math.min(1.5, raw));
      } catch (_) {
        return 1.0;
      }
    })(),
    // Connections visualization/layout settings
    autoLayoutSettings: getDefaultAutoLayoutSettings(),
    forceTunerSettings: getDefaultForceTunerSettings(),
    // Text appearance settings
    textSettings: (() => {
      try {
        return {
          fontSize: parseFloat(localStorage.getItem('redstring_text_font_size')) || 1.0,
          lineSpacing: parseFloat(localStorage.getItem('redstring_text_line_spacing')) || 1.0,
          nodeScale: parseFloat(localStorage.getItem('redstring_node_scale')) || 1.0,
          connectionWidth: parseFloat(localStorage.getItem('redstring_connection_width')) || 1.0,
          plusSignScale: parseFloat(localStorage.getItem('redstring_plus_sign_scale')) || 1.0,
          pieMenuScale: parseFloat(localStorage.getItem('redstring_pie_menu_scale')) || 1.0,
          groupTitleScale: parseFloat(localStorage.getItem('redstring_group_title_scale')) || 1.0,
          groupTitleGrow: localStorage.getItem('redstring_group_title_grow') === 'true',
          groupTitleGrowMax: parseFloat(localStorage.getItem('redstring_group_title_grow_max')) || 8.0,
        };
      } catch (_) {
        return { fontSize: 1.0, lineSpacing: 1.0, nodeScale: 1.0, connectionWidth: 1.0, plusSignScale: 1.0, pieMenuScale: 1.0, groupTitleScale: 1.0, groupTitleGrow: false, groupTitleGrowMax: 8.0 };
      }
    })(),

    // Keyboard and interaction settings
    keyboardSettings: (() => {
      try {
        const zoomSensitivityRaw = localStorage.getItem('redstring_keyboard_zoom_sensitivity');
        const panSensitivityRaw = localStorage.getItem('redstring_keyboard_pan_sensitivity');

        let zoomSensitivity = zoomSensitivityRaw !== null ? parseFloat(zoomSensitivityRaw) : 0.5;
        if (!Number.isFinite(zoomSensitivity)) zoomSensitivity = 0.5;
        zoomSensitivity = Math.max(0.0, Math.min(1.0, zoomSensitivity));

        let panSensitivity = panSensitivityRaw !== null ? parseFloat(panSensitivityRaw) : 0.5;
        if (!Number.isFinite(panSensitivity)) panSensitivity = 0.5;
        panSensitivity = Math.max(0.0, Math.min(1.0, panSensitivity));

        return { zoomSensitivity, panSensitivity };
      } catch (_) {
        return { zoomSensitivity: 0.5, panSensitivity: 0.5 };
      }
    })(),

    // Mouse / pointer interaction settings (apply to mouse + touch where relevant)
    mouseSettings: (() => {
      try {
        const middleRaw = localStorage.getItem('redstring_middle_mouse_zoom_enabled');
        const middleMouseZoomEnabled = middleRaw === 'true';
        const ndepRaw = localStorage.getItem('redstring_node_drag_edge_pan_enabled');
        const nodeDragEdgePanEnabled = ndepRaw === null ? true : ndepRaw === 'true';
        const cdepRaw = localStorage.getItem('redstring_connection_draw_edge_pan_enabled');
        const connectionDrawEdgePanEnabled = cdepRaw === null ? true : cdepRaw === 'true';
        const mepRaw = localStorage.getItem('redstring_marquee_edge_pan_enabled');
        const marqueeEdgePanEnabled = mepRaw === null ? true : mepRaw === 'true';
        const glideRaw = localStorage.getItem('redstring_mouse_glide_enabled');
        const glideEnabled = glideRaw === null ? true : glideRaw === 'true';
        // Versioned key: the default moved from 0.1 to the 0.5 midpoint and the
        // glide layer gained a mouse-specific base friction to match, so the
        // same number means a different coast under the new scale. Starting a
        // fresh key lets the recentred default apply instead of being overridden
        // by a value chosen against the old range.
        const glideStrengthRaw = localStorage.getItem('redstring_mouse_glide_strength_v2');
        let glideStrength = glideStrengthRaw !== null ? parseFloat(glideStrengthRaw) : 0.5;
        if (!Number.isFinite(glideStrength)) glideStrength = 0.5;
        glideStrength = Math.max(0.0, Math.min(1.0, glideStrength));
        const liftDelayRaw = localStorage.getItem('redstring_node_lift_delay');
        let nodeLiftDelay = liftDelayRaw !== null ? parseFloat(liftDelayRaw) : 250;
        if (!Number.isFinite(nodeLiftDelay)) nodeLiftDelay = 250;
        nodeLiftDelay = Math.max(50, Math.min(1000, nodeLiftDelay));
        return { middleMouseZoomEnabled, nodeDragEdgePanEnabled, connectionDrawEdgePanEnabled, marqueeEdgePanEnabled, glideEnabled, glideStrength, nodeLiftDelay };
      } catch (_) {
        return { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true, marqueeEdgePanEnabled: true, glideEnabled: true, glideStrength: 0.5, nodeLiftDelay: 250 };
      }
    })(),

    // Game controller settings. Deliberately just the scheme for now — the
    // per-input tuning (deadzones, stick curves, repeat rates) lives as module
    // constants in useGamepad.js, because none of it is a user-facing choice
    // yet. The dropdown exists so additional schemes can be added later without
    // re-plumbing the setting; 'default' is the only one that ships today.
    gamepadSettings: {
      scheme: readStoredString('redstring_gamepad_scheme', ['default'], 'default'),
      // Every numeric tuning, loaded through GAMEPAD_TUNING so the ranges here
      // and the ranges setGamepadTuning validates against cannot drift apart.
      ...readGamepadTuning(),
      panelResizeBinding: readStoredString('redstring_gamepad_panel_resize_binding', ['stick', 'bumper'], 'stick'),
    },

    // Active input modality — flipped per-interaction by pointerdown listener.
    // 'mouse' enables hover affordances; 'touch' forces always-visible affordances
    // (e.g. connection arrow dots) and suppresses hover previews; 'gamepad' is a
    // discrete mode driven by a screen-centre crosshair rather than a pointer.
    // Session-only, not persisted: each pointerdown re-evaluates via
    // PointerEvent.pointerType, and any gamepad input flips it the other way.
    inputMode: 'mouse',

    // Touch interaction settings — sliders in [0, 1], 0.5 maps to the
    // current "good default" multiplier in the touch input layer.
    touchSettings: (() => {
      try {
        const zoomRaw = localStorage.getItem('redstring_touch_zoom_sensitivity');
        const panRaw = localStorage.getItem('redstring_touch_pan_sensitivity');

        let zoomSensitivity = zoomRaw !== null ? parseFloat(zoomRaw) : 0.7;
        if (!Number.isFinite(zoomSensitivity)) zoomSensitivity = 0.7;
        zoomSensitivity = Math.max(0.0, Math.min(1.0, zoomSensitivity));

        let panSensitivity = panRaw !== null ? parseFloat(panRaw) : 0.5;
        if (!Number.isFinite(panSensitivity)) panSensitivity = 0.5;
        panSensitivity = Math.max(0.0, Math.min(1.0, panSensitivity));

        const glideRaw = localStorage.getItem('redstring_touch_glide_enabled');
        const glideEnabled = glideRaw === null ? true : glideRaw === 'true';

        const glideStrengthRaw = localStorage.getItem('redstring_touch_glide_strength');
        let glideStrength = glideStrengthRaw !== null ? parseFloat(glideStrengthRaw) : 0.5;
        if (!Number.isFinite(glideStrength)) glideStrength = 0.5;
        glideStrength = Math.max(0.0, Math.min(1.0, glideStrength));

        // Versioned key: the slider's scale was recentred (its midpoint went
        // from 6.5 to 5.2), so a value stored against the old range means a
        // different speed under the new one. Starting a fresh key lets the new
        // default actually apply instead of being overridden by a setting that
        // was chosen to compensate for the old range.
        const trackpadZoomRaw = localStorage.getItem('redstring_trackpad_zoom_sensitivity_v2');
        let trackpadZoomSensitivity = trackpadZoomRaw !== null ? parseFloat(trackpadZoomRaw) : 0.5;
        if (!Number.isFinite(trackpadZoomSensitivity)) trackpadZoomSensitivity = 0.5;
        trackpadZoomSensitivity = Math.max(0.1, Math.min(1.0, trackpadZoomSensitivity));

        const trackpadPanRaw = localStorage.getItem('redstring_trackpad_pan_sensitivity');
        let trackpadPanSensitivity = trackpadPanRaw !== null ? parseFloat(trackpadPanRaw) : 0.5;
        if (!Number.isFinite(trackpadPanSensitivity)) trackpadPanSensitivity = 0.5;
        trackpadPanSensitivity = Math.max(0.1, Math.min(1.0, trackpadPanSensitivity));

        const pinchGlideRaw = localStorage.getItem('redstring_touch_pinch_glide_enabled');
        const pinchGlideEnabled = pinchGlideRaw === null ? true : pinchGlideRaw === 'true';

        const pinchGlideStrengthRaw = localStorage.getItem('redstring_touch_pinch_glide_strength');
        let pinchGlideStrength = pinchGlideStrengthRaw !== null ? parseFloat(pinchGlideStrengthRaw) : 0.5;
        if (!Number.isFinite(pinchGlideStrength)) pinchGlideStrength = 0.5;
        pinchGlideStrength = Math.max(0.0, Math.min(1.0, pinchGlideStrength));

        const trackpadZoomGlideRaw = localStorage.getItem('redstring_trackpad_zoom_glide_enabled');
        const trackpadZoomGlideEnabled = trackpadZoomGlideRaw === null ? true : trackpadZoomGlideRaw === 'true';

        // Strength, like every other glide slider: higher = a longer coast.
        // This briefly shipped as a "friction" whose polarity ran opposite to
        // its neighbours, under `..._glide_friction`. Versioned key rather than
        // either of the two it replaces, because both hold values on scales
        // that mean something different now — one inverted, one from an older
        // range. An old value is ignored and the default applies.
        const trackpadZoomGlideStrengthRaw = localStorage.getItem('redstring_trackpad_zoom_glide_strength_v2');
        let trackpadZoomGlideStrength = trackpadZoomGlideStrengthRaw !== null ? parseFloat(trackpadZoomGlideStrengthRaw) : 0.5;
        if (!Number.isFinite(trackpadZoomGlideStrength)) trackpadZoomGlideStrength = 0.5;
        trackpadZoomGlideStrength = Math.max(0.0, Math.min(1.0, trackpadZoomGlideStrength));

        // Trackpad two-finger pan glide. Previously this rode on the Mouse
        // Glide setting, which meant a trackpad user had to hunt in the Mouse
        // section — and inherited that section's much shorter default coast.
        const trackpadPanGlideRaw = localStorage.getItem('redstring_trackpad_pan_glide_enabled');
        const trackpadPanGlideEnabled = trackpadPanGlideRaw === null ? true : trackpadPanGlideRaw === 'true';

        const trackpadPanGlideStrengthRaw = localStorage.getItem('redstring_trackpad_pan_glide_strength');
        let trackpadPanGlideStrength = trackpadPanGlideStrengthRaw !== null ? parseFloat(trackpadPanGlideStrengthRaw) : TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT;
        if (!Number.isFinite(trackpadPanGlideStrength)) trackpadPanGlideStrength = TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT;
        trackpadPanGlideStrength = Math.max(0.0, Math.min(1.0, trackpadPanGlideStrength));

        return { zoomSensitivity, panSensitivity, glideEnabled, glideStrength, trackpadZoomSensitivity, trackpadPanSensitivity, pinchGlideEnabled, pinchGlideStrength, trackpadZoomGlideEnabled, trackpadZoomGlideStrength, trackpadPanGlideEnabled, trackpadPanGlideStrength };
      } catch (_) {
        return { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadZoomSensitivity: 0.5, trackpadPanSensitivity: 0.5, pinchGlideEnabled: true, pinchGlideStrength: 0.5, trackpadZoomGlideEnabled: true, trackpadZoomGlideStrength: 0.5, trackpadPanGlideEnabled: true, trackpadPanGlideStrength: TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT };
      }
    })(),

    // Git Federation State
    gitConnection: (() => {
      // Load saved connection from localStorage
      const saved = localStorage.getItem('redstring_git_connection');
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (e) {
          console.warn('[GraphStore] Failed to parse saved Git connection:', e);
        }
      }
      return null;
    })(),
    gitSyncEngine: null, // Will be set by UniverseManager component
    gitSourceOfTruth: (() => {
      // Load saved source of truth from localStorage
      const saved = localStorage.getItem('redstring_git_source_of_truth');
      return saved === 'git' ? 'git' : 'local'; // Default to 'local'
    })(),

    // Panel State
    leftPanelExpanded: false,
    rightPanelExpanded: false,
    // Force UI mapping
    _triggerGraphRefresh: () => set((state) => ({ _refreshTick: (state._refreshTick || 0) + 1 })),

    // --- Actions --- (Operating on plain data)

    // ─── PANEL LAYOUT ────────────────────────────────────────────────────────────
    // Opening a panel while panels are EXCLUSIVE closes the other one here, in
    // the store, so every open path gets it — not just the toggle buttons.
    // Callers like the node double-tap/double-click only ask for the right
    // panel; without this the two panels end up open together and NodeCanvas's
    // exclusivity effect closes the right one right back.
    //
    // Two things make panels exclusive, and they are exclusive for the same
    // reason rather than by coincidence: a window below
    // EXCLUSIVE_PANEL_MODE_THRESHOLD has no room for two, and a game controller
    // has no room for two either — not on screen, but in the hand. The d-pad is
    // the panels' instrument and it is one instrument, so it has to have one
    // unambiguous answer to "which panel am I in". See useGamepad's d-pad block.
    //
    // Note this is the exclusivity RULE only. Controller mode deliberately does
    // NOT adopt the rest of the narrow-window layout: panels keep pushing the
    // canvas rather than overlaying it, because the crosshair is centred on the
    // canvas the panels leave behind, and an overlaying panel would sit on top
    // of the reticle.
    /**
     * Sets whether the left panel is expanded. While panels are exclusive,
     * opening it closes the right panel.
     * @param {boolean} expanded
     */
    setLeftPanelExpanded: (expanded) => set(state => (
      expanded && panelsAreExclusive(state)
        ? { leftPanelExpanded: true, rightPanelExpanded: false }
        : { leftPanelExpanded: expanded }
    )),
    /** @param {boolean} expanded */
    setRightPanelExpanded: (expanded) => set(state => (
      expanded && panelsAreExclusive(state)
        ? { rightPanelExpanded: true, leftPanelExpanded: false }
        : { rightPanelExpanded: expanded }
    )),
    /** Toggles the left panel open/closed. */
    toggleLeftPanel: () => set(state => (
      !state.leftPanelExpanded && panelsAreExclusive(state)
        ? { leftPanelExpanded: true, rightPanelExpanded: false }
        : { leftPanelExpanded: !state.leftPanelExpanded }
    )),
    /** Toggles the right panel open/closed. */
    toggleRightPanel: () => set(state => (
      !state.rightPanelExpanded && panelsAreExclusive(state)
        ? { rightPanelExpanded: true, leftPanelExpanded: false }
        : { rightPanelExpanded: !state.rightPanelExpanded }
    )),

    // ─── GROUP MANAGEMENT ────────────────────────────────────────────────────────

    /**
     * Creates a new visual group within a graph, optionally pre-populated with member instances.
     *
     * Groups are visual clusters of node instances. They store semantic metadata for RDF
     * relationship tracking. Returns the new group ID.
     *
     * @param {string} graphId - ID of the graph to create the group in.
     * @param {Object} [options]
     * @param {string} [options.name='Group'] - Display name for the group.
     * @param {string} [options.color='#8B0000'] - Hex color for the group border.
     * @param {string[]} [options.memberInstanceIds=[]] - Instance IDs to include as initial members.
     * @param {Object} [contextOptions] - Save context flags (isDragging, phase, etc.).
     * @returns {string|null} The new group ID, or null if the graph was not found.
     */
    createGroup: (graphId, { name = 'Group', color = '#8B0000', memberInstanceIds = [], format } = {}, contextOptions = {}) => {
      api.setChangeContext({ type: 'group_create', target: 'group', ...contextOptions });
      let createdGroupId = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph) {
          console.warn(`[createGroup] Graph ${graphId} not found.`);
          return;
        }
        if (!graph.groups) graph.groups = new Map();
        const id = uuidv4();

        // Create group with semantic metadata for RDF/OWL integration
        const groupData = {
          id,
          name,
          color,
          memberInstanceIds: Array.from(new Set(memberInstanceIds)),
          // Shown as this format instead of as its Things (formats/; 'formula').
          ...(format ? { format } : {}),
          semanticMetadata: {
            type: 'Group',
            relationships: memberInstanceIds.map(memberId => ({
              predicate: 'memberOf',
              subject: memberId,
              object: id,
              source: 'redstring-grouping'
            })),
            createdAt: new Date().toISOString(),
            lastModified: new Date().toISOString()
          }
        };

        graph.groups.set(id, groupData);
        createdGroupId = id;
      }));
      return createdGroupId;
    },

    /**
     * Applies an Immer recipe function to a group, mutating it in place.
     *
     * Automatically updates `semanticMetadata.lastModified` and syncs the RDF
     * relationship list when membership changes.
     *
     * @param {string} graphId - ID of the graph containing the group.
     * @param {string} groupId - ID of the group to update.
     * @param {function} recipe - Immer recipe: `(group) => { group.name = '...'; }`.
     * @param {Object} [contextOptions] - Save context flags.
     */
    updateGroup: (graphId, groupId, recipe, contextOptions = {}) => {
      // An open box's group only exists in the view; its name and color are the
      // Thing's, and how it is shown (format) is its node's.
      if (anchorIdFromOpenGroupId(groupId)) {
        const view = get().graphs.get(graphId);
        const state = get();
        const anchorOwner = openOwnerOf(state, graphId, anchorIdFromOpenGroupId(groupId));
        const ownerGraphId = anchorOwner?.graphId || graphId;
        const anchorId = anchorOwner?.instanceId || anchorIdFromOpenGroupId(groupId);
        const anchor = state.graphs.get(ownerGraphId)?.instances?.get(anchorId);
        const prototype = anchor ? state.nodePrototypes.get(anchor.prototypeId) : null;
        if (!view || !prototype) return;
        const standIn = {
          id: groupId, name: prototype.name, color: prototype.color, linkedNodePrototypeId: prototype.id, memberInstanceIds: [],
          ...(anchor.format ? { format: anchor.format } : {}),
          ...(anchor.linkedFormat ? { linkedFormat: anchor.linkedFormat } : {}),
          // Its formula's size is its node's (see moveFormat).
          ...(anchor.sizeMul > 0 && anchor.sizeMul !== 1 ? { formulaSize: anchor.sizeMul } : {}),
        };
        const sizeBefore = standIn.formulaSize || null;
        recipe(standIn);
        const nameChanged = standIn.name !== prototype.name;
        const colorChanged = standIn.color !== prototype.color;
        const formatChanged = FORMAT_KEYS.some(key => (standIn[key] || null) !== (anchor[key] || null))
          || (standIn.formulaSize || null) !== sizeBefore;
        if (!nameChanged && !colorChanged && !formatChanged) return;
        api.setChangeContext({ type: 'group_update', target: 'group', groupId, ...contextOptions });
        return set(produce((draft) => {
          if (nameChanged || colorChanged) syncNodeGroupIdentity(draft, standIn, nameChanged, colorChanged);
          const draftAnchor = draft.graphs.get(ownerGraphId)?.instances?.get(anchorId);
          if (formatChanged && draftAnchor) {
            moveFormat({ format: standIn.format, linkedFormat: standIn.linkedFormat, formulaSize: standIn.formulaSize, memberInstanceIds: [] }, draftAnchor);
          }
        }));
      }
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_update', target: 'group', groupId, ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) return;
        const group = graph.groups.get(groupId);
        if (!group) return;

        // Store original values for change tracking
        const originalName = group.name;
        const originalColor = group.color;
        const originalMemberIds = [...group.memberInstanceIds];

        recipe(group);

        // Update semantic metadata on changes
        if (!group.semanticMetadata) {
          group.semanticMetadata = {
            type: 'Group',
            relationships: [],
            createdAt: new Date().toISOString(),
            lastModified: new Date().toISOString()
          };
        }

        // Update relationships if membership changed
        if (JSON.stringify(originalMemberIds) !== JSON.stringify(group.memberInstanceIds)) {
          group.semanticMetadata.relationships = group.memberInstanceIds.map(memberId => ({
            predicate: 'memberOf',
            subject: memberId,
            object: groupId,
            source: 'redstring-grouping'
          }));
        }

        // Update lastModified timestamp
        group.semanticMetadata.lastModified = new Date().toISOString();

        // Log changes for semantic integration
        const nameChanged = originalName !== group.name;
        const colorChanged = originalColor !== group.color;
        if (nameChanged) {
          console.log(`[updateGroup] Group ${groupId} renamed from "${originalName}" to "${group.name}"`);
        }

        syncNodeGroupIdentity(draft, group, nameChanged, colorChanged);
      }));
    },

    /**
     * Adds instances to a group and to every group containing it, transitively.
     * See `addMembersWithAncestors` for why the propagation is mandatory.
     *
     * @param {string} graphId - ID of the graph containing the group.
     * @param {string} groupId - ID of the group to add to.
     * @param {string[]} instanceIds - Instance IDs to add.
     * @param {Object} [contextOptions] - Save context flags.
     */
    addInstancesToGroup: (graphId, groupId, instanceIds, contextOptions = {}) => {
      // Adding to an open box puts the nodes into its definition.
      const openAnchorId = anchorIdFromOpenGroupId(groupId);
      if (openAnchorId) return get().moveInstancesIntoOpenDefinition(graphId, openAnchorId, instanceIds, contextOptions);
      // A group inside an open box lives in that box's definition: what joins it
      // moves in there first, then joins it there.
      const box = groupBoxOf(get(), graphId, groupId);
      if (box) {
        return api.withHistoryTransaction('Added to group', () => {
          get().moveInstancesIntoOpenDefinition(graphId, box.anchorId, instanceIds, contextOptions);
          const defInstances = get().graphs.get(box.defGraphId)?.instances;
          const inside = (instanceIds || []).map(storedIdOf).filter(id => defInstances?.has(id));
          if (inside.length) get().addInstancesToGroup(box.defGraphId, storedGroupIdOf(groupId), inside, contextOptions);
        });
      }
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_update', target: 'group', groupId, ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) return;
        addMembersWithAncestors(graph, groupId, (instanceIds || []).map(storedIdOf));
      }));
    },

    /**
     * Removes instances from a group and from every group nested inside it.
     * See `removeMembersWithDescendants`. Does not delete the instances
     * themselves — they just stop being members.
     *
     * @param {string} graphId - ID of the graph containing the group.
     * @param {string} groupId - ID of the group to remove from.
     * @param {string[]} instanceIds - Instance IDs to remove.
     * @param {Object} [contextOptions] - Save context flags.
     */
    removeInstancesFromGroup: (graphId, groupId, instanceIds, contextOptions = {}) => {
      // Nodes leave an open box only by being deleted from its definition.
      if (anchorIdFromOpenGroupId(groupId)) return;
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_update', target: 'group', groupId, ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) return;
        removeMembersWithDescendants(graph, groupId, (instanceIds || []).map(storedIdOf));
      }));
    },

    /**
     * Name/color/membership in one transaction, with membership routed through
     * the propagating helpers. Exists for the agent + MCP paths, which arrive
     * with all of it at once and would otherwise split a single op into three
     * separate store writes (and three undo entries).
     *
     * @param {string} graphId
     * @param {string} groupId
     * @param {{name?: string, color?: string, addMemberIds?: string[], removeMemberIds?: string[]}} updates
     * @param {Object} [contextOptions] - Save context flags.
     */
    updateGroupWithMembers: (graphId, groupId, updates = {}, contextOptions = {}) => {
      // An open box: its name and color are its Thing's, and a node joins it by
      // moving into its definition. One leaves only by being deleted there.
      if (anchorIdFromOpenGroupId(groupId)) {
        const { name, color, addMemberIds = [] } = updates;
        return api.withHistoryTransaction('Updated group', () => {
          if (name || color) {
            get().updateGroup(graphId, groupId, (g) => { if (name) g.name = name; if (color) g.color = color; }, contextOptions);
          }
          if (addMemberIds?.length) get().addInstancesToGroup(graphId, groupId, addMemberIds, contextOptions);
        });
      }
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_update', target: 'group', groupId, ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        const group = graph?.groups?.get(groupId);
        if (!group) return;

        const { name, color, addMemberIds, removeMemberIds } = updates;
        const nameChanged = name !== undefined && name !== null && name !== group.name;
        const colorChanged = color !== undefined && color !== null && color !== group.color;
        if (nameChanged) group.name = name;
        if (colorChanged) group.color = color;

        if (addMemberIds?.length) addMembersWithAncestors(graph, groupId, addMemberIds.map(storedIdOf));
        if (removeMemberIds?.length) removeMembersWithDescendants(graph, groupId, removeMemberIds.map(storedIdOf));

        syncNodeGroupIdentity(draft, group, nameChanged, colorChanged);
      }));
    },

    /**
     * Removes a group from a graph, restoring all member instances to ungrouped state.
     *
     * Clears `isGroupAnchor` and `anchorForGroupId` flags from the anchor instance.
     *
     * @param {string} graphId - ID of the graph containing the group.
     * @param {string} groupId - ID of the group to delete.
     * @param {Object} [contextOptions] - Save context flags.
     */
    /**
     * Delete a group and everything in it, as one undo step: its Things, its
     * anchor, every group inside it (a formula's parts) with theirs, and every
     * connection touching any of them. What deleteGroup leaves standing
     * (ungrouping), this takes with it.
     */
    deleteGroupAndContents: (graphId, groupId, contextOptions = {}) => {
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_delete', target: 'group', ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        const group = graph?.groups?.get(groupId);
        if (!group) return;
        const instanceIds = new Set(group.memberInstanceIds || []);
        if (group.anchorInstanceId) instanceIds.add(group.anchorInstanceId);
        // A group is inside when all its Things are (and so its anchor goes too).
        const groupIds = new Set([groupId]);
        for (let grew = true; grew;) {
          grew = false;
          for (const [id, g] of graph.groups) {
            if (groupIds.has(id) || !g.memberInstanceIds?.length) continue;
            if (!g.memberInstanceIds.every(m => instanceIds.has(m))) continue;
            groupIds.add(id);
            if (g.anchorInstanceId) instanceIds.add(g.anchorInstanceId);
            grew = true;
          }
        }
        const edgeIds = new Set();
        for (const [edgeId, edge] of draft.edges) if (edgeTouches(edge, instanceIds)) edgeIds.add(edgeId);
        edgeIds.forEach(edgeId => draft.edges.delete(edgeId));
        dropEdgeIdsEverywhere(draft, edgeIds);
        instanceIds.forEach((id) => {
          graph.instances.delete(id);
          draft.pendingDeletions?.delete(id);
        });
        groupIds.forEach(id => graph.groups.delete(id));
        // Out of any group it sat in.
        for (const g of graph.groups.values()) {
          if (g.memberInstanceIds?.some(m => instanceIds.has(m))) {
            g.memberInstanceIds = g.memberInstanceIds.filter(m => !instanceIds.has(m));
          }
        }
      }));
    },

    deleteGroup: (graphId, groupId, contextOptions = {}) => {
      // An open box's group is the view of an open node: removing it closes the node.
      const openAnchorId = anchorIdFromOpenGroupId(groupId);
      if (openAnchorId) return get().closeDefinitionInPlace(graphId, openAnchorId, contextOptions);
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_delete', target: 'group', ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) return;
        const group = graph.groups.get(groupId);
        if (!group) return;

        // Clean up anchor instance and its edges (thing groups only)
        if (group.anchorInstanceId && graph.instances?.has(group.anchorInstanceId)) {
          const anchorId = group.anchorInstanceId;
          // Remove edges connected to the anchor
          const edgesToRemove = [];
          draft.edges.forEach((edge, edgeId) => {
            if (edge.sourceId === anchorId || edge.destinationId === anchorId) {
              edgesToRemove.push(edgeId);
            }
          });
          edgesToRemove.forEach(edgeId => {
            draft.edges.delete(edgeId);
            if (graph.edgeIds) {
              const idx = graph.edgeIds.indexOf(edgeId);
              if (idx > -1) graph.edgeIds.splice(idx, 1);
            }
          });
          graph.instances.delete(anchorId);
          // Left in a group it was in, it pointed at nothing.
          dropGroupMember(graph, anchorId);
        }

        graph.groups.delete(groupId);
      }));
    },

    /**
     * Repairs anchor instances that no longer anchor anything.
     *
     * An anchor is hidden from the node layer unconditionally while it's flagged, so any
     * instance left holding the flag without a group that names it back renders invisible
     * forever — except as the single selection, which takes a render path that doesn't
     * check the flag. Three ways in, two outcomes:
     *
     * - **Group gone entirely** (lost without going through `deleteGroup`/`combineNodeGroup`
     *   — a stale save, a non-canonical mutation path): the anchor is removed with its edges,
     *   as it would have been had the group been deleted properly.
     * - **Group alive but anchored elsewhere**, or **flagged with no `anchorForGroupId` at
     *   all** (the latter round-trips through save/load intact, since the reader only
     *   restores a non-null group id): the instance is demoted to a plain node instead of
     *   deleted. It's a real node carrying real edges — the group it used to represent is
     *   still on the canvas under its own anchor, so destroying this one would take the
     *   user's connections with it. Demoting surfaces it and keeps them.
     *
     * This is the single-graph, proactive counterpart to `ensureGroupAnchor`'s repairs.
     *
     * @param {string} graphId - ID of the graph to sweep.
     */
    cleanupOrphanedGroupAnchors: (graphId) => {
      api.setChangeContext({ type: 'cleanup', graphId });
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.instances) return;

        const orphanedAnchors = [];
        const strandedAnchors = [];
        for (const [instId, inst] of graph.instances.entries()) {
          if (!inst.isGroupAnchor) continue;
          if (!inst.anchorForGroupId) {
            strandedAnchors.push(instId);
          } else if (!graph.groups?.has(inst.anchorForGroupId)) {
            orphanedAnchors.push(instId);
          } else if (graph.groups.get(inst.anchorForGroupId).anchorInstanceId !== instId) {
            strandedAnchors.push(instId);
          }
        }

        strandedAnchors.forEach(instId => {
          const inst = graph.instances.get(instId);
          const staleGroupId = inst.anchorForGroupId;
          delete inst.isGroupAnchor;
          delete inst.anchorForGroupId;
          const why = staleGroupId ? `group ${staleGroupId} anchors a different instance` : 'no anchorForGroupId';
          console.log(`[cleanupOrphanedGroupAnchors] Demoted stranded anchor ${instId} to a plain node (${why})`);
        });

        if (orphanedAnchors.length === 0) return;

        orphanedAnchors.forEach(instId => {
          const edgesToRemove = [];
          draft.edges.forEach((edge, edgeId) => {
            if (edge.sourceId === instId || edge.destinationId === instId) {
              edgesToRemove.push(edgeId);
            }
          });
          edgesToRemove.forEach(edgeId => {
            draft.edges.delete(edgeId);
            if (graph.edgeIds) {
              const idx = graph.edgeIds.indexOf(edgeId);
              if (idx > -1) graph.edgeIds.splice(idx, 1);
            }
          });
          const anchorGroupId = graph.instances.get(instId)?.anchorForGroupId;
          graph.instances.delete(instId);
          dropGroupMember(graph, instId);
          console.log(`[cleanupOrphanedGroupAnchors] Removed orphaned anchor instance ${instId} (group ${anchorGroupId} no longer exists)`);
        });
      }));
    },

    /**
     * Ensures a group has a valid anchor instance, creating one or reassigning as needed.
     *
     * An anchor instance is the group's "representative" node on the canvas — it remains
     * visible when the group is collapsed. If `preferredAnchorInstanceId` is provided
     * and belongs to the group, it is promoted; otherwise the first member is used.
     *
     * @param {string} graphId - ID of the graph containing the group.
     * @param {string} groupId - ID of the group to anchor.
     * @param {Object} [options]
     * @param {string} [options.preferredAnchorInstanceId] - Instance ID to prefer as anchor.
     * @param {Object} [options] - Remaining keys are passed as contextOptions.
     */
    ensureGroupAnchor: (graphId, groupId, { preferredAnchorInstanceId, ...contextOptions } = {}) => {
      // An open box's anchor is the open node itself; there is nothing to repair.
      if (anchorIdFromOpenGroupId(groupId)) return anchorIdFromOpenGroupId(groupId);
      api.setChangeContext({ type: 'group_anchor_repair', target: 'group', groupId, ...contextOptions });
      let anchorId = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) return;
        const group = graph.groups.get(groupId);
        if (!group) return;
        // Only node-groups (linked to a prototype) get an anchor.
        if (!group.linkedNodePrototypeId) return;
        // Already has a valid anchor instance? Nothing to do but seed the memberless
        // shell origin (keeps this idempotent).
        if (group.anchorInstanceId && graph.instances?.has(group.anchorInstanceId)) {
          anchorId = group.anchorInstanceId;
          seedEmptyPlaceholderOrigin(graph, group, graph.instances.get(anchorId));
          return;
        }
        const prototype = draft.nodePrototypes.get(group.linkedNodePrototypeId);
        if (!prototype) {
          console.warn(`[ensureGroupAnchor] Prototype ${group.linkedNodePrototypeId} not found for group ${groupId}.`);
          return;
        }
        if (!graph.instances) graph.instances = new Map();

        // Adopt an existing instance as the anchor when asked (node→node-group conversion
        // reuses the original node so its edges survive instead of being deleted with it).
        const preferred = preferredAnchorInstanceId ? graph.instances.get(preferredAnchorInstanceId) : null;
        if (preferred && preferred.prototypeId === group.linkedNodePrototypeId) {
          preferred.isGroupAnchor = true;
          preferred.anchorForGroupId = groupId;
          group.anchorInstanceId = preferredAnchorInstanceId;
          anchorId = preferredAnchorInstanceId;
          seedEmptyPlaceholderOrigin(graph, group, preferred);
          console.log(`[ensureGroupAnchor] Adopted instance ${anchorId} as anchor for node-group ${groupId}.`);
          return;
        }

        // Reclaim an instance that already believes it anchors this group before minting
        // a new one. The group's `anchorInstanceId` can go missing or dangle (a stale save,
        // a non-canonical mutation path) while the instance it used to name is still sitting
        // in the graph flagged and carrying the group's edges. Minting past it strands that
        // instance: flagged, so the node layer hides it unconditionally, but no longer the
        // group's anchor, so neither the group shell nor the orphan sweep accounts for it —
        // an invisible node that appears only while it's the single selection. Reclaiming
        // also keeps its edges, which a fresh anchor would leave pointing at the ghost.
        let reclaimed = null;
        for (const inst of graph.instances.values()) {
          if (inst.anchorForGroupId !== groupId) continue;
          if (inst.prototypeId !== group.linkedNodePrototypeId) continue;
          reclaimed = inst;
          // No break: instances iterate oldest-first, and the newest flagged duplicate is
          // the one the most recent repair produced.
        }
        if (reclaimed) {
          reclaimed.isGroupAnchor = true;
          group.anchorInstanceId = reclaimed.id;
          anchorId = reclaimed.id;
          seedEmptyPlaceholderOrigin(graph, group, reclaimed);
          console.log(`[ensureGroupAnchor] Reclaimed stranded anchor ${anchorId} for node-group ${groupId}.`);
          return;
        }

        // Position the anchor at the member centroid (fall back to the group's own coords).
        let anchorX = group.x ?? 0, anchorY = group.y ?? 0;
        const memberInstances = (group.memberInstanceIds || [])
          .map(id => graph.instances.get(id))
          .filter(Boolean);
        if (memberInstances.length > 0) {
          const totals = memberInstances.reduce((acc, inst) => {
            acc.x += inst.x ?? 0;
            acc.y += inst.y ?? 0;
            return acc;
          }, { x: 0, y: 0 });
          anchorX = totals.x / memberInstances.length;
          anchorY = totals.y / memberInstances.length;
        }

        anchorId = uuidv4();
        graph.instances.set(anchorId, {
          id: anchorId,
          prototypeId: group.linkedNodePrototypeId,
          x: anchorX,
          y: anchorY,
          scale: 1,
          isGroupAnchor: true,
          anchorForGroupId: groupId
        });
        group.anchorInstanceId = anchorId;
        seedEmptyPlaceholderOrigin(graph, group, graph.instances.get(anchorId));
        console.log(`[ensureGroupAnchor] Created anchor ${anchorId} for node-group ${groupId}.`);
      }));
      return anchorId;
    },

    /**
     * Converts a plain group into a node-group: associates it with a node prototype so the
     * group renders as a "thing" with an expandable interior.
     *
     * If `createNewPrototype` is true, creates a new prototype with `newPrototypeName`/
     * `newPrototypeColor`; otherwise links the group to the existing `nodePrototypeId`.
     * The group's anchor instance is converted to represent the prototype.
     *
     * @param {string} graphId - Graph containing the group.
     * @param {string} groupId - Group to convert.
     * @param {string} nodePrototypeId - Prototype to link (ignored if createNewPrototype=true).
     * @param {boolean} [createNewPrototype=false] - Create a new prototype instead of linking an existing one.
     * @param {string} [newPrototypeName=''] - Name for the new prototype (requires createNewPrototype=true).
     * @param {string} [newPrototypeColor='#8B0000'] - Color for the new prototype.
     * @param {Object} [contextOptions] - Save context flags.
     */
    convertGroupToNodeGroup: (graphId, groupId, nodePrototypeId, createNewPrototype = false, newPrototypeName = '', newPrototypeColor = '#8B0000', contextOptions = {}) => {
      if (anchorIdFromOpenGroupId(groupId)) return;
      api.setChangeContext({ type: 'group_convert', target: 'group', ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) {
          console.warn(`[convertGroupToNodeGroup] Graph ${graphId} not found or has no groups.`);
          return;
        }
        const group = graph.groups.get(groupId);
        if (!group) {
          console.warn(`[convertGroupToNodeGroup] Group ${groupId} not found.`);
          return;
        }

        let prototypeId = nodePrototypeId;
        let definitionIndex = 0;

        // Create new prototype if requested
        if (createNewPrototype) {
          prototypeId = uuidv4();
          const newPrototype = {
            id: prototypeId,
            name: newPrototypeName || group.name || 'Untitled',
            description: '',
            picture: '',
            color: newPrototypeColor || group.color || '#8B0000',
            definitionGraphIds: [],
            agentConfig: null, // Agent configuration (null = not an agent)
            createdAt: new Date().toISOString()
          };
          draft.nodePrototypes.set(prototypeId, newPrototype);
          seedTypeRung(draft, prototypeId);
        }

        const prototype = draft.nodePrototypes.get(prototypeId);
        if (!prototype) {
          console.warn(`[convertGroupToNodeGroup] Node prototype ${prototypeId} not found.`);
          return;
        }

        // Create a new definition graph from the group's members
        const defGraphId = uuidv4();
        const defGraphData = {
          id: defGraphId,
          name: prototype.name || 'New Thing',
          description: '',
          picture: null,
          color: prototype.color || NODE_DEFAULT_COLOR,
          directed: true,
          instances: new Map(),
          groups: new Map(),
          edgeIds: [],
          definingNodeIds: [prototypeId],
        };

        // Copy member nodes as instances in the definition graph and track mapping
        const instanceIdMap = new Map();
        const memberInstances = [];

        (group.memberInstanceIds || []).forEach(instId => {
          const inst = graph.instances?.get(instId);
          if (inst) {
            memberInstances.push({ instId, instance: inst });
          }
        });

        // Validate: don't create empty definition graphs
        if (memberInstances.length === 0) {
          console.warn(`[convertGroupToNodeGroup] Group ${groupId} has no valid members. Aborting conversion to prevent empty definition.`);
          return;
        }

        // Linking to a definition the Thing already has (the same equation placed
        // again): no second definition web, the group reads as that one.
        const reuseIndex = contextOptions.useDefinitionIndex;
        const reuseGraphId = Number.isInteger(reuseIndex) ? prototype.definitionGraphIds?.[reuseIndex] : null;
        const reusing = !!reuseGraphId && draft.graphs.has(reuseGraphId);
        if (reusing) definitionIndex = reuseIndex;
        if (!reusing) {
          memberInstances.forEach(({ instId, instance }) => {
            const newInstId = uuidv4();
            instanceIdMap.set(instId, newInstId);
            defGraphData.instances.set(newInstId, {
              id: newInstId,
              prototypeId: instance.prototypeId,
              x: instance.x,
              y: instance.y,
              scale: instance.scale || 1.0,
              ...(instance.labels ? { labels: { ...instance.labels } } : {})
            });
          });

          // Copy edges between group members to the definition graph with remapped instance IDs
          const memberInstIds = new Set(group.memberInstanceIds || []);
          graph.edgeIds?.forEach(edgeId => {
            const edge = draft.edges.get(edgeId);
            if (!edge) return;

            const sourceMapped = memberInstIds.has(edge.sourceId) ? instanceIdMap.get(edge.sourceId) : null;
            const destMapped = memberInstIds.has(edge.destinationId) ? instanceIdMap.get(edge.destinationId) : null;

            if (sourceMapped && destMapped) {
              const newEdgeId = uuidv4();
              const normalizedDirectionality = normalizeEdgeDirectionality(edge.directionality);
              const newArrowsToward = new Set(normalizedDirectionality.arrowsToward || []);

              if (newArrowsToward.has(edge.sourceId)) {
                newArrowsToward.delete(edge.sourceId);
                newArrowsToward.add(sourceMapped);
              }
              if (newArrowsToward.has(edge.destinationId)) {
                newArrowsToward.delete(edge.destinationId);
                newArrowsToward.add(destMapped);
              }

              const newEdgeData = {
                ...edge,
                id: newEdgeId,
                sourceId: sourceMapped,
                destinationId: destMapped,
                directionality: {
                  ...normalizedDirectionality,
                  arrowsToward: newArrowsToward
                }
              };
              newEdgeData.graphId = defGraphId;

              if (Array.isArray(edge.definitionNodeIds)) {
                newEdgeData.definitionNodeIds = [...edge.definitionNodeIds];
              }
              if (edge.metadata && typeof edge.metadata === 'object') {
                try {
                  newEdgeData.metadata = JSON.parse(JSON.stringify(edge.metadata));
                } catch {
                  newEdgeData.metadata = { ...edge.metadata };
                }
              }

              draft.edges.set(newEdgeId, newEdgeData);
              defGraphData.edgeIds.push(newEdgeId);
            }
          });

          // The groups inside it go too (a formula's parentheses are Thing-groups
          // inside the equation's), or the definition holds each part's Thing
          // beside its own parts and no longer reads as what it was.
          copyGroupsInto(draft, {
            sourceGraph: graph,
            targetGraph: defGraphData,
            instanceIdMap,
            excludeGroupIds: [groupId],
          });

          draft.graphs.set(defGraphId, defGraphData);

          // Add definition to prototype
          if (!Array.isArray(prototype.definitionGraphIds)) {
            prototype.definitionGraphIds = [];
          }
          prototype.definitionGraphIds.push(defGraphId);
          definitionIndex = prototype.definitionGraphIds.length - 1;
        }

        // Update group with node-group properties
        group.linkedNodePrototypeId = prototypeId;
        group.linkedDefinitionIndex = definitionIndex;
        group.definitionFingerprint = contentFingerprint(draft, draft.graphs.get(reusing ? reuseGraphId : defGraphId));
        group.hasCustomLayout = false; // Start with default syncing
        // Identity now belongs to the prototype — the group mirrors it from here on.
        group.name = prototype.name;
        group.color = prototype.color;

        // Create an anchor instance for this thing-group (connection target)
        const anchorId = uuidv4();
        // Position at member centroid
        let anchorX = 0, anchorY = 0;
        if (memberInstances.length > 0) {
          const totals = memberInstances.reduce((acc, { instance }) => {
            acc.x += instance.x ?? 0;
            acc.y += instance.y ?? 0;
            return acc;
          }, { x: 0, y: 0 });
          anchorX = totals.x / memberInstances.length;
          anchorY = totals.y / memberInstances.length;
        }
        graph.instances.set(anchorId, {
          id: anchorId,
          prototypeId: prototypeId,
          x: anchorX,
          y: anchorY,
          scale: 1,
          isGroupAnchor: true,
          anchorForGroupId: groupId
        });
        group.anchorInstanceId = anchorId;

        console.log(`[convertGroupToNodeGroup] Converted group ${groupId} to node-group linked to prototype ${prototypeId}, definition ${definitionIndex}, anchor=${anchorId}`);
      }));
    },


    /**
     * Makes a group a Thing-group opened in place: its members become the
     * Thing's definition, the very instances, so their ids and connections
     * stay, and the Thing is opened in place where they stood. The box is that
     * definition: there is nothing to save or refresh.
     *
     * Same arguments as convertGroupToNodeGroup. `viewGraphId` may be any web the
     * group is seen in (it can live in a definition opened there).
     *
     * @returns {string|null} The Thing-group's id (`open:<node>` when opened in
     *   place), or null when it was refused (an empty group).
     */
    convertGroupToThingInPlace: (viewGraphId, groupId, nodePrototypeId, createNewPrototype = false, newPrototypeName = '', newPrototypeColor = '#8B0000', contextOptions = {}) => {
      const homeGraphId = groupHomeGraphId(get(), viewGraphId, groupId);
      groupId = storedGroupIdOf(groupId);
      return api.withHistoryTransaction('Converted to Thing-group', () => {
        get().convertGroupToNodeGroup(homeGraphId, groupId, nodePrototypeId, createNewPrototype, newPrototypeName, newPrototypeColor, contextOptions);
        const group = get().graphs.get(homeGraphId)?.groups?.get(groupId);
        if (!group?.linkedNodePrototypeId || !group.anchorInstanceId) return null;
        // Read as a definition the Thing has already (a formula's): the group is its copy.
        if (Number.isInteger(contextOptions.useDefinitionIndex)) return groupId;
        const boxId = get().openThingGroupInPlace(viewGraphId, groupId, contextOptions);
        if (!boxId) return groupId;
        // Thing-groups it holds that are still copies open in place inside it too.
        get().openCopiesInPlace(viewGraphId, boxId, contextOptions);
        return boxId;
      });
    },

    /**
     * Every copy-style Thing-group drawn inside a box (or anywhere in the web,
     * without one) made its Thing opened in place there, outermost first, until
     * none is left: opening one shows the copies its own definition holds (a
     * formula's parentheses inside parentheses). reopenThingGroupInPlace each.
     *
     * @param {string} viewGraphId
     * @param {string|null} [boxId] - An open box's group id, to stay inside it.
     */
    openCopiesInPlace: (viewGraphId, boxId = null, contextOptions = {}) => {
      api.withHistoryTransaction('Opened in place', () => {
        const tried = new Set();
        for (;;) {
          const view = projectGraphView(get(), viewGraphId);
          const box = boxId ? view?.groups?.get(boxId) : null;
          if (boxId && !box) return;
          const inBox = box ? new Set(box.memberInstanceIds || []) : null;
          const copies = [...(view?.groups?.values() || [])].filter(g => !g.isOpenDefinition && !tried.has(g.id)
            && g.linkedNodePrototypeId && g.anchorInstanceId && (!inBox || inBox.has(g.anchorInstanceId)));
          if (copies.length === 0) return;
          copies.sort((a, b) => (b.memberInstanceIds?.length || 0) - (a.memberInstanceIds?.length || 0));
          tried.add(copies[0].id);
          get().reopenThingGroupInPlace(viewGraphId, copies[0].id, contextOptions);
        }
      });
    },

    /**
     * A Thing-group just made from its group (convertGroupToNodeGroup, in the
     * same step), opened in place over its members. Its definition holds copies
     * of them; the members themselves go in instead, ids, connections and the
     * groups inside them kept, and its node opens on it where they stood. How
     * it is shown (a formula) moves to its node, as an open box's does.
     *
     * Only for one just made: a definition with a life of its own would lose
     * what it holds (reopenThingGroupInPlace is for those).
     *
     * @returns {string|null} `open:<node>`, or null when it isn't such a group.
     */
    openThingGroupInPlace: (viewGraphId, groupId, contextOptions = {}) => {
      const state = get();
      const homeGraphId = groupHomeGraphId(state, viewGraphId, groupId);
      groupId = storedGroupIdOf(groupId);
      const home = state.graphs.get(homeGraphId);
      const group = home?.groups?.get(groupId);
      if (!group?.linkedNodePrototypeId || !group.anchorInstanceId || !home.instances?.has(group.anchorInstanceId)) return null;
      const anchorId = group.anchorInstanceId;
      const index = group.linkedDefinitionIndex ?? 0;
      const defGraphId = state.nodePrototypes.get(group.linkedNodePrototypeId)?.definitionGraphIds?.[index];
      if (!defGraphId || !state.graphs.has(defGraphId)) return null;

      const members = (group.memberInstanceIds || []).filter(id => id !== anchorId && home.instances.has(id));
      const memberSet = new Set(members);
      // The groups inside it go into the definition with their members, a
      // Thing-group's title node with it.
      const inside = [...home.groups.values()].filter(g => g.id !== groupId
        && g.memberInstanceIds?.length > 0
        && g.memberInstanceIds.every(id => memberSet.has(id)));
      for (const g of inside) {
        if (g.anchorInstanceId && g.anchorInstanceId !== anchorId && !memberSet.has(g.anchorInstanceId) && home.instances.has(g.anchorInstanceId)) {
          memberSet.add(g.anchorInstanceId);
          members.push(g.anchorInstanceId);
        }
      }

      return api.withHistoryTransaction('Opened in place', () => {
        api.setChangeContext({ type: 'group_convert', target: 'group', groupId, ...contextOptions });
        set(produce((draft) => {
          const def = draft.graphs.get(defGraphId);
          const graph = draft.graphs.get(homeGraphId);
          // Its copies out; the members themselves go in below.
          (def.edgeIds || []).forEach(id => draft.edges.delete(id));
          def.edgeIds = [];
          def.instances = new Map();
          def.groups = new Map();
          for (const g of inside) {
            const stored = graph.groups.get(g.id);
            graph.groups.delete(g.id);
            if (stored) def.groups.set(g.id, isDraft(stored) ? current(stored) : stored);
          }
          const anchor = graph.instances.get(anchorId);
          moveFormat(graph.groups.get(groupId), anchor);
          graph.groups.delete(groupId);
          delete anchor.isGroupAnchor;
          delete anchor.anchorForGroupId;
          // The definition's coordinates are the web's: each member stays where it stood.
          anchor.openDefinition = { index, offset: { x: 0, y: 0 } };
        }));
        get().moveInstancesIntoOpenDefinition(viewGraphId, anchorId, members, contextOptions);
        return openGroupId(anchorId);
      });
    },

    /**
     * A copy-style Thing-group (from before definitions opened in place, or a
     * copy of a definition other placements share) made its Thing opened in
     * place: combined into its definition as its Combine does
     * (collapseNodeGroupIntoDefinition decides what is saved), then opened
     * where it stood. What was in it is the definition's own Things now.
     *
     * @returns {string|null} `open:<node>`, or null.
     */
    reopenThingGroupInPlace: (viewGraphId, groupId, contextOptions = {}) => {
      const state = get();
      const homeGraphId = groupHomeGraphId(state, viewGraphId, groupId);
      groupId = storedGroupIdOf(groupId);
      const home = state.graphs.get(homeGraphId);
      const group = home?.groups?.get(groupId);
      if (!group?.linkedNodePrototypeId || !group.anchorInstanceId) return null;
      // Its definition holds the web it sits in: it would open inside itself, so it stays the copy.
      if (openInPlaceBlock(state.graphs, state.nodePrototypes, viewGraphId, group.anchorInstanceId, group.linkedDefinitionIndex ?? 0)) return null;
      const protoId = group.linkedNodePrototypeId;
      const definitionsBefore = state.nodePrototypes.get(protoId)?.definitionGraphIds?.length || 0;
      // Where its Things stood, so the definition opens there.
      let minX = Infinity, minY = Infinity;
      for (const id of group.memberInstanceIds || []) {
        const inst = home.instances?.get(id);
        if (!inst || id === group.anchorInstanceId) continue;
        minX = Math.min(minX, inst.x ?? 0); minY = Math.min(minY, inst.y ?? 0);
      }
      return api.withHistoryTransaction('Opened in place', () => {
        const nodeId = get().collapseNodeGroupIntoDefinition(viewGraphId, groupId, contextOptions);
        if (!nodeId) return null;
        const ids = get().nodePrototypes.get(protoId)?.definitionGraphIds || [];
        // Kept both (its definition changed elsewhere): the copy is the newest one.
        const index = ids.length > definitionsBefore ? ids.length - 1 : (group.linkedDefinitionIndex ?? 0);
        const def = get().graphs.get(ids[index]);
        let defX = Infinity, defY = Infinity;
        def?.instances?.forEach((inst) => { defX = Math.min(defX, inst.x ?? 0); defY = Math.min(defY, inst.y ?? 0); });
        const offset = Number.isFinite(minX) && Number.isFinite(defX) ? { x: minX - defX, y: minY - defY } : null;
        return get().openDefinitionInPlace(viewGraphId, nodeId, index, contextOptions, offset);
      });
    },

    // This action is deprecated. All loading now goes through loadUniverseFromFile.
    loadGraph: (graphInstance) => { },

    /**
     * Collapses a node-group back into a single node instance (the inverse of decompose).
     *
     * Removes all member instances and their edges from the graph, leaving only the anchor
     * instance. The anchor's prototype retains its definition graph.
     *
     * @param {string} graphId - Graph containing the group.
     * @param {string} groupId - Node-group to combine.
     * @param {Object} [contextOptions] - Save context flags.
     */
    combineNodeGroup: (graphId, groupId, contextOptions = {}) => {
      const openAnchorId = anchorIdFromOpenGroupId(groupId);
      if (openAnchorId) return get().closeDefinitionInPlace(graphId, openAnchorId, contextOptions);
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_combine', target: 'group', ...contextOptions });
      let createdInstanceId = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) {
          console.warn(`[combineNodeGroup] Graph ${graphId} not found or has no groups.`);
          return;
        }

        const group = graph.groups.get(groupId);
        if (!group) {
          console.warn(`[combineNodeGroup] Group ${groupId} not found.`);
          return;
        }

        if (!group.linkedNodePrototypeId) {
          console.warn(`[combineNodeGroup] Group ${groupId} has no linked prototype; cannot combine.`);
          return;
        }

        const prototype = draft.nodePrototypes.get(group.linkedNodePrototypeId);
        if (!prototype) {
          console.warn(`[combineNodeGroup] Prototype ${group.linkedNodePrototypeId} not found.`);
          return;
        }

        const memberIds = Array.from(new Set(group.memberInstanceIds || []));
        const memberInstances = memberIds
          .map(id => {
            const instance = graph.instances?.get(id);
            return instance ? { id, instance } : null;
          })
          .filter(Boolean);

        // If the group has an anchor instance, reuse it as the surviving node
        const anchorId = group.anchorInstanceId;
        const anchorInstance = anchorId ? graph.instances?.get(anchorId) : null;
        let survivingInstanceId;

        // Determine placement for the combined node (use average position of members).
        // `group.position` is never set anywhere in this codebase — it was a
        // placeholder fallback for "no members AND no anchor" that's effectively
        // unreachable (a node-group always has an anchor). Prefer the anchor's own
        // current position for that case: with no members there's nothing to
        // center on, so the correct move is to leave the resulting node exactly
        // where the (now-collapsing) group visually was, not snap it to the graph origin.
        let position = { x: 0, y: 0 };
        if (memberInstances.length > 0) {
          const totals = memberInstances.reduce((acc, { instance }) => {
            acc.x += instance.x ?? 0;
            acc.y += instance.y ?? 0;
            return acc;
          }, { x: 0, y: 0 });
          position = {
            x: totals.x / memberInstances.length,
            y: totals.y / memberInstances.length
          };
        } else if (anchorInstance) {
          position = { x: anchorInstance.x, y: anchorInstance.y };
        } else {
          position = {
            x: group.position?.x ?? 0,
            y: group.position?.y ?? 0
          };
        }

        if (anchorInstance) {
          // Reuse anchor: clear anchor flags, reposition to centroid
          survivingInstanceId = anchorId;
          delete anchorInstance.isGroupAnchor;
          delete anchorInstance.anchorForGroupId;
          anchorInstance.x = position.x;
          anchorInstance.y = position.y;
          moveFormat(group, anchorInstance);
          createdInstanceId = anchorId;
        } else {
          // No anchor — create a new instance (legacy behavior)
          const newInstanceId = uuidv4();
          survivingInstanceId = newInstanceId;
          createdInstanceId = newInstanceId;
          if (!graph.instances) graph.instances = new Map();
          graph.instances.set(newInstanceId, {
            id: newInstanceId,
            prototypeId: group.linkedNodePrototypeId,
            x: position.x,
            y: position.y,
            scale: 1
          });
          moveFormat(group, graph.instances.get(newInstanceId));
        }

        // Transfer edges from members to the surviving instance
        const memberIdSet = new Set(memberIds);
        const edgesToRemove = [];

        draft.edges.forEach((edge, edgeId) => {
          const sourceInGroup = memberIdSet.has(edge.sourceId);
          const destInGroup = memberIdSet.has(edge.destinationId);

          if (!sourceInGroup && !destInGroup) {
            return;
          }

          if (sourceInGroup && destInGroup) {
            edgesToRemove.push(edgeId);
            return;
          }

          const normalized = normalizeEdgeDirectionality(edge.directionality);
          const arrowsToward = new Set(normalized.arrowsToward || []);

          if (sourceInGroup) {
            const oldSource = edge.sourceId;
            edge.sourceId = survivingInstanceId;
            if (arrowsToward.has(oldSource)) {
              arrowsToward.delete(oldSource);
              arrowsToward.add(survivingInstanceId);
            }
          }

          if (destInGroup) {
            const oldDest = edge.destinationId;
            edge.destinationId = survivingInstanceId;
            if (arrowsToward.has(oldDest)) {
              arrowsToward.delete(oldDest);
              arrowsToward.add(survivingInstanceId);
            }
          }

          edge.directionality = {
            ...normalized,
            arrowsToward
          };
        });

        edgesToRemove.forEach(edgeId => {
          draft.edges.delete(edgeId);
          if (graph.edgeIds) {
            const index = graph.edgeIds.indexOf(edgeId);
            if (index > -1) {
              graph.edgeIds.splice(index, 1);
            }
          }
        });

        // Remove member instances from the graph
        memberIds.forEach(memberId => {
          if (graph.instances?.has(memberId)) {
            graph.instances.delete(memberId);
          }
        });

        // Remove the group container itself
        graph.groups.delete(groupId);

        // Nested combine, two directions:
        //
        // INNER — groups that lived entirely inside this one folded up with it. Every
        // instance they hang on has just been deleted, so substituting the survivor
        // would leave a phantom group wrapped around the very node that replaced it.
        // Drop them; the definition graph still holds that structure, and expanding
        // this node again rebuilds it.
        //
        // OUTER — groups that contained this one survive, but still list the deleted
        // member ids. Strip those and substitute the surviving instance, or the
        // combined node falls out of every group that contained the dissolved one.
        const dissolvedGroupIds = [];
        graph.groups.forEach((otherGroup) => {
          if (!Array.isArray(otherGroup.memberInstanceIds)) return;
          if (isGroupContainedInInstances(otherGroup, memberIdSet)) {
            dissolvedGroupIds.push(otherGroup.id);
            return;
          }
          const before = otherGroup.memberInstanceIds.length;
          otherGroup.memberInstanceIds = otherGroup.memberInstanceIds.filter(id => !memberIdSet.has(id));
          if (otherGroup.memberInstanceIds.length < before &&
            !otherGroup.memberInstanceIds.includes(survivingInstanceId)) {
            otherGroup.memberInstanceIds.push(survivingInstanceId);
          }
        });
        dissolvedGroupIds.forEach(dissolvedId => graph.groups.delete(dissolvedId));
      }));

      return createdInstanceId;
    },

    /**
     * Collapses a node-group into its node after saving the group's contents into the
     * definition graph it stands for — the group's save button and its collapse as one
     * gesture and one undo step. This is what lets a definition be built in place: expand
     * a node (even one with an empty definition), work on it among the surrounding graph,
     * collapse it, and the definition holds what was built.
     *
     * The save overwrites the definition wholesale, exactly like `updateDefinitionFromNodeGroup`.
     * Edges from members to the outside graph stay in this graph (rewired to the collapsed
     * node by `combineNodeGroup`); they never enter the definition.
     *
     * @returns {string|null} The surviving node instance id, as `combineNodeGroup`.
     */
    collapseNodeGroupIntoDefinition: (graphId, groupId, contextOptions = {}) => {
      // An open definition has nothing to save: closing it is all there is.
      const openAnchorId = anchorIdFromOpenGroupId(groupId);
      if (openAnchorId) return get().closeDefinitionInPlace(graphId, openAnchorId, contextOptions);

      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);

      // A copy-style group (from before definitions opened in place). What its
      // definition gets depends on who changed what:
      //   - the box matches its definition: nothing to save.
      //   - the definition is empty, or unchanged since the box opened: overwrite it.
      //   - the definition changed somewhere else meanwhile (or we can't tell): keep
      //     both — the box's contents become a further definition of the Thing.
      const state = get();
      const graph = state.graphs.get(graphId);
      const group = graph?.groups?.get(groupId);
      const plan = (() => {
        if (!group?.linkedNodePrototypeId) return 'skip';
        const prototype = state.nodePrototypes.get(group.linkedNodePrototypeId);
        const defGraph = state.graphs.get(prototype?.definitionGraphIds?.[group.linkedDefinitionIndex ?? 0]);
        if (!defGraph?.instances || defGraph.instances.size === 0) return 'overwrite';
        const members = (group.memberInstanceIds || []).filter(id => graph.instances?.has(id));
        const definitionNow = contentFingerprint(state, defGraph);
        if (contentFingerprint(state, graph, members) === definitionNow) return 'skip';
        if (group.definitionFingerprint === definitionNow) return 'overwrite';
        return members.length === 0 ? 'skip' : 'keep-both';
      })();

      let survivingInstanceId = null;
      api.withHistoryTransaction('Collapsed into definition', () => {
        const saved = plan === 'skip' ? null : get().updateDefinitionFromNodeGroup(graphId, groupId, {
          ...contextOptions,
          asNewDefinition: plan === 'keep-both',
        });
        if (plan === 'keep-both' && saved) {
          console.warn(`[collapseNodeGroupIntoDefinition] "${group.name}"'s definition changed elsewhere while this copy was open; kept both — the copy is now definition ${(saved.definitionIndex ?? 0) + 1}.`);
        }

        // Connections from the box to the outside stay where they are, now reaching the
        // saved node in the definition through the box — rather than collapsing onto the
        // box and forgetting which part of it they came from.
        const anchorId = group?.anchorInstanceId;
        if (saved?.instanceIdMap?.size > 0 && anchorId) {
          const copies = saved.instanceIdMap;
          api.setChangeContext({ type: 'group_collapse_connections', target: 'group', groupId, ...contextOptions });
          set(produce((draft) => {
            const parent = draft.graphs.get(graphId);
            (parent?.edgeIds || []).forEach(edgeId => {
              const edge = draft.edges.get(edgeId);
              if (!edge) return;
              const fromInside = copies.has(edge.sourceId);
              const toInside = copies.has(edge.destinationId);
              if (fromInside === toInside) return; // wholly inside (saved) or wholly outside
              const end = fromInside ? 'sourceId' : 'destinationId';
              const viaKey = fromInside ? 'sourceVia' : 'destinationVia';
              const oldId = edge[end];
              const newId = copies.get(oldId);
              edge[end] = newId;
              edge[viaKey] = [anchorId];
              const arrows = edge.directionality?.arrowsToward;
              if (arrows instanceof Set && arrows.has(oldId)) { arrows.delete(oldId); arrows.add(newId); }
            });
          }));
        }
        survivingInstanceId = get().combineNodeGroup(graphId, groupId, contextOptions);
      });
      return survivingInstanceId;
    },

    /**
     * Opens a node in place: its definition's own nodes are drawn inside it, and
     * editing them edits the definition (see src/core/openDefinitions.js). Nothing
     * is copied. A node with no definition at `definitionIndex` gets an empty one.
     *
     * The node may itself sit inside an open definition; `viewGraphId` is the graph
     * being looked at, `instanceId` the node's view id there. A definition can be
     * open in several boxes of one view, but can't open inside itself.
     *
     * @returns {string|null} The open box's group id (see `openGroupId`), or null.
     */
    openDefinitionInPlace: (viewGraphId, instanceId, definitionIndex = 0, contextOptions = {}, offset = null) => {
      const state = get();
      const viewInstanceId = instanceId;
      const owner = openOwnerOf(state, viewGraphId, viewInstanceId);
      const ownerGraphId = owner?.graphId || viewGraphId;
      instanceId = owner?.instanceId || viewInstanceId;
      const instance = state.graphs.get(ownerGraphId)?.instances?.get(instanceId);
      const prototype = instance ? state.nodePrototypes.get(instance.prototypeId) : null;
      if (!prototype) {
        console.warn(`[openDefinitionInPlace] Instance ${viewInstanceId} not found in view ${viewGraphId}.`);
        return null;
      }

      const existingDefGraphId = prototype.definitionGraphIds?.[definitionIndex] || null;
      if (existingDefGraphId) {
        const around = [viewGraphId, ...(owner?.path || []).map(step => step.graphId)];
        if (around.includes(existingDefGraphId)) {
          console.warn(`[openDefinitionInPlace] "${prototype.name}" can't open inside its own definition.`);
          return null;
        }
      }

      api.setChangeContext({ type: 'definition_open_in_place', target: 'instance', graphId: ownerGraphId, prototypeId: prototype.id, ...contextOptions });
      set(produce((draft) => {
        const draftPrototype = draft.nodePrototypes.get(prototype.id);
        if (!Array.isArray(draftPrototype.definitionGraphIds)) draftPrototype.definitionGraphIds = [];
        let defGraphId = draftPrototype.definitionGraphIds[definitionIndex];
        if (!defGraphId || !draft.graphs.has(defGraphId)) {
          defGraphId = defGraphId || uuidv4();
          draft.graphs.set(defGraphId, {
            id: defGraphId,
            name: draftPrototype.name || 'New Thing',
            description: '',
            picture: null,
            color: draftPrototype.color || NODE_DEFAULT_COLOR,
            directed: true,
            instances: new Map(),
            groups: new Map(),
            edgeIds: [],
            definingNodeIds: [prototype.id],
          });
          if (definitionIndex >= draftPrototype.definitionGraphIds.length) {
            draftPrototype.definitionGraphIds.push(defGraphId);
            definitionIndex = draftPrototype.definitionGraphIds.length - 1;
          } else {
            draftPrototype.definitionGraphIds[definitionIndex] = defGraphId;
          }
        }
        const draftInstance = draft.graphs.get(ownerGraphId).instances.get(instanceId);
        draftInstance.openDefinition = {
          index: definitionIndex,
          // `offset` is where the canvas worked out the box fits (groups/openPlacement.js).
          offset: offset || initialOpenOffset(draftInstance, draft.graphs.get(defGraphId)),
        };
      }));
      return openGroupId(viewInstanceId);
    },

    /**
     * Closes a node opened in place. Only the view changes: the definition keeps
     * everything built inside it, and connections from inside it to the outside
     * stay, drawn to the node while it is closed.
     *
     * @returns {string|null} The node's instance id (what collapsing a group returns).
     */
    closeDefinitionInPlace: (viewGraphId, instanceId, contextOptions = {}) => {
      const owner = openOwnerOf(get(), viewGraphId, instanceId);
      const ownerGraphId = owner?.graphId || viewGraphId;
      const storedId = owner?.instanceId || instanceId;
      if (!get().graphs.get(ownerGraphId)?.instances?.get(storedId)?.openDefinition) return null;
      api.setChangeContext({ type: 'definition_close_in_place', target: 'instance', graphId: ownerGraphId, ...contextOptions });
      set(produce((draft) => {
        const instance = draft.graphs.get(ownerGraphId)?.instances?.get(storedId);
        if (instance) delete instance.openDefinition;
      }));
      return instanceId;
    },

    /**
     * Moves instances into an open box's definition (dropping nodes onto an open
     * Thing). Each keeps its id, so every connection comes along: connections now
     * wholly inside the definition move into it, and ones reaching outside stay in
     * the outer graph, reaching the node through the box.
     *
     * @param {string} viewGraphId - The graph being looked at.
     * @param {string} anchorId - The open box's node (its view id).
     * @param {string[]} instanceIds - Instances visible in the view (view ids).
     */
    moveInstancesIntoOpenDefinition: (viewGraphId, anchorId, instanceIds, contextOptions = {}) => {
      const state = get();
      const openMap = openMapFor(state, viewGraphId);
      const box = openMap.boxes.get(anchorId);
      if (!box) return;
      const boxChain = [viewGraphId, ...box.path.map(step => step.graphId), box.defGraphId];
      const boxAnchors = new Set([...box.path.map(step => step.anchorId), anchorId]);
      const newPath = [...box.path, { anchorId, graphId: box.defGraphId }];

      const moves = [];
      const movedViewIds = new Set();
      for (const instanceId of instanceIds || []) {
        if (boxAnchors.has(instanceId)) continue; // a box can't go inside itself
        const owner = resolveOwner(state.graphs, state.nodePrototypes, viewGraphId, instanceId, openMap);
        if (!owner || owner.graphId === box.defGraphId) continue;
        const stored = state.graphs.get(owner.graphId)?.instances?.get(owner.instanceId);
        if (!stored) continue;
        movedViewIds.add(instanceId);
        moves.push({
          viewId: instanceId,
          instanceId: owner.instanceId,
          fromGraphId: owner.graphId,
          x: (stored.x ?? 0) + owner.offset.x - box.offset.x,
          y: (stored.y ?? 0) + owner.offset.y - box.offset.y,
        });
      }
      if (moves.length === 0) return;
      const movedIds = new Set(moves.map(move => move.instanceId));

      // Each connection's ends as drawn here: with a definition open in more than
      // one box, the copy drawn to a moved node says which box its other end is in.
      const view = projectGraphView(state, viewGraphId);
      const drawnEnds = new Map();
      (view?.edgeIds || []).forEach(viewEdgeId => {
        const drawn = view.openView?.edges?.get(viewEdgeId) || state.edges.get(viewEdgeId);
        if (!drawn) return;
        const edgeId = storedIdOf(viewEdgeId);
        const touchesMoved = movedViewIds.has(drawn.sourceId) || movedViewIds.has(drawn.destinationId);
        if (!drawnEnds.has(edgeId) || touchesMoved) drawnEnds.set(edgeId, drawn);
      });

      api.setChangeContext({ type: 'definition_add_in_place', target: 'instance', graphId: box.defGraphId, count: moves.length, ...contextOptions });
      set(produce((draft) => {
        const defGraph = draft.graphs.get(box.defGraphId);
        if (!defGraph) return;
        for (const move of moves) {
          const from = draft.graphs.get(move.fromGraphId);
          const instance = from?.instances?.get(move.instanceId);
          if (!instance) continue;
          const plain = isDraft(instance) ? current(instance) : instance;
          from.instances.delete(move.instanceId);
          defGraph.instances.set(move.instanceId, { ...plain, x: move.x, y: move.y });
          from.groups?.forEach(group => {
            if (group.memberInstanceIds?.includes(move.instanceId)) {
              group.memberInstanceIds = group.memberInstanceIds.filter(id => id !== move.instanceId);
            }
          });
        }

        // Re-home every connection touching a moved instance: the innermost graph
        // both ends now share, with the boxes each end is reached through.
        const ownerAfter = (instanceId, drawnId, homeGraphId) => {
          if (movedIds.has(instanceId)) return { graphId: box.defGraphId, path: newPath };
          // Drawn to itself: where that copy is. Drawn to a closed box: hidden.
          const shownAs = drawnId === undefined ? instanceId : (storedIdOf(drawnId) === instanceId ? drawnId : null);
          const known = shownAs ? resolveOwner(state.graphs, state.nodePrototypes, viewGraphId, shownAs, openMap) : null;
          if (known) return known;
          // An end hidden inside a closed box: it stays reached from where the connection
          // lives now (its via is relative to that graph), so the connection can't move
          // any deeper than that graph.
          const at = boxChain.indexOf(homeGraphId);
          return at >= 0 ? { graphId: homeGraphId, path: newPath.slice(0, at), hidden: true } : null;
        };
        const homeOf = new Map();
        draft.graphs.forEach((graph, graphId) => {
          (graph.edgeIds || []).forEach(edgeId => homeOf.set(edgeId, graphId));
        });
        draft.edges.forEach((edge, edgeId) => {
          if (!movedIds.has(edge.sourceId) && !movedIds.has(edge.destinationId)) return;
          const oldHome = homeOf.get(edgeId);
          const drawn = drawnEnds.get(edgeId);
          const source = ownerAfter(edge.sourceId, drawn?.sourceId, oldHome);
          const destination = ownerAfter(edge.destinationId, drawn?.destinationId, oldHome);
          if (!source || !destination) return;
          const { homeGraphId, viaA, viaB } = connectionHome(source, destination, viewGraphId);
          const keepViaA = source.hidden ? (edge.sourceVia || []) : viaA;
          const keepViaB = destination.hidden ? (edge.destinationVia || []) : viaB;
          if (keepViaA.length > 0) edge.sourceVia = keepViaA; else delete edge.sourceVia;
          if (keepViaB.length > 0) edge.destinationVia = keepViaB; else delete edge.destinationVia;
          if (homeGraphId !== oldHome) {
            const oldGraph = oldHome ? draft.graphs.get(oldHome) : null;
            if (oldGraph?.edgeIds) oldGraph.edgeIds = oldGraph.edgeIds.filter(id => id !== edgeId);
            const newGraph = draft.graphs.get(homeGraphId);
            if (newGraph) {
              if (!newGraph.edgeIds) newGraph.edgeIds = [];
              newGraph.edgeIds.push(edgeId);
            }
            edge.graphId = homeGraphId;
          }
        });
      }));

      // A node moved into a box goes by that box's view id now (its stored id
      // when the box is the first of its definition here, `box/node` in a
      // repeat). What was selected stays selected under its new id, so nothing
      // that follows the selection jumps to the copy in another box.
      const renamed = new Map();
      moves.forEach(move => {
        const nowId = viewIdOf(box.scope, move.instanceId);
        if (nowId !== move.viewId) renamed.set(move.viewId, nowId);
      });
      const ui = useCanvasUIStore.getState();
      if (renamed.size > 0 && [...ui.selectedInstanceIds].some(id => renamed.has(id))) {
        ui.setSelectedInstanceIds(new Set([...ui.selectedInstanceIds].map(id => renamed.get(id) || id)));
      }
    },

    /**
     * Expands a node instance into a node-group by materializing its definition graph in place.
     *
     * Copies all instances and edges from the prototype's definition graph (at `definitionIndex`)
     * into the active graph, then creates a group linking them to the source prototype. The
     * original instance becomes the group anchor. Returns the new group ID.
     *
     * @param {string} graphId - Graph containing the instance to decompose.
     * @param {string} prototypeId - Prototype whose definition graph provides the expansion content.
     * @param {number} [definitionIndex=0] - Which definition graph to expand (0 = first).
     * @param {string|null} [instanceId=null] - The specific instance that was decomposed. Falls
     *   back to the first matching instance in the graph if omitted (legacy callers).
     * @param {Object} [contextOptions] - Save context flags.
     * @returns {string|null} The new group ID, or null if decomposition failed.
     */
    decomposeNodeToGroup: (graphId, prototypeId, definitionIndex = 0, instanceId = null, contextOptions = {}) => {
      api.setChangeContext({ type: 'group_decompose', target: 'group', ...contextOptions });
      let createdGroupId = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph) {
          console.warn(`[decomposeNodeToGroup] Graph ${graphId} not found.`);
          return;
        }

        const prototype = draft.nodePrototypes.get(prototypeId);
        if (!prototype) {
          console.warn(`[decomposeNodeToGroup] Prototype ${prototypeId} not found.`);
          return;
        }

        const definitionGraphIds = Array.isArray(prototype.definitionGraphIds) ? prototype.definitionGraphIds : [];
        if (definitionIndex < 0 || definitionIndex >= definitionGraphIds.length) {
          console.warn(`[decomposeNodeToGroup] Definition index ${definitionIndex} out of range for prototype ${prototypeId}.`);
          return;
        }

        const defGraphId = definitionGraphIds[definitionIndex];
        if (defGraphId === graphId) {
          console.warn(`[decomposeNodeToGroup] Definition graph is the same as the target graph — would cause infinite Map iteration. Aborting.`);
          return;
        }
        const defGraph = draft.graphs.get(defGraphId);
        if (!defGraph) {
          console.warn(`[decomposeNodeToGroup] Definition graph ${defGraphId} not found.`);
          return;
        }

        // If this prototype/definition is already decomposed into a group in this graph,
        // reuse it instead of minting a duplicate on top of it (can happen when decompose
        // fires again — e.g. from a second instance of the same prototype).
        if (graph.groups) {
          for (const existingGroup of graph.groups.values()) {
            if (existingGroup.linkedNodePrototypeId === prototypeId && (existingGroup.linkedDefinitionIndex ?? 0) === definitionIndex) {
              createdGroupId = existingGroup.id;
              console.warn(`[decomposeNodeToGroup] Group ${existingGroup.id} already exists for this prototype/definition — reusing instead of duplicating.`);
              return;
            }
          }
        }

        // Find the instance of this prototype in the target graph — prefer the specific
        // instance the caller decomposed; fall back to a first-match scan for legacy callers.
        let originalInstanceId = (instanceId && graph.instances.has(instanceId) && graph.instances.get(instanceId).prototypeId === prototypeId)
          ? instanceId
          : null;
        if (!originalInstanceId) {
          for (const [instId, inst] of graph.instances.entries()) {
            if (inst.prototypeId === prototypeId) {
              originalInstanceId = instId;
              break;
            }
          }
        }
        if (!originalInstanceId) {
          console.warn(`[decomposeNodeToGroup] No instance of prototype ${prototypeId} found in graph ${graphId}.`);
          return;
        }

        // Offset the copied network so it lands where the original node was (top-left
        // aligned) instead of at the definition graph's own coordinate origin (which is
        // usually nowhere near the node — causing the group to spawn far down/right).
        const origAnchorInst = graph.instances.get(originalInstanceId);
        const origAnchorX = origAnchorInst?.x ?? 0;
        const origAnchorY = origAnchorInst?.y ?? 0;
        let offsetX = 0, offsetY = 0;
        if (defGraph.instances && defGraph.instances.size > 0) {
          const defInsts = Array.from(defGraph.instances.values());
          const minX = Math.min(...defInsts.map(i => i.x ?? 0));
          const minY = Math.min(...defInsts.map(i => i.y ?? 0));
          offsetX = origAnchorX - minX;
          offsetY = origAnchorY - minY;
        }

        // Copy definition graph instances (and the edges between them) into the
        // active graph as new member instances.
        const { instanceIdMap, newInstanceIds: memberInstanceIds } = copySubgraphInto(draft, {
          sourceGraph: defGraph,
          targetGraph: graph,
          offsetX,
          offsetY
        });

        if (memberInstanceIds.length === 0) {
          console.warn(`[decomposeNodeToGroup] Definition graph ${defGraphId} is empty. Aborting decompose.`);
          return;
        }

        // Carry the definition's own groups across. A definition graph that itself
        // contains a decomposed node-group has to arrive as a nested node-group, not
        // as that Thing's shell node dumped in beside its own parts.
        const { newGroupIds: nestedGroupIds } = copyGroupsInto(draft, {
          sourceGraph: defGraph,
          targetGraph: graph,
          instanceIdMap,
          offsetX,
          offsetY
        });

        // Mark the original instance as the group anchor (do NOT delete it)
        const groupId = uuidv4();
        const originalInstance = graph.instances.get(originalInstanceId);
        originalInstance.isGroupAnchor = true;
        originalInstance.anchorForGroupId = groupId;

        // Keep the anchor exactly where the original node was — the members were offset to
        // match, so the decomposed group appears in place rather than jumping elsewhere.
        // (originalInstance.x/y are unchanged.)

        // Create the thing-group
        if (!graph.groups) graph.groups = new Map();
        graph.groups.set(groupId, {
          id: groupId,
          name: prototype.name || 'Untitled',
          color: prototype.color || '#8B0000',
          memberInstanceIds,
          linkedNodePrototypeId: prototypeId,
          linkedDefinitionIndex: definitionIndex,
          definitionFingerprint: contentFingerprint(draft, defGraph),
          hasCustomLayout: false,
          anchorInstanceId: originalInstanceId,
          semanticMetadata: {
            type: 'Group',
            relationships: memberInstanceIds.map(memberId => ({
              predicate: 'memberOf',
              subject: memberId,
              object: groupId,
              source: 'redstring-grouping'
            })),
            createdAt: new Date().toISOString(),
            lastModified: new Date().toISOString()
          }
        });
        moveFormat(originalInstance, graph.groups.get(groupId));

        // Nested decompose: if the original instance was itself inside other
        // groups, the new members belong to those groups too, or the new group's
        // members aren't contained by the outer group's and the containment
        // hierarchy (z-order, shell folding, group drag) never registers the
        // nesting. The new group is already anchored on the original instance,
        // so its ancestors resolve through the shared containment rule — which
        // also picks up ancestors-of-ancestors that the old one-level scan
        // over `includes(originalInstanceId)` missed.
        addMembersWithAncestors(graph, groupId, memberInstanceIds);

        createdGroupId = groupId;
        const nestedNote = nestedGroupIds.length > 0 ? `, ${nestedGroupIds.length} nested group(s)` : '';
        console.log(`[decomposeNodeToGroup] Decomposed "${prototype.name}" → thing-group ${groupId} with ${memberInstanceIds.length} members${nestedNote}, anchor=${originalInstanceId}`);
      }));
      return createdGroupId;
    },

    /**
     * Opens an empty node-group for a prototype that has no definition graph yet, or whose
     * definition graph at `definitionIndex` is empty. Unlike `decomposeNodeToGroup`, there's
     * nothing to copy — this creates (and links, if missing) an empty definition graph and
     * opens a zero-member group anchored at the existing instance. The canvas rendering and
     * drag-drop hit-testing hold that anchor's footprint open as a placeholder so the group
     * can be built out by dragging nodes into it; once it has real members it behaves exactly
     * like any other node-group.
     *
     * @param {string} graphId - Graph containing the instance to decompose.
     * @param {string} prototypeId - Prototype to open an empty node-group for.
     * @param {number} [definitionIndex=0] - Definition slot to reuse (if already empty) or create.
     * @param {string|null} [instanceId=null] - The specific instance that was decomposed. Falls
     *   back to the first matching instance in the graph if omitted (legacy callers).
     * @param {Object} [contextOptions] - Save context flags.
     * @returns {string|null} The new group ID, or null if it couldn't be created.
     */
    decomposeEmptyNodeToGroup: (graphId, prototypeId, definitionIndex = 0, instanceId = null, contextOptions = {}) => {
      api.setChangeContext({ type: 'group_decompose_empty', target: 'group', ...contextOptions });
      let createdGroupId = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph) {
          console.warn(`[decomposeEmptyNodeToGroup] Graph ${graphId} not found.`);
          return;
        }

        const prototype = draft.nodePrototypes.get(prototypeId);
        if (!prototype) {
          console.warn(`[decomposeEmptyNodeToGroup] Prototype ${prototypeId} not found.`);
          return;
        }

        // If this prototype/definition is already decomposed into a group in this graph,
        // reuse it instead of minting a duplicate on top of it (can happen when decompose
        // fires again — e.g. from a second instance of the same prototype).
        if (graph.groups) {
          for (const existingGroup of graph.groups.values()) {
            if (existingGroup.linkedNodePrototypeId === prototypeId && (existingGroup.linkedDefinitionIndex ?? 0) === definitionIndex) {
              createdGroupId = existingGroup.id;
              console.warn(`[decomposeEmptyNodeToGroup] Group ${existingGroup.id} already exists for this prototype/definition — reusing instead of duplicating.`);
              return;
            }
          }
        }

        // Find the instance of this prototype in the target graph — prefer the specific
        // instance the caller decomposed; fall back to a first-match scan for legacy callers.
        let originalInstanceId = (instanceId && graph.instances.has(instanceId) && graph.instances.get(instanceId).prototypeId === prototypeId)
          ? instanceId
          : null;
        if (!originalInstanceId) {
          for (const [instId, inst] of graph.instances.entries()) {
            if (inst.prototypeId === prototypeId) {
              originalInstanceId = instId;
              break;
            }
          }
        }
        if (!originalInstanceId) {
          console.warn(`[decomposeEmptyNodeToGroup] No instance of prototype ${prototypeId} found in graph ${graphId}.`);
          return;
        }

        if (!Array.isArray(prototype.definitionGraphIds)) {
          prototype.definitionGraphIds = [];
        }

        let defGraphId = prototype.definitionGraphIds[definitionIndex];
        if (!defGraphId) {
          defGraphId = uuidv4();
          draft.graphs.set(defGraphId, {
            id: defGraphId,
            name: prototype.name || 'New Thing',
            description: '',
            picture: null,
            color: prototype.color || NODE_DEFAULT_COLOR,
            directed: true,
            instances: new Map(),
            groups: new Map(),
            edgeIds: [],
            definingNodeIds: [prototypeId],
          });
          prototype.definitionGraphIds[definitionIndex] = defGraphId;
        } else {
          const defGraph = draft.graphs.get(defGraphId);
          if (defGraph?.instances?.size > 0) {
            console.warn(`[decomposeEmptyNodeToGroup] Definition graph ${defGraphId} already has content — use decomposeNodeToGroup instead.`);
            return;
          }
        }

        const groupId = uuidv4();
        const originalInstance = graph.instances.get(originalInstanceId);
        originalInstance.isGroupAnchor = true;
        originalInstance.anchorForGroupId = groupId;

        if (!graph.groups) graph.groups = new Map();
        graph.groups.set(groupId, {
          id: groupId,
          name: prototype.name || 'Untitled',
          color: prototype.color || '#8B0000',
          memberInstanceIds: [],
          linkedNodePrototypeId: prototypeId,
          linkedDefinitionIndex: definitionIndex,
          definitionFingerprint: contentFingerprint(draft, draft.graphs.get(defGraphId)),
          hasCustomLayout: false,
          anchorInstanceId: originalInstanceId,
          // Frozen placeholder position for computeGroupLayout's zero-member fallback
          // (see groupLayout.js). Must NOT be re-derived from the anchor's live x/y each
          // render — the layout also writes the anchor's position to match the computed
          // title-tab spot, and if the layout math read that live position back, the two
          // would feed each other and the box would run away every frame. Kept in sync
          // only when the group itself is intentionally dragged (updateMultipleNodeInstancePositions).
          emptyPlaceholderOrigin: { x: originalInstance.x, y: originalInstance.y },
          semanticMetadata: {
            type: 'Group',
            relationships: [],
            createdAt: new Date().toISOString(),
            lastModified: new Date().toISOString()
          }
        });
        moveFormat(originalInstance, graph.groups.get(groupId));

        createdGroupId = groupId;
        console.log(`[decomposeEmptyNodeToGroup] Opened empty node-group ${groupId} for "${prototype.name}", definition graph ${defGraphId}.`);
      }));
      return createdGroupId;
    },

    /**
     * Pushes a node-group's current contents into its linked definition graph, overwriting
     * whatever was there before. The inverse of `refreshNodeGroupFromDefinition`.
     *
     * Use when the group has been edited in place (nodes added/removed/rewired) and those
     * edits should become the node's definition. Members that connect to something outside
     * the group (cross-edges) can't be represented inside the definition graph and are
     * dropped — the returned `droppedCrossEdgeCount` reports how many.
     *
     * @param {string} graphId - Graph containing the node-group.
     * @param {string} groupId - Node-group whose contents should overwrite its definition.
     * @param {Object} [contextOptions] - Save context flags.
     * @returns {{ defGraphId: string, memberCount: number, droppedCrossEdgeCount: number }|null}
     */
    updateDefinitionFromNodeGroup: (graphId, groupId, contextOptions = {}) => {
      // An open box already is its definition.
      if (anchorIdFromOpenGroupId(groupId)) return null;
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      // asNewDefinition: add the group's contents as a further definition of the Thing
      // (and link the group to it) instead of overwriting the one it came from.
      const { asNewDefinition = false, ...changeOptions } = contextOptions;
      api.setChangeContext({ type: 'group_update_definition', target: 'group', ...changeOptions });
      let result = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) {
          console.warn(`[updateDefinitionFromNodeGroup] Graph ${graphId} not found or has no groups.`);
          return;
        }

        const group = graph.groups.get(groupId);
        if (!group?.linkedNodePrototypeId) {
          console.warn(`[updateDefinitionFromNodeGroup] Group ${groupId} not found or is not a node-group.`);
          return;
        }

        const prototype = draft.nodePrototypes.get(group.linkedNodePrototypeId);
        if (!prototype) {
          console.warn(`[updateDefinitionFromNodeGroup] Prototype ${group.linkedNodePrototypeId} not found.`);
          return;
        }

        if (!Array.isArray(prototype.definitionGraphIds)) {
          prototype.definitionGraphIds = [];
        }
        const definitionIndex = asNewDefinition ? prototype.definitionGraphIds.length : (group.linkedDefinitionIndex ?? 0);
        if (asNewDefinition) group.linkedDefinitionIndex = definitionIndex;

        let defGraphId = prototype.definitionGraphIds[definitionIndex];
        if (!defGraphId) {
          // Defensive fallback — node-groups are normally created with a definition graph
          // already in place (see convertGroupToNodeGroup / decomposeNodeToGroup).
          defGraphId = uuidv4();
          const newGraphData = {
            id: defGraphId,
            name: prototype.name || 'New Thing',
            description: '',
            picture: null,
            color: prototype.color || NODE_DEFAULT_COLOR,
            directed: true,
            instances: new Map(),
            groups: new Map(),
            edgeIds: [],
            definingNodeIds: [group.linkedNodePrototypeId],
          };
          draft.graphs.set(defGraphId, newGraphData);
          prototype.definitionGraphIds[definitionIndex] = defGraphId;
        }

        if (defGraphId === graphId) {
          console.warn(`[updateDefinitionFromNodeGroup] Definition graph is the same as the source graph — aborting to avoid self-reference.`);
          return;
        }

        const defGraph = draft.graphs.get(defGraphId);
        if (!defGraph) {
          console.warn(`[updateDefinitionFromNodeGroup] Definition graph ${defGraphId} not found.`);
          return;
        }

        const memberIds = Array.from(new Set(group.memberInstanceIds || []));
        const memberInstances = memberIds
          .map(id => graph.instances?.get(id))
          .filter(Boolean);

        // Anchor the copied content near the definition graph's own origin rather than
        // wherever the group happens to sit on the parent canvas.
        let offsetX = 0, offsetY = 0;
        if (memberInstances.length > 0) {
          const minX = Math.min(...memberInstances.map(i => i.x ?? 0));
          const minY = Math.min(...memberInstances.map(i => i.y ?? 0));
          offsetX = -minX;
          offsetY = -minY;
        }

        // Replace the definition graph's contents wholesale.
        const oldDefinitionInstances = Array.from(defGraph.instances?.values() || []).map(inst => ({
          id: inst.id, prototypeId: inst.prototypeId, x: inst.x, y: inst.y
        }));
        const ownEdgeIds = new Set(defGraph.edgeIds || []);
        for (const edgeId of ownEdgeIds) {
          draft.edges.delete(edgeId);
        }
        defGraph.instances = new Map();
        defGraph.edgeIds = [];
        defGraph.groups = new Map();

        const { instanceIdMap, newInstanceIds, droppedCrossEdgeCount } = copySubgraphInto(draft, {
          sourceGraph: graph,
          sourceInstanceIds: memberIds,
          targetGraph: defGraph,
          offsetX,
          offsetY
        });

        // Connections from elsewhere that reach into this definition (through a box
        // opened in place) named its old instances. Move each to the most similar new
        // one, or — when the definition no longer has that Thing — back onto the box.
        const replacedIds = new Set(oldDefinitionInstances.map(inst => inst.id));
        if (replacedIds.size > 0) {
          const similar = matchSimilarInstances(
            oldDefinitionInstances,
            newInstanceIds.map(id => defGraph.instances.get(id)).filter(Boolean)
          );
          const unreachable = new Set();
          draft.edges.forEach((edge, edgeId) => {
            for (const [end, viaKey] of [['sourceId', 'sourceVia'], ['destinationId', 'destinationVia']]) {
              if (!replacedIds.has(edge[end])) continue;
              const oldId = edge[end];
              const newId = similar.get(oldId);
              const arrows = edge.directionality?.arrowsToward;
              const via = Array.isArray(edge[viaKey]) ? edge[viaKey] : [];
              const replacement = newId || via[via.length - 1];
              if (!replacement) { unreachable.add(edgeId); continue; }
              edge[end] = replacement;
              if (!newId) {
                if (via.length > 1) edge[viaKey] = via.slice(0, -1); else delete edge[viaKey];
              }
              if (arrows instanceof Set && arrows.has(oldId)) { arrows.delete(oldId); arrows.add(replacement); }
            }
          });
          unreachable.forEach(edgeId => draft.edges.delete(edgeId));
          dropEdgeIdsEverywhere(draft, unreachable);
        }
        group.definitionFingerprint = contentFingerprint(draft, defGraph);

        // Groups nested inside this one are part of what the group means — push them
        // into the definition too, or expanding it later flattens them back into
        // loose nodes. The group being pushed is excluded: it *is* the definition,
        // it can't also be a group inside it.
        copyGroupsInto(draft, {
          sourceGraph: graph,
          targetGraph: defGraph,
          instanceIdMap,
          offsetX,
          offsetY,
          excludeGroupIds: [groupId]
        });

        if (droppedCrossEdgeCount > 0) {
          console.warn(`[updateDefinitionFromNodeGroup] Dropped ${droppedCrossEdgeCount} edge(s) connecting the group to nodes outside it — definitions can't reference the outside graph.`);
        }

        // instanceIdMap (group member → its copy in the definition) lets a caller carry
        // the group's outside connections into the definition in the same step.
        result = { defGraphId, definitionIndex, memberCount: newInstanceIds.length, droppedCrossEdgeCount, instanceIdMap };
        console.log(`[updateDefinitionFromNodeGroup] Pushed ${newInstanceIds.length} member(s) from group ${groupId} into definition graph ${defGraphId}.`);
      }));
      return result;
    },

    /**
     * Refreshes a node-group's contents from its linked definition graph, discarding the
     * group's current members and replacing them with fresh copies of whatever the
     * definition graph currently contains. The inverse of `updateDefinitionFromNodeGroup`.
     *
     * Use when the definition graph was edited elsewhere and the group (an in-place
     * expansion of it) has drifted out of sync. Connections from the group's old members
     * to nodes outside the group are kept: each moves to the most similar fresh member
     * (same prototype, nearest position — see matchSimilarInstances). One whose old end
     * has no counterpart in the definition any more moves onto the group's own node,
     * the way collapsing does, rather than being deleted.
     *
     * @param {string} graphId - Graph containing the node-group.
     * @param {string} groupId - Node-group to refresh.
     * @param {Object} [contextOptions] - Save context flags.
     * @returns {{ memberCount: number, reattachedCrossEdgeCount: number, movedToGroupNodeCount: number, droppedCrossEdgeCount: number }|null}
     */
    refreshNodeGroupFromDefinition: (graphId, groupId, contextOptions = {}) => {
      // An open box already is its definition.
      if (anchorIdFromOpenGroupId(groupId)) return null;
      graphId = groupHomeGraphId(get(), graphId, groupId);
      groupId = storedGroupIdOf(groupId);
      api.setChangeContext({ type: 'group_refresh_from_definition', target: 'group', ...contextOptions });
      let result = null;
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph?.groups) {
          console.warn(`[refreshNodeGroupFromDefinition] Graph ${graphId} not found or has no groups.`);
          return;
        }

        const group = graph.groups.get(groupId);
        if (!group?.linkedNodePrototypeId) {
          console.warn(`[refreshNodeGroupFromDefinition] Group ${groupId} not found or is not a node-group.`);
          return;
        }

        const prototype = draft.nodePrototypes.get(group.linkedNodePrototypeId);
        if (!prototype) {
          console.warn(`[refreshNodeGroupFromDefinition] Prototype ${group.linkedNodePrototypeId} not found.`);
          return;
        }

        const definitionGraphIds = Array.isArray(prototype.definitionGraphIds) ? prototype.definitionGraphIds : [];
        const definitionIndex = group.linkedDefinitionIndex ?? 0;
        const defGraphId = definitionGraphIds[definitionIndex];
        if (!defGraphId) {
          console.warn(`[refreshNodeGroupFromDefinition] Prototype ${group.linkedNodePrototypeId} has no definition graph at index ${definitionIndex}.`);
          return;
        }
        if (defGraphId === graphId) {
          console.warn(`[refreshNodeGroupFromDefinition] Definition graph is the same as the target graph — aborting to avoid self-reference.`);
          return;
        }
        const defGraph = draft.graphs.get(defGraphId);
        if (!defGraph) {
          console.warn(`[refreshNodeGroupFromDefinition] Definition graph ${defGraphId} not found.`);
          return;
        }

        const oldMemberIds = Array.from(new Set(group.memberInstanceIds || []));
        const oldMemberIdSet = new Set(oldMemberIds);
        const oldMemberInstances = oldMemberIds
          .map(id => graph.instances?.get(id))
          .filter(Boolean);

        // Anchor stays put; fall back to the old members' centroid if it's somehow missing.
        const anchorInstance = group.anchorInstanceId ? graph.instances?.get(group.anchorInstanceId) : null;
        let anchorX, anchorY;
        if (anchorInstance) {
          anchorX = anchorInstance.x ?? 0;
          anchorY = anchorInstance.y ?? 0;
        } else if (oldMemberInstances.length > 0) {
          const totals = oldMemberInstances.reduce((acc, inst) => {
            acc.x += inst.x ?? 0;
            acc.y += inst.y ?? 0;
            return acc;
          }, { x: 0, y: 0 });
          anchorX = totals.x / oldMemberInstances.length;
          anchorY = totals.y / oldMemberInstances.length;
        } else {
          anchorX = 0;
          anchorY = 0;
        }

        let offsetX = 0, offsetY = 0;
        if (defGraph.instances && defGraph.instances.size > 0) {
          const defInsts = Array.from(defGraph.instances.values());
          const minX = Math.min(...defInsts.map(i => i.x ?? 0));
          const minY = Math.min(...defInsts.map(i => i.y ?? 0));
          offsetX = anchorX - minX;
          offsetY = anchorY - minY;
        }

        // Edges wholly inside the old members go: the definition brings its own copies.
        // Edges crossing the group's edge are held back and reattached once the fresh
        // members exist (below).
        const oldMemberSnapshots = oldMemberInstances.map(inst => ({
          id: inst.id, prototypeId: inst.prototypeId, x: inst.x, y: inst.y
        }));
        const crossEdgeIds = [];
        const edgesToRemove = [];
        draft.edges.forEach((edge, edgeId) => {
          const sourceInGroup = oldMemberIdSet.has(edge.sourceId);
          const destInGroup = oldMemberIdSet.has(edge.destinationId);
          if (!sourceInGroup && !destInGroup) return;
          if (sourceInGroup !== destInGroup) crossEdgeIds.push(edgeId);
          else edgesToRemove.push(edgeId);
        });
        const removeEdge = (edgeId) => {
          draft.edges.delete(edgeId);
          if (graph.edgeIds) {
            const index = graph.edgeIds.indexOf(edgeId);
            if (index > -1) graph.edgeIds.splice(index, 1);
          }
        };
        edgesToRemove.forEach(removeEdge);

        oldMemberIds.forEach(memberId => {
          if (graph.instances?.has(memberId)) graph.instances.delete(memberId);
        });

        // Groups nested inside this one were built from the members that just went
        // away — they'd be left pointing at deleted instances (and, for a node-group,
        // at a deleted anchor). The definition supplies their replacements below.
        const staleNestedGroupIds = [];
        graph.groups.forEach((otherGroup) => {
          if (otherGroup.id === groupId) return;
          if (isGroupContainedInInstances(otherGroup, oldMemberIdSet)) staleNestedGroupIds.push(otherGroup.id);
        });
        staleNestedGroupIds.forEach(staleId => graph.groups.delete(staleId));

        const { instanceIdMap, newInstanceIds } = copySubgraphInto(draft, {
          sourceGraph: defGraph,
          targetGraph: graph,
          offsetX,
          offsetY
        });

        copyGroupsInto(draft, {
          sourceGraph: defGraph,
          targetGraph: graph,
          instanceIdMap,
          offsetX,
          offsetY
        });

        group.memberInstanceIds = newInstanceIds;
        group.definitionFingerprint = contentFingerprint(draft, defGraph);
        if (!group.semanticMetadata) {
          group.semanticMetadata = { type: 'Group', relationships: [], createdAt: new Date().toISOString() };
        }
        group.semanticMetadata.relationships = newInstanceIds.map(memberId => ({
          predicate: 'memberOf',
          subject: memberId,
          object: groupId,
          source: 'redstring-grouping'
        }));
        group.semanticMetadata.lastModified = new Date().toISOString();

        // The old members were hard-deleted above, so every OTHER group still
        // listing them is now pointing at instances that don't exist — sweep
        // them the way removeMultipleNodeInstances does. Then push the
        // replacements up to this group's containers, or the refreshed group
        // stops being contained by them and drops out of the nesting.
        graph.groups.forEach((otherGroup) => {
          if (otherGroup.id === groupId || !Array.isArray(otherGroup.memberInstanceIds)) return;
          otherGroup.memberInstanceIds = otherGroup.memberInstanceIds.filter(id => !oldMemberIdSet.has(id));
        });
        addMembersWithAncestors(graph, groupId, newInstanceIds);

        // Reattach the held-back connections to the fresh members most like their old
        // ends. No counterpart left → the group's own node, as collapsing does. Only a
        // connection that would then loop from the group's node to itself is dropped.
        const freshMembers = newInstanceIds.map(newId => graph.instances.get(newId)).filter(Boolean);
        const similar = matchSimilarInstances(oldMemberSnapshots, freshMembers);
        const groupNodeId = group.anchorInstanceId && graph.instances?.has(group.anchorInstanceId)
          ? group.anchorInstanceId
          : null;
        let reattachedCrossEdgeCount = 0;
        let movedToGroupNodeCount = 0;
        let droppedCrossEdgeCount = 0;
        for (const edgeId of crossEdgeIds) {
          const edge = draft.edges.get(edgeId);
          if (!edge) continue;
          const innerEnd = oldMemberIdSet.has(edge.sourceId) ? 'sourceId' : 'destinationId';
          const outerEnd = innerEnd === 'sourceId' ? 'destinationId' : 'sourceId';
          const oldId = edge[innerEnd];
          const matchedId = similar.get(oldId);
          const newId = matchedId || groupNodeId;
          if (!newId || newId === edge[outerEnd]) {
            removeEdge(edgeId);
            droppedCrossEdgeCount++;
            continue;
          }
          const normalized = normalizeEdgeDirectionality(edge.directionality);
          const arrowsToward = new Set(normalized.arrowsToward || []);
          if (arrowsToward.has(oldId)) {
            arrowsToward.delete(oldId);
            arrowsToward.add(newId);
          }
          edge[innerEnd] = newId;
          edge.directionality = { ...normalized, arrowsToward };
          if (matchedId) reattachedCrossEdgeCount++;
          else movedToGroupNodeCount++;
        }

        if (movedToGroupNodeCount > 0 || droppedCrossEdgeCount > 0) {
          console.warn(`[refreshNodeGroupFromDefinition] ${movedToGroupNodeCount} outside connection(s) lost their inner node and moved onto the group's node; ${droppedCrossEdgeCount} dropped (would have looped onto the group's node).`);
        }

        result = { memberCount: newInstanceIds.length, reattachedCrossEdgeCount, movedToGroupNodeCount, droppedCrossEdgeCount };
        console.log(`[refreshNodeGroupFromDefinition] Refreshed group ${groupId} with ${newInstanceIds.length} member(s) from definition graph ${defGraphId}.`);
      }));
      return result;
    },

    // ─── NODE PROTOTYPE MANAGEMENT ───────────────────────────────────────────────

    /**
     * Adds a new node prototype to the global pool and pins it to the right panel.
     *
     * Does nothing if a prototype with the same ID already exists. Auto-generates a UUID
     * if `prototypeData.id` is absent. Sets `agentConfig` to null if not provided.
     *
     * @param {Object} prototypeData - Prototype fields (name, color, description, etc.).
     * @param {string} [prototypeData.id] - Optional ID; auto-generated UUID if omitted.
     */
    addNodePrototype: (prototypeData) => {
      api.setChangeContext({ type: 'prototype_create', target: 'prototype' });
      return set(produce((draft) => {
        const prototypeId = prototypeData.id || uuidv4();
        if (!draft.nodePrototypes.has(prototypeId)) {
          const createdAt = prototypeData.createdAt || new Date().toISOString();
          // Ensure agentConfig defaults to null if not provided
          const agentConfig = prototypeData.agentConfig !== undefined ? prototypeData.agentConfig : null;
          draft.nodePrototypes.set(prototypeId, { ...prototypeData, id: prototypeId, createdAt, agentConfig });
          seedTypeRung(draft, prototypeId);

          // Save the new prototype by default
          draft.savedNodeIds.add(prototypeId);
          draft.savedNodeIds = new Set(draft.savedNodeIds);
        }
      }));
    },

    /**
     * Upserts a prototype into the protected catalog so it shows up in All Things
     * and is excluded from cleanup. Intended for local Orbit index entries.
     */
    upsertProtectedPrototype: (prototypeData) => {
      // NOT 'prototype_create': orbitLocalIndex materializes the entire catalog
      // through this in a loop at startup, which flooded history on every launch.
      api.setChangeContext({ type: 'protected_prototype_upsert', target: 'protected_prototype' });
      let prototypeId = prototypeData.id;
      set(produce((draft) => {
        prototypeId = prototypeId || prototypeData.uri || uuidv4();

        const existing = draft.nodePrototypes.get(prototypeId);
        if (existing) {
          draft.nodePrototypes.set(prototypeId, {
            ...existing,
            ...prototypeData,
            id: prototypeId,
            isOrbitCatalog: true,
          });
        } else {
          const createdAt = prototypeData.createdAt || new Date().toISOString();
          draft.nodePrototypes.set(prototypeId, {
            ...prototypeData,
            id: prototypeId,
            createdAt,
            isOrbitCatalog: true,
          });
        }

        if (!draft.protectedPrototypeIds) draft.protectedPrototypeIds = new Set();
        draft.protectedPrototypeIds.add(prototypeId);
      }));
      return prototypeId;
    },

    /**
     * Adds a node prototype with name-based deduplication.
     *
     * If a prototype with the same name (case-insensitive) already exists, merges
     * `semanticMetadata` from the incoming data into the existing prototype and returns
     * the existing ID. Otherwise delegates to `addNodePrototype`.
     *
     * @param {Object} prototypeData - Same shape as `addNodePrototype`.
     * @returns {string} The ID of the existing or newly created prototype.
     */
    addNodePrototypeWithDeduplication: (prototypeData) => {
      let resultId = null;

      set(produce((draft) => {
        // Check for existing nodes with the same name
        const existingNodeWithSameName = Array.from(draft.nodePrototypes.values())
          .find(prototype => prototype.name?.toLowerCase().trim() === prototypeData.name?.toLowerCase().trim());

        if (existingNodeWithSameName) {
          // If found, merge semantic metadata if the new node has it
          if (prototypeData.semanticMetadata && !existingNodeWithSameName.semanticMetadata) {
            existingNodeWithSameName.semanticMetadata = prototypeData.semanticMetadata;
          } else if (prototypeData.semanticMetadata && existingNodeWithSameName.semanticMetadata) {
            // Merge external links and relationships
            const existingLinks = existingNodeWithSameName.semanticMetadata.externalLinks || [];
            const newLinks = prototypeData.semanticMetadata.externalLinks || [];
            const combinedLinks = [...new Set([...existingLinks, ...newLinks])];

            const existingRelationships = existingNodeWithSameName.semanticMetadata.relationships || [];
            const newRelationships = prototypeData.semanticMetadata.relationships || [];
            const combinedRelationships = [...existingRelationships, ...newRelationships];

            existingNodeWithSameName.semanticMetadata = {
              ...existingNodeWithSameName.semanticMetadata,
              ...prototypeData.semanticMetadata,
              externalLinks: combinedLinks,
              relationships: combinedRelationships,
              confidence: Math.max(
                existingNodeWithSameName.semanticMetadata.confidence || 0,
                prototypeData.semanticMetadata.confidence || 0
              )
            };
          }

          // Update description if the existing one is empty and new one has content
          if ((!existingNodeWithSameName.description || existingNodeWithSameName.description.trim() === '')
            && prototypeData.description && prototypeData.description.trim() !== '') {
            existingNodeWithSameName.description = prototypeData.description;
          }

          resultId = existingNodeWithSameName.id;
        } else {
          // No duplicate found, create new node
          const prototypeId = prototypeData.id || uuidv4();
          const createdAt = prototypeData.createdAt || new Date().toISOString();
          draft.nodePrototypes.set(prototypeId, { ...prototypeData, id: prototypeId, createdAt });
          seedTypeRung(draft, prototypeId);
          resultId = prototypeId;
        }
      }));

      return resultId;
    },

    /**
     * Identifies pairs of node prototypes whose names are similar enough to be duplicates.
     *
     * Uses Levenshtein distance-based similarity. Returns pairs where both prototypes
     * have similarity ≥ `threshold`. Does not modify state.
     *
     * @param {number} [threshold=0.8] - Similarity threshold in [0, 1].
     * @returns {Array<{proto1: NodePrototype, proto2: NodePrototype, similarity: number}>}
     */
    findPotentialDuplicates: (threshold = 0.8) => {
      const state = get();
      const prototypes = Array.from(state.nodePrototypes.values());
      const duplicateGroups = [];

      for (let i = 0; i < prototypes.length; i++) {
        const current = prototypes[i];
        const duplicates = [];

        for (let j = i + 1; j < prototypes.length; j++) {
          const other = prototypes[j];
          const similarity = calculateStringSimilarity(current.name, other.name);

          if (similarity >= threshold) {
            duplicates.push({
              node: other,
              similarity: similarity,
              reasons: [
                similarity === 1.0 ? 'Exact name match' : `${Math.round(similarity * 100)}% name similarity`
              ]
            });
          }
        }

        if (duplicates.length > 0) {
          duplicateGroups.push({
            primary: current,
            duplicates: duplicates,
            totalNodes: duplicates.length + 1
          });
        }
      }

      return duplicateGroups;
    },

    /**
     * Merges a secondary node prototype into a primary, transferring all instances, edges,
     * and definition graphs to the primary, then deletes the secondary.
     *
     * After the merge: all instances that referenced `secondaryId` are updated to
     * reference `primaryId`; all edges referencing the secondary prototype's instances
     * are preserved; all definition graphs previously owned by the secondary are re-owned
     * by the primary.
     *
     * @param {string} primaryId - The prototype to merge INTO (survives).
     * @param {string} secondaryId - The prototype to merge FROM (deleted after merge).
     */
    mergeNodePrototypes: (primaryId, secondaryId) => ctxSet({ type: 'prototype_merge', primaryId, secondaryId }, produce((draft) => {
      const primary = draft.nodePrototypes.get(primaryId);
      const secondary = draft.nodePrototypes.get(secondaryId);

      if (!primary || !secondary) {
        console.error(`[mergeNodePrototypes] Invalid IDs: ${primaryId}, ${secondaryId}`);
        return;
      }

      // Merge semantic metadata
      if (secondary.semanticMetadata) {
        if (!primary.semanticMetadata) {
          primary.semanticMetadata = { ...secondary.semanticMetadata };
        } else {
          // Merge external links
          const existingLinks = primary.semanticMetadata.externalLinks || [];
          const newLinks = secondary.semanticMetadata.externalLinks || [];
          const combinedLinks = [...new Set([...existingLinks, ...newLinks])];

          // Merge relationships
          const existingRelationships = primary.semanticMetadata.relationships || [];
          const newRelationships = secondary.semanticMetadata.relationships || [];
          const combinedRelationships = [...existingRelationships, ...newRelationships];

          primary.semanticMetadata = {
            ...primary.semanticMetadata,
            ...secondary.semanticMetadata,
            externalLinks: combinedLinks,
            relationships: combinedRelationships,
            confidence: Math.max(
              primary.semanticMetadata.confidence || 0,
              secondary.semanticMetadata.confidence || 0
            )
          };
        }
      }

      // Fill a missing description; never replace one that exists.
      //
      // This used to keep whichever description was LONGER, which is not the
      // same thing: it silently threw away a deliberately terse description in
      // favour of a rambling one, and the user never saw the edit. Length is
      // not a proxy for quality. If the survivor has said something, that
      // stands — anything the other side had is offered as an explicit
      // carry-over choice before the merge instead (see computeCarryOver).
      if (secondary.description && secondary.description.trim() !== '') {
        if (!primary.description || primary.description.trim() === '') {
          primary.description = secondary.description;
        }
      }

      // Update all instances that reference the secondary prototype, deduplicating per graph
      for (const graph of draft.graphs.values()) {
        if (!graph.instances) continue;

        // A Thing-group's title node, or a Thing opened in place, belongs to
        // its group or box: it takes the primary's Thing where it stands and is
        // never merged away (that left its group pointing at nothing, which a
        // collaborator's copy then kept and this one didn't).
        const anchorIds = new Set();
        for (const group of graph.groups?.values?.() || []) {
          if (group.anchorInstanceId) anchorIds.add(group.anchorInstanceId);
        }
        const standsAlone = (instId, inst) => anchorIds.has(instId) || inst.isGroupAnchor || !!inst.openDefinition;

        // Find instances of primary and secondary in this graph
        let primaryInstId = null;
        const secondaryInstIds = [];
        for (const [instId, inst] of graph.instances.entries()) {
          if (inst.prototypeId === secondaryId && standsAlone(instId, inst)) {
            inst.prototypeId = primaryId;
            continue;
          }
          if (inst.prototypeId === primaryId && !primaryInstId && !standsAlone(instId, inst)) {
            primaryInstId = instId;
          }
          if (inst.prototypeId === secondaryId) {
            secondaryInstIds.push(instId);
          }
        }

        if (secondaryInstIds.length === 0) continue;

        if (primaryInstId) {
          // Graph already has a primary instance — remap edges and remove secondary instances
          for (const secInstId of secondaryInstIds) {
            // Remap edges that reference the secondary instance to the primary instance
            for (const edgeId of (graph.edgeIds || [])) {
              const edge = draft.edges.get(edgeId);
              if (!edge) continue;
              if (edge.sourceId === secInstId) edge.sourceId = primaryInstId;
              if (edge.destinationId === secInstId) edge.destinationId = primaryInstId;
              // Remap directionality set
              if (edge.directionality?.arrowsToward?.has(secInstId)) {
                edge.directionality.arrowsToward.delete(secInstId);
                edge.directionality.arrowsToward.add(primaryInstId);
              }
            }
            // Remove self-loop edges created by the remap
            if (graph.edgeIds) {
              const edgeIdsToRemove = [];
              for (const edgeId of graph.edgeIds) {
                const edge = draft.edges.get(edgeId);
                if (edge && edge.sourceId === edge.destinationId) {
                  edgeIdsToRemove.push(edgeId);
                }
              }
              for (const edgeId of edgeIdsToRemove) {
                graph.edgeIds = graph.edgeIds.filter(id => id !== edgeId);
                draft.edges.delete(edgeId);
              }
            }
            replaceGroupMember(graph, secInstId, primaryInstId);
            graph.instances.delete(secInstId);
          }
        } else {
          // No primary instance exists — just remap the first secondary, remove the rest
          const [keepInstId, ...extraInstIds] = secondaryInstIds;
          graph.instances.get(keepInstId).prototypeId = primaryId;
          for (const extraId of extraInstIds) {
            // Remap edges from extra duplicates to the kept instance
            for (const edgeId of (graph.edgeIds || [])) {
              const edge = draft.edges.get(edgeId);
              if (!edge) continue;
              if (edge.sourceId === extraId) edge.sourceId = keepInstId;
              if (edge.destinationId === extraId) edge.destinationId = keepInstId;
              if (edge.directionality?.arrowsToward?.has(extraId)) {
                edge.directionality.arrowsToward.delete(extraId);
                edge.directionality.arrowsToward.add(keepInstId);
              }
            }
            // Remove self-loop edges
            if (graph.edgeIds) {
              const edgeIdsToRemove = [];
              for (const edgeId of graph.edgeIds) {
                const edge = draft.edges.get(edgeId);
                if (edge && edge.sourceId === edge.destinationId) {
                  edgeIdsToRemove.push(edgeId);
                }
              }
              for (const edgeId of edgeIdsToRemove) {
                graph.edgeIds = graph.edgeIds.filter(id => id !== edgeId);
                draft.edges.delete(edgeId);
              }
            }
            replaceGroupMember(graph, extraId, keepInstId);
            graph.instances.delete(extraId);
          }
        }
      }

      // Update definition graph references
      if (secondary.definitionGraphIds) {
        primary.definitionGraphIds = primary.definitionGraphIds || [];
        for (const graphId of secondary.definitionGraphIds) {
          if (!primary.definitionGraphIds.includes(graphId)) {
            primary.definitionGraphIds.push(graphId);
          }
        }
      }

      // Update saved node references
      if (draft.savedNodeIds.has(secondaryId)) {
        draft.savedNodeIds.delete(secondaryId);
        draft.savedNodeIds.add(primaryId);
      }

      // Update saved graph references  
      if (draft.savedGraphIds.has(secondaryId)) {
        draft.savedGraphIds.delete(secondaryId);
        draft.savedGraphIds.add(primaryId);
      }

      // Re-point connections that used the secondary as their TYPE.
      //
      // A thing can be a connection's type as well as a node on the canvas
      // (edge.typeNodeId is resolved against nodePrototypes in places, e.g.
      // NodeCanvas' connection-type lookup). Only the endpoints were being
      // re-pointed above, so merging a thing that types connections left every
      // one of them naming a prototype that no longer exists — the connections
      // silently lost their type.
      for (const edge of draft.edges.values()) {
        if (edge.typeNodeId === secondaryId) {
          edge.typeNodeId = primaryId;
        }
        if (Array.isArray(edge.definitionNodeIds) && edge.definitionNodeIds.includes(secondaryId)) {
          edge.definitionNodeIds = [...new Set(
            edge.definitionNodeIds.map((id) => (id === secondaryId ? primaryId : id))
          )];
        }
      }

      // Update active definition node if it referenced the secondary
      if (draft.activeDefinitionNodeId === secondaryId) {
        draft.activeDefinitionNodeId = primaryId;
      }

      // Remap right panel tabs referencing the secondary prototype, then deduplicate
      if (Array.isArray(draft.rightPanelTabs)) {
        // If a tab already exists for primaryId, just remove the secondary tab
        const hasPrimaryTab = draft.rightPanelTabs.some(tab => tab && tab.type === 'node' && tab.nodeId === primaryId);
        if (hasPrimaryTab) {
          // Remove any tabs for the secondary node (primary tab already covers it)
          const filtered = draft.rightPanelTabs.filter(tab => !(tab && tab.type === 'node' && tab.nodeId === secondaryId));
          draft.rightPanelTabs.length = 0;
          filtered.forEach(t => draft.rightPanelTabs.push(t));
        } else {
          // No primary tab exists — remap the secondary tab to the primary
          draft.rightPanelTabs.forEach(tab => {
            if (tab && tab.type === 'node' && tab.nodeId === secondaryId) {
              tab.nodeId = primaryId;
              if (primary?.name) tab.title = primary.name;
            }
          });
        }
      }

      // Update type node references in other prototypes. The primary is skipped: if it
      // was typed BY the secondary, re-pointing would type it by itself, which
      // setNodeType's own guards exist to prevent and which seeding would then
      // transcribe into a [X, X] chain.
      for (const prototype of draft.nodePrototypes.values()) {
        if (prototype.typeNodeId !== secondaryId) continue;
        prototype.typeNodeId = prototype.id === primaryId ? THING_PROTOTYPE_ID : primaryId;
      }

      // Rescue a hand-built ladder the secondary owned, before the re-point below
      // rewrites it and the delete at the end takes it away for good.
      //
      // The survivor always carries a chain of its own now, so nothing downstream would
      // notice the loss: it would simply keep its seeded [self, type, Thing] and the
      // authored ladder would be gone. Only ever overwrites a seeded chain — an authored
      // chain on the survivor outranks one folded in. Must run BEFORE the re-point loop,
      // which rewrites index 0 of the secondary's own chain to the primary and would
      // make a merely-seeded chain read as authored.
      if (secondary.abstractionChains) {
        for (const dimension of Object.keys(secondary.abstractionChains)) {
          const donor = secondary.abstractionChains[dimension];
          if (!Array.isArray(donor) || isSeededChain(secondary, donor)) continue;
          if (!isSeededChain(primary, primary.abstractionChains?.[dimension])) continue;
          if (!primary.abstractionChains) primary.abstractionChains = {};
          const seen = new Set();
          const rescued = [];
          for (const id of donor) {
            const mapped = id === secondaryId ? primaryId : id;
            if (seen.has(mapped)) continue;
            seen.add(mapped);
            rescued.push(mapped);
          }
          primary.abstractionChains[dimension] = rescued;
        }
      }

      // Re-point abstraction chains that name the secondary.
      //
      // A chain is an ordered list of prototype ids (the Is-a hierarchy), and
      // it is serialized verbatim, so a chain left naming a deleted prototype
      // saves that dangling id and reloads with it. De-duplicated because a
      // chain that named BOTH sides would otherwise list the survivor twice —
      // the same rung claimed at two levels of generality.
      for (const prototype of draft.nodePrototypes.values()) {
        const chains = prototype.abstractionChains;
        if (!chains || typeof chains !== 'object') continue;
        for (const dimension of Object.keys(chains)) {
          const chain = chains[dimension];
          if (!Array.isArray(chain) || !chain.includes(secondaryId)) continue;
          const seen = new Set();
          const rebuilt = [];
          for (const id of chain) {
            const mapped = id === secondaryId ? primaryId : id;
            if (seen.has(mapped)) continue;
            seen.add(mapped);
            rebuilt.push(mapped);
          }
          chains[dimension] = rebuilt;
        }
      }

      // Re-point node-groups anchored to the secondary, and bring their
      // mirrored name/colour into line with the survivor — a group keeps its
      // own copies of those (see syncNodeGroupsToPrototype), so re-pointing
      // alone would leave a group labelled with the folded-in thing's name.
      for (const graph of draft.graphs.values()) {
        graph.groups?.forEach((group) => {
          if (group.linkedNodePrototypeId !== secondaryId) return;
          group.linkedNodePrototypeId = primaryId;
          if (primary.name !== undefined) group.name = primary.name;
          if (primary.color !== undefined) group.color = primary.color;
        });
      }

      // Remap graphs' definingNodeIds from the secondary to the primary
      for (const [graphId, graph] of draft.graphs.entries()) {
        if (Array.isArray(graph.definingNodeIds) && graph.definingNodeIds.includes(secondaryId)) {
          const remapped = graph.definingNodeIds.map(id => id === secondaryId ? primaryId : id);
          // De-duplicate while preserving order
          const seen = new Set();
          const deduped = [];
          for (const id of remapped) {
            if (!seen.has(id)) {
              seen.add(id);
              deduped.push(id);
            }
          }
          graph.definingNodeIds = deduped;
          console.log(`[mergeNodePrototypes] Remapped graph ${graphId} definingNodeIds to`, graph.definingNodeIds);
        }
      }

      // Close redundant active graph tabs (definition graphs of the secondary node)
      if (secondary.definitionGraphIds) {
        for (const graphId of secondary.definitionGraphIds) {
          // Remove from open graphs
          const index = draft.openGraphIds.indexOf(graphId);
          if (index !== -1) {
            draft.openGraphIds.splice(index, 1);
          }

          // Update active graph if it was the merged node's definition
          if (draft.activeGraphId === graphId && primary.definitionGraphIds && primary.definitionGraphIds.length > 0) {
            draft.activeGraphId = primary.definitionGraphIds[0];
          }
        }
      }

      // Note: Node definition indices will be updated if/when that system is implemented

      // Remove the secondary prototype
      draft.nodePrototypes.delete(secondaryId);

      console.log(`[mergeNodePrototypes] Merged ${secondary.name} into ${primary.name}`);
    })),

    /**
     * Merges the definition graphs of two prototypes according to a strategy.
     *
     * Strategies:
     * - `'combine'` (default): Appends secondary's definition graph IDs to primary's list.
     * - `'overwrite_with_primary'`: Secondary's definition graphs are removed.
     * - `'overwrite_with_secondary'`: Primary's definition graphs are replaced with secondary's.
     * - `'selective'`: Only graphs selected via `keepPrimary`/`keepSecondary` booleans are kept.
     *
     * All affected graphs have their `definingNodeIds` updated to reference `primaryId`.
     *
     * @param {string} primaryId - Primary prototype ID.
     * @param {string} secondaryId - Secondary prototype ID.
     * @param {Object} [mergeOptions]
     * @param {'combine'|'overwrite_with_primary'|'overwrite_with_secondary'|'selective'} [mergeOptions.strategy='combine']
     * @param {boolean} [mergeOptions.keepPrimary] - For 'selective': retain primary's graphs.
     * @param {boolean} [mergeOptions.keepSecondary] - For 'selective': retain secondary's graphs.
     */
    mergeDefinitionGraphs: (primaryId, secondaryId, mergeOptions = { strategy: 'combine' }) => ctxSet({ type: 'definition_merge', primaryId, secondaryId }, produce((draft) => {
      const primary = draft.nodePrototypes.get(primaryId);
      const secondary = draft.nodePrototypes.get(secondaryId);

      if (!primary || !secondary) {
        console.error(`[mergeDefinitionGraphs] Invalid IDs: ${primaryId}, ${secondaryId}`);
        return;
      }

      const { strategy, keepPrimary, keepSecondary } = mergeOptions;

      if (strategy === 'overwrite_with_primary') {
        // Keep only primary's definition graphs, close secondary's tabs
        if (secondary.definitionGraphIds) {
          for (const graphId of secondary.definitionGraphIds) {
            const index = draft.openGraphIds.indexOf(graphId);
            if (index !== -1) {
              draft.openGraphIds.splice(index, 1);
            }
          }
        }
        // Primary definition graphs remain unchanged
      }
      else if (strategy === 'overwrite_with_secondary') {
        // Replace primary's definition graphs with secondary's
        if (primary.definitionGraphIds) {
          for (const graphId of primary.definitionGraphIds) {
            const index = draft.openGraphIds.indexOf(graphId);
            if (index !== -1) {
              draft.openGraphIds.splice(index, 1);
            }
          }
        }
        primary.definitionGraphIds = [...(secondary.definitionGraphIds || [])];
      }
      else if (strategy === 'selective') {
        // User chose specific graphs to keep
        const graphsToKeep = [];
        if (keepPrimary && primary.definitionGraphIds) {
          graphsToKeep.push(...primary.definitionGraphIds);
        }
        if (keepSecondary && secondary.definitionGraphIds) {
          graphsToKeep.push(...secondary.definitionGraphIds);
        }

        // Close tabs for graphs not being kept
        const allDefinitionGraphs = [
          ...(primary.definitionGraphIds || []),
          ...(secondary.definitionGraphIds || [])
        ];

        for (const graphId of allDefinitionGraphs) {
          if (!graphsToKeep.includes(graphId)) {
            const index = draft.openGraphIds.indexOf(graphId);
            if (index !== -1) {
              draft.openGraphIds.splice(index, 1);
            }
          }
        }

        primary.definitionGraphIds = [...new Set(graphsToKeep)];
      }
      else {
        // Default: 'combine' - merge all definition graphs
        if (secondary.definitionGraphIds) {
          primary.definitionGraphIds = primary.definitionGraphIds || [];
          for (const graphId of secondary.definitionGraphIds) {
            if (!primary.definitionGraphIds.includes(graphId)) {
              primary.definitionGraphIds.push(graphId);
            }
          }
        }
      }

      // Ensure all graphs previously owned by secondary now reference primary as a defining node
      const graphsToRemap = new Set([
        ...(primary.definitionGraphIds || []),
        ...((secondary.definitionGraphIds || []))
      ]);
      graphsToRemap.forEach(graphId => {
        const graph = draft.graphs.get(graphId);
        if (!graph) return;
        const current = Array.isArray(graph.definingNodeIds) ? graph.definingNodeIds : [];
        if (current.includes(secondaryId) || !current.includes(primaryId)) {
          const replaced = current.map(id => id === secondaryId ? primaryId : id);
          if (!replaced.includes(primaryId)) replaced.unshift(primaryId);
          const seen = new Set();
          const deduped = [];
          for (const id of replaced) {
            if (!seen.has(id)) { seen.add(id); deduped.push(id); }
          }
          graph.definingNodeIds = deduped;
          // Keep the graph listed under primary
        }
      });

      console.log(`[mergeDefinitionGraphs] Merged definition graphs using strategy: ${strategy}`);
    })),

    /**
     * Creates a copy of a node prototype with a " (Copy)" name suffix.
     *
     * The duplicate gets a new UUID and does not share definition graphs with the original.
     * Semantic metadata is shallow-copied with `isMergedNode` cleared.
     *
     * @param {string} prototypeId - ID of the prototype to duplicate.
     * @returns {string|null} The new duplicate prototype's ID, or null if the source
     *   prototype does not exist.
     */
    duplicateNodePrototype: (prototypeId) => {
      // The id is minted out here rather than returned from the producer. Immer refuses
      // a recipe that both mutates the draft and returns a value, so this threw on every
      // call — the action could not have worked at all.
      const newId = uuidv4();
      let created = false;
      ctxSet({ type: 'prototype_duplicate', prototypeId }, produce((draft) => {
      const original = draft.nodePrototypes.get(prototypeId);
      if (!original) {
        console.error(`[duplicateNodePrototype] Node prototype ${prototypeId} not found`);
        return;
      }

      const duplicated = {
        ...original,
        id: newId,
        name: `${original.name} (Copy)`,
        // Clear semantic metadata to create a true duplicate for testing
        semanticMetadata: original.semanticMetadata ? {
          ...original.semanticMetadata,
          isMergedNode: false,
          mergedFrom: undefined
        } : undefined,
        // Chains name their owner at index 0, so a verbatim copy would leave the
        // duplicate owning a chain it does not appear in — which the carousel reports
        // as "Current node not found in abstraction chain" and renders as nothing.
        // The copy starts with a fresh chain of its own instead.
        abstractionChains: undefined
      };

      draft.nodePrototypes.set(newId, duplicated);
      seedTypeRung(draft, newId);
      created = true;
      console.log(`[duplicateNodePrototype] Created duplicate: ${duplicated.name}`);
      }));

      return created ? newId : null;
    },

    /**
     * Merge one thing into another as a single, undoable action.
     *
     * Wraps the two existing primitives so the whole thing — carrying over the
     * fields the survivor was missing, settling the definition webs, folding
     * the prototypes together — lands as ONE entry on the undo stack. Done as
     * three separate calls it would take three Cmd+Zs to walk back, and the
     * intermediate states are not ones the user ever asked for.
     *
     * Carry-over is gap-fill only: every field in `carryOver` is one the
     * survivor did not have. The caller decides which to apply; nothing here
     * overwrites a value the survivor already holds.
     *
     * @param {string} survivorId - The thing that remains.
     * @param {string} loserId - The thing folded into it and removed.
     * @param {Object} [options]
     * @param {Array<{field: string, value: *}>} [options.carryOver=[]] - Gap-fill patches to apply.
     * @param {'combine'|'overwrite_with_primary'|'overwrite_with_secondary'} [options.definitionStrategy='combine']
     * @returns {boolean} Whether the merge ran.
     */
    mergeThings: (survivorId, loserId, options = {}) => {
      const { carryOver = [], definitionStrategy = 'combine' } = options;
      const state = api.getState();

      if (survivorId === loserId) return false;
      if (!state.nodePrototypes.has(survivorId) || !state.nodePrototypes.has(loserId)) {
        console.warn('[graphStore] mergeThings: one or both things no longer exist', { survivorId, loserId });
        return false;
      }

      // Grouped explicitly. Setting a change context is not enough: the two
      // primitives below are themselves ctxSet calls that stamp their OWN
      // contexts, so without a transaction one merge lands as three separate
      // entries and takes three Cmd+Zs to walk back — through intermediate
      // states the user never asked for (carry-over applied but not merged).
      return api.withHistoryTransaction(`Merge "${state.nodePrototypes.get(loserId)?.name || 'thing'}"`, () => {
      api.setChangeContext({ type: 'thing_merge', survivorId, loserId });

      if (carryOver.length > 0) {
        set(produce((draft) => {
          const survivor = draft.nodePrototypes.get(survivorId);
          if (!survivor) return;
          for (const { field, value } of carryOver) {
            if (field === 'image') {
              // Moves as a unit: an aspect ratio without its image, or a
              // thumbnail pointing at a different picture, is worse than none.
              survivor.imageSrc = value?.imageSrc;
              survivor.thumbnailSrc = value?.thumbnailSrc;
              survivor.imageAspectRatio = value?.imageAspectRatio;
            } else if (field === 'abstractionChains') {
              survivor.abstractionChains = { ...(survivor.abstractionChains || {}), ...(value || {}) };
            } else {
              survivor[field] = value;
            }
          }
        }));
      }

      state.mergeDefinitionGraphs(survivorId, loserId, { strategy: definitionStrategy });

      // mergeNodePrototypes unconditionally UNIONS the loser's definition webs
      // into the survivor's. That silently defeats any strategy that meant to
      // drop some: 'overwrite_with_primary' closes the loser's tabs but never
      // clears its list, so the union puts every one of them straight back.
      // (It looked like it worked for 'overwrite_with_secondary' only because
      // unioning a list into itself is a no-op.) So capture what the strategy
      // decided and restore it after the union has had its way.
      const intendedDefinitions = definitionStrategy === 'combine'
        ? null
        : [...(api.getState().nodePrototypes.get(survivorId)?.definitionGraphIds || [])];

      api.getState().mergeNodePrototypes(survivorId, loserId);

      if (intendedDefinitions) {
        set(produce((draft) => {
          const survivor = draft.nodePrototypes.get(survivorId);
          if (survivor) survivor.definitionGraphIds = intendedDefinitions;
        }));
      }
      return true;
      });
    },

    /**
     * Fold several things into one, as a single undo step.
     *
     * The set form of mergeThings, for a merge asked for by selecting things
     * rather than found by the scan. It is pairwise merges into the survivor
     * inside one transaction, so Cmd+Z puts every one of them back at once.
     *
     * @param {string} survivorId - The thing that remains.
     * @param {string[]} loserIds - The things folded into it and removed.
     * @param {Object} [options]
     * @param {Array<{field: string, value: *}>} [options.carryOver=[]] - Gap-fill patches, each already
     *   taken from whichever thing was chosen for it.
     * @param {string|null} [options.definitionsFrom=null] - Keep only this thing's definition webs;
     *   null combines everyone's.
     * @returns {string[]} The ids merged away; empty when nothing ran.
     */
    mergeThingSet: (survivorId, loserIds, options = {}) => {
      const { carryOver = [], definitionsFrom = null } = options;
      const state = api.getState();
      if (!state.nodePrototypes.has(survivorId)) return [];
      const losers = [...new Set(loserIds || [])]
        .filter((id) => id !== survivorId && state.nodePrototypes.has(id));
      if (losers.length === 0) return [];

      // Keeping one merged-in thing's webs means taking them on its merge and
      // then holding them against every later one, so that thing goes first.
      const keepLoserWebs = definitionsFrom && losers.includes(definitionsFrom);
      const ordered = keepLoserWebs
        ? [definitionsFrom, ...losers.filter((id) => id !== definitionsFrom)]
        : losers;

      return api.withHistoryTransaction(`Merge into "${state.nodePrototypes.get(survivorId)?.name || 'thing'}"`, () => {
        const merged = [];
        ordered.forEach((loserId, i) => {
          const definitionStrategy = !definitionsFrom
            ? 'combine'
            : (keepLoserWebs && i === 0 ? 'overwrite_with_secondary' : 'overwrite_with_primary');
          const ok = api.getState().mergeThings(survivorId, loserId, {
            carryOver: i === 0 ? carryOver : [],
            definitionStrategy
          });
          if (ok) merged.push(loserId);
        });
        return merged;
      });
    },

    /**
     * Record that two things are NOT the same, so the duplicate scan stops
     * asking about them.
     *
     * Persisted with the universe rather than held in the modal, which is where
     * this lived at first: the scan is deterministic, so every reopen produced
     * the identical pair and the user was asked again about something they had
     * already ruled on.
     *
     * @param {string} pairKey - "idA|idB", ids sorted (see duplicateScan).
     */
    dismissDuplicatePair: (pairKey) => ctxSet({ type: 'duplicate_dismiss', pairKey }, produce((draft) => {
      if (!pairKey) return;
      draft.mergeDismissals = { ...(draft.mergeDismissals || {}), [pairKey]: true };
    })),

    /** Undo a dismissal — the pair goes back into the review list. */
    restoreDuplicatePair: (pairKey) => ctxSet({ type: 'duplicate_dismiss', pairKey }, produce((draft) => {
      if (!pairKey || !draft.mergeDismissals) return;
      const { [pairKey]: _removed, ...rest } = draft.mergeDismissals;
      draft.mergeDismissals = rest;
    })),

    /**
     * Drop dismissals naming a thing that no longer exists.
     *
     * Merging removes a prototype, so without this the list only ever grows —
     * and an id can in principle be reused by an import, which would silently
     * hide a pair nobody ruled on.
     */
    pruneDuplicateDismissals: () => ctxSet({ type: 'duplicate_dismiss' }, produce((draft) => {
      const current = draft.mergeDismissals || {};
      const kept = {};
      let dropped = 0;
      for (const key of Object.keys(current)) {
        const [a, b] = key.split('|');
        if (draft.nodePrototypes.has(a) && draft.nodePrototypes.has(b)) kept[key] = true;
        else dropped += 1;
      }
      if (dropped > 0) draft.mergeDismissals = kept;
    })),

    // ─── NODE INSTANCE MANAGEMENT ────────────────────────────────────────────────

    /**
     * Adds a new instance of a prototype to a specific graph at the given position.
     *
     * @param {string} graphId - ID of the target graph.
     * @param {string} prototypeId - ID of the prototype to instantiate.
     * @param {{x: number, y: number}} position - Canvas coordinates for the new instance.
     * @param {string} [instanceId] - Optional specific instance ID; auto-generated if omitted.
     */
    addNodeInstance: (graphId, prototypeId, position, instanceId = uuidv4()) => {
      api.setChangeContext({ type: 'node_place', target: 'instance', finalize: true });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        const prototype = draft.nodePrototypes.get(prototypeId);

        if (!graph || !prototype) {
          console.error(`[addNodeInstance] Invalid graphId (${graphId}) or prototypeId (${prototypeId})`);
          return;
        }

        const newInstance = {
          id: instanceId,
          prototypeId,
          x: position.x,
          y: position.y,
          scale: 1,
        };

        if (!graph.instances) {
          graph.instances = new Map();
        }
        graph.instances.set(instanceId, newInstance);
      }));
    },

    /**
     * Point an existing instance at a different prototype, in place.
     *
     * Used when a composition layer finds a node of its own name already on the
     * canvas: the layer's prototype carries the definition web, but the instance
     * the user can already see (and whose edges already attach to it) is the one
     * that should become the layer's anchor. Re-pointing keeps every edge intact
     * — they reference the instance, not the prototype — where deleting and
     * re-adding would silently drop them.
     *
     * Position and size are preserved; only identity moves.
     *
     * @param {string} graphId
     * @param {string} instanceId - Instance to re-point
     * @param {string} prototypeId - Prototype it should now represent
     */
    retargetNodeInstance: (graphId, instanceId, prototypeId) => {
      api.setChangeContext({ type: 'node_retarget', target: 'instance', finalize: true });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        const prototype = draft.nodePrototypes.get(prototypeId);
        const instance = graph?.instances?.get(instanceId);

        if (!graph || !prototype || !instance) {
          console.error(`[retargetNodeInstance] Invalid graphId (${graphId}), instanceId (${instanceId}) or prototypeId (${prototypeId})`);
          return;
        }
        if (instance.prototypeId === prototypeId) return;

        instance.prototypeId = prototypeId;
      }));
    },

    /**
     * Hard-deletes a node instance and all of its connected edges in a single transaction.
     *
     * If the instance is a group anchor, its associated group is also deleted.
     * Removes the instance from any group membership lists. Clears any pending-deletion entry.
     *
     * @param {string} graphId - Graph containing the instance.
     * @param {string} instanceId - Instance to permanently delete.
     */
    removeNodeInstance: (graphId, instanceId) => {
      // Deleting inside an open definition deletes from the definition.
      const owner = openOwnerOf(get(), graphId, instanceId);
      if (owner) return get().removeNodeInstance(owner.graphId, owner.instanceId);

      // Get prototype ID for description context BEFORE entering Immer if possible, or just pass instanceId
      // Ideally we want to know what we are deleting. We can't easily access state outside of set unless we use get().
      const state = get();
      const graph = state.graphs.get(graphId);
      const instance = graph?.instances?.get(instanceId);
      const prototypeId = instance?.prototypeId;

      api.setChangeContext({ type: 'node_delete', target: 'instance', graphId, prototypeId });

      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph || !graph.instances?.has(instanceId)) {
          console.warn(`[removeNodeInstance] Instance ${instanceId} not found in graph ${graphId}.`);
          return;
        }

        // If this instance is a group anchor, also delete its associated group
        const inst = graph.instances.get(instanceId);
        if (inst?.isGroupAnchor && inst.anchorForGroupId && graph.groups?.has(inst.anchorForGroupId)) {
          console.log(`[removeNodeInstance] Instance ${instanceId} is anchor for group ${inst.anchorForGroupId}, deleting group too.`);
          graph.groups.delete(inst.anchorForGroupId);
        }

        // Delete connected edges first — including ones reaching it through a box it
        // opens, and ones living in an outer graph (a connection into a definition).
        const edgesToDelete = [];
        const deletedIds = new Set([instanceId]);
        for (const [edgeId, edge] of draft.edges.entries()) {
          if (edgeTouches(edge, deletedIds)) {
            edgesToDelete.push(edgeId);
          }
        }
        edgesToDelete.forEach(edgeId => draft.edges.delete(edgeId));
        dropEdgeIdsEverywhere(draft, new Set(edgesToDelete));

        // Delete the instance
        graph.instances.delete(instanceId);

        // Clean up group membership - remove this instance from any groups it belongs to
        if (graph.groups) {
          for (const [groupId, group] of graph.groups.entries()) {
            if (group.memberInstanceIds?.includes(instanceId)) {
              group.memberInstanceIds = group.memberInstanceIds.filter(id => id !== instanceId);
              console.log(`[removeNodeInstance] Removed instance ${instanceId} from group ${groupId}`);
            }
          }
        }

        // Ensure any soft-deletion bookkeeping is cleared
        draft.pendingDeletions.delete(instanceId);

        console.log(`[removeNodeInstance] Permanently deleted instance ${instanceId} and ${edgesToDelete.length} connected edges`);
      }));
    },

    /**
     * Hard-deletes multiple instances and all of their connected edges in a single transaction.
     *
     * @param {string} graphId - Graph containing the instances.
     * @param {string[]|Set<string>} instanceIds - Instances to permanently delete.
     */
    removeMultipleNodeInstances: (graphId, instanceIds) => {
      if (!instanceIds || (instanceIds instanceof Set ? instanceIds.size === 0 : instanceIds.length === 0)) return;

      const viewIdSet = instanceIds instanceof Set ? instanceIds : new Set(instanceIds);

      api.setChangeContext({
        type: 'node_delete_batch',
        target: 'instance',
        graphId,
        count: viewIdSet.size
      });

      // Instances shown inside open definitions are deleted from those definitions,
      // all in the one write so it stays one undo step.
      const state = get();
      const idsByGraph = new Map();
      const instanceIdSet = new Set();
      viewIdSet.forEach(viewId => {
        const owner = openOwnerOf(state, graphId, viewId);
        const ownerGraphId = owner?.graphId || graphId;
        const instanceId = owner?.instanceId || viewId;
        instanceIdSet.add(instanceId);
        if (!idsByGraph.has(ownerGraphId)) idsByGraph.set(ownerGraphId, new Set());
        idsByGraph.get(ownerGraphId).add(instanceId);
      });

      set(produce((draft) => {
        if (!draft.graphs.get(graphId)) return;

        // Find all edges connected to any of the instances being removed — directly,
        // through a box one of them opens, or from an outer graph.
        const edgesToDelete = [];
        for (const [edgeId, edge] of draft.edges.entries()) {
          if (edgeTouches(edge, instanceIdSet)) {
            edgesToDelete.push(edgeId);
          }
        }

        // Delete the edges
        edgesToDelete.forEach(edgeId => draft.edges.delete(edgeId));
        dropEdgeIdsEverywhere(draft, new Set(edgesToDelete));

        idsByGraph.forEach((ids, ownerGraphId) => {
          const graph = draft.graphs.get(ownerGraphId);
          if (!graph) return;

          // Delete the instances
          ids.forEach(instanceId => {
            graph.instances.delete(instanceId);
            draft.pendingDeletions.delete(instanceId);
          });

          // Clean up group membership for all deleted instances
          if (graph.groups) {
            for (const [groupId, group] of graph.groups.entries()) {
              if (group.memberInstanceIds) {
                const originalLength = group.memberInstanceIds.length;
                group.memberInstanceIds = group.memberInstanceIds.filter(id => !ids.has(id));
                if (group.memberInstanceIds.length !== originalLength) {
                  console.log(`[removeMultipleNodeInstances] Cleaned up ${originalLength - group.memberInstanceIds.length} stale members from group ${groupId}`);
                }
              }
            }
          }
        });

        console.log(`[removeMultipleNodeInstances] Deleted ${instanceIdSet.size} instances and ${edgesToDelete.length} edges`);
      }));
    },

    /**
     * Force-deletes an instance bypassing grace-period protection.
     * Use for programmatic cleanup where soft-delete semantics don't apply.
     * @param {string} graphId
     * @param {string} instanceId
     */
    forceDeleteNodeInstance: (graphId, instanceId) => {
      const owner = openOwnerOf(get(), graphId, instanceId);
      if (owner) return get().forceDeleteNodeInstance(owner.graphId, owner.instanceId);

      const state = get();
      const graph = state.graphs.get(graphId);
      const instance = graph?.instances?.get(instanceId);
      const prototypeId = instance?.prototypeId;

      api.setChangeContext({ type: 'node_delete', target: 'instance', graphId, prototypeId });

      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph || !graph.instances?.has(instanceId)) {
          console.warn(`[forceDeleteNodeInstance] Instance ${instanceId} not found in graph ${graphId}.`);
          return;
        }

        // 1. Delete the instance from the graph
        graph.instances.delete(instanceId);

        // 2. Find all edges connected to this instance (directly, through a box it
        // opens, or from an outer graph) and delete them
        const edgesToDelete = [];
        const deletedIds = new Set([instanceId]);
        for (const [edgeId, edge] of draft.edges.entries()) {
          if (edgeTouches(edge, deletedIds)) {
            edgesToDelete.push(edgeId);
          }
        }

        edgesToDelete.forEach(edgeId => draft.edges.delete(edgeId));
        dropEdgeIdsEverywhere(draft, new Set(edgesToDelete));

        // Remove from pending deletions if it was there
        draft.pendingDeletions.delete(instanceId);

        console.log(`[forceDeleteNodeInstance] Permanently deleted instance ${instanceId}`);
      }));
    },

    /**
     * Restores a soft-deleted instance from `pendingDeletions` back into its graph.
     * @param {string} instanceId - Instance ID in pendingDeletions.
     */
    restoreNodeInstance: (instanceId) => ctxSet({ type: 'node_restore', instanceId }, produce((draft) => {
      const pendingDeletion = draft.pendingDeletions.get(instanceId);
      if (!pendingDeletion) {
        console.warn(`[restoreNodeInstance] No pending deletion found for instance ${instanceId}.`);
        return;
      }

      const { graphId, instanceData, connectedEdges } = pendingDeletion;
      const graph = draft.graphs.get(graphId);
      if (!graph) {
        console.warn(`[restoreNodeInstance] Graph ${graphId} not found for restoration.`);
        return;
      }

      // Restore the instance
      graph.instances.set(instanceId, instanceData);

      // Restore connected edges
      connectedEdges.forEach(([edgeId, edgeData]) => {
        draft.edges.set(edgeId, edgeData);
        // Add back to graph's edgeIds if not already there
        if (graph.edgeIds && !graph.edgeIds.includes(edgeId)) {
          graph.edgeIds.push(edgeId);
        }
      });

      // Remove from pending deletions
      draft.pendingDeletions.delete(instanceId);

      console.log(`[restoreNodeInstance] Restored instance ${instanceId} from pending deletion`);
    })),

    /**
     * Removes all soft-deleted instances whose grace period has elapsed.
     * Should be called periodically (e.g., on app focus or timer).
     */
    cleanupExpiredDeletions: () => ctxSet('expired_deletion_cleanup', produce((draft) => {
      const now = Date.now();
      const expiredIds = [];

      for (const [instanceId, deletion] of draft.pendingDeletions.entries()) {
        if (now - deletion.timestamp > draft.gracePeriodMs) {
          expiredIds.push(instanceId);
        }
      }

      expiredIds.forEach(instanceId => {
        const deletion = draft.pendingDeletions.get(instanceId);
        console.log(`[cleanupExpiredDeletions] Grace period expired for instance ${instanceId}, permanently deleting`);

        // Permanently delete the node and its edges
        const graph = draft.graphs.get(deletion.graphId);
        if (graph) {
          graph.instances.delete(instanceId);

          // Delete connected edges
          deletion.connectedEdges.forEach(([edgeId]) => {
            draft.edges.delete(edgeId);
            if (graph.edgeIds) {
              const index = graph.edgeIds.indexOf(edgeId);
              if (index > -1) {
                graph.edgeIds.splice(index, 1);
              }
            }
          });
        }

        draft.pendingDeletions.delete(instanceId);
      });

      if (expiredIds.length > 0) {
        console.log(`[cleanupExpiredDeletions] Cleaned up ${expiredIds.length} expired deletions`);
      }
    })),

    // ─── NODE & EDGE MUTATIONS ────────────────────────────────────────────────────

    /**
     * Updates a node prototype using an Immer recipe, affecting all its instances visually.
     *
     * Automatically syncs any name change to definition graphs and right-panel tab titles.
     *
     * @param {string} prototypeId - ID of the prototype to update.
     * @param {function} recipe - Immer recipe: `(prototype) => { prototype.name = '...'; }`.
     * @param {Object} [contextOptions] - Save/history context flags. Live-committing
     *   editors (canvas title, colour picker) pass `coalesce` while editing and
     *   `coalesceCommit`/`coalesceAbort` at the boundary, so a typing burst becomes
     *   one history entry instead of one per keystroke.
     */
    updateNodePrototype: (prototypeId, recipe, contextOptions = {}) => {
      api.setChangeContext({ type: 'prototype_update', target: 'prototype', prototypeId, ...contextOptions });
      return set(produce((draft) => {
        const prototype = draft.nodePrototypes.get(prototypeId);
        if (prototype) {
          const originalName = prototype.name;
          const originalColor = prototype.color;
          recipe(prototype); // Apply Immer updates
          const newName = prototype.name;
          const nameChanged = newName !== originalName;
          const colorChanged = prototype.color !== originalColor;

          // Sync name change to any graphs defined by this prototype
          if (nameChanged && Array.isArray(prototype.definitionGraphIds)) {
            prototype.definitionGraphIds.forEach(graphId => {
              const graph = draft.graphs.get(graphId);
              if (graph) {
                graph.name = newName;
              }
            });
          }

          // Update titles in right panel tabs
          draft.rightPanelTabs.forEach(tab => {
            if (tab.nodeId === prototypeId) {
              tab.title = newName;
            }
          });

          // Node-groups linked to this prototype ARE this Thing — mirror its identity.
          if (nameChanged || colorChanged) {
            syncNodeGroupsToPrototype(draft, prototypeId, prototype);
          }

        } else {
          console.warn(`updateNodePrototype: Prototype with id ${prototypeId} not found.`);
        }
      }));
    },

    /**
     * Updates a node instance using an Immer recipe.
     *
     * @param {string} graphId - Graph containing the instance.
     * @param {string} instanceId - Instance to update.
     * @param {function} recipe - Immer recipe: `(instance) => { instance.x = 100; }`.
     * @param {Object} [contextOptions] - Save context flags; `contextOptions.type` overrides the change type.
     */
    updateNodeInstance: (graphId, instanceId, recipe, contextOptions = {}) => {
      // An instance shown inside an open definition lives in that definition.
      const owner = openOwnerOf(get(), graphId, instanceId);
      api.setChangeContext({ type: contextOptions.type || 'node_update', target: 'instance', ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(owner ? owner.graphId : graphId);
        if (graph && graph.instances) {
          const instance = graph.instances.get(owner ? owner.instanceId : instanceId);
          if (instance) {
            if (owner) applyInViewCoordinates(instance, owner.offset, recipe);
            else recipe(instance);
          } else {
            console.warn(`updateNodeInstance: Instance ${instanceId} not found in graph ${graphId}.`);
          }
        }
      }));
    },

    /**
     * Updates the (x, y) position of multiple instances in a single transaction.
     *
     * @param {string} graphId - Graph containing the instances.
     * @param {Array<{instanceId: string, x: number, y: number}>} updates - Position updates.
     * @param {Object} [contextOptions] - Save context flags (set isDragging=true during drag).
     */
    updateMultipleNodeInstancePositions: (graphId, updates, contextOptions = {}) => {
      const openMap = openMapFor(get(), graphId);
      api.setChangeContext({ type: 'node_position', target: 'instance', ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph || !graph.instances) return;

        // Moves inside open definitions go to the definitions (or move the box).
        const ownUpdates = openMap.boxes.size > 0 ? applyOpenDefinitionMoves(draft, openMap, updates, !!contextOptions.parkedAnchors) : updates;

        ownUpdates.forEach(({ instanceId, x, y }) => {
          // Empty node-group placeholders are tracked via a synthetic
          // `__placeholder__<groupId>` id (see NodeCanvas.jsx's group-drag-start
          // handlers) that has no backing instance — persist those into the group
          // instead. Deliberately independent of the anchor's own position — see
          // emptyPlaceholderOrigin in decomposeEmptyNodeToGroup for why.
          //
          // Every placeholder in the batch is honored, not just the dragged
          // group's own: dragging a group that CONTAINS empty node-groups ships
          // their placeholders along in the same update list (they have no member
          // instance to carry them), and keying this off the dragged groupId left
          // those nested shells snapping back to their pre-drag spot on release —
          // which also stretched the parent's box to span both positions.
          if (typeof instanceId === 'string' && instanceId.startsWith(PLACEHOLDER_ID_PREFIX)) {
            const group = graph.groups?.get(instanceId.slice(PLACEHOLDER_ID_PREFIX.length));
            if (group?.linkedNodePrototypeId && !(group.memberInstanceIds?.length > 0)) {
              group.emptyPlaceholderOrigin = { x, y };
            }
            return;
          }
          const instance = graph.instances.get(instanceId);
          if (instance) {
            instance.x = x;
            instance.y = y;
          }
        });
      }));
    },

    /**
     * Commits an animated, many-node move — auto-layout, snap to grid, a force
     * simulation run — as ONE undoable step, from where the nodes started to
     * where they ended.
     *
     * Why it can't just be the last write: those movers tween, writing every
     * frame to the store (unfinalized, so unrecorded) and landing on the final
     * positions before they commit. The commit then changes nothing, produces
     * no patches, and the move vanishes from history — Cmd+Z did nothing after
     * an auto-layout. So: rewind silently to `from`, then write `to` once,
     * finalized. Both happen in the same tick, so nothing renders in between.
     *
     * @param {string} graphId
     * @param {Array<{instanceId, x, y}>} from positions before the move
     * @param {Array<{instanceId, x, y}>} to positions after it
     * @param {{label?: string, source?: string}} [options] label is what the
     *        history panel shows
     */
    commitPositionMove: (graphId, from, to, { label = 'Moved nodes', source } = {}) => {
      const actions = get();
      actions.updateMultipleNodeInstancePositions(graphId, from, { ignore: true, skipSave: true });
      actions.updateMultipleNodeInstancePositions(graphId, to, {
        finalize: true,
        historyLabel: label,
        ...(source ? { source } : {})
      });
    },

    /**
     * Pastes nodes and edges as an atomic operation — used by the copy/paste system.
     *
     * Skips any edge whose source or destination instance is missing from the graph
     * (guards against stale clipboard data).
     *
     * @param {string} graphId - Target graph for the paste.
     * @param {Array<{instanceId: string, prototypeId: string, x: number, y: number, scale: number}>} nodes
     * @param {Array<EdgeData>} edges - Edges to restore; each must have valid source/destination IDs.
     * @param {Object} [contextOptions] - Save context flags.
     * @param {Array<Object>} [groups] - Groups over the pasted nodes (a copied formula's), ids already new.
     */
    pasteNodesAndEdges:(graphId, nodes, edges, contextOptions = {}, groups = []) => {
      api.setChangeContext({ type: 'paste', target: 'batch', ...contextOptions });
      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph) return;

        // Add all node instances
        for (const node of nodes) {
          graph.instances.set(node.instanceId, {
            id: node.instanceId,
            prototypeId: node.prototypeId,
            x: node.x,
            y: node.y,
            scale: node.scale || 1,
            // How this one is written where it stands (q₁ for Electric Charge): see formulaLabelOf.
            ...(node.labels ? { labels: { ...node.labels } } : {}),
            // How it is shown (opened in place, as a formula): see moveFormat.
            ...(node.openDefinition ? { openDefinition: { ...node.openDefinition, offset: { ...node.openDefinition.offset } } } : {}),
            ...Object.fromEntries(FORMAT_KEYS.filter(key => node[key]).map(key => [key, node[key]])),
            // Its size (and an equation's: see moveFormat).
            ...(node.sizeMul > 0 && node.sizeMul !== 1 ? { sizeMul: node.sizeMul } : {}),
            // The view it is drawn in (formats/views).
            ...(node.view ? { view: node.view } : {})
          });
        }

        // A copied formula's groups (utils/clipboard.js), their ids already new.
        // Only whole ones: every Thing they hang on came along.
        for (const group of groups) {
          const memberIds = group.memberInstanceIds || [];
          if (!memberIds.every(id => graph.instances.has(id))) continue;
          if (group.anchorInstanceId && !graph.instances.has(group.anchorInstanceId)) continue;
          if (group.anchorInstanceId) {
            const anchor = graph.instances.get(group.anchorInstanceId);
            anchor.isGroupAnchor = true;
            anchor.anchorForGroupId = group.id;
          }
          const timestamp = new Date().toISOString();
          if (!graph.groups) graph.groups = new Map();
          graph.groups.set(group.id, {
            ...group,
            memberInstanceIds: [...memberIds],
            hasCustomLayout: false,
            semanticMetadata: {
              type: 'Group',
              relationships: memberIds.map(memberId => ({ predicate: 'memberOf', subject: memberId, object: group.id, source: 'redstring-grouping' })),
              createdAt: timestamp,
              lastModified: timestamp
            }
          });
        }

        // Add all edges — skip any whose endpoints aren't in the graph's instances
        // (matches the validation in addEdge and applyBulkGraphUpdates; prevents orphan
        // edges from persisting if clipboard data is stale).
        for (const edge of edges) {
          const edgeId = edge.id;
          if (!graph.instances?.has(edge.sourceId) || !graph.instances?.has(edge.destinationId)) {
            console.warn('[pasteNodesAndEdges] Skipping edge with missing endpoint', {
              edgeId,
              sourceId: edge.sourceId,
              destinationId: edge.destinationId,
              sourcePresent: graph.instances?.has(edge.sourceId),
              destPresent: graph.instances?.has(edge.destinationId),
            });
            continue;
          }
          draft.edges.set(edgeId, edge);
          graph.edgeIds.push(edgeId);
        }
      }));
    },

    // ─── EDGE MANAGEMENT ─────────────────────────────────────────────────────────

    /**
     * Connects two node instances with an edge in a single transaction.
     *
     * Validates that both instance IDs exist in the graph. Skips silently if the
     * edge ID already exists. Defaults to `base-connection-prototype` edge type if
     * `typeNodeId` is absent. Normalizes `directionality.arrowsToward` to a Set.
     *
     * @param {string} graphId - Graph containing both instances.
     * @param {EdgeData} newEdgeData - Edge descriptor; must include `id`, `sourceId`, `destinationId`.
     * @param {Object} [contextOptions] - Save context flags.
     */
    addEdge: (graphId, newEdgeData, contextOptions = {}) => {
      // #region agent log
      debugLogSync('graphStore.js:addEdge', 'addEdge called', { graphId, edgeId: newEdgeData?.id, sourceId: newEdgeData?.sourceId, destId: newEdgeData?.destinationId, stack: new Error().stack?.split('\n').slice(1, 5) }, 'debug-session', 'A-B');
      // #endregion

      // A connection drawn to something inside an open definition belongs in the
      // innermost graph both ends share: inside the definition when both ends are
      // in it, otherwise the outer graph, recording the boxes it reaches through.
      // Data that already says how it reaches its ends (routed here, or restored)
      // is taken as it is.
      const viewState = get();
      const alreadyRouted = !!(newEdgeData?.sourceVia || newEdgeData?.destinationVia);
      const openSource = alreadyRouted ? null : openOwnerOf(viewState, graphId, newEdgeData?.sourceId);
      const openDest = alreadyRouted ? null : openOwnerOf(viewState, graphId, newEdgeData?.destinationId);
      if (openSource || openDest) {
        const ownGraph = { graphId, path: [], offset: { x: 0, y: 0 } };
        const { homeGraphId, viaA, viaB } = connectionHome(openSource || ownGraph, openDest || ownGraph, graphId);
        // Its ends and arrows by stored id (an end in a repeated box is drawn under a view id).
        const sourceId = openSource?.instanceId || newEdgeData.sourceId;
        const destinationId = openDest?.instanceId || newEdgeData.destinationId;
        const arrows = newEdgeData.directionality?.arrowsToward;
        const toStored = (id) => (id === newEdgeData.sourceId ? sourceId : id === newEdgeData.destinationId ? destinationId : storedIdOf(id));
        return get().addEdge(homeGraphId, {
          ...newEdgeData,
          sourceId,
          destinationId,
          ...(arrows ? { directionality: { ...newEdgeData.directionality, arrowsToward: new Set(Array.from(arrows, toStored)) } } : {}),
          graphId: homeGraphId,
          ...(viaA.length > 0 ? { sourceVia: viaA } : {}),
          ...(viaB.length > 0 ? { destinationVia: viaB } : {}),
        }, contextOptions);
      }

      // Resolve names for history
      const state = viewState;
      const graph = state.graphs.get(graphId);
      let sourceName = 'Unknown';
      let targetName = 'Unknown';

      if (graph && graph.instances) {
        const sourceInst = graph.instances.get(newEdgeData.sourceId) || openOwnerInstance(state, graph, newEdgeData.sourceId, newEdgeData.sourceVia);
        const destInst = graph.instances.get(newEdgeData.destinationId) || openOwnerInstance(state, graph, newEdgeData.destinationId, newEdgeData.destinationVia);

        if (sourceInst) {
          const proto = state.nodePrototypes.get(sourceInst.prototypeId);
          sourceName = proto?.name || 'Node';
        }
        if (destInst) {
          const proto = state.nodePrototypes.get(destInst.prototypeId);
          targetName = proto?.name || 'Node';
        }
      }

      api.setChangeContext({
        type: 'edge_create',
        target: 'edge',
        finalize: true,
        sourceName,
        targetName,
        ...contextOptions
      });

      return set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph) {
          console.error(`[addEdge] Graph with ID ${graphId} not found.`);
          return;
        }

        const { id: edgeId, sourceId: sourceInstanceId, destinationId: destInstanceId } = newEdgeData;
        if (!edgeId || !sourceInstanceId || !destInstanceId) {
          console.error("[addEdge] newEdgeData requires id, sourceId, and destinationId.");
          return;
        }

        // Ensure source and dest instances exist in the graph — or, for an end inside
        // an open definition, through the box it reaches it by.
        const reachable = (instanceId, via) => graph.instances?.has(instanceId)
          || (Array.isArray(via) && via.length > 0 && graph.instances?.has(via[0]));
        if (!reachable(sourceInstanceId, newEdgeData.sourceVia) || !reachable(destInstanceId, newEdgeData.destinationVia)) {
          console.error(`[addEdge] Source or destination instance not found in graph ${graphId}.`);
          return;
        }

        // #region agent log
        // Check for existing edges between same nodes
        const existingEdges = Array.from(draft.edges.values()).filter(e =>
          (e.sourceId === sourceInstanceId && e.destinationId === destInstanceId) ||
          (e.sourceId === destInstanceId && e.destinationId === sourceInstanceId)
        );
        debugLogSync('graphStore.js:addEdge:check', 'Checking existing edges', { edgeId, sourceId: sourceInstanceId, destId: destInstanceId, existingEdgeCount: existingEdges.length, existingEdgeIds: existingEdges.map(e => e.id) }, 'debug-session', 'B');
        // #endregion

        if (!draft.edges.has(edgeId)) {
          newEdgeData.directionality = normalizeEdgeDirectionality(newEdgeData.directionality);
          // Assign default edge type if not specified
          if (!newEdgeData.typeNodeId) {
            newEdgeData.typeNodeId = 'base-connection-prototype';
          }
          draft.edges.set(edgeId, newEdgeData);

          if (!graph.edgeIds) {
            graph.edgeIds = [];
          }
          graph.edgeIds.push(edgeId);
          // #region agent log
          debugLogSync('graphStore.js:addEdge:created', 'Edge created', { edgeId, totalEdgesNow: graph.edgeIds.length }, 'debug-session', 'A-B');
          // #endregion
        } else {
          // #region agent log
          debugLogSync('graphStore.js:addEdge:skip', 'Edge already exists - skipped', { edgeId }, 'debug-session', 'A');
          // #endregion
        }
      }));
    },

    /**
     * Updates an edge using an Immer recipe.
     *
     * @param {string} edgeId - ID of the edge to update.
     * @param {function} recipe - Immer recipe: `(edge) => { edge.name = '...'; }`.
     */
    updateEdge: (edgeId, recipe, contextOptions = {}) => ctxSet({ type: 'edge_update', target: 'edge', edgeId: storedIdOf(edgeId), ...contextOptions }, produce((draft) => {
      const edge = draft.edges.get(storedIdOf(edgeId));
      if (edge) {
        recipe(edge); // Apply the Immer updates
        // A connection in a repeated box is drawn under view ids, so an arrow toggled
        // on the canvas may name one. Point it back at the stored end.
        const arrows = edge.directionality?.arrowsToward;
        if (arrows instanceof Set) {
          Array.from(arrows).forEach(id => {
            const stored = storedIdOf(id);
            if (stored !== id) { arrows.delete(id); arrows.add(stored); }
          });
        }
        // A connection into a closed box is drawn to the box, so an arrow toggled on
        // the canvas names the box. Point it back at the end the box stands for.
        if (arrows instanceof Set && (edge.sourceVia || edge.destinationVia)) {
          arrows.forEach(id => {
            if (id === edge.sourceId || id === edge.destinationId) return;
            const end = edge.sourceVia?.includes(id) ? edge.sourceId : edge.destinationVia?.includes(id) ? edge.destinationId : null;
            if (!end) return;
            arrows.delete(id);
            arrows.add(end);
          });
        }
      } else {
        console.warn(`updateEdge: Edge with id ${edgeId} not found.`);
      }
    })),

    /**
     * Sets the type prototype for a node in the abstraction hierarchy.
     *
     * Guards against circular typing and prevents reassigning the root `base-thing-prototype`.
     * Pass `null` to remove the type assignment.
     *
     * @param {string} nodeId - Prototype ID of the node to retype.
     * @param {string|null} typeNodeId - ID of the prototype to use as the type, or null to clear.
     */
    setNodeType: (nodeId, typeNodeId) => {
      api.setChangeContext({ type: 'node_type_change', target: 'prototype', nodeId, typeNodeId });
      return set(produce((draft) => {
        const node = draft.nodePrototypes.get(nodeId);
        if (!node) {
          console.warn(`setNodeType: Node prototype ${nodeId} not found.`);
          return;
        }

        // Prevent the base "Thing" type from being assigned a type
        if (nodeId === 'base-thing-prototype' && typeNodeId !== null) {
          console.warn(`setNodeType: The base "Thing" type cannot be assigned a type. It must remain the fundamental type.`);
          return;
        }

        // Validate that the type node exists (if not null)
        if (typeNodeId !== null && !draft.nodePrototypes.has(typeNodeId)) {
          console.warn(`setNodeType: Type node ${typeNodeId} not found.`);
          return;
        }

        // Prevent circular typing (a node cannot be typed by itself or by a node it already types)
        if (typeNodeId === nodeId) {
          console.warn(`setNodeType: Node ${nodeId} cannot be typed by itself.`);
          return;
        }

        // Check for indirect circular typing by traversing the type chain
        if (typeNodeId !== null) {
          let currentTypeId = typeNodeId;
          const visited = new Set();
          while (currentTypeId && !visited.has(currentTypeId)) {
            visited.add(currentTypeId);
            const currentTypeNode = draft.nodePrototypes.get(currentTypeId);
            if (currentTypeNode?.typeNodeId === nodeId) {
              console.warn(`setNodeType: Circular typing detected. Node ${nodeId} cannot be typed by ${typeNodeId}.`);
              return;
            }
            currentTypeId = currentTypeNode?.typeNodeId;
          }
        }

        // Keep the abstraction chain saying what the type says, but only while nobody
        // has touched it. The chain and typeNodeId encode the same is-a claim, so a
        // retype that left the old rung standing would put the two in contradiction.
        // isSeededChain reads the chain BEFORE the write, against the OLD type — a
        // hand-built ladder fails that test and is left exactly as its author left it.
        const dim = DEFAULT_ABSTRACTION_DIMENSION;
        const wasSeeded = isSeededChain(node, node.abstractionChains?.[dim]);

        node.typeNodeId = typeNodeId;

        if (wasSeeded) {
          const reseeded = seededChainFor(nodeId, typeNodeId);
          if (reseeded) {
            if (!node.abstractionChains) node.abstractionChains = {};
            node.abstractionChains[dim] = reseeded;
          }
        }
        console.log(`setNodeType: Set type of node ${nodeId} to ${typeNodeId || 'null'}.`);
      }));
    },

    /**
     * Adds a new edge prototype (connection type) to the edge prototype catalog.
     * Does nothing if an edge prototype with the same ID already exists.
     *
     * @param {Object} prototypeData - Edge prototype fields (id, name, color, description, etc.).
     */
    addEdgePrototype: (prototypeData) => ctxSet('edge_prototype_create', produce((draft) => {
      const prototypeId = prototypeData.id || uuidv4();
      if (!draft.edgePrototypes.has(prototypeId)) {
        draft.edgePrototypes.set(prototypeId, { ...prototypeData, id: prototypeId });
      }
    })),

    /**
     * Updates an edge prototype using an Immer recipe.
     * Prevents changing the type of the root `base-connection-prototype`.
     *
     * @param {string} prototypeId - ID of the edge prototype to update.
     * @param {function} recipe - Immer recipe applied to the edge prototype.
     */
    updateEdgePrototype: (prototypeId, recipe) => ctxSet({ type: 'edge_prototype_update', prototypeId }, produce((draft) => {
      const prototype = draft.edgePrototypes.get(prototypeId);
      if (prototype) {
        const originalTypeNodeId = prototype.typeNodeId;
        recipe(prototype); // Apply Immer updates

        // Prevent the base "Connection" type from being changed
        if (prototypeId === 'base-connection-prototype' && prototype.typeNodeId !== originalTypeNodeId) {
          console.warn(`updateEdgePrototype: Cannot change the type of the base "Connection" prototype. Attempted to change from ${originalTypeNodeId} to ${prototype.typeNodeId}`);
          prototype.typeNodeId = originalTypeNodeId; // Restore original value
        }
      } else {
        console.warn(`updateEdgePrototype: Edge prototype with id ${prototypeId} not found.`);
      }
    })),

    /**
     * Sets the type prototype for an edge.
     * Validates that the type exists in `edgePrototypes`. Pass `null` to clear.
     *
     * @param {string} edgeId - ID of the edge to retype.
     * @param {string|null} typeNodeId - ID of the edge prototype to use as type, or null.
     */
    setEdgeType: (edgeId, typeNodeId) => ctxSet({ type: 'edge_type_change', edgeId: storedIdOf(edgeId), typeNodeId }, produce((draft) => {
      edgeId = storedIdOf(edgeId);
      const edge = draft.edges.get(edgeId);
      if (!edge) {
        console.warn(`setEdgeType: Edge ${edgeId} not found.`);
        return;
      }

      // Validate that the type node exists (if not null)
      if (typeNodeId !== null && !draft.edgePrototypes.has(typeNodeId)) {
        console.warn(`setEdgeType: Edge type ${typeNodeId} not found.`);
        return;
      }

      edge.typeNodeId = typeNodeId;
      console.log(`setEdgeType: Set type of edge ${edgeId} to ${typeNodeId || 'null'}.`);
    })),

    // Deprecated actions, kept for API consistency during refactor if needed, but should not be used.
    addNode: () => console.warn("`addNode` is deprecated. Use `addNodePrototype` and `addNodeInstance`."),
    updateNode: () => console.warn("`updateNode` is deprecated. Use `updateNodePrototype` or `updateNodeInstance`."),
    updateMultipleNodePositions: () => console.warn("`updateMultipleNodePositions` is deprecated. Use `updateMultipleNodeInstancePositions`."),
    removeNode: () => console.warn("`removeNode` is deprecated. Use `removeNodeInstance`."),
    /**
     * Removes an edge from the store and from its graph's `edgeIds` list.
     *
     * @param {string} edgeId - ID of the edge to remove.
     * @param {Object} [contextOptions] - Save context flags.
     */
    removeEdge: (viewEdgeId, contextOptions = {}) => {
      // A connection in a repeated box is selected by its view id.
      const edgeId = storedIdOf(viewEdgeId);
      api.setChangeContext({ type: 'edge_delete', target: 'edge', finalize: true, ...contextOptions });
      const result = set(produce((draft) => {
        const edge = draft.edges.get(edgeId);
        if (!edge) {
          console.warn(`[Store removeEdge] Edge with ID ${edgeId} not found.`);
          return;
        }

        // Remove from global edges Map
        draft.edges.delete(edgeId);

        // Remove from graph's edgeIds list
        for (const [graphId, graph] of draft.graphs.entries()) {
          if (graph.edgeIds && graph.edgeIds.includes(edgeId)) {
            const index = graph.edgeIds.indexOf(edgeId);
            if (index > -1) {
              graph.edgeIds.splice(index, 1);
            }
            break;
          }
        }

        console.log(`[Store removeEdge] Edge ${edgeId} removed successfully.`);
      }));
      // Edge selection lives in canvasUIStore (P2.03c): drop the removed edge.
      const ui = useCanvasUIStore.getState();
      if (ui.selectedEdgeId === viewEdgeId || ui.selectedEdgeId === edgeId) ui.setSelectedEdgeId(null);
      ui.removeSelectedEdgeId(viewEdgeId);
      if (viewEdgeId !== edgeId) ui.removeSelectedEdgeId(edgeId);
      return result;
    },


    // ─── GRAPH TAB NAVIGATION ─────────────────────────────────────────────────────

    /**
     * Opens a graph in the tab bar and makes it the active graph.
     *
     * If the graph is already open it is MOVED rather than duplicated — see
     * `placeTabAfterActive`, which puts it immediately right of the web being
     * left. Also sets `activeDefinitionNodeId` to the provided `definitionNodeId`,
     * or clears it if none is given. Auto-expands the graph in the "Open Things" list.
     *
     * @param {string} graphId - ID of the graph to open.
     * @param {string|null} [definitionNodeId=null] - Prototype ID to track as the active definition context.
     */
    openGraphTab: (graphId, definitionNodeId = null) => navSet('tab_open', produce((draft) => {
      console.log(`[Store openGraphTab] Called with graphId: ${graphId}, definitionNodeId: ${definitionNodeId}`);
      if (draft.graphs.has(graphId)) { // Ensure graph exists
        // Slot it in to the right of where the user currently is.
        placeTabAfterActive(draft, graphId);
        // Set this graph as the active one
        draft.activeGraphId = graphId;

        // Auto-expand the newly opened graph in the "Open Things" list
        draft.expandedGraphIds.add(graphId);

        console.log(`[Store openGraphTab] Set activeGraphId to: ${graphId} and auto-expanded.`);

        // Set the definition node ID if provided
        if (definitionNodeId) {
          console.log(`[Store openGraphTab] Setting activeDefinitionNodeId to: ${definitionNodeId}`);
          draft.activeDefinitionNodeId = definitionNodeId;
        } else {
          // If opening a graph tab without a specific definition node, clear the active definition node
          console.log(`[Store openGraphTab] No definitionNodeId provided, clearing activeDefinitionNodeId.`);
          draft.activeDefinitionNodeId = null;
        }

        // <<< ADD: Ensure the opened graph is expanded in the list >>>
        draft.expandedGraphIds.add(graphId);
        console.log(`[Store openGraphTab] Added ${graphId} to expanded set.`);

      } else {
        console.warn(`[Store openGraphTab] Graph ${graphId} not found.`);
      }
    })),

    /**
     * Removes a graph from the open tab list.
     * If it was the active graph, activates the first remaining open graph.
     *
     * @param {string} graphId - ID of the graph tab to close.
     */
    closeGraphTab: (graphId) => navSet('tab_close', produce((draft) => {
      draft.openGraphIds = draft.openGraphIds.filter(id => id !== graphId);
      if (draft.activeGraphId === graphId) {
        draft.activeGraphId = draft.openGraphIds.length > 0 ? draft.openGraphIds[0] : null;
      }
    })),

    /**
     * Moves an already-open graph to a new slot in the tab order.
     *
     * The order lives in `openGraphIds`, which both the header strip and the
     * left panel's "Open Things" list render straight through — so one write
     * restructures both. Does not change which graph is active: reordering the
     * strip and walking it are separate gestures.
     *
     * @param {string} graphId - Graph to move. Ignored if not open.
     * @param {number} toIndex - Destination index, clamped to the list.
     */
    moveGraphTab: (graphId, toIndex) => navSet('tab_move', produce((draft) => {
      const from = draft.openGraphIds.indexOf(graphId);
      if (from === -1) return;
      const to = Math.max(0, Math.min(Math.trunc(toIndex), draft.openGraphIds.length - 1));
      if (to === from) return;
      draft.openGraphIds.splice(from, 1);
      draft.openGraphIds.splice(to, 0, graphId);
    })),

    /**
     * Moves an open graph to sit immediately before `beforeGraphId`, or to the
     * end of the strip when that is null.
     *
     * Anchored rather than indexed because the header renders a FILTERED view of
     * `openGraphIds` — webs whose defining prototype has gone missing are skipped
     * — so a slot in the strip is not an index in the list. Dropping between two
     * tabs means "put it before that one", which survives the filter.
     *
     * @param {string} graphId - Graph to move. Ignored if not open.
     * @param {string|null} [beforeGraphId=null] - Graph to land in front of; null appends.
     */
    moveGraphTabBefore: (graphId, beforeGraphId = null) => navSet('tab_move', produce((draft) => {
      if (beforeGraphId === graphId) return;
      const from = draft.openGraphIds.indexOf(graphId);
      if (from === -1) return;
      draft.openGraphIds.splice(from, 1);
      const at = beforeGraphId ? draft.openGraphIds.indexOf(beforeGraphId) : -1;
      if (at === -1) draft.openGraphIds.push(graphId);
      else draft.openGraphIds.splice(at, 0, graphId);
    })),

    /**
     * Opens a Thing's web at a chosen slot in the strip and activates it — what
     * dropping a Thing on the Open Webs list does. The web is the Thing's first
     * definition; a Thing with none gets one made, as clicking it in the Library
     * would. A web that is already open moves to the slot rather than opening twice.
     *
     * Anchored like `moveGraphTabBefore`, and one write, so the drop is one step.
     *
     * @param {string} prototypeId - The Thing whose web to open.
     * @param {string|null} [beforeGraphId=null] - Open web to land in front of; null appends.
     * @returns {string|null} The web opened, or null if the Thing was not found.
     */
    openThingWebBefore: (prototypeId, beforeGraphId = null) => {
      const prototype = get().nodePrototypes.get(prototypeId);
      if (!prototype) return null;
      const existing = (prototype.definitionGraphIds || []).find(id => get().graphs.has(id)) || null;
      // Making a definition is an edit (undoable); opening one is navigation.
      api.setChangeContext(existing ? { type: 'tab_open' } : { type: 'definition_create', prototypeId });
      let graphId = existing;
      set(produce((draft) => {
        if (!graphId) graphId = _createAndAssignGraphDefinition(draft, prototypeId);
        if (!graphId) return;
        if (beforeGraphId !== graphId) {
          const from = draft.openGraphIds.indexOf(graphId);
          if (from > -1) draft.openGraphIds.splice(from, 1);
          const at = beforeGraphId ? draft.openGraphIds.indexOf(beforeGraphId) : -1;
          if (at === -1) draft.openGraphIds.push(graphId);
          else draft.openGraphIds.splice(at, 0, graphId);
        }
        draft.activeGraphId = graphId;
        draft.activeDefinitionNodeId = prototypeId;
        draft.expandedGraphIds.add(graphId);
      }));
      return graphId;
    },

    /**
     * Sets the active graph tab without opening or closing any tabs.
     * Requires the graph to already be in `openGraphIds`. Pass `null` to clear.
     *
     * @param {string|null} graphId - ID of the graph to activate.
     */
    setActiveGraphTab: (graphId) => navSet('active_graph_change', produce((draft) => {
      if (graphId === null) {
        draft.activeGraphId = null;
        return;
      }
      if (draft.openGraphIds.includes(graphId)) {
        draft.activeGraphId = graphId;
      } else if (draft.graphs.has(graphId)) {
        console.warn(`Graph ${graphId} exists but is not open. Cannot set as active tab.`);
      } else {
        console.warn(`Cannot set active tab: Graph with id ${graphId} not found or not open.`);
      }
    })),

    /**
     * Applies a batch of nodes, edges, and groups to an existing graph in one transaction.
     *
     * Handles deduplication: nodes with matching names are reused, edges between the same
     * pair with the same type are updated rather than duplicated. Creates connection-type
     * prototypes for named edge types on the fly. Accepts node names by string for edges,
     * resolving them via a case-insensitive lookup map.
     *
     * @param {string} graphId - Target graph ID.
     * @param {Object} batch
     * @param {Array<{name: string, color?: string, description?: string, x?: number, y?: number, prototypeId?: string, instanceId?: string}>} [batch.nodes=[]]
     * @param {Array<{source: string, target: string, type?: string, directionality?: string, definitionNode?: Object}>} [batch.edges=[]]
     * @param {Array<{name: string, memberNames?: string[], memberInstanceIds?: string[]}>} [batch.groups=[]]
     */
    applyBulkGraphUpdates: (graphId, { nodes = [], edges = [], groups = [] }) => {
      api.setChangeContext({ type: 'bulk_update', target: 'graph', finalize: true });
      // An end can be inside a definition open in this web (a formula's term):
      // the connection is routed through its box, as addEdge routes one.
      const viewState = get();
      const openOwner = (id) => (id ? openOwnerOf(viewState, graphId, id) : null);
      set(produce((draft) => {
        const graph = draft.graphs.get(graphId);
        if (!graph) {
          console.error(`[applyBulkGraphUpdates] Graph ${graphId} not found.`);
          return;
        }

        const nodeIdMap = new Map(); // name -> instanceId
        const nodeIdMapNormalized = new Map(); // normalized name -> instanceId (for fuzzy matching)

        // Helper to normalize names for fuzzy matching
        const normalizeName = (name) => (name || '').toLowerCase().trim();

        // Pre-populate with EXISTING nodes so edges can reference them
        // (critical for expandGraph where new edges connect to existing graph nodes)
        if (graph.instances) {
          // A name means the Thing drawn as itself. Its copy drawn as a
          // formula's symbol goes in first, so it is reached only when it is
          // the one there is: an edge from a formula to "Pendulum Length" that
          // lands on its own L is drawn inside the formula, and lost.
          const inFormula = new Set();
          graph.groups?.forEach((g) => {
            if (g.format === 'formula') (g.memberInstanceIds || []).forEach((id) => inFormula.add(id));
          });
          // Lowest of all, a Thing inside a definition open here (an opened
          // formula's term): reached by name only when the web has none of its own.
          projectGraphView(viewState, graphId)?.instances?.forEach((inst, instanceId) => {
            // A repeated box's copy is reached by its stored id, through the first box.
            if (graph.instances.has(instanceId) || storedIdOf(instanceId) !== instanceId) return;
            const name = draft.nodePrototypes.get(inst.prototypeId)?.name;
            if (!name) return;
            nodeIdMap.set(name, instanceId);
            nodeIdMapNormalized.set(normalizeName(name), instanceId);
          });
          [...graph.instances.entries()]
            .sort(([a], [b]) => inFormula.has(b) - inFormula.has(a))
            .forEach(([instanceId, inst]) => {
              const proto = draft.nodePrototypes.get(inst.prototypeId);
              if (proto?.name) {
                nodeIdMap.set(proto.name, instanceId);
                nodeIdMapNormalized.set(normalizeName(proto.name), instanceId);
              }
            });
          console.log(`[applyBulkGraphUpdates] Pre-populated ${nodeIdMap.size} existing nodes into lookup map`);
        }

        // 1. Add nodes (skip duplicates if a node with the same name already exists in this graph)
        nodes.forEach(node => {
          const normalizedName = normalizeName(node.name);

          // DUPLICATE PREVENTION: If a node with this name already exists in the graph, reuse it
          const existingInstanceId = nodeIdMapNormalized.get(normalizedName);
          if (existingInstanceId && graph.instances.has(existingInstanceId)) {
            const existingInst = graph.instances.get(existingInstanceId);
            const existingProto = draft.nodePrototypes.get(existingInst.prototypeId);
            if (existingProto) {
              // Fill blanks only. Naming a node that already exists is a
              // reference to it, not an edit: overwriting here replaced a
              // user's own description (and, since createNode always sends a
              // color, reset their color to the default) without a word.
              // Deliberate edits go through updateNodePrototype.
              if (node.description && node.description.trim() && !(existingProto.description || '').trim()) {
                existingProto.description = node.description;
              }
              if (node.color && (!existingProto.color || existingProto.color === NODE_DEFAULT_COLOR)) {
                existingProto.color = node.color;
              }
            }
            // Size lives on the INSTANCE, not the prototype — apply it to the
            // reused instance so "add these, make X large" still resizes an X
            // that was already on the canvas.
            if (typeof node.sizeMul === 'number' && node.sizeMul > 0) {
              existingInst.sizeMul = node.sizeMul;
            }
            console.warn(`[applyBulkGraphUpdates] DUPLICATE PREVENTED: Node "${node.name}" already exists in graph, reusing instance ${existingInstanceId}`);
            return; // skip — nodeIdMap already has the correct entry
          }

          const protoId = node.prototypeId || uuidv4();
          const instanceId = node.instanceId || uuidv4();

          // Add prototype if it doesn't exist
          if (!draft.nodePrototypes.has(protoId)) {
            draft.nodePrototypes.set(protoId, {
              id: protoId,
              name: node.name,
              color: node.color || NODE_DEFAULT_COLOR,
              description: node.description || '',
              typeNodeId: node.typeNodeId || null,
              definitionGraphIds: [],
              createdAt: new Date().toISOString(),
              // Carry provenance (and any other semanticMetadata) when supplied —
              // e.g. wizard-authored nodes stamped with PROV (P2.6).
              ...(node.semanticMetadata ? { semanticMetadata: node.semanticMetadata } : {})
            });
            seedTypeRung(draft, protoId);

            // Save the new prototype by default
            draft.savedNodeIds.add(protoId);
            draft.savedNodeIds = new Set(draft.savedNodeIds);
          }

          // Add instance to graph
          if (!graph.instances) graph.instances = new Map();
          graph.instances.set(instanceId, {
            id: instanceId,
            prototypeId: protoId,
            x: node.x ?? (Math.random() * 500 + 100),
            y: node.y ?? (Math.random() * 400 + 100),
            scale: 1,
            // Per-instance visual size (XS…XL). Omitted at the default so the
            // field only appears on nodes that were deliberately resized.
            ...(typeof node.sizeMul === 'number' && node.sizeMul > 0 && node.sizeMul !== 1
              ? { sizeMul: node.sizeMul }
              : {})
          });

          nodeIdMap.set(node.name, instanceId);
          nodeIdMapNormalized.set(normalizeName(node.name), instanceId);
        });

        console.log(`[applyBulkGraphUpdates] Node names in map:`, Array.from(nodeIdMap.keys()));
        console.log(`[applyBulkGraphUpdates] Normalized names in map:`, Array.from(nodeIdMapNormalized.keys()));

        // Helper to convert to Title Case
        const toTitleCase = (str) => {
          if (!str) return '';
          return str.replace(/\w\S*/g, (txt) => txt.charAt(0).toUpperCase() + txt.substr(1).toLowerCase());
        };

        // Helper to generate a color for connection types
        const generateConnectionColor = (name) => {
          // Simple hash-based color generation for consistency
          let hash = 0;
          for (let i = 0; i < name.length; i++) {
            hash = name.charCodeAt(i) + ((hash << 5) - hash);
          }
          const hue = Math.abs(hash) % 360;
          return `hsl(${hue}, 60%, 45%)`;
        };

        // Cache for connection definition prototypes to avoid duplicates
        const connectionProtoCache = new Map();

        // 2. Add edges
        console.log(`[applyBulkGraphUpdates] Processing ${edges.length} edges...`);
        edges.forEach((edge, idx) => {
          console.log(`[applyBulkGraphUpdates] Edge ${idx}: source="${edge.source}", target="${edge.target}", type="${edge.type}"`);

          // An id only counts if it is in this graph. The wizard sends the
          // predictive instance ids it tracked for nodes made earlier in the same
          // ask, and those never match the ids the store gave them — trusting one
          // skipped the name lookup and dropped the edge silently.
          const inGraph = (id) => (id && (graph.instances.has(id) || openOwner(id)) ? id : null);

          // Try exact match first, then normalized match
          let sourceId = inGraph(edge.sourceId) || nodeIdMap.get(edge.source) || nodeIdMapNormalized.get(normalizeName(edge.source));
          let destId = inGraph(edge.destinationId) || inGraph(edge.targetId) || nodeIdMap.get(edge.target) || nodeIdMapNormalized.get(normalizeName(edge.target));

          console.log(`[applyBulkGraphUpdates] Edge ${idx}: sourceId=${sourceId ? 'FOUND' : 'NOT_FOUND'}, destId=${destId ? 'FOUND' : 'NOT_FOUND'}`);

          if (sourceId && destId && inGraph(sourceId) && inGraph(destId)) {
            const edgeId = edge.id || uuidv4();

            // DUPLICATE EDGE PREVENTION: Only block if same nodes AND same connection type
            // Different types between the same pair are allowed (e.g., A→B "Loves" + A→B "Rivals With")
            const newTypeName = toTitleCase(edge.definitionNode?.name || edge.type || 'Connection');
            let existingEdgeId = null;
            for (const eId of (graph.edgeIds || [])) {
              const existingEdge = draft.edges.get(eId);
              if (existingEdge && (
                (existingEdge.sourceId === sourceId && existingEdge.destinationId === destId) ||
                (existingEdge.sourceId === destId && existingEdge.destinationId === sourceId)
              )) {
                const existingTypeName = existingEdge.name || '';
                if (existingTypeName.toLowerCase() === newTypeName.toLowerCase()) {
                  existingEdgeId = eId;
                  break;
                }
              }
            }

            if (existingEdgeId) {
              // Edge already exists — update it instead of creating a duplicate
              console.warn(`[applyBulkGraphUpdates] DUPLICATE PREVENTED: Edge already exists between "${edge.source}" and "${edge.target}" (${existingEdgeId}). Updating existing edge instead.`);
              const existingEdge = draft.edges.get(existingEdgeId);

              // Build the new definition info
              const defNode = edge.definitionNode;
              const connectionTypeName = toTitleCase(defNode?.name || edge.type || 'Connection');
              const connectionColor = defNode?.color || edge.color || null;
              const connectionDescription = defNode?.description || '';

              if (connectionTypeName && connectionTypeName !== 'Connection' && connectionTypeName !== 'Relates To') {
                let defProtoId = connectionProtoCache.get(connectionTypeName);
                if (!defProtoId) {
                  // Check if prototype already exists by name
                  draft.nodePrototypes.forEach((proto, protoId) => {
                    if (proto.name?.toLowerCase() === connectionTypeName.toLowerCase()) {
                      defProtoId = protoId;
                    }
                  });
                  if (!defProtoId) {
                    defProtoId = `proto-conn-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
                    draft.nodePrototypes.set(defProtoId, {
                      id: defProtoId,
                      name: connectionTypeName,
                      description: connectionDescription || '',
                      color: connectionColor || generateConnectionColor(connectionTypeName),
                      typeNodeId: null,
                      definitionGraphIds: [],
                      createdAt: new Date().toISOString()
                    });

                    // Save the new connection prototype by default
                    draft.savedNodeIds.add(defProtoId);
                    draft.savedNodeIds = new Set(draft.savedNodeIds);
                  }
                  connectionProtoCache.set(connectionTypeName, defProtoId);
                }
                existingEdge.definitionNodeIds = [defProtoId];
              }

              existingEdge.name = connectionTypeName;
              existingEdge.type = edge.type || connectionTypeName;

              // Update directionality
              const dir = edge.directionality || 'unidirectional';
              if (dir === 'bidirectional') {
                existingEdge.directionality = { arrowsToward: new Set([sourceId, destId]) };
              } else if (dir === 'none' || dir === 'undirected') {
                existingEdge.directionality = { arrowsToward: new Set() };
              } else if (dir === 'reverse') {
                existingEdge.directionality = { arrowsToward: new Set([sourceId]) };
              } else {
                existingEdge.directionality = { arrowsToward: new Set([destId]) };
              }

              console.log(`[applyBulkGraphUpdates] Updated existing edge ${existingEdgeId} to type "${connectionTypeName}"`);
            } else if (!draft.edges.has(edgeId)) {
              // Handle connection definition node - create a prototype for the connection type
              let definitionNodeIds = [];

              // Get connection name from definitionNode object or type field
              const defNode = edge.definitionNode;
              const connectionTypeName = toTitleCase(
                defNode?.name || edge.type || 'Connection'
              );
              const connectionColor = defNode?.color || edge.color || null;
              const connectionDescription = defNode?.description || '';

              if (connectionTypeName && connectionTypeName !== 'Connection' && connectionTypeName !== 'Relates To') {
                // Check cache first
                if (connectionProtoCache.has(connectionTypeName)) {
                  definitionNodeIds = [connectionProtoCache.get(connectionTypeName)];
                } else {
                  // Check if prototype already exists with this name
                  let existingProtoId = null;
                  draft.nodePrototypes.forEach((proto, protoId) => {
                    if (proto.name?.toLowerCase() === connectionTypeName.toLowerCase()) {
                      existingProtoId = protoId;
                    }
                  });

                  if (existingProtoId) {
                    definitionNodeIds = [existingProtoId];
                    connectionProtoCache.set(connectionTypeName, existingProtoId);
                    console.log(`[applyBulkGraphUpdates] Reusing connection prototype: "${connectionTypeName}" (${existingProtoId})`);
                  } else {
                    // Create new prototype for this connection type
                    const defProtoId = `proto-conn-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
                    draft.nodePrototypes.set(defProtoId, {
                      id: defProtoId,
                      name: connectionTypeName,
                      description: connectionDescription || '',
                      color: connectionColor || generateConnectionColor(connectionTypeName),
                      typeNodeId: null,
                      definitionGraphIds: [],
                      createdAt: new Date().toISOString()
                    });

                    // Save the new connection prototype by default
                    draft.savedNodeIds.add(defProtoId);
                    draft.savedNodeIds = new Set(draft.savedNodeIds);

                    definitionNodeIds = [defProtoId];
                    connectionProtoCache.set(connectionTypeName, defProtoId);
                    console.log(`[applyBulkGraphUpdates] Created connection prototype: "${connectionTypeName}" (${defProtoId})`);
                  }
                }
              }

              // Handle directionality - convert string to arrowsToward Set
              let arrowsToward = new Set([destId]); // Default: unidirectional to target
              const dir = edge.directionality || 'unidirectional';
              if (dir === 'bidirectional') {
                arrowsToward = new Set([sourceId, destId]);
              } else if (dir === 'none' || dir === 'undirected') {
                arrowsToward = new Set();
              } else if (dir === 'reverse') {
                arrowsToward = new Set([sourceId]);
              }

              const edgeData = {
                id: edgeId,
                sourceId: sourceId,
                destinationId: destId,
                name: connectionTypeName,
                type: edge.type || connectionTypeName,
                typeNodeId: edge.typeNodeId || 'base-connection-prototype',
                definitionNodeIds: definitionNodeIds,
                directionality: { arrowsToward }
              };
              let home = graph;
              if (openOwner(sourceId) || openOwner(destId)) {
                const ownGraph = { graphId, path: [], offset: { x: 0, y: 0 } };
                const { homeGraphId, viaA, viaB } = connectionHome(openOwner(sourceId) || ownGraph, openOwner(destId) || ownGraph, graphId);
                home = draft.graphs.get(homeGraphId) || graph;
                if (viaA.length > 0) edgeData.sourceVia = viaA;
                if (viaB.length > 0) edgeData.destinationVia = viaB;
                // Ends and arrows by stored id (an end in a repeated box is named by its view id).
                edgeData.sourceId = storedIdOf(sourceId);
                edgeData.destinationId = storedIdOf(destId);
                edgeData.directionality = { arrowsToward: new Set(Array.from(arrowsToward, storedIdOf)) };
              }
              draft.edges.set(edgeId, edgeData);
              if (!home.edgeIds) home.edgeIds = [];
              home.edgeIds.push(edgeId);
              console.log(`[applyBulkGraphUpdates] Created edge: ${edge.source || 'unknown'} → ${edge.target || 'unknown'} (${connectionTypeName}) with definitionNodeIds:`, definitionNodeIds);
            }
          } else {
            console.warn(`[applyBulkGraphUpdates] Skipping edge - source "${edge.source}" (${sourceId ? 'found' : 'NOT FOUND'}) or target "${edge.target}" (${destId ? 'found' : 'NOT FOUND'})`, edge);
          }
        });

        // 3. Add groups
        groups.forEach(group => {
          const groupId = group.id || uuidv4();
          // Try exact match first, then normalized match for each member
          const memberInstanceIds = group.memberInstanceIds || (group.memberNames || [])
            .map(name => nodeIdMap.get(name) || nodeIdMapNormalized.get(normalizeName(name)))
            .filter(Boolean);

          if (memberInstanceIds.length > 0) {
            if (!graph.groups) graph.groups = new Map();

            // Upsert: repeated bulk calls (e.g. expandGraph run twice) must merge into
            // an existing same-named group instead of minting a duplicate on top of it.
            const normalizedGroupName = (group.name || 'Group').trim().toLowerCase();
            let existingGroup = null;
            for (const g of graph.groups.values()) {
              if ((g.name || '').trim().toLowerCase() === normalizedGroupName) {
                existingGroup = g;
              }
            }
            if (existingGroup) {
              addMembersWithAncestors(graph, existingGroup.id, memberInstanceIds);
              if (group.color) existingGroup.color = group.color;
              console.log(`[applyBulkGraphUpdates] Merged into existing group "${group.name}" (${existingGroup.memberInstanceIds.length} members)`);
              return;
            }

            graph.groups.set(groupId, {
              id: groupId,
              name: group.name || 'Group',
              color: group.color || '#8B0000',
              memberInstanceIds
            });
            console.log(`[applyBulkGraphUpdates] Created group "${group.name}" with ${memberInstanceIds.length} members`);
          } else {
            console.warn(`[applyBulkGraphUpdates] Skipping group "${group.name}" - no valid members found from:`, group.memberNames);
          }
        });

        console.log(`[applyBulkGraphUpdates] Applied ${nodes.length} nodes, ${edges.length} edges, and ${groups.length} groups to graph ${graphId}`);
      }));
    },

    // ─── GRAPH CRUD ───────────────────────────────────────────────────────────────

    /**
     * Creates a new graph paired with a defining prototype, and activates it.
     *
     * Both the graph and its owning prototype are assigned new UUIDs (unless
     * `initialData.id` provides a specific graph ID). The graph is opened as a tab,
     * its defining prototype is pinned to the right panel, and `activeDefinitionNodeId`
     * is set to the new prototype.
     *
     * @param {Object} [initialData]
     * @param {string} [initialData.id] - Specific graph ID; auto-generated UUID if omitted.
     * @param {string} [initialData.name='New Thing'] - Name for both the graph and its prototype.
     * @param {string} [initialData.description] - Description text.
     * @param {string} [initialData.color] - Hex color.
     * @param {string|null} [initialData.typeNodeId] - Type assignment for the defining prototype.
     * @returns {string} The new graph ID.
     */
    createNewGraph: (initialData = {}) => {
      const newGraphId = initialData.id || uuidv4(); // Use provided ID if available
      api.setChangeContext({ type: 'graph_create', graphId: newGraphId, graphName: initialData.name || 'New Thing' });
      set(produce((draft) => {
        console.log('[Store createNewGraph] Creating new empty graph with ID:', newGraphId);
        const newGraphName = initialData.name || "New Thing";

        // Create a new prototype that will define this graph.
        const definingPrototypeId = uuidv4();
        const definingPrototypeData = {
          id: definingPrototypeId,
          name: newGraphName,
          description: initialData.description || '',
          color: initialData.color || NODE_DEFAULT_COLOR,
          typeNodeId: initialData.typeNodeId || null, // Node that serves as this node's type
          // No positional data in prototype
          definitionGraphIds: [newGraphId], // This prototype defines the new graph
          createdAt: new Date().toISOString()
        };
        draft.nodePrototypes.set(definingPrototypeId, definingPrototypeData);
        seedTypeRung(draft, definingPrototypeId);

        // Create a new empty graph
        const newGraphData = {
          id: newGraphId,
          name: newGraphName,
          description: initialData.description || '',
          picture: initialData.picture || null,
          color: initialData.color || NODE_DEFAULT_COLOR,
          directed: initialData.directed !== undefined ? initialData.directed : false,
          instances: new Map(), // Initialize with empty instances map
          groups: new Map(), // Map of groupId to group data
          edgeIds: [],
          definingNodeIds: [definingPrototypeId], // This graph is defined by the new prototype
          panOffset: null,
          zoomLevel: null,
        };
        draft.graphs.set(newGraphId, newGraphData);

        // Manage open/expanded lists. Placed BEFORE activeGraphId moves, so the
        // new web lands next to the one it was created from.
        placeTabAfterActive(draft, newGraphId);
        draft.expandedGraphIds.add(newGraphId);

        // Set active state
        draft.activeGraphId = newGraphId;
        draft.activeDefinitionNodeId = definingPrototypeId; // The defining prototype ID

        // Save the defining node by default
        draft.savedNodeIds.add(definingPrototypeId);
        // Ensure reference change for persistence
        draft.savedNodeIds = new Set(draft.savedNodeIds);

        // A universe's first web is when it has something to stand for: it
        // gets its universe Thing in the same change, so the save that writes
        // the web writes the Thing too (universeIdentity.js).
        seedUniverseThingInDraft(draft);

        console.log(`[Store] Created and activated new empty graph: ${newGraphId} ('${newGraphName}') defined by prototype ${definingPrototypeId}.`);
      }));
      return newGraphId; // Return the actual graph ID that was created
    },

    /**
     * Creates a graph with a specific ID, or no-ops if that ID already exists.
     *
     * Used when a deterministic ID is needed (e.g., wizard tools that predict IDs).
     * Activates the new graph and adds it to the open tab list.
     *
     * @param {string} graphId - Specific UUID to use for the new graph.
     * @param {Object} [initialData] - Same shape as `createNewGraph` initial data.
     */
    createGraphWithId: (graphId, initialData = {}) => ctxSet({ type: 'graph_create', graphId }, produce((draft) => {
      if (!graphId) return;
      if (draft.graphs.has(graphId)) return;
      const name = initialData.name || 'New Graph';
      const definingPrototypeId = uuidv4();
      draft.nodePrototypes.set(definingPrototypeId, {
        id: definingPrototypeId,
        name,
        description: initialData.description || '',
        color: initialData.color || NODE_DEFAULT_COLOR,
        typeNodeId: initialData.typeNodeId || null,
        definitionGraphIds: [graphId],
        createdAt: new Date().toISOString()
      });
      seedTypeRung(draft, definingPrototypeId);
      const newGraphData = {
        id: graphId,
        name,
        description: initialData.description || '',
        picture: initialData.picture || null,
        color: initialData.color || NODE_DEFAULT_COLOR,
        directed: initialData.directed !== undefined ? initialData.directed : false,
        instances: new Map(),
        groups: new Map(),
        edgeIds: [],
        definingNodeIds: [definingPrototypeId],
        panOffset: null,
        zoomLevel: null,
      };
      draft.graphs.set(graphId, newGraphData);
      placeTabAfterActive(draft, graphId);
      draft.expandedGraphIds.add(graphId);
      draft.activeGraphId = graphId;
      console.log(`[Store createGraphWithId] Created and activated graph ${graphId} ('${name}')`);
    })),

    /**
     * Re-syncs bidirectional links between graphs and their defining prototypes.
     *
     * Walks all graphs and ensures each `definingNodeIds` entry has a matching
     * `definitionGraphIds` entry in the referenced prototype. Run this to recover
     * from data corruption or mismatched state after a partial import.
     *
     * @returns {number} how many links were put back
     */
    repairGraphLinkages: () => {
      // Find the missing back-links first, so a universe with none is left
      // untouched (no change, no save) and the caller can say what happened.
      const missing = [];
      for (const [graphId, graph] of get().graphs.entries()) {
        for (const prototypeId of graph.definingNodeIds || []) {
          const prototype = get().nodePrototypes.get(prototypeId);
          if (!prototype) {
            console.warn(`[Repair Tool] Graph "${graph.name}" (${graphId}) defines missing prototype ${prototypeId}`);
            continue;
          }
          if (!(prototype.definitionGraphIds || []).includes(graphId)) {
            missing.push([prototypeId, graphId]);
          }
        }
      }
      if (missing.length === 0) {
        console.log('[Repair Tool] No broken links found.');
        return 0;
      }

      api.setChangeContext({ type: 'graph_linkage_repair' });
      set(produce((draft) => {
        for (const [prototypeId, graphId] of missing) {
          const prototype = draft.nodePrototypes.get(prototypeId);
          if (!Array.isArray(prototype.definitionGraphIds)) prototype.definitionGraphIds = [];
          if (!prototype.definitionGraphIds.includes(graphId)) prototype.definitionGraphIds.push(graphId);
        }
      }));
      console.log(`[Repair Tool] Completed with ${missing.length} repairs.`);
      return missing.length;
    },

    /**
     * Creates a new graph assigned as a definition to a prototype, and activates it.
     *
     * The new graph is added to `prototype.definitionGraphIds`, opened as a tab,
     * and set as the active graph. Returns the new graph ID.
     *
     * @param {string} prototypeId - Prototype that will own the new definition graph.
     * @returns {string|null} The new graph ID, or null if the prototype was not found.
     */
    createAndAssignGraphDefinition: (prototypeId) => {
      let newGraphId = null;
      api.setChangeContext({ type: 'definition_create', prototypeId });
      set(produce((draft) => {
        newGraphId = _createAndAssignGraphDefinition(draft, prototypeId);
        if (!newGraphId) return;

        // Open and activate the new graph (slotted beside the current one)
        placeTabAfterActive(draft, newGraphId);
        draft.activeGraphId = newGraphId;
        draft.activeDefinitionNodeId = prototypeId;

        // Auto-expand the new graph in the "Open Things" list
        draft.expandedGraphIds.add(newGraphId);

        console.log(`[Store createAndAssignGraphDefinition] Created new graph ${newGraphId} for prototype ${prototypeId}, set as active, and auto-expanded.`);
      }));
      return newGraphId;
    },

    /**
     * Creates a new graph assigned as a definition to a prototype, without activating it.
     *
     * Same as `createAndAssignGraphDefinition` but leaves `activeGraphId` unchanged.
     * Use this when building definition graphs in the background.
     *
     * @param {string} prototypeId - Prototype that will own the new definition graph.
     * @returns {string|null} The new graph ID, or null if the prototype was not found.
     */
    createAndAssignGraphDefinitionWithoutActivation: (prototypeId) => {
      let newGraphId = null;
      api.setChangeContext({ type: 'definition_create', prototypeId });
      set(produce((draft) => {
        newGraphId = _createAndAssignGraphDefinition(draft, prototypeId);
        if (!newGraphId) return;

        console.log(`[Store createAndAssignGraphDefinitionWithoutActivation] Created new graph ${newGraphId} for prototype ${prototypeId}.`);
      }));
      return newGraphId;
    },

    /**
     * Creates a definition graph with a specific ID and assigns it to a prototype.
     *
     * Does NOT change `activeGraphId`. If the graph already exists, opens its tab
     * without re-creating it. Used by wizard tools that generate predictive IDs to
     * avoid UUID mismatch between AgentLoop predictions and real store IDs.
     *
     * @param {string} graphId - Specific UUID to use for the new definition graph.
     * @param {string} prototypeId - Prototype that will own this definition graph.
     */
    createDefinitionGraphWithId: (graphId, prototypeId) => {
      api.setChangeContext({ type: 'definition_create', prototypeId, graphId });
      set(produce((draft) => {
        const prototype = draft.nodePrototypes.get(prototypeId);
        if (!prototype) {
          console.error(`[Store createDefinitionGraphWithId] Prototype ${prototypeId} not found.`);
          return;
        }
        if (draft.graphs.has(graphId)) {
          console.log(`[Store createDefinitionGraphWithId] Graph ${graphId} already exists. Ensuring it is open.`);
          // Background path (the wizard), so it only ever ADDS — a web already in
          // the strip keeps the slot the user put it in.
          if (!draft.openGraphIds.includes(graphId)) placeTabAfterActive(draft, graphId);
          draft.expandedGraphIds.add(graphId);
          return;
        }
        const newGraphData = {
          id: graphId,
          name: prototype.name || 'New Thing',
          description: '',
          picture: null,
          color: prototype.color || NODE_DEFAULT_COLOR,
          directed: true,
          instances: new Map(),
          groups: new Map(),
          edgeIds: [],
          definingNodeIds: [prototypeId],
        };
        draft.graphs.set(graphId, newGraphData);
        if (!Array.isArray(prototype.definitionGraphIds)) {
          prototype.definitionGraphIds = [];
        }
        prototype.definitionGraphIds.push(graphId);
        // Open the tab but don't change activeGraphId
        if (!draft.openGraphIds.includes(graphId)) placeTabAfterActive(draft, graphId);
        draft.expandedGraphIds.add(graphId);
        console.log(`[Store createDefinitionGraphWithId] Created graph ${graphId} for prototype ${prototypeId} (${prototype.name}).`);
      }));
    },

    /**
     * Finds a node prototype by name (case-insensitive, trims whitespace).
     * Returns the first match. Does not modify state.
     *
     * @param {string} name - Name to search for.
     * @returns {NodePrototype|undefined} The matching prototype, or undefined if not found.
     */
    findPrototypeByName: (name) => {
      const state = get();
      const searchName = name.toLowerCase().trim();

      return Array.from(state.nodePrototypes.values())
        .find(proto => proto.name?.toLowerCase().trim() === searchName);
    },

    /**
     * High-level helper for creating a concept prototype with an optional definition graph
     * pre-populated with sub-concepts and relationships.
     *
     * Creates: (1) a prototype for the concept, (2) a definition graph if `subConcepts`
     * are provided, (3) prototype+instance for each sub-concept inside that graph,
     * (4) edges for each relationship, (5) optionally, an instance in `targetGraphId`.
     *
     * @param {Object} conceptData
     * @param {string} conceptData.name - Name for the main concept.
     * @param {string} [conceptData.color] - Hex color.
     * @param {string} [conceptData.description] - Description text.
     * @param {Array<{name: string, color?: string, description?: string}>} [conceptData.subConcepts=[]]
     * @param {Array<{source: string, target: string, type?: string}>} [conceptData.relationships=[]]
     * @param {string|null} [conceptData.targetGraphId=null] - Graph to place the main concept instance in.
     * @returns {{prototypeId: string, definitionGraphId: string|null, instanceId: string|null, subConceptIds: Array, edgeIds: string[]}}
     */
    createComplexConcept: (conceptData) => {
      const {
        name,
        color,
        description,
        subConcepts = [], // Array of { name, color?, description? }
        relationships = [], // Array of { source, target, type? }
        targetGraphId = null, // Where to add the main concept instance
        addToSemanticMemory = false // Whether to track in Druid's semantic memory
      } = conceptData;

      let result = {
        prototypeId: null,
        definitionGraphId: null,
        instanceId: null,
        subConceptIds: [],
        edgeIds: []
      };

      set(produce((draft) => {
        // 1. Create prototype for main concept
        const prototypeId = uuidv4();
        draft.nodePrototypes.set(prototypeId, {
          id: prototypeId,
          name,
          description: description || '',
          color: color || NODE_DEFAULT_COLOR,
          definitionGraphIds: [],
          createdAt: new Date().toISOString()
        });
        seedTypeRung(draft, prototypeId);
        result.prototypeId = prototypeId;

        // 2. Create definition graph for it (if it's complex with sub-concepts)
        if (subConcepts.length > 0) {
          const defGraphId = _createAndAssignGraphDefinition(draft, prototypeId);
          result.definitionGraphId = defGraphId;

          const defGraph = draft.graphs.get(defGraphId);
          if (defGraph) {
            defGraph.name = `${name} Definition`;
            defGraph.description = `Defining components of ${name}`;

            // 3. Create prototypes and instances for sub-concepts
            subConcepts.forEach((subConcept, index) => {
              const subProtoId = uuidv4();
              draft.nodePrototypes.set(subProtoId, {
                id: subProtoId,
                name: subConcept.name,
                description: subConcept.description || '',
                color: subConcept.color || NODE_DEFAULT_COLOR,
                definitionGraphIds: [],
                createdAt: new Date().toISOString()
              });
              seedTypeRung(draft, subProtoId);

              // Add instance to definition graph
              const subInstanceId = uuidv4();
              defGraph.instances.set(subInstanceId, {
                id: subInstanceId,
                prototypeId: subProtoId,
                x: (index % 3) * 200, // Simple grid layout
                y: Math.floor(index / 3) * 200,
                scale: 1
              });

              result.subConceptIds.push({
                prototypeId: subProtoId,
                instanceId: subInstanceId,
                name: subConcept.name
              });
            });

            // 4. Create edges for relationships
            relationships.forEach(rel => {
              const sourceSubConcept = result.subConceptIds.find(sc => sc.name === rel.source);
              const targetSubConcept = result.subConceptIds.find(sc => sc.name === rel.target);

              if (sourceSubConcept && targetSubConcept) {
                const edgeId = uuidv4();
                const edgeData = {
                  id: edgeId,
                  sourceId: sourceSubConcept.instanceId,
                  destinationId: targetSubConcept.instanceId,
                  typeNodeId: null,
                  name: rel.type || 'related to',
                  directionality: {
                    arrowsToward: new Set([targetSubConcept.instanceId])
                  }
                };

                draft.edges.set(edgeId, edgeData);
                defGraph.edgeIds.push(edgeId);
                result.edgeIds.push(edgeId);
              }
            });
          }
        }

        // 5. Optionally add instance to target graph
        if (targetGraphId && draft.graphs.has(targetGraphId)) {
          const instanceId = uuidv4();
          const targetGraph = draft.graphs.get(targetGraphId);
          targetGraph.instances.set(instanceId, {
            id: instanceId,
            prototypeId: prototypeId,
            x: Math.random() * 400, // Random position for now
            y: Math.random() * 300,
            scale: 1
          });
          result.instanceId = instanceId;
        }

        console.log(`[Store createComplexConcept] Created complex concept "${name}" with ${subConcepts.length} sub-concepts`);
      }));

      return result;
    },

    // ─── ACTIVE GRAPH & RIGHT PANEL ──────────────────────────────────────────────

    /**
     * Sets the active graph, automatically determining the `activeDefinitionNodeId`
     * from the graph's `definingNodeIds[0]`.
     *
     * Falls back to the first open graph if `graphId` is invalid or not open.
     *
     * @param {string} graphId - ID of the graph to activate.
     */
    setActiveGraph: (graphId) => {
      console.log(`[Store Action] setActiveGraph called with: ${graphId}`);
      set((state) => {
        const targetGraph = state.graphs.get(graphId);

        // Check if the graph exists and is open
        if (targetGraph && state.openGraphIds.includes(graphId)) {
          console.log(`[Store Action] Setting active graph: ${graphId}`);
          // Determine the corresponding activeDefinitionNodeId
          const newActiveDefinitionNodeId = targetGraph.definingNodeIds?.[0] || null;
          console.log(`[Store Action] Setting activeDefinitionNodeId to: ${newActiveDefinitionNodeId}`);
          return {
            activeGraphId: graphId,
            activeDefinitionNodeId: newActiveDefinitionNodeId
          };
        } else {
          console.warn(`[Store Action] setActiveGraph: Graph ID ${graphId} not found or not open.`);
          // Fallback: Activate the first open graph if the target isn't valid
          if (state.openGraphIds.length > 0) {
            const fallbackGraphId = state.openGraphIds[0];
            const fallbackGraph = state.graphs.get(fallbackGraphId);
            const fallbackDefNodeId = fallbackGraph?.definingNodeIds?.[0] || null;
            console.log(`[Store Action] Fallback: Setting active graph to ${fallbackGraphId} and def node to ${fallbackDefNodeId}`);
            return {
              activeGraphId: fallbackGraphId,
              activeDefinitionNodeId: fallbackDefNodeId
            };
          } else {
            console.log(`[Store Action] Fallback: No graphs open, setting activeGraphId and activeDefinitionNodeId to null.`);
            return { activeGraphId: null, activeDefinitionNodeId: null }; // No graphs open
          }
        }
      });
    },

    /**
     * Updates graph properties using an Immer recipe function.
     *
     * Automatically syncs any name change to the graph's defining prototype(s) and to
     * open right-panel tab titles.
     *
     * @param {string} graphId - ID of the graph to update.
     * @param {function} updateFn - Immer recipe: `(graph) => { graph.name = '...'; }`.
     */
    updateGraph: (graphId, updateFn) => {
      api.setChangeContext({ type: 'graph_update', target: 'graph', graphId });
      return set(produce((draft) => {
        const graphData = draft.graphs.get(graphId);
        if (graphData) {
          const originalName = graphData.name; // Store original name
          // Apply the update function directly to the draft state
          updateFn(graphData);
          // Immer will handle the update, no need to set it back manually

          // Check if the name was changed
          const newName = graphData.name;
          if (newName !== originalName) {
            console.log(`[Store updateGraph] Graph ${graphId} name changed from "${originalName}" to "${newName}". Syncing defining node name.`);
            // Find the corresponding definition prototype(s) and update their names
            for (const prototype of draft.nodePrototypes.values()) {
              if (Array.isArray(prototype.definitionGraphIds) && prototype.definitionGraphIds.includes(graphId)) {
                console.log(`[Store updateGraph] Updating prototype ${prototype.id} name to match graph.`);
                prototype.name = newName;
                // Also update the node's tab title if it's open in the right panel
                const tabIndex = draft.rightPanelTabs.findIndex(tab => tab.nodeId === prototype.id);
                if (tabIndex !== -1) {
                  draft.rightPanelTabs[tabIndex].title = newName;
                }
              }
            }
          }
        } else {
          console.warn(`updateGraph: Graph ${graphId} not found.`);
        }
      }));
    },

    // ─── RIGHT PANEL TAB MANAGEMENT ──────────────────────────────────────────────

    /**
     * Opens or activates a node tab in the right panel for the given prototype.
     *
     * If a tab for this node already exists, activates it. Otherwise appends a new tab,
     * or, with `afterActive`, puts it just right of the tab you were on (a Thing's type
     * opened from its page lands beside that page). All other tabs are deactivated.
     * Also ensures the right panel is expanded so the navigated-to node is visible.
     *
     * @param {string} nodeId - Prototype ID to open in the panel.
     * @param {string} [nodeNameFallback='Node Details'] - Tab title fallback if prototype name is absent.
     * @param {{ afterActive?: boolean }} [options]
     */
    openRightPanelNodeTab: (nodeId, nodeNameFallback = 'Node Details', { afterActive = false } = {}) => navSet('tab_open', produce((draft) => {
      // Find prototype data to get the title
      const prototypeData = draft.nodePrototypes.get(nodeId);
      if (!prototypeData) {
        console.warn(`openRightPanelNodeTab: Node prototype with id ${nodeId} not found.`);
        return;
      }

      // Check if tab already exists
      const existingTabIndex = draft.rightPanelTabs.findIndex(tab =>
        tab.type === 'node' && tab.nodeId === nodeId
      );

      const activeIndex = draft.rightPanelTabs.findIndex(tab => tab.isActive);

      // Set all tabs to inactive
      draft.rightPanelTabs.forEach(tab => { tab.isActive = false; });

      if (existingTabIndex > -1) {
        // Tab exists, just activate it
        draft.rightPanelTabs[existingTabIndex].isActive = true;
      } else {
        // Create new tab
        const newTab = {
          type: 'node',
          nodeId,
          title: prototypeData.name || nodeNameFallback,
          isActive: true
        };
        if (afterActive && activeIndex > -1) {
          draft.rightPanelTabs.splice(activeIndex + 1, 0, newTab);
        } else {
          draft.rightPanelTabs.push(newTab);
        }
      }

      // Ensure the right panel is open so the navigated-to node is visible.
      // Centralizes the "open panel on double-click navigation" behavior for
      // all call sites (carousel, canvas nodes, panel lists, etc.). While the
      // panels are exclusive it swaps, as setRightPanelExpanded does: left open
      // too, NodeCanvas's guard closed the right one again, so an "open in
      // panel" from the left panel did nothing at narrow widths.
      draft.rightPanelExpanded = true;
      if (panelsAreExclusive(draft)) draft.leftPanelExpanded = false;
    })),

    /**
     * Opens (or activates) the right panel tab for one Web: the page of a Thing
     * opened on that particular definition. The Web Definitions section's
     * "Open in panel" lands here.
     *
     * @param {string} graphId - The Web.
     * @param {string|null} [nodeId] - The Thing it was opened from, if any.
     */
    openRightPanelGraphTab: (graphId, nodeId = null) => navSet('tab_open', produce((draft) => {
      const graph = draft.graphs.get(graphId);
      if (!graph) {
        console.warn(`openRightPanelGraphTab: Graph ${graphId} not found.`);
        return;
      }
      draft.rightPanelTabs.forEach(tab => { tab.isActive = false; });
      const existing = draft.rightPanelTabs.find(tab => tab.type === 'graph' && tab.graphId === graphId);
      if (existing) {
        existing.isActive = true;
      } else {
        draft.rightPanelTabs.push({
          type: 'graph',
          graphId,
          nodeId: nodeId || graph.definingNodeIds?.[0] || null,
          title: graph.name || 'Web',
          isActive: true
        });
      }
      // Swaps while the panels are exclusive, as openRightPanelNodeTab does.
      draft.rightPanelExpanded = true;
      if (panelsAreExclusive(draft)) draft.leftPanelExpanded = false;
    })),

    /**
     * Activates a right panel tab by its zero-based index.
     * All other tabs are deactivated.
     *
     * @param {number} index - Index into `rightPanelTabs`.
     */
    activateRightPanelTab: (index) => navSet('tab_activate', produce((draft) => {
      if (index < 0 || index >= draft.rightPanelTabs.length) {
        console.warn(`activateRightPanelTab: Tab index ${index} out of bounds.`);
        return;
      }

      // Set all tabs to inactive, then activate the selected tab
      draft.rightPanelTabs.forEach(tab => { tab.isActive = false; });
      draft.rightPanelTabs[index].isActive = true;
    })),

    /**
     * Removes a node tab from the right panel. The home tab (index 0) is never removed.
     * If the closed tab was active, activates the home tab.
     *
     * @param {string} nodeIdToClose - Key of the tab to close (see rightPanelTabKey):
     *   a Thing tab's prototype ID or a Web tab's graph ID.
     */
    closeRightPanelTab: (nodeIdToClose) => navSet('tab_close', produce((draft) => {
      // Find the index of the tab with the matching key
      const index = draft.rightPanelTabs.findIndex(tab => rightPanelTabKey(tab) === nodeIdToClose);

      // Check if found and it's not the home tab (index 0)
      if (index === -1 || index === 0) {
        console.warn(`closeRightPanelTab: Tab with node ID ${nodeIdToClose} not found or is home tab.`);
        return;
      }

      const wasActive = draft.rightPanelTabs[index].isActive;

      // Remove the tab
      draft.rightPanelTabs.splice(index, 1);

      // If the closed tab was active, activate the home tab
      if (wasActive && draft.rightPanelTabs.length > 0) {
        draft.rightPanelTabs[0].isActive = true;
      }
    })),

    /**
     * Closes every node tab except the one for `nodeIdToKeep`.
     * The home tab (index 0) is always preserved; if the active tab was one of
     * the closed ones, the kept tab becomes active.
     *
     * @param {string} nodeIdToKeep - Prototype ID of the tab to keep open.
     */
    closeOtherRightPanelTabs: (nodeIdToKeep) => navSet('tab_close', produce((draft) => {
      const index = draft.rightPanelTabs.findIndex(tab => rightPanelTabKey(tab) === nodeIdToKeep);
      if (index <= 0) {
        console.warn(`closeOtherRightPanelTabs: Tab with node ID ${nodeIdToKeep} not found or is home tab.`);
        return;
      }

      // Trim to [home, kept] — everything after the kept tab, then everything
      // between home and it.
      const removed = draft.rightPanelTabs.splice(index + 1);
      removed.push(...draft.rightPanelTabs.splice(1, index - 1));

      // An active home tab stays active; otherwise the survivor takes over.
      if (removed.some(tab => tab.isActive)) {
        draft.rightPanelTabs.forEach(tab => { tab.isActive = false; });
        draft.rightPanelTabs[1].isActive = true;
      }
    })),

    /**
     * Closes every node tab positioned after the tab for `nodeId`.
     * If the active tab was among those closed, the anchor tab becomes active.
     *
     * @param {string} nodeId - Prototype ID of the anchor tab.
     */
    closeRightPanelTabsToRight: (nodeId) => navSet('tab_close', produce((draft) => {
      const index = draft.rightPanelTabs.findIndex(tab => rightPanelTabKey(tab) === nodeId);
      if (index <= 0 || index === draft.rightPanelTabs.length - 1) {
        return;
      }

      const removed = draft.rightPanelTabs.splice(index + 1);
      if (removed.some(tab => tab.isActive)) {
        draft.rightPanelTabs.forEach(tab => { tab.isActive = false; });
        draft.rightPanelTabs[index].isActive = true;
      }
    })),

    /**
     * Reorders right panel tabs via drag-and-drop.
     * Indices are 0-based from the drag layer (the home tab at position 0 is excluded).
     *
     * @param {number} dragIndex - Source position (0-based, excluding home tab).
     * @param {number} hoverIndex - Target position (0-based, excluding home tab).
     */
    moveRightPanelTab: (dragIndex, hoverIndex) => navSet('tab_move', produce((draft) => {
      // Convert to absolute indices (drag and hover are 0-based from the UI but we need to add 1 for the home tab)
      const sourceDragIndex = dragIndex + 1;
      const sourceHoverIndex = hoverIndex + 1;

      if (sourceDragIndex <= 0 || sourceHoverIndex <= 0 ||
        sourceDragIndex >= draft.rightPanelTabs.length || sourceHoverIndex >= draft.rightPanelTabs.length) {
        console.warn(`moveRightPanelTab: Invalid indices drag=${sourceDragIndex}, hover=${sourceHoverIndex}`);
        return;
      }

      // Move the tab
      const [movedTab] = draft.rightPanelTabs.splice(sourceDragIndex, 1);
      draft.rightPanelTabs.splice(sourceHoverIndex, 0, movedTab);
    })),

    /**
     * Closes a graph tab and removes it from the open list.
     * If it was the active graph, activates the nearest remaining open graph.
     * Schedules `cleanupOrphanedData` 100ms after close.
     *
     * @param {string} graphId - ID of the graph to close.
     */
    closeGraph: (graphId) => navSet('tab_close', produce((draft) => {
      console.log(`[Store closeGraph] Called with graphId: ${graphId}`);
      const index = draft.openGraphIds.indexOf(graphId);
      if (index === -1) {
        console.warn(`[Store closeGraph] Graph ID ${graphId} not found in openGraphIds.`);
        return; // Graph not open, nothing to close
      }

      const wasActive = draft.activeGraphId === graphId;
      let newActiveId = draft.activeGraphId;

      // Remove the graph ID from the list
      draft.openGraphIds.splice(index, 1);

      // Determine the new active graph ONLY if the closed one was active
      if (wasActive) {
        if (draft.openGraphIds.length === 0) {
          // No graphs left
          newActiveId = null;
        } else if (index > 0) {
          // There was a graph above the closed one, try to activate it
          // Note: The index before splicing corresponds to the item now *at* index-1
          newActiveId = draft.openGraphIds[index - 1];
        } else {
          // Closed the first graph (index 0), activate the new first graph
          newActiveId = draft.openGraphIds[0];
        }
      }

      // Set the new active ID
      draft.activeGraphId = newActiveId;
      if (draft.activeGraphId === null) {
        console.log('[Store closeGraph] Active graph became null, setting activeDefinitionNodeId to null');
        draft.activeDefinitionNodeId = null;
      }

      // <<< Also remove from expanded set if closed >>>
      draft.expandedGraphIds.delete(graphId);

      // Schedule cleanup after closing a graph
      console.log(`[Store closeGraph] Graph ${graphId} closed, scheduling cleanup...`);
      setTimeout(() => {
        const currentState = get();
        currentState.cleanupOrphanedData();
      }, 100);
    })),

    /**
     * Closes several open webs as ONE undoable action — the Open Webs list and
     * header strip context menus ("Close", "Close All Others", "Close All
     * Below/to the Right").
     *
     * Unlike `closeGraph` (navigation, unrecorded), this is recorded. That forces
     * the orphan sweep INTO the same transaction instead of leaving it on a timer:
     * closing a web whose Thing is referenced nowhere else lets the sweep delete
     * the graph itself, and an unrecorded delete would leave undo reopening an id
     * that no longer resolves. Swept inside the transaction, the delete and the
     * close come back together.
     *
     * If the active web is closed, `activateId` takes over when it survives;
     * otherwise the nearest surviving web above it, else the first.
     *
     * @param {string[]} graphIds - Webs to close.
     * @param {Object} [options]
     * @param {string} [options.label] - History entry label.
     * @param {string} [options.activateId] - Preferred new active web.
     */
    closeGraphs: (graphIds, { label, activateId } = {}) => {
      const toClose = new Set(graphIds);
      const { openGraphIds } = get();
      if (!openGraphIds.some(id => toClose.has(id))) return;

      api.withHistoryTransaction(label || 'Close webs', () => {
        ctxSet('web_close', produce((draft) => {
          const before = draft.openGraphIds.slice();
          draft.openGraphIds = before.filter(id => !toClose.has(id));
          toClose.forEach(id => draft.expandedGraphIds.delete(id));

          if (!toClose.has(draft.activeGraphId)) return;
          const survivors = draft.openGraphIds;
          let next = null;
          if (activateId && survivors.includes(activateId)) {
            next = activateId;
          } else {
            const closedIndex = before.indexOf(draft.activeGraphId);
            for (let i = closedIndex - 1; i >= 0 && !next; i--) {
              if (!toClose.has(before[i])) next = before[i];
            }
            next = next || survivors[0] || null;
          }
          draft.activeGraphId = next;
          if (next === null) draft.activeDefinitionNodeId = null;
        }));
        get().cleanupOrphanedData();
      }, { domain: 'global' });
    },

    // ─── SAVED & EXPANDED STATE ──────────────────────────────────────────────────

    /**
     * Toggles whether a graph node is expanded in the "Open Things" left panel list.
     * @param {string} graphId
     */
    toggleGraphExpanded: (graphId) => navSet('graph_expand_toggle', produce((draft) => {
      console.log(`[Store toggleGraphExpanded] Called for ${graphId}. Current state:`, new Set(draft.expandedGraphIds)); // <<< Log entry
      if (draft.expandedGraphIds.has(graphId)) {
        draft.expandedGraphIds.delete(graphId);
        console.log(`[Store toggleGraphExpanded] Removed ${graphId}. New state:`, new Set(draft.expandedGraphIds)); // <<< Log after delete
      } else {
        draft.expandedGraphIds.add(graphId);
        console.log(`[Store toggleGraphExpanded] Added ${graphId}. New state:`, new Set(draft.expandedGraphIds)); // <<< Log after add
      }
    })),

    /**
     * Toggles a node prototype's pinned status in the right panel.
     *
     * Removing a saved node schedules `cleanupOrphanedData` 100ms later to purge
     * any now-orphaned prototypes.
     *
     * @param {string} nodeId - Prototype ID to pin/unpin.
     */
    toggleSavedNode: (nodeId) => navSet('saved_toggle', produce((draft) => {
      const wasRemoved = draft.savedNodeIds.has(nodeId);
      if (wasRemoved) {
        draft.savedNodeIds.delete(nodeId);
      } else {
        draft.savedNodeIds.add(nodeId);
      }
      // Replace with a new Set instance to ensure reference change
      draft.savedNodeIds = new Set(draft.savedNodeIds);

      // If we removed a saved node, trigger cleanup after a short delay
      if (wasRemoved) {
        console.log(`[Store toggleSavedNode] Node ${nodeId} was unsaved, scheduling cleanup...`);
        // Use setTimeout to trigger cleanup after the current state update completes
        setTimeout(() => {
          const currentState = get();
          currentState.cleanupOrphanedData();
        }, 100);
      }
    })),

    /**
     * Toggles a graph's bookmarked status by pinning/unpinning its defining prototype.
     *
     * If the graph has no defining prototype, creates one automatically. Toggling
     * operates on `savedNodeIds` via the defining prototype ID.
     *
     * @param {string} graphId - ID of the graph to bookmark/unbookmark.
     */
    toggleSavedGraph: (graphId) => navSet('saved_toggle', produce((draft) => {
      const graph = draft.graphs.get(graphId);
      if (!graph) {
        console.warn(`[Store toggleSavedGraph] Graph ${graphId} not found.`);
        return;
      }

      // Get the defining node ID (the node this graph defines)
      let definingNodeId = graph.definingNodeIds?.[0];

      // If no defining node exists, create one to represent this graph
      if (!definingNodeId) {
        console.log(`[Store toggleSavedGraph] Graph ${graphId} has no defining node. Creating one.`);

        // Create a new node to represent this graph
        definingNodeId = uuidv4();
        const definingNodeData = {
          id: definingNodeId,
          name: graph.name || 'New Thing',
          description: graph.description || '',
          picture: '',
          color: NODE_DEFAULT_COLOR,
          // No positional data in prototype
          definitionGraphIds: [graphId], // This node defines the current graph
          createdAt: new Date().toISOString()
        };

        // Add the defining node to the nodes map
        draft.nodePrototypes.set(definingNodeId, definingNodeData);
        seedTypeRung(draft, definingNodeId);

        // Set this node as the defining node for the graph
        if (!graph.definingNodeIds) {
          graph.definingNodeIds = [];
        }
        graph.definingNodeIds.unshift(definingNodeId); // Add to beginning

        console.log(`[Store toggleSavedGraph] Created defining node ${definingNodeId} for graph ${graphId}.`);
      }

      const wasNodeSaved = draft.savedNodeIds.has(definingNodeId);
      if (wasNodeSaved) {
        draft.savedNodeIds.delete(definingNodeId);
        console.log(`[Store toggleSavedGraph] Removed defining node ${definingNodeId} from saved nodes (bookmarked graph ${graphId}).`);
      } else {
        draft.savedNodeIds.add(definingNodeId);
        console.log(`[Store toggleSavedGraph] Added defining node ${definingNodeId} to saved nodes (bookmarked graph ${graphId}).`);
      }
      // Replace with a new Set instance to ensure reference change
      draft.savedNodeIds = new Set(draft.savedNodeIds);
    })),

    // ─── DISPLAY SETTINGS ────────────────────────────────────────────────────────

    /**
     * Sets the scale multiplier for connection label text. Persists to localStorage.
     * @param {number} size - Multiplier (e.g., 1.0 = default size).
     */
    setConnectionLabelSize: (size) => set(produce((draft) => {
      draft.connectionLabelSize = size;
      try {
        localStorage.setItem('redstring_connection_label_size', size);
      } catch (_) { }
    })),

    /**
     * Sets what decides a connection label's fill/halo pair. Persists to localStorage.
     * @param {'light'|'connection'|'theme'} mode - 'light' always fills light (default);
     *   'connection' derives it from the connection's own color; 'theme' derives it from
     *   the app's light/dark mode.
     */
    setConnectionLabelColorMode: (mode) => set(produce((draft) => {
      const next = CONNECTION_LABEL_COLOR_MODES.includes(mode) ? mode : DEFAULT_CONNECTION_LABEL_COLOR_MODE;
      draft.connectionLabelColorMode = next;
      try {
        localStorage.setItem('redstring_connection_label_color_mode', next);
      } catch (_) { }
    })),

    /**
     * Toggles the connection-colored ring drawn outside a connection label's halo.
     * Independent of connectionLabelColorMode. Persists to localStorage.
     */
    toggleConnectionLabelOuterRing: () => set(produce((draft) => {
      draft.connectionLabelOuterRing = !draft.connectionLabelOuterRing;
      try {
        localStorage.setItem('redstring_connection_label_outer_ring', draft.connectionLabelOuterRing);
      } catch (_) { }
    })),

    /**
     * Sets how much wider the label ring is than the label's halo. Persists to localStorage.
     * @param {number} width - Multiplier of the halo width.
     */
    setConnectionLabelRingWidth: (width) => set(produce((draft) => {
      const next = Math.min(
        CONNECTION_LABEL_RING_WIDTH_MAX,
        Math.max(CONNECTION_LABEL_RING_WIDTH_MIN, Number(width) || DEFAULT_CONNECTION_LABEL_RING_WIDTH)
      );
      draft.connectionLabelRingWidth = next;
      try {
        localStorage.setItem('redstring_connection_label_ring_width', next);
      } catch (_) { }
    })),

    /**
     * Sets when connection labels fade out during a hand-driven pan or zoom.
     * One of CONNECTION_LABEL_MOVE_FADE_MODES; anything else is ignored rather
     * than written, so a stale value can't disable the setting. Persists to
     * localStorage.
     * @param {'off'|'large'|'always'} mode
     */
    setConnectionLabelMoveFade: (mode) => set(produce((draft) => {
      if (!CONNECTION_LABEL_MOVE_FADE_MODES.includes(mode)) return;
      draft.connectionLabelMoveFade = mode;
      try {
        localStorage.setItem('redstring_connection_label_move_fade', mode);
      } catch (_) { }
    })),

    /**
     * Toggles cutting a connection label down to the run it is drawn along and
     * ending it in an ellipsis. Persists to localStorage.
     */
    toggleConnectionLabelTruncate: () => set(produce((draft) => {
      draft.connectionLabelTruncate = !draft.connectionLabelTruncate;
      try {
        localStorage.setItem('redstring_connection_label_truncate', draft.connectionLabelTruncate);
      } catch (_) { }
    })),

    /**
     * Toggles drawing connection labels as pre-rasterised bitmaps rather than
     * live stroked <text>. Persists to localStorage.
     */
    toggleConnectionLabelSprites: () => set(produce((draft) => {
      draft.connectionLabelSprites = !draft.connectionLabelSprites;
      try {
        localStorage.setItem('redstring_connection_label_sprites', draft.connectionLabelSprites);
      } catch (_) { }
    })),

    /** Toggles visibility of connection labels on the canvas. Persists to localStorage. */
    toggleShowConnectionNames: () => set(produce((draft) => {
      draft.showConnectionNames = !draft.showConnectionNames;
      try {
        localStorage.setItem('redstring_show_connection_names', draft.showConnectionNames);
      } catch (_) { }
    })),
    /**
     * Sets how the off-screen Thing glow indicators are drawn. One of
     * EDGE_GLOW_MODES; anything else is ignored rather than written, so a stale
     * value can't disable the setting. Persists to localStorage.
     * @param {'off'|'fast'|'fancy'|'adaptive'} mode
     */
    setEdgeGlowMode: (mode) => set(produce((draft) => {
      if (!EDGE_GLOW_MODES.includes(mode)) return;
      draft.edgeGlowMode = mode;
      try {
        localStorage.setItem('redstring_edge_glow_mode', mode);
      } catch (_) { }
    })),

    /**
     * Sets the shadow under a Thing lifted by a drag. One of
     * LIFTED_THING_SHADOW_MODES; anything else is ignored rather than written.
     * Persists to localStorage.
     * @param {'off'|'fast'|'fancy'} mode
     */
    setLiftedThingShadow: (mode) => set(produce((draft) => {
      if (!LIFTED_THING_SHADOW_MODES.includes(mode)) return;
      draft.liftedThingShadow = mode;
      try {
        localStorage.setItem('redstring_lifted_thing_shadow', mode);
      } catch (_) { }
    })),

    /**
     * Shows or hides the canvas zoom bar. Persists to localStorage.
     * @param {boolean} show
     */
    setShowZoomBar: (show) => set(produce((draft) => {
      draft.showZoomBar = !!show;
      try {
        localStorage.setItem('redstring_show_zoom_bar', String(!!show));
      } catch (_) { }
    })),

    /**
     * Sets where the zoom bar sits. One of ZOOM_BAR_POSITIONS; anything else
     * is ignored rather than written. Persists to localStorage.
     * @param {'bottom'|'left'|'right'} position
     */
    setZoomBarPosition: (position) => set(produce((draft) => {
      if (!ZOOM_BAR_POSITIONS.includes(position)) return;
      draft.zoomBarPosition = position;
      try {
        localStorage.setItem('redstring_zoom_bar_position', position);
      } catch (_) { }
    })),

    /**
     * Sets how strongly the off-screen glow flares read, as a multiplier over
     * whatever appearance the mode picked. Clamped to the slider's range rather
     * than refused, so a value from an older or newer build lands somewhere
     * usable instead of being dropped. Persists to localStorage.
     * @param {number} value
     */
    setEdgeGlowIntensity: (value) => set(produce((draft) => {
      const next = clampEdgeGlowIntensity(value);
      draft.edgeGlowIntensity = next;
      try {
        localStorage.setItem('redstring_edge_glow_intensity', next);
      } catch (_) { }
    })),
    /** Toggles the hover-preview card shown when hovering over a node. Persists to localStorage. */
    toggleShowHoverPreview: () => set(produce((draft) => {
      draft.showHoverPreview = !draft.showHoverPreview;
      try {
        localStorage.setItem('redstring_show_hover_preview', draft.showHoverPreview);
      } catch (_) { }
    })),
    /** Toggles whether the hover preview is limited to zoomed-out views (small on-canvas text). Persists to localStorage. */
    toggleHoverPreviewZoomOnly: () => set(produce((draft) => {
      draft.hoverPreviewZoomOnly = !draft.hoverPreviewZoomOnly;
      try {
        localStorage.setItem('redstring_hover_preview_zoom_only', draft.hoverPreviewZoomOnly);
      } catch (_) { }
    })),
    /** Toggles the single-node control panel. Persists to localStorage. */
    toggleShowNodeControlPanel: () => set(produce((draft) => {
      draft.showNodeControlPanel = !draft.showNodeControlPanel;
      try { localStorage.setItem('redstring_show_node_cp', draft.showNodeControlPanel); } catch (_) { }
    })),
    /** Toggles the multi-node selection control panel. Persists to localStorage. */
    toggleShowMultipleNodesControlPanel: () => set(produce((draft) => {
      draft.showMultipleNodesControlPanel = !draft.showMultipleNodesControlPanel;
      try { localStorage.setItem('redstring_show_multi_node_cp', draft.showMultipleNodesControlPanel); } catch (_) { }
    })),
    /** Toggles the connection (edge) control panel. Persists to localStorage. */
    toggleShowConnectionControlPanel: () => set(produce((draft) => {
      draft.showConnectionControlPanel = !draft.showConnectionControlPanel;
      try { localStorage.setItem('redstring_show_connection_cp', draft.showConnectionControlPanel); } catch (_) { }
    })),
    /** Toggles the group control panel. Persists to localStorage. */
    toggleShowGroupControlPanel: () => set(produce((draft) => {
      draft.showGroupControlPanel = !draft.showGroupControlPanel;
      try { localStorage.setItem('redstring_show_group_cp', draft.showGroupControlPanel); } catch (_) { }
    })),
    /** Toggles the equation (format) control panel. Persists to localStorage. */
    toggleShowEquationControlPanel: () => set(produce((draft) => {
      draft.showEquationControlPanel = !draft.showEquationControlPanel;
      try { localStorage.setItem('redstring_show_equation_cp', draft.showEquationControlPanel); } catch (_) { }
    })),
    /** Toggles the abstraction chain control panel. Persists to localStorage. */
    toggleShowAbstractionControlPanel: () => set(produce((draft) => {
      draft.showAbstractionControlPanel = !draft.showAbstractionControlPanel;
      try { localStorage.setItem('redstring_show_abstraction_cp', draft.showAbstractionControlPanel); } catch (_) { }
    })),
    /**
     * Sets the hover preview card scale multiplier. Clamped to [0.5, 1.5]. Persists to localStorage.
     * @param {number} value
     */
    setHoverPreviewSize: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setHoverPreviewSize] Invalid value: ${value}`);
        return;
      }
      const clamped = Math.max(0.5, Math.min(1.5, v));
      draft.hoverPreviewSize = clamped;
      try {
        localStorage.setItem('redstring_hover_preview_size', String(clamped));
      } catch (_) { }
    })),
    /**
     * Toggles dark mode. Persists to localStorage and syncs to workspace config if available.
     */
    toggleDarkMode: () => {
      set(produce((draft) => {
        draft.darkMode = !draft.darkMode;
        try {
          localStorage.setItem('redstring_dark_mode', draft.darkMode);
        } catch (_) { }
      }));

      // Also save to workspace config if available
      if (typeof window !== 'undefined' && window.__workspaceService) {
        window.__workspaceService.setUISettings({ darkMode: useGraphStore.getState().darkMode }).catch(err => {
          console.warn('[toggleDarkMode] Failed to save to workspace config:', err);
        });
      }
    },

    /**
     * Sets the canvas surface color, independent of dark mode. Persists to localStorage.
     * @param {'auto'|'blueprint'} value
     */
    setCanvasColor: (value) => {
      if (!CANVAS_COLORS.includes(value)) {
        console.warn(`[setCanvasColor] Invalid value: ${value}`);
        return;
      }
      if (get().canvasColor === value) return;
      set(produce((draft) => { draft.canvasColor = value; }));
      try { localStorage.setItem('redstring_canvas_color', value); } catch (_) { }
    },

    // ─── INPUT & LAYOUT SETTINGS ─────────────────────────────────────────────────

    /**
     * Loads UI settings (currently just darkMode) from a workspace config service.
     * Stores the service reference on `window.__workspaceService` for future saves.
     *
     * @param {Object} workspaceService - Service with a `getUISettings()` method.
     */
    loadUISettingsFromWorkspace: async (workspaceService) => {
      try {
        const uiSettings = workspaceService.getUISettings();
        if (uiSettings.darkMode !== undefined) {
          set(produce((draft) => {
            draft.darkMode = uiSettings.darkMode;
            try {
              localStorage.setItem('redstring_dark_mode', draft.darkMode);
            } catch (_) { }
          }));
        }
        // Store reference for future saves
        if (typeof window !== 'undefined') {
          window.__workspaceService = workspaceService;
        }
      } catch (err) {
        console.warn('[loadUISettingsFromWorkspace] Failed:', err);
      }
    },

    /**
     * Sets the active input modality. No-ops when value is unchanged to avoid spurious re-renders.
     * Flipped automatically by the pointerdown handler in NodeCanvas based on `PointerEvent.pointerType`,
     * and by useGamepad when a controller is actually used.
     *
     * @param {'mouse'|'touch'|'gamepad'} mode
     */
    setInputMode: (mode) => {
      if (mode !== 'mouse' && mode !== 'touch' && mode !== 'gamepad') return;
      if (get().inputMode === mode) return;
      set(produce((draft) => { draft.inputMode = mode; }));
    },

    /**
     * Sets the grid visualization mode. Persists to localStorage.
     * @param {'off'|'move'|'always'} mode
     */
    setGridMode: (mode) => set(produce((draft) => {
      const allowed = ['off', 'move', 'always'];
      if (!draft.gridSettings) draft.gridSettings = { mode: 'off', size: 200 };
      if (allowed.includes(mode)) {
        draft.gridSettings.mode = mode;
        try { localStorage.setItem('redstring_grid_mode', mode); } catch (_) { }
      } else {
        console.warn(`[setGridMode] Invalid mode: ${mode}`);
      }
    })),
    /**
     * Sets the grid cell size in canvas pixels. Clamped to [20, 400]. Persists to localStorage.
     * @param {number} value
     */
    setGridSize: (value) => set(produce((draft) => {
      if (!draft.gridSettings) draft.gridSettings = { mode: 'off', size: 200 };
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setGridSize] Invalid value: ${value}`);
        return;
      }
      const clamped = Math.max(20, Math.min(400, Math.round(v)));
      draft.gridSettings.size = clamped;
      try { localStorage.setItem('redstring_grid_size', String(clamped)); } catch (_) { }
    })),
    /**
     * Sets when auto-layout (and other bulk placement) should snap nodes to the grid.
     * `'if-enabled'` snaps only when the grid mode isn't off; `'always'` always snaps;
     * `'never'` disables snapping. Persists to localStorage.
     * @param {'if-enabled'|'always'|'never'} mode
     */
    setGridSnapMode: (mode) => set(produce((draft) => {
      const allowed = ['if-enabled', 'always', 'never'];
      if (!draft.gridSettings) draft.gridSettings = { mode: 'off', size: 200, snapMode: 'if-enabled' };
      if (allowed.includes(mode)) {
        draft.gridSettings.snapMode = mode;
        try { localStorage.setItem('redstring_grid_snap', mode); } catch (_) { }
      } else {
        console.warn(`[setGridSnapMode] Invalid mode: ${mode}`);
      }
    })),
    /**
     * Sets the grid's visual appearance when the grid is drawn: `'lattice'` renders
     * intersecting lines, `'dot'` renders dots at each vertex (the same dots shown
     * while dragging). Persists to localStorage.
     * @param {'lattice'|'dot'} appearance
     */
    setGridAppearance: (appearance) => set(produce((draft) => {
      const allowed = ['lattice', 'dot'];
      if (!draft.gridSettings) draft.gridSettings = { mode: 'off', size: 200, snapMode: 'if-enabled', appearance: 'lattice' };
      if (allowed.includes(appearance)) {
        draft.gridSettings.appearance = appearance;
        try { localStorage.setItem('redstring_grid_appearance', appearance); } catch (_) { }
      } else {
        console.warn(`[setGridAppearance] Invalid appearance: ${appearance}`);
      }
    })),

    /** Toggles drag-to-zoom (pinch/scroll zoom on drag). Persists to localStorage. */
    toggleDragZoomEnabled: () => set(produce((draft) => {
      if (!draft.dragZoomSettings) {
        draft.dragZoomSettings = { enabled: true, zoomAmount: 0.45 };
      }
      draft.dragZoomSettings.enabled = !draft.dragZoomSettings.enabled;
      try {
        localStorage.setItem('redstring_drag_zoom_enabled', String(draft.dragZoomSettings.enabled));
      } catch (_) { }
    })),

    /**
     * Sets how aggressively drag-zoom scales the view. Clamped to [0, 0.9]. Persists to localStorage.
     * @param {number} value - 0 = no zoom, 0.9 = zoom out by 90%.
     */
    setDragZoomAmount: (value) => set(produce((draft) => {
      if (!draft.dragZoomSettings) {
        draft.dragZoomSettings = { enabled: true, zoomAmount: 0.45 };
      }
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setDragZoomAmount] Invalid value: ${value}`);
        return;
      }
      // Clamp between 0.0 (no zoom) and 0.9 (zoom out by 90%)
      const clamped = Math.max(0.0, Math.min(0.9, v));
      draft.dragZoomSettings.zoomAmount = clamped;
      try {
        localStorage.setItem('redstring_drag_zoom_amount', String(clamped));
      } catch (_) { }
    })),

    /** Toggles focus-on-select (zoom to frame a single node when selected). Persists to localStorage. */
    toggleFocusOnSelectEnabled: () => set(produce((draft) => {
      draft.focusOnSelectEnabled = !draft.focusOnSelectEnabled;
      try {
        localStorage.setItem('redstring_focus_on_select_enabled', String(draft.focusOnSelectEnabled));
      } catch (_) { }
    })),

    /** Toggles framing a connection's menu when the connection is selected. Persists to localStorage. */
    toggleFocusOnSelectConnectionsEnabled: () => set(produce((draft) => {
      draft.focusOnSelectConnectionsEnabled = !draft.focusOnSelectConnectionsEnabled;
      try {
        localStorage.setItem('redstring_focus_on_select_connections_enabled', String(draft.focusOnSelectConnectionsEnabled));
      } catch (_) { }
    })),

    /** Toggles framing a Thing-group or equation when it is selected. Persists to localStorage. */
    toggleFocusOnSelectGroupsEnabled: () => set(produce((draft) => {
      draft.focusOnSelectGroupsEnabled = !draft.focusOnSelectGroupsEnabled;
      try {
        localStorage.setItem('redstring_focus_on_select_groups_enabled', String(draft.focusOnSelectGroupsEnabled));
      } catch (_) { }
    })),

    /**
     * Sets how tightly focus-on-select frames its target. Clamped to [0.5, 1.5],
     * where 1.0 is the canvas's tuned framing. Persists to localStorage.
     * @param {number} value - 0.5 = pulled well back, 1.5 = moved in close.
     */
    setFocusOnSelectZoomAmount: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setFocusOnSelectZoomAmount] Invalid value: ${value}`);
        return;
      }
      const clamped = Math.max(0.5, Math.min(1.5, v));
      draft.focusOnSelectZoomAmount = clamped;
      try {
        localStorage.setItem('redstring_focus_on_select_zoom_amount', String(clamped));
      } catch (_) { }
    })),

    /** Toggles whether edge auto-routing avoids nodes. Persists to localStorage. */
    toggleEnableAutoRouting: () => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      draft.autoLayoutSettings.enableAutoRouting = !draft.autoLayoutSettings.enableAutoRouting;
      try {
        localStorage.setItem('redstring_enable_auto_routing', String(draft.autoLayoutSettings.enableAutoRouting));
      } catch (_) { }
    })),

    /**
     * Sets the algorithm used to lay out node-groups.
     * @param {'best'|'pattern'|'node-driven'|string} algorithm
     */
    setGroupLayoutAlgorithm: (algorithm) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      draft.autoLayoutSettings.groupLayoutAlgorithm = algorithm;
      console.log(`[Store] Group layout algorithm set to: ${algorithm}`);
    })),

    /** Toggles debug cluster hull visualization. Persists to localStorage. */
    toggleShowClusterHulls: () => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      draft.autoLayoutSettings.showClusterHulls = !draft.autoLayoutSettings.showClusterHulls;
      console.log(`[Store] Show cluster hulls set to: ${draft.autoLayoutSettings.showClusterHulls}`);
    })),

    /**
     * Sets the edge routing style.
     * @param {'straight'|'manhattan'|'clean'|'lombardi'|string} style
     */
    setRoutingStyle: (style) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      if (style === 'straight' || style === 'manhattan' || style === 'clean' || style === 'lombardi') {
        draft.autoLayoutSettings.routingStyle = style;
        try { localStorage.setItem('redstring_routing_style', style); } catch (_) { }
      } else {
        console.warn(`[setRoutingStyle] Invalid routing style: ${style}`);
      }
    })),

    /**
     * Sets how Manhattan-style bends are applied to routed edges.
     * @param {'auto'|string} mode
     */
    setManhattanBends: (mode) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      if (mode === 'auto' || mode === 'one' || mode === 'two') {
        draft.autoLayoutSettings.manhattanBends = mode;
        try { localStorage.setItem('redstring_manhattan_bends', mode); } catch (_) { }
      } else {
        console.warn(`[setManhattanBends] Invalid bends mode: ${mode}`);
      }
    })),

    /**
     * Sets spacing between parallel edge lanes in canvas pixels. Persists to localStorage.
     * @param {number} value
     */
    setCleanLaneSpacing: (value) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setCleanLaneSpacing] Invalid value: ${value}`);
        return;
      }
      // Clamp for sanity with new generous range
      const clamped = Math.max(100, Math.min(400, Math.round(v)));
      draft.autoLayoutSettings.cleanLaneSpacing = clamped;
      try { localStorage.setItem('redstring_clean_lane_spacing', String(clamped)); } catch (_) { }
    })),

    /**
     * Sets how hard Lombardi arcs bow. Persists to localStorage.
     * 1.0 = exactly the curvature perfect angular resolution asks for.
     * @param {number} value
     */
    setLombardiCurvature: (value) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setLombardiCurvature] Invalid value: ${value}`);
        return;
      }
      const clamped = Math.max(0, Math.min(2, v));
      draft.autoLayoutSettings.lombardiCurvature = clamped;
      try {
        localStorage.setItem('redstring_lombardi_curvature', String(clamped));
      } catch (_) { }
    })),

    /**
     * Sets the curve multiplier for parallel (multi) connections. Persists to localStorage.
     * 1.0 = default bow-out distance.
     * @param {number} value
     */
    setMultiConnectionCurve: (value) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      const v = Number(value);
      if (!Number.isFinite(v)) {
        console.warn(`[setMultiConnectionCurve] Invalid value: ${value}`);
        return;
      }
      const clamped = Math.max(0, Math.min(3, v));
      draft.autoLayoutSettings.multiConnectionCurve = clamped;
      try {
        localStorage.setItem('redstring_multi_connection_curve_v2', String(clamped));
      } catch (_) { }
    })),

    /**
     * Sets font size multiplier for node label text. Persists to localStorage.
     * @param {number} value
     */
    setTextFontSize: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.7 || v > 2.0) {
        console.warn(`[setTextFontSize] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.fontSize = v;
      try {
        localStorage.setItem('redstring_text_font_size', String(v));
      } catch (_) { }
    })),

    /**
     * Sets line spacing multiplier for node label text. Persists to localStorage.
     * @param {number} value
     */
    setTextLineSpacing: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.7 || v > 2.0) {
        console.warn(`[setTextLineSpacing] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.lineSpacing = v;
      try {
        localStorage.setItem('redstring_text_line_spacing', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the global node size scale multiplier. Persists to localStorage.
     * @param {number} value
     */
    setNodeScale: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.5 || v > 2.0) {
        console.warn(`[setNodeScale] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.nodeScale = v;
      try {
        localStorage.setItem('redstring_node_scale', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the stroke width for edge connections. Persists to localStorage.
     * @param {number} value
     */
    setConnectionWidth: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.25 || v > 4.0) {
        console.warn(`[setConnectionWidth] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.connectionWidth = v;
      try {
        localStorage.setItem('redstring_connection_width', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the scale multiplier for the plus-sign node creation affordance. Persists to localStorage.
     * @param {number} value
     */
    setPlusSignScale: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.25 || v > 3.0) {
        console.warn(`[setPlusSignScale] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.plusSignScale = v;
      try {
        localStorage.setItem('redstring_plus_sign_scale', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the scale multiplier for the pie-menu radial overlay. Persists to localStorage.
     * @param {number} value
     */
    setPieMenuScale: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.25 || v > 3.0) {
        console.warn(`[setPieMenuScale] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.pieMenuScale = v;
      try {
        localStorage.setItem('redstring_pie_menu_scale', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the size multiplier for group titles (and a formula's title), on top
     * of their default (groupLayout GROUP_TITLE_BASE_SCALE). Persists to localStorage.
     * @param {number} value
     */
    setGroupTitleScale: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.5 || v > 3.0) {
        console.warn(`[setGroupTitleScale] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.groupTitleScale = v;
      try {
        localStorage.setItem('redstring_group_title_scale', String(v));
      } catch (_) { }
    })),

    /**
     * Whether group titles grow with their group's width (groupLayout
     * groupTitleGrowthOf). Persists to localStorage.
     * @param {boolean} on
     */
    setGroupTitleGrow: (on) => set(produce((draft) => {
      draft.textSettings.groupTitleGrow = !!on;
      try {
        localStorage.setItem('redstring_group_title_grow', String(!!on));
      } catch (_) { }
    })),

    /**
     * The most a growing group title grows, as a multiple of its usual size.
     * Persists to localStorage.
     * @param {number} value
     */
    setGroupTitleGrowMax: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 1.0 || v > 12.0) {
        console.warn(`[setGroupTitleGrowMax] Invalid value: ${value}`);
        return;
      }
      draft.textSettings.groupTitleGrowMax = v;
      try {
        localStorage.setItem('redstring_group_title_grow_max', String(v));
      } catch (_) { }
    })),

    /**
     * Sets keyboard zoom sensitivity. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setKeyboardZoomSensitivity: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setKeyboardZoomSensitivity] Invalid value: ${value}`);
        return;
      }
      if (!draft.keyboardSettings) draft.keyboardSettings = { zoomSensitivity: 0.5, panSensitivity: 0.5 };
      draft.keyboardSettings.zoomSensitivity = v;
      try {
        localStorage.setItem('redstring_keyboard_zoom_sensitivity', String(v));
      } catch (_) { }
    })),

    /**
     * Sets keyboard pan sensitivity. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setKeyboardPanSensitivity: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setKeyboardPanSensitivity] Invalid value: ${value}`);
        return;
      }
      if (!draft.keyboardSettings) draft.keyboardSettings = { zoomSensitivity: 0.5, panSensitivity: 0.5 };
      draft.keyboardSettings.panSensitivity = v;
      try {
        localStorage.setItem('redstring_keyboard_pan_sensitivity', String(v));
      } catch (_) { }
    })),

    /** Toggles middle-mouse-button zoom. Persists to localStorage. */
    toggleMiddleMouseZoom: () => set(produce((draft) => {
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true };
      draft.mouseSettings.middleMouseZoomEnabled = !draft.mouseSettings.middleMouseZoomEnabled;
      try {
        localStorage.setItem('redstring_middle_mouse_zoom_enabled', String(draft.mouseSettings.middleMouseZoomEnabled));
      } catch (_) { }
    })),

    /** Toggles edge-pan-while-dragging-node. Persists to localStorage. */
    toggleNodeDragEdgePan: () => set(produce((draft) => {
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true };
      draft.mouseSettings.nodeDragEdgePanEnabled = !draft.mouseSettings.nodeDragEdgePanEnabled;
      try {
        localStorage.setItem('redstring_node_drag_edge_pan_enabled', String(draft.mouseSettings.nodeDragEdgePanEnabled));
      } catch (_) { }
    })),

    /** Toggles edge-pan-while-drawing-a-connection. Persists to localStorage. */
    toggleConnectionDrawEdgePan: () => set(produce((draft) => {
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true, glideEnabled: true };
      draft.mouseSettings.connectionDrawEdgePanEnabled = !draft.mouseSettings.connectionDrawEdgePanEnabled;
      try {
        localStorage.setItem('redstring_connection_draw_edge_pan_enabled', String(draft.mouseSettings.connectionDrawEdgePanEnabled));
      } catch (_) { }
    })),

    /** Toggles edge-pan-while-box-selecting. Persists to localStorage. */
    toggleMarqueeEdgePan: () => set(produce((draft) => {
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true, marqueeEdgePanEnabled: true };
      draft.mouseSettings.marqueeEdgePanEnabled = draft.mouseSettings.marqueeEdgePanEnabled === false;
      try {
        localStorage.setItem('redstring_marquee_edge_pan_enabled', String(draft.mouseSettings.marqueeEdgePanEnabled));
      } catch (_) { }
    })),

    /** Toggles momentum/glide panning for mouse click-drag. Persists to localStorage. */
    toggleMouseGlide: () => set(produce((draft) => {
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true, glideEnabled: true, glideStrength: 0.5 };
      draft.mouseSettings.glideEnabled = draft.mouseSettings.glideEnabled === false;
      try {
        localStorage.setItem('redstring_mouse_glide_enabled', String(draft.mouseSettings.glideEnabled));
      } catch (_) { }
    })),

    /**
     * Sets how far mouse glide coasts after release. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setMouseGlideStrength: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setMouseGlideStrength] Invalid value: ${value}`);
        return;
      }
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true, glideEnabled: true, glideStrength: 0.5 };
      draft.mouseSettings.glideStrength = v;
      try {
        localStorage.setItem('redstring_mouse_glide_strength_v2', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the hold duration (ms) before a node starts dragging. Clamped to [50, 1000]. Persists to localStorage.
     * @param {number} value
     */
    setNodeLiftDelay: (value) => set(produce((draft) => {
      const v = Math.round(Number(value));
      if (!Number.isFinite(v) || v < 50 || v > 1000) {
        console.warn(`[setNodeLiftDelay] Invalid value: ${value}`);
        return;
      }
      if (!draft.mouseSettings) draft.mouseSettings = { middleMouseZoomEnabled: false, nodeDragEdgePanEnabled: true, connectionDrawEdgePanEnabled: true, glideEnabled: true, glideStrength: 0.5, nodeLiftDelay: 250 };
      draft.mouseSettings.nodeLiftDelay = v;
      try {
        localStorage.setItem('redstring_node_lift_delay', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the active game controller scheme. Persists to localStorage.
     * @param {'default'} scheme
     */
    setGamepadScheme: (scheme) => set(produce((draft) => {
      const allowed = ['default'];
      if (!allowed.includes(scheme)) {
        console.warn(`[setGamepadScheme] Invalid scheme: ${scheme}`);
        return;
      }
      if (!draft.gamepadSettings) draft.gamepadSettings = { scheme: 'default' };
      draft.gamepadSettings.scheme = scheme;
      try { localStorage.setItem('redstring_gamepad_scheme', scheme); } catch (_) { }
    })),

    /**
     * Sets which control holds the panel-resize gesture. Persists to localStorage.
     * @param {'stick'|'bumper'} binding
     */
    setGamepadPanelResizeBinding: (binding) => set(produce((draft) => {
      const allowed = ['stick', 'bumper'];
      if (!allowed.includes(binding)) {
        console.warn(`[setGamepadPanelResizeBinding] Invalid binding: ${binding}`);
        return;
      }
      if (!draft.gamepadSettings) draft.gamepadSettings = { scheme: 'default' };
      draft.gamepadSettings.panelResizeBinding = binding;
      try { localStorage.setItem('redstring_gamepad_panel_resize_binding', binding); } catch (_) { }
    })),

    /**
     * Sets one of the controller's numeric tunings. Persists to localStorage.
     *
     * One setter over a table rather than seven near-identical ones. These
     * differ ONLY in their key and their range, and a range written twice —
     * once where the value is read at startup and once where it is validated on
     * write — is a range that eventually disagrees with itself. GAMEPAD_TUNING
     * is the single statement of both.
     *
     * @param {keyof GAMEPAD_TUNING} name
     * @param {number} value
     */
    setGamepadTuning: (name, value) => set(produce((draft) => {
      const spec = GAMEPAD_TUNING[name];
      if (!spec) {
        console.warn(`[setGamepadTuning] Unknown tuning: ${name}`);
        return;
      }
      const v = Number(value);
      if (!Number.isFinite(v) || v < spec.min || v > spec.max) {
        console.warn(`[setGamepadTuning] Invalid ${name}: ${value}`);
        return;
      }
      if (!draft.gamepadSettings) draft.gamepadSettings = { scheme: 'default' };
      draft.gamepadSettings[name] = v;
      try { localStorage.setItem(spec.key, String(v)); } catch (_) { }
    })),

    /**
     * Sets touch pinch-zoom sensitivity. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setTouchZoomSensitivity: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setTouchZoomSensitivity] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5 };
      draft.touchSettings.zoomSensitivity = v;
      try {
        localStorage.setItem('redstring_touch_zoom_sensitivity', String(v));
      } catch (_) { }
    })),

    /**
     * Sets touch single-finger pan sensitivity. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setTouchPanSensitivity: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setTouchPanSensitivity] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true };
      draft.touchSettings.panSensitivity = v;
      try {
        localStorage.setItem('redstring_touch_pan_sensitivity', String(v));
      } catch (_) { }
    })),

    /** Toggles momentum/glide panning for single-finger touch. Persists to localStorage. */
    toggleTouchGlide: () => set(produce((draft) => {
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5 };
      draft.touchSettings.glideEnabled = draft.touchSettings.glideEnabled === false;
      try {
        localStorage.setItem('redstring_touch_glide_enabled', String(draft.touchSettings.glideEnabled));
      } catch (_) { }
    })),

    /**
     * Sets how far touch glide coasts after release. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setTouchGlideStrength: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setTouchGlideStrength] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5 };
      draft.touchSettings.glideStrength = v;
      try {
        localStorage.setItem('redstring_touch_glide_strength', String(v));
      } catch (_) { }
    })),

    /** Toggles momentum/glide zoom after a two-finger pinch release. Persists to localStorage. */
    toggleTouchPinchGlide: () => set(produce((draft) => {
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, pinchGlideEnabled: true, pinchGlideStrength: 0.5 };
      draft.touchSettings.pinchGlideEnabled = draft.touchSettings.pinchGlideEnabled === false;
      try {
        localStorage.setItem('redstring_touch_pinch_glide_enabled', String(draft.touchSettings.pinchGlideEnabled));
      } catch (_) { }
    })),

    /**
     * Sets how far pinch-zoom glide coasts after release. Range [0, 1]. Persists to localStorage.
     * @param {number} value
     */
    setTouchPinchGlideStrength: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setTouchPinchGlideStrength] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, pinchGlideEnabled: true, pinchGlideStrength: 0.5 };
      draft.touchSettings.pinchGlideStrength = v;
      try {
        localStorage.setItem('redstring_touch_pinch_glide_strength', String(v));
      } catch (_) { }
    })),

    /**
     * Sets trackpad pinch-zoom sensitivity. Range [0.1, 1]. Persists to localStorage.
     * @param {number} value
     */
    setTrackpadZoomSensitivity: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.1 || v > 1.0) {
        console.warn(`[setTrackpadZoomSensitivity] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadZoomSensitivity: 0.5, trackpadPanSensitivity: 0.5 };
      draft.touchSettings.trackpadZoomSensitivity = v;
      try {
        localStorage.setItem('redstring_trackpad_zoom_sensitivity_v2', String(v));
      } catch (_) { }
    })),

    /**
     * Sets trackpad pan sensitivity. Range [0.1, 1]. Persists to localStorage.
     * @param {number} value
     */
    setTrackpadPanSensitivity: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.1 || v > 1.0) {
        console.warn(`[setTrackpadPanSensitivity] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadZoomSensitivity: 0.5, trackpadPanSensitivity: 0.5 };
      draft.touchSettings.trackpadPanSensitivity = v;
      try {
        localStorage.setItem('redstring_trackpad_pan_sensitivity', String(v));
      } catch (_) { }
    })),

    /** Toggles momentum/glide zoom after a trackpad pinch-zoom gesture stops. Persists to localStorage. */
    toggleTrackpadZoomGlide: () => set(produce((draft) => {
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadZoomGlideEnabled: true, trackpadZoomGlideStrength: 0.5 };
      draft.touchSettings.trackpadZoomGlideEnabled = draft.touchSettings.trackpadZoomGlideEnabled === false;
      try {
        localStorage.setItem('redstring_trackpad_zoom_glide_enabled', String(draft.touchSettings.trackpadZoomGlideEnabled));
      } catch (_) { }
    })),

    /**
     * Sets how far the trackpad zoom coasts after the gesture stops. Range
     * [0, 1], where HIGHER means a longer coast — the same polarity as every
     * other glide strength. Persists to localStorage.
     * @param {number} value
     */
    setTrackpadZoomGlideStrength: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setTrackpadZoomGlideStrength] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadZoomGlideEnabled: true, trackpadZoomGlideStrength: 0.5 };
      draft.touchSettings.trackpadZoomGlideStrength = v;
      try {
        localStorage.setItem('redstring_trackpad_zoom_glide_strength_v2', String(v));
      } catch (_) { }
    })),

    /** Toggles momentum/glide pan after a trackpad two-finger pan stops. Persists to localStorage. */
    toggleTrackpadPanGlide: () => set(produce((draft) => {
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadPanGlideEnabled: true, trackpadPanGlideStrength: TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT };
      draft.touchSettings.trackpadPanGlideEnabled = draft.touchSettings.trackpadPanGlideEnabled === false;
      try {
        localStorage.setItem('redstring_trackpad_pan_glide_enabled', String(draft.touchSettings.trackpadPanGlideEnabled));
      } catch (_) { }
    })),

    /**
     * Sets how far the trackpad pan coasts after the gesture stops. Range
     * [0, 1], where HIGHER means less friction and a longer coast (the same
     * polarity as the touch and mouse glide strengths).
     * @param {number} value
     */
    setTrackpadPanGlideStrength: (value) => set(produce((draft) => {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0.0 || v > 1.0) {
        console.warn(`[setTrackpadPanGlideStrength] Invalid value: ${value}`);
        return;
      }
      if (!draft.touchSettings) draft.touchSettings = { zoomSensitivity: 0.7, panSensitivity: 0.5, glideEnabled: true, glideStrength: 0.5, trackpadPanGlideEnabled: true, trackpadPanGlideStrength: TRACKPAD_PAN_GLIDE_STRENGTH_DEFAULT };
      draft.touchSettings.trackpadPanGlideStrength = v;
      try {
        localStorage.setItem('redstring_trackpad_pan_glide_strength', String(v));
      } catch (_) { }
    })),

    /**
     * Sets the auto-layout spacing preset.
     * @param {'compact'|'balanced'|'spacious'} preset
     */
    setLayoutScalePreset: (preset) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      if (!VALID_LAYOUT_SCALE_PRESETS.includes(preset)) {
        console.warn(`[setLayoutScalePreset] Invalid preset: ${preset}`);
        return;
      }
      draft.autoLayoutSettings.layoutScale = preset;
    })),

    /**
     * Sets the auto-layout scale multiplier. Clamped to [0.5, MAX_LAYOUT_SCALE_MULTIPLIER].
     * @param {number} value
     */
    setLayoutScaleMultiplier: (value) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        console.warn(`[setLayoutScaleMultiplier] Invalid multiplier: ${value}`);
        return;
      }
      const clamped = Math.max(0.5, Math.min(MAX_LAYOUT_SCALE_MULTIPLIER, Number(numeric.toFixed(2))));
      draft.autoLayoutSettings.layoutScaleMultiplier = clamped;
    })),

    /**
     * Sets the auto-layout iteration depth preset.
     * @param {'fast'|'balanced'|'deep'} preset
     */
    setLayoutIterationPreset: (preset) => set(produce((draft) => {
      if (!draft.autoLayoutSettings) {
        draft.autoLayoutSettings = getDefaultAutoLayoutSettings();
      }
      if (!VALID_LAYOUT_ITERATION_PRESETS.includes(preset)) {
        console.warn(`[setLayoutIterationPreset] Invalid preset: ${preset}`);
        return;
      }
      draft.autoLayoutSettings.layoutIterations = preset;
    })),

    /**
     * Sets the Force Tuner spacing preset.
     * @param {'compact'|'balanced'|'spacious'} preset
     */
    setForceTunerScalePreset: (preset) => set(produce((draft) => {
      if (!draft.forceTunerSettings) {
        draft.forceTunerSettings = getDefaultForceTunerSettings();
      }
      if (!VALID_LAYOUT_SCALE_PRESETS.includes(preset)) {
        console.warn(`[setForceTunerScalePreset] Invalid preset: ${preset}`);
        return;
      }
      draft.forceTunerSettings.layoutScale = preset;
    })),

    /**
     * Sets the Force Tuner scale multiplier. Clamped to [0.2, MAX_LAYOUT_SCALE_MULTIPLIER].
     * @param {number} value
     */
    setForceTunerScaleMultiplier: (value) => set(produce((draft) => {
      if (!draft.forceTunerSettings) {
        draft.forceTunerSettings = getDefaultForceTunerSettings();
      }
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        console.warn(`[setForceTunerScaleMultiplier] Invalid multiplier: ${value}`);
        return;
      }
      const clamped = Math.max(0.2, Math.min(MAX_LAYOUT_SCALE_MULTIPLIER, Number(numeric.toFixed(2))));
      draft.forceTunerSettings.layoutScaleMultiplier = clamped;
    })),

    /**
     * Sets the Force Tuner iteration depth preset.
     * @param {'fast'|'balanced'|'deep'} preset
     */
    setForceTunerIterationPreset: (preset) => set(produce((draft) => {
      if (!draft.forceTunerSettings) {
        draft.forceTunerSettings = getDefaultForceTunerSettings();
      }
      if (!VALID_LAYOUT_ITERATION_PRESETS.includes(preset)) {
        console.warn(`[setForceTunerIterationPreset] Invalid preset: ${preset}`);
        return;
      }
      draft.forceTunerSettings.layoutIterations = preset;
    })),

    /**
     * Copies all current Force Tuner settings into the Auto Layout settings object.
     * Useful for promoting a tuned layout configuration to the default.
     */
    copyForceTunerSettingsToAutoLayout: () => set(produce((draft) => {
      if (!draft.forceTunerSettings) return;

      // Copy settings from tuner to auto-layout
      draft.autoLayoutSettings.layoutScale = draft.forceTunerSettings.layoutScale;
      draft.autoLayoutSettings.layoutScaleMultiplier = draft.forceTunerSettings.layoutScaleMultiplier;
      draft.autoLayoutSettings.layoutIterations = draft.forceTunerSettings.layoutIterations;

      console.log('[GraphStore] Copied force tuner settings to auto-layout:', {
        scale: draft.autoLayoutSettings.layoutScale,
        multiplier: draft.autoLayoutSettings.layoutScaleMultiplier,
        iterations: draft.autoLayoutSettings.layoutIterations
      });
    })),


    // ─── SELECTION & DEFINITION STATE ────────────────────────────────────────────

    /**
     * Explicitly sets the active definition node (prototype) context.
     * Used when switching graphs to keep the definition panel in sync.
     *
     * @param {string|null} nodeId - Prototype ID to set as the active definition context.
     */
    setActiveDefinitionNode: (nodeId) => {
      console.log(`[Store Action] Explicitly setting activeDefinitionNodeId to: ${nodeId}`);
      set({ activeDefinitionNodeId: nodeId });
    },

    /**
     * Sets the single selected edge for editing in the connection control panel.
     * @param {string|null} edgeId
     */
    // Edge selection moved to canvasUIStore (P2.03c, D-22). These five keep
    // their names for existing callers and forward without touching this
    // store, so an edge click no longer runs the save middleware.
    setSelectedEdgeId: (edgeId) => useCanvasUIStore.getState().setSelectedEdgeId(edgeId),

    setSelectedEdgeIds: (edgeIds) => useCanvasUIStore.getState().setSelectedEdgeIds(edgeIds),
    addSelectedEdgeId: (edgeId) => useCanvasUIStore.getState().addSelectedEdgeId(edgeId),
    removeSelectedEdgeId: (edgeId) => useCanvasUIStore.getState().removeSelectedEdgeId(edgeId),
    clearSelectedEdgeIds: () => useCanvasUIStore.getState().clearSelectedEdgeIds(),

    /**
     * Sets the type list display mode in the left panel.
     * @param {'closed'|'node'|'connection'|'component'} mode
     */
    setTypeListMode: (mode) => {
      console.log(`[Store Action] Setting typeListMode to: ${mode}`);
      set({ typeListMode: mode });
    },

    // Set the type of a node prototype (duplicate removed; use earlier guarded version)

    /**
     * Removes a definition graph from a prototype's `definitionGraphIds` list.
     * If no other prototype references the graph, also deletes it and closes its tab.
     *
     * @param {string} nodeId - Prototype to remove the definition from.
     * @param {string} graphId - Definition graph to remove.
     */
    removeDefinitionFromNode: (nodeId, graphId) => ctxSet({ type: 'definition_remove', nodeId, graphId }, produce((draft) => {
      const node = draft.nodePrototypes.get(nodeId);
      if (!node) {
        console.warn(`[Store removeDefinitionFromNode] Node prototype ${nodeId} not found.`);
        return;
      }

      // Remove the graph ID from the node's definition list
      if (Array.isArray(node.definitionGraphIds)) {
        const index = node.definitionGraphIds.indexOf(graphId);
        if (index > -1) {
          node.definitionGraphIds.splice(index, 1);
          console.log(`[Store removeDefinitionFromNode] Removed graph ${graphId} from node ${nodeId} definitions.`);
          // The first definition is described by the Thing's own description
          // (getDefinitionDescription). When it goes, the next one moves up and
          // brings its description with it; a Thing left with no definitions
          // keeps the one it had.
          if (index === 0 && node.definitionGraphIds.length > 0) {
            node.description = draft.graphs.get(node.definitionGraphIds[0])?.description || '';
          }
        } else {
          console.warn(`[Store removeDefinitionFromNode] Graph ${graphId} not found in node ${nodeId} definitions.`);
          return;
        }
      }

      // Check if any other nodes still reference this graph as a definition
      let isGraphStillReferenced = false;
      for (const otherNode of draft.nodePrototypes.values()) {
        if (otherNode.id !== nodeId && Array.isArray(otherNode.definitionGraphIds) && otherNode.definitionGraphIds.includes(graphId)) {
          isGraphStillReferenced = true;
          break;
        }
      }

      // If no other nodes reference this graph, delete it completely
      if (!isGraphStillReferenced) {
        console.log(`[Store removeDefinitionFromNode] Graph ${graphId} is no longer referenced, deleting it.`);

        // Remove from graphs map
        draft.graphs.delete(graphId);

        // Close the graph tab if it's open
        const openIndex = draft.openGraphIds.indexOf(graphId);
        if (openIndex > -1) {
          draft.openGraphIds.splice(openIndex, 1);

          // If this was the active graph, switch to another one
          if (draft.activeGraphId === graphId) {
            draft.activeGraphId = draft.openGraphIds.length > 0 ? draft.openGraphIds[0] : null;
            if (draft.activeGraphId === null) {
              draft.activeDefinitionNodeId = null;
            }
          }
        }

        // Remove from expanded set
        draft.expandedGraphIds.delete(graphId);

        // Delete all instances that belong to this graph is complex.
        // The graph is gone, so its instances are implicitly gone.
        // We might need a more robust cleanup later.

        console.log(`[Store removeDefinitionFromNode] Deleted graph ${graphId}.`);
      } else {
        console.log(`[Store removeDefinitionFromNode] Graph ${graphId} is still referenced by other nodes, keeping it.`);
      }
    })),

    /**
     * Opens a graph tab immediately to the right of the active one and activates it.
     * This is where the Expand button (and the hurtle animation it launches) lands.
     *
     * Kept under its historical name because a dozen call sites say it; "top" now
     * means "the slot next to where you were", not the front of the strip.
     *
     * @param {string} graphId - Graph to open / move alongside the current one.
     * @param {string|null} [definitionNodeId=null] - Prototype to set as active definition context.
     */
    openGraphTabAndBringToTop: (graphId, definitionNodeId = null) => navSet('tab_open', produce((draft) => {
      console.log(`[Store openGraphTabAndBringToTop] Called with graphId: ${graphId}, definitionNodeId: ${definitionNodeId}`);
      if (!draft.graphs.has(graphId)) {
        console.warn(`[Store openGraphTabAndBringToTop] Graph ${graphId} not found.`);
        return;
      }

      placeTabAfterActive(draft, graphId);

      // Set this graph as the active one
      draft.activeGraphId = graphId;
      console.log(`[Store openGraphTabAndBringToTop] Set activeGraphId to: ${graphId}`);

      // Set the definition node ID if provided
      if (definitionNodeId) {
        console.log(`[Store openGraphTabAndBringToTop] Setting activeDefinitionNodeId to: ${definitionNodeId}`);
        draft.activeDefinitionNodeId = definitionNodeId;
      } else {
        console.log(`[Store openGraphTabAndBringToTop] No definitionNodeId provided, clearing activeDefinitionNodeId.`);
        draft.activeDefinitionNodeId = null;
      }

      // Ensure the opened graph is expanded in the list
      draft.expandedGraphIds.add(graphId);
      console.log(`[Store openGraphTabAndBringToTop] Added ${graphId} to expanded set.`);
    })),

    // ─── CLEANUP & MAINTENANCE ───────────────────────────────────────────────────

    /**
     * Removes orphaned prototypes, graphs, and edges that are no longer reachable.
     *
     * A prototype is considered "reachable" if it is saved, has an open right-panel tab,
     * has a definition graph that holds anything, is instantiated in an open graph or
     * in a reachable one's webs, or is protected. Imported Things live by their source.
     * Also prunes stale right-panel tabs, resets `activeDefinitionNodeId` if its
     * prototype was deleted, and removes edges referencing missing instances.
     * Called automatically 100ms after `toggleSavedNode` and `closeGraph`.
     */
    /**
     * Record that everything the store holds now is in the universe's
     * repository (universeBackend calls this after each load, save and pull
     * of a Git-linked universe). Orphan cleanup decides what is live from this
     * device's open webs, bookmarks and tabs, which are each person's own: in
     * a universe more than one device edits, that would delete whatever the
     * others made and this device never opened, for everyone. So what the
     * repository holds belongs to everyone and is never cleaned up; what this
     * device made since and let go still is.
     */
    markDocumentSynced: () => {
      const state = get();
      set({
        syncedDocumentIds: {
          prototypes: new Set(state.nodePrototypes.keys()),
          graphs: new Set(state.graphs.keys())
        }
      });
    },

    cleanupOrphanedData: () => ctxSet('orphan_cleanup', produce((draft) => {
      console.log('[Store cleanupOrphanedData] Starting cleanup of orphaned data...');

      // UI reference hygiene before deeper cleanup
      // 1) Drop right panel node tabs that reference missing prototypes
      if (Array.isArray(draft.rightPanelTabs)) {
        const originalTabs = draft.rightPanelTabs.slice();
        draft.rightPanelTabs = draft.rightPanelTabs.filter(tab => {
          if (tab?.type === 'graph') return draft.graphs.has(tab.graphId);
          if (!tab || tab.type !== 'node') return true; // keep non-node tabs (e.g., home)
          return draft.nodePrototypes.has(tab.nodeId);
        });
        if (draft.rightPanelTabs.length !== originalTabs.length) {
          console.log('[Store cleanupOrphanedData] Pruned stale rightPanelTabs referencing deleted prototypes');
        }
        // Ensure there is at least a home tab and one active tab
        if (draft.rightPanelTabs.length === 0 || draft.rightPanelTabs[0]?.type !== 'home') {
          draft.rightPanelTabs.unshift({ type: 'home', isActive: true });
        }
        // Ensure one tab is active
        if (!draft.rightPanelTabs.some(t => t && t.isActive)) {
          draft.rightPanelTabs[0].isActive = true;
        }
      }

      // 2) Clear activeDefinitionNodeId if it references a missing prototype
      if (draft.activeDefinitionNodeId && !draft.nodePrototypes.has(draft.activeDefinitionNodeId)) {
        console.log(`[Store cleanupOrphanedData] Clearing stale activeDefinitionNodeId ${draft.activeDefinitionNodeId}`);
        draft.activeDefinitionNodeId = null;
      }

      // Step 1: Find all referenced prototypes and instances
      const referencedPrototypeIds = new Set();

      // Protect explicitly registered prototypes (e.g., Orbit catalog)
      if (draft.protectedPrototypeIds) {
        draft.protectedPrototypeIds.forEach((id) => referencedPrototypeIds.add(id));
      }

      // What the repository already holds (markDocumentSynced)
      draft.syncedDocumentIds?.prototypes?.forEach((id) => referencedPrototypeIds.add(id));

      // Add saved prototypes
      draft.savedNodeIds.forEach(prototypeId => referencedPrototypeIds.add(prototypeId));

      // Add prototypes that have open tabs (they're being viewed/edited)
      if (Array.isArray(draft.rightPanelTabs)) {
        draft.rightPanelTabs.forEach(tab => {
          if (tab && tab.type === 'node' && tab.nodeId) {
            referencedPrototypeIds.add(tab.nodeId);
          }
        });
      }

      // Add prototypes from all instances in open graphs
      draft.openGraphIds.forEach(graphId => {
        const graph = draft.graphs.get(graphId);
        if (!graph) {
          return;
        }

        if (graph.instances) {
          graph.instances.forEach(instance => referencedPrototypeIds.add(instance.prototypeId));
        }

        if (Array.isArray(graph.definingNodeIds)) {
          graph.definingNodeIds.forEach(nodeId => {
            if (draft.nodePrototypes.has(nodeId)) {
              referencedPrototypeIds.add(nodeId);
            }
          });
        }
      });

      // Add prototypes that are being used as types by other prototypes.
      // An imported Thing's type is kept only while that Thing is live (the
      // fixpoint below), or every class above every leaf of a removed import
      // would keep itself alive.
      for (const prototype of draft.nodePrototypes.values()) {
        if (prototype.typeNodeId && !prototype.semanticMetadata?.ontology?.source) {
          referencedPrototypeIds.add(prototype.typeNodeId);
        }
      }

      // An imported Thing placed in its general Thing's web of kinds is there to
      // be browsed to, not because that Thing is made of it in a way that keeps
      // it: it lives by its source, or by a web of somebody's own. Otherwise one
      // live Thing would keep its whole subtree, and through its type, the
      // subtrees beside it (formats/ontology/plan.js).
      //
      // The same goes for an imported Thing in another imported Thing's web of
      // connections, the one sort of imported web that holds its own Thing:
      // what a Thing relates to isn't made of it, and every Thing relates to
      // something, so otherwise one live Thing would keep the whole import.
      const holdsItsOwnImportedThing = new Map(); // graph id → boolean
      const isImportedConnectionsWeb = (graph) => {
        if (!holdsItsOwnImportedThing.has(graph.id)) {
          const defining = new Set(graph.definingNodeIds.filter((id) => draft.nodePrototypes.get(id)?.semanticMetadata?.ontology?.source));
          let holds = false;
          if (defining.size > 0 && graph.instances) {
            for (const instance of graph.instances.values()) {
              if (defining.has(instance?.prototypeId)) { holds = true; break; }
            }
          }
          holdsItsOwnImportedThing.set(graph.id, holds);
        }
        return holdsItsOwnImportedThing.get(graph.id);
      };
      const isImportedMemberOnlyBrowsedIn = (graph, prototype) => {
        const ontology = prototype?.semanticMetadata?.ontology;
        if (!ontology?.source || !Array.isArray(graph?.definingNodeIds)) return false;
        if (isImportedConnectionsWeb(graph)) return true;
        return graph.definingNodeIds.some((definingId) => {
          if (prototype.typeNodeId === definingId) return true;
          const definingIri = draft.nodePrototypes.get(definingId)?.semanticMetadata?.ontology?.iri;
          return !!definingIri && Array.isArray(ontology.otherParents)
            && ontology.otherParents.some((p) => p?.iri === definingIri);
        });
      };

      // Add prototypes that back node-groups (groups with linkedNodePrototypeId)
      draft.graphs.forEach(graph => {
        if (graph.groups) {
          graph.groups.forEach(group => {
            if (group.linkedNodePrototypeId) {
              referencedPrototypeIds.add(group.linkedNodePrototypeId);
            }
          });
        }
      });

      // Add prototypes that are referenced by edges (connection types)
      for (const [edgeId, edge] of draft.edges.entries()) {
        // Check definitionNodeIds (new approach)
        if (edge.definitionNodeIds && Array.isArray(edge.definitionNodeIds)) {
          edge.definitionNodeIds.forEach(nodeId => referencedPrototypeIds.add(nodeId));
        }
        // Check typeNodeId (legacy approach)
        if (edge.typeNodeId) {
          referencedPrototypeIds.add(edge.typeNodeId);
        }
      }

      // A Thing whose web holds anything is something somebody made, open or
      // not. Reaching only from open webs swept closed ones whole: on
      // 2026-10-23 a wizard run took ~300 formulas the starter had built under
      // its Formulas web, which nobody had open. Only empty shells go. An
      // import lives by its source Thing being saved, and its Things by their
      // source (the fixpoint below), so removing an import still takes it.
      for (const prototype of draft.nodePrototypes.values()) {
        if (referencedPrototypeIds.has(prototype.id)) continue;
        // The universe Thing is kept below, without vouching for its home web.
        if (prototype.id === draft.universeThingId) continue;
        if (prototype.semanticMetadata?.ontology?.source || prototype.semanticMetadata?.ontologySource) continue;
        if (!Array.isArray(prototype.definitionGraphIds)) continue;
        if (prototype.definitionGraphIds.some((graphId) => draft.graphs.get(graphId)?.instances?.size > 0)) {
          referencedPrototypeIds.add(prototype.id);
        }
      }

      // Recursively add prototypes from definition graphs
      const addDefinitionPrototypes = (prototypeId) => {
        const prototype = draft.nodePrototypes.get(prototypeId);
        if (prototype && Array.isArray(prototype.definitionGraphIds)) {
          prototype.definitionGraphIds.forEach(graphId => {
            const defGraph = draft.graphs.get(graphId);
            if (defGraph && defGraph.instances) {
              defGraph.instances.forEach(instance => {
                if (!referencedPrototypeIds.has(instance.prototypeId)) {
                  if (isImportedMemberOnlyBrowsedIn(defGraph, draft.nodePrototypes.get(instance.prototypeId))) return;
                  referencedPrototypeIds.add(instance.prototypeId);
                  addDefinitionPrototypes(instance.prototypeId); // Recurse
                }
              });
            }
          });
        }
      };

      Array.from(referencedPrototypeIds).forEach(prototypeId => addDefinitionPrototypes(prototypeId));

      // Step 2: Find all referenced graphs
      const referencedGraphIds = new Set();

      // Add open graphs, and the webs the repository already holds
      draft.openGraphIds.forEach(graphId => referencedGraphIds.add(graphId));
      draft.syncedDocumentIds?.graphs?.forEach((id) => referencedGraphIds.add(id));

      // Add definition graphs from referenced prototypes
      referencedPrototypeIds.forEach(prototypeId => {
        const prototype = draft.nodePrototypes.get(prototypeId);
        if (prototype && Array.isArray(prototype.definitionGraphIds)) {
          prototype.definitionGraphIds.forEach(graphId => referencedGraphIds.add(graphId));
        }
      });

      // Ensure defining prototypes for referenced graphs are also retained.
      const collectDefiningPrototypes = () => {
        const discovered = [];
        referencedGraphIds.forEach(graphId => {
          const graph = draft.graphs.get(graphId);
          if (graph && Array.isArray(graph.definingNodeIds)) {
            graph.definingNodeIds.forEach(nodeId => {
              if (draft.nodePrototypes.has(nodeId) && !referencedPrototypeIds.has(nodeId)) {
                referencedPrototypeIds.add(nodeId);
                discovered.push(nodeId);
              }
            });
          }
        });
        return discovered;
      };

      let newlyDiscovered = collectDefiningPrototypes();
      while (newlyDiscovered.length > 0) {
        newlyDiscovered.forEach(prototypeId => {
          addDefinitionPrototypes(prototypeId);
          const prototype = draft.nodePrototypes.get(prototypeId);
          if (prototype && Array.isArray(prototype.definitionGraphIds)) {
            prototype.definitionGraphIds.forEach(graphId => {
              if (draft.graphs.has(graphId)) {
                referencedGraphIds.add(graphId);
              }
            });
          }
        });
        newlyDiscovered = collectDefiningPrototypes();
      }

      // Keep prototypes that are rungs of a LIVE prototype's abstraction chain. A chain
      // can name prototypes that exist only in the universe, with no instance in any
      // open graph — a more-general/more-specific layer added via the carousel. Without
      // this, those layers are swept the moment they are added and "Add Above/Below"
      // appears to do nothing.
      //
      // Reachability has to start from prototypes already known to be live and run to a
      // fixpoint, NOT sweep every chain unconditionally. Every prototype now carries a
      // seeded chain naming ITSELF at index 0, so an unconditional pass would have each
      // one vouch for its own liveness and the sweep would never collect anything again.
      // Runs last, so it starts from the fully-settled reachable set.
      //
      // Imported Things are kept the same way, by the Thing they came from: an
      // ontology import names its source Thing in semanticMetadata.ontology.source
      // (formats/ontology/buildUniverse.js). A pack's leaves sit in no web and are
      // saved by nobody, so without this the first sweep would take them. While the
      // source Thing is live its Things are; remove the source and they go with it.
      //
      // Anything this pass adds also keeps its own webs: they were collected into
      // referencedGraphIds before this ran, so they're added here or swept below.
      const keepWithWebs = (prototypeId) => {
        referencedPrototypeIds.add(prototypeId);
        addDefinitionPrototypes(prototypeId);
        const prototype = draft.nodePrototypes.get(prototypeId);
        if (Array.isArray(prototype?.definitionGraphIds)) {
          prototype.definitionGraphIds.forEach((graphId) => {
            if (draft.graphs.has(graphId)) referencedGraphIds.add(graphId);
          });
        }
      };
      let chainGrew = true;
      while (chainGrew) {
        chainGrew = false;
        for (const prototype of draft.nodePrototypes.values()) {
          if (!referencedPrototypeIds.has(prototype.id)) {
            const sourceId = prototype.semanticMetadata?.ontology?.source;
            if (sourceId && referencedPrototypeIds.has(sourceId)) {
              keepWithWebs(prototype.id);
              chainGrew = true;
            }
            continue;
          }
          const importedType = prototype.semanticMetadata?.ontology?.source ? prototype.typeNodeId : null;
          if (importedType && !referencedPrototypeIds.has(importedType) && draft.nodePrototypes.has(importedType)) {
            keepWithWebs(importedType);
            chainGrew = true;
          }
          if (!prototype.abstractionChains) continue;
          for (const chain of Object.values(prototype.abstractionChains)) {
            if (!Array.isArray(chain)) continue;
            for (const memberId of chain) {
              if (referencedPrototypeIds.has(memberId)) continue;
              keepWithWebs(memberId);
              chainGrew = true;
            }
          }
        }
      }

      // What that pass reached through a kept Thing's webs (a part of a kept
      // whole) keeps its own webs too.
      referencedPrototypeIds.forEach((prototypeId) => {
        const prototype = draft.nodePrototypes.get(prototypeId);
        if (!Array.isArray(prototype?.definitionGraphIds)) return;
        prototype.definitionGraphIds.forEach((graphId) => {
          if (draft.graphs.has(graphId)) referencedGraphIds.add(graphId);
        });
      });

      // The Thing that stands for the universe, and its home web, are never
      // collected. Kept here, after everything else is reached, so that being
      // in the home web doesn't keep a Thing that would otherwise go: its
      // placement there goes with it (below).
      if (draft.universeThingId && draft.nodePrototypes.has(draft.universeThingId)) {
        referencedPrototypeIds.add(draft.universeThingId);
        const homeGraphId = homeGraphIdOf(draft);
        if (homeGraphId) referencedGraphIds.add(homeGraphId);
      }

      // Step 3: Remove orphaned prototypes
      const orphanedPrototypes = [];
      for (const prototypeId of draft.nodePrototypes.keys()) {
        if (!referencedPrototypeIds.has(prototypeId)) {
          orphanedPrototypes.push(prototypeId);
        }
      }

      orphanedPrototypes.forEach(prototypeId => {
        console.log(`[Store cleanupOrphanedData] Removing orphaned prototype: ${prototypeId}`);
        draft.nodePrototypes.delete(prototypeId);
      });

      // A web that stays can still hold a Thing that just went: an imported kind
      // in a kept web of kinds. Its placement goes with it (and Step 5 then
      // takes any connection that touched it).
      if (orphanedPrototypes.length > 0) {
        const removed = new Set(orphanedPrototypes);
        for (const graphId of referencedGraphIds) {
          const graph = draft.graphs.get(graphId);
          if (!graph?.instances) continue;
          for (const [instanceId, instance] of graph.instances) {
            if (!instance?.isGroupAnchor && removed.has(instance?.prototypeId)) graph.instances.delete(instanceId);
          }
        }
      }

      // Step 4: Remove orphaned graphs (and their instances/edges)
      const orphanedGraphs = [];
      for (const graphId of draft.graphs.keys()) {
        if (!referencedGraphIds.has(graphId)) {
          orphanedGraphs.push(graphId);
        }
      }

      orphanedGraphs.forEach(graphId => {
        console.log(`[Store cleanupOrphanedData] Removing orphaned graph: ${graphId}`);
        draft.graphs.delete(graphId);

        // Also clean up related state
        draft.expandedGraphIds.delete(graphId);

        // Remove from right panel tabs if open
        draft.rightPanelTabs = draft.rightPanelTabs.filter(tab =>
          tab.type !== 'graph' || tab.graphId !== graphId
        );
      });

      // Step 5: Remove orphaned edges
      const orphanedEdges = [];
      const allInstanceIds = new Set();
      draft.graphs.forEach(g => {
        if (g.instances) {
          g.instances.forEach(inst => allInstanceIds.add(inst.id));
        }
      });

      for (const [edgeId, edge] of draft.edges.entries()) {
        const sourceExists = allInstanceIds.has(edge.sourceId);
        const destExists = allInstanceIds.has(edge.destinationId);
        if (!sourceExists || !destExists) {
          orphanedEdges.push(edgeId);
        }
      }

      orphanedEdges.forEach(edgeId => {
        console.log(`[Store cleanupOrphanedData] Removing orphaned edge: ${edgeId}`);
        draft.edges.delete(edgeId);
      });

      // Step 6: Clean up edge references in remaining graphs
      referencedGraphIds.forEach(graphId => {
        const graph = draft.graphs.get(graphId);
        if (graph && Array.isArray(graph.edgeIds)) {
          const originalLength = graph.edgeIds.length;
          graph.edgeIds = graph.edgeIds.filter(edgeId => draft.edges.has(edgeId));
          if (graph.edgeIds.length !== originalLength) {
            console.log(`[Store cleanupOrphanedData] Cleaned edge references in graph ${graphId}`);
          }
        }
      });

      // Clean up orphaned anchor instances whose group no longer exists
      for (const [graphId, graph] of draft.graphs.entries()) {
        if (!graph.instances) continue;
        const orphanedAnchors = [];
        for (const [instId, inst] of graph.instances.entries()) {
          if (inst.isGroupAnchor && inst.anchorForGroupId) {
            if (!graph.groups?.has(inst.anchorForGroupId)) {
              orphanedAnchors.push(instId);
            }
          }
        }
        orphanedAnchors.forEach(instId => {
          // Remove edges connected to orphaned anchor
          const edgesToRemove = [];
          draft.edges.forEach((edge, edgeId) => {
            if (edge.sourceId === instId || edge.destinationId === instId) {
              edgesToRemove.push(edgeId);
            }
          });
          edgesToRemove.forEach(edgeId => {
            draft.edges.delete(edgeId);
            if (graph.edgeIds) {
              const idx = graph.edgeIds.indexOf(edgeId);
              if (idx > -1) graph.edgeIds.splice(idx, 1);
            }
          });
          const anchorGroupId = graph.instances.get(instId)?.anchorForGroupId;
          graph.instances.delete(instId);
          console.log(`[Store cleanupOrphanedData] Removed orphaned anchor instance ${instId} (group ${anchorGroupId} no longer exists)`);
        });
      }

      // Step 7: Sweep orphan member IDs from group memberInstanceIds.
      // The canonical delete paths (removeNodeInstance, removeMultipleNodeInstances)
      // already prune memberInstanceIds, but older .redstring saves and any
      // non-canonical mutation paths (e.g. wizard/MCP tools) can leave stale IDs.
      // Without this sweep, drag-time bounds explode toward (0,0) when an orphan
      // ID is read.
      let totalOrphanMembers = 0;
      for (const [, graph] of draft.graphs.entries()) {
        if (!graph.groups || !graph.instances) continue;
        const liveInstanceIds = graph.instances;
        for (const [groupId, group] of graph.groups.entries()) {
          if (!Array.isArray(group.memberInstanceIds) || group.memberInstanceIds.length === 0) continue;
          const before = group.memberInstanceIds.length;
          group.memberInstanceIds = group.memberInstanceIds.filter(id => liveInstanceIds.has(id));
          const removed = before - group.memberInstanceIds.length;
          if (removed > 0) {
            totalOrphanMembers += removed;
            console.log(`[Store cleanupOrphanedData] Removed ${removed} orphan member IDs from group ${groupId}`);
          }
        }
      }

      console.log(`[Store cleanupOrphanedData] Cleanup complete. Removed ${orphanedPrototypes.length} prototypes, ${orphanedGraphs.length} graphs, ${orphanedEdges.length} edges, ${totalOrphanMembers} orphan group members.`);
    })),

    // ─── UNIVERSE & FILE MANAGEMENT ──────────────────────────────────────────────

    /**
     * Restores the last saved session from local storage.
     * @async
     */
    restoreFromSession: async () => {
      try {
        const result = await restoreLastSession();
        return result; // Return the result object for the component to handle
      } catch (error) {
        console.error('[Store] Error restoring from session:', error);
        return { success: false, error: error.message };
      }
    },

    /**
     * Returns the current file status object from the file storage layer.
     * @returns {Object} File status including `hasFile`, `fileName`, etc.
     */
    getFileStatus: () => getFileStatus(),

    /**
     * Replaces all store state with the provided universe data object.
     *
     * Deserializes Maps and Sets from the plain-object format used in `.redstring` files.
     * Sets `isUniverseLoaded: true` and `isUniverseLoading: false` on success.
     * Does NOT save or touch the file handle — call SaveCoordinator separately if needed.
     *
     * @param {Object} dataToLoad - Deserialized universe state (from `importFromRedstring`).
     */
    /**
     * Apply a merged universe that arrived from a collaborator (or this
     * person's other device), in place.
     *
     * Not a load: undo history stays (the arriving changes are not on the
     * stack, so Cmd+Z still undoes only this person's own edits), every web's
     * pan/zoom stays, and the change saves locally like an edit — the local
     * copy has to hold what the repository now holds. `docState` comes from
     * syncMerge, which already kept this device's personal state (open webs,
     * tabs) and pruned what the merge removed.
     *
     * @param {Object} docState - merged store state (Maps), document keys + personal keys
     * @returns {boolean} whether it was applied
     */
    applyRemoteDocument: (docState) => {
      const current = api.getState();
      if (!docState || !(docState.graphs instanceof Map) || !(docState.nodePrototypes instanceof Map)) return false;
      if (current._isLoadingUniverse) return false;

      const next = {};
      for (const key of PERSISTED_STORE_KEYS) {
        if (key in docState) next[key] = docState[key];
      }
      if ('_preserved' in docState) next._preserved = docState._preserved;
      // A local view preference, never taken from the file.
      next.showConnectionNames = current.showConnectionNames;

      // The merged edges can be the live store's own (frozen) objects, so the
      // in-place normalization in sanitizeStoreStateReferences would throw on
      // them. Normalize copy-on-write here and sanitize everything else.
      if (next.edges instanceof Map) {
        let edges = null;
        for (const [eid, edge] of next.edges) {
          if (edge && !(edge.directionality?.arrowsToward instanceof Set)) {
            edges = edges || new Map(next.edges);
            edges.set(eid, { ...edge, directionality: normalizeEdgeDirectionality(edge.directionality) });
          }
        }
        if (edges) next.edges = edges;
      }
      const { edges: mergedEdges, ...rest } = next;
      sanitizeStoreStateReferences(rest);
      Object.assign(next, rest);
      if (mergedEdges !== undefined) next.edges = mergedEdges;

      // Keep each web's camera; drop the cameras of webs that are gone.
      if (current.graphViews instanceof Map) {
        const views = new Map();
        for (const [gid, view] of current.graphViews) if (next.graphs.has(gid)) views.set(gid, view);
        next.graphViews = views;
      }

      // Not recorded in history (ignore), but saved like any edit.
      api.setChangeContext({ type: 'remote-merge', ignore: true });
      set(next);
      return true;
    },

    loadUniverseFromFile: (dataToLoad) => {
      try {
        if (readOnlyRefusesLoad(dataToLoad)) {
          console.warn('[graphStore] A read-only universe is open, refusing a load that is not its own');
          return false;
        }
        // CRITICAL: Prevent concurrent loads - check if a load is already in progress
        const currentState = api.getState();
        if (currentState._isLoadingUniverse) {
          console.warn("[graphStore] Load already in progress, ignoring concurrent load attempt");
          return false;
        }

        // Set loading lock
        set({ _isLoadingUniverse: true });

        // If dataToLoad already contains Maps (i.e., was returned by importFromRedstring earlier) we can use it directly.
        const isAlreadyDeserialized = dataToLoad && dataToLoad.graphs instanceof Map;

        let storeState;
        if (isAlreadyDeserialized) {
          storeState = dataToLoad;
        } else {
          // Use the centralized import function to correctly deserialize the
          // data. A critical import failure THROWS (caught below → the store
          // enters the universeLoadingError state, which blocks all saves) —
          // it must never be loaded as an empty universe, because that empty
          // state would become the save baseline and overwrite the real file.
          const { storeState: importedState, errors } = importFromRedstring(dataToLoad);
          if (errors && errors.length > 0) {
            // Partial import: entities failed but the file was structurally
            // valid. If nothing usable survived, treat it as a failed load
            // rather than adopting an empty state.
            console.error("[graphStore] Errors importing from Redstring:", errors);
            const nodeCount = importedState?.nodePrototypes?.size || 0;
            const graphCount = importedState?.graphs?.size || 0;
            if (nodeCount === 0 && graphCount === 0) {
              throw new Error(`Import produced no usable data (${errors.length} error(s): ${errors[0]})`);
            }
          }
          storeState = importedState;
        }

        // Validate that we have a valid storeState
        if (!storeState || typeof storeState !== 'object') {
          console.error("[graphStore] Invalid storeState after import:", storeState);
          set({
            isUniverseLoaded: true,
            isUniverseLoading: false,
            universeLoadingError: "Failed to load universe: Invalid data format",
            hasUniverseFile: false,
            _isLoadingUniverse: false,
          });
          return false;
        }

        // Merge edge prototypes with the store's base/agent defaults. An old
        // file (or one saved before edgePrototypes round-tripped) carries an
        // empty Map — spreading that would wipe the base "Connection" type and
        // agent edge types the store seeds at init, dangling every edge's
        // typeNodeId. Keep existing entries and layer the file's on top.
        // Layered on the defaults, not on the store's current types: those are
        // the previous universe's, and its custom types would be written into
        // this one's file (and, shared, pushed to everyone).
        try {
          const incomingEdgeProtos = storeState.edgePrototypes;
          const merged = defaultEdgePrototypes();
          if (incomingEdgeProtos instanceof Map) {
            for (const [id, proto] of incomingEdgeProtos) merged.set(id, proto);
          }
          storeState.edgePrototypes = merged;
        } catch (e) {
          console.warn('[graphStore] Failed to merge edgePrototypes during load:', e);
          delete storeState.edgePrototypes; // fall back to keeping current
        }

        vlog("[graphStore] Loading universe with", {
          nodes: storeState.nodePrototypes?.size || 0,
          graphs: storeState.graphs?.size || 0,
          edges: storeState.edges?.size || 0
        });

        // The right panel's tabs and which webs are expanded are the person's,
        // never in the file. Reloading the universe that is already open (a Git
        // pull, a shared universe catching up) keeps them; the sanitize below
        // drops tabs whose Thing or web is gone. Another universe shares no web
        // ids, so it opens on the home tab.
        try {
          const incoming = storeState.graphs;
          const sameUniverse = incoming instanceof Map && currentState.graphs instanceof Map
            && [...currentState.graphs.keys()].some((id) => incoming.has(id));
          if (sameUniverse) {
            if (Array.isArray(currentState.rightPanelTabs) && currentState.rightPanelTabs.length > 0) {
              storeState.rightPanelTabs = currentState.rightPanelTabs.map((tab) => ({ ...tab }));
            }
            storeState.expandedGraphIds = new Set([...(currentState.expandedGraphIds || [])].filter((id) => incoming.has(id)));
          }
        } catch (e) {
          console.warn('[graphStore] Failed to keep the panel during load:', e);
        }

        // Every universe has an id (universeIdentity.js). One read from a file
        // has it already; a new, empty universe gets one here. All three are set
        // either way: a key left out would keep the previous universe's.
        if (!isUniverseId(storeState.universeId)) storeState.universeId = mintUniverseId();
        if (!storeState.universeThingId || !storeState.nodePrototypes?.has?.(storeState.universeThingId)) storeState.universeThingId = null;
        if (!isUniverseId(storeState.universeDerivedFrom)) storeState.universeDerivedFrom = null;
        // The Thing that stands for the universe, made on load for a universe
        // that has webs and none yet. Opening doesn't save it; the next save does.
        try {
          seedUniverseThing(storeState);
        } catch (e) {
          console.warn('[graphStore] Could not make the universe Thing during load:', e);
        }
        delete storeState._fileTitle;

        sanitizeStoreStateReferences(storeState);


        // Upgrade: equations whose definitions lost their parentheses get them back.
        const upgradedFormulas = restoreFormulaParts(storeState);
        if (upgradedFormulas > 0) console.log(`[graphStore] Restored the parentheses of ${upgradedFormulas} equation definition(s)`);

        // Where the person is looking is never in the file (see graphViews in
        // the initial state). Reloading the universe that is already open (a
        // Git pull, a shared universe catching up) keeps it: the session's
        // views of the webs it still has, and the web they are on if it is
        // still open. Another universe shares no web ids, so it starts fresh
        // and opens on its first open web.
        try {
          const incoming = storeState.graphs;
          const views = new Map();
          if (incoming instanceof Map && currentState.graphViews instanceof Map) {
            for (const [id, view] of currentState.graphViews) {
              if (incoming.has(id)) views.set(id, view);
            }
          }
          storeState.graphViews = views;
          const here = currentState.activeGraphId;
          if (here && incoming instanceof Map && incoming.has(here)
            && Array.isArray(storeState.openGraphIds) && storeState.openGraphIds.includes(here)) {
            storeState.activeGraphId = here;
            const definer = currentState.activeDefinitionNodeId;
            storeState.activeDefinitionNodeId = definer && storeState.nodePrototypes?.has?.(definer)
              ? definer
              : (incoming.get(here)?.definingNodeIds?.[0] || null);
          }
        } catch (e) {
          console.warn('[graphStore] Failed to keep the view during load:', e);
          storeState.graphViews = new Map();
        }

        // Mark this as a load operation so SaveCoordinator doesn't treat it as a new edit
        // The incoming universe has entirely different IDs, so every patch on
        // the stack now points at state that no longer exists. Without this,
        // Cmd+Z after switching universes replays against dead IDs.
        useHistoryStore.getState().clearHistory();
        api.setChangeContext({ type: 'load' });

        set({
          ...storeState,
          showConnectionNames: currentState.showConnectionNames, // Preserve local view preference
          syncedDocumentIds: null, // another universe's; universeBackend marks this one
          isUniverseLoaded: true,
          isUniverseLoading: false,
          universeLoadingError: null,
          hasUniverseFile: true,
          _isLoadingUniverse: false,
        });

        // Every way a universe reaches the store comes through here (the
        // menu's Open, a linked file, the backend's loads), so this is where
        // sync learns the store was replaced. See onUniverseLoaded.
        for (const listener of universeLoadListeners) {
          try { listener(dataToLoad); } catch (listenerError) { console.warn('[graphStore] universe-load listener failed:', listenerError); }
        }

        return true;
      } catch (error) {
        console.error("[graphStore] Critical error in loadUniverseFromFile:", error);
        set({
          isUniverseLoaded: true,
          isUniverseLoading: false,
          universeLoadingError: `Failed to load universe: ${error.message}`,
          hasUniverseFile: false,
          _isLoadingUniverse: false,
        });
        return false;
      }
    },

    /**
     * Folds another universe's state into the live store, additively.
     *
     * Unlike `loadUniverseFromFile`, which replaces everything, this unions the
     * two states via `mergeUniverses` — the pure engine in formats/. Existing
     * content is never removed; the incoming side is added, deduplicated
     * against what's here by exact ID and by `externalLinks` overlap
     * (owl:sameAs). Prototypes that merely share a NAME are deliberately kept
     * separate and reported for review rather than being merged on a guess.
     *
     * The live store is always the DESTINATION, and therefore the source of
     * truth for the one conflict that cannot be avoided (two prototypes sharing
     * an ID — a Map has one slot per key). Callers that want to merge into a
     * different universe switch to it first, so this always writes to a store
     * that is actually loaded.
     *
     * Session state (which graph is open, which tabs) is re-pinned to the live
     * store afterwards so a merge never relocates the user.
     *
     * History is cleared, exactly as it is on load: patches on the stack were
     * recorded against a state this merge has just changed underneath them.
     * That makes a merge NOT undoable in-app — callers must say so.
     *
     * @param {Object} incomingState - Deserialized store state to merge in.
     * @param {Object} [options]
     * @param {boolean} [options.foldSameAs=true] - Combine prototypes that share an externalLink.
     * @returns {Object|null} The merge report, or null if the merge could not run.
     */
    mergeUniverseState: (incomingState, options = {}) => {
      const { foldSameAs = true } = options;
      try {
        if (isReadOnlyUniverseOpen()) {
          console.warn('[graphStore] A read-only universe is open, refusing to merge');
          return null;
        }
        const currentState = api.getState();
        if (currentState._isLoadingUniverse) {
          console.warn('[graphStore] Load in progress, refusing to merge');
          return null;
        }
        if (!incomingState || !(incomingState.graphs instanceof Map)) {
          console.error('[graphStore] mergeUniverseState: incoming state is not deserialized');
          return null;
        }

        const { merged, report } = mergeUniverses(currentState, incomingState, { foldSameAs });

        // Open and expanded webs are unioned by the engine — which webs are open
        // is part of what a universe IS, not chrome to discard. What stays
        // strictly the live store's is where you are POINTED: a merge adds tabs,
        // it never moves you off the web you were working in.
        merged.activeGraphId = currentState.activeGraphId;
        merged.rightPanelTabs = currentState.rightPanelTabs;
        merged.activeDefinitionNodeId = currentState.activeDefinitionNodeId;

        sanitizeStoreStateReferences(merged);

        console.log('[graphStore] Merged universe:', {
          things: merged.nodePrototypes?.size || 0,
          webs: merged.graphs?.size || 0,
          connections: merged.edges?.size || 0,
          added: report.addedGraphIds.length + report.addedEdgeIds.length,
          deduped: report.dedupedIds.length,
          sameAs: report.mergedIds.length,
          closeMatches: report.closeMatchCandidates.length
        });

        useHistoryStore.getState().clearHistory();
        api.setChangeContext({ type: 'load' });

        set({
          ...merged,
          showConnectionNames: currentState.showConnectionNames, // Preserve local view preference
          isUniverseLoaded: true,
          isUniverseLoading: false,
          universeLoadingError: null,
        });

        return report;
      } catch (error) {
        console.error('[graphStore] Critical error in mergeUniverseState:', error);
        return null;
      }
    },

    /**
     * Sets the universe loading error message (shown in the loading UI).
     * Pass `null` to clear the error.
     * @param {string|null} error
     */
    setUniverseError: (error) => set({
      isUniverseLoaded: true, // Loading is complete, but with an error
      isUniverseLoading: false,
      universeLoadingError: error,
      hasUniverseFile: false
    }),

    // ─── ABSTRACTION CHAIN ────────────────────────────────────────────────────────

    /**
     * Inserts a node into an abstraction chain for a given dimension and direction.
     *
     * Abstraction chains represent the Is-a hierarchy (Tree of Porphyry). Each node
     * can have a chain in the specificity dimension. The new node is inserted relative
     * to `insertRelativeToNodeId` in the specified direction.
     *
     * @param {string} nodeId - Prototype ID that owns the chain.
     * @param {string} dimension - The abstraction dimension (e.g., 'specificity').
     * @param {'above'|'below'} direction - Insert above (more specific — a lower chain
     *   index, drawn higher in the carousel) or below (more general — a higher index).
     * @param {string} newNodeId - Prototype ID of the node to insert into the chain.
     * @param {string|null} insertRelativeToNodeId - Existing chain member to insert relative to.
     */
    addToAbstractionChain: (nodeId, dimension, direction, newNodeId, insertRelativeToNodeId) => ctxSet({ type: 'abstraction_add', nodeId, dimension, direction, newNodeId }, produce((draft) => {
      console.log(`[Store] addToAbstractionChain called with:`, {
        nodeId,
        dimension,
        direction,
        newNodeId,
        insertRelativeToNodeId
      });

      const node = draft.nodePrototypes.get(nodeId);
      if (!node) {
        console.error(`Node ${nodeId} not found`);
        return;
      }

      // Thing is the floor of every ladder. Adding below it — reachable by scrolling to
      // the Thing rung and hitting Add Below — would claim something more general than
      // the most general thing there is, and leave Thing stranded mid-chain.
      if (direction === 'below' && insertRelativeToNodeId === THING_PROTOTYPE_ID) {
        console.warn(`[Store] addToAbstractionChain: nothing is more general than "Thing"; refusing.`);
        return;
      }

      console.log(`[Store] Found chain owner node:`, {
        id: node.id,
        name: node.name,
        hasAbstractionChains: !!node.abstractionChains,
        existingChain: node.abstractionChains?.[dimension]
      });

      // Initialize abstraction chains if they don't exist
      if (!node.abstractionChains) {
        node.abstractionChains = {};
      }

      // Initialize this dimension if it doesn't exist. On the default axis that means
      // the seeded chain, not a bare [nodeId] — otherwise a legacy prototype that
      // predates seeding would permanently diverge from one created after it, losing
      // both its type rung and the Thing floor on its first hand-added level.
      // On the default axis, start from the ladder the carousel is showing — the one
      // the linked types make — so the edit can anchor on any rung of it.
      materializeTypeLadder(draft, node, dimension);
      if (!node.abstractionChains[dimension]) {
        node.abstractionChains[dimension] =
          (dimension === DEFAULT_ABSTRACTION_DIMENSION && seededChainFor(nodeId, node.typeNodeId))
          || [nodeId];
      }

      const chain = node.abstractionChains[dimension];

      // Prevent duplicate entries of the node being added
      if (chain.includes(newNodeId)) {
        console.log(`[Store] Skipping addToAbstractionChain: ${newNodeId} already in ${dimension} chain for ${nodeId}`);
      } else {

        // If insertRelativeToNodeId is provided, insert relative to that node
        if (insertRelativeToNodeId && insertRelativeToNodeId !== nodeId) {
          const relativeIndex = chain.indexOf(insertRelativeToNodeId);
          if (relativeIndex !== -1) {
            if (direction === 'above') {
              // More specific - insert before the relative node
              chain.splice(relativeIndex, 0, newNodeId);
            } else {
              // More general - insert after the relative node
              chain.splice(relativeIndex + 1, 0, newNodeId);
            }
            console.log(`Added ${newNodeId} ${direction} ${insertRelativeToNodeId} in ${dimension} dimension. Chain:`, chain);
            return;
          } else {
            // The anchor belongs to a DIFFERENT chain than the one being written to,
            // which means the caller resolved the wrong owner. This used to splice both
            // the anchor and the new node in here, which quietly dragged a rung out of
            // the ladder it belonged to and founded a second chain over the same nodes —
            // after which the carousel showed a different ladder depending on which node
            // you opened it from. Refusing is the safe answer: resolveChain in
            // abstractionSpec.js is what callers should be using to pick the owner.
            console.warn(
              `[Store] addToAbstractionChain: ${insertRelativeToNodeId} is not in ${nodeId}'s `
              + `"${dimension}" chain — refusing to insert ${newNodeId}. Resolve the chain `
              + `owner with resolveChain() before calling.`
            );
            return;
          }
        }

        // Fallback: insert relative to the chain owner (original behavior)
        const currentIndex = chain.indexOf(nodeId);

        if (currentIndex === -1) {
          // Node not in chain, add it first
          chain.push(nodeId);
        }

        // Add new node in the right position relative to chain owner
        const updatedCurrentIndex = chain.indexOf(nodeId);
        if (direction === 'above') {
          // More specific - insert before the chain owner
          chain.splice(updatedCurrentIndex, 0, newNodeId);
        } else {
          // More general - insert after the chain owner
          chain.splice(updatedCurrentIndex + 1, 0, newNodeId);
        }

        console.log(`Added ${newNodeId} ${direction} ${nodeId} in ${dimension} dimension. Chain:`, chain);
      }
    })),

    /**
     * Removes a node from an abstraction chain.
     * @param {string} nodeId - Prototype ID that owns the chain.
     * @param {string} dimension - The abstraction dimension.
     * @param {string} nodeToRemove - Prototype ID of the node to remove from the chain.
     */
    removeFromAbstractionChain: (nodeId, dimension, nodeToRemove) => ctxSet({ type: 'abstraction_remove', nodeId, dimension, nodeToRemove }, produce((draft) => {
      const node = draft.nodePrototypes.get(nodeId);
      if (!node) return;
      // A rung the carousel shows only through linked types has to be written down
      // before it can be taken out.
      const stored = node.abstractionChains?.[dimension];
      if (!stored?.includes(nodeToRemove)) materializeTypeLadder(draft, node, dimension);
      if (!node.abstractionChains?.[dimension]) return;

      const chain = node.abstractionChains[dimension];
      const index = chain.indexOf(nodeToRemove);
      if (index > -1) {
        chain.splice(index, 1);
        console.log(`Removed ${nodeToRemove} from ${nodeId}'s ${dimension} chain`);
      }
    })),

    /**
     * Replaces one node with another in all abstraction chains.
     * Used when renaming/retyping a node that participates in chains.
     *
     * @param {string} currentNodeId - Prototype ID to replace.
     * @param {string} newNodeId - Prototype ID to substitute in.
     */
    swapNodeInChain: (currentNodeId, newNodeId) => set(produce((draft) => {
      // This will be used by the swap button in the carousel
      // For now, just log the action - the actual swap will happen in the UI layer
      console.log(`Swapping ${currentNodeId} with ${newNodeId}`);
    })),

    /** Resets all store state to the empty default. Used to start a new universe. */
    clearUniverse: () => {
      useHistoryStore.getState().clearHistory();
      api.setChangeContext({ type: 'clear-universe' });
      return set(() => ({
      graphs: new Map(),
      graphViews: new Map(),
      nodePrototypes: new Map(),
      edges: new Map(),
      edgePrototypes: defaultEdgePrototypes(),
      pendingDeletions: new Map(),
      gracePeriodMs: 5 * 60 * 1000, // Reset to default
      openGraphIds: [],
      activeGraphId: null,
      activeDefinitionNodeId: null,
      rightPanelTabs: [{ type: 'home', isActive: true }],
      expandedGraphIds: new Set(),
      savedNodeIds: new Set(),
      savedGraphIds: new Set(),
      // Keyed by prototype id, so it means nothing once the prototypes are gone.
      mergeDismissals: {},
      syncedDocumentIds: null,
      // Another universe from here on: its own id, and no Thing until it has a web.
      universeId: mintUniverseId(),
      universeThingId: null,
      universeDerivedFrom: null,
        isUniverseLoaded: false,
        isUniverseLoading: false,
        universeLoadingError: null,
        hasUniverseFile: false,
      }));
    },

    /** Marks the universe as connected to a file (hasUniverseFile). @param {boolean} [hasFile=true] */
    setUniverseConnected: (hasFile = true) => set(state => ({
      ...state,
      hasUniverseFile: hasFile
    })),

    /** Marks the universe load as complete. @param {boolean} [loaded=true] @param {boolean} [hasFile=true] */
    setUniverseLoaded: (loaded = true, hasFile = true) => set(state => ({
      ...state,
      isUniverseLoaded: loaded,
      isUniverseLoading: false,
      hasUniverseFile: hasFile,
      universeLoadingError: null
    })),

    /** Sets the storage mode. @param {'local'|'git'|'hybrid'} mode */
    setStorageMode: (mode) => set(state => ({
      ...state,
      storageMode: mode
    })),
    /** Merges partial Git settings into the gitSettings object. @param {Object} settings */
    updateGitSettings: (settings) => set(state => ({
      ...state,
      gitSettings: { ...state.gitSettings, ...settings }
    })),

    /** Persists pan/zoom viewport state for a graph. @param {string} graphId @param {{x: number, y: number}} panOffset @param {number} zoomLevel */
    updateGraphView: (graphId, panOffset, zoomLevel) => {
      // #region agent log
      debugLogSync('graphStore.js:updateGraphView', 'updateGraphView called', { graphId, zoomLevel: zoomLevel?.toFixed?.(3) }, 'debug-session', 'C');
      // #endregion
      api.setChangeContext({ type: 'viewport', target: 'graph' });
      // Writes the viewport slice, NOT the graph — see graphViews in the initial
      // state. Touching draft.graphs here would replace the graphs Map and
      // re-render the whole canvas for a camera position nothing reactive reads.
      set(produce((draft) => {
        if (!draft.graphs.has(graphId)) return;
        if (!draft.graphViews) draft.graphViews = new Map();
        draft.graphViews.set(graphId, { panOffset, zoomLevel });
      }));
    },

    /** Sets the active Git remote connection configuration. @param {Object} connectionConfig */
    setGitConnection: (connectionConfig) => {
      set(produce((draft) => {
        draft.gitConnection = connectionConfig;
        // Persist to localStorage
        localStorage.setItem('redstring_git_connection', JSON.stringify(connectionConfig));
      }));
    },

    /** Clears the Git remote connection and removes it from localStorage. */
    clearGitConnection: () => {
      set(produce((draft) => {
        draft.gitConnection = null;
        draft.gitSyncEngine = null;
        // Clear from localStorage
        localStorage.removeItem('redstring_git_connection');
      }));
    },

    /** Sets the live GitSyncEngine instance (called by UniverseManager). @param {Object} syncEngine */
    setGitSyncEngine: (syncEngine) => {
      set(produce((draft) => {
        draft.gitSyncEngine = syncEngine;
      }));
    },

    /** Sets whether 'local' or 'git' is the authoritative data source. @param {'local'|'git'} sourceOfTruth */
    setGitSourceOfTruth: (sourceOfTruth) => {
      set(produce((draft) => {
        draft.gitSourceOfTruth = sourceOfTruth;
        // Persist to localStorage
        localStorage.setItem('redstring_git_source_of_truth', sourceOfTruth);
      }));
    },

    // ─── DELETION ─────────────────────────────────────────────────────────────────

    /**
     * Permanently deletes a node prototype and all of its associated data.
     *
     * Also deletes any graphs that list this prototype as their sole defining node,
     * removes all instances of this prototype from all graphs, removes connected edges,
     * removes the prototype from saved/panel state, and closes any open tabs.
     * Cannot delete the base `base-thing-prototype` or `base-connection-prototype`.
     *
     * @param {string} prototypeId - ID of the prototype to delete.
     */
    // Name is snapshotted into the context because generateDescription runs
    // AFTER the mutation — by then the prototype is gone and the entry would
    // read "Deleted type" with no indication of which one.
    deleteNodePrototype: (prototypeId) => ctxSet(
      { type: 'prototype_delete', prototypeId, prototypeName: get().nodePrototypes.get(prototypeId)?.name },
      produce((draft) => {
      console.log(`[Store deleteNodePrototype] Deleting prototype: ${prototypeId}`);

      // Check if this is the base "Thing" or "Connection" type - prevent deletion
      if (prototypeId === 'base-thing-prototype') {
        console.warn(`[Store deleteNodePrototype] Cannot delete base "Thing" type.`);
        return;
      }
      if (prototypeId === 'base-connection-prototype') {
        console.warn(`[Store deleteNodePrototype] Cannot delete base "Connection" type.`);
        return;
      }

      const prototype = draft.nodePrototypes.get(prototypeId);
      if (!prototype) {
        console.warn(`[Store deleteNodePrototype] Prototype ${prototypeId} not found.`);
        return;
      }

      // Find and clean up graphs that reference this prototype as their defining node
      const graphsToDelete = [];
      draft.graphs.forEach((graph, graphId) => {
        if (graph.definingNodeIds?.includes(prototypeId)) {
          graphsToDelete.push(graphId);
          console.log(`[Store deleteNodePrototype] Marking orphaned graph for deletion: ${graphId}`);
        }
      });

      // Delete orphaned graphs (this will also clean up their instances and edges)
      graphsToDelete.forEach(graphId => {
        const graph = draft.graphs.get(graphId);
        if (graph) {
          // Remove from open graphs
          draft.openGraphIds = draft.openGraphIds.filter(id => id !== graphId);

          // Remove from expanded graphs
          draft.expandedGraphIds.delete(graphId);

          // Clear active graph if it was this one
          if (draft.activeGraphId === graphId) {
            draft.activeGraphId = draft.openGraphIds.length > 0 ? draft.openGraphIds[0] : null;
          }

          // Remove from right panel tabs if open
          draft.rightPanelTabs = draft.rightPanelTabs.filter(tab =>
            tab.type !== 'graph' || tab.graphId !== graphId
          );

          // Delete all edges in this graph
          if (graph.edgeIds) {
            graph.edgeIds.forEach(edgeId => {
              draft.edges.delete(edgeId);
            });
          }

          // Delete the graph
          draft.graphs.delete(graphId);
          console.log(`[Store deleteNodePrototype] Deleted orphaned graph: ${graphId}`);
        }
      });

      // Remove from saved nodes if it's saved
      draft.savedNodeIds.delete(prototypeId);

      // Remove from right panel tabs if open
      draft.rightPanelTabs = draft.rightPanelTabs.filter(tab => tab.type !== 'node' || tab.nodeId !== prototypeId);

      // Clear active definition node if it was this one
      if (draft.activeDefinitionNodeId === prototypeId) {
        draft.activeDefinitionNodeId = null;
      }

      // Drop the dead id out of every chain and untype anything it typed.
      //
      // A chain member that no longer exists is skipped when the carousel draws, but
      // levels are computed from the RAW array index — so a dangling id leaves a hole
      // the physics can still snap to: an empty slot the ladder scrolls through. Types
      // are a routine thing to delete, and every node typed by one carries it as a rung,
      // so without this a single deletion puts that hole in many carousels at once.
      for (const proto of draft.nodePrototypes.values()) {
        if (proto.id === prototypeId) continue;
        if (proto.typeNodeId === prototypeId) proto.typeNodeId = THING_PROTOTYPE_ID;
        const chains = proto.abstractionChains;
        if (!chains) continue;
        for (const dimension of Object.keys(chains)) {
          const chain = chains[dimension];
          if (!Array.isArray(chain) || !chain.includes(prototypeId)) continue;
          chains[dimension] = chain.filter((id) => id !== prototypeId);
        }
      }

      // Delete the prototype
      draft.nodePrototypes.delete(prototypeId);

      console.log(`[Store deleteNodePrototype] Successfully deleted prototype: ${prototypeId} and ${graphsToDelete.length} orphaned graphs`);
    })),

    /**
     * Permanently deletes a graph and all of its associated data.
     *
     * Removes all instances in the graph, all edges, closes the tab, and clears
     * any active-graph references. Also removes the graph ID from its defining
     * prototypes' `definitionGraphIds` lists.
     *
     * @param {string} graphId - ID of the graph to delete.
     */
    deleteGraph: (graphId) => ctxSet(
      { type: 'graph_delete', graphId, graphName: get().graphs.get(graphId)?.name },
      produce((draft) => {
      console.log(`[Store deleteGraph] Deleting graph: ${graphId}`);

      const graph = draft.graphs.get(graphId);
      if (!graph) {
        console.warn(`[Store deleteGraph] Graph ${graphId} not found.`);
        return;
      }

      // Remove from open graphs
      draft.openGraphIds = draft.openGraphIds.filter(id => id !== graphId);

      // Remove from expanded graphs
      draft.expandedGraphIds.delete(graphId);

      // Clear active graph if it was this one
      if (draft.activeGraphId === graphId) {
        draft.activeGraphId = draft.openGraphIds.length > 0 ? draft.openGraphIds[0] : null;
      }

      // Clear active definition node if it was defined by this graph
      if (draft.activeDefinitionNodeId && graph.definingNodeIds?.includes(draft.activeDefinitionNodeId)) {
        draft.activeDefinitionNodeId = null;
      }

      // Remove from right panel tabs if open
      draft.rightPanelTabs = draft.rightPanelTabs.filter(tab =>
        tab.type !== 'graph' || tab.graphId !== graphId
      );

      // Delete all edges in this graph
      if (graph.edgeIds) {
        graph.edgeIds.forEach(edgeId => {
          draft.edges.delete(edgeId);
        });
      }

      // Delete the graph (this will also delete all instances)
      draft.graphs.delete(graphId);

      console.log(`[Store deleteGraph] Successfully deleted graph: ${graphId}`);
    })),

    /**
     * Removes graphs that are no longer referenced by any prototype's `definitionGraphIds`.
     * Also deletes all edges belonging to each orphaned graph.
     */
    cleanupOrphanedGraphs: () => ctxSet('orphan_cleanup', produce((draft) => {
      vlog('[Store cleanupOrphanedGraphs] Starting cleanup...');

      const orphanedGraphs = [];
      draft.graphs.forEach((graph, graphId) => {
        if (graph.definingNodeIds) {
          const hasOrphanedReferences = graph.definingNodeIds.some(nodeId =>
            !draft.nodePrototypes.has(nodeId)
          );

          if (hasOrphanedReferences) {
            orphanedGraphs.push(graphId);
            vlog(`[Store cleanupOrphanedGraphs] Found orphaned graph: ${graphId}`);
          }
        }
      });

      // Delete orphaned graphs
      orphanedGraphs.forEach(graphId => {
        const graph = draft.graphs.get(graphId);
        if (graph) {
          // Remove from open graphs
          draft.openGraphIds = draft.openGraphIds.filter(id => id !== graphId);

          // Remove from expanded graphs
          draft.expandedGraphIds.delete(graphId);

          // Clear active graph if it was this one
          if (draft.activeGraphId === graphId) {
            draft.activeGraphId = draft.openGraphIds.length > 0 ? draft.openGraphIds[0] : null;
          }

          // Remove from right panel tabs if open
          draft.rightPanelTabs = draft.rightPanelTabs.filter(tab =>
            tab.type !== 'graph' || tab.graphId !== graphId
          );

          // Delete all edges in this graph
          if (graph.edgeIds) {
            graph.edgeIds.forEach(edgeId => {
              draft.edges.delete(edgeId);
            });
          }

          // Delete the graph
          draft.graphs.delete(graphId);
          vlog(`[Store cleanupOrphanedGraphs] Deleted orphaned graph: ${graphId}`);
        }
      });

      vlog(`[Store cleanupOrphanedGraphs] Cleanup complete. Deleted ${orphanedGraphs.length} orphaned graphs.`);
    })),

    // ─── HISTORY & UNDO/REDO ─────────────────────────────────────────────────────

    /**
     * Applies Immer patches to revert (undo) or reapply (redo) a state change.
     * Used by the history store's undo/redo system.
     *
     * Declares `type: 'undo'` for two reasons: it must never re-enter history,
     * and without an explicit type the write ran under whatever context had
     * leaked — so undoing a large change tripped the data-collapse tripwire and
     * SaveCoordinator's shrinkage guard, surfacing "Save blocked: data shrank
     * unexpectedly". To the user that reads as data loss.
     *
     * @param {import('immer').Patch[]} patches - Immer patches to apply.
     */
    applyPatches: (patches, options = {}) => {
      api.setChangeContext({ type: 'undo', ignore: true });
      return set((state) => applyHistoryPatches(state, patches, options));
    },

    /**
     * Closes any open history batch. Called before undo/redo so a coalesced edit
     * in progress (mid-rename, mid-colour-drag) is committed as its own entry
     * first — otherwise it would flush *after* the rewind, carrying inverse
     * patches generated against state that no longer exists, and its truncation
     * would clobber the redo just created.
     */
    flushHistory: () => { api.flushHistoryBatch?.(); },

    // ─── WIZARD / AGENT STATE ─────────────────────────────────────────────────────

    /**
     * Saves a wizard execution plan for a conversation/tab, persisting across LLM context clears.
     *
     * @param {string} conversationId - Conversation or tab ID.
     * @param {Object[]} plan - Array of plan step objects.
     * @param {string|null} graphId - Graph the plan is scoped to.
     */
    setWizardPlanForConversation: (conversationId, plan, graphId) => set((state) => ({
      wizardPlansByConversation: {
        ...state.wizardPlansByConversation,
        [conversationId]: { steps: plan, graphId: graphId || null }
      }
    })),
    /**
     * Removes the wizard plan for a conversation/tab.
     * @param {string} conversationId - Conversation or tab ID whose plan to clear.
     */
    clearWizardPlanForConversation: (conversationId) => set((state) => {
      // Bail out when there is nothing to clear. Rebuilding the map
      // unconditionally handed Zustand a fresh object on every call, so a
      // repeated clear (the same conversation finishing, a re-invoked caller)
      // notified every subscriber and re-hashed the whole state for a delete
      // that removed nothing — and any caller that ran during React's render
      // phase turned that into a render loop that could never settle, because
      // the snapshot changed on every attempt.
      if (!state.wizardPlansByConversation
        || !Object.prototype.hasOwnProperty.call(state.wizardPlansByConversation, conversationId)) {
        return {};
      }
      const next = { ...state.wizardPlansByConversation };
      delete next[conversationId];
      return { wizardPlansByConversation: next };
    }),
    /**
     * Stores the Goal Based mode goal for a conversation/tab so an open goal
     * carries into the next ask (and survives a reload, like plans).
     * @param {string} conversationId
     * @param {Object} goal - { goal, satisfiedWhen, failsIf, status, verdict }
     * @param {string|null} graphId - Graph the goal was declared against.
     */
    setWizardGoalForConversation: (conversationId, goal, graphId) => set((state) => ({
      wizardGoalsByConversation: {
        ...state.wizardGoalsByConversation,
        [conversationId]: { goal, graphId: graphId || null }
      }
    })),
    /**
     * Removes the Goal Based mode goal for a conversation/tab.
     * @param {string} conversationId
     */
    clearWizardGoalForConversation: (conversationId) => set((state) => {
      // Same bail-out as clearWizardPlanForConversation above.
      if (!state.wizardGoalsByConversation
        || !Object.prototype.hasOwnProperty.call(state.wizardGoalsByConversation, conversationId)) {
        return {};
      }
      const next = { ...state.wizardGoalsByConversation };
      delete next[conversationId];
      return { wizardGoalsByConversation: next };
    }),

    /**
     * Merges metadata into many prototypes at once (auto-enrichment).
     *
     * Exists because the caller previously used raw `useGraphStore.setState`,
     * which bypasses this middleware entirely — so the write produced no patches,
     * never notified SaveCoordinator, and skipped the data-collapse tripwire. It
     * only reached disk when some later unrelated edit happened to trigger a
     * save. That was a durability bug, not just a missing undo entry.
     *
     * @param {Array<{protoId: string, updates: Object}>} entries
     */
    applyPrototypeMetadataBatch: (entries) => {
      if (!Array.isArray(entries) || entries.length === 0) return;
      api.setChangeContext({ type: 'enrichment_bulk', count: entries.length });
      return set(produce((draft) => {
        for (const { protoId, updates } of entries) {
          const existing = draft.nodePrototypes.get(protoId);
          if (existing) Object.assign(existing, updates);
        }
      }));
    },

    /**
     * Reverts a specific wizard-authored action by applying its inverse Immer patches.
     * Records the revert itself as a history entry.
     *
     * @param {string} actionId - ID of the wizard action to revert (from historyStore).
     */
    revertWizardAction: (actionId) => {
      const historyStore = useHistoryStore.getState();
      const action = historyStore.history.find(h => h.actionId === actionId);

      if (!action || !action.inversePatches) {
        console.warn(`[GraphStore] Could not find wizard action ${actionId} to revert`);
        return;
      }

      console.log(`[GraphStore] Reverting Wizard Action: ${action.description}`);

      // Push a dedicated history event for reverting.
      // This must go through the shadowed `produce` (which feeds patchListener),
      // not immer's raw applyPatches — using the raw one meant no patches were
      // ever captured, so the revert was invisible to history and itself
      // un-undoable, despite the comment above claiming otherwise.
      api.setChangeContext({
        type: 'wizard_revert',
        target: 'graph',
        isWizard: true,
        actionId: `${actionId}_revert`,
        historyLabel: `Reverted: ${action.description}`
      });

      set(produce((draft) => {
        const reverted = applyPatches(draft, action.inversePatches);
        // applyPatches on a draft mutates in place and returns it; assigning the
        // recognised roots back keeps the draft the single source of patches.
        if (reverted !== draft) Object.assign(draft, reverted);
      }));
    },

  }; // End of returned state and actions object
})); // End of create function with middleware

// ─── SELECTORS ────────────────────────────────────────────────────────────────
// Selector factories for use with `useGraphStore(selector)`.

/** @param {string} id @returns {function(GraphState): GraphData|undefined} */
export const getGraphDataById = (id) => (state) => state.graphs.get(id);
/** @param {string} id @returns {function(GraphState): NodePrototype|undefined} */
export const getNodePrototypeById = (id) => (state) => state.nodePrototypes.get(id);
/** @param {string} id @returns {function(GraphState): EdgeData|undefined} */
export const getEdgeDataById = (id) => (state) => state.edges.get(id);

/** Returns the currently active graph's data. */
export const getActiveGraphData = (state) => state.graphs.get(state.activeGraphId);

/**
 * Returns all NodeInstance objects in a graph as an array.
 * @param {string} graphId
 * @returns {function(GraphState): NodeInstance[]}
 */
export const getInstancesForGraph = (graphId) => (state) => {
  const graph = state.graphs.get(graphId);
  if (!graph || !graph.instances) return [];
  return Array.from(graph.instances.values());
};

/**
 * Returns hydrated node objects combining instance position data with prototype metadata.
 * Used by NodeCanvas for rendering. Returns null entries for instances with missing prototypes.
 *
 * @param {string} graphId
 * @returns {function(GraphState): Array<{id: string, x: number, y: number, scale: number, name: string, color: string, ...}|null>}
 */
export const getHydratedNodesForGraph = (graphId) => (state) => {
  const graph = state.graphs.get(graphId);
  if (!graph || !graph.instances) return [];

  return Array.from(graph.instances.values()).map(instance => {
    const prototype = state.nodePrototypes.get(instance.prototypeId);
    if (!prototype) return null;
    return {
      ...prototype, // Spread prototype properties (name, color, etc.)
      ...instance, // Spread instance properties (id, x, y, scale), overwriting prototype id with instanceId
    };
  }).filter(Boolean); // Filter out any cases where prototype might be missing
};


// Returns EdgeData objects for a given graph ID
export const getEdgesForGraph = (graphId) => (state) => {
  const graph = state.graphs.get(graphId);
  if (!graph || !graph.edgeIds) return [];
  return graph.edgeIds.map(edgeId => state.edges.get(edgeId)).filter(Boolean);
};

// This selector is likely no longer needed or needs to be re-thought.
// It was for finding nodes within a definition graph based on a parent.
export const getNodesByParent = (parentId) => (state) => {
  const nodes = [];
  for (const nodeData of state.nodePrototypes.values()) {
    // This logic is probably incorrect with the new model.
    // if (nodeData.parentDefinitionNodeId === parentId) {
    //     nodes.push(nodeData);
    // }
  }
  return nodes;
};

// Returns the graph name (title)
export const getGraphTitleById = (graphId) => (state) => {
  const graphData = state.graphs.get(graphId);
  return graphData?.name || null; // Return name directly from data
};

export const getOpenGraphIds = (state) => state.openGraphIds;
export const getActiveGraphId = (state) => state.activeGraphId;

// Selector to check if a node is bookmarked
export const isNodeSaved = (nodeId) => (state) => state.savedNodeIds.has(nodeId);
export const isGraphSaved = (graphId) => (state) => state.savedGraphIds.has(graphId);
export const getNodeTypesInHierarchy = (nodeId) => (state) => {
  const types = [];
  let currentId = nodeId;
  const visited = new Set();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node = state.nodePrototypes.get(currentId);
    if (node) {
      types.push(node);
      currentId = node.typeNodeId;
    } else {
      break;
    }
  }

  return types;
};

// Export the store hook
export default useGraphStore;

// Which selected ids are node-group anchors, in the web as drawn (an open box's
// node is an anchor only in the view). See setGroupAnchorLookup.
setGroupAnchorLookup((ids) => {
  const state = useGraphStore.getState();
  const instances = projectGraphView(state, state.activeGraphId)?.instances;
  const anchors = new Map();
  if (!instances) return anchors;
  for (const id of ids) {
    const inst = instances.get(id);
    if (inst?.isGroupAnchor && inst.anchorForGroupId) anchors.set(id, inst.anchorForGroupId);
  }
  return anchors;
});

// ===========================================================================
// HMR state preservation
// ---------------------------------------------------------------------------
// In Vite dev (electron:dev / vite dev), editing this module triggers HMR.
// Without explicit handling, the new module instance starts with default
// empty state, and any subscribers from the old instance see the data
// disappear from under them — which can lead to the SaveCoordinator
// snapshotting an empty state and overwriting the user's file.
//
// We:
//   1) Cache the current state into `import.meta.hot.data` on dispose
//   2) Restore it into the freshly-created store on the next module init
//   3) Re-emit a `load` change context so the SaveCoordinator's data-loss
//      guard treats this as a real load and unblocks saves with a correct
//      baseline (instead of seeing default empty state)
// ===========================================================================
if (typeof import.meta !== 'undefined' && import.meta.hot) {
  try {
    const cached = import.meta.hot.data?.graphStoreState;
    if (cached) {
      try {
        useGraphStore.setState(cached, false);
        // Re-establish baseline in SaveCoordinator. We do this lazily so we
        // don't pull in SaveCoordinator at module top-level (it has its own
        // HMR concerns).
        Promise.resolve().then(async () => {
          try {
            const { saveCoordinator } = await import('../backend/sync/index.js');
            if (saveCoordinator?.onStateChange) {
              saveCoordinator.onStateChange(useGraphStore.getState(), { type: 'load' });
            }
          } catch (_) { /* best-effort */ }
        });
        console.log('[graphStore HMR] Restored prior state across hot reload');
      } catch (e) {
        console.warn('[graphStore HMR] Failed to restore state:', e);
      }
    }

    import.meta.hot.dispose((data) => {
      try {
        // Snapshot the current state so the next module instance can adopt it.
        // Maps and Sets serialize as references in the HMR data dict, which is
        // exactly what we need (in-memory transfer, no JSON round-trip).
        data.graphStoreState = useGraphStore.getState();
      } catch (e) {
        console.warn('[graphStore HMR] Failed to capture state before reload:', e);
      }
    });
  } catch (e) {
    console.warn('[graphStore HMR] HMR setup failed:', e);
  }
}

// Auto-save is now handled by the fileStorage module directly with enableAutoSave()
// This file has been refactored to use a prototype/instance model.
// - The global `nodes` map is now `nodePrototypes`.
// - `Graph` objects contain an `instances` map instead of `nodeIds`.
// - Actions now operate on `nodePrototypes` and `instances` separately.
// - Edges connect `instanceId`s.
// - Selectors have been updated to provide data in the new format.

// Auto-save is now handled by the fileStorage module directly with enableAutoSave() 
