/**
 * The format change ledger: one record for every change to what a .redstring
 * file can hold.
 *
 * This is the single place a new file field is declared. Everything else reads
 * from it:
 *   - the quarantine whitelists in migrations.js (a record's top-level keys are
 *     known, so this build never banks its own field into `_preserved`)
 *   - the restore step (a record's key that an older build banked into
 *     `_preserved` is moved back where it belongs on the next read)
 *   - the export, which writes `metadata.features` (the records this file
 *     uses), `metadata.formatRevision` (the newest record the writer knew) and
 *     `metadata.minReaderVersion` (the oldest format that can open it)
 *   - the reader, which tells the person when a file uses features this build
 *     doesn't know, instead of refusing it
 *   - test/formats/formatChanges.test.js, which loads every record's sample
 *     file from test/fixtures/format-changes/ on every run
 *
 * How to add a change: documentation/data-format/FORMAT_CHANGES.md.
 *
 * Rules:
 *   - Append only. Never edit a shipped record's `id`, `fields` or `migrate`;
 *     a correction is a new record.
 *   - `revision` is the record's position, counting from 1, with no gaps.
 *   - Additive, optional fields keep the current `version`. Bump `version`
 *     only for a breaking change, and then only the MAJOR, with a step in
 *     MIGRATIONS (migrations.js) and `breaking: true` here.
 *   - Put a new field at the TOP LEVEL of its entity (`key` without `inside`).
 *     Only top-level keys are banked into `_preserved` by builds that predate
 *     them; a key `inside` a block that the exporter rebuilds is dropped by
 *     those builds. `inside` is for describing older fields honestly.
 *   - `migrate`, when given, is pure, synchronous, JSON in and JSON out, and
 *     idempotent: it runs on files whose `formatRevision` is below the record's,
 *     and a file an older build re-saved can arrive at it twice.
 *
 * This module has no imports, so migrations.js and redstringFormat.js can both
 * use it without a cycle.
 *
 * Field `on` values: 'root' (the file's top level), 'prototype' (a Thing),
 * 'graph' (a web), 'group', 'instance' (a node), 'edge' (a connection).
 */

