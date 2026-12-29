/**
 * Redstring Native Format Handler
 * Handles import/export of .redstring files with JSON-LD context
 * 
 * VERSION HISTORY:
 * - v3.0.0: Added versioning system, validation, and migration support
 * - v2.0.0-semantic: Semantic web integration with JSON-LD
 * - v1.0.0: Legacy format
 */

import { serializeRedstring } from './universeBytes.js';
import { v4 as uuidv4 } from 'uuid';
import uriGenerator from '../services/uriGenerator.js';
import { runMigrations } from './migrations.js';
import {
  FORMAT_CHANGES,
  LATEST_FORMAT_REVISION,
  KNOWN_FEATURE_IDS,
  featuresOfEntity,
  featuresOfRoot,
  combineFeatures,
  minReaderFor,
  compareFormatVersions
} from './formatChanges.js';
import { reportFormatNotice } from './formatNotices.js';
import { safeJsonParse, stripDangerousKeys } from '../utils/safeJson.js';
import { hasRedstringMarkers, notARedstringDocument } from './documentShape.js';
import { partitionLinksByState } from './linkState.js';
import { sanitizeImportedState, stripSecretFields } from './sanitizeImported.js';
import { vlog } from '../utils/verboseLog.js';
import {
  LEGACY_SCHEME_IRI, UNIVERSE_BLOCK_KEY, universeIri, universeBlockFor, universeThingOf,
  readUniverseBlock, legacyUniverseId, mintUniverseId, ensureUniverseThing
} from './universeIdentity.js';

// Current format version: the version of the newest record in the format
// change ledger (formatChanges.js). It is never edited here.
//
// What the version means: the MAJOR changes only with a breaking change, which
// comes with a step in the migration ledger (migrations.js). Everything
// additive is a record that keeps the version where it is, and the file says
// which records it uses in metadata.features instead. 4.1.0 is where it stood
// when the ledger started.
//
// Who can open a file is metadata.minReaderVersion, not this: every build
// since v0.12.1 reads a newer minor, and from format-tracking on, a newer
// major too when the file says its minimum reader is at or below the build's.
export const CURRENT_FORMAT_VERSION = FORMAT_CHANGES[FORMAT_CHANGES.length - 1].version;

// v4 dataset structure gate (D10). All phases 3–6 complete; v4 is live.
export const EMIT_V4 = true;

// Minimum supported version (older versions must be migrated)
export const MIN_SUPPORTED_VERSION = '1.0.0';

// Version history and breaking changes, in prose. Written into every file as
// metadata.formatHistory. The record of each change is FORMAT_CHANGES
// (formatChanges.js); this is its summary and stops at 4.1.0.
export const VERSION_HISTORY = {
  '4.1.0': {
    date: '2026-07',
    changes: [
      'Per-instance node size: new optional instance field redstring:sizeMultiplier (in visualProperties) drives visual node dimensions and label size, layered on top of the global node-size scope',
      'Distinct from redstring:spatialScale, which remains the transient drag-lift register',
      'Same v4 dataset shape as 4.0.0 — additive, optional field only, no structural change',
      // Added later within 4.1.0, deliberately without a version bump — see the
      // note on CURRENT_FORMAT_VERSION for why stamping a new minor would lock
      // already-deployed builds out of the file entirely.
      'Content-addressed images (additive, no version bump): optional top-level prototype fields redstring:imageRef ("sha256:<hex>") and redstring:imageRefExt point at a blob under universes/<folder>/images/, written by the git sync engine',
      'Only the full-resolution redstring:imageSrc is externalized; redstring:thumbnailSrc stays inline so the canvas renders with no network and builds that ignore the ref still draw a correct graph',
      'Inline base64 imageSrc remains fully valid on read — the two forms coexist indefinitely and locally-saved files stay single-file',
      'The image fields sit at the prototype top level so quarantineUnknownFields banks them into _preserved for builds that predate them, instead of being silently dropped from a rebuilt visualProperties block',
      'Definitions opened in place (additive, no version bump): optional instance field redstring:openDefinition { redstring:definitionIndex, redstring:xOffset, redstring:yOffset } shows that definition inside the node without copying it; optional edge fields sourceVia/destinationVia name the nodes, from the edge\'s own graph inward, through whose definitions an end is reached',
      'Builds that predate them keep both in _preserved (top-level keys), show the node closed, and keep the connections into it; the prototype-level rdfStatements are unchanged',
      'Formats (additive, no version bump): optional group field redstring:format ("formula") shows a group as its formula; optional top-level prototype field redstring:labels ({ formula: "P" }) is how a Thing is written in a context; the same field on an instance is how that one is written where it stands (q_1 for Electric Charge), over its Thing\'s. Builds that predate them show the Things and keep the labels in _preserved',
      'Formats on nodes (additive, no version bump): optional instance fields redstring:format and redstring:linkedFormat carry a Thing-group\'s format onto its node while it is folded, so it opens the same way; per placement, not per Thing. Builds that predate them keep both in _preserved',
      'Formula size (additive, no version bump): optional group field redstring:formulaSize (a multiplier, 1 when absent) is the size a group shown as its formula is drawn at; the same field on an instance carries it while its Thing-group is folded. Builds that predate it draw the formula at the default size',
      'Formula size is its node\'s (2026-10-26, no version bump): an equation opened in place is drawn at its node\'s redstring:sizeMultiplier, and a Thing-group\'s redstring:formulaSize moves onto its node\'s size when it folds. Instances no longer write redstring:formulaSize; read, an open equation\'s becomes its node\'s size'
    ],
    // Non-breaking: the field is optional and defaults to 1.0 (Medium), so 4.0.0 files
    // (which lack it) load unchanged and render at Medium.
    breaking: false
  },
  '4.0.0': {
    date: '2026-06',
    changes: [
      'D10: prototypeSpace/spatialGraphs top-level shape (default + named graphs)',
      'Edges scoped inside their spatial graph (relationships section dissolved)',
      'SKOS+PROV alignment: skos:Concept, prov:wasAttributedTo, sameness ladder',
      'OWL context pruned to sameAs only (D9)',
      'Vocabulary document published at public/vocab/redstring.ttl (P6.1)',
      'TriG/N-Quads codecs (P5.2), lens table (P5.1), mergeUniverses (P5.4)',
    ],
    breaking: true
  },
  '3.0.0': {
    date: '2025-01',
    changes: [
      'Added comprehensive versioning system',
      'Added validation and migration support',
      'Added format compatibility checks'
    ],
    breaking: false
  },
  '2.0.0-semantic': {
    date: '2024-12',
    changes: [
      'Added JSON-LD semantic web integration',
      'Separated storage into prototypeSpace and spatialGraphs',
      'Added RDF schema compliance'
    ],
    breaking: false // Backwards compatible via legacy section
  },
  '1.0.0': {
    date: '2024-01',
    changes: [
      'Initial format'
    ],
    breaking: false
  }
};

/**
 * Parse version string to comparable format
 */
const parseVersion = (versionString) => {
  if (!versionString || typeof versionString !== 'string') {
    return null;
  }
  
  // Handle semantic versions like "2.0.0-semantic"
  const cleanVersion = versionString.split('-')[0];
  const parts = cleanVersion.split('.').map(Number);
  
  if (parts.length !== 3 || parts.some(isNaN)) {
    return null;
  }
  
  return {
    major: parts[0],
    minor: parts[1],
    patch: parts[2],
    original: versionString
  };
};

/**
 * Compare two version strings
 * Returns: -1 if v1 < v2, 0 if equal, 1 if v1 > v2, null if invalid
 */
const compareVersions = (v1, v2) => {
  const parsed1 = parseVersion(v1);
  const parsed2 = parseVersion(v2);
  
  if (!parsed1 || !parsed2) return null;
  
  if (parsed1.major !== parsed2.major) {
    return parsed1.major < parsed2.major ? -1 : 1;
  }
  if (parsed1.minor !== parsed2.minor) {
    return parsed1.minor < parsed2.minor ? -1 : 1;
  }
  if (parsed1.patch !== parsed2.patch) {
    return parsed1.patch < parsed2.patch ? -1 : 1;
  }
  
  return 0;
};

/**
 * Validate file format version and check compatibility
 */
export const validateFormatVersion = (redstringData) => {
  // Shape gate FIRST. Without it, any JSON object at all defaulted to v1.0.0
  // and validated — which is how a GitHub contents-API envelope passed for a
  // universe, imported as empty, and got written over the real file.
  if (!hasRedstringMarkers(redstringData)) {
    const error = notARedstringDocument(redstringData);
    return {
      valid: false,
      version: null,
      code: error.code,
      error: error.message,
      needsMigration: false,
      versionDeclared: false
    };
  }

  // Did the file SAY what version it is, or are we assuming v1 from its shape?
  // An assumed version must not be reported as "migrated" — that flag used to
  // trigger write-backs.
  const versionDeclared = typeof redstringData?.format === 'string'
    || typeof redstringData?.metadata?.version === 'string';

  let fileVersion = redstringData?.format || redstringData?.metadata?.version || '1.0.0';

  // Strip "redstring-v" prefix if present (e.g., "redstring-v2.0.0-semantic" -> "2.0.0-semantic")
  if (typeof fileVersion === 'string' && fileVersion.startsWith('redstring-v')) {
    fileVersion = fileVersion.replace('redstring-v', '');
  }
  
  // Parse versions
  const fileParsed = parseVersion(fileVersion);
  const minParsed = parseVersion(MIN_SUPPORTED_VERSION);
  const currentParsed = parseVersion(CURRENT_FORMAT_VERSION);
  
  if (!fileParsed) {
    return {
      valid: false,
      version: fileVersion,
      error: `Invalid version format: ${fileVersion}`,
      needsMigration: false,
      versionDeclared
    };
  }
  
  // Check if version is too old
  const compareToMin = compareVersions(fileVersion, MIN_SUPPORTED_VERSION);
  if (compareToMin === -1) {
    return {
      valid: false,
      version: fileVersion,
      error: `File version ${fileVersion} is too old. Minimum supported version is ${MIN_SUPPORTED_VERSION}.`,
      needsMigration: false,
      tooOld: true
    };
  }
  
  // Who can open it. A file written from format-tracking on says so itself
  // (metadata.minReaderVersion): the oldest format version whose readers
  // handle everything in it. That is the whole test, whatever the file's own
  // version: a newer major whose changes this file doesn't use is readable,
  // and the parts this build doesn't know are kept in _preserved.
  const minReader = typeof redstringData?.metadata?.minReaderVersion === 'string'
    ? redstringData.metadata.minReaderVersion
    : null;
  const compareToCurrent = compareVersions(fileVersion, CURRENT_FORMAT_VERSION);
  const tooNewResult = (needed) => ({
    valid: false,
    version: fileVersion,
    minReaderVersion: needed,
    error: `File version ${fileVersion} is newer than the current app version ${CURRENT_FORMAT_VERSION}. Please update Redstring.`,
    needsMigration: false,
    tooNew: true
  });

  if (minReader && parseVersion(minReader)) {
    if (compareVersions(minReader, CURRENT_FORMAT_VERSION) === 1) return tooNewResult(minReader);
    if (compareToCurrent === 1) {
      console.warn(
        `[Format] File version ${fileVersion} is newer than this build's ${CURRENT_FORMAT_VERSION}; ` +
        `it says builds from ${minReader} can read it — reading it. Fields this build does not ` +
        `recognize are preserved rather than dropped.`
      );
      return {
        valid: true,
        version: fileVersion,
        currentVersion: CURRENT_FORMAT_VERSION,
        minReaderVersion: minReader,
        needsMigration: false,
        canAutoMigrate: false,
        newerMinor: fileParsed.major === currentParsed.major,
        newerMajor: fileParsed.major > currentParsed.major,
        versionDeclared
      };
    }
  }

  // A file that doesn't say (every file before format-tracking): go by its
  // version. Only a newer MAJOR is unreadable then. Within a major the format
  // is additive-and-optional — fields an older reader either recognizes or
  // quarantines into `_preserved` — and `stageOf` in the migration ledger keys
  // on major alone for the same reason. Refusing a newer minor was a one-way
  // trap: files a slightly older build couldn't open though it understood
  // every byte.
  if (compareToCurrent === 1) {
    if (fileParsed.major > currentParsed.major) return tooNewResult(null);

    console.warn(
      `[Format] File version ${fileVersion} is newer than this build's ${CURRENT_FORMAT_VERSION}, ` +
      `but shares major version ${fileParsed.major} — reading it. Fields this build does not ` +
      `recognize are preserved rather than dropped.`
    );
    return {
      valid: true,
      version: fileVersion,
      currentVersion: CURRENT_FORMAT_VERSION,
      needsMigration: false,
      canAutoMigrate: false,
      newerMinor: true
    };
  }

  // Check if migration is needed
  const needsMigration = compareToCurrent === -1;

  return {
    valid: true,
    version: fileVersion,
    currentVersion: CURRENT_FORMAT_VERSION,
    needsMigration,
    canAutoMigrate: needsMigration, // Currently all older versions can auto-migrate
    versionDeclared
  };
};

/**
 * Migrate data from older format versions to current version.
 *
 * @deprecated Retained for API compatibility. The real migration logic lives in
 * the ledger (src/formats/migrations.js); this delegates to `runMigrations`,
 * which detects the source version itself (the fromVersion/toVersion args are
 * ignored). New code should call `runMigrations` directly.
 */
export const migrateFormat = (redstringData, fromVersion, toVersion = CURRENT_FORMAT_VERSION) => {
  const { data, applied } = runMigrations(redstringData, { now: new Date().toISOString() });
  if (applied.length > 0) {
    console.log('[Format Migration] Applied ledger migrations:', applied);
  }
  return data;
};

// IRI minting (decision D3). Internal IDs become resolvable, standards-friendly
// URNs instead of pseudo-scheme compact IRIs (prototype:/instance:/graph:/etc):
//   UUID id            → urn:uuid:{id}
//   any other id       → urn:redstring:id:{encodeURIComponent(id)}
// fromIri reverses both, AND accepts every legacy pseudo-scheme plus bare ids,
// forever — so files written before P1.6 still import.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_ID_PREFIXES = ['prototype:', 'instance:', 'graph:', 'node:', 'group:', 'type:', 'space:'];

export const toIri = (id) => {
  if (id === undefined || id === null) return id;
  const s = String(id);
  return UUID_RE.test(s) ? `urn:uuid:${s}` : `urn:redstring:id:${encodeURIComponent(s)}`;
};

export const fromIri = (iri) => {
  if (iri === undefined || iri === null) return iri;
  const s = String(iri);
  if (s.startsWith('urn:uuid:')) return s.slice(9);
  if (s.startsWith('urn:redstring:id:')) return decodeURIComponent(s.slice(17));
  for (const prefix of LEGACY_ID_PREFIXES) {
    if (s.startsWith(prefix)) return s.slice(prefix.length);
  }
  return s; // already a bare id
};

