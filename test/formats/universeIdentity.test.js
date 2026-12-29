// Every universe has an id (its SKOS scheme) and a Thing that stands for it,
// whose definition web is its home (universeIdentity.js).
import { describe, it, expect } from 'vitest';
import {
  exportToRedstring, importFromRedstring, PERSISTED_STORE_KEYS, CURRENT_FORMAT_VERSION, seedUniverseThing
} from '../../src/formats/redstringFormat.js';
import { KNOWN_ROOT_KEYS } from '../../src/formats/migrations.js';
import {
  LEGACY_SCHEME_IRI, universeThingIdsFor, topLevelThingIds, ensureUniverseThing,
  deriveNewUniverse, withoutUniverseThing, legacyUniverseId, MAX_HOME_SEED, homeGraphIdOf
} from '../../src/formats/universeIdentity.js';
import { mergeUniverses } from '../../src/formats/mergeUniverses.js';
import { documentChanged } from '../../src/formats/syncMerge.js';

const U = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

/** A store state the way the app holds one: two webs, each its Thing's definition. */
const physics = () => {
  const web = (id, name, defId, members = []) => [id, {
    id, name, description: '',
    instances: new Map(members.map(([iid, pid], i) => [iid, { id: iid, prototypeId: pid, x: i * 100, y: 0, scale: 1 }])),
    definingNodeIds: [defId],
    edgeIds: []
  }];
  const thing = (id, name, webs = []) => [id, { id, name, description: '', color: '#8B0000', definitionGraphIds: webs }];
  return {
    graphs: new Map([
      web(U(1), 'Physics', U(11), [['i-force', U(12)], ['i-mass', U(13)]]),
      web(U(2), 'Mechanics', U(14), [['i-force2', U(12)]]),
      web(U(3), 'Notes', U(15), [['i-idea', U(16)]])
    ]),
    nodePrototypes: new Map([
      thing(U(11), 'Physics', [U(1)]),
      thing(U(12), 'Force', [U(2)]),
      thing(U(13), 'Mass'),
      thing(U(14), 'Mechanics'),
      thing(U(15), 'Notes', [U(3)]),
      thing(U(16), 'Idea')
    ]),
    edges: new Map(),
    openGraphIds: [U(1)],
    savedNodeIds: new Set(),
    savedGraphIds: new Set(),
    universeCreatedAt: '2026-03-01T12:00:00.000Z',
    _universeSlug: 'physics'
  };
};

/** A file the current release (no identity) writes: no universe block, the shared scheme. */
const releaseFile = (state = physics()) => {
  const file = JSON.parse(JSON.stringify(exportToRedstring(state)));
  expect(file.universe).toBeUndefined();
  expect(file['@id']).toBe(LEGACY_SCHEME_IRI);
  return file;
};

/** A file read the way the store loads it: imported, then given its universe Thing. */
const readFile = (file) => {
  const { storeState } = importFromRedstring(JSON.parse(JSON.stringify(file)));
  seedUniverseThing(storeState);
  delete storeState._fileTitle;
  return storeState;
};
const writeFile = (state) => JSON.parse(JSON.stringify(exportToRedstring(state)));

/** What an older build does with a newer file's unknown root key: banks it, writes the shared scheme. */
const throughOlderBuild = (file) => {
  const { universe, ...rest } = file;
  // A build before 1.1 writes its own metadata, with no feature list.
  const metadata = { ...(file.metadata || {}) };
  for (const key of ['features', 'formatRevision', 'minReaderVersion']) delete metadata[key];
  return {
    ...rest,
    metadata,
    '@id': LEGACY_SCHEME_IRI,
    _preserved: { ...(file._preserved || {}), [CURRENT_FORMAT_VERSION]: { universe } }
  };
};

