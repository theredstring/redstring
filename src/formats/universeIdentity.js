/**
 * A universe's identity, and the Thing that stands for it.
 *
 * Every Thing, web and connection has an id; until 1.1 the universe holding
 * them didn't, and every file named the same SKOS concept scheme
 * (`urn:redstring:scheme`). Here a universe gets:
 *
 *   - an id (`universeId`, a bare UUID like every other id; its IRI is
 *     `urn:uuid:<id>`), which is also its concept scheme, so a Thing's
 *     `skos:inScheme` says which universe it is native to;
 *   - a Thing that stands for it (`universeThingId`), whose definition web is
 *     its home: one placement of each of its top-level Things. A universe is
 *     made of its top-level Things the way any Thing is made of its web.
 *
 * In the file they travel in one root block, `universe`:
 *
 *   "universe": {
 *     "@id": "urn:uuid:<universe id>",
 *     "redstring:thing": "<prototype id>",
 *     "prov:wasDerivedFrom": { "@id": "urn:uuid:<origin universe id>" }   // copies only
 *   }
 *
 * A build that predates the block quarantines it into the root `_preserved`
 * and writes it back out, so the id survives a round trip through it; this
 * build takes it back out of `_preserved` on read (redstringFormat.js).
 *
 * Older files have no id. They get one derived from what the file already
 * says about itself (when it was created, and its slug), so every device and
 * every side of a sync merge reading the same file gets the same id and the
 * same universe Thing, and opening a file never changes it. The id is written
 * with the next save.
 *
 * Everything here is a pure function of its arguments, or mutates the plain
 * store-shaped object it is handed (Maps and Sets, not an Immer draft).
 */

import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';

/** Namespace for ids derived here (a random UUID, fixed forever). */
export const UNIVERSE_ID_NAMESPACE = '3f6c1c0e-2b7d-4f0a-9a52-6d1e8c4b7a19';

/** The scheme every file named before universes had ids. Read, never written. */
export const LEGACY_SCHEME_IRI = 'urn:redstring:scheme';

/** The file's root block that carries the universe's identity. */
export const UNIVERSE_BLOCK_KEY = 'universe';

/** How many top-level Things a home web is seeded with at most. */
export const MAX_HOME_SEED = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BASE_PROTOTYPE_IDS = new Set(['base-thing-prototype', 'base-connection-prototype']);

/**
 * A universe id: a UUID in practice (mintUniverseId), though any plain id
 * string is accepted, as with every other id (toIri in redstringFormat.js).
 */
export const isUniverseId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/\s/.test(value);

/** A new universe's id. */
export const mintUniverseId = () => uuidv4();

/** The universe's IRI and concept scheme: `urn:uuid:<id>` (as toIri writes any id). */
export const universeIri = (universeId) => {
  if (!isUniverseId(universeId)) return null;
  return UUID_RE.test(universeId) ? `urn:uuid:${universeId}` : `urn:redstring:id:${encodeURIComponent(universeId)}`;
};

/** The id in a universe IRI, else null. The shared scheme of older files names no universe. */
export const universeIdFromIri = (iri) => {
  if (typeof iri !== 'string' || !iri || iri === LEGACY_SCHEME_IRI) return null;
  if (iri.startsWith('urn:uuid:')) {
    const bare = iri.slice(9);
    return UUID_RE.test(bare) ? bare.toLowerCase() : null;
  }
  if (iri.startsWith('urn:redstring:id:')) {
    try {
      const bare = decodeURIComponent(iri.slice(17));
      return isUniverseId(bare) ? bare : null;
    } catch {
      return null;
    }
  }
  return UUID_RE.test(iri) ? iri.toLowerCase() : null;
};

/**
 * The id an older file gets: derived from its creation time and slug, which
 * every copy of the same file agrees on. With neither, from the ids of its
 * webs. Null when the file says nothing stable about itself (an empty
 * universe with no creation time); the caller mints one then.
 */