// Enhanced JSON-LD Context for Redstring with Full RDF Schema Support
export const REDSTRING_CONTEXT = {
  "@version": 1.1,
  "@vocab": "https://redstring.io/vocab/",
  
  // Core Redstring Concepts - Enhanced with Three-Layer Architecture
  "redstring": "https://redstring.io/vocab/",
  "Graph": "redstring:Graph",
  "Node": "redstring:Node", 
  "Edge": "redstring:Edge",
  "SpatialContext": "redstring:SpatialContext",
  "CognitiveSpace": "redstring:CognitiveSpace",
  
  // Three-Layer Architecture
  "SemanticType": "redstring:SemanticType",
  "Prototype": "redstring:Prototype", 
  "Instance": "redstring:Instance",
  "PrototypeSpace": "redstring:PrototypeSpace",
  "SpatialGraph": "redstring:SpatialGraph",
  "SpatialGraphCollection": "redstring:SpatialGraphCollection",
  
  // Recursive Composition (The Heart of Redstring)
  "defines": "redstring:defines",
  "definedBy": "redstring:definedBy", 
  "expandsTo": "redstring:expandsTo",
  "contractsFrom": "redstring:contractsFrom",
  "contextualDefinition": "redstring:contextualDefinition",
  
  // Standard Vocabularies for Interop
  "name": "http://schema.org/name",
  "description": "http://schema.org/description",
  "color": "http://schema.org/color",
  "image": "http://schema.org/image",
  "thumbnail": "http://schema.org/thumbnail",
  "contains": "http://purl.org/dc/terms/hasPart",
  "partOf": "http://purl.org/dc/terms/isPartOf",
  "composedOf": "http://purl.org/vocab/frbr/core#embodiment",
  "composes": "http://purl.org/vocab/frbr/core#embodimentOf",
  
  // Complete RDF Schema Vocabulary
  "rdfs": "http://www.w3.org/2000/01/rdf-schema#",
  "Class": "rdfs:Class",
  "subClassOf": { "@id": "rdfs:subClassOf", "@type": "@id" },
  "subPropertyOf": { "@id": "rdfs:subPropertyOf", "@type": "@id" },
  "domain": { "@id": "rdfs:domain", "@type": "@id" },
  "range": { "@id": "rdfs:range", "@type": "@id" },
  "label": "rdfs:label",
  "comment": "rdfs:comment",
  "seeAlso": { "@id": "rdfs:seeAlso", "@type": "@id" },
  "isDefinedBy": { "@id": "rdfs:isDefinedBy", "@type": "@id" },
  "Resource": "rdfs:Resource",
  "Literal": "rdfs:Literal",
  "Datatype": "rdfs:Datatype",
  "Container": "rdfs:Container",
  "member": { "@id": "rdfs:member", "@type": "@id" },

  // Complete RDF Core Vocabulary
  "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "type": { "@id": "rdf:type", "@type": "@id" },
  "Property": "rdf:Property",
  "Statement": "rdf:Statement",
  "subject": { "@id": "rdf:subject", "@type": "@id" },
  "predicate": { "@id": "rdf:predicate", "@type": "@id" },
  "object": { "@id": "rdf:object", "@type": "@id" },
  "value": "rdf:value",
  "first": { "@id": "rdf:first", "@type": "@id" },
  "rest": { "@id": "rdf:rest", "@type": "@id" },
  "nil": { "@id": "rdf:nil", "@type": "@id" },

  // OWL: docking port only (D9). Redstring docks with OWL per-link via sameAs;
  // it does not author axioms in its own voice, so the entailment toolkit
  // (equivalentClass/disjointWith/inverseOf/functional/transitive/symmetric…)
  // is intentionally NOT declared here.
  "owl": "http://www.w3.org/2002/07/owl#",
  "sameAs": { "@id": "owl:sameAs", "@type": "@id" },
  "equivalentProperty": { "@id": "owl:equivalentProperty", "@type": "@id" },
  "differentFrom": { "@id": "owl:differentFrom", "@type": "@id" },

  // SKOS + PROV: the registers Redstring actually speaks (concepts/categories
  // and provenance). Added in P2.1; terms emitted in P2.4–P2.6.
  "skos": "http://www.w3.org/2004/02/skos/core#",
  "prov": "http://www.w3.org/ns/prov#",

  // External Knowledge Bases - Rosetta Stone Mappings
  "wd": "http://www.wikidata.org/entity/",
  "wdt": "http://www.wikidata.org/prop/direct/",
  "dbr": "http://dbpedia.org/resource/",
  "dbo": "http://dbpedia.org/ontology/",
  "schema": "http://schema.org/",
  
  // Academic & Research Integration
  "doi": "https://doi.org/",
  "pubmed": "https://pubmed.ncbi.nlm.nih.gov/",
  "arxiv": "https://arxiv.org/abs/",
  "orcid": "https://orcid.org/",
  "researchgate": "https://www.researchgate.net/publication/",
  "semanticscholar": "https://www.semanticscholar.org/paper/",
  
  // Citation and Bibliography
  "cites": "http://purl.org/spar/cito/cites",
  "citedBy": "http://purl.org/spar/cito/citedBy",
  "isDocumentedBy": "http://purl.org/spar/cito/isDocumentedBy",
  "documents": "http://purl.org/spar/cito/documents",
  
  // Academic Metadata
  "author": "http://schema.org/author",
  "datePublished": "http://schema.org/datePublished",
  "publisher": "http://schema.org/publisher",
  "journal": "http://schema.org/isPartOf",
  "citation": "http://schema.org/citation",
  "abstract": "http://schema.org/abstract",
  "keywords": "http://schema.org/keywords",
  
  // Redstring Spatial Properties (Unique Contribution to Semantic Web)
  "spatialContext": "redstring:spatialContext",
  "xCoordinate": "redstring:xCoordinate",
  "yCoordinate": "redstring:yCoordinate", 
  "spatialScale": "redstring:spatialScale",
  "viewport": "redstring:viewport",
  "canvasSize": "redstring:canvasSize",
  
  // Redstring Visual Properties
  "visualProperties": "redstring:visualProperties",
  "cognitiveColor": "redstring:cognitiveColor",
  "expanded": "redstring:expanded",
  "visible": "redstring:visible",
  "thumbnailSrc": "redstring:thumbnailSrc",
  "imageSrc": "redstring:imageSrc",
  "imageAspectRatio": "redstring:imageAspectRatio",
  
  // Redstring Semantic Properties (Three-Layer Architecture)
  "hasDefinition": { "@id": "redstring:hasDefinition", "@type": "@id" },
  "definitionGraphIds": "redstring:definitionGraphIds",
  "prototypeId": { "@id": "redstring:prototypeId", "@type": "@id" },
  "instanceOf": { "@id": "redstring:instanceOf", "@type": "@id" },
  "containedIn": { "@id": "redstring:containedIn", "@type": "@id" },
  "abstractionChains": "redstring:abstractionChains",
  "abstractionDimensions": "redstring:abstractionDimensions",
  
  // Redstring Cognitive Properties
  "cognitiveProperties": "redstring:cognitiveProperties",
  "bookmarked": "redstring:bookmarked",
  "activeInContext": "redstring:activeInContext",
  "currentDefinitionIndex": "redstring:currentDefinitionIndex",
  "contextKey": "redstring:contextKey",
  "personalMeaning": "redstring:personalMeaning",
  "cognitiveAssociations": "redstring:cognitiveAssociations",
  "lastViewed": "redstring:lastViewed",
  
  // Redstring Relationship Properties
  "relationshipDirection": "redstring:relationshipDirection",
  "relationshipStrength": "redstring:relationshipStrength",
  "bidirectional": "redstring:bidirectional",
  "arrowsToward": "redstring:arrowsToward",
  "directionality": "redstring:directionality",
  
  // Redstring Metadata Properties
  "bio": "redstring:bio",
  "conjugation": "redstring:conjugation",
  "externalLinks": "redstring:externalLinks",
  "citations": "redstring:citations",
  "typeNodeId": { "@id": "redstring:typeNodeId", "@type": "@id" },
  
  // Temporal & Versioning
  "version": "http://purl.org/dc/terms/hasVersion",
  
  // Solid Pod Federation
  "pod": "https://www.w3.org/ns/solid/terms#pod",
  "webId": "http://xmlns.com/foaf/0.1/webId",
  "references": "redstring:references",
  "linkedThinking": "redstring:linkedThinking",

  // ── RDF projection tuning (P2.2) ──────────────────────────────────────────
  // These shape how jsonld.toRDF reads the document. They do NOT affect native
  // import (which reads raw JSON, ignoring the context).
  "xsd": "http://www.w3.org/2001/XMLSchema#",

  // Entity maps are keyed by id → declare @container:@id so the map keys link
  // each entity by its IRI instead of minting a junk predicate per key.
  "prototypes": { "@id": "redstring:prototypes", "@container": "@id" },
  "graphs": { "@id": "redstring:graphs", "@container": "@id" },
  "edges": { "@id": "redstring:edges", "@container": "@id" },
  "redstring:instances": { "@id": "redstring:instances", "@container": "@id" },
  "redstring:groups": { "@id": "redstring:groups", "@container": "@id" },

  // Datatype coercion for the prefixed forms the exporter actually emits.
  "redstring:xCoordinate": { "@id": "redstring:xCoordinate", "@type": "xsd:decimal" },
  "redstring:yCoordinate": { "@id": "redstring:yCoordinate", "@type": "xsd:decimal" },
  "redstring:spatialScale": { "@id": "redstring:spatialScale", "@type": "xsd:decimal" },
  "redstring:lastViewed": { "@id": "redstring:lastViewed", "@type": "xsd:dateTime" },
  "created": { "@id": "http://purl.org/dc/terms/created", "@type": "xsd:dateTime" },
  "modified": { "@id": "http://purl.org/dc/terms/modified", "@type": "xsd:dateTime" },

  // Derived/regenerable snapshots (D7) and non-semantic UI state are excluded
  // from the RDF projection — null drops them during JSON-LD expansion only.
  "graphLayouts": null,
  "graphSummaries": null,
  "userInterface": null,
  "globalSpatialContext": null
};

const coalesce = (value, fallback) => value ?? fallback;

const ensureArray = (value) => {
  if (Array.isArray(value)) {
    return [...value];
  }
  if (value === undefined || value === null) {
    return [];
  }
  return [value];
};

/** A formula's size multiplier as read from a file: a positive number, else undefined (the default). */
const validFormulaSize = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 && value !== 1 ? value : undefined);

const ensureObject = (value) => (value && typeof value === 'object' ? value : {});

const ensureSet = (value) => {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  return new Set();
};

/**
 * Takes a key an older build quarantined into an entity's `_preserved` bag back
 * out, returning its value. The key is removed from the bag, so once this build
 * owns the field again a later change to it (closing an open box) isn't undone by
 * the stale copy riding along in `_preserved`. Empty buckets are dropped.
 */
const takeFromPreserved = (entity, key) => {
  const preserved = entity?._preserved;
  if (!preserved || typeof preserved !== 'object') return undefined;
  let found;
  const pruned = {};
  for (const [version, bucket] of Object.entries(preserved)) {
    if (bucket && typeof bucket === 'object' && !Array.isArray(bucket) && key in bucket) {
      if (found === undefined) found = bucket[key];
      const { [key]: _taken, ...rest } = bucket;
      if (Object.keys(rest).length > 0) pruned[version] = rest;
    } else {
      pruned[version] = bucket;
    }
  }
  if (found === undefined) return undefined;
  if (Object.keys(pruned).length > 0) entity._preserved = pruned;
  else delete entity._preserved;
  return found;
};

const EXPORT_MAX_LAYOUT_NODES = 400;
const EXPORT_MAX_SUMMARY_EDGES = 600;

const safePrototypeLabel = (prototypes, prototypeId) => {
  if (!prototypeId) return 'Unknown Prototype';
  const proto = prototypes.get(prototypeId);
  return proto?.name || prototypeId;
};

const characterizeGraphQuality = (nodeCount, edgeCount) => {
  if (nodeCount <= 0) return { label: 'empty', score: 0, density: 0 };
  if (nodeCount === 1) return { label: 'single', score: 10, density: 0 };
  const density = edgeCount / (nodeCount * (nodeCount - 1));
  let label = 'sparse';
  if (density >= 0.45) label = 'dense';
  else if (density >= 0.18) label = 'balanced';
  else if (density === 0) label = 'disconnected';
  const score = Math.max(5, Math.min(100, Math.round((density * 80) + Math.min(nodeCount * 2, 40))));
  return { label, score, density: Number(density.toFixed(3)) };
};

/**
 * One web's layout snapshot. A pure function of its arguments, so the save
 * worker can reuse its bytes while the web is unchanged (exportCache.js).
 */
const buildLayoutEntry = (graph, now) => {
  const instancesMap = graph?.instances instanceof Map ? graph.instances : new Map();
  const entries = Array.from(instancesMap.entries());
  const nodes = {};
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let totalX = 0;
  let totalY = 0;
  let counted = 0;

  entries.forEach(([instanceId, instance], index) => {
    if (!instance || typeof instance !== 'object') return;
    const { x = 0, y = 0, scale = 1, prototypeId = null } = instance;
    if (index < EXPORT_MAX_LAYOUT_NODES) {
      nodes[instanceId] = { x, y, scale, prototypeId };
    }
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    totalX += x;
    totalY += y;
    counted += 1;
  });

  const edgeCount = Array.isArray(graph?.edgeIds) ? graph.edgeIds.length : 0;
  const metadata = {
    nodeCount: entries.length,
    edgeCount,
    boundingBox: counted ? { minX, minY, maxX, maxY } : null,
    centroid: counted ? { x: totalX / counted, y: totalY / counted } : null,
    computedAt: now,
    truncated: entries.length > EXPORT_MAX_LAYOUT_NODES
  };

  return { nodes, metadata };
};

/**
 * What one web's summary reads from outside the web: its Things' names and its
 * connections' labels. Gathered on every export; the summary itself is built
 * only from this and the web, so it can be reused while neither changes.
 */
const gatherSummaryInputs = (graph, nodePrototypes, edges) => {
  const instancesMap = graph?.instances instanceof Map ? graph.instances : new Map();
  const instanceEntries = Array.from(instancesMap.entries());
  const instanceById = new Map(instanceEntries);

  const nodes = instanceEntries.slice(0, EXPORT_MAX_LAYOUT_NODES).map(([instanceId, instance]) => ({
    id: instanceId,
    prototypeId: instance?.prototypeId || null,
    name: safePrototypeLabel(nodePrototypes, instance?.prototypeId)
  }));

  const edgeIds = Array.isArray(graph?.edgeIds) ? graph.edgeIds : [];
  const edgeEntries = edgeIds
    .map(edgeId => edges.get(edgeId))
    .filter(Boolean);

  const edgesSerialized = edgeEntries.slice(0, EXPORT_MAX_SUMMARY_EDGES).map(edge => {
    const sourceInstance = instanceById.get(edge.sourceId);
    const targetInstance = instanceById.get(edge.destinationId);
    return {
      id: edge.id,
      from: edge.sourceId,
      to: edge.destinationId,
      type: safePrototypeLabel(nodePrototypes, edge.typeNodeId),
      sourceLabel: safePrototypeLabel(nodePrototypes, sourceInstance?.prototypeId),
      targetLabel: safePrototypeLabel(nodePrototypes, targetInstance?.prototypeId)
    };
  });

  return { nodeCount: instanceEntries.length, edgeCount: edgeEntries.length, nodes, edgesSerialized };
};

