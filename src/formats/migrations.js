/**
 * Redstring format migration ledger (decision D2 of the v3→v4 refactor).
 *
 * A single, append-only, ORDERED list of pure migration steps. `runMigrations`
 * walks from a file's detected version up to the current version, applying each
 * step in order, then guarantees the canonical top-level shape so the importer
 * never has to branch on which sections to read.
 *
 * Rules for this file (see documentation/data-format/FORMAT_REFACTOR_PLAN.md §0):
 *   - Migration functions are PURE: no I/O, no store access, no `Date.now()`
 *     (timestamps are injected via the `now` argument).
 *   - Never edit a shipped step's behavior — append a new step instead.
 *   - This module must not import from redstringFormat.js (would be circular);
 *     it is intentionally self-contained. `documentShape.js` and
 *     `formatChanges.js` are the exceptions: they have no imports of their
 *     own, precisely so both can use them.
 */

import { hasRedstringMarkers, notARedstringDocument } from './documentShape.js';
import { changeOwnedKeysWithAliases, changeOwnedKeyRevisions, pendingChangeMigrations } from './formatChanges.js';

// Normalize a version string ("redstring-v2.0.0-semantic" / "2.0.0-semantic")
// to its detected form, and to a coarse integer "stage" (major version) used to
// decide which steps still need to run. Stage is robust to suffix variants like
// "2.0.0" vs "2.0.0-semantic".
const stripPrefix = (v) =>
  typeof v === 'string' && v.startsWith('redstring-v') ? v.replace('redstring-v', '') : v;

/**
 * The detected version, or `null` when the object is not a Redstring document
 * at all.
 *
 * The `|| '1.0.0'` default used to apply to ANY object, which is how a GitHub
 * contents-API envelope became a valid, empty, freshly-"migrated" universe on
 * 2026-09-12. The default now applies only to objects that carry a known data
 * section — i.e. genuine v1 flat files, which have no format field.
 */
export const detectFormatVersion = (data) => {
  if (!hasRedstringMarkers(data)) return null;
  return stripPrefix(data?.format || data?.metadata?.version || '1.0.0');
};

const stageOf = (version) => {
  const major = parseInt(String(stripPrefix(version)), 10);
  return Number.isFinite(major) ? major : 1;
};

// Prefer structuredClone (preserves Infinity/NaN/undefined) over a JSON clone,
// which would silently coerce them. Falls back to JSON only on ancient runtimes.
const clone = (data) =>
  typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data));

/**
 * Guarantee the canonical top-level sections exist and are populated, drawing
 * from (in priority order) the canonical sections, the legacy block, or the v1
 * flat top-level. Idempotent: a fully-canonical document is returned unchanged.
 *
 * This is what lets `importFromRedstring` read a single shape — the historical
 * three-way "prototypeSpace vs legacy vs flat" branch lives here now.
 */
export const ensureCanonicalSections = (data) => {
  if (data?.prototypeSpace?.prototypes && data?.spatialGraphs?.graphs) {
    return data; // already canonical — leave verbatim
  }

  const prototypes =
    data?.prototypeSpace?.prototypes || data?.legacy?.nodePrototypes || data?.nodePrototypes || {};
  const graphs =
    data?.spatialGraphs?.graphs || data?.legacy?.graphs || data?.graphs || {};
  const edges =
    data?.relationships?.edges || data?.legacy?.edges || data?.edges || {};

  return {
    ...data,
    prototypeSpace: { ...(data?.prototypeSpace || {}), prototypes },
    spatialGraphs: { ...(data?.spatialGraphs || {}), graphs },
    relationships: { ...(data?.relationships || {}), edges }
  };
};

/**
 * Quarantine whitelists (decision D1).
 *
 * Each set is a frozen base list (the keys known before the format change
 * ledger) plus the top-level keys the records in formatChanges.js add. A new
 * field is declared there, not here: listing it in a record is what makes it
 * known. Leave the base lists alone.
 * "Known" keys are the union of what the
 * exporter emits and what the importer reads for each entity type, across both
 * the semantic (redstring:/rdfs:/owl:) and legacy-flat spellings. Any top-level
 * key on an entity that is NOT here is treated as unknown future data and moved
 * verbatim into that entity's `_preserved[detectedVersion]` bag rather than
 * dropped. Only top-level entity keys are inspected — nested objects are opaque.
 *
 * Append a key here when the exporter/importer starts consuming it; never remove
 * one (that would start quarantining data older files legitimately carry).
 */
