#!/usr/bin/env node
/**
 * Calibrate a one-question truth helper against Gemini's grades: ask Apple's
 * model (greedy) one contextless yes/no question per graded item, in several
 * phrasings, and report how well "no" finds the false items.
 *
 *   node scripts/druid-filter-calibrate.mjs <items.json> [--type part|link|both] [--out f.json]
 *
 * items.json: [{ type: 'part', subject, part, parent, grade } | { type: 'link', subject, a, rel, b, grade }]
 * (built from training/druid/runs/truth-cache.json; see LOOP_LOG.md).
 * Pass mark: rejects at least half the false items and at most 15% of the true ones.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PHRASINGS, askTruth } from '../src/druid/mind/truthFilter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args, positionals } = parseArgs({ allowPositionals: true, options: { type: { type: 'string', default: 'both' }, out: { type: 'string', default: '' }, only: { type: 'string', default: '' } } });
for (const k of ['log', 'info', 'debug', 'warn', 'error']) console[k] = () => {};
const { afmBackend } = await import('../src/druid/mind/afmBackend.js');
const { createMind } = await import('../src/druid/mind/createMind.js');
const backend = await afmBackend({ executable: path.join(here, '..', 'native', 'afm-bridge', '.build', 'release', 'afm-bridge'), greedy: true });
const mind = createMind({ backend, temperature: 0 });
const items = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
const out = [];
const say = (s) => process.stdout.write(s);
for (const type of ['part', 'link']) {
  if (args.type !== 'both' && args.type !== type) continue;
  const pool = items.filter(i => i.type === type);
  for (const name of Object.keys(PHRASINGS[type])) {
    if (args.only && args.only !== name) continue;
    const rows = [];
    for (const it of pool) rows.push({ ...it, said: await askTruth(mind, type, name, it) });
    const known = rows.filter(r => r.grade === 'true' || r.grade === 'false');
    const T = known.filter(r => r.grade === 'true');
    const F = known.filter(r => r.grade === 'false');
    const D = rows.filter(r => r.grade === 'dubious');
    const no = (r) => r.said === 'no';
    const agree = known.filter(r => (r.grade === 'true') === (r.said === 'yes')).length;
    const rejected = known.filter(no);
    const res = {
      type, phrasing: name, n: known.length, falseN: F.length, trueN: T.length,
      agreePct: Math.round((1000 * agree) / (known.length || 1)) / 10,
      noPrecisionPct: rejected.length ? Math.round((1000 * rejected.filter(r => r.grade === 'false').length) / rejected.length) / 10 : null,
      falseCaughtPct: Math.round((1000 * F.filter(no).length) / (F.length || 1)) / 10,
      trueRejectedPct: Math.round((1000 * T.filter(no).length) / (T.length || 1)) / 10,
      dubiousRejectedPct: D.length ? Math.round((1000 * D.filter(no).length) / D.length) : null,
      unanswered: rows.filter(r => !r.said).length
    };
    res.pass = res.falseCaughtPct >= 50 && res.trueRejectedPct <= 15;
    out.push({ ...res, rows });
    say(`${type} ${name.padEnd(4)} n ${res.n} (false ${res.falseN}, true ${res.trueN}) agree ${res.agreePct}% · no-precision ${res.noPrecisionPct}% · false caught ${res.falseCaughtPct}% · true rejected ${res.trueRejectedPct}% · unanswered ${res.unanswered} · ${res.pass ? 'PASS' : 'fail'}\n`);
  }
}
if (args.out) fs.writeFileSync(args.out, JSON.stringify(out));
backend.close?.();
process.exit(0);