/** Every value a summary's inputs hold, in order: what decides whether it can be reused. */
const summaryInputValues = (inputs) => {
  const values = [inputs.nodeCount, inputs.edgeCount];
  for (const n of inputs.nodes) values.push(n.id, n.prototypeId, n.name);
  for (const e of inputs.edgesSerialized) values.push(e.id, e.from, e.to, e.type, e.sourceLabel, e.targetLabel);
  return values;
};

/** One web's summary, from the web and its gathered inputs only. */
const buildSummaryEntry = (graph, graphId, inputs, now) => {
  const { nodeCount, edgeCount, nodes, edgesSerialized } = inputs;
  const quality = characterizeGraphQuality(nodeCount, edgeCount);
  const textLines = [
    `Graph: ${graph?.name || 'Untitled'} (${graphId})`,
    `Nodes (${nodeCount} total${nodeCount > EXPORT_MAX_LAYOUT_NODES ? `, showing ${EXPORT_MAX_LAYOUT_NODES}` : ''}):`
  ];
  nodes.forEach(node => {
    textLines.push(`- ${node.name} [${node.id}]`);
  });

  textLines.push('', `Edges (${edgeCount} total${edgeCount > EXPORT_MAX_SUMMARY_EDGES ? `, showing ${EXPORT_MAX_SUMMARY_EDGES}` : ''}):`);
  edgesSerialized.forEach(edge => {
    const relation = edge.type ? ` (${edge.type})` : '';
    textLines.push(`- ${edge.sourceLabel} → ${edge.targetLabel}${relation}`);
  });

  return {
    id: graphId,
    name: graph?.name || 'New Thing',
    description: graph?.description || '',
    nodeCount,
    edgeCount,
    density: quality.density,
    quality: quality.label,
    score: quality.score,
    nodes,
    edges: edgesSerialized,
    text: textLines.join('\n'),
    computedAt: now
  };
};

/**
 * The complete set of store keys that get persisted to a .redstring file.
 *
 * SINGLE SOURCE OF TRUTH. Any component that forwards store state to the
 * serializer (notably SaveCoordinator's worker-clean step) MUST forward every
 * key in this list, or the worker autosave path silently truncates the file —
 * this is exactly how `wizardPlansByConversation` was being erased on every
 * autosave. Add a new persisted field here AND to the export block below AND
 * to the import hydration, or it round-trips lossily.
 *
 * Listed but not written, because they are the person's view and not the
 * universe: `activeGraphId` and `activeDefinitionNodeId` (a universe opens on
 * its first open web), `expandedGraphIds`, `rightPanelTabs` and
 * `showConnectionNames` (a device preference, kept in localStorage). They stay
 * so undo restores them with the cascades of deleting a web (historyPolicy.js),
 * and a shared merge keeps the person's own view (syncMerge.js).
 */
export const PERSISTED_STORE_KEYS = [
  'graphs',
  'nodePrototypes',
  'edges',
  'edgePrototypes',
  'openGraphIds',
  'activeGraphId',
  'activeDefinitionNodeId',
  'expandedGraphIds',
  'rightPanelTabs',
  'savedNodeIds',
  'savedGraphIds',
  'showConnectionNames',
  'wizardPlansByConversation',
  'wizardGoalsByConversation',
  'mergeDismissals',
  'universeCreatedAt',
  // The universe's own identity (universeIdentity.js): its id (also its SKOS
  // scheme), the Thing that stands for it, and the universe it was copied from.
  'universeId',
  'universeThingId',
  'universeDerivedFrom'
];

/** In PERSISTED_STORE_KEYS but never written to the file: the person's view. */
export const UNWRITTEN_STORE_KEYS = [
  'activeGraphId',
  'activeDefinitionNodeId',
  'expandedGraphIds',
  'rightPanelTabs',
  'showConnectionNames'
];

/**
 * What the file is made from. The store's values are immutable (immer), so a
 * change that leaves every one of these the same object cannot change the file
 * (the save worker's copy sees changes the same way, saveMirror.js), and the
 * store doesn't hand it on to be saved: opening a panel or switching a tab
 * never shows "Saving".
 */
export const WRITTEN_STORE_KEYS = [
  ...PERSISTED_STORE_KEYS.filter((key) => !UNWRITTEN_STORE_KEYS.includes(key)),
  '_preserved'
];

const sizeOf = (value) => {
  if (value instanceof Map || value instanceof Set) return value.size;
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return null;
};

const valuesOf = (value) => {
  if (value instanceof Map) return Array.from(value.values());
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
};

/**
 * Count webs / things / connections in a .redstring document WITHOUT running a
 * full import.
 *
 * This exists because the counts shown in the repository + universe selectors
 * were being computed by ad-hoc readers that only knew the Zustand store shape
 * (`nodePrototypes` / `graphs` / `edges` at the top level). A real .redstring
 * file uses the separated-storage shape (`prototypeSpace.prototypes` /
 * `spatialGraphs.graphs`), and since v4 edges live INSIDE each spatial graph
 * rather than in a top-level `relationships.edges` map — so those readers
 * reported 0 things / 0 connections and an unknown web count for every file
 * they scanned.
 *
 * Accepts any of: a current v4 file, a v3 file (top-level `relationships`), a
 * legacy/flat file (`legacy.*` or bare `graphs`/`nodePrototypes`/`edges`), a
 * `{ storeState }` wrapper, or a live Zustand store state (Maps included).
 *
 * Counts match the live metrics shown for the active universe: things = node
 * prototypes, webs = graphs, connections = deduplicated edges.
 *
 * @param {Object} data - Parsed .redstring JSON or store state
 * @returns {{nodeCount: number|null, graphCount: number|null, connectionCount: number|null, instanceCount: number|null}}
 *   Counts, or nulls when `data` is not a readable document.
 */
export const getRedstringStats = (data) => {
  const empty = { nodeCount: null, graphCount: null, connectionCount: null, instanceCount: null };
  if (!data || typeof data !== 'object' || Array.isArray(data)) return empty;

  // Tolerate `{ storeState: ... }` dumps produced by debug/bridge exports.
  const doc = (data.storeState && typeof data.storeState === 'object') ? data.storeState : data;

  const prototypes =
    doc.prototypeSpace?.prototypes ??
    doc.legacy?.nodePrototypes ??
    doc.nodePrototypes ??
    doc.nodes ??
    null;

  const graphs =
    doc.spatialGraphs?.graphs ??
    doc.legacy?.graphs ??
    doc.graphs ??
    null;

  // Nothing recognizable — don't report a confident 0.
  if (prototypes == null && graphs == null) return empty;

  const nodeCount = sizeOf(prototypes) ?? 0;
  const graphCount = sizeOf(graphs) ?? 0;

  const graphList = valuesOf(graphs);
  const instanceCount = graphList.reduce((total, graph) => {
    const instances = graph?.['redstring:instances'] ?? graph?.instances;
    return total + (sizeOf(instances) ?? 0);
  }, 0);

  // Edges: v3 and earlier keep a global map; v4 scatters them across graphs.
  // Both can be present in partially-migrated files, so union the ids rather
  // than adding the two sources together (which double-counts).
  const edgeIds = new Set();
  const addEdges = (value) => {
    if (value instanceof Map) {
      for (const key of value.keys()) edgeIds.add(key);
    } else if (Array.isArray(value)) {
      value.forEach((edge, index) => edgeIds.add(edge?.id ?? `#${index}`));
    } else if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) edgeIds.add(key);
    }
  };

  addEdges(doc.relationships?.edges ?? doc.legacy?.edges ?? doc.edges);
  for (const graph of graphList) {
    addEdges(graph?.['redstring:edges'] ?? graph?.edges);
  }

  let connectionCount = edgeIds.size;
  if (connectionCount === 0) {
    // Last resort for files that carry edge id lists but no edge bodies.
    const listedIds = new Set();
    for (const graph of graphList) {
      const ids = graph?.['redstring:edgeIds'] ?? graph?.edgeIds;
      if (Array.isArray(ids)) ids.forEach((id) => listedIds.add(id));
    }
    connectionCount = listedIds.size;
  }

  return { nodeCount, graphCount, connectionCount, instanceCount };
};

/**
 * The SKOS scheme the universe is, which every Thing is in (P2.4). One per
 * file: the universe's own IRI (universeIdentity.js). A state with no id yet
 * writes the old shared scheme, which every file named before universes had ids.
 */
const schemeIriOf = (storeState) => universeIri(storeState?.universeId) || LEGACY_SCHEME_IRI;

/**
 * One web, as it's written (without its connections, which the export adds
 * last). A pure function of its arguments, so the save worker can reuse its
 * bytes while they're unchanged (exportCache.js).
 */
const exportGraphEntry = (graph, graphId) => {
  // Export instances as positioned individuals with rdf:type relationships
  const spatialInstances = {};
  if (graph.instances) {
    graph.instances.forEach((instance, instanceId) => {
      spatialInstances[instanceId] = {
        // RDF Schema typing - instance is an individual
        "@type": "redstring:Instance",
        "@id": toIri(instanceId),

        // RDF Schema: this individual belongs to prototype class
        "rdf:type": { "@id": toIri(instance.prototypeId) },
        "rdfs:label": instance.name || null, // Don't generate fallback labels
        "rdfs:comment": instance.description || null,

        // Redstring: this instance is contained within specific graph
        "redstring:containedIn": { "@id": toIri(graphId) },
        
        // Unique spatial positioning data (Redstring's contribution to semantic web)
        "redstring:spatialContext": {
          "redstring:xCoordinate": instance.x,
          "redstring:yCoordinate": instance.y,
          "redstring:spatialScale": instance.scale
        },
        
        // Visual state properties
        "redstring:visualProperties": {
          "redstring:expanded": instance.expanded,
          "redstring:visible": instance.visible,
          // Persistent per-instance size multiplier (4.1.0). Distinct from
          // spatialScale, which is the transient drag-lift register. Emitted only
          // when non-default (≠ 1) so Medium-sized instances round-trip unchanged.
          ...(instance.sizeMul != null && instance.sizeMul !== 1
            ? { "redstring:sizeMultiplier": instance.sizeMul }
            : {})
        },
        
        // Preserve original prototype reference for internal use
        "redstring:prototypeId": instance.prototypeId,

        // Group anchor properties (for thing-group connection routing)
        "redstring:isGroupAnchor": instance.isGroupAnchor || false,
        "redstring:anchorForGroupId": instance.anchorForGroupId || null,

        // How this one is written where it stands, over its Thing's own label
        // (q₁ for Electric Charge in Coulomb's law). Additive, like openDefinition.
        ...(instance.labels && Object.keys(instance.labels).length ? { "redstring:labels": instance.labels } : {}),

        // How this node shows its definition when it opens ("formula"), and the
        // format it is linked to while shown as its Things: a Thing-group's
        // redstring:format / redstring:linkedFormat, kept on its node while folded.
        ...(instance.format ? { "redstring:format": instance.format } : {}),
        ...(instance.linkedFormat ? { "redstring:linkedFormat": instance.linkedFormat } : {}),

        // The view this placement is drawn in ("text", "image", "list";
        // components/canvas/formats/views). Additive; per placement, not per Thing.
        ...(instance.view ? { "redstring:view": instance.view } : {}),

        // Shown open in place: which of its prototype's definitions, and where that
        // definition's origin sits relative to this graph (core/openDefinitions.js).
        // Additive and optional, at the top level so older builds keep it in
        // _preserved; a build that ignores it just shows the node closed.
        ...(instance.openDefinition ? {
          "redstring:openDefinition": {
            "redstring:definitionIndex": instance.openDefinition.index ?? 0,
            "redstring:xOffset": instance.openDefinition.offset?.x ?? 0,
            "redstring:yOffset": instance.openDefinition.offset?.y ?? 0
          }
        } : {})
      };
      // Quarantined unknown fields ride back out verbatim (D1/P1.3)
      if (instance._preserved) {
        spatialInstances[instanceId]._preserved = instance._preserved;
      }
    });
  }
  
  const entry = {
    "@type": "redstring:SpatialGraph",
    "@id": toIri(graphId),
    "rdfs:label": graph.name || `Graph ${graphId}`,
    "rdfs:comment": graph.description || "",
    
    // Graph-level properties
    "redstring:definingNodeIds": graph.definingNodeIds || [],
    "redstring:edgeIds": graph.edgeIds || [],
    // Semantic/visual graph fields the store carries (createNewGraph sets
    // these). Emit only when present so a graph that never had the field
    // doesn't gain a default on round-trip. color/picture/createdAt/directed
    // were previously dropped on every save/load cycle.
    ...(graph.directed !== undefined ? { "redstring:directed": graph.directed !== false } : {}),
    ...(graph.color != null ? { "redstring:color": graph.color } : {}),
    ...(graph.picture != null ? { "redstring:picture": graph.picture } : {}),
    ...(graph.createdAt != null ? { "redstring:createdAt": graph.createdAt } : {}),
    // The order its Things are listed in, in a List view (formats/views). Additive.
    ...(Array.isArray(graph.listOrder) && graph.listOrder.length ? { "redstring:listOrder": [...graph.listOrder] } : {}),

    // No camera: where a web was last looked at is not part of the universe
    // (see graphViews in graphStore). A web opens framed on its largest cluster.

    // Spatial instances collection
    "redstring:instances": spatialInstances,
    
    // Groups collection with semantic metadata
    "redstring:groups": (() => {
      const groupsObj = {};
      if (graph.groups) {
        graph.groups.forEach((group, groupId) => {
          groupsObj[groupId] = {
            "@type": "redstring:Group",
            "@id": toIri(groupId),
            "rdfs:label": group.name,
            "rdfs:comment": group.description || "",
            "redstring:color": group.color,
            "redstring:memberInstanceIds": group.memberInstanceIds || [],
            "redstring:semanticMetadata": group.semanticMetadata || {},
            // Node-group properties (for groups that represent nodes)
            "redstring:linkedNodePrototypeId": group.linkedNodePrototypeId,
            "redstring:linkedDefinitionIndex": group.linkedDefinitionIndex,
            "redstring:hasCustomLayout": group.hasCustomLayout,
            "redstring:anchorInstanceId": group.anchorInstanceId,
            // What the definition looked like when this copy was opened, so closing it
            // can tell an edit made here from one made elsewhere. Optional.
            ...(group.definitionFingerprint ? { "redstring:definitionFingerprint": group.definitionFingerprint } : {}),
            ...(group.emptyPlaceholderOrigin ? { "redstring:emptyPlaceholderOrigin": group.emptyPlaceholderOrigin } : {}),
            // How the group is shown instead of as its Things ('formula'). Optional;
            // a build that doesn't know it shows the Things.
            ...(group.format ? { "redstring:format": group.format } : {}),
            // The format a group shown as its Things is still linked to. Optional.
            ...(group.linkedFormat ? { "redstring:linkedFormat": group.linkedFormat } : {}),
            // The size its formula is drawn at, a multiplier (1 when absent). Optional.
            ...(group.formulaSize ? { "redstring:formulaSize": group.formulaSize } : {}),
            // RDF-style membership relationships
            "rdfs:member": (group.memberInstanceIds || []).map(memberId => ({
              "@id": toIri(memberId)
            })),
            // Quarantined unknown fields ride back out verbatim (D1/P1.3)
            ...(group._preserved ? { "_preserved": group._preserved } : {})
          };
        });
      }
      return groupsObj;
    })(),
    // No view state for the web: which web is active and whether it is
    // expanded in the panel are the person's, not the universe's.
  };
  // Quarantined unknown fields ride back out verbatim (D1/P1.3)
  if (graph._preserved) {
    entry._preserved = graph._preserved;
  }
  return entry;
};