export const FORMAT_CHANGES = [
  {
    revision: 1,
    id: 'v4-dataset',
    date: '2026-06-21',
    release: 'v0.7.0',
    version: '4.0.0',
    breaking: true,
    summary: 'The v4 dataset shape: prototypeSpace and spatialGraphs as RDF named graphs, connections inside their web, SKOS and PROV terms.',
    fields: [],
    fixture: 'v4-dataset.redstring'
  },
  {
    revision: 2,
    id: 'universe-slug',
    date: '2026-07-06',
    release: 'v0.9.0',
    version: '4.0.0',
    summary: 'metadata.universeSlug names the universe a file belongs to, so a same-named file from another universe is never adopted as a save target.',
    fields: [{ on: 'root', inside: 'metadata', key: 'universeSlug' }],
    fixture: 'universe-slug.redstring'
  },
  {
    revision: 3,
    id: 'connection-types',
    date: '2026-07-07',
    release: 'v0.9.0',
    version: '4.0.0',
    summary: 'Top-level edgePrototypes: custom connection types travel with the file.',
    fields: [{ on: 'root', key: 'edgePrototypes' }],
    fixture: 'connection-types.redstring'
  },
  {
    revision: 4,
    id: 'web-properties',
    date: '2026-07-07',
    release: 'v0.9.0',
    version: '4.0.0',
    summary: 'A web keeps redstring:directed, redstring:color, redstring:picture and redstring:createdAt.',
    fields: [
      { on: 'graph', key: 'redstring:directed' },
      { on: 'graph', key: 'redstring:color' },
      { on: 'graph', key: 'redstring:picture' },
      { on: 'graph', key: 'redstring:createdAt' }
    ],
    fixture: 'web-properties.redstring'
  },
  {
    revision: 5,
    id: 'node-size',
    date: '2026-07-24',
    release: 'v0.9.1',
    version: '4.1.0',
    summary: 'Per-node size: redstring:sizeMultiplier in an instance\'s visualProperties (absent means 1). The version went to 4.1.0 with it.',
    fields: [{ on: 'instance', inside: 'redstring:visualProperties', key: 'redstring:sizeMultiplier' }],
    fixture: 'node-size.redstring'
  },
  {
    revision: 6,
    id: 'empty-placeholder-origin',
    date: '2026-08-05',
    release: 'v0.10.0',
    version: '4.1.0',
    summary: 'A group remembers where an empty definition placeholder came from (redstring:emptyPlaceholderOrigin).',
    fields: [{ on: 'group', key: 'redstring:emptyPlaceholderOrigin' }],
    fixture: 'empty-placeholder-origin.redstring'
  },
  {
    revision: 7,
    id: 'image-refs',
    date: '2026-08-30',
    release: 'v0.12.1',
    version: '4.1.0',
    summary: 'Content-addressed images: redstring:imageRef and redstring:imageRefExt on a Thing point at a blob beside the file. Inline imageSrc stays valid.',
    fields: [
      { on: 'prototype', key: 'redstring:imageRef' },
      { on: 'prototype', key: 'redstring:imageRefExt' }
    ],
    fixture: 'image-refs.redstring'
  },
  {
    revision: 8,
    id: 'merge-dismissals',
    date: '2026-09-06',
    release: 'v0.13.0',
    version: '4.1.0',
    summary: '"These two are not the same" judgements travel with the universe (userInterface redstring:mergeDismissals).',
    fields: [{ on: 'root', inside: 'userInterface', key: 'redstring:mergeDismissals' }],
    fixture: 'merge-dismissals.redstring'
  },
  {
    revision: 9,
    id: 'wizard-goals',
    date: '2026-09-07',
    release: 'v0.14.0',
    version: '4.1.0',
    summary: 'The wizard\'s goals per conversation are kept in the file (userInterface redstring:wizardGoalsByConversation).',
    fields: [{ on: 'root', inside: 'userInterface', key: 'redstring:wizardGoalsByConversation' }],
    fixture: 'wizard-goals.redstring'
  },
  {
    revision: 10,
    id: 'open-definitions',
    date: '2026-09-26',
    release: 'v0.15.0',
    version: '4.1.0',
    summary: 'Definitions opened in place: redstring:openDefinition on a node, sourceVia/destinationVia on a connection into one, redstring:definitionFingerprint on the group.',
    fields: [
      { on: 'instance', key: 'redstring:openDefinition' },
      { on: 'edge', key: 'sourceVia' },
      { on: 'edge', key: 'destinationVia' },
      { on: 'group', key: 'redstring:definitionFingerprint' }
    ],
    fixture: 'open-definitions.redstring'
  },
  {
    revision: 11,
    id: 'formats-and-labels',
    date: '2026-10-18',
    release: 'v0.15.10',
    version: '4.1.0',
    summary: 'Formats: a group shown as its formula (redstring:format), and how a Thing or a node is written in a context (redstring:labels).',
    fields: [
      { on: 'group', key: 'redstring:format' },
      { on: 'prototype', key: 'redstring:labels' },
      { on: 'instance', key: 'redstring:labels' }
    ],
    fixture: 'formats-and-labels.redstring'
  },
  {
    revision: 12,
    id: 'node-formats',
    date: '2026-10-21',
    release: 'v0.15.10',
    version: '4.1.0',
    summary: 'A Thing-group\'s format rides on its node while folded (redstring:format, redstring:linkedFormat on an instance; redstring:linkedFormat on a group).',
    fields: [
      { on: 'instance', key: 'redstring:format' },
      { on: 'instance', key: 'redstring:linkedFormat' },
      { on: 'group', key: 'redstring:linkedFormat' }
    ],
    fixture: 'node-formats.redstring'
  },
  {
    revision: 13,
    id: 'formula-size',
    date: '2026-10-23',
    release: 'v0.15.10',
    version: '4.1.0',
    summary: 'The size a group shown as its formula is drawn at (redstring:formulaSize, a multiplier).',
    fields: [
      { on: 'group', key: 'redstring:formulaSize' },
      // Written on instances only until revision 14; still read there.
      { on: 'instance', key: 'redstring:formulaSize' }
    ],
    fixture: 'formula-size.redstring'
  },
  {
    revision: 14,
    id: 'formula-size-is-the-nodes',
    date: '2026-10-26',
    release: 'v0.15.10',
    version: '4.1.0',
    summary: 'An equation opened in place is drawn at its node\'s size. Instances stop writing redstring:formulaSize; the reader turns an open equation\'s into its node\'s size.',
    // A change in meaning with no new field. The conversion lives in the
    // reader (importFromRedstring), which predates this ledger.
    fields: [],
    fixture: 'formula-size-is-the-nodes.redstring'
  },
  {
    revision: 15,
    id: 'format-tracking',
    date: '2026-12-29',
    release: '1.1.0',
    version: '4.1.0',
    summary: 'Files say what they use: metadata.features, metadata.formatRevision and metadata.minReaderVersion. Groups keep fields they don\'t know in _preserved, like everything else.',
    fields: [
      { on: 'root', inside: 'metadata', key: 'features' },
      { on: 'root', inside: 'metadata', key: 'formatRevision' },
      { on: 'root', inside: 'metadata', key: 'minReaderVersion' }
    ],
    fixture: 'format-tracking.redstring'
  },
  {
    revision: 16,
    id: 'canvas-views',
    date: '2026-12-29',
    release: '1.1.0',
    version: '4.1.0',
    summary: 'A node can be drawn as Text, Image or List (redstring:view on an instance, per placement); a web keeps the order its List shows (redstring:listOrder).',
    fields: [
      { on: 'instance', key: 'redstring:view' },
      { on: 'graph', key: 'redstring:listOrder' }
    ],
    fixture: 'canvas-views.redstring'
  },
  {
    revision: 17,
    id: 'universe-identity',
    date: '2026-12-29',
    release: '1.1.0',
    version: '4.1.0',
    summary: 'A universe has an id: the root universe block ({ @id, redstring:thing, prov:wasDerivedFrom }) names it, the Thing that stands for it and the universe it was copied from. The root @id and every Thing\'s skos:inScheme are its IRI, not the shared urn:redstring:scheme. Older files get an id derived from metadata.created and universeSlug when read (universeIdentity.js).',
    fields: [{ on: 'root', key: 'universe' }],
    fixture: 'universe-identity.redstring'
  }
];

