/**
 * Store states that use each format change record, for writing its sample
 * file (scripts/format-changes/write-fixture.mjs). The tests never call these:
 * they read the frozen files beside this one, so a later exporter is always
 * checked against what was written when the change was made.
 *
 * A sample is `{ state, tweak? }`. `tweak(doc)` edits the exported document
 * into what the build that made the change wrote, where today's exporter
 * writes something else (a field it no longer writes, metadata it didn't have).
 */

const baseState = () => {
  const nodePrototypes = new Map([
    ['p-web', { id: 'p-web', name: 'Sample web', description: 'A web for a format sample', color: '#8B0000', definitionGraphIds: ['g-main'], abstractionChains: {} }],
    ['p-a', { id: 'p-a', name: 'Pressure', description: '', color: '#4A6FA5', definitionGraphIds: ['g-def'], abstractionChains: {} }],
    ['p-b', { id: 'p-b', name: 'Force', description: '', color: '#3F7D58', definitionGraphIds: [], abstractionChains: {} }],
    ['p-c', { id: 'p-c', name: 'Area', description: '', color: '#A55A4A', definitionGraphIds: [], abstractionChains: {} }]
  ]);
  const main = {
    id: 'g-main',
    name: 'Sample web',
    description: '',
    definingNodeIds: ['p-web'],
    edgeIds: ['e-ab'],
    instances: new Map([
      ['i-a', { id: 'i-a', prototypeId: 'p-a', x: 0, y: 0, scale: 1 }],
      ['i-b', { id: 'i-b', prototypeId: 'p-b', x: 240, y: 0, scale: 1 }]
    ])
  };
  const def = {
    id: 'g-def',
    name: 'Pressure',
    description: '',
    definingNodeIds: ['p-a'],
    edgeIds: [],
    instances: new Map([
      ['i-d-b', { id: 'i-d-b', prototypeId: 'p-b', x: 0, y: 0, scale: 1 }],
      ['i-d-c', { id: 'i-d-c', prototypeId: 'p-c', x: 200, y: 0, scale: 1 }]
    ])
  };
  return {
    graphs: new Map([['g-main', main], ['g-def', def]]),
    nodePrototypes,
    edges: new Map([
      ['e-ab', { id: 'e-ab', sourceId: 'i-a', destinationId: 'i-b', definitionNodeIds: [], directionality: { arrowsToward: new Set(['i-b']) } }]
    ]),
    openGraphIds: ['g-main'],
    activeGraphId: 'g-main',
    savedNodeIds: new Set(),
    savedGraphIds: new Set(),
    universeCreatedAt: '2026-06-21T12:00:00.000Z'
  };
};

const withInstance = (state, graphId, instanceId, patch) => {
  const graph = state.graphs.get(graphId);
  const instances = new Map(graph.instances);
  instances.set(instanceId, { ...instances.get(instanceId), ...patch });
  state.graphs.set(graphId, { ...graph, instances });
  return state;
};

const withGroup = (state, graphId, group) => {
  const graph = state.graphs.get(graphId);
  state.graphs.set(graphId, { ...graph, groups: new Map([[group.id, group]]) });
  return state;
};

const withPrototype = (state, id, patch) => {
  state.nodePrototypes.set(id, { ...state.nodePrototypes.get(id), ...patch });
  return state;
};

const formulaGroup = (extra = {}) => ({
  id: 'grp-formula',
  name: 'Pressure',
  color: '#4A6FA5',
  memberInstanceIds: ['i-d-b', 'i-d-c'],
  linkedNodePrototypeId: 'p-a',
  linkedDefinitionIndex: 0,
  ...extra
});

// Before format-tracking, files had no feature list.
const beforeTracking = (doc) => {
  delete doc.metadata.features;
  delete doc.metadata.formatRevision;
  delete doc.metadata.minReaderVersion;
  return doc;
};

