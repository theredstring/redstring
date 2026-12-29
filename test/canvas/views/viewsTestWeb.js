/** A small universe for the view tests: a Thing on the main web, and a web of its own. */
export const web = (instances = [], extra = {}) => ({
  id: extra.id,
  name: extra.name || extra.id,
  description: '',
  instances: new Map(instances.map((i) => [i.id, { scale: 1, ...i }])),
  edgeIds: [],
  groups: new Map(),
  definingNodeIds: extra.definingNodeIds || [],
  ...(extra.listOrder ? { listOrder: extra.listOrder } : {}),
});

export const proto = (id, name, definitionGraphIds = [], more = {}) => ({
  id, name, description: '', color: '#8B0000', definitionGraphIds, typeNodeId: 'base-thing-prototype', ...more,
});

/**
 * Cell (on main, as `cell-1`) is made of Nucleus, Membrane and Ribosome; the
 * Nucleus is made of DNA. Positions put them in reading order Membrane, Nucleus,
 * Ribosome unless an order is saved.
 */
export function cellUniverse({ listOrder } = {}) {
  return {
    graphs: new Map([
      ['main', web([{ id: 'cell-1', prototypeId: 'cell', x: 0, y: 0 }], { id: 'main', name: 'main' })],
      ['cell-web', web([
        { id: 'nuc-1', prototypeId: 'nucleus', x: 0, y: 200 },
        { id: 'mem-1', prototypeId: 'membrane', x: 300, y: 0 },
        { id: 'rib-1', prototypeId: 'ribosome', x: 0, y: 400 },
      ], { id: 'cell-web', name: 'Cell', definingNodeIds: ['cell'], listOrder })],
      ['nuc-web', web([{ id: 'dna-1', prototypeId: 'dna', x: 0, y: 0 }], { id: 'nuc-web', name: 'Nucleus', definingNodeIds: ['nucleus'] })],
    ]),
    nodePrototypes: new Map([
      ['cell', proto('cell', 'Cell', ['cell-web'])],
      ['nucleus', proto('nucleus', 'Nucleus', ['nuc-web'])],
      ['membrane', proto('membrane', 'Membrane')],
      ['ribosome', proto('ribosome', 'Ribosome')],
      ['dna', proto('dna', 'DNA')],
    ]),
    edges: new Map(),
    openGraphIds: ['main'],
    activeGraphId: 'main',
    rightPanelTabs: [{ type: 'home', isActive: true }],
    expandedGraphIds: new Set(),
    savedNodeIds: new Set(),
    savedGraphIds: new Set(),
  };
}