/** The newest record this build knows. */
export const LATEST_FORMAT_REVISION = FORMAT_CHANGES.length;

/** Record ids this build knows, for telling a file's unknown features apart. */
export const KNOWN_FEATURE_IDS = new Set(FORMAT_CHANGES.map((change) => change.id));

const majorOf = (version) => parseInt(String(version), 10);

/**
 * The oldest format version whose readers can open a file that uses this
 * change. Additive changes are readable by any build of the same major, which
 * banks the field it doesn't know into `_preserved`.
 */
export const minReaderOf = (change) => change.minReader || `${majorOf(change.version)}.0.0`;

/**
 * Top-level keys the records add, per entity: what the quarantine must treat
 * as known and what the restore step may move back out of `_preserved`.
 * Keys `inside` another block are not here (they are never quarantined).
 */
export const changeOwnedKeys = (on) => {
  const keys = new Set();
  for (const change of FORMAT_CHANGES) {
    for (const field of change.fields) {
      if (field.on === on && !field.inside) keys.add(field.key);
    }
  }
  return keys;
};

// The spellings older builds and hand-written files use for some keys. The
// reader accepts both, so the quarantine must too.
const ALIASES = {
  prototype: { 'redstring:imageRef': 'imageRef', 'redstring:imageRefExt': 'imageRefExt', 'redstring:labels': 'labels' },
  group: {
    'redstring:emptyPlaceholderOrigin': 'emptyPlaceholderOrigin',
    'redstring:definitionFingerprint': 'definitionFingerprint',
    'redstring:format': 'format',
    'redstring:linkedFormat': 'linkedFormat',
    'redstring:formulaSize': 'formulaSize'
  }
};

/** changeOwnedKeys plus the bare spellings the reader also accepts. */
export const changeOwnedKeysWithAliases = (on) => new Set(changeOwnedKeyRevisions(on).keys());

/**
 * Each top-level key a record adds on this entity, aliases included, with the
 * revision of the record that added it. A file written at or after that
 * revision came from a build that knew the key.
 */
export const changeOwnedKeyRevisions = (on) => {
  const revisions = new Map();
  for (const change of FORMAT_CHANGES) {
    for (const field of change.fields) {
      if (field.on !== on || field.inside || revisions.has(field.key)) continue;
      revisions.set(field.key, change.revision);
      const alias = ALIASES[on]?.[field.key];
      if (alias && !revisions.has(alias)) revisions.set(alias, change.revision);
    }
  }
  return revisions;
};

// ---------------------------------------------------------------------------
// Detection: which records does a written document use?
// ---------------------------------------------------------------------------

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

const present = (value) => {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return true;
};

const fieldsByEntity = () => {
  const by = { root: [], prototype: [], graph: [], group: [], instance: [], edge: [] };
  for (const change of FORMAT_CHANGES) {
    for (const field of change.fields) {
      if (by[field.on]) by[field.on].push({ ...field, id: change.id });
    }
  }
  return by;
};

const BY_ENTITY = fieldsByEntity();
const REVISION_OF = new Map(FORMAT_CHANGES.map((c) => [c.id, c.revision]));

const checkEntity = (entity, on, found) => {
  if (!isObject(entity)) return false;
  for (const field of BY_ENTITY[on]) {
    if (found.has(field.id)) continue;
    const holder = field.inside ? entity[field.inside] : entity;
    if (isObject(holder) && present(holder[field.key])) found.add(field.id);
  }
  return !!entity._preserved;
};