/**
 * One Thing, as it's written. `broader` is its skos:broader links, gathered
 * from every Thing's chains (broaderLinks), always its last key. A pure
 * function of its arguments, so the save worker can reuse its bytes while
 * they're unchanged (exportCache.js).
 */
const exportPrototypeEntry = (prototype, id, saved, broader, nowIso, schemeIri = LEGACY_SCHEME_IRI) => {
  const entry = {
    // RDF Schema typing — prototype is a class AND a SKOS concept (P2.4).
    // skos:Concept is the load-bearing standards type; the rest is overlay.
    "@type": ["redstring:Prototype", "rdfs:Class", "schema:Thing", "skos:Concept"],
    "@id": toIri(id),

    // RDF Schema standard properties (W3C compliant) - preserve original
    "rdfs:label": prototype.name,
    "rdfs:comment": prototype.description,

    // SKOS concept properties (P2.4) — the register that survives the strip test
    "skos:prefLabel": prototype.name,
    "skos:altLabel": prototype.conjugation || undefined,
    "skos:inScheme": { "@id": schemeIri },

    // Redstring core properties (NEVER override these)
    "name": prototype.name,
    "description": prototype.description,
    "rdfs:seeAlso": prototype.externalLinks || [],
    "rdfs:isDefinedBy": { "@id": "https://redstring.io" },
    
    // Type hierarchy - automatic rdfs:subClassOf relationships
    "rdfs:subClassOf": prototype.typeNodeId ?
      { "@id": toIri(prototype.typeNodeId) } : null,
    
    // Sameness ladder (D8/P2.5) is appended after this literal so it can
    // branch on auto-enrichment. owl:equivalentClass stays as-is.
    "owl:equivalentClass": prototype.equivalentClasses || [],
    
    // Redstring spatial properties (unique contribution to semantic web)
    "redstring:spatialContext": {
      "redstring:xCoordinate": prototype.x || 0,
      "redstring:yCoordinate": prototype.y || 0,
      "redstring:spatialScale": prototype.scale || 1.0
    },
    
    // Redstring visual properties. Only strip the (large, base64) image when
    // it's genuinely re-fetchable from Wikipedia — auto-enriched AND we have
    // the thumbnail URL. Otherwise persist it: dropping a user's image to
    // save space is only acceptable when we can get it back. Must match the
    // import-side condition or images round-trip lossily.
    "redstring:visualProperties": {
      "redstring:cognitiveColor": prototype.color,
      "redstring:imageSrc": (prototype.semanticMetadata?.autoEnriched && prototype.semanticMetadata?.wikipediaThumbnail) ? null : prototype.imageSrc,
      "redstring:thumbnailSrc": (prototype.semanticMetadata?.autoEnriched && prototype.semanticMetadata?.wikipediaThumbnail) ? null : prototype.thumbnailSrc,
      "redstring:imageAspectRatio": prototype.imageAspectRatio
    },
    
    // Redstring semantic properties
    "redstring:definitionGraphIds": prototype.definitionGraphIds || [],
    "redstring:bio": prototype.bio,
    "redstring:conjugation": prototype.conjugation,
    "redstring:typeNodeId": prototype.typeNodeId,
    "redstring:citations": prototype.citations || [],
    // Abstraction-chain membership flags (read by mcpProvider). Emitted only
    // when set so we don't bloat every prototype; previously dropped on save.
    ...(prototype.isSpecificityChainNode ? { "redstring:isSpecificityChainNode": true } : {}),
    ...(prototype.hasSpecificityChain ? { "redstring:hasSpecificityChain": true } : {}),
    ...(prototype.createdAt != null ? { "redstring:createdAt": prototype.createdAt } : {}),
    
    // Redstring cognitive properties
    "redstring:cognitiveProperties": (() => {
      const cognitiveProps = {
        "redstring:bookmarked": saved,
        "redstring:lastViewed": nowIso
      };

      if (prototype.personalMeaning !== undefined && prototype.personalMeaning !== null) {
        cognitiveProps["redstring:personalMeaning"] = prototype.personalMeaning;
      }

      if (Array.isArray(prototype.cognitiveAssociations) && prototype.cognitiveAssociations.length > 0) {
        cognitiveProps["redstring:cognitiveAssociations"] = prototype.cognitiveAssociations;
      }

      return cognitiveProps;
    })(),
    
    // Abstraction chains for rdfs:subClassOf generation
    "redstring:abstractionChains": prototype.abstractionChains || {},
    
    // Agent configuration (if node is an agent)
    // Never with a credential in it: a file is shared, committed and synced.
    "redstring:agentConfig": prototype.agentConfig ? stripSecretFields(prototype.agentConfig) : null,

    // Semantic enrichment metadata (Wikipedia URLs, confidence, auto-enrich flag, etc.)
    // Critical for image re-fetching on reload and OOM prevention
    "redstring:semanticMetadata": prototype.semanticMetadata || null,

    // Content-addressed reference to the full-resolution image, when the git
    // sync engine has externalized it to a blob beside this file. Additive
    // and optional — no version bump, see CURRENT_FORMAT_VERSION.
    // See the note below on why this sits at the TOP LEVEL of the prototype
    // rather than inside redstring:visualProperties with its siblings.
    ...(prototype.imageRef ? { "redstring:imageRef": prototype.imageRef } : {}),
    ...(prototype.imageRefExt ? { "redstring:imageRefExt": prototype.imageRefExt } : {}),

    // How this Thing is written in a context, e.g. { formula: "P" } for Pressure.
    // Additive and optional, at the top level so older builds keep it in _preserved.
    ...(prototype.labels && Object.keys(prototype.labels).length ? { "redstring:labels": prototype.labels } : {})
  };

  // WHY imageRef IS NOT INSIDE redstring:visualProperties
  // ------------------------------------------------------
  // It belongs there by kinship — imageSrc/thumbnailSrc/imageAspectRatio all
  // live in that block. But `visualProperties` is rebuilt from scratch on
  // every export out of explicitly named store fields, so an older build that
  // reads a file carrying a ref, then saves, would reconstruct that block
  // WITHOUT the ref it never knew to read: the blob is orphaned in the repo
  // and the node loses its image for good.
  //
  // At the top level, `quarantineUnknownFields` catches it instead — unknown
  // top-level prototype keys are banked into `_preserved[version]`, and
  // `_preserved` round-trips verbatim through export (see below). So a ref
  // survives a full read/write pass through a client that has never heard of
  // it, which is the normal case whenever a laptop upgrades before a phone.
  //
  // The quarantine only inspects the top level; it does not walk into a known
  // block. Adding this field one level down would look tidier and silently
  // give up that protection. Keep it here, and keep it listed in
  // KNOWN_PROTOTYPE_KEYS in migrations.js.

  // Sameness ladder (decision D8/P2.5). External links climb the ladder by how
  // strong the claim is. An automatic match (e.g. a Wikipedia article matched
  // to a concept) is alignment, not identity → skos:closeMatch. A link the
  // user confirmed is interchangeable → skos:exactMatch. rdfs:seeAlso (above)
  // keeps the complete ordered list of raw URLs.
  //
  // owl:sameAs is deliberately never emitted. It says two IRIs denote one
  // individual, which licenses a reasoner to pool every claim made on either
  // side; nothing in this interface is a strong enough act of assertion to
  // license that, and the UI control that used to offer it was one nobody
  // could tell apart from "confirmed". Import still reads it (see the rung
  // chain below) — other tools write it, and older Redstring files carry it.
  //
  // The rung is per-link, from semanticMetadata.linkConfirmations, and a link
  // with no record is closeMatch. It used to be chosen for the whole array
  // from semanticMetadata.autoEnriched — that flag is about images (it gates
  // thumbnail stripping and is cleared when the user uploads their own
  // picture), so uploading a photo promoted every link on the node a rung.
  const externalLinks = Array.isArray(prototype.externalLinks) ? prototype.externalLinks : [];
  if (externalLinks.length > 0) {
    const asRef = (url) => ({ "@id": url });
    const { close, exact } = partitionLinksByState(externalLinks, prototype.semanticMetadata);
    if (exact.length > 0) {
      entry["skos:exactMatch"] = exact.map(asRef);
    }
    if (close.length > 0) {
      entry["skos:closeMatch"] = close.map(asRef);
    }
  }

  // PROV provenance (D/P2.6). Wizard-authored concepts carry provenance in
  // semanticMetadata (which round-trips natively); project it to standard PROV
  // on the entity. User-authored concepts have no provenance → no prov: terms.
  const provenance = prototype.semanticMetadata?.provenance;
  if (provenance?.wasAttributedTo) {
    entry["prov:wasAttributedTo"] = { "@id": `urn:redstring:agent:${provenance.wasAttributedTo}` };
  }
  if (provenance?.generatedAtTime) {
    entry["prov:generatedAtTime"] = provenance.generatedAtTime;
  }

  // Quarantined unknown fields ride back out verbatim (D1/P1.3)
  if (prototype._preserved) {
    entry._preserved = prototype._preserved;
  }

  if (broader) {
    entry['skos:broader'] = broader;
  }
  return entry;
};

/**
 * One connection, as it's written. A pure function of its arguments, so the
 * save worker can reuse its bytes while they're unchanged (exportCache.js).
 */
const exportEdgeEntry = (edge, id, sourcePrototypeId, destinationPrototypeId, predicatePrototypeId) => {
  // Prepare a JSON-serializable directionality (convert Set -> Array)
  const serializedDirectionality = (() => {
    if (!edge.directionality || typeof edge.directionality !== 'object') {
      return { arrowsToward: [] };
    }
    const maybeSetOrArray = edge.directionality.arrowsToward;
    let arrowsArray;
    if (maybeSetOrArray instanceof Set) {
      arrowsArray = Array.from(maybeSetOrArray);
    } else if (Array.isArray(maybeSetOrArray)) {
      arrowsArray = maybeSetOrArray;
    } else {
      arrowsArray = [];
    }
    return { ...edge.directionality, arrowsToward: arrowsArray };
  })();

  // Store both native Redstring format and RDF format
  const entry = {
    // Native Redstring format (for application use)
    "id": edge.id,
    "sourceId": edge.sourceId,
    "destinationId": edge.destinationId,
    // An end inside a definition opened in place: the nodes, from this edge's own
    // graph inward, whose definitions it is reached through (core/openDefinitions.js).
    ...(Array.isArray(edge.sourceVia) && edge.sourceVia.length > 0 ? { "sourceVia": edge.sourceVia } : {}),
    ...(Array.isArray(edge.destinationVia) && edge.destinationVia.length > 0 ? { "destinationVia": edge.destinationVia } : {}),
    "name": edge.name,
    "description": edge.description,
    "typeNodeId": edge.typeNodeId,
    "definitionNodeIds": edge.definitionNodeIds,
    "directionality": serializedDirectionality,
    
    // RDF format (for semantic web integration)
    "rdfStatements": sourcePrototypeId && destinationPrototypeId && predicatePrototypeId ? (() => {
      // Project edge.directionality.arrowsToward (a Set of INSTANCE ids) to RDF.
      // Correct mapping (see src/core/Edge.js and documentation/data-format/FORMAT_REFACTOR_PLAN.md §2):
      //   empty            → two reciprocal triples (non-directed)
      //   {destinationId}  → one triple  source → dest
      //   {sourceId}       → one triple  dest → source
      //   both             → two reciprocal triples (bidirectional)
      // (node: prefix is a passthrough until P1.6 mints URNs.)
      const arrows = edge.directionality?.arrowsToward;
      const has = (instanceId) =>
        arrows instanceof Set ? arrows.has(instanceId)
        : Array.isArray(arrows) ? arrows.includes(instanceId)
        : false;
      const toDest = has(edge.destinationId);
      const toSource = has(edge.sourceId);
      const triple = (subjProtoId, objProtoId) => ({
        "@type": "Statement",
        "subject": { "@id": toIri(subjProtoId) },
        "predicate": { "@id": toIri(predicatePrototypeId) },
        "object": { "@id": toIri(objProtoId) },
      });

      if (toDest && !toSource) return [triple(sourcePrototypeId, destinationPrototypeId)];
      if (toSource && !toDest) return [triple(destinationPrototypeId, sourcePrototypeId)];
      // none (non-directed) or both (bidirectional): two reciprocal triples
      return [
        triple(sourcePrototypeId, destinationPrototypeId),
        triple(destinationPrototypeId, sourcePrototypeId),
      ];
    })() : null,
    
    // Metadata for both formats
    "sourcePrototypeId": sourcePrototypeId,
    "destinationPrototypeId": destinationPrototypeId,
    "predicatePrototypeId": predicatePrototypeId,
  };

  // Edge semanticMetadata + PROV (P2.6). Wizard-authored edges carry provenance
  // in semanticMetadata; round-trip it natively and project to standard PROV.
  if (edge.semanticMetadata) {
    entry["redstring:semanticMetadata"] = edge.semanticMetadata;
    const edgeProv = edge.semanticMetadata.provenance;
    if (edgeProv?.wasAttributedTo) {
      entry["prov:wasAttributedTo"] = { "@id": `urn:redstring:agent:${edgeProv.wasAttributedTo}` };
    }
    if (edgeProv?.generatedAtTime) {
      entry["prov:generatedAtTime"] = edgeProv.generatedAtTime;
    }
  }

  // Quarantined unknown fields ride back out verbatim (D1/P1.3)
  if (edge._preserved) {
    entry._preserved = edge._preserved;
  }
  return entry;
};

