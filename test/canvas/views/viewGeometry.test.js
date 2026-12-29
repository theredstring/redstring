import { describe, it, expect, beforeEach, vi } from 'vitest';

// Text is measured on a 2D canvas, which jsdom lacks: every letter is 8px.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    return { font: '', measureText: (text) => ({ width: text.length * 8 }) };
  };
});
import useGraphStore from '../../../src/store/graphStore.js';
import { getNodeDimensions } from '../../../src/utils.js';
import { nodeViewOf } from '../../../src/components/canvas/formats/views/views.js';
import { viewDimensions } from '../../../src/components/canvas/formats/views/viewGeometry.js';
import { computeCanvasNodes, computeBaseDims } from '../../../src/components/canvas/data/canvasNodes.js';
import { cellUniverse } from './viewsTestWeb.js';

const ts = { fontSize: 1, lineSpacing: 1, nodeScale: 1 };
const node = (more = {}) => ({ id: 'cell-1', prototypeId: 'cell', name: 'Cell', x: 0, y: 0, ...more });

describe('a node in a view has the view\'s box everywhere', () => {
  beforeEach(() => useGraphStore.setState(cellUniverse()));

  it('is only drawn in a view when it is a plain node', () => {
    expect(nodeViewOf(node({ view: 'text' }))).toBe('text');
    expect(nodeViewOf(node({ view: 'nonsense' }))).toBeNull();
    expect(nodeViewOf(node({ view: 'list', isGroupAnchor: true }))).toBeNull();
    expect(nodeViewOf(node({ view: 'image', openDefinition: { index: 0 } }))).toBeNull();
  });

  it('getNodeDimensions gives the view\'s box, and a plain node\'s when previewing', () => {
    const plain = getNodeDimensions(node(), false, null);
    const text = getNodeDimensions(node({ view: 'text', description: 'A cell is the basic unit of life.' }), false, null);
    expect(text.viewLayout.view).toBe('text');
    expect(text.currentWidth).toBeGreaterThan(plain.currentWidth);
    expect(getNodeDimensions(node({ view: 'text' }), true, null).viewLayout).toBeUndefined();
  });

  it('Text grows with its bio, up to its cap', () => {
    const short = viewDimensions(node(), 'text', ts);
    const long = viewDimensions(node({ description: 'word '.repeat(120) }), 'text', ts);
    const huge = viewDimensions(node({ description: 'word '.repeat(2000) }), 'text', ts);
    expect(long.currentHeight).toBeGreaterThan(short.currentHeight);
    expect(huge.viewLayout.bodyLines).toBe(14);
  });

  it('Image is bigger than a plain image node, shaped by its image', () => {
    const plainImage = getNodeDimensions(node({ thumbnailSrc: 'data:image/png;base64,AA', imageAspectRatio: 1 }), false, null);
    const wide = viewDimensions(node({ thumbnailSrc: 'x', imageAspectRatio: 0.5 }), 'image', ts);
    const tall = viewDimensions(node({ thumbnailSrc: 'x', imageAspectRatio: 1.5 }), 'image', ts);
    expect(wide.currentWidth).toBeGreaterThan(plainImage.currentWidth);
    expect(tall.currentHeight).toBeGreaterThan(wide.currentHeight);
    expect(wide.viewLayout.imageH).toBeCloseTo(wide.viewLayout.imageW * 0.5);
  });

  it('List is as tall as its lines, read from its web when the node doesn\'t carry them', () => {
    const empty = viewDimensions(node(), 'list', ts, { rowCount: 0 });
    const four = viewDimensions(node(), 'list', ts, { rowCount: 4 });
    expect(four.currentHeight - empty.currentHeight).toBeCloseTo(4 * empty.viewLayout.rowLH);
    expect(getNodeDimensions(node({ view: 'list' }), false, null).currentHeight).toBeCloseTo(four.currentHeight);
  });

  it('scales with the node\'s own size', () => {
    const m = viewDimensions(node(), 'text', ts);
    const l = viewDimensions(node({ sizeMul: 1.5 }), 'text', ts);
    expect(l.currentWidth).toBeCloseTo(m.currentWidth * 1.5);
  });

  it('the canvas\'s nodes carry their list\'s length, and are made again when it changes', () => {
    const state = useGraphStore.getState();
    const instances = new Map([['cell-1', { id: 'cell-1', prototypeId: 'cell', x: 0, y: 0, view: 'list' }]]);
    const refs = { prevNodesRef: { current: new Map() }, prevNodesListRef: { current: [] } };
    const args = { failedImagesMap: {}, imageCacheMap: {}, loadingImagesMap: {}, instances, nodePrototypesMap: state.nodePrototypes, ...refs };
    const first = computeCanvasNodes(args);
    expect(first[0]).toMatchObject({ view: 'list', viewRowCount: 4 });
    expect(computeCanvasNodes(args)).toBe(first);
    // A line is added in the Cell's web.
    const cellWeb = state.graphs.get('cell-web');
    useGraphStore.setState({
      graphs: new Map(state.graphs).set('cell-web', { ...cellWeb, instances: new Map(cellWeb.instances).set('x-1', { id: 'x-1', prototypeId: 'membrane', x: 0, y: 900 }) }),
    });
    const second = computeCanvasNodes(args);
    expect(second[0].viewRowCount).toBe(5);
    const dims = computeBaseDims({ dimensionCacheRef: { current: new Map() }, nodes: second, textSettings: ts });
    const dimsBefore = computeBaseDims({ dimensionCacheRef: { current: new Map() }, nodes: first, textSettings: ts });
    expect(dims.get('cell-1').currentHeight).toBeGreaterThan(dimsBefore.get('cell-1').currentHeight);
  });
});