const BASE_ROOT_KEYS = [
  '@context', '@type', '@id', 'format', 'metadata',
  'prototypeSpace', 'spatialGraphs', 'relationships',
  'graphs', 'nodePrototypes', 'edges', 'edgePrototypes', // duplicate top-level mirrors (until P1.5)
  'globalSpatialContext', 'userInterface', 'legacy',
  'graphLayouts', 'graphSummaries', '_preserved'
];

const BASE_PROTOTYPE_KEYS = [
  // semantic (emitted)
  '@type', '@id', 'rdfs:label', 'rdfs:comment', 'name', 'description',
  'rdfs:seeAlso', 'rdfs:isDefinedBy', 'rdfs:subClassOf',
  'owl:sameAs', 'owl:equivalentClass',
  'redstring:spatialContext', 'redstring:visualProperties',
  'redstring:definitionGraphIds', 'redstring:bio', 'redstring:conjugation',
  'redstring:typeNodeId', 'redstring:citations', 'redstring:cognitiveProperties',
  'redstring:abstractionChains', 'redstring:agentConfig', 'redstring:semanticMetadata',
  'redstring:isSpecificityChainNode', 'redstring:hasSpecificityChain', 'redstring:createdAt',
  'isSpecificityChainNode', 'hasSpecificityChain', 'createdAt',
  // Content-addressed full-resolution image. Deliberately top-level
  // rather than inside redstring:visualProperties — see the long note at the
  // emission site in redstringFormat.js. Being listed here is what stops a
  // CURRENT build from quarantining its own field; being top-level at all is
  // what lets an OLDER build quarantine it into _preserved instead of dropping
  // it, so the ref survives a round trip through a client that predates it.
  'redstring:imageRef', 'redstring:imageRefExt', 'imageRef', 'imageRefExt',
  // SKOS + PROV emitted by Phase 2 (P2.4/P2.5/P2.6) — recognized, not quarantined
  'skos:prefLabel', 'skos:altLabel', 'skos:inScheme', 'skos:broader',
  'skos:closeMatch', 'skos:exactMatch',
  'prov:wasAttributedTo', 'prov:generatedAtTime',
  // legacy flat (read)
  'id', 'x', 'y', 'scale', 'color', 'imageSrc', 'thumbnailSrc', 'imageAspectRatio',
  'semanticMetadata', 'externalLinks', 'equivalentClasses', 'citations',
  'definitionGraphIds', 'bio', 'conjugation', 'typeNodeId', 'abstractionChains',
  'personalMeaning', 'cognitiveAssociations', 'agentConfig',
  // ancient legacy nested groupings (read via destructure)
  'spatial', 'media', 'cognitive', 'semantic',
  '_preserved'
];

const BASE_INSTANCE_KEYS = [
  // semantic (emitted)
  '@type', '@id', 'rdf:type', 'rdfs:label', 'rdfs:comment',
  'redstring:containedIn', 'redstring:spatialContext', 'redstring:visualProperties',
  'redstring:prototypeId', 'redstring:isGroupAnchor', 'redstring:anchorForGroupId',
  'redstring:openDefinition', 'redstring:labels', 'redstring:format', 'redstring:linkedFormat',
  'redstring:formulaSize',
  // legacy flat (read)
  'id', 'prototypeId', 'name', 'description', 'x', 'y', 'scale', 'sizeMul',
  'expanded', 'visible', 'isGroupAnchor', 'anchorForGroupId',
  '_preserved'
];

const BASE_GRAPH_KEYS = [
  // semantic (emitted)
  '@type', '@id', 'rdfs:label', 'rdfs:comment',
  'redstring:definingNodeIds', 'redstring:edgeIds', 'redstring:panOffset',
  'redstring:zoomLevel', 'redstring:instances', 'redstring:groups',
  'redstring:visualProperties',
  'redstring:directed', 'redstring:color', 'redstring:picture', 'redstring:createdAt',
  'redstring:edges',  // v4: graph-scoped edge map (D10/P3.1)
  // legacy flat (read)
  'id', 'name', 'description', 'definingNodeIds', 'edgeIds', 'instances',
  'groups', 'panOffset', 'zoomLevel', 'directed', 'color', 'picture', 'createdAt',
  '_preserved'
];