/**
 * skos:broader links for every Thing, by Thing ID, from every Thing's chains.
 *
 * Project abstraction chains to skos:broader links (P2.4). A chain is ordered
 * SPECIFIC → GENERAL: index 0 is the most specific concept and each later entry is
 * one degree more general, so each entry is skos:broader the one AFTER it. (This
 * read used to be inverted, which exported every broader link backwards; the order
 * is fixed by addToAbstractionChain, where 'below' — more general — splices at a
 * higher index, and by the carousel, which draws positive levels as more generic.)
 * SKOS is the correct register here: it carries NO logical entailment, matching
 * Redstring's contested/interpretive hierarchies — unlike rdfs:subClassOf (audit #8),
 * which this replaces. The native redstring:abstractionChains field is kept verbatim
 * on each prototype.
 * 
 * `seenBroader` keeps the duplicate check off the growing array. Every prototype now
 * carries a seeded chain ending at Thing, so without it the scan would be linear in
 * the number of links already on a node — quadratic overall, and concentrated on the
 * handful of types that everything points at.
 */
const broaderLinks = (nodePrototypes) => {
  const present = {};
  nodePrototypes.forEach((_, id) => { present[id] = true; });
  const broader = new Map();
  const seenBroader = new Map();
  nodePrototypes.forEach((node) => {
    if (node.abstractionChains) {
      for (const dimension in node.abstractionChains) {
        const chain = node.abstractionChains[dimension];
        if (chain && chain.length > 1) {
          for (let i = 1; i < chain.length; i++) {
            const moreSpecificId = chain[i - 1];
            const moreGeneralId = chain[i];
            if (Object.prototype.hasOwnProperty.call(present, moreSpecificId)) {
              const key = String(moreSpecificId);
              let links = broader.get(key);
              if (!links) {
                links = [];
                broader.set(key, links);
              }
              const generalIri = toIri(moreGeneralId);
              let seen = seenBroader.get(key);
              if (!seen) {
                seen = new Set();
                seenBroader.set(key, seen);
              }
              if (!seen.has(generalIri)) {
                seen.add(generalIri);
                links.push({ "@id": generalIri });
              }
            }
          }
        }
      }
    }
  });
  return broader;
};

/** The Thing a connection's statements use as their predicate. */
const predicatePrototypeIdOf = (edge, nodePrototypes) => {
  let predicatePrototypeId = edge.typeNodeId; // fallback to type node ID
  if (edge.definitionNodeIds?.[0]) {
    // Find the definition node and get its prototype ID
    const definitionNode = nodePrototypes.get(edge.definitionNodeIds[0]);
    if (definitionNode) {
      predicatePrototypeId = definitionNode.prototypeId || definitionNode.typeNodeId;
    }
  }
  return predicatePrototypeId;
};

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Write what the file uses into its metadata (format change ledger,
 * formatChanges.js):
 *   - features: the records whose fields appear in it, plus any features a
 *     newer build wrote that this one doesn't know, carried for as long as the
 *     data they describe is still banked in a `_preserved` bag
 *   - formatRevision: the newest record this build knows
 *   - minReaderVersion: the oldest format version that can open it, never
 *     lower than what a newer writer said for the features carried
 * Mutates `doc` (just built by the exporter).
 */
const stampFormatFeatures = (doc, carried, featureNotes) => {
  const notes = [featuresOfRoot(doc), ...featureNotes];
  // v3 connections sit outside the webs, in plain objects.
  const v3Edges = doc.relationships?.edges;
  if (v3Edges && typeof v3Edges === 'object') {
    for (const edge of Object.values(v3Edges)) notes.push(featuresOfEntity('edge', edge));
  }
  const { features, hasPreserved } = combineFeatures(notes);
  const rootBag = doc._preserved && typeof doc._preserved === 'object' ? doc._preserved : null;
  const rootHasOtherBags = !!rootBag && Object.keys(rootBag).some((key) => key !== 'newerFeatures');
  const carriedIds = Array.isArray(carried?.ids) ? carried.ids.filter((id) => typeof id === 'string' && !KNOWN_FEATURE_IDS.has(id)) : [];
  const keepCarried = carriedIds.length > 0 && (hasPreserved || rootHasOtherBags);

  doc.metadata.features = keepCarried ? [...features, ...carriedIds.filter((id) => !features.includes(id))] : features;
  doc.metadata.formatRevision = LATEST_FORMAT_REVISION;
  doc.metadata.minReaderVersion = minReaderFor(
    features,
    CURRENT_FORMAT_VERSION,
    keepCarried && typeof carried?.minReaderVersion === 'string' ? carried.minReaderVersion : null
  );

  // The carried list lives in the root bag only while it means something.
  if (rootBag && 'newerFeatures' in rootBag && !keepCarried) {
    const { newerFeatures: _dropped, ...rest } = rootBag;
    doc._preserved = Object.keys(rest).length > 0 ? rest : undefined;
  }
};

/**
 * Export current Zustand store state to .redstring format
 *
 * Each Thing, web (with its connections), layout and summary is built by a
 * pure function of what it reads (above), so `cache` (the save worker's
 * exportCache.js) can hand back the bytes it built last time while those
 * inputs are unchanged. Without a cache, everything is built, as always.
 *
 * @param {Object} storeState - The current state from the Zustand store
 * @param {string} [userDomain] - User's domain for dynamic URI generation
 * @param {Object} [options]
 * @param {boolean} [options.emitV4]
 * @param {Object} [options.cache] - an export cache (exportCache.js); v4 only
 * @returns {Object} Redstring data with dynamic URIs
 */
export const exportToRedstring = (storeState, userDomain = null, { emitV4 = EMIT_V4, cache = null } = {}) => {
  try {
    if (!storeState) {
      throw new Error('Store state is required for export');
    }

    const {
      graphs = new Map(),
      nodePrototypes = new Map(),
      edges = new Map(),
      edgePrototypes = new Map(),
      openGraphIds = [],
      savedNodeIds = new Set(),
      savedGraphIds = new Set(),
      wizardPlansByConversation = {},
      wizardGoalsByConversation = {},
      mergeDismissals = {}
    } = storeState;

  // One reading of the clock per export.
  const now = Date.now();
  // Finished pieces from the last export, reused where nothing they read changed.
  const pieces = emitV4 ? cache : null;
  pieces?.begin();
  // `build(time)`: a piece is stamped with the time it's built at.
  // Each Thing and web notes the format features it uses as it's built (a
  // cached piece keeps its note), for metadata.features (formatChanges.js).
  const featureNotes = [];
  const annotateFor = (kind) => (kind === 'prototype' || kind === 'graph' ? (value) => featuresOfEntity(kind, value) : null);
  const piece = (kind, id, inputs, build) => {
    const annotate = annotateFor(kind);
    if (pieces) {
      const raw = pieces.piece(kind, id, inputs, build, now, annotate);
      if (annotate) featureNotes.push(raw.note);
      return raw;
    }
    const value = build(now);
    if (annotate) featureNotes.push(annotate(value));
    return value;
  };

  // Create a map of instanceId -> prototypeId for efficient lookup
  const instanceToPrototypeMap = new Map();
  graphs.forEach(graph => {
    if (graph.instances) {
      graph.instances.forEach(instance => {
        instanceToPrototypeMap.set(instance.id, instance.prototypeId);
      });
    }
  });

  // Which web each connection is written in (v4, D10). Primary: graph.edgeIds
  // membership. Fallback: the web holding its source or destination instance
  // (handles states where edgeIds is absent/stale).
  const edgeToGraphId = new Map();
  const instanceToGraphId = new Map(); // fallback when edgeIds is missing
  const graphPresent = {};
  graphs.forEach((graph, graphId) => {
    graphPresent[graphId] = true;
    (graph.edgeIds || []).forEach(edgeId => edgeToGraphId.set(edgeId, graphId));
    if (graph.instances) {
      graph.instances.forEach((_, instId) => instanceToGraphId.set(instId, graphId));
    }
  });

  // Each connection with what its entry reads, in its web's list (v4), or as
  // a finished entry for the global relationships section (v3).
  const edgesObj = {};
  const edgesByGraph = new Map();
  edges.forEach((edge, id) => {
    const sourcePrototypeId = instanceToPrototypeMap.get(edge.sourceId);
    const destinationPrototypeId = instanceToPrototypeMap.get(edge.destinationId);
    const predicatePrototypeId = predicatePrototypeIdOf(edge, nodePrototypes);
    if (!emitV4) {
      edgesObj[id] = exportEdgeEntry(edge, id, sourcePrototypeId, destinationPrototypeId, predicatePrototypeId);
      return;
    }
    const owningGraphId =
      edgeToGraphId.get(id) ??
      instanceToGraphId.get(edge.sourceId) ??
      instanceToGraphId.get(edge.destinationId) ??
      null;
    if (owningGraphId != null && hasOwn(graphPresent, owningGraphId)) {
      let list = edgesByGraph.get(String(owningGraphId));
      if (!list) {
        list = [];
        edgesByGraph.set(String(owningGraphId), list);
      }
      list.push([id, edge, sourcePrototypeId, destinationPrototypeId, predicatePrototypeId]);
    }
  });

  // Three-Layer Architecture: Export Spatial Graphs with Instance Collections,
  // v4 with each web's connections inside it (D10, P3.1).
  const spatialGraphs = {};
  graphs.forEach((graph, graphId) => {
    const owned = edgesByGraph.get(String(graphId)) || [];
    const build = () => {
      const entry = exportGraphEntry(graph, graphId);
      if (emitV4) {
        const graphEdges = {};
        for (const [id, edge, sourcePrototypeId, destinationPrototypeId, predicatePrototypeId] of owned) {
          graphEdges[id] = exportEdgeEntry(edge, id, sourcePrototypeId, destinationPrototypeId, predicatePrototypeId);
        }
        entry['redstring:edges'] = graphEdges;
      }
      return entry;
    };
    const inputs = [graph];
    for (const item of owned) inputs.push(...item);
    spatialGraphs[graphId] = piece('graph', graphId, inputs, build);
  });

  // The file's title is the universe Thing's name; before a universe has a
  // Thing, it names the web the universe opens on: the first open one.
  const firstOpenGraph = openGraphIds.map((id) => graphs.get(id)).find(Boolean) || null;
  const universeThing = universeThingOf(storeState);
  const titled = universeThing || firstOpenGraph;
  const schemeIri = schemeIriOf(storeState);
  const universeBlock = universeBlockFor(storeState);

  // Three-Layer Architecture: Export Prototypes as Semantic Classes
  const broader = broaderLinks(nodePrototypes);
  const prototypeSpace = {};
  nodePrototypes.forEach((prototype, id) => {
    const saved = savedNodeIds.has(id);
    const links = broader.get(String(id)) || null;
    const linksKey = links ? links.map(link => link["@id"]).join('\u0000') : null;
    prototypeSpace[id] = piece('prototype', id, [prototype, saved, linksKey, schemeIri],
      (time) => exportPrototypeEntry(prototype, id, saved, links, new Date(time).toISOString(), schemeIri));
  });

  // Note: abstractionChains are now stored directly on node prototypes
  // No separate abstraction axes needed

  // Generate dynamic context if user domain is provided
  const context = userDomain ? uriGenerator.generateContext(userDomain) : REDSTRING_CONTEXT;
  
  // Generate user URIs if domain is provided
  const userURIs = userDomain ? uriGenerator.generateUserURIs(userDomain) : null;

  // Spatial metadata snapshots for agent/CLI workflows
  const layoutSnapshot = {};
  const summarySnapshot = {};
  graphs.forEach((graph, graphId) => {
    layoutSnapshot[graphId] = piece('layout', graphId, [graph], (time) => buildLayoutEntry(graph, time));
    const summaryInputs = gatherSummaryInputs(graph, nodePrototypes, edges);
    summarySnapshot[graphId] = piece('summary', graphId, [graph, ...summaryInputValues(summaryInputs)],
      (time) => buildSummaryEntry(graph, graphId, summaryInputs, time));
  });

  pieces?.end();

  const doc = {
    "@context": context,
    // The universe is both Redstring's CognitiveSpace and a SKOS ConceptScheme
    // (P2.4); its IRI is what every prototype's skos:inScheme points at.
    "@id": schemeIri,
    "@type": ["redstring:CognitiveSpace", "skos:ConceptScheme"],
    "format": `redstring-v${CURRENT_FORMAT_VERSION}`,
    "metadata": {
      "version": CURRENT_FORMAT_VERSION,
      // Preserve the original creation timestamp across saves. It was being
      // re-stamped to "now" on every export, making the universe's true
      // creation date unrecoverable after the first save.
      "created": storeState.universeCreatedAt || storeState._preserved?.metadataCreated || new Date().toISOString(),
      "modified": new Date().toISOString(),
      // Identity stamp: which universe this file belongs to. Used to refuse
      // adopting a same-named file that belongs to a DIFFERENT universe as a
      // save target (which would overwrite it). Absent for pre-stamp files.
      ...(storeState._universeSlug ? { "universeSlug": storeState._universeSlug } : {}),
      "title": (titled?.name) || "New Thing",
      "description": (titled?.description) || "",
      "domain": userDomain || null,
      "userURIs": userURIs,
      "semanticWebCompliant": true,
      "rdfSchemaVersion": "1.1",
      "owlVersion": "2.0",
      "formatHistory": VERSION_HISTORY[CURRENT_FORMAT_VERSION]
    },
    
    // Separated Storage Architecture
    "prototypeSpace": {
      "@type": "redstring:PrototypeSpace",
      "@id": "urn:redstring:space:prototypes",
      "rdfs:label": "Redstring Prototype Space",
      "rdfs:comment": "Collection of semantic classes with spatial properties",
      "prototypes": prototypeSpace
    },
    
    "spatialGraphs": {
      "@type": "redstring:SpatialGraphCollection", 
      "@id": "urn:redstring:space:graphs",
      "rdfs:label": "Redstring Spatial Graphs",
      "rdfs:comment": "Collection of positioned instances within spatial graphs",
      "graphs": spatialGraphs
    },
    
    // v3: edges in a global relationships section. v4 dissolves this — edges
    // live inside their owning spatialGraph entries (D10, P3.1).
    ...(emitV4 ? {} : {
      "relationships": {
        "@type": "redstring:RelationshipCollection",
        "@id": "urn:redstring:space:relationships",
        "rdfs:label": "Redstring Relationships",
        "rdfs:comment": "RDF statements representing connections between instances",
        "edges": edgesObj
      }
    }),
    
    // Global spatial context
    "globalSpatialContext": {
      "@type": "redstring:SpatialContext",
      "redstring:viewport": { "x": 0, "y": 0, "zoom": 1.0 },
      "redstring:canvasSize": { "width": 4000, "height": 3000 }
    },
    
    // The universe's own interface state: the webs it opens on, bookmarks,
    // the wizard's plans. The right panel's tabs, which webs are expanded and
    // whether connection names show are the person's view, never written.
    "userInterface": {
      "@type": "redstring:UserInterfaceState",
      "redstring:openGraphIds": [...openGraphIds],
      "redstring:savedNodeIds": [...savedNodeIds],
      "redstring:savedGraphIds": [...savedGraphIds],
      "redstring:wizardPlansByConversation": (typeof wizardPlansByConversation === 'object' && wizardPlansByConversation) ? wizardPlansByConversation : {},
      "redstring:wizardGoalsByConversation": (typeof wizardGoalsByConversation === 'object' && wizardGoalsByConversation) ? wizardGoalsByConversation : {},
      // "these two things are not the same" — a judgement about the universe,
      // so it travels with the file rather than living in one browser.
      "redstring:mergeDismissals": (typeof mergeDismissals === 'object' && mergeDismissals) ? mergeDismissals : {}
    },
    
    // Spatial metadata snapshots for agent/CLI workflows
    "graphLayouts": layoutSnapshot,
    "graphSummaries": summarySnapshot,

    // Custom connection types (edge prototypes). Serialized as a plain object
    // so user-created / wizard-created connection types survive reload —
    // without this, edges pointing at a custom typeNodeId dangle on every
    // load and the type can't even be re-applied (setEdgeType validates
    // against edgePrototypes). Base types are re-seeded by the store, but
    // exporting them too keeps user recolors/renames of the base "Connection".
    "edgePrototypes": (() => {
      const out = {};
      if (edgePrototypes && typeof edgePrototypes.entries === 'function') {
        for (const [id, proto] of edgePrototypes) out[id] = proto;
      } else if (edgePrototypes && typeof edgePrototypes === 'object') {
        Object.assign(out, edgePrototypes);
      }
      return out;
    })(),

    // Who the universe is (universeIdentity.js). Absent until it has an id.
    ...(universeBlock ? { [UNIVERSE_BLOCK_KEY]: universeBlock } : {}),

    // File-root quarantined unknown fields ride back out verbatim (D1/P1.3).
    // undefined is dropped by JSON.stringify, so absent when there is none.
    "_preserved": storeState._preserved
  };
  stampFormatFeatures(doc, storeState._preserved?.newerFeatures, featureNotes);
  return doc;
  } catch (error) {
    cache?.abort?.();
    console.error('[exportToRedstring] Error during export:', error);
    throw new Error(`Failed to export to Redstring format: ${error.message}`);
  }
};


