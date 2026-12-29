import React from 'react';
import { render, act, cleanup, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';

// ---------------------------------------------------------------------------
// Culling has to be OFF before NodeCanvas.jsx is evaluated: ENABLE_CULLING is a
// module-level constant that reads localStorage once at import time. With it
// off, runCulling's disabled branch marks every node and edge visible, which
// makes this test independent of the 100k x 100k canvas geometry and of jsdom's
// fabricated getBoundingClientRect. vi.hoisted runs before the imports below.
// ---------------------------------------------------------------------------
vi.hoisted(() => {
  try { globalThis.localStorage?.setItem('redstring_disable_culling', 'true'); } catch { /* ignore */ }
});

// WorkspaceService.initialize() runs on mount and, on the NEEDS_ONBOARDING
// branch, calls setUniverseLoaded(true, false) — which sets hasUniverseFile
// false and knocks the render back to the loading screen. A status matching no
// branch keeps the effect inert.
// Plain functions, not vi.fn().mockResolvedValue(...): afterEach's
// restoreAllMocks() strips mock implementations, which would make initialize()
// return undefined on every test after the first.
vi.mock('./services/WorkspaceService.js', () => {
  const stub = {
    initialize: async () => ({ status: 'NOOP' }),
    getFolderHandle: () => null,
  };
  return { default: stub, workspaceService: stub };
});

vi.mock('./useCanvasWorker.js', () => ({
  useCanvasWorker: () => ({
    calculatePan: vi.fn(),
    calculateNodePositions: vi.fn(),
    calculateZoom: vi.fn(),
    calculateSelection: vi.fn(),
  }),
}));

import NodeCanvas from './NodeCanvas.jsx';
import { addListLine } from './components/canvas/formats/views/listEdits.js';
import useGraphStore from './store/graphStore.js';

// --- hand-driven rAF -------------------------------------------------------
// A queue, not a synchronous recursive stub: NodeCanvas runs lerp/momentum
// loops that re-schedule themselves, and cb(0)-style rAF spins forever on them.
let rafQueue = [];
let now = 0;
const flushFrames = (count, stepMs = 16) => {
  for (let i = 0; i < count; i++) {
    const due = rafQueue;
    rafQueue = [];
    now += stepMs;
    act(() => { due.forEach((cb) => cb(now)); });
  }
};

// jsdom has no 2D context and the text measurement layer wants one.
const stubCanvas2D = () => {
  HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    let font = '';
    return {
      get font() { return font; },
      set font(v) { font = v; },
      measureText: (text) => {
        const size = Number((font.match(/(\d+(?:\.\d+)?)px/) || [])[1]) || 16;
        return {
          width: text.length * size * 0.55,
          actualBoundingBoxAscent: size * 0.8,
          actualBoundingBoxDescent: size * 0.2,
        };
      },
    };
  };
};

const identityMatrix = () => ({
  a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
  inverse() { return identityMatrix(); },
  multiply() { return identityMatrix(); },
});

const makeGraph = (id, overrides = {}) => ({
  id,
  name: `Graph ${id}`,
  description: '',
  instances: new Map(),
  edgeIds: [],
  groups: new Map(),
  definingNodeIds: [],
  ...overrides,
});

const makePrototype = (id, name, overrides = {}) => ({
  id,
  name,
  description: '',
  color: '#8B0000',
  typeNodeId: 'base-thing-prototype',
  definitionGraphIds: [],
  ...overrides,
});

/**
 * Minimum store state to clear all four render gates in NodeCanvas and land on
 * <svg class="canvas">: the universe flags, an active graph, and the Set-valued
 * keys the render path indexes into.
 */
const seedStore = () => {
  useGraphStore.setState({
    graphs: new Map([
      ['g1', makeGraph('g1')],
      ['cell-web', makeGraph('cell-web', { definingNodeIds: ['p1'] })],
    ]),
    nodePrototypes: new Map([
      ['p1', makePrototype('p1', 'Cell', { definitionGraphIds: ['cell-web'] })],
      ['p2', makePrototype('p2', 'Nucleus', { description: 'Holds the DNA.' })],
      ['p3', makePrototype('p3', 'Membrane')],
    ]),
    edges: new Map(),
    openGraphIds: ['g1'],
    activeGraphId: 'g1',
    activeDefinitionNodeId: null,
    rightPanelTabs: [{ type: 'home', isActive: true }],
    expandedGraphIds: new Set(),
    savedNodeIds: new Set(),
    savedGraphIds: new Set(),
    typeListMode: 'closed',
    isUniverseLoaded: true,
    isUniverseLoading: false,
    universeLoadingError: null,
    hasUniverseFile: true,
    showConnectionNames: true,
  }, false, 'views_test_seed');

  const st = useGraphStore.getState();
  st.addNodeInstance('g1', 'p1', { x: 0, y: 0 }, 'i1');
  st.addNodeInstance('g1', 'p2', { x: 1200, y: 0 }, 'i2');
  st.addNodeInstance('cell-web', 'p2', { x: 0, y: 0 }, 'c1');
  st.addNodeInstance('cell-web', 'p3', { x: 0, y: 200 }, 'c2');
  st.updateNodeInstance('g1', 'i1', (i) => { i.view = 'list'; });
  st.updateNodeInstance('g1', 'i2', (i) => { i.view = 'text'; });
  st.addEdge('g1', { id: 'e1', sourceId: 'i1', destinationId: 'i2' });
};