export const SAMPLES = {
  'v4-dataset': () => ({ state: baseState(), tweak: (doc) => {
    beforeTracking(doc);
    doc.format = 'redstring-v4.0.0';
    doc.metadata.version = '4.0.0';
  } }),

  'universe-slug': () => ({ state: { ...baseState(), _universeSlug: 'sample' }, tweak: beforeTracking }),

  'connection-types': () => ({
    state: {
      ...baseState(),
      edgePrototypes: new Map([['type-pushes', { id: 'type-pushes', name: 'Pushes', color: '#AA5500', typeNodeId: null }]])
    },
    tweak: beforeTracking
  }),

  'web-properties': () => {
    const state = baseState();
    state.graphs.set('g-main', { ...state.graphs.get('g-main'), directed: true, color: '#225577', createdAt: '2026-07-07T12:00:00.000Z' });
    return { state, tweak: beforeTracking };
  },

  'node-size': () => ({ state: withInstance(baseState(), 'g-main', 'i-a', { sizeMul: 2 }), tweak: beforeTracking }),

  'empty-placeholder-origin': () => ({
    state: withGroup(baseState(), 'g-main', formulaGroup({ id: 'grp-empty', memberInstanceIds: [], emptyPlaceholderOrigin: { x: 300, y: 0 } })),
    tweak: beforeTracking
  }),

  'image-refs': () => ({
    state: withPrototype(baseState(), 'p-b', { imageRef: `sha256:${'a'.repeat(64)}`, imageRefExt: 'png' }),
    tweak: beforeTracking
  }),

  'merge-dismissals': () => ({ state: { ...baseState(), mergeDismissals: { 'p-b|p-c': true } }, tweak: beforeTracking }),

  'wizard-goals': () => ({
    state: { ...baseState(), wizardGoalsByConversation: { 'conv-1': { goal: 'Map the gas laws' } } },
    tweak: beforeTracking
  }),

  'open-definitions': () => {
    const state = withInstance(baseState(), 'g-main', 'i-a', { openDefinition: { index: 0, offset: { x: -100, y: 60 } } });
    withGroup(state, 'g-main', formulaGroup({ definitionFingerprint: 'fp-sample' }));
    state.edges.set('e-ab', { ...state.edges.get('e-ab'), sourceVia: ['i-a'] });
    return { state, tweak: beforeTracking };
  },

  'formats-and-labels': () => {
    const state = withPrototype(baseState(), 'p-a', { labels: { formula: 'P' } });
    withInstance(state, 'g-def', 'i-d-b', { labels: { formula: 'F_1' } });
    withGroup(state, 'g-def', formulaGroup({ format: 'formula' }));
    return { state, tweak: beforeTracking };
  },

  'node-formats': () => {
    const state = withInstance(baseState(), 'g-main', 'i-a', { format: 'formula', linkedFormat: 'formula' });
    withGroup(state, 'g-def', formulaGroup({ linkedFormat: 'formula' }));
    return { state, tweak: beforeTracking };
  },

  'formula-size': () => {
    const state = withGroup(baseState(), 'g-def', formulaGroup({ format: 'formula', formulaSize: 1.5 }));
    withInstance(state, 'g-main', 'i-a', { format: 'formula' });
    return {
      state,
      tweak: (doc) => {
        beforeTracking(doc);
        // Until 2026-10-26 a folded node kept its formula's size itself.
        doc.spatialGraphs.graphs['g-main']['redstring:instances']['i-a']['redstring:formulaSize'] = 1.5;
      }
    };
  },

  'formula-size-is-the-nodes': () => {
    const state = withInstance(baseState(), 'g-main', 'i-a', {
      format: 'formula',
      openDefinition: { index: 0, offset: { x: 0, y: 0 } },
      sizeMul: 1.5
    });
    return { state, tweak: beforeTracking };
  },

  'format-tracking': () => {
    const state = withInstance(baseState(), 'g-main', 'i-a', { sizeMul: 2, labels: { formula: 'P' } });
    withGroup(state, 'g-def', formulaGroup({ format: 'formula', formulaSize: 1.25 }));
    return { state };
  },

  'canvas-views': () => {
    // Pressure drawn as a List of its web, in the order Area, Force.
    const state = withInstance(baseState(), 'g-main', 'i-a', { view: 'list' });
    withInstance(state, 'g-main', 'i-b', { view: 'text' });
    state.graphs.get('g-def').listOrder = ['i-d-c', 'i-d-b'];
    return { state };
  },

  // A copy of another universe, with the Thing that stands for it and its home web.
  'universe-identity': () => {
    const state = baseState();
    state.universeId = '5a3e6f9c-1d2b-4c8e-9f70-1b2c3d4e5f60';
    state.universeDerivedFrom = '0f1e2d3c-4b5a-4968-8776-655443322110';
    state.universeThingId = 'p-universe';
    state.nodePrototypes.set('p-universe', {
      id: 'p-universe', name: 'Sample universe', description: '', color: '#8B0000', definitionGraphIds: ['g-home'], abstractionChains: {}
    });
    state.graphs.set('g-home', {
      id: 'g-home',
      name: 'Sample universe',
      description: '',
      definingNodeIds: ['p-universe'],
      edgeIds: [],
      instances: new Map([['i-home-web', { id: 'i-home-web', prototypeId: 'p-web', x: 0, y: 0, scale: 1 }]])
    });
    return { state };
  }
};