/**
 * The web a universe opens on, and its defining Thing: the first open web that
 * exists. Nothing when no web is open (the store's load picks one then).
 */
const openingWeb = (graphsMap, openGraphIds) => {
  const id = Array.isArray(openGraphIds) ? openGraphIds.find((gid) => graphsMap.has(gid)) : null;
  if (!id) return { activeGraphId: null, activeDefinitionNodeId: null };
  return { activeGraphId: id, activeDefinitionNodeId: graphsMap.get(id)?.definingNodeIds?.[0] || null };
};

/**
 * The features a document says it uses that this build doesn't know, from its
 * metadata.features and from a list an older build carried in the root bag,
 * with the minimum reader version that came with them.
 */
const readNewerFeatures = (doc) => {
  const ids = new Set();
  const listed = doc?.metadata?.features;
  if (Array.isArray(listed)) for (const id of listed) if (typeof id === 'string') ids.add(id);
  const carried = doc?._preserved?.newerFeatures;
  if (Array.isArray(carried?.ids)) for (const id of carried.ids) if (typeof id === 'string') ids.add(id);
  const unknownFeatures = [...ids].filter((id) => !KNOWN_FEATURE_IDS.has(id));
  if (unknownFeatures.length === 0) return { unknownFeatures: [], minReaderVersion: null };

  const candidates = [doc?.metadata?.minReaderVersion, carried?.minReaderVersion].filter((v) => typeof v === 'string');
  const minReaderVersion = candidates.reduce(
    (best, v) => (best === null || compareFormatVersions(v, best) === 1 ? v : best),
    null
  );
  return { unknownFeatures, minReaderVersion };
};

/**
 * A universe Thing made at load is written and read once on its own, so it
 * reaches the store in exactly the shape it'll come back from the file in:
 * reading the file again is then no change (sync compares the two).
 */
const settleUniverseThing = (storeState) => {
  const thingId = storeState.universeThingId;
  const thing = thingId ? storeState.nodePrototypes.get(thingId) : null;
  if (!thing) return;
  const homeId = thing.definitionGraphIds?.[0];
  const home = homeId ? storeState.graphs.get(homeId) : null;
  const alone = {
    graphs: new Map(home ? [[homeId, home]] : []),
    nodePrototypes: new Map([[thingId, thing]]),
    edges: new Map(),
    openGraphIds: [],
    savedNodeIds: storeState.savedNodeIds instanceof Set && storeState.savedNodeIds.has(thingId) ? new Set([thingId]) : new Set(),
    savedGraphIds: new Set()
  };
  const { storeState: settled } = importFromRedstring(
    JSON.parse(JSON.stringify(exportToRedstring(alone, null, { emitV4: EMIT_V4 })))
  );
  const settledThing = settled.nodePrototypes.get(thingId);
  if (settledThing) storeState.nodePrototypes.set(thingId, settledThing);
  const settledHome = homeId ? settled.graphs.get(homeId) : null;
  if (settledHome) storeState.graphs.set(homeId, settledHome);
};

/**
 * Gives a universe being loaded its universe Thing and home web, when it has
 * webs and no Thing yet (universeIdentity.js), named what its file calls
 * itself. Deterministic in the universe's id and contents, so every device
 * opening the same file makes the same Thing, and the next save writes it.
 * Mutates the plain state; returns whether it added anything.
 */
export const seedUniverseThing = (storeState) => {
  if (!ensureUniverseThing(storeState, { name: storeState?._fileTitle })) return false;
  settleUniverseThing(storeState);
  return true;
};

/**
 * Import .redstring format into Zustand store
 */