export const legacyUniverseId = ({ created, slug, graphIds } = {}) => {
  const parts = [];
  if (typeof created === 'string' && created) parts.push(`created:${created}`);
  if (typeof slug === 'string' && slug) parts.push(`slug:${slug}`);
  if (parts.length === 0) {
    const ids = Array.isArray(graphIds) ? graphIds.filter((id) => typeof id === 'string' && id).sort() : [];
    if (ids.length === 0) return null;
    parts.push(`webs:${ids.join(',')}`);
  }
  return uuidv5(`redstring:legacy-universe:${parts.join('|')}`, UNIVERSE_ID_NAMESPACE);
};

/** The universe Thing's id and its home web's id: derived from the universe's. */
export const universeThingIdsFor = (universeId) => ({
  thingId: uuidv5(`redstring:universe-thing:${universeId}`, UNIVERSE_ID_NAMESPACE),
  homeGraphId: uuidv5(`redstring:universe-home:${universeId}`, UNIVERSE_ID_NAMESPACE)
});

/** A top-level Thing's placement in the home web: derived, so seeding is the same everywhere. */
export const homeInstanceIdFor = (universeId, prototypeId) => (
  uuidv5(`redstring:universe-home-instance:${universeId}:${prototypeId}`, UNIVERSE_ID_NAMESPACE)
);

/**
 * Reads the universe block from a file's root (after migrations), taking it
 * out of the root `_preserved` bag where an older build left it.
 * @param {Object} data   the file, as the importer reads it (mutated: the bag is pruned)
 * @param {Function} takeFromPreserved  (entity, key) => value
 * @returns {{ universeId: string|null, thingId: string|null, derivedFromId: string|null }}
 */
export const readUniverseBlock = (data, takeFromPreserved) => {
  let block = data?.[UNIVERSE_BLOCK_KEY];
  const banked = typeof takeFromPreserved === 'function' ? takeFromPreserved(data, UNIVERSE_BLOCK_KEY) : undefined;
  if (!block || typeof block !== 'object') block = banked;
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    // A file whose root @id is already a universe IRI (written by hand, or by
    // another tool) still says who it is.
    return { universeId: universeIdFromIri(data?.['@id']), thingId: null, derivedFromId: null };
  }
  const thing = block['redstring:thing'];
  const derived = block['prov:wasDerivedFrom'];
  return {
    universeId: universeIdFromIri(block['@id']) || universeIdFromIri(data?.['@id']),
    thingId: typeof thing === 'string' && thing ? thing : null,
    derivedFromId: universeIdFromIri(derived && typeof derived === 'object' ? derived['@id'] : derived)
  };
};

/** The universe block as it's written. Null when the state has no id. */
export const universeBlockFor = (storeState) => {
  const iri = universeIri(storeState?.universeId);
  if (!iri) return null;
  const block = { '@id': iri };
  if (storeState.universeThingId && storeState.nodePrototypes?.has?.(storeState.universeThingId)) {
    block['redstring:thing'] = storeState.universeThingId;
  }
  const derived = universeIri(storeState.universeDerivedFrom);
  if (derived) block['prov:wasDerivedFrom'] = { '@id': derived };
  return block;
};

/** The universe Thing, when the state has one. */
export const universeThingOf = (state) => {
  const id = state?.universeThingId;
  return id ? state.nodePrototypes?.get?.(id) || null : null;
};

/** The universe Thing's home web id, when it has one. */
export const homeGraphIdOf = (state) => {
  const thing = universeThingOf(state);
  const id = Array.isArray(thing?.definitionGraphIds) ? thing.definitionGraphIds[0] : null;
  return id && state.graphs?.has?.(id) ? id : null;
};

/**
 * The Things a universe is made of, for seeding its home web: the defining
 * Things of its open webs, in tab order, then any Thing whose web holds
 * something and that isn't placed in a web (the roots of the composition).
 * Connection types, base types, imported ontology Things and the universe
 * Thing itself never count.
 */
