import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, act } from '@testing-library/react';

vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    return { font: '', measureText: (text) => ({ width: text.length * 8 }) };
  };
});
vi.mock('../../../src/components/shared/appDialogs.js', () => ({ showNotice: vi.fn() }));
import useGraphStore from '../../../src/store/graphStore.js';
import useHistoryStore from '../../../src/store/historyStore.js';
import { getNodeDimensions } from '../../../src/utils.js';
import NodeView from '../../../src/components/canvas/formats/views/NodeView.jsx';
import ViewPickerHost from '../../../src/components/canvas/formats/views/ViewPickerHost.jsx';
import { openViewPicker, useViewPickerStore, pickerChoices } from '../../../src/components/canvas/formats/views/viewPicker.js';
import { listRowsOf } from '../../../src/components/canvas/formats/views/listRows.js';
import { showNotice } from '../../../src/components/shared/appDialogs.js';
import { cellUniverse } from './viewsTestWeb.js';

const st = () => useGraphStore.getState();
const names = () => listRowsOf(st(), 'cell').rows.map((r) => `${'  '.repeat(r.depth)}${r.name}`);

function draw(view, more = {}, props = {}) {
  const node = { id: 'cell-1', prototypeId: 'cell', name: 'Cell', color: '#8B0000', x: 10, y: 20, view, ...more };
  const dims = getNodeDimensions(node, false, null);
  const handlers = { onMouseDown: vi.fn(), onPointerDown: vi.fn() };
  const utils = render(
    <svg>
      <NodeView
        node={node}
        view={view}
        layout={dims.viewLayout}
        currentWidth={dims.currentWidth}
        currentHeight={dims.currentHeight}
        isSelected={false}
        isDragging={false}
        editable={false}
        graphId="main"
        {...handlers}
        {...props}
      />
    </svg>,
  );
  return { ...utils, handlers, dims };
}

