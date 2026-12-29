#!/usr/bin/env node
/**
 * Writes the sample .redstring file for a format change record into
 * test/fixtures/format-changes/, from its builder in samples.js there.
 *
 *   npm run format:fixture -- <record-id>        write one (refuses to overwrite)
 *   npm run format:fixture -- <record-id> --force
 *
 * A sample is frozen once written: it is what that build wrote, and every later
 * build is tested against it. Overwrite one only before its record ships.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportToRedstring } from '../../src/formats/redstringFormat.js';
import { FORMAT_CHANGES } from '../../src/formats/formatChanges.js';
import { SAMPLES } from '../../test/fixtures/format-changes/samples.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [id, flag] = process.argv.slice(2);
const change = FORMAT_CHANGES.find((c) => c.id === id);
if (!change) {
  console.error(`No format change record "${id}". Known: ${FORMAT_CHANGES.map((c) => c.id).join(', ')}`);
  process.exit(1);
}
const make = SAMPLES[id];
if (!make) {
  console.error(`Add a sample for "${id}" to test/fixtures/format-changes/samples.js first.`);
  process.exit(1);
}
const out = join(root, 'test', 'fixtures', 'format-changes', change.fixture);
if (existsSync(out) && flag !== '--force') {
  console.error(`${change.fixture} exists, and samples are frozen once a record ships. Pass --force to rewrite it.`);
  process.exit(1);
}

const { state, tweak } = make();
const doc = exportToRedstring(state);
// Fixed times, so a rewrite changes only what the change changed.
doc.metadata.created = state.universeCreatedAt || '2026-01-01T00:00:00.000Z';
doc.metadata.modified = `${change.date}T12:00:00.000Z`;
const stamp = (value) => {
  if (Array.isArray(value)) return value.forEach(stamp);
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/(^|:)(lastUpdated|generatedAt|updatedAt|lastModified)$/.test(key) && typeof child === 'string') {
      value[key] = `${change.date}T12:00:00.000Z`;
    } else stamp(child);
  }
};
stamp(doc.graphLayouts);
stamp(doc.graphSummaries);
if (tweak) tweak(doc);
writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
console.log(`Wrote test/fixtures/format-changes/${change.fixture}`);