/**
 * The features one written Thing ('prototype') or web ('graph', with its
 * groups, nodes and connections) uses, and whether any of it carries a
 * `_preserved` bag. The exporter notes this per piece, so a cached piece
 * (exportCache.js) keeps its note without being read again.
 *
 * @returns {{ features: string[], hasPreserved: boolean }}
 */
export const featuresOfEntity = (on, entity) => {
  const found = new Set();
  let hasPreserved = checkEntity(entity, on, found);
  if (on === 'graph' && isObject(entity)) {
    for (const [key, childOn] of [
      ['redstring:groups', 'group'], ['groups', 'group'],
      ['redstring:instances', 'instance'], ['instances', 'instance'],
      ['redstring:edges', 'edge']
    ]) {
      const children = entity[key];
      if (!isObject(children)) continue;
      for (const child of Object.values(children)) {
        if (checkEntity(child, childOn, found)) hasPreserved = true;
      }
    }
  }
  return { features: [...found], hasPreserved };
};

/**
 * Put notes together into one sorted feature list. `notes` are the results of
 * featuresOfEntity (or arrays of ids); the format-tracking record is left out,
 * because every file this build writes carries its fields.
 */
export const combineFeatures = (notes) => {
  const found = new Set();
  let hasPreserved = false;
  for (const note of notes) {
    if (!note) continue;
    const ids = Array.isArray(note) ? note : note.features;
    for (const id of ids || []) found.add(id);
    if (note.hasPreserved) hasPreserved = true;
  }
  found.delete('format-tracking');
  const features = [...found].sort((a, b) => (REVISION_OF.get(a) ?? Infinity) - (REVISION_OF.get(b) ?? Infinity));
  return { features, hasPreserved };
};

/** Features the file's top level uses: root fields and the v4 shape. */
export const featuresOfRoot = (doc) => {
  const found = new Set();
  checkEntity(doc, 'root', found);
  // The v4 shape is every v4 file's; name it for any file that has the shape.
  if (isObject(doc?.prototypeSpace) && isObject(doc?.spatialGraphs) && !doc.relationships) found.add('v4-dataset');
  return { features: [...found], hasPreserved: false };
};

/**
 * The ids of the records a written document uses, and whether any entity in
 * it still carries a `_preserved` bag (the root's own bag aside: the exporter
 * reads that one itself). One walk over a plain document.
 */
export const detectFeatures = (doc) => {
  if (!isObject(doc)) return { features: [], hasPreserved: false };
  const notes = [featuresOfRoot(doc)];
  const prototypes = doc.prototypeSpace?.prototypes;
  if (isObject(prototypes)) for (const p of Object.values(prototypes)) notes.push(featuresOfEntity('prototype', p));
  const graphs = doc.spatialGraphs?.graphs;
  if (isObject(graphs)) for (const g of Object.values(graphs)) notes.push(featuresOfEntity('graph', g));
  const v3Edges = doc.relationships?.edges;
  if (isObject(v3Edges)) for (const e of Object.values(v3Edges)) notes.push(featuresOfEntity('edge', e));
  return combineFeatures(notes);
};

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

/** -1, 0 or 1; null when either side is not an x.y.z version. */
export const compareFormatVersions = (a, b) => {
  const parse = (v) => {
    const parts = String(v ?? '').replace(/^redstring-v/, '').split('-')[0].split('.').map(Number);
    return parts.length === 3 && parts.every(Number.isFinite) ? parts : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
};

const maxVersion = (versions) =>
  versions.filter(Boolean).reduce((best, v) => (best === null || compareFormatVersions(v, best) === 1 ? v : best), null);

/**
 * The oldest format version that can open a document using these features.
 * `carried` is a minimum a newer writer stated, for features this build
 * doesn't know; it is never lowered.
 */
export const minReaderFor = (featureIds, currentVersion, carried = null) => {
  const byId = new Map(FORMAT_CHANGES.map((c) => [c.id, c]));
  const fromFeatures = featureIds.map((id) => byId.get(id)).filter(Boolean).map(minReaderOf);
  return maxVersion([`${majorOf(currentVersion)}.0.0`, ...fromFeatures, carried]);
};

/**
 * Records whose `migrate` still has to run on a file written at `fileRevision`.
 * A file with no revision predates this ledger; every record with a migrate
 * is after it, since the backfilled records have none.
 */
export const pendingChangeMigrations = (fileRevision) => {
  const from = Number.isInteger(fileRevision) ? fileRevision : 0;
  return FORMAT_CHANGES.filter((c) => typeof c.migrate === 'function' && c.revision > from);
};
