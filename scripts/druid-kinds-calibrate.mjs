#!/usr/bin/env node
/**
 * Does "Are there different kinds of X?" say no for one-off parts (Head, Thorax)
 * and yes for categories (Valve, Brake)? Asked of each of the kind micro test's
 * 40 Things, Apple's model, greedy. Prints each Thing's answer with whether the
 * "name a kind of" move landed on it in the baseline micro run.
 *
 *   node scripts/druid-kinds-calibrate.mjs training/druid/runs/micro/base-kind.json [--phrasing k1]
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { askTruth } from '../src/druid/mind/truthFilter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args, positionals } = parseArgs({ allowPositionals: true, options: { phrasing: { type: 'string', default: 'k1' } } });
for (const k of ['log', 'info', 'debug', 'warn', 'error']) console[k] = () => {};
const { afmBackend } = await import('../src/druid/mind/afmBackend.js');
const { createMind } = await import('../src/druid/mind/createMind.js');
const backend = await afmBackend({ executable: path.join(here, '..', 'native', 'afm-bridge', '.build', 'release', 'afm-bridge'), greedy: true });
const mind = createMind({ backend, temperature: 0 });
const run = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
const rows = [];
for (const t of run.trials) {
  const thing = t.id.split('/')[1];
  rows.push({ id: t.id, thing, landed: t.landed, said: await askTruth(mind, 'kind', args.phrasing, { thing }) });
}
for (const r of rows) process.stdout.write(`${r.id.padEnd(34)} landed ${r.landed ? 'yes' : 'no '}  says ${r.said}\n`);
const L = rows.filter(r => r.landed); const U = rows.filter(r => !r.landed);
const yes = (xs) => xs.filter(r => r.said === 'yes').length;
process.stdout.write(`\n${args.phrasing}: yes on ${yes(L)}/${L.length} where a kind landed, yes on ${yes(U)}/${U.length} where none did\n`);
backend.close?.();
process.exit(0);