export const importFromRedstring = (redstringData, storeActions) => {
  try {
    // Step -1: input must be a real object. A primitive/array/null would
    // otherwise sail through the section reads (which default to {}) and
    // produce a structurally-empty universe with no error — the exact silent
    // "loaded an empty universe" failure this hardening pass exists to kill.
    if (!redstringData || typeof redstringData !== 'object' || Array.isArray(redstringData)) {
      throw new Error(`Not a valid Redstring document (got ${Array.isArray(redstringData) ? 'array' : typeof redstringData})`);
    }

    // Step 0: strip prototype-pollution keys at the ingestion chokepoint. Every
    // load path (file upload, Electron file:read, GitHub pull) funnels through
    // here, so this covers untrusted data regardless of which parser produced it.
    stripDangerousKeys(redstringData);

    // Step 1: Validate format version
    const validation = validateFormatVersion(redstringData);
    
    vlog('[Import] Format validation:', validation);
    
    if (!validation.valid) {
      const error = new Error(validation.error);
      // Preserve the machine-readable reason. Callers distinguish "this is not
      // a Redstring document at all" (a bad read — never write anything) from
      // "this file is too old/new".
      if (validation.code) error.code = validation.code;
      throw error;
    }
    
    // Step 2: Run the migration ledger. This walks any older file up to the
    // current version AND guarantees the canonical top-level shape, so the
    // section read below never has to branch (the historical "prototypeSpace vs
    // legacy vs flat" three-way lives in migrations.js now). It is a near-no-op
    // for current-version files.
    const { data: processedData, applied, upgraded } = runMigrations(redstringData, { now: new Date().toISOString() });
    if (applied.length > 0) {
      vlog('[Import] Migrations applied:', applied);
    }

    // Step 3: Single canonical shape — sections are guaranteed by the ledger.
    const nodesObj = processedData.prototypeSpace?.prototypes || {};
    const graphsObj = processedData.spatialGraphs?.graphs || {};
    // v3: edges in top-level relationships; v4: embedded inside each spatialGraph (D10/P3.2).
    // `!== undefined` distinguishes "absent" (v4) from "present but empty" (valid v3).
    const edgesObj = (() => {
      // `!= null` (not `!== undefined`): a file with `"edges": null` must fall
      // back to `{}`, not crash Object.entries and abort the whole import.
      if (processedData.relationships?.edges != null) {
        return processedData.relationships.edges;
      }
      if (processedData.relationships?.edges === null) {
        return {};
      }
      const collected = {};
      for (const g of Object.values(processedData.spatialGraphs?.graphs || {})) {
        Object.assign(collected, g['redstring:edges'] || {});
      }
      return collected;
    })();
    const userInterface = processedData.userInterface || {};

    //console.log('[DEBUG] Importing edges:', edgesObj);

    // A web, Thing, group or connection that can't be read fails the whole
    // load (thrown after the loops, with every failure named). Each used to be
    // swapped for an empty stand-in that the next save wrote over the real one:
    // on 2026-10-23 a half-edited build threw on every placement and the
    // stand-ins emptied all 812 webs of a universe, past every guard.
    const unreadable = [];
    const couldNotRead = (kind, id, error) => {
      console.warn(`[importFromRedstring] Could not read ${kind} ${id}:`, error);
      unreadable.push({ kind, id, message: error?.message || String(error) });
    };

    // Convert spatial graphs back to Maps and import to store
    const graphsMap = new Map();
    Object.entries(graphsObj).forEach(([id, graph]) => {
      try {
        // Handle both new semantic format and legacy format
        let instancesObj = {};
        let graphName = '';
        let graphDescription = '';
        let definingNodeIds = [];
        let edgeIds = [];
        
        if (graph['@type'] === 'redstring:SpatialGraph') {
          // New semantic format
          instancesObj = graph['redstring:instances'] || {};
          graphName = graph['rdfs:label'] || `Graph ${id}`;
          graphDescription = graph['rdfs:comment'] || '';
          definingNodeIds = ensureArray(graph['redstring:definingNodeIds']);
          edgeIds = ensureArray(graph['redstring:edgeIds']);
        } else {
          // Legacy format - handle both old nested structure and flat structure
          instancesObj = graph.instances || {};
          graphName = graph.name || `Graph ${id}`;
          graphDescription = graph.description || '';
          definingNodeIds = ensureArray(graph.definingNodeIds);
          edgeIds = ensureArray(graph.edgeIds);
        }

        // Convert groups back to Map with proper format conversion
        const groupsMap = new Map();
        let groupsObj = {};
        
        if (graph['@type'] === 'redstring:SpatialGraph') {
          // New semantic format
          groupsObj = graph['redstring:groups'] || {};
        } else {
          // Legacy format
          groupsObj = graph.groups || {};
        }
        
        Object.entries(groupsObj).forEach(([groupId, group]) => {
          try {
            let convertedGroup = {};
            
            if (group['@type'] === 'redstring:Group') {
              // Convert from new semantic format
              convertedGroup = {
                id: groupId,
                name: group['rdfs:label'] || 'Group',
                description: group['rdfs:comment'] || '',
                color: group['redstring:color'] || '#8B0000',
                memberInstanceIds: group['redstring:memberInstanceIds'] || [],
                semanticMetadata: group['redstring:semanticMetadata'] || {
                  type: 'Group',
                  relationships: [],
                  createdAt: new Date().toISOString(),
                  lastModified: new Date().toISOString()
                },
                // Preserve node-group properties
                linkedNodePrototypeId: group['redstring:linkedNodePrototypeId'] || group.linkedNodePrototypeId,
                linkedDefinitionIndex: group['redstring:linkedDefinitionIndex'] ?? group.linkedDefinitionIndex,
                hasCustomLayout: group['redstring:hasCustomLayout'] ?? group.hasCustomLayout,
                anchorInstanceId: group['redstring:anchorInstanceId'] || group.anchorInstanceId,
                definitionFingerprint: group['redstring:definitionFingerprint'] || group.definitionFingerprint || undefined,
                emptyPlaceholderOrigin: group['redstring:emptyPlaceholderOrigin'] || group.emptyPlaceholderOrigin || undefined,
                format: group['redstring:format'] || group.format || undefined,
                linkedFormat: group['redstring:linkedFormat'] || group.linkedFormat || undefined,
                formulaSize: validFormulaSize(group['redstring:formulaSize'] ?? group.formulaSize)
              };
            } else {
              // Legacy format
              convertedGroup = {
                id: groupId,
                name: group.name || 'Group',
                description: group.description || '',
                color: group.color || '#8B0000',
                memberInstanceIds: group.memberInstanceIds || [],
                semanticMetadata: group.semanticMetadata || {
                  type: 'Group',
                  relationships: [],
                  createdAt: new Date().toISOString(),
                  lastModified: new Date().toISOString()
                },
                // Preserve node-group properties
                linkedNodePrototypeId: group.linkedNodePrototypeId,
                linkedDefinitionIndex: group.linkedDefinitionIndex,
                hasCustomLayout: group.hasCustomLayout,
                anchorInstanceId: group.anchorInstanceId,
                definitionFingerprint: group.definitionFingerprint || undefined,
                emptyPlaceholderOrigin: group.emptyPlaceholderOrigin || undefined,
                format: group.format || undefined,
                linkedFormat: group.linkedFormat || undefined,
                formulaSize: validFormulaSize(group.formulaSize)
              };
            }
            
            // Carry the quarantine bag onto the store object (opaque cargo, D1/P1.3)
            if (group._preserved) convertedGroup._preserved = group._preserved;

            groupsMap.set(groupId, convertedGroup);
          } catch (error) {
            couldNotRead('group', groupId, error);
          }
        });

        // Convert instances back to Map with proper format conversion
        const instancesMap = new Map();
        Object.entries(instancesObj).forEach(([instanceId, instance]) => {
          const convertedInstance = { id: instanceId };

          if (instance['@type'] === 'redstring:Instance') {
            const prototypeId = instance['redstring:prototypeId'] || fromIri(instance['rdf:type']?.['@id']);
            if (prototypeId) {
              convertedInstance.prototypeId = prototypeId;
            }

            const label = instance['rdfs:label'];
            if (label !== undefined && label !== null) {
              convertedInstance.name = label;
            }

            const comment = instance['rdfs:comment'];
            if (comment !== undefined && comment !== null) {
              convertedInstance.description = comment;
            }

            const spatial = ensureObject(instance['redstring:spatialContext']);
            const posX = spatial['redstring:xCoordinate'];
            const posY = spatial['redstring:yCoordinate'];
            const scaleValue = spatial['redstring:spatialScale'];

            convertedInstance.x = (posX !== undefined ? posX : instance.x) ?? 0;
            convertedInstance.y = (posY !== undefined ? posY : instance.y) ?? 0;

            if (scaleValue !== undefined || instance.scale !== undefined) {
              convertedInstance.scale = (scaleValue !== undefined ? scaleValue : instance.scale);
            }

            const visual = ensureObject(instance['redstring:visualProperties']);
            const expandedValue = visual['redstring:expanded'];
            if (expandedValue !== undefined) {
              convertedInstance.expanded = expandedValue;
            } else if (instance.expanded !== undefined) {
              convertedInstance.expanded = instance.expanded;
            }

            const visibleValue = visual['redstring:visible'];
            if (visibleValue !== undefined) {
              convertedInstance.visible = visibleValue;
            } else if (instance.visible !== undefined) {
              convertedInstance.visible = instance.visible;
            }

            // Persistent per-instance size multiplier (4.1.0). Only assign when
            // present so pre-4.1.0 files leave it undefined → renders at Medium (1.0).
            const sizeMulValue = visual['redstring:sizeMultiplier'];
            if (sizeMulValue !== undefined) {
              convertedInstance.sizeMul = sizeMulValue;
            } else if (instance.sizeMul !== undefined) {
              convertedInstance.sizeMul = instance.sizeMul;
            }

            // Group anchor properties
            if (instance['redstring:isGroupAnchor']) {
              convertedInstance.isGroupAnchor = true;
            }
            if (instance['redstring:anchorForGroupId']) {
              convertedInstance.anchorForGroupId = instance['redstring:anchorForGroupId'];
            }

            const instanceLabels = instance['redstring:labels'];
            if (instanceLabels && typeof instanceLabels === 'object' && !Array.isArray(instanceLabels)) {
              convertedInstance.labels = { ...instanceLabels };
            }

            // How it shows its definition when it opens (formats/)
            if (typeof instance['redstring:format'] === 'string') convertedInstance.format = instance['redstring:format'];
            if (typeof instance['redstring:linkedFormat'] === 'string') convertedInstance.linkedFormat = instance['redstring:linkedFormat'];
            // The view it is drawn in (formats/views)
            if (typeof instance['redstring:view'] === 'string') convertedInstance.view = instance['redstring:view'];

            // Shown open in place (core/openDefinitions.js)
            const openDefinition = instance['redstring:openDefinition'];
            if (openDefinition && typeof openDefinition === 'object') {
              convertedInstance.openDefinition = {
                index: Number.isInteger(openDefinition['redstring:definitionIndex']) ? openDefinition['redstring:definitionIndex'] : 0,
                offset: {
                  x: Number(openDefinition['redstring:xOffset']) || 0,
                  y: Number(openDefinition['redstring:yOffset']) || 0,
                },
              };
            }
          } else {
            // Legacy format - retain original structure
            convertedInstance.prototypeId = instance.prototypeId;
            if (instance.name !== undefined) convertedInstance.name = instance.name;
            if (instance.description !== undefined) convertedInstance.description = instance.description;
            convertedInstance.x = (instance.x !== undefined ? instance.x : 0);
            convertedInstance.y = (instance.y !== undefined ? instance.y : 0);
            if (instance.scale !== undefined) convertedInstance.scale = instance.scale;
            if (instance.expanded !== undefined) convertedInstance.expanded = instance.expanded;
            if (instance.visible !== undefined) convertedInstance.visible = instance.visible;

            // Preserve any additional legacy properties
            Object.entries(instance).forEach(([key, value]) => {
              if (!(key in convertedInstance)) {
                convertedInstance[key] = value;
              }
            });
          }

          // Carry the quarantine bag onto the store object (opaque cargo, D1/P1.3)
          if (instance._preserved) convertedInstance._preserved = instance._preserved;

          // A build that predates a node's format banked it in _preserved.
          for (const [key, field] of [['redstring:format', 'format'], ['redstring:linkedFormat', 'linkedFormat']]) {
            if (convertedInstance[field]) continue;
            const banked = takeFromPreserved(convertedInstance, key);
            if (typeof banked === 'string') convertedInstance[field] = banked;
          }
          // Before an equation's size was its node's, a node kept its formula's own
          // (redstring:formulaSize). Open, that is the size it was seen at, so it
          // becomes the node's; folded, the node's size wins.
          const ownFormulaSize = validFormulaSize(instance['redstring:formulaSize'] ?? convertedInstance.formulaSize)
            ?? validFormulaSize(takeFromPreserved(convertedInstance, 'redstring:formulaSize'));
          delete convertedInstance.formulaSize;

          // A build that predates open definitions banked the field in _preserved.
          if (!convertedInstance.openDefinition) {
            const banked = takeFromPreserved(convertedInstance, 'redstring:openDefinition');
            if (banked && typeof banked === 'object') {
              convertedInstance.openDefinition = {
                index: Number.isInteger(banked['redstring:definitionIndex']) ? banked['redstring:definitionIndex'] : 0,
                offset: { x: Number(banked['redstring:xOffset']) || 0, y: Number(banked['redstring:yOffset']) || 0 },
              };
            }
          }
          if (ownFormulaSize && convertedInstance.openDefinition && convertedInstance.format === 'formula') {
            convertedInstance.sizeMul = ownFormulaSize;
          }

          instancesMap.set(instanceId, convertedInstance);
        });

        const graphShape = {
          id,
          name: graphName,
          description: graphDescription,
          instances: instancesMap
        };

        if (groupsMap.size > 0) {
          graphShape.groups = groupsMap;
        }

        const cleanDefiningNodeIds = definingNodeIds.filter((value) => value !== undefined && value !== null && value !== '');
        if (cleanDefiningNodeIds.length > 0) {
          graphShape.definingNodeIds = cleanDefiningNodeIds;
        }

        const cleanEdgeIds = edgeIds.filter((value) => value !== undefined && value !== null && value !== '');
        if (cleanEdgeIds.length > 0) {
          graphShape.edgeIds = cleanEdgeIds;
        }

        // A camera saved by an older version (redstring:panOffset/zoomLevel)
        // is not read: webs open framed on their largest cluster.

        // Restore semantic/visual graph fields (see export). Only set when
        // present so absent-in-old-file leaves the store default intact.
        const directedRaw = graph['redstring:directed'] ?? graph.directed;
        if (directedRaw !== undefined) graphShape.directed = directedRaw !== false;
        const colorRaw = graph['redstring:color'] ?? graph.color;
        if (colorRaw != null) graphShape.color = colorRaw;
        const pictureRaw = graph['redstring:picture'] ?? graph.picture;
        if (pictureRaw != null) graphShape.picture = pictureRaw;
        const createdAtRaw = graph['redstring:createdAt'] ?? graph.createdAt;
        if (createdAtRaw != null) graphShape.createdAt = createdAtRaw;
        // The order its Things are listed in (formats/views). One an older build banked comes back first (formatChanges.js).
        const listOrderRaw = graph['redstring:listOrder'] ?? graph.listOrder;
        if (Array.isArray(listOrderRaw)) {
          const listOrder = listOrderRaw.filter((id) => typeof id === 'string' && id);
          if (listOrder.length) graphShape.listOrder = listOrder;
        }

        // Carry the quarantine bag onto the store object (opaque cargo, D1/P1.3)
        if (graph._preserved) graphShape._preserved = graph._preserved;

        graphsMap.set(id, graphShape);
      } catch (error) {
        couldNotRead('web', id, error);
      }
    });

    const nodesMap = new Map();
    Object.entries(nodesObj).forEach(([id, prototype]) => {
      try {
        let convertedPrototype = {};
        
        if (prototype['@type']?.includes('redstring:Prototype')) {
          const spatial = ensureObject(prototype['redstring:spatialContext']);
          const visual = ensureObject(prototype['redstring:visualProperties']);
          const cognitive = ensureObject(prototype['redstring:cognitiveProperties']);
          const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

          convertedPrototype = { id };

          if (hasOwn(prototype, 'name') || hasOwn(prototype, 'rdfs:label')) {
            convertedPrototype.name = coalesce(prototype.name, prototype['rdfs:label']);
          }

          if (hasOwn(prototype, 'description') || hasOwn(prototype, 'rdfs:comment')) {
            convertedPrototype.description = coalesce(prototype.description, prototype['rdfs:comment']);
          }

          if (hasOwn(prototype, 'x') || hasOwn(spatial, 'redstring:xCoordinate')) {
            convertedPrototype.x = coalesce(prototype.x, spatial['redstring:xCoordinate']);
          }

          if (hasOwn(prototype, 'y') || hasOwn(spatial, 'redstring:yCoordinate')) {
            convertedPrototype.y = coalesce(prototype.y, spatial['redstring:yCoordinate']);
          }

          if (hasOwn(prototype, 'scale') || hasOwn(spatial, 'redstring:spatialScale')) {
            convertedPrototype.scale = coalesce(prototype.scale, spatial['redstring:spatialScale']);
          }

          if (hasOwn(prototype, 'color') || hasOwn(visual, 'redstring:cognitiveColor')) {
            convertedPrototype.color = coalesce(prototype.color, visual['redstring:cognitiveColor']);
          }

          // Detect auto-enriched nodes to skip importing their embedded image data
          // (auto-enriched images are re-fetched from Wikipedia URLs in semanticMetadata)
          // Check multiple signals: semanticMetadata flag OR wikipedia URL in external links (old files)
          const smRaw = prototype['redstring:semanticMetadata'] ?? prototype.semanticMetadata;
          // External links may sit on any sameness-ladder rung (D8/P2.5): owl:sameAs
          // (bare URLs) or skos:exactMatch/closeMatch ({@id} refs). Flatten them to
          // a plain URL list for both auto-enrich detection and link recovery.
          const ladderUrl = (v) => (v && typeof v === 'object') ? v['@id'] : v;
          const linksRaw = [
            ...ensureArray(prototype['owl:sameAs']),
            ...ensureArray(prototype['skos:exactMatch']),
            ...ensureArray(prototype['skos:closeMatch']),
            ...ensureArray(prototype.externalLinks)
          ].map(ladderUrl).filter((u) => u !== undefined && u !== null && u !== '');
          // Only treat images as re-fetchable (droppable) when the node is
          // EXPLICITLY flagged auto-enriched AND we still have the Wikipedia
          // thumbnail URL to re-fetch from. The old heuristic — "any node with
          // a wikipedia.org external link" — silently dropped user-uploaded
          // photos from nodes that merely happened to cite Wikipedia, with no
          // way to get them back. When in doubt, KEEP the image.
          const isAutoEnriched = !!smRaw?.autoEnriched && !!smRaw?.wikipediaThumbnail;

          if (!isAutoEnriched) {
            if (hasOwn(prototype, 'imageSrc') || hasOwn(visual, 'redstring:imageSrc')) {
              convertedPrototype.imageSrc = coalesce(prototype.imageSrc, visual['redstring:imageSrc']);
            }

            if (hasOwn(prototype, 'thumbnailSrc') || hasOwn(visual, 'redstring:thumbnailSrc')) {
              convertedPrototype.thumbnailSrc = coalesce(prototype.thumbnailSrc, visual['redstring:thumbnailSrc']);
            }
          }

          if (hasOwn(prototype, 'imageAspectRatio') || hasOwn(visual, 'redstring:imageAspectRatio')) {
            convertedPrototype.imageAspectRatio = coalesce(prototype.imageAspectRatio, visual['redstring:imageAspectRatio']);
          }

          // Content-addressed full-resolution image. Coexists with an
          // inline imageSrc rather than replacing it: a file may hold either
          // form (or, mid-migration, both), and the reader must keep accepting
          // inline data URLs forever — .redstring is a format other people's
          // files are written in, not just ours.
          //
          // Also recovered from _preserved: an older build that read this file
          // quarantined the ref there, and dropping it on the way back in would
          // undo exactly the protection that quarantine provides.
          const preservedProto = prototype._preserved || {};
          const fromPreserved = (key) => {
            for (const bucket of Object.values(preservedProto)) {
              if (bucket && typeof bucket === 'object' && bucket[key] != null) return bucket[key];
            }
            return undefined;
          };

          const imageRef =
            prototype['redstring:imageRef'] ?? prototype.imageRef ?? fromPreserved('redstring:imageRef');
          if (imageRef != null) convertedPrototype.imageRef = imageRef;

          const imageRefExt =
            prototype['redstring:imageRefExt'] ?? prototype.imageRefExt ?? fromPreserved('redstring:imageRefExt');
          if (imageRefExt != null) convertedPrototype.imageRefExt = imageRefExt;

          const labels = prototype['redstring:labels'] ?? prototype.labels ?? fromPreserved('redstring:labels');
          if (labels && typeof labels === 'object' && !Array.isArray(labels)) convertedPrototype.labels = { ...labels };

          // Semantic enrichment metadata (Wikipedia URLs, confidence, auto-enrich flag)
          if (hasOwn(prototype, 'redstring:semanticMetadata') || hasOwn(prototype, 'semanticMetadata')) {
            convertedPrototype.semanticMetadata = prototype['redstring:semanticMetadata'] ?? prototype.semanticMetadata ?? null;
          }

          // Recover external links. rdfs:seeAlso is the complete, ordered list —
          // every link regardless of rung — so it is the only source that
          // survives a prototype whose links sit on DIFFERENT rungs. Reading a
          // single rung (as this used to) silently dropped the closeMatch links
          // of any node that also had a sameAs link. Unioning the rungs instead
          // would double-count links emitted on two rungs and lose their order,
          // which test/formats/property.test.js asserts on.
          //
          // The rung chain stays as the fallback for documents written before
          // rdfs:seeAlso carried the full list.
          const sameAsRung =
            hasOwn(prototype, 'rdfs:seeAlso') ? prototype['rdfs:seeAlso']
            : hasOwn(prototype, 'owl:sameAs') ? prototype['owl:sameAs']
            : hasOwn(prototype, 'skos:exactMatch') ? prototype['skos:exactMatch']
            : hasOwn(prototype, 'skos:closeMatch') ? prototype['skos:closeMatch']
            : prototype.externalLinks;
          convertedPrototype.externalLinks = ensureArray(sameAsRung).map(ladderUrl);

          if (hasOwn(prototype, 'owl:equivalentClass') || hasOwn(prototype, 'equivalentClasses')) {
            convertedPrototype.equivalentClasses = ensureArray(prototype['owl:equivalentClass'] ?? prototype.equivalentClasses);
          }

          if (hasOwn(prototype, 'redstring:citations') || hasOwn(prototype, 'citations')) {
            convertedPrototype.citations = ensureArray(prototype['redstring:citations'] ?? prototype.citations);
          }

          // Abstraction-chain flags + createdAt (round-trip with export above)
          if (hasOwn(prototype, 'redstring:isSpecificityChainNode') || hasOwn(prototype, 'isSpecificityChainNode')) {
            convertedPrototype.isSpecificityChainNode = !!(prototype['redstring:isSpecificityChainNode'] ?? prototype.isSpecificityChainNode);
          }
          if (hasOwn(prototype, 'redstring:hasSpecificityChain') || hasOwn(prototype, 'hasSpecificityChain')) {
            convertedPrototype.hasSpecificityChain = !!(prototype['redstring:hasSpecificityChain'] ?? prototype.hasSpecificityChain);
          }
          if (hasOwn(prototype, 'redstring:createdAt') || hasOwn(prototype, 'createdAt')) {
            convertedPrototype.createdAt = prototype['redstring:createdAt'] ?? prototype.createdAt;
          }

          if (hasOwn(prototype, 'redstring:definitionGraphIds') || hasOwn(prototype, 'definitionGraphIds')) {
            convertedPrototype.definitionGraphIds = ensureArray(prototype['redstring:definitionGraphIds'] ?? prototype.definitionGraphIds).filter((value) => value !== undefined && value !== null && value !== '');
          }

          if (hasOwn(prototype, 'redstring:bio') || hasOwn(prototype, 'bio')) {
            convertedPrototype.bio = prototype['redstring:bio'] ?? prototype.bio;
          }

          if (hasOwn(prototype, 'redstring:conjugation') || hasOwn(prototype, 'conjugation')) {
            convertedPrototype.conjugation = prototype['redstring:conjugation'] ?? prototype.conjugation;
          }

          if (hasOwn(prototype, 'redstring:typeNodeId') || hasOwn(prototype, 'typeNodeId') || hasOwn(prototype, 'rdfs:subClassOf')) {
            convertedPrototype.typeNodeId = coalesce(
              prototype['redstring:typeNodeId'],
              coalesce(
                prototype.typeNodeId,
                fromIri(prototype['rdfs:subClassOf']?.['@id'])
              )
            );
          }

          if (hasOwn(prototype, 'redstring:abstractionChains') || hasOwn(prototype, 'abstractionChains')) {
            convertedPrototype.abstractionChains = ensureObject(
              prototype['redstring:abstractionChains'] ?? prototype.abstractionChains
            );
          }

          if (hasOwn(cognitive, 'redstring:personalMeaning') || hasOwn(prototype, 'personalMeaning')) {
            convertedPrototype.personalMeaning = coalesce(cognitive['redstring:personalMeaning'], prototype.personalMeaning);
          }

          if (hasOwn(cognitive, 'redstring:cognitiveAssociations') || hasOwn(prototype, 'cognitiveAssociations')) {
            convertedPrototype.cognitiveAssociations = ensureArray(
              cognitive['redstring:cognitiveAssociations'] ?? prototype.cognitiveAssociations
            );
          }

          // Agent configuration
          if (hasOwn(prototype, 'redstring:agentConfig') || hasOwn(prototype, 'agentConfig')) {
            convertedPrototype.agentConfig = prototype['redstring:agentConfig'] ?? prototype.agentConfig ?? null;
          } else {
            convertedPrototype.agentConfig = null; // Default to null if not present
          }
        } else {
          // Legacy format - handle old structure
          const { spatial = {}, media = {}, cognitive = {}, semantic = {}, ...nodeData } = prototype;
          convertedPrototype = {
            ...nodeData,
            id,
            x: spatial.x || 0,
            y: spatial.y || 0,
            scale: spatial.scale || 1.0,
            imageSrc: media.image,
            thumbnailSrc: media.thumbnail,
            imageAspectRatio: media.aspectRatio,
            externalLinks: semantic.externalLinks || [],
            equivalentClasses: semantic.equivalentClasses || [],
            citations: semantic.citations || [],
            agentConfig: nodeData.agentConfig || null // Preserve agentConfig if present in legacy format
          };
        }
        
        if (convertedPrototype.definitionGraphIds) {
          convertedPrototype.definitionGraphIds = convertedPrototype.definitionGraphIds.filter((value) => value !== undefined && value !== null && value !== '');
        }

        if (convertedPrototype.externalLinks) {
          convertedPrototype.externalLinks = convertedPrototype.externalLinks.map((value) => value);
        }

        if (convertedPrototype.equivalentClasses) {
          convertedPrototype.equivalentClasses = convertedPrototype.equivalentClasses.map((value) => value);
        }

        if (convertedPrototype.citations) {
          convertedPrototype.citations = convertedPrototype.citations.map((value) => value);
        }

        Object.keys(convertedPrototype).forEach((key) => {
          if (convertedPrototype[key] === undefined) {
            delete convertedPrototype[key];
          }
        });

        // Carry the quarantine bag onto the store object (opaque cargo, D1/P1.3)
        if (prototype._preserved) convertedPrototype._preserved = prototype._preserved;

        nodesMap.set(id, convertedPrototype);
        
        // Note: rdfs:subClassOf relationships are preserved in the semantic format
        // but don't need to be imported back into abstractionChains as they are
        // generated dynamically from abstractionChains during export
      } catch (error) {
        couldNotRead('Thing', id, error);
      }
    });

    const edgesMap = new Map();
    Object.entries(edgesObj).forEach(([id, edge]) => {
      try {
        //console.log('[DEBUG] Processing edge:', id, edge);
        let edgeData;
        
        // Check if this is the new dual-format (has both native and RDF data)
        if (edge.sourceId && edge.destinationId && edge.hasOwnProperty('rdfStatements')) {
          //console.log('[DEBUG] Edge is in dual format');
          // Use the native Redstring format for the application
          edgeData = {
            id: edge.id,
            sourceId: edge.sourceId,
            destinationId: edge.destinationId,
            name: edge.name,
            description: edge.description,
            typeNodeId: edge.typeNodeId,
            definitionNodeIds: edge.definitionNodeIds,
            directionality: edge.directionality,
          };
          // Edge provenance rides in semanticMetadata (P2.6)
          const edgeSemMeta = edge['redstring:semanticMetadata'] ?? edge.semanticMetadata;
          if (edgeSemMeta) edgeData.semanticMetadata = edgeSemMeta;
          // Ends reached through definitions opened in place (core/openDefinitions.js)
          if (Array.isArray(edge.sourceVia) && edge.sourceVia.length > 0) edgeData.sourceVia = [...edge.sourceVia];
          if (Array.isArray(edge.destinationVia) && edge.destinationVia.length > 0) edgeData.destinationVia = [...edge.destinationVia];
        }
        // Check if this is an old RDF statement format (legacy)
        else if (edge['@type'] === 'Statement' && edge.subject && edge.object) {
          //console.log('[DEBUG] Edge is in legacy RDF statement format');
          // Reconstruct from RDF statement format
          edgeData = {
            id,
            name: edge.name,
            description: edge.description,
            sourceId: edge.originalSourceId || fromIri(edge.subject['@id']),
            destinationId: edge.originalDestinationId || fromIri(edge.object['@id']),
            typeNodeId: fromIri(edge.predicate?.['@id']),
          };
        }
        // This is the old format - use the edge data directly
        else {
          //console.log('[DEBUG] Edge is in old format');
          edgeData = {
            ...edge,
            id // Ensure ID is preserved
          };
        }
        
        //console.log('[DEBUG] Final edge data:', edgeData);
        
        // Convert directionality.arrowsToward from Array back to Set if it exists
        if (edgeData.directionality && edgeData.directionality.arrowsToward) {
          if (Array.isArray(edgeData.directionality.arrowsToward)) {
            edgeData.directionality.arrowsToward = new Set(edgeData.directionality.arrowsToward);
          } else if (edgeData.directionality.arrowsToward instanceof Set) {
            // Already a Set, no conversion needed
          } else {
            // Invalid format, reset to empty Set
            edgeData.directionality.arrowsToward = new Set();
          }
        } else if (!edgeData.directionality) {
          // Ensure directionality exists for backwards compatibility
          edgeData.directionality = { arrowsToward: new Set() };
        } else if (!edgeData.directionality.arrowsToward) {
          // directionality exists but arrowsToward is missing
          edgeData.directionality.arrowsToward = new Set();
        }
        
        // Carry the quarantine bag onto the store object (opaque cargo, D1/P1.3)
        if (edge._preserved) edgeData._preserved = edge._preserved;

        // A build that predates open definitions banked the vias in _preserved.
        for (const key of ['sourceVia', 'destinationVia']) {
          const banked = takeFromPreserved(edgeData, key);
          if (!edgeData[key] && Array.isArray(banked) && banked.length > 0) edgeData[key] = [...banked];
        }

        edgesMap.set(id, edgeData);
      } catch (error) {
        couldNotRead('connection', id, error);
      }
    });

    //console.log('[DEBUG] Final edges map:', edgesMap);

    if (unreadable.length > 0) {
      const first = unreadable[0];
      const error = new Error(
        `${unreadable.length} item${unreadable.length === 1 ? '' : 's'} could not be read `
        + `(first: ${first.kind} ${first.id}: ${first.message}). Nothing was loaded, so nothing is overwritten.`
      );
      error.code = 'UNREADABLE_ITEMS';
      error.unreadable = unreadable;
      throw error;
    }

    // Note: abstractionChains are stored directly on node prototypes

    // Extract UI state from either new format or legacy format
    const uiState = userInterface || {};
    const extractedOpenGraphIds = uiState['redstring:openGraphIds'] || uiState.openGraphIds || [];
    const extractedSavedNodeIds = uiState['redstring:savedNodeIds'] || uiState.savedNodeIds || [];
    const extractedSavedGraphIds = uiState['redstring:savedGraphIds'] || uiState.savedGraphIds || [];
    const extractedWizardPlansByConversation = uiState['redstring:wizardPlansByConversation'] || {};
    const extractedWizardGoalsByConversation = uiState['redstring:wizardGoalsByConversation'] || {};
    const extractedMergeDismissals = uiState['redstring:mergeDismissals'] || uiState.mergeDismissals || {};

    // Rehydrate custom edge prototypes (connection types). Absent in older
    // files — the store re-seeds base + agent types, so leaving the Map empty
    // (rather than undefined) lets the store merge defaults back in.
    const edgePrototypesMap = new Map();
    const edgeProtoObj = processedData.edgePrototypes || {};
    if (edgeProtoObj && typeof edgeProtoObj === 'object') {
      for (const [id, proto] of Object.entries(edgeProtoObj)) {
        edgePrototypesMap.set(id, proto);
      }
    }

    // Return the converted state for file storage to use
    const storeState = {
      graphs: graphsMap,
      nodePrototypes: nodesMap,
      edges: edgesMap,
      edgePrototypes: edgePrototypesMap,
      openGraphIds: Array.isArray(extractedOpenGraphIds) ? extractedOpenGraphIds : [],
      // The universe opens on its first open web. An active web saved by an
      // older version is not read.
      ...openingWeb(graphsMap, extractedOpenGraphIds),
      // The panel's tabs and expanded webs saved by an older version are not
      // read: they are the person's view. A reload of the universe already
      // open keeps the current ones (loadUniverseFromFile).
      expandedGraphIds: new Set(),
      rightPanelTabs: [{ type: 'home', isActive: true }],
      savedNodeIds: new Set(Array.isArray(extractedSavedNodeIds) ? extractedSavedNodeIds : []),
      savedGraphIds: new Set(Array.isArray(extractedSavedGraphIds) ? extractedSavedGraphIds : []),
      wizardPlansByConversation: extractedWizardPlansByConversation,
      wizardGoalsByConversation: extractedWizardGoalsByConversation,
      mergeDismissals: (extractedMergeDismissals && typeof extractedMergeDismissals === 'object' && !Array.isArray(extractedMergeDismissals))
        ? extractedMergeDismissals
        : {}
    };

    // Who the universe is (universeIdentity.js). Read before the root bag is
    // carried over: a build that predates the block banked it there, and once
    // this build owns the field again the stale copy must not ride along.
    const identity = readUniverseBlock(processedData, takeFromPreserved);

    // Carry the file-root quarantine bag through (opaque cargo, D1/P1.3)
    if (processedData._preserved) storeState._preserved = processedData._preserved;

    // Features a newer build wrote that this one doesn't know. Their data is
    // in _preserved; the list rides in the root bag so the next save still
    // says the file uses them, and the person hears that an update shows them.
    const formatNotice = readNewerFeatures(processedData);
    if (formatNotice.unknownFeatures.length > 0) {
      storeState._preserved = {
        ...(storeState._preserved || {}),
        newerFeatures: { ids: formatNotice.unknownFeatures, minReaderVersion: formatNotice.minReaderVersion }
      };
      reportFormatNotice(formatNotice);
    } else if (storeState._preserved && 'newerFeatures' in storeState._preserved) {
      const { newerFeatures: _known, ...rest } = storeState._preserved;
      if (Object.keys(rest).length > 0) storeState._preserved = rest;
      else delete storeState._preserved;
    }

    // Preserve the universe's original creation timestamp so re-export doesn't
    // reset it to "now" (see export metadata.created).
    if (processedData.metadata?.created) {
      storeState.universeCreatedAt = processedData.metadata.created;
    }

    // An older file has no id: it gets the one derived from what it says about
    // itself, the same on every device and every side of a sync merge, so
    // opening it changes nothing. The next save writes it.
    storeState.universeId = identity.universeId
      || legacyUniverseId({
        created: processedData.metadata?.created,
        slug: processedData.metadata?.universeSlug,
        graphIds: [...graphsMap.keys()]
      })
      || mintUniverseId();
    storeState.universeThingId = identity.thingId && nodesMap.has(identity.thingId) ? identity.thingId : null;
    storeState.universeDerivedFrom = identity.derivedFromId;
    // What the file calls itself, for naming its universe Thing when the store
    // loads it (seedUniverseThing). Not kept: the store's load drops it.
    storeState._fileTitle = typeof processedData.metadata?.title === 'string' ? processedData.metadata.title : null;

    // Links, image sources and colours from the file: drop the ones no sink
    // should ever receive (see sanitizeImported.js). Render sinks check again.
    sanitizeImportedState(storeState);

    return {
      storeState,
      errors: [], // For now, no error handling
      version: {
        imported: validation.version,
        current: CURRENT_FORMAT_VERSION,
        // A version we ASSUMED from the file's shape is not a migration the
        // file asked for. `migrated` used to trigger automatic write-backs,
        // so an inferred version must never set it.
        migrated: validation.needsMigration && validation.versionDeclared !== false,
        migratedTo: validation.needsMigration ? CURRENT_FORMAT_VERSION : null,
        versionInferred: validation.versionDeclared === false,
        // The format change records whose migrate ran on this read.
        upgraded: upgraded || []
      },
      // Features in the file this build doesn't know (written by a newer
      // Redstring). Empty when there are none. They are kept, not dropped.
      formatNotice
    };
  } catch (error) {
    console.error('[importFromRedstring] Critical error during import:', error);
    // FAIL LOUDLY. This used to return an empty universe "to prevent complete
    // failure" — but a caller cannot distinguish that from a legitimately
    // empty file, so the empty state would flow into the store, become the
    // new save baseline, and the next autosave would overwrite the user's
    // real file with nothing. A failed import must surface as a failed load.
    const wrapped = new Error(`Failed to import Redstring file: ${error.message}`);
    // Keep the reason machine-readable through the wrap — callers check
    // `.code === 'NOT_A_REDSTRING_DOCUMENT'` to tell a bad read from a bad file.
    if (error?.code) wrapped.code = error.code;
    wrapped.cause = error;
    throw wrapped;
  }
};

/**
 * Generate file download for .redstring format
 */
export const downloadRedstringFile = (storeState, filename = 'cognitive-space.redstring') => {
  const redstringData = exportToRedstring(storeState);
  // Bytes built a piece at a time, like a save (universeBytes.js).
  const blob = new Blob([serializeRedstring(redstringData)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

/**
 * Handle file upload and import
 */
export const uploadRedstringFile = (file, storeActions) => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        // Prototype-pollution-safe parse: strips __proto__/constructor/prototype
        // keys before the untrusted file data flows into the store.
        const redstringData = safeJsonParse(e.target.result);
        if (!redstringData || typeof redstringData !== 'object' || Array.isArray(redstringData)) {
          throw new Error('Redstring file must contain a JSON object at the top level');
        }
        importFromRedstring(redstringData, storeActions);
        resolve(redstringData);
      } catch (error) {
        reject(new Error(`Failed to parse Redstring file: ${error.message}`));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}; 