export const topLevelThingIds = (state, { limit = MAX_HOME_SEED, exclude = [] } = {}) => {
  const prototypes = state?.nodePrototypes instanceof Map ? state.nodePrototypes : new Map();
  const graphs = state?.graphs instanceof Map ? state.graphs : new Map();
  const skip = new Set([...BASE_PROTOTYPE_IDS, ...exclude]);
  for (const edge of (state?.edges instanceof Map ? state.edges.values() : [])) {
    if (Array.isArray(edge?.definitionNodeIds)) edge.definitionNodeIds.forEach((id) => skip.add(id));
    if (edge?.typeNodeId) skip.add(edge.typeNodeId);
  }
  const usable = (id) => {
    if (!id || skip.has(id)) return false;
    const prototype = prototypes.get(id);
    if (!prototype || prototype.isOrbitCatalog) return false;
    if (prototype.semanticMetadata?.ontology?.source || prototype.semanticMetadata?.ontologySource) return false;
    return true;
  };

  const out = [];
  const seen = new Set();
  const take = (id) => {
    if (out.length >= limit || seen.has(id) || !usable(id)) return;
    seen.add(id);
    out.push(id);
  };

  for (const graphId of Array.isArray(state?.openGraphIds) ? state.openGraphIds : []) {
    const graph = graphs.get(graphId);
    if (Array.isArray(graph?.definingNodeIds) && graph.definingNodeIds[0]) take(graph.definingNodeIds[0]);
  }

  const placed = new Set();
  for (const graph of graphs.values()) {
    if (!(graph?.instances instanceof Map)) continue;
    for (const instance of graph.instances.values()) {
      if (instance?.prototypeId) placed.add(instance.prototypeId);
    }
  }
  for (const [id, prototype] of prototypes) {
    if (out.length >= limit) break;
    if (placed.has(id)) continue;
    const webs = Array.isArray(prototype?.definitionGraphIds) ? prototype.definitionGraphIds : [];
    if (webs.some((graphId) => graphs.get(graphId)?.instances?.size > 0)) take(id);
  }
  return out;
};

const HOME_SPACING_X = 320;
const HOME_SPACING_Y = 220;

/** Where the n-th of `count` Things sits in a fresh home web: a centred grid. */
export const homePosition = (index, count) => {
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  const row = Math.floor(index / columns);
  const column = index % columns;
  return { x: column * HOME_SPACING_X, y: row * HOME_SPACING_Y };
};

/**
 * Gives a universe its Thing and home web, when it has webs and no Thing yet.
 * Idempotent, and deterministic in the universe id and the state's contents,
 * so two readers of one file make the same Thing.
 *
 * @param {Object} state  plain store-shaped state (mutated)
 * @param {Object} [options]
 * @param {string} [options.name]  the Thing's name (default: the file's title)
 * @returns {boolean} whether it added anything
 */
export const ensureUniverseThing = (state, { name } = {}) => {
  if (!state || !isUniverseId(state.universeId)) return false;
  if (!(state.nodePrototypes instanceof Map) || !(state.graphs instanceof Map)) return false;

  const existing = universeThingOf(state);
  if (existing) return false;
  // Nothing to stand for yet: an empty universe stays empty (an empty one is
  // what tells sync and onboarding that there's nothing here to keep).
  if (state.graphs.size === 0) return false;

  const { thingId, homeGraphId } = universeThingIdsFor(state.universeId);
  // The derived Thing is already here (the file's pointer to it was lost):
  // it's this universe's, so it's adopted as it is.
  if (state.nodePrototypes.has(thingId)) {
    state.universeThingId = thingId;
    return true;
  }
  // An id the file named that's gone (deleted in an older build) is replaced
  // by the derived one; a stale pointer is never followed.
  // Named what the file calls itself. An older file's title is the name of
  // the web it opens on, so where a Thing already has that name the universe
  // is "<title> universe", not a second Thing of the same name.
  const title = (typeof name === 'string' && name.trim()) ? name.trim() : '';
  const taken = title && [...state.nodePrototypes.values()].some((p) => p?.name === title);
  const thingName = !title ? 'Universe' : (taken ? `${title} universe` : title);

  const members = topLevelThingIds(state, { exclude: [thingId] });
  const instances = new Map();
  members.forEach((prototypeId, index) => {
    const id = homeInstanceIdFor(state.universeId, prototypeId);
    instances.set(id, { id, prototypeId, ...homePosition(index, members.length), scale: 1 });
  });

  if (!state.graphs.has(homeGraphId)) {
    state.graphs.set(homeGraphId, {
      id: homeGraphId,
      name: thingName,
      description: '',
      instances,
      groups: new Map(),
      edgeIds: [],
      definingNodeIds: [thingId]
    });
  }
  state.nodePrototypes.set(thingId, {
    id: thingId,
    name: thingName,
    description: '',
    color: '#8B0000',
    typeNodeId: null,
    definitionGraphIds: [homeGraphId],
    isSpecificityChainNode: false,
    hasSpecificityChain: false
  });
  state.universeThingId = thingId;
  return true;
};