describe('universe id', () => {
  it('importing alone gives the id but makes no Thing (the store\'s load does)', () => {
    const { storeState } = importFromRedstring(releaseFile());
    expect(typeof storeState.universeId).toBe('string');
    expect(storeState.universeThingId).toBe(null);
    expect(storeState.nodePrototypes.size).toBe(physics().nodePrototypes.size);
  });

  it('is one of the persisted store keys, and the block a known root key', () => {
    expect(PERSISTED_STORE_KEYS).toEqual(expect.arrayContaining(['universeId', 'universeThingId', 'universeDerivedFrom']));
    expect(KNOWN_ROOT_KEYS.has('universe')).toBe(true);
  });

  it('an older file gets the same derived id every time it is read', () => {
    const file = releaseFile();
    const a = readFile(file);
    const b = readFile(file);
    expect(a.universeId).toBe(b.universeId);
    expect(a.universeId).toBe(legacyUniverseId({ created: '2026-03-01T12:00:00.000Z', slug: 'physics' }));
    expect(a.universeDerivedFrom).toBe(null);
  });

  it('two files created apart get different ids', () => {
    const other = physics();
    other.universeCreatedAt = '2026-03-02T09:00:00.000Z';
    expect(readFile(releaseFile(other)).universeId).not.toBe(readFile(releaseFile()).universeId);
  });

  it('is written as the root @id and every Thing\'s scheme, and read back', () => {
    const state = readFile(releaseFile());
    const file = writeFile(state);
    const iri = `urn:uuid:${state.universeId}`;
    expect(file['@id']).toBe(iri);
    expect(file.universe['@id']).toBe(iri);
    for (const entry of Object.values(file.prototypeSpace.prototypes)) {
      expect(entry['skos:inScheme']).toEqual({ '@id': iri });
    }
    expect(readFile(file).universeId).toBe(state.universeId);
  });

  it('keeps the file at the current format version, so the current release opens it', () => {
    const file = writeFile(readFile(releaseFile()));
    expect(file.format).toBe(`redstring-v${CURRENT_FORMAT_VERSION}`);
    expect(file.metadata.version).toBe(CURRENT_FORMAT_VERSION);
  });

  it('survives a round trip through a build that predates it', () => {
    const state = readFile(releaseFile());
    const back = readFile(throughOlderBuild(writeFile(state)));
    expect(back.universeId).toBe(state.universeId);
    expect(back.universeThingId).toBe(state.universeThingId);
    // Taken back out of the bag: not written twice.
    const again = writeFile(back);
    expect(again.universe['@id']).toBe(`urn:uuid:${state.universeId}`);
    expect(JSON.stringify(again._preserved || {})).not.toContain('"universe"');
  });

  it('an empty universe has an id but no Thing', () => {
    const empty = { graphs: new Map(), nodePrototypes: new Map(), edges: new Map(), openGraphIds: [], savedNodeIds: new Set(), savedGraphIds: new Set() };
    const state = readFile(writeFile(empty));
    expect(typeof state.universeId).toBe('string');
    expect(state.universeThingId).toBe(null);
    expect(state.nodePrototypes.size).toBe(0);
    expect(state.graphs.size).toBe(0);
  });
});

