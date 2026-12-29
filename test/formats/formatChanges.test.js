import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORMAT_CHANGES,
  LATEST_FORMAT_REVISION,
  detectFeatures,
  changeOwnedKeys,
  compareFormatVersions,
  minReaderOf
} from '../../src/formats/formatChanges.js';
import {
  KNOWN_ROOT_KEYS,
  KNOWN_PROTOTYPE_KEYS,
  KNOWN_GRAPH_KEYS,
  KNOWN_GROUP_KEYS,
  KNOWN_INSTANCE_KEYS,
  KNOWN_EDGE_KEYS,
  MIGRATIONS,
  runMigrations
} from '../../src/formats/migrations.js';
import {
  CURRENT_FORMAT_VERSION,
  exportToRedstring,
  importFromRedstring,
  validateFormatVersion
} from '../../src/formats/redstringFormat.js';
import { onFormatNotice, resetFormatNoticesForTests } from '../../src/formats/formatNotices.js';

/**
 * The format change ledger (src/formats/formatChanges.js) and the sample file
 * every record carries. Adding a record without its sample, or a field the
 * reader doesn't keep, fails here.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'format-changes');
const load = (change) => JSON.parse(readFileSync(join(FIXTURES, change.fixture), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));

const KNOWN = {
  root: KNOWN_ROOT_KEYS,
  prototype: KNOWN_PROTOTYPE_KEYS,
  graph: KNOWN_GRAPH_KEYS,
  group: KNOWN_GROUP_KEYS,
  instance: KNOWN_INSTANCE_KEYS,
  edge: KNOWN_EDGE_KEYS
};

// Every entity of a kind in a written document.
const entitiesOf = (doc, on) => {
  if (on === 'root') return [doc];
  if (on === 'prototype') return Object.values(doc.prototypeSpace?.prototypes || {});
  const graphs = Object.values(doc.spatialGraphs?.graphs || {});
  if (on === 'graph') return graphs;
  const key = { group: 'redstring:groups', instance: 'redstring:instances', edge: 'redstring:edges' }[on];
  return graphs.flatMap((g) => Object.values(g[key] || {}));
};

const counts = (storeState) => ({
  prototypes: storeState.nodePrototypes.size,
  graphs: storeState.graphs.size,
  edges: storeState.edges.size,
  groups: [...storeState.graphs.values()].reduce((n, g) => n + (g.groups?.size || 0), 0)
});

// Every `_preserved` bag anywhere in a document, as [where, bag].
const bagsIn = (doc) => {
  const out = [];
  for (const on of ['prototype', 'graph', 'group', 'instance', 'edge']) {
    for (const entity of entitiesOf(doc, on)) if (entity._preserved) out.push([on, entity._preserved]);
  }
  return out;
};

afterEach(() => {
  vi.restoreAllMocks();
  resetFormatNoticesForTests();
});

describe('the format change ledger', () => {
  it('numbers its records 1, 2, 3… with no gaps', () => {
    FORMAT_CHANGES.forEach((change, i) => expect(change.revision).toBe(i + 1));
    expect(LATEST_FORMAT_REVISION).toBe(FORMAT_CHANGES.length);
  });

  it('gives every record a unique kebab-case id, a date, a summary and a sample file name', () => {
    const ids = new Set();
    for (const change of FORMAT_CHANGES) {
      expect(change.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(ids.has(change.id)).toBe(false);
      ids.add(change.id);
      expect(change.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof change.summary).toBe('string');
      expect(change.summary.length).toBeGreaterThan(10);
      expect(change.fixture).toBe(`${change.id}.redstring`);
      expect(Array.isArray(change.fields)).toBe(true);
    }
  });

  it('keeps its records in date order', () => {
    for (let i = 1; i < FORMAT_CHANGES.length; i++) {
      expect(FORMAT_CHANGES[i].date >= FORMAT_CHANGES[i - 1].date).toBe(true);
    }
  });

  it('only moves the version forward, and only a breaking change moves the major', () => {
    for (let i = 1; i < FORMAT_CHANGES.length; i++) {
      const before = FORMAT_CHANGES[i - 1].version;
      const change = FORMAT_CHANGES[i];
      expect(compareFormatVersions(change.version, before)).toBeGreaterThanOrEqual(0);
      if (parseInt(change.version, 10) > parseInt(before, 10)) expect(change.breaking).toBe(true);
    }
  });

  it('has a migration step for every breaking change after the first v4 record', () => {
    for (const change of FORMAT_CHANGES.filter((c) => c.breaking && c.revision > 1)) {
      expect(MIGRATIONS.some((step) => step.to === change.version)).toBe(true);
    }
  });

  it('sets the format version: the newest record\'s', () => {
    expect(CURRENT_FORMAT_VERSION).toBe(FORMAT_CHANGES[FORMAT_CHANGES.length - 1].version);
  });

  it('says which entity each field is on', () => {
    for (const change of FORMAT_CHANGES) {
      for (const field of change.fields) {
        expect(['root', 'prototype', 'graph', 'group', 'instance', 'edge']).toContain(field.on);
        expect(typeof field.key).toBe('string');
      }
    }
  });

  it('makes every top-level field a record adds known to the quarantine', () => {
    for (const on of Object.keys(KNOWN)) {
      for (const key of changeOwnedKeys(on)) expect(KNOWN[on].has(key), `${on} ${key}`).toBe(true);
    }
  });

  it('has a sample file for every record, and no sample without a record', () => {
    const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.redstring')).sort();
    expect(files).toEqual(FORMAT_CHANGES.map((c) => c.fixture).sort());
    for (const change of FORMAT_CHANGES) expect(existsSync(join(FIXTURES, change.fixture))).toBe(true);
  });

  it('only gives a record a migrate that is a function', () => {
    for (const change of FORMAT_CHANGES) {
      if ('migrate' in change) expect(typeof change.migrate).toBe('function');
    }
  });
});

describe.each(FORMAT_CHANGES.map((c) => [c.id, c]))('the %s sample', (_id, change) => {
  it('opens in this build', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const doc = load(change);
    expect(validateFormatVersion(doc).valid).toBe(true);
    const { storeState } = importFromRedstring(clone(doc));
    expect(storeState.nodePrototypes.size).toBeGreaterThan(0);
  });

  if (change.fields.length > 0 && change.id !== 'format-tracking') {
    it('uses the feature it is the sample of', () => {
      expect(detectFeatures(load(change)).features).toContain(change.id);
    });
  }

  // metadata is written from what the app sets on the store (universeSlug is
  // the backend's stamp), not read back by the importer; those fields are
  // checked where they're used.
  const roundTrips = change.fields.length > 0 && change.id !== 'format-tracking'
    && change.fields.some((f) => f.inside !== 'metadata');
  if (roundTrips) {
    it('keeps the feature through a save in this build', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const first = importFromRedstring(clone(load(change))).storeState;
      const written = exportToRedstring(first);
      expect(written.metadata.features).toContain(change.id);
      expect(detectFeatures(written).features).toContain(change.id);
      const second = importFromRedstring(clone(written)).storeState;
      expect(counts(second)).toEqual(counts(first));
      // This build wrote it, so nothing it knows is left in a bag.
      expect(bagsIn(exportToRedstring(second))).toEqual([]);
    });
  }

  const topLevel = change.fields.filter((f) => !f.inside && f.on !== 'root');
  if (topLevel.length > 0) {
    it('comes back whole after a save in a build that predates it', () => {
      // What a build without this record does: bank the fields it doesn't know
      // into _preserved[its version], and write metadata without a revision.
      const doc = clone(load(change));
      delete doc.metadata.formatRevision;
      delete doc.metadata.features;
      let banked = 0;
      for (const field of topLevel) {
        for (const entity of entitiesOf(doc, field.on)) {
          if (!(field.key in entity)) continue;
          entity._preserved = { ...(entity._preserved || {}), '4.1.0': { ...(entity._preserved?.['4.1.0'] || {}), [field.key]: entity[field.key] } };
          delete entity[field.key];
          banked++;
        }
      }
      expect(banked).toBeGreaterThan(0);
      expect(detectFeatures(doc).features).not.toContain(change.id);

      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const written = exportToRedstring(importFromRedstring(doc).storeState);
      expect(written.metadata.features).toContain(change.id);
      expect(bagsIn(written)).toEqual([]);
    });

    it('drops a stale banked copy when the writer already knew the field', () => {
      const doc = clone(load(change));
      doc.metadata.formatRevision = LATEST_FORMAT_REVISION;
      const field = topLevel[0];
      const entity = entitiesOf(doc, field.on).find((e) => field.key in e);
      // A bag holding an old value of a field the writer itself wrote is stale.
      entity._preserved = { '4.1.0': { [field.key]: 'stale' } };
      const written = exportToRedstring(importFromRedstring(doc).storeState);
      expect(JSON.stringify(written)).not.toContain('"stale"');
    });
  }

  if (typeof change.migrate === 'function') {
    it('has a migrate that changes nothing the second time', () => {
      const once = change.migrate(clone(load(change)), { now: null });
      const twice = change.migrate(clone(once), { now: null });
      expect(twice).toEqual(once);
    });
  }
});

describe('what every file says about itself', () => {
  const state = () => importFromRedstring(clone(load(FORMAT_CHANGES.find((c) => c.id === 'format-tracking')))).storeState;

  it('lists its features, the revision that wrote it and its minimum reader', () => {
    const doc = exportToRedstring(state());
    // Every file a 1.1 build writes names its universe (universe-identity).
    expect(doc.metadata.features).toEqual(['v4-dataset', 'node-size', 'formats-and-labels', 'formula-size', 'universe-identity']);
    expect(doc.metadata.formatRevision).toBe(LATEST_FORMAT_REVISION);
    expect(doc.metadata.minReaderVersion).toBe('4.0.0');
    expect(doc.format).toBe(`redstring-v${CURRENT_FORMAT_VERSION}`);
  });

  it('lists the same features through the save worker\'s cache', async () => {
    const { createExportCache } = await import('../../src/formats/exportCache.js');
    const cache = createExportCache();
    const s = state();
    const first = exportToRedstring(s, null, { cache });
    const reused = exportToRedstring(s, null, { cache });
    expect(cache.stats.reused).toBeGreaterThan(0);
    expect(reused.metadata.features).toEqual(first.metadata.features);
    expect(first.metadata.features).toEqual(exportToRedstring(s).metadata.features);
  });

  it('asks for a newer reader only when a feature needs one', () => {
    expect(FORMAT_CHANGES.every((c) => minReaderOf(c) === '4.0.0')).toBe(true);
  });
});

describe('a file from a newer Redstring', () => {
  const newerDoc = () => {
    const doc = clone(load(FORMAT_CHANGES.find((c) => c.id === 'format-tracking')));
    doc.metadata.features = [...doc.metadata.features, 'future-views'];
    doc.metadata.formatRevision = LATEST_FORMAT_REVISION + 3;
    const instance = doc.spatialGraphs.graphs['g-main']['redstring:instances']['i-a'];
    instance['redstring:futureView'] = { kind: 'text', body: 'Pressure is force over area' };
    return doc;
  };

  it('opens, keeps what it does not know, and says which features they are', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { storeState, formatNotice } = importFromRedstring(newerDoc());
    expect(formatNotice.unknownFeatures).toEqual(['future-views']);
    const written = exportToRedstring(storeState);
    expect(JSON.stringify(written)).toContain('Pressure is force over area');
    // Still says it uses the feature, so the newer build knows on its next read.
    expect(written.metadata.features).toContain('future-views');
    expect(written.metadata.formatRevision).toBe(LATEST_FORMAT_REVISION);
  });

  it('tells the interface once, however often the universe is read', () => {
    const heard = [];
    const stop = onFormatNotice((notice) => heard.push(notice));
    importFromRedstring(newerDoc());
    importFromRedstring(newerDoc());
    stop();
    expect(heard).toHaveLength(1);
    expect(heard[0].unknownFeatures).toEqual(['future-views']);
  });

  it('keeps a notice for an interface that starts listening later', () => {
    importFromRedstring(newerDoc());
    const heard = [];
    const stop = onFormatNotice((notice) => heard.push(notice));
    stop();
    expect(heard).toHaveLength(1);
  });

  it('stops listing the feature once its data is gone', () => {
    const { storeState } = importFromRedstring(newerDoc());
    // The node carrying the unknown view is deleted in this build.
    const graph = storeState.graphs.get('g-main');
    const instances = new Map(graph.instances);
    instances.set('i-a', { ...instances.get('i-a') });
    delete instances.get('i-a')._preserved;
    storeState.graphs.set('g-main', { ...graph, instances });
    const written = exportToRedstring(storeState);
    expect(written.metadata.features).not.toContain('future-views');
    expect(written._preserved?.newerFeatures).toBeUndefined();
  });

  it('carries the newer writer\'s minimum reader while its features remain', () => {
    const doc = newerDoc();
    doc.metadata.minReaderVersion = '4.1.0';
    const written = exportToRedstring(importFromRedstring(doc).storeState);
    expect(written.metadata.minReaderVersion).toBe('4.1.0');
  });

  it('is refused, with its minimum named, when it says this build cannot read it', () => {
    const doc = newerDoc();
    doc.metadata.minReaderVersion = '4.7.0';
    expect(() => importFromRedstring(doc)).toThrow(/newer than/);
    expect(validateFormatVersion(doc).minReaderVersion).toBe('4.7.0');
  });
});

describe('groups keep what they do not know', () => {
  it('banks an unknown group field and writes it back', () => {
    const doc = clone(load(FORMAT_CHANGES.find((c) => c.id === 'format-tracking')));
    const group = Object.values(doc.spatialGraphs.graphs['g-def']['redstring:groups'])[0];
    group['redstring:futureGroupField'] = { kept: 'yes' };
    const written = exportToRedstring(importFromRedstring(doc).storeState);
    const back = Object.values(written.spatialGraphs.graphs['g-def']['redstring:groups'])[0];
    expect(back._preserved['4.1.0']['redstring:futureGroupField']).toEqual({ kept: 'yes' });
  });
});

describe('a Thing\'s label this build cleared', () => {
  it('stays cleared, with no banked copy to bring it back', () => {
    // Before the ledger, a Thing's redstring:labels was missing from the
    // quarantine's known keys: every read banked it, and the banked copy
    // outlived the label.
    const doc = clone(load(FORMAT_CHANGES.find((c) => c.id === 'formats-and-labels')));
    const state = importFromRedstring(doc).storeState;
    expect(state.nodePrototypes.get('p-a').labels).toEqual({ formula: 'P' });
    const { labels: _cleared, ...withoutLabel } = state.nodePrototypes.get('p-a');
    state.nodePrototypes.set('p-a', withoutLabel);
    const reread = importFromRedstring(exportToRedstring(state)).storeState;
    expect(reread.nodePrototypes.get('p-a').labels).toBeUndefined();
  });
});

describe('runMigrations and the records', () => {
  it('reports which record migrations ran (none yet)', () => {
    const { upgraded } = runMigrations(clone(load(FORMAT_CHANGES[0])), { now: null });
    expect(upgraded).toEqual([]);
  });
});