const renameIn = (list, from, to) => (Array.isArray(list) ? list.map((id) => (id === from ? to : id)) : list);

/**
 * Re-keys the universe Thing and its home web to the ids derived from a new
 * universe id (Make a Copy): the copy is another universe, so the Thing that
 * stands for it must be another Thing. Every Thing it is made of keeps its id.
 * Mutates the plain state. Returns whether anything moved.
 */
export const rekeyUniverseThing = (state, newUniverseId) => {
  const thing = universeThingOf(state);
  if (!thing || !isUniverseId(newUniverseId)) return false;
  const oldThingId = thing.id;
  const oldHomeId = homeGraphIdOf(state);
  const { thingId, homeGraphId } = universeThingIdsFor(newUniverseId);
  if (oldThingId === thingId) return false;

  // The Thing
  state.nodePrototypes.delete(oldThingId);
  const graphIdMap = (id) => (id === oldHomeId ? homeGraphId : id);
  state.nodePrototypes.set(thingId, {
    ...thing,
    id: thingId,
    definitionGraphIds: (thing.definitionGraphIds || []).map(graphIdMap)
  });

  // Its home web
  if (oldHomeId) {
    const home = state.graphs.get(oldHomeId);
    state.graphs.delete(oldHomeId);
    state.graphs.set(homeGraphId, { ...home, id: homeGraphId, definingNodeIds: renameIn(home.definingNodeIds, oldThingId, thingId) });
    state.openGraphIds = renameIn(state.openGraphIds, oldHomeId, homeGraphId);
    if (state.expandedGraphIds instanceof Set && state.expandedGraphIds.has(oldHomeId)) {
      state.expandedGraphIds = new Set([...state.expandedGraphIds].map(graphIdMap));
    }
    if (state.savedGraphIds instanceof Set && state.savedGraphIds.has(oldHomeId)) {
      state.savedGraphIds = new Set([...state.savedGraphIds].map(graphIdMap));
    }
    if (state.activeGraphId === oldHomeId) state.activeGraphId = homeGraphId;
  }

  // Anything that points at the Thing
  for (const [id, prototype] of state.nodePrototypes) {
    let next = prototype;
    if (prototype.typeNodeId === oldThingId) next = { ...next, typeNodeId: thingId };
    if (prototype.abstractionChains && typeof prototype.abstractionChains === 'object') {
      const chains = {};
      let changed = false;
      for (const [dimension, chain] of Object.entries(prototype.abstractionChains)) {
        chains[dimension] = renameIn(chain, oldThingId, thingId);
        if (chains[dimension] !== chain && Array.isArray(chain) && chain.includes(oldThingId)) changed = true;
      }
      if (changed) next = { ...next, abstractionChains: chains };
    }
    if (next !== prototype) state.nodePrototypes.set(id, next);
  }
  for (const graph of state.graphs.values()) {
    if (Array.isArray(graph.definingNodeIds) && graph.definingNodeIds.includes(oldThingId)) {
      graph.definingNodeIds = renameIn(graph.definingNodeIds, oldThingId, thingId);
    }
    if (graph.instances instanceof Map) {
      for (const [instanceId, instance] of graph.instances) {
        if (instance?.prototypeId === oldThingId) graph.instances.set(instanceId, { ...instance, prototypeId: thingId });
      }
    }
    if (graph.groups instanceof Map) {
      for (const [groupId, group] of graph.groups) {
        if (group?.linkedNodePrototypeId === oldThingId) graph.groups.set(groupId, { ...group, linkedNodePrototypeId: thingId });
      }
    }
  }
  if (state.edges instanceof Map) {
    for (const [edgeId, edge] of state.edges) {
      let next = edge;
      if (edge.typeNodeId === oldThingId) next = { ...next, typeNodeId: thingId };
      if (Array.isArray(edge.definitionNodeIds) && edge.definitionNodeIds.includes(oldThingId)) {
        next = { ...next, definitionNodeIds: renameIn(edge.definitionNodeIds, oldThingId, thingId) };
      }
      if (next !== edge) state.edges.set(edgeId, next);
    }
  }
  if (state.savedNodeIds instanceof Set && state.savedNodeIds.has(oldThingId)) {
    state.savedNodeIds = new Set([...state.savedNodeIds].map((id) => (id === oldThingId ? thingId : id)));
  }
  if (state.activeDefinitionNodeId === oldThingId) state.activeDefinitionNodeId = thingId;
  state.universeThingId = thingId;
  return true;
};