const BASE_EDGE_KEYS = [
  // dual native+RDF format (emitted/read)
  'id', 'sourceId', 'destinationId', 'name', 'description', 'typeNodeId',
  'definitionNodeIds', 'directionality', 'rdfStatements',
  'sourceVia', 'destinationVia',
  'sourcePrototypeId', 'destinationPrototypeId', 'predicatePrototypeId',
  // old RDF Statement format (read)
  '@type', 'subject', 'predicate', 'object', 'originalSourceId', 'originalDestinationId',
  // semanticMetadata + PROV emitted by P2.6 for wizard-authored edges
  'redstring:semanticMetadata', 'semanticMetadata',
  'prov:wasAttributedTo', 'prov:generatedAtTime',
  '_preserved'
];

// Groups were never quarantined before the ledger: the exporter rebuilds each
// group from named store fields, so a group field an older build didn't know
// was dropped by it. From format-tracking on, unknown group keys are banked
// like every other entity's.
const BASE_GROUP_KEYS = [
  // semantic (emitted)
  '@type', '@id', 'rdfs:label', 'rdfs:comment', 'rdfs:member',
  'redstring:color', 'redstring:memberInstanceIds', 'redstring:semanticMetadata',
  'redstring:linkedNodePrototypeId', 'redstring:linkedDefinitionIndex',
  'redstring:hasCustomLayout', 'redstring:anchorInstanceId',
  // legacy flat (read)
  'id', 'name', 'description', 'color', 'memberInstanceIds', 'semanticMetadata',
  'linkedNodePrototypeId', 'linkedDefinitionIndex', 'hasCustomLayout', 'anchorInstanceId',
  '_preserved'
];

const known = (base, on) => new Set([...base, ...changeOwnedKeysWithAliases(on)]);

export const KNOWN_ROOT_KEYS = known(BASE_ROOT_KEYS, 'root');
export const KNOWN_PROTOTYPE_KEYS = known(BASE_PROTOTYPE_KEYS, 'prototype');
export const KNOWN_INSTANCE_KEYS = known(BASE_INSTANCE_KEYS, 'instance');
export const KNOWN_GRAPH_KEYS = known(BASE_GRAPH_KEYS, 'graph');
export const KNOWN_GROUP_KEYS = known(BASE_GROUP_KEYS, 'group');
export const KNOWN_EDGE_KEYS = known(BASE_EDGE_KEYS, 'edge');

// The keys a record owns, per entity: the ones the restore step may take back
// out of a `_preserved` bag an older build put them in.
const OWNED_KEYS = Object.fromEntries(
  ['root', 'prototype', 'instance', 'graph', 'group', 'edge'].map((on) => [on, changeOwnedKeyRevisions(on)])
);

const isPlainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

/**
 * Take a record's keys back out of an entity's `_preserved` bag.
 *
 * A build that predates a record banks that record's top-level keys into
 * `_preserved[itsVersion]` and writes them back out there. This build knows
 * them, so they belong at the top level again: a banked key moves back up when
 * the top level lacks it. A banked copy is always removed from the bag, so a
 * stale copy can't ride along and come back after the field is changed or
 * cleared.
 *
 * When the file's writer knew the record (its formatRevision is at or past the
 * record's), a banked copy can only be stale, so it is dropped and not moved up.
 *
 * Returns the same reference when there is nothing to do.
 */
const restoreOwnedKeys = (entity, ownedKeys, fileRevision) => {
  if (!isPlainObject(entity) || !isPlainObject(entity._preserved) || !ownedKeys || ownedKeys.size === 0) return entity;
  const writerKnew = (key) => Number.isInteger(fileRevision) && fileRevision >= ownedKeys.get(key);

  let changed = false;
  const lifted = {};
  const bag = {};
  for (const [bucketKey, bucket] of Object.entries(entity._preserved)) {
    if (!isPlainObject(bucket)) { bag[bucketKey] = bucket; continue; }
    let rest = null;
    for (const [key, value] of Object.entries(bucket)) {
      if (ownedKeys.has(key)) {
        changed = true;
        if (!(key in entity) && !(key in lifted) && !writerKnew(key)) lifted[key] = value;
        if (!rest) rest = { ...bucket };
        delete rest[key];
      }
    }
    if (!rest) bag[bucketKey] = bucket;
    else if (Object.keys(rest).length > 0) bag[bucketKey] = rest;
  }
  if (!changed) return entity;

  const { _preserved: _old, ...withoutBag } = entity;
  const out = { ...withoutBag, ...lifted };
  if (Object.keys(bag).length > 0) out._preserved = bag;
  return out;
};