describe('views on the canvas', () => {
  beforeEach(() => {
    vi.useRealTimers();
    useHistoryStore.setState({ history: [], currentIndex: -1 });
    useGraphStore.setState(cellUniverse());
  });
  afterEach(() => { cleanup(); useViewPickerStore.setState({ request: null }); });

  it('Text shows the bio under the name, in the box the canvas sizes', () => {
    const { container, dims } = draw('text', { description: 'The basic unit of life.' });
    const g = container.querySelector('g.node');
    expect(g.getAttribute('data-instance-id')).toBe('cell-1');
    expect(g.getAttribute('data-node-view')).toBe('text');
    expect(container.textContent).toContain('Cell');
    expect(container.textContent).toContain('The basic unit of life.');
    expect(Number(container.querySelector('rect.node-background').getAttribute('width'))).toBeCloseTo(dims.currentWidth - 12);
  });

  it('Text with no bio says so', () => {
    const { container } = draw('text');
    expect(container.textContent).toContain('No bio yet');
  });

  it('Image draws the image large, and a placeholder when there is none', () => {
    const { container } = draw('image', { thumbnailSrc: 'data:image/png;base64,AAAA', imageAspectRatio: 0.75 });
    const img = container.querySelector('image');
    expect(img).not.toBeNull();
    expect(Number(img.getAttribute('width'))).toBeGreaterThan(700);
    cleanup();
    const empty = draw('image');
    expect(empty.container.querySelector('image')).toBeNull();
    expect(empty.container.textContent).toContain('Cell');
  });

  it('takes the canvas\'s input like a node', () => {
    const { container, handlers } = draw('text');
    fireEvent.mouseDown(container.querySelector('g.node'));
    fireEvent.pointerDown(container.querySelector('g.node'));
    expect(handlers.onMouseDown).toHaveBeenCalled();
    expect(handlers.onPointerDown).toHaveBeenCalled();
  });

  it('List shows the web as an outline to scan', () => {
    const { container } = draw('list');
    const rows = [...container.querySelectorAll('.node-view-row-text')].map((el) => el.textContent);
    expect(rows).toEqual(['Membrane', 'Nucleus', 'DNA', 'Ribosome', '+ Add a line']);
    expect(container.querySelector('input')).toBeNull();
  });

  it('List lines are bars shaped like small nodes, in each Thing\'s color, with no bullets', () => {
    useGraphStore.setState((state) => ({
      nodePrototypes: new Map(state.nodePrototypes).set('membrane', { ...state.nodePrototypes.get('membrane'), color: '#f2e6a0' }),
    }));
    const { container, dims } = draw('list');
    const layout = dims.viewLayout;
    const bars = [...container.querySelectorAll('.node-view-bar')];
    // Four Things and the quieter bar that adds one.
    expect(bars).toHaveLength(5);
    expect(bars[4].classList.contains('node-view-bar-quiet')).toBe(true);
    // A node's rounding for the bar's height (NODE_CORNER_RADIUS over NODE_HEIGHT).
    expect(layout.barRadius / layout.barH).toBeCloseTo(40 / 100);
    expect(parseFloat(bars[0].style.borderRadius)).toBeCloseTo(layout.barRadius);
    expect(parseFloat(bars[0].style.height)).toBeCloseTo(layout.barH);
    // Membrane is light, so its name is dark; Nucleus is dark red, so its name is light.
    const membrane = bars[0];
    const nucleus = bars[1];
    expect(membrane.style.background).toMatch(/rgb\(242, 230, 160\)|#f2e6a0/i);
    expect(membrane.style.color).not.toBe(nucleus.style.color);
    // Nested lines sit in from the left; the bar and its gap fill the row exactly.
    const rows = [...container.querySelectorAll('.node-view-row')];
    expect(parseFloat(rows[2].style.paddingLeft)).toBeCloseTo(layout.indent);
    expect(layout.barH + layout.barGap).toBeCloseTo(layout.rowLH);
    // No round markers left anywhere.
    expect(container.querySelector('[style*="50%"]')).toBeNull();
  });

  it('List, selected, is written in: a new line adds a Thing, Tab moves a line under the one above', () => {
    const { container, handlers } = draw('list', {}, { editable: true, isSelected: true });
    const add = container.querySelector('input[data-row-key="draft"]');
    // Typing doesn't press the node.
    fireEvent.mouseDown(add);
    expect(handlers.onMouseDown).not.toHaveBeenCalled();
    fireEvent.change(add, { target: { value: 'Golgi' } });
    fireEvent.keyDown(add, { key: 'Enter' });
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome', 'Golgi']);

    const ribosome = container.querySelector('input[aria-label="Line: Ribosome"]');
    fireEvent.keyDown(ribosome, { key: 'Tab' });
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', '  Ribosome', 'Golgi']);

    const moved = container.querySelector('input[aria-label="Line: Ribosome"]');
    fireEvent.keyDown(moved, { key: 'Tab', shiftKey: true });
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome', 'Golgi']);

    const membrane = container.querySelector('input[aria-label="Line: Membrane"]');
    fireEvent.change(membrane, { target: { value: 'Cell Membrane' } });
    fireEvent.blur(membrane);
    expect(st().nodePrototypes.get('membrane').name).toBe('Cell Membrane');
  });

  it('a line with connections says why it stays', () => {
    useGraphStore.setState({ edges: new Map([['e1', { id: 'e1', sourceId: 'rib-1', destinationId: 'mem-1' }]]) });
    const { container } = draw('list', {}, { editable: true });
    fireEvent.keyDown(container.querySelector('input[aria-label="Line: Ribosome"]'), { key: 'Tab' });
    expect(showNotice).toHaveBeenCalled();
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome']);
  });

  it('the view picker switches a node\'s view, and offers Formula only for something new', () => {
    expect(pickerChoices({ mode: 'node' })).toEqual(['thing', 'text', 'image', 'list']);
    expect(pickerChoices({ mode: 'new' })).toContain('formula');
    const { getByText, queryByRole } = render(<ViewPickerHost />);
    act(() => openViewPicker({ mode: 'node', graphId: 'main', instanceId: 'cell-1', at: { x: 100, y: 100 } }));
    expect(getByText('Thing').closest('button').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(getByText('List'));
    expect(st().graphs.get('main').instances.get('cell-1').view).toBe('list');
    expect(queryByRole('dialog')).toBeNull();

    const onPick = vi.fn();
    act(() => openViewPicker({ mode: 'new', at: { x: 0, y: 0 }, onPick }));
    fireEvent.click(getByText('Formula'));
    expect(onPick).toHaveBeenCalledWith('formula');
  });
});
