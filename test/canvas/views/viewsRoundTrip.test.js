import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../../src/utils.js', async (orig) => ({
  ...(await orig()),
  getNodeDimensions: () => ({ currentWidth: 120, currentHeight: 100 }),
}));
import useGraphStore from '../../../src/store/graphStore.js';
import { exportToRedstring, importFromRedstring } from '../../../src/formats/redstringFormat.js';
import { quarantineUnknownFields } from '../../../src/formats/migrations.js';
import { listRowsOf } from '../../../src/components/canvas/formats/views/listRows.js';
import { setNodeView, currentViewOf } from '../../../src/components/canvas/formats/views/viewPicker.js';
import { cellUniverse } from './viewsTestWeb.js';

const st = () => useGraphStore.getState();

describe('views are saved with the universe', () => {
  beforeEach(() => useGraphStore.setState(cellUniverse({ listOrder: ['rib-1', 'nuc-1', 'mem-1'] })));

  it('a placement keeps its view, and a web its list order', () => {
    setNodeView('main', 'cell-1', 'list');
    const file = exportToRedstring(st());
    const main = file.spatialGraphs.graphs.main;
    expect(main['redstring:instances']['cell-1']['redstring:view']).toBe('list');
    expect(file.spatialGraphs.graphs['cell-web']['redstring:listOrder']).toEqual(['rib-1', 'nuc-1', 'mem-1']);
    // A web with no order of its own writes none.
    expect(file.spatialGraphs.graphs['nuc-web']).not.toHaveProperty('redstring:listOrder');

    const { storeState } = importFromRedstring(file);
    expect(storeState.graphs.get('main').instances.get('cell-1').view).toBe('list');
    expect(storeState.graphs.get('cell-web').listOrder).toEqual(['rib-1', 'nuc-1', 'mem-1']);
    expect(listRowsOf(storeState, 'cell').rows.map((r) => r.name)).toEqual(['Ribosome', 'Nucleus', 'DNA', 'Membrane']);
  });

  it('showing it as a Thing again writes no view', () => {
    setNodeView('main', 'cell-1', 'text');
    expect(currentViewOf('main', 'cell-1')).toBe('text');
    setNodeView('main', 'cell-1', 'thing');
    expect(currentViewOf('main', 'cell-1')).toBe('thing');
    expect(st().graphs.get('main').instances.get('cell-1')).not.toHaveProperty('view');
    const file = exportToRedstring(st());
    expect(file.spatialGraphs.graphs.main['redstring:instances']['cell-1']).not.toHaveProperty('redstring:view');
  });

  it('a file read through the unknown-field quarantine keeps them, and says it uses views', () => {
    setNodeView('main', 'cell-1', 'image');
    const file = exportToRedstring(st());
    expect(file.metadata.features).toContain('canvas-views');
    const kept = quarantineUnknownFields(JSON.parse(JSON.stringify(file)), file.format || file.metadata?.version);
    const { storeState } = importFromRedstring(kept);
    expect(storeState.graphs.get('main').instances.get('cell-1').view).toBe('image');
    expect(storeState.graphs.get('cell-web').listOrder).toEqual(['rib-1', 'nuc-1', 'mem-1']);
  });

  it('reads them back from what an older build kept aside', () => {
    setNodeView('main', 'cell-1', 'text');
    const file = exportToRedstring(st());
    const inst = file.spatialGraphs.graphs.main['redstring:instances']['cell-1'];
    delete inst['redstring:view'];
    inst._preserved = { '4.1.0': { 'redstring:view': 'text' } };
    const web = file.spatialGraphs.graphs['cell-web'];
    delete web['redstring:listOrder'];
    web._preserved = { '4.1.0': { 'redstring:listOrder': ['mem-1', 'rib-1'] } };
    // As an older build that predates the views saves it.
    file.metadata.formatRevision = 15;
    file.metadata.features = file.metadata.features.filter((id) => id !== 'canvas-views');
    const { storeState } = importFromRedstring(file);
    expect(storeState.graphs.get('main').instances.get('cell-1').view).toBe('text');
    expect(storeState.graphs.get('cell-web').listOrder).toEqual(['mem-1', 'rib-1']);
  });
});