/**
 * Split one entity's top-level keys into known (kept) and unknown (moved into
 * `_preserved[version]`). Returns the SAME reference when nothing is unknown;
 * otherwise a new object sharing value references (no deep clone, so Infinity/
 * NaN survive). Any pre-existing `_preserved` bag is merged, not overwritten.
 */
const quarantineKeys = (entity, knownKeys, version, ownedKeys = null, fileRevision = null) => {
  if (!entity || typeof entity !== 'object' || Array.isArray(entity)) return entity;
  entity = restoreOwnedKeys(entity, ownedKeys, fileRevision);

  const kept = {};
  const unknown = {};
  let hasUnknown = false;
  for (const [key, value] of Object.entries(entity)) {
    if (key === '_preserved') continue; // handled below
    if (knownKeys.has(key)) kept[key] = value;
    else { unknown[key] = value; hasUnknown = true; }
  }

  const existing = entity._preserved && typeof entity._preserved === 'object' ? entity._preserved : null;
  if (!hasUnknown) return entity; // nothing to move — leave verbatim

  return {
    ...kept,
    _preserved: {
      ...(existing || {}),
      [version]: { ...((existing && existing[version]) || {}), ...unknown }
    }
  };
};

/**
 * Walk the canonical structure and quarantine unknown top-level keys on the file
 * root, every prototype, graph, group, instance, and edge. Pure: builds fresh
 * container objects, never mutates the input, shares leaf values.
 *
 * Before quarantining, each entity's record-owned keys are taken back out of
 * any `_preserved` bag an older build put them in (see restoreOwnedKeys).
 * `fileRevision` is the file's metadata.formatRevision, when it has one.
 */
export const quarantineUnknownFields = (data, version, { fileRevision = null } = {}) => {
  if (!data || typeof data !== 'object') return data;
  const q = (entity, knownKeys, on) => quarantineKeys(entity, knownKeys, version, OWNED_KEYS[on], fileRevision);

  let out = q(data, KNOWN_ROOT_KEYS, 'root');
  if (out === data) out = { ...data }; // ensure we never mutate the caller's object

  if (out.prototypeSpace?.prototypes && typeof out.prototypeSpace.prototypes === 'object') {
    const next = {};
    for (const [id, proto] of Object.entries(out.prototypeSpace.prototypes)) {
      next[id] = q(proto, KNOWN_PROTOTYPE_KEYS, 'prototype');
    }
    out.prototypeSpace = { ...out.prototypeSpace, prototypes: next };
  }

  const mapEach = (collection, knownKeys, on) => {
    const next = {};
    for (const [id, entity] of Object.entries(collection)) next[id] = q(entity, knownKeys, on);
    return next;
  };

  if (out.spatialGraphs?.graphs && typeof out.spatialGraphs.graphs === 'object') {
    const nextGraphs = {};
    for (const [gid, graph] of Object.entries(out.spatialGraphs.graphs)) {
      let g = q(graph, KNOWN_GRAPH_KEYS, 'graph');
      const own = () => { if (g === graph) g = { ...graph }; }; // avoid mutating the input graph
      for (const instKey of ['redstring:instances', 'instances']) {
        const instances = g?.[instKey];
        if (isPlainObject(instances)) {
          own();
          g[instKey] = mapEach(instances, KNOWN_INSTANCE_KEYS, 'instance');
        }
      }
      for (const groupKey of ['redstring:groups', 'groups']) {
        const groups = g?.[groupKey];
        if (isPlainObject(groups)) {
          own();
          g[groupKey] = mapEach(groups, KNOWN_GROUP_KEYS, 'group');
        }
      }
      // v4: quarantine unknown keys on graph-scoped edges (D10/P3.3).
      const graphEdges = g?.['redstring:edges'];
      if (isPlainObject(graphEdges)) {
        own();
        g['redstring:edges'] = mapEach(graphEdges, KNOWN_EDGE_KEYS, 'edge');
      }
      nextGraphs[gid] = g;
    }
    out.spatialGraphs = { ...out.spatialGraphs, graphs: nextGraphs };
  }

  if (out.relationships?.edges && typeof out.relationships.edges === 'object') {
    out.relationships = { ...out.relationships, edges: mapEach(out.relationships.edges, KNOWN_EDGE_KEYS, 'edge') };
  }

  return out;
};

