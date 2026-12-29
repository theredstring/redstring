// The store's side of a universe's identity (universeIdentity.js): every load
// sets it, orphan cleanup never takes the universe Thing, and two devices that
// open the same older file agree on it.
import { describe, it, expect, beforeEach } from 'vitest';
import useGraphStore from '../../src/store/graphStore.js';
import { exportToRedstring } from '../../src/formats/redstringFormat.js';
import { universeThingIdsFor, homeGraphIdOf, LEGACY_SCHEME_IRI } from '../../src/formats/universeIdentity.js';
import { makeHost, makeDevice, fromFile, PATH } from '../sync/storeDevices.js';

beforeEach(() => {
  if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
});

const emptyState = () => ({
  graphs: new Map(), nodePrototypes: new Map(), edges: new Map(), openGraphIds: [],
  activeGraphId: null, activeDefinitionNodeId: null, expandedGraphIds: new Set(),
  rightPanelTabs: [{ type: 'home', isActive: true }], savedNodeIds: new Set(), savedGraphIds: new Set()
});

/** A file as the current release writes it: two webs, no identity. */
const olderFile = () => {
  const graph = (id, name, defId, members) => [id, {
    id, name, description: '', definingNodeIds: [defId], edgeIds: [],
    instances: new Map(members.map(([iid, pid]) => [iid, { id: iid, prototypeId: pid, x: 0, y: 0, scale: 1 }]))
  }];
  const thing = (id, name, webs = []) => [id, { id, name, description: '', definitionGraphIds: webs }];
  const file = JSON.parse(JSON.stringify(exportToRedstring({
    graphs: new Map([graph('web-a', 'Garden', 'garden', [['i1', 'rose']]), graph('web-b', 'Shed', 'shed', [['i2', 'spade']])]),
    nodePrototypes: new Map([thing('garden', 'Garden', ['web-a']), thing('rose', 'Rose'), thing('shed', 'Shed', ['web-b']), thing('spade', 'Spade')]),
    edges: new Map(), openGraphIds: ['web-a'], savedNodeIds: new Set(), savedGraphIds: new Set(),
    universeCreatedAt: '2026-05-05T05:05:05.000Z'
  })));
  delete file.universe;
  file['@id'] = LEGACY_SCHEME_IRI;
  return file;
};

describe('loading a universe', () => {
  it('a new empty universe gets an id, and none of the previous universe\'s identity', () => {
    expect(useGraphStore.getState().loadUniverseFromFile(olderFile())).toBe(true);
    const first = useGraphStore.getState();
    expect(first.universeThingId).toBeTruthy();

    expect(useGraphStore.getState().loadUniverseFromFile(emptyState())).toBe(true);
    const next = useGraphStore.getState();
    expect(typeof next.universeId).toBe('string');
    expect(next.universeId).not.toBe(first.universeId);
    expect(next.universeThingId).toBe(null);
    expect(next.universeDerivedFrom).toBe(null);
  });

  it('an older file opens with its universe Thing, and its home web stays closed', () => {
    useGraphStore.getState().loadUniverseFromFile(olderFile());
    const s = useGraphStore.getState();
    const { thingId, homeGraphId } = universeThingIdsFor(s.universeId);
    expect(s.universeThingId).toBe(thingId);
    expect(s.graphs.has(homeGraphId)).toBe(true);
    expect(s.openGraphIds).toEqual(['web-a']);
    expect(s.activeGraphId).toBe('web-a');
  });
});

