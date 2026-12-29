import { describe, it, expect } from 'vitest';
import { listRowsOf, orderedInstanceIds, listLineCount, listGraphIdOf } from '../../../src/components/canvas/formats/views/listRows.js';
import { cellUniverse, web, proto } from './viewsTestWeb.js';

const names = (rows) => rows.map((r) => `${'  '.repeat(r.depth)}${r.name}`);

describe('the List view reads a Thing\'s web as an outline', () => {
  it('lists its web in reading order, each Thing\'s own web under it', () => {
    const { rows, truncated } = listRowsOf(cellUniverse(), 'cell');
    expect(names(rows)).toEqual(['Membrane', 'Nucleus', '  DNA', 'Ribosome']);
    expect(truncated).toBe(0);
    expect(rows.find((r) => r.name === 'Nucleus').hasWeb).toBe(true);
    expect(rows.find((r) => r.name === 'DNA')).toMatchObject({ graphId: 'nuc-web', instanceId: 'dna-1', depth: 1 });
  });

  it('keeps the saved order, and puts Things it doesn\'t list yet at the end', () => {
    const state = cellUniverse({ listOrder: ['rib-1', 'gone-1', 'nuc-1'] });
    expect(orderedInstanceIds(state.graphs.get('cell-web'))).toEqual(['rib-1', 'nuc-1', 'mem-1']);
    expect(names(listRowsOf(state, 'cell').rows)).toEqual(['Ribosome', 'Nucleus', '  DNA', 'Membrane']);
  });

  it('has no rows for a Thing with no web, and one line for "+N more" past the cap', () => {
    const state = cellUniverse();
    expect(listGraphIdOf(state, 'membrane')).toBeNull();
    expect(listRowsOf(state, 'membrane').rows).toEqual([]);
    expect(listLineCount(state, 'cell')).toBe(4);
    const capped = listRowsOf(state, 'cell', { maxRows: 2 });
    expect(capped.rows).toHaveLength(2);
    expect(capped.truncated).toBe(2);
  });

  it('stops at a web that holds the Thing it is under', () => {
    const state = cellUniverse();
    // DNA's web holds the Cell again.
    state.graphs.set('dna-web', web([{ id: 'cell-2', prototypeId: 'cell', x: 0, y: 0 }], { id: 'dna-web' }));
    state.nodePrototypes.set('dna', proto('dna', 'DNA', ['dna-web']));
    expect(names(listRowsOf(state, 'cell').rows)).toEqual(['Membrane', 'Nucleus', '  DNA', '    Cell', 'Ribosome']);
  });
});