/**
 * The migration ledger. ORDERED and append-only. Each step is pure and reshapes
 * data toward the next version's canonical shape.
 *
 * Historical note on the existing steps:
 *   - 1.0.0 → 2.0.0-semantic was a STRUCTURAL change (flat top-level → separated
 *     prototypeSpace / spatialGraphs / relationships). That reshape is performed
 *     by ensureCanonicalSections, which `runMigrations` applies after the walk.
 *   - 2.0.0-semantic → 3.0.0 was metadata-only (additive versioning fields). The
 *     metadata bookkeeping is centralized in `runMigrations`.
 * Both steps therefore carry no per-step body today; the structure is in place
 * for the future 3.0.0 → 4.0.0 step (P3.3), which will have real reshaping.
 *
 * Note on 4.0.0 → 4.1.0 (per-instance node size): intentionally NO ledger step.
 * `stageOf` keys on the MAJOR version only, so a minor bump within v4 is never
 * selected here — and none is needed: 4.1.0 adds one additive, optional field
 * (redstring:sizeMultiplier in an instance's visualProperties). A 4.0.0 file simply
 * lacks it → the reader leaves sizeMul undefined → the node renders at Medium (1.0).
 * So a 4.0.0 file takes the runMigrations fast path unchanged and re-stamps to 4.1.0
 * on the next save.
 *
 * Note on content-addressed images (redstring:imageRef): no ledger step AND no
 * version bump. It adds two optional top-level prototype fields and never removes
 * the inline redstring:imageSrc they can stand in for — both forms stay readable
 * indefinitely, so a file carrying refs is still a valid 4.1.0 file and takes the
 * fast path untouched. The version stayed put on purpose: validateFormatVersion
 * hard-throws on a file newer than the reading app, so bumping would have locked
 * every already-deployed build out of the file entirely.
 *
 * The real work there is a CONTENT migration, not a format one: existing inline
 * base64 has to be uploaded as blobs and swapped for refs. That cannot live here —
 * this module is pure, synchronous JSON→JSON, and the migration needs network
 * writes. It runs instead in GitSyncEngine._externalizeImages, lazily and
 * per-prototype on each commit, so a universe can sit half-migrated indefinitely
 * with no ill effect and a failure only leaves that one image inline.
 */
export const MIGRATIONS = [
  {
    from: '1.0.0',
    to: '2.0.0-semantic',
    migrate(data) {
      // Flat → separated sections; handled uniformly by ensureCanonicalSections.
      return ensureCanonicalSections(data);
    }
  },
  {
    from: '2.0.0-semantic',
    to: '3.0.0',
    migrate(data) {
      // Additive versioning only — metadata stamped by runMigrations.
      return data;
    }
  },
  {
    from: '3.0.0',
    to: '4.0.0',
    migrate(data) {
      // D10 (P3.3): relocate edges from `relationships.edges` into each graph's
      // `redstring:edges` map. `relationships` section is then removed.
      //
      // Assignment priority:
      //   1. graph.redstring:edgeIds / graph.edgeIds (authoritative)
      //   2. instance containment — infer from sourceId/destinationId
      //      (fallback for older files missing edgeIds)
      //   3. truly unassignable → _preserved['3.0.0']._unownedEdges
      const edges = data?.relationships?.edges || {};
      const graphs = data?.spatialGraphs?.graphs || {};

      // Primary: edgeId → graphId from each graph's edgeIds lists.
      const edgeToGraphId = {};
      for (const [gid, graph] of Object.entries(graphs)) {
        const edgeIds = graph['redstring:edgeIds'] || graph.edgeIds || [];
        for (const eid of edgeIds) {
          edgeToGraphId[eid] = gid;
        }
      }

      // Fallback: instanceId → graphId for edges absent from edgeIds lists.
      const instanceToGraphId = {};
      for (const [gid, graph] of Object.entries(graphs)) {
        const instances = graph['redstring:instances'] || graph.instances || {};
        for (const iid of Object.keys(instances)) {
          instanceToGraphId[iid] = gid;
        }
      }

      const graphEdgeBuckets = {};
      for (const gid of Object.keys(graphs)) {
        graphEdgeBuckets[gid] = {};
      }

      const unownedEdges = {};
      for (const [eid, edge] of Object.entries(edges)) {
        let gid = edgeToGraphId[eid];
        if (gid == null) {
          gid = instanceToGraphId[edge.sourceId] || instanceToGraphId[edge.destinationId];
        }
        if (gid != null && graphEdgeBuckets[gid]) {
          graphEdgeBuckets[gid][eid] = edge;
        } else {
          unownedEdges[eid] = edge;
        }
      }

      const nextGraphs = {};
      for (const [gid, graph] of Object.entries(graphs)) {
        nextGraphs[gid] = { ...graph, 'redstring:edges': graphEdgeBuckets[gid] };
      }

      const result = {
        ...data,
        spatialGraphs: { ...data.spatialGraphs, graphs: nextGraphs }
      };
      delete result.relationships;

      if (Object.keys(unownedEdges).length > 0) {
        result._preserved = {
          ...(data._preserved || {}),
          '3.0.0': {
            ...((data._preserved || {})['3.0.0'] || {}),
            _unownedEdges: unownedEdges
          }
        };
      }

      return result;
    }
  }
];