const renderCanvas = () => render(
  <DndProvider backend={HTML5Backend}>
    <NodeCanvas />
  </DndProvider>
);

beforeEach(() => {
  rafQueue = [];
  now = 0;
  stubCanvas2D();

  // The current failure in the legacy NodeCanvas.test.jsx: LeftAIView scrolls a
  // ref into view in a passive effect and jsdom has no such method.
  Element.prototype.scrollIntoView = vi.fn();

  vi.stubGlobal('requestAnimationFrame', (cb) => { rafQueue.push(cb); return rafQueue.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', vi.fn(() => ({
    observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn(),
  })));
  // Panel sections render lazily behind an IntersectionObserver. Report every
  // observed element as visible so the panel tree mounts fully rather than
  // leaving placeholders that could mask a regression.
  // The AI panel opens an SSE channel on mount. jsdom has no EventSource, and
  // the failure is caught and logged — stub it to keep the output readable.
  vi.stubGlobal('EventSource', vi.fn(function ES() {
    this.close = vi.fn();
    this.addEventListener = vi.fn();
    this.removeEventListener = vi.fn();
  }));
  vi.stubGlobal('IntersectionObserver', vi.fn(function IO(cb) {
    this.observe = (el) => cb([{ isIntersecting: true, target: el }], this);
    this.unobserve = vi.fn();
    this.disconnect = vi.fn();
    this.takeRecords = () => [];
  }));

  SVGElement.prototype.getBBox = vi.fn(() => ({ x: 0, y: 0, width: 100, height: 50 }));
  SVGElement.prototype.getScreenCTM = vi.fn(() => identityMatrix());
  SVGSVGElement.prototype.createSVGPoint = vi.fn(() => ({
    x: 0, y: 0, matrixTransform() { return { x: this.x, y: this.y }; },
  }));
  Element.prototype.getBoundingClientRect = vi.fn(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 1000, bottom: 800, width: 1000, height: 800,
    toJSON() { return this; },
  }));

  seedStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Views (components/canvas/formats/views) inside the whole canvas: a node in a
// view is drawn by NodeView with the canvas's own node contract, and a List's
// box follows its web, which lives in another graph.
describe('NodeCanvas draws nodes in their views', () => {
  it('draws a List and a Text node as nodes, with what they show', async () => {
    renderCanvas();
    flushFrames(3);
    await waitFor(() => {
      expect(document.querySelectorAll('g.node')).toHaveLength(2);
    });
    const list = document.querySelector('[data-instance-id="i1"]');
    expect(list.getAttribute('data-node-view')).toBe('list');
    expect([...list.querySelectorAll('.node-view-row-text')].map((el) => el.textContent)).toEqual(['Nucleus', 'Membrane', '+ Add a line']);
    const text = document.querySelector('[data-instance-id="i2"]');
    expect(text.getAttribute('data-node-view')).toBe('text');
    expect(text.textContent).toContain('Holds the DNA.');
    // Connected like any node.
    expect(document.querySelector('[data-edge-id="e1"]')).toBeTruthy();
  });

  it('a List grows when its web gets a Thing, from anywhere', async () => {
    renderCanvas();
    flushFrames(3);
    await waitFor(() => {
      expect(document.querySelector('[data-instance-id="i1"] rect.node-background')).toBeTruthy();
    });
    const height = () => Number(document.querySelector('[data-instance-id="i1"] rect.node-background').getAttribute('height'));
    const before = height();
    act(() => { addListLine('p1', 'Ribosome'); });
    flushFrames(3);
    await waitFor(() => {
      expect(height()).toBeGreaterThan(before);
    });
    expect(document.querySelector('[data-instance-id="i1"]').textContent).toContain('Ribosome');
  });
});