describe('orphan cleanup', () => {
  it('keeps the universe Thing and its home web, even with nothing open', () => {
    useGraphStore.getState().loadUniverseFromFile(olderFile());
    const { universeThingId } = useGraphStore.getState();
    useGraphStore.setState({ openGraphIds: [], activeGraphId: null });
    useGraphStore.getState().cleanupOrphanedData();
    const s = useGraphStore.getState();
    expect(s.nodePrototypes.has(universeThingId)).toBe(true);
    expect(homeGraphIdOf(s)).toBeTruthy();
  });

  it('a Thing that would go still goes, and takes its place in the home web with it', () => {
    useGraphStore.getState().loadUniverseFromFile(olderFile());
    const store = useGraphStore.getState();
    const homeId = homeGraphIdOf(store);
    // An empty shell of a web, placed only in the home web.
    store.addNodePrototype({ id: 'shell', name: 'Shell', definitionGraphIds: [] });
    const home = useGraphStore.getState().graphs.get(homeId);
    const graphs = new Map(useGraphStore.getState().graphs);
    graphs.set(homeId, { ...home, instances: new Map([...home.instances, ['i-shell', { id: 'i-shell', prototypeId: 'shell', x: 0, y: 0, scale: 1 }]]) });
    // Not bookmarked either (a new Thing is, by default).
    const savedNodeIds = new Set(useGraphStore.getState().savedNodeIds);
    savedNodeIds.delete('shell');
    useGraphStore.setState({ graphs, savedNodeIds });

    useGraphStore.getState().cleanupOrphanedData();
    const s = useGraphStore.getState();
    expect(s.nodePrototypes.has('shell')).toBe(false);
    expect([...s.graphs.get(homeId).instances.values()].some((i) => i.prototypeId === 'shell')).toBe(false);
    // What the universe is made of with content stays.
    expect(s.nodePrototypes.has('garden')).toBe(true);
    expect(s.nodePrototypes.has('shed')).toBe(true);
  });
});

describe('two devices open the same older file', () => {
  it('agree on its id and make one universe Thing between them', async () => {
    const host = makeHost();
    // The repository holds the file the current release wrote.
    await host.providerFor('earlier').writeFileRaw(PATH, JSON.stringify(olderFile()));
    const [ana, ben] = ['ana', 'ben'].map((who) => makeDevice(host, who));
    await ana.open();
    await ben.open();
    expect(ana.state.universeId).toBe(ben.state.universeId);
    expect(ana.state.universeThingId).toBe(ben.state.universeThingId);

    ana.act(() => useGraphStore.getState().addNodePrototype({ id: 'tulip', name: 'Tulip' }));
    ben.act(() => useGraphStore.getState().addNodePrototype({ id: 'rake', name: 'Rake' }));
    await ana.save();
    await ben.save();
    await ana.check();

    const repo = fromFile(host.current().content);
    expect(repo.universeId).toBe(ana.state.universeId);
    const universeThings = [...repo.nodePrototypes.values()].filter((p) => p.name === 'Garden universe');
    expect(universeThings).toHaveLength(1);
    expect(repo.universeThingId).toBe(universeThings[0].id);
    expect(repo.nodePrototypes.has('tulip')).toBe(true);
    expect(repo.nodePrototypes.has('rake')).toBe(true);
  });
});

describe('a new universe', () => {
  it('gets its universe Thing with its first web, in the same change', () => {
    useGraphStore.getState().clearUniverse();
    const cleared = useGraphStore.getState();
    expect(typeof cleared.universeId).toBe('string');
    expect(cleared.universeThingId).toBe(null);
    const webId = useGraphStore.getState().createNewGraph({ name: 'Forest' });
    const s = useGraphStore.getState();
    const { thingId, homeGraphId } = universeThingIdsFor(s.universeId);
    expect(s.universeThingId).toBe(thingId);
    const home = s.graphs.get(homeGraphId);
    const definer = s.graphs.get(webId).definingNodeIds[0];
    expect([...home.instances.values()].map((i) => i.prototypeId)).toEqual([definer]);
    // A second web doesn't make another.
    useGraphStore.getState().createNewGraph({ name: 'Meadow' });
    expect([...useGraphStore.getState().nodePrototypes.values()].filter((p) => p.definitionGraphIds?.includes(homeGraphId))).toHaveLength(1);
  });
});

describe('the empty-write guards', () => {
  it('a universe with an empty web and nothing else still reads as empty once it has its universe Thing', async () => {
    const { countUserPrototypes, isEffectivelyEmpty } = await import('../../src/formats/userDataCounts.js');
    const wiped = {
      ...emptyState(),
      graphs: new Map([['g1', { id: 'g1', name: 'New web', instances: new Map(), edgeIds: [], definingNodeIds: [] }]]),
      openGraphIds: ['g1'], activeGraphId: 'g1'
    };
    expect(useGraphStore.getState().loadUniverseFromFile(wiped)).toBe(true);
    const s = useGraphStore.getState();
    expect(s.universeThingId).toBeTruthy();
    expect(countUserPrototypes(s)).toBe(0);
    expect(isEffectivelyEmpty(s)).toBe(true);
    expect(isEffectivelyEmpty(JSON.parse(JSON.stringify(exportToRedstring(s))))).toBe(true);
  });
});
