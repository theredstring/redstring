import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../../src/utils.js', async (orig) => ({
  ...(await orig()),
  getNodeDimensions: () => ({ currentWidth: 120, currentHeight: 100 }),
}));
vi.mock('../../../src/components/shared/appDialogs.js', () => ({ showNotice: vi.fn() }));
import useGraphStore from '../../../src/store/graphStore.js';
import useHistoryStore from '../../../src/store/historyStore.js';
import { performUndo } from '../../../src/store/historyActions.js';
import { listRowsOf } from '../../../src/components/canvas/formats/views/listRows.js';
import {
  addListLine, renameListLine, removeListLine, reorderListLine, moveListLine,
  indentTarget, outdentTarget, draftIndex, nudgeDraft,
} from '../../../src/components/canvas/formats/views/listEdits.js';
import { cellUniverse } from './viewsTestWeb.js';

const st = () => useGraphStore.getState();
const rows = (id = 'cell') => listRowsOf(st(), id).rows;
const names = (id = 'cell') => rows(id).map((r) => `${'  '.repeat(r.depth)}${r.name}`);
const row = (name) => rows().find((r) => r.name === name);

describe('writing in the List view changes the web', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useHistoryStore.setState({ history: [], currentIndex: -1 });
    useGraphStore.setState(cellUniverse());
  });

  it('a new line is a new Thing in the web, where it was written, as one undo step', () => {
    const before = useHistoryStore.getState().history.length;
    const added = addListLine('cell', '  Golgi  ', 'nuc-1');
    expect(added).toMatchObject({ graphId: 'cell-web' });
    expect(st().nodePrototypes.get(added.prototypeId).name).toBe('Golgi');
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Golgi', 'Ribosome']);
    // Placed under what the web already holds, so the web reads like the list.
    const inst = st().graphs.get('cell-web').instances.get(added.instanceId);
    expect(inst.y).toBeGreaterThan(400);
    expect(useHistoryStore.getState().history.length).toBe(before + 1);
    expect(addListLine('cell', '   ')).toBeNull();
  });

  it('a Thing with no web gets one for its first line', () => {
    const added = addListLine('membrane', 'Lipid');
    const membrane = st().nodePrototypes.get('membrane');
    expect(membrane.definitionGraphIds).toEqual([added.graphId]);
    expect(names('membrane')).toEqual(['Lipid']);
    // The canvas stays where it was.
    expect(st().activeGraphId).toBe('main');
  });

  it('renames its Thing, and clearing a line takes it out of the web only', () => {
    expect(renameListLine('ribosome', 'Ribosomes')).toBe(true);
    expect(st().nodePrototypes.get('ribosome').name).toBe('Ribosomes');
    expect(renameListLine('ribosome', '')).toBe(false);
    removeListLine(row('Ribosomes'));
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA']);
    expect(st().nodePrototypes.has('ribosome')).toBe(true);
  });

  it('moves a line among its neighbours, and the order is saved on the web', () => {
    reorderListLine(row('Ribosome'), -1);
    expect(names()).toEqual(['Membrane', 'Ribosome', 'Nucleus', '  DNA']);
    expect(st().graphs.get('cell-web').listOrder).toEqual(['mem-1', 'rib-1', 'nuc-1']);
    expect(reorderListLine(row('Membrane'), -1)).toBe(false);
  });

  it('indenting puts a line in the web of the line above, outdenting brings it back after it', () => {
    const r = rows();
    const at = r.findIndex((x) => x.name === 'Ribosome');
    expect(indentTarget(r, at)).toEqual({ parentPrototypeId: 'nucleus', afterInstanceId: null });
    const moved = moveListLine(r[at], 'nucleus', null);
    expect(moved).toMatchObject({ moved: true, graphId: 'nuc-web' });
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', '  Ribosome']);
    expect(st().graphs.get('cell-web').instances.has('rib-1')).toBe(false);

    const r2 = rows();
    const at2 = r2.findIndex((x) => x.name === 'Ribosome');
    const out = outdentTarget(r2, at2, 'cell');
    expect(out).toEqual({ parentPrototypeId: 'cell', afterInstanceId: 'nuc-1' });
    moveListLine(r2[at2], out.parentPrototypeId, out.afterInstanceId);
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome']);
    // The first line has nothing above it to go under.
    expect(indentTarget(rows(), 0)).toBeNull();
    expect(outdentTarget(rows(), 0, 'cell')).toBeNull();
  });

  it('undoes a move in one step', () => {
    moveListLine(row('Ribosome'), 'nucleus', null);
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', '  Ribosome']);
    performUndo();
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome']);
  });

  it('a Thing with connections in its web stays put', () => {
    useGraphStore.setState((s) => ({
      edges: new Map([['e1', { id: 'e1', sourceId: 'rib-1', destinationId: 'mem-1' }]]),
      graphs: new Map(s.graphs).set('cell-web', { ...s.graphs.get('cell-web'), edgeIds: ['e1'] }),
    }));
    expect(moveListLine(row('Ribosome'), 'nucleus', null)).toEqual({ moved: false, reason: 'connections' });
    expect(names()).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome']);
  });

  it('places and nudges the line being written', () => {
    const r = rows();
    // After Nucleus: past its own web's lines.
    const draft = { parentPrototypeId: 'cell', afterInstanceId: 'nuc-1', depth: 0 };
    expect(draftIndex(r, draft, 'cell')).toBe(3);
    expect(draftIndex(r, null, 'cell')).toBe(4);
    // In: under Nucleus, at the end of its web.
    const inside = nudgeDraft(r, draft, 'cell', 1);
    expect(inside).toEqual({ parentPrototypeId: 'nucleus', afterInstanceId: null, depth: 1 });
    expect(draftIndex(r, inside, 'cell')).toBe(3);
    // Out again: after Nucleus in the Cell's web.
    expect(nudgeDraft(r, inside, 'cell', -1)).toEqual({ parentPrototypeId: 'cell', afterInstanceId: 'nuc-1', depth: 0 });
    expect(nudgeDraft(r, { parentPrototypeId: 'cell', afterInstanceId: null, depth: 0 }, 'cell', -1)).toBeNull();
  });
});