/**
 * Makes the state another universe derived from the one it was: a new id,
 * the old one recorded as its origin, and its universe Thing re-keyed.
 * Mutates the plain state.
 */
export const deriveNewUniverse = (state) => {
  const originId = isUniverseId(state?.universeId) ? state.universeId : null;
  const universeId = mintUniverseId();
  rekeyUniverseThing(state, universeId);
  state.universeId = universeId;
  state.universeDerivedFrom = originId;
  return universeId;
};

/**
 * Another universe's state without the Thing that stands for it and its home
 * web, for merging it into this one: what it's made of comes in, but it
 * doesn't bring a second universe Thing (a placed universe is a later step).
 * Returns the state itself when there's nothing to leave out.
 */
export const withoutUniverseThing = (state, { keepThingId = null } = {}) => {
  const thingId = state?.universeThingId;
  if (!thingId || thingId === keepThingId || !(state.nodePrototypes instanceof Map)) return state;
  const thing = state.nodePrototypes.get(thingId);
  if (!thing) return state;
  const homeIds = new Set((thing.definitionGraphIds || []).filter((id) => {
    const graph = state.graphs?.get?.(id);
    return Array.isArray(graph?.definingNodeIds) && graph.definingNodeIds.length === 1 && graph.definingNodeIds[0] === thingId;
  }));
  const nodePrototypes = new Map(state.nodePrototypes);
  nodePrototypes.delete(thingId);
  const graphs = new Map(state.graphs instanceof Map ? state.graphs : []);
  homeIds.forEach((id) => graphs.delete(id));
  const keepGraph = (id) => !homeIds.has(id);
  return {
    ...state,
    nodePrototypes,
    graphs,
    openGraphIds: Array.isArray(state.openGraphIds) ? state.openGraphIds.filter(keepGraph) : state.openGraphIds,
    expandedGraphIds: state.expandedGraphIds instanceof Set ? new Set([...state.expandedGraphIds].filter(keepGraph)) : state.expandedGraphIds,
    savedGraphIds: state.savedGraphIds instanceof Set ? new Set([...state.savedGraphIds].filter(keepGraph)) : state.savedGraphIds,
    savedNodeIds: state.savedNodeIds instanceof Set ? new Set([...state.savedNodeIds].filter((id) => id !== thingId)) : state.savedNodeIds,
    universeThingId: null
  };
};

/** Names the universe Thing (and its home web). Mutates the plain state. */
export const nameUniverseThing = (state, name) => {
  const thing = universeThingOf(state);
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!thing || !clean) return false;
  state.nodePrototypes.set(thing.id, { ...thing, name: clean });
  const homeId = homeGraphIdOf(state);
  if (homeId) state.graphs.set(homeId, { ...state.graphs.get(homeId), name: clean });
  return true;
};
