// Redstring 1.1's format tracking, canvas views and universe identity working
// together through the real store: load, edit a List, save, reload.
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/utils.js', async (orig) => ({
  ...(await orig()),
  getNodeDimensions: () => ({ currentWidth: 120, currentHeight: 100 }),
}));
import useGraphStore from '../../src/store/graphStore.js';
import { exportToRedstring } from '../../src/formats/redstringFormat.js';
import { serializeRedstring, parseRedstringBytes } from '../../src/formats/universeBytes.js';
import { LATEST_FORMAT_REVISION } from '../../src/formats/formatChanges.js';
import { listRowsOf } from '../../src/components/canvas/formats/views/listRows.js';
import { setNodeView } from '../../src/components/canvas/formats/views/viewPicker.js';
import { addListLine, moveListLine } from '../../src/components/canvas/formats/views/listEdits.js';
import { cellUniverse } from '../canvas/views/viewsTestWeb.js';

const st = () => useGraphStore.getState();

const saveAndReopen = async () => {
  const body = serializeRedstring(exportToRedstring(st()));
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const data = await parseRedstringBytes(bytes);
  expect(st().loadUniverseFromFile(data)).toBe(true);
  return data;
};

describe('1.1 features together through the store', () => {
  beforeEach(() => {
    if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
    expect(st().loadUniverseFromFile(cellUniverse())).toBe(true);
  });

  it('a List view, its edits, the universe id and the feature list survive save and reopen twice', async () => {
    const id = st().universeId;
    const thing = st().universeThingId;
    expect(typeof id).toBe('string');
    expect(thing).toBeTruthy();

    setNodeView('main', 'cell-1', 'list');
    addListLine('cell', 'Golgi');
    const nucleusRow = listRowsOf(st(), 'cell').rows.find((r) => r.name === 'Ribosome');
    moveListLine(nucleusRow, 'nucleus');
    const rowsBefore = listRowsOf(st(), 'cell').rows.map((r) => `${r.depth}:${r.name}`);

    const file = await saveAndReopen();
    expect(file.metadata.features).toEqual(expect.arrayContaining(['canvas-views', 'universe-identity']));
    expect(file.metadata.formatRevision).toBe(LATEST_FORMAT_REVISION);

    expect(st().universeId).toBe(id);
    expect(st().universeThingId).toBe(thing);
    expect(st().graphs.get('main').instances.get('cell-1').view).toBe('list');
    expect(listRowsOf(st(), 'cell').rows.map((r) => `${r.depth}:${r.name}`)).toEqual(rowsBefore);

    await saveAndReopen();
    expect(st().universeId).toBe(id);
    expect(st().universeThingId).toBe(thing);
    expect(listRowsOf(st(), 'cell').rows.map((r) => `${r.depth}:${r.name}`)).toEqual(rowsBefore);
    // One universe Thing, never a second one made on reopen.
    const homes = [...st().nodePrototypes.values()].filter((p) => p.id === thing);
    expect(homes).toHaveLength(1);
  });

  it('the universe Thing can be shown as a List of its home web', () => {
    const thing = st().universeThingId;
    const home = st().nodePrototypes.get(thing).definitionGraphIds[0];
    expect(st().graphs.has(home)).toBe(true);
    const top = listRowsOf(st(), thing).rows.filter((r) => r.depth === 0);
    expect(top).toHaveLength(st().graphs.get(home).instances.size);
    setNodeView('main', 'cell-1', 'list');
    expect(st().graphs.get('main').instances.get('cell-1').view).toBe('list');
  });
});