describe('the universe Thing', () => {
  it('is made for an older file, with a home web of its top-level Things', () => {
    const state = readFile(releaseFile());
    const { thingId, homeGraphId } = universeThingIdsFor(state.universeId);
    expect(state.universeThingId).toBe(thingId);
    const thing = state.nodePrototypes.get(thingId);
    // The file's title is its first open web's name, which a Thing already has.
    expect(thing.name).toBe('Physics universe');
    expect(thing.definitionGraphIds).toEqual([homeGraphId]);
    const home = state.graphs.get(homeGraphId);
    expect(home.definingNodeIds).toEqual([thingId]);
    const members = [...home.instances.values()].map((instance) => state.nodePrototypes.get(instance.prototypeId).name);
    // Its open web's Thing first, then the Thing whose web holds something and
    // that sits in no web. Force is placed in Physics, so it isn't a root.
    expect(members).toEqual(['Physics', 'Notes']);
    // Not opened for the person.
    expect(state.openGraphIds).not.toContain(homeGraphId);
  });

  it('is the same Thing on every reading of the file', () => {
    const file = releaseFile();
    const a = readFile(file);
    const b = readFile(file);
    expect(a.universeThingId).toBe(b.universeThingId);
    expect([...a.graphs.get(homeGraphIdOf(a)).instances.keys()]).toEqual([...b.graphs.get(homeGraphIdOf(b)).instances.keys()]);
  });

  it('a read, write and read again is no change (what sync compares)', () => {
    const base = readFile(releaseFile());
    const again = readFile(writeFile(base));
    expect(documentChanged(base, again)).toBe(false);
  });

  it('names the file', () => {
    const state = readFile(releaseFile());
    expect(writeFile(state).metadata.title).toBe('Physics universe');
  });

  it('is made again when it was deleted, with the same id', () => {
    const state = readFile(releaseFile());
    const thingId = state.universeThingId;
    const homeId = homeGraphIdOf(state);
    state.nodePrototypes.delete(thingId);
    state.graphs.delete(homeId);
    const back = readFile(writeFile(state));
    expect(back.universeThingId).toBe(thingId);
    expect(back.graphs.has(homeId)).toBe(true);
  });

  it('is adopted when the file lost its pointer to it', () => {
    const state = readFile(releaseFile());
    const file = writeFile(state);
    delete file.universe['redstring:thing'];
    const back = readFile(file);
    expect(back.universeThingId).toBe(state.universeThingId);
    expect([...back.nodePrototypes.values()].filter((p) => p.name === 'Physics universe')).toHaveLength(1);
  });

  it('leaves connection types and imported Things out of the home web', () => {
    const state = physics();
    state.universeId = U(99);
    state.nodePrototypes.set(U(17), { id: U(17), name: 'Causes', definitionGraphIds: [U(3)] });
    state.edges.set('e', { id: 'e', sourceId: 'i-force', destinationId: 'i-mass', definitionNodeIds: [U(17)] });
    state.nodePrototypes.set(U(18), { id: U(18), name: 'Imported', definitionGraphIds: [U(3)], semanticMetadata: { ontology: { source: U(11) } } });
    expect(topLevelThingIds(state)).toEqual([U(11), U(15)]);
  });

  it('seeds at most MAX_HOME_SEED Things', () => {
    const state = { graphs: new Map(), nodePrototypes: new Map(), edges: new Map(), openGraphIds: [], universeId: U(98) };
    for (let n = 0; n < MAX_HOME_SEED + 20; n++) {
      const pid = `p${n}`;
      const gid = `g${n}`;
      state.nodePrototypes.set(pid, { id: pid, name: pid, definitionGraphIds: [gid] });
      state.nodePrototypes.set(`m${n}`, { id: `m${n}`, name: `m${n}` });
      state.graphs.set(gid, { id: gid, instances: new Map([[`i${n}`, { id: `i${n}`, prototypeId: `m${n}` }]]), definingNodeIds: [pid] });
    }
    expect(ensureUniverseThing(state)).toBe(true);
    expect(state.graphs.get(homeGraphIdOf(state)).instances.size).toBe(MAX_HOME_SEED);
  });
});

describe('a copy is another universe', () => {
  it('gets a new id, remembers where it came from, and its own universe Thing', () => {
    const original = readFile(releaseFile());
    const copy = readFile(writeFile(original));
    deriveNewUniverse(copy);
    expect(copy.universeId).not.toBe(original.universeId);
    expect(copy.universeDerivedFrom).toBe(original.universeId);
    const { thingId, homeGraphId } = universeThingIdsFor(copy.universeId);
    expect(copy.universeThingId).toBe(thingId);
    expect(copy.nodePrototypes.has(original.universeThingId)).toBe(false);
    expect(copy.graphs.get(homeGraphId).definingNodeIds).toEqual([thingId]);
    // Everything it's made of keeps its id.
    for (const id of original.nodePrototypes.keys()) {
      if (id !== original.universeThingId) expect(copy.nodePrototypes.has(id)).toBe(true);
    }
    const file = writeFile(copy);
    expect(file.universe['prov:wasDerivedFrom']).toEqual({ '@id': `urn:uuid:${original.universeId}` });
    const back = readFile(file);
    expect(back.universeDerivedFrom).toBe(original.universeId);
    expect(back.universeThingId).toBe(thingId);
  });
});

describe('merging another universe in', () => {
  it('brings what it is made of, not its universe Thing', () => {
    const base = readFile(releaseFile());
    const otherState = physics();
    otherState.universeCreatedAt = '2025-01-01T00:00:00.000Z';
    otherState.nodePrototypes.set(U(40), { id: U(40), name: 'Energy', definitionGraphIds: [] });
    otherState.graphs.get(U(3)).instances.set('i-energy', { id: 'i-energy', prototypeId: U(40), x: 0, y: 0 });
    const other = readFile(releaseFile(otherState));
    expect(other.universeThingId).not.toBe(base.universeThingId);
    const { merged } = mergeUniverses(base, other);
    expect(merged.nodePrototypes.has(other.universeThingId)).toBe(false);
    expect(merged.graphs.has(homeGraphIdOf(other))).toBe(false);
    expect(merged.nodePrototypes.has(U(40))).toBe(true);
    expect(merged.nodePrototypes.has(base.universeThingId)).toBe(true);
  });

  it('withoutUniverseThing returns the state itself when there is nothing to leave out', () => {
    const state = physics();
    expect(withoutUniverseThing(state)).toBe(state);
  });
});