/**
 * Walk the ledger from a file's detected version up to the latest version,
 * applying each not-yet-applied step in order, then canonicalize the shape.
 *
 * @param {Object} data - parsed .redstring document (plain JSON)
 * @param {Object} [opts]
 * @param {string|null} [opts.now] - ISO timestamp to stamp on migrated metadata
 *   (injected for purity/determinism; pass a fixed value in tests)
 * @returns {{ data: Object, applied: string[], upgraded: string[] }} migrated
 *   data, the list of applied step labels (e.g. ['1.0.0→2.0.0-semantic',
 *   '2.0.0-semantic→3.0.0']), and the ids of the format change records whose
 *   migrate ran
 */
export function runMigrations(data, { now = null } = {}) {
  const startVersion = detectFormatVersion(data);
  // Unrecognizable input is never "a v1 file we can walk forward" — migrating
  // it would manufacture an empty universe out of whatever was handed in.
  if (startVersion === null) throw notARedstringDocument(data);
  const startStage = stageOf(startVersion);
  const steps = MIGRATIONS.filter((step) => startStage < stageOf(step.to));

  // Fast path: no version change. Canonicalize defensively (returns the same
  // reference when already canonical) WITHOUT cloning — this preserves the
  // input verbatim, including non-JSON values like Infinity/NaN that a clone
  // would coerce, and avoids cloning large current-version files on every load.
  // Quarantine still runs so unknown future fields (e.g. a v4 file opened by an
  // older install) survive instead of being dropped.
  const fileRevision = Number.isInteger(data?.metadata?.formatRevision) ? data.metadata.formatRevision : null;
  if (steps.length === 0) {
    const canonical = ensureCanonicalSections(data);
    const quarantined = quarantineUnknownFields(canonical, startVersion, { fileRevision });
    const { data: upgradedData, upgraded } = runChangeMigrations(quarantined, fileRevision, now);
    return { data: upgradedData, applied: [], upgraded };
  }

  // Migration path: clone first so step transforms and metadata stamping never
  // mutate the caller's object. Canonicalize before the loop so legacy-block-only
  // files (which use legacy.graphs / legacy.edges) are elevated to canonical
  // sections before the 3→4 step tries to read spatialGraphs.graphs.
  let working = ensureCanonicalSections(clone(data));
  const applied = [];
  let finalTo = startVersion;

  for (const step of steps) {
    working = step.migrate(working, { now });
    applied.push(`${step.from}→${step.to}`);
    finalTo = step.to;
  }

  working = ensureCanonicalSections(working);
  working = quarantineUnknownFields(working, startVersion, { fileRevision });
  const changeResult = runChangeMigrations(working, fileRevision, now);
  working = changeResult.data;

  working.metadata = { ...(working.metadata || {}) };
  working.metadata.version = finalTo;
  working.metadata.migrated = true;
  working.metadata.originalVersion = startVersion;
  working.metadata.migrationDate = now;
  working.metadata.migrationsApplied = applied;
  working.format = `redstring-v${finalTo}`;

  return { data: working, applied, upgraded: changeResult.upgraded };
}

/**
 * Run the `migrate` of every format change record newer than the file's
 * formatRevision (formatChanges.js). Those are content upgrades within a major
 * version, after the shape is canonical and the quarantine has run. Each is
 * pure and idempotent, so a file an older build re-saved can safely meet one
 * again. Returns the record ids that ran.
 */
const runChangeMigrations = (data, fileRevision, now) => {
  const pending = pendingChangeMigrations(fileRevision);
  if (pending.length === 0) return { data, upgraded: [] };
  let working = clone(data);
  for (const change of pending) working = change.migrate(working, { now });
  return { data: working, upgraded: pending.map((change) => change.id) };
};
