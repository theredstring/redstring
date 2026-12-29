#!/usr/bin/env node
/**
 * The failure ledger of a bench run: where its moments went. No model.
 *
 *   node scripts/druid-ledger.mjs training/druid/runs/quick-baseline-afm.json [--json out.json] [--top 20]
 *   node scripts/druid-ledger.mjs calls.jsonl        (a --record file: failed calls by cause)
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { ledgerOf, ledgerOfRecords } from '../src/druid/lab/ledger.js';

const { values: args, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'string', default: '' }, top: { type: 'string', default: '20' } } });
const file = positionals[0];
if (!file) { process.stdout.write('node scripts/druid-ledger.mjs <run.json or record.jsonl> [--json out.json]\n'); process.exit(1); }
const text = fs.readFileSync(file, 'utf8');
const ledger = file.endsWith('.jsonl')
  ? ledgerOfRecords(text.split('\n').filter(Boolean).map(l => JSON.parse(l)))
  : ledgerOf(JSON.parse(text));

const unit = ledger.unit || 'moments';
process.stdout.write(`Ledger: ${ledger.moments} ${unit}${ledger.builtPct != null ? ` · built ${ledger.builtPct}% · failed ${ledger.failedPct}% · wasted ${ledger.wastedPct}%` : ''}\n`);
const w = Math.max(8, ...ledger.table.slice(0, Number(args.top)).map(r => r.category.length));
process.stdout.write(`${'class'.padEnd(7)} ${'category'.padEnd(w)} ${'n'.padStart(4)} ${'%'.padStart(5)}  example\n`);
for (const r of ledger.table.slice(0, Number(args.top))) process.stdout.write(`${r.class.padEnd(7)} ${r.category.padEnd(w)} ${String(r.count).padStart(4)} ${String(r.pct).padStart(5)}  ${r.example.slice(0, 110)}\n`);
if (args.json) fs.writeFileSync(args.json, JSON.stringify(ledger, null, 1));
process.stdout.write(`\n${JSON.stringify({ ledger: { moments: ledger.moments, builtPct: ledger.builtPct, failedPct: ledger.failedPct, wastedPct: ledger.wastedPct, table: ledger.table.map(({ class: c, category, count, pct }) => ({ class: c, category, count, pct })) } })}\n`);
