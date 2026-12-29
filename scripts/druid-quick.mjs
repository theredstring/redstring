#!/usr/bin/env node
/**
 * The quick bench: Apple's on-device model, four fixed held-out subjects x 20
 * moments, every call and moment kept, then the failure ledger and the truth
 * score. One process per subject, run side by side.
 *
 *   npm run druid:quick                   run, then ledger and truth
 *   npm run druid:quick -- --no-truth     skip the Gemini grading
 *   npm run druid:quick -- --subjects other   Piano, Volcano, Human heart, Lighthouse (to catch a fix that only fits the usual four)
 *   npm run druid:quick -- --sampled      sample (temperature) instead of greedy decoding; greedy is the default for afm, so two runs agree
 *   npm run druid:quick -- --out training/druid/runs/quick-baseline-afm.json
 *   npm run druid:quick -- --mind openai --model qwen/qwen3-4b-2507
 *
 * Writes training/druid/runs/quick-<timestamp>.json and .jsonl (the record).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const { values: args } = parseArgs({
  options: {
    out: { type: 'string', default: '' },
    moments: { type: 'string', default: '20' },
    mind: { type: 'string', default: 'afm' },
    model: { type: 'string', default: '' },
    temperature: { type: 'string', default: '0.6' },
    'no-truth': { type: 'boolean', default: false },
    serial: { type: 'boolean', default: false },
    sampled: { type: 'boolean', default: false },
    subjects: { type: 'string', default: '' }
  }
});

/** A physical thing, a process, an abstract idea, a place; all in EVAL (lab/subjects.js). */
export const OTHER_SUBJECTS = ['Piano', 'Volcano', 'Human heart', 'Lighthouse'];
export const QUICK_SUBJECTS = args.subjects === 'other' ? OTHER_SUBJECTS : args.subjects ? args.subjects.split(',').map(x => x.trim()) : ['Bicycle', 'Bread baking', 'Democracy', 'Coral reef'];

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outFile = path.resolve(root, args.out || `training/druid/runs/quick-${stamp}.json`);
const recFile = outFile.replace(/\.json$/, '.jsonl');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.rmSync(recFile, { force: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'druid-quick-'));
const t0 = Date.now();

const runOne = (subject, i) => new Promise((resolve, reject) => {
  const out = path.join(tmp, `${i}.json`);
  const rec = path.join(tmp, `${i}.jsonl`);
  const argv = [path.join(here, 'druid-bench.mjs'), '--mind', args.mind, '--subjects', subject, '--moments', args.moments, '--scenario', 'solo', '--temperature', args.temperature, '--out', out, '--record', rec];
  if (args.model) argv.push('--model', args.model);
  if (args.mind === 'afm' && !args.sampled) argv.push('--greedy');
  const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.on('exit', (code) => {
    if (code !== 0 || !fs.existsSync(out)) { reject(new Error(`${subject}: bench exited ${code}\n${text.slice(-400)}`)); return; }
    resolve({ out, rec, line: text.split('\n').find(l => l.startsWith(subject)) || '' });
  });
});

process.stdout.write(`Quick bench: ${QUICK_SUBJECTS.join(', ')} x ${args.moments} moments, ${args.mind}${args.serial ? ', one at a time' : ', in parallel'}\n`);
const parts = [];
if (args.serial) for (const [i, s] of QUICK_SUBJECTS.entries()) parts.push(await runOne(s, i));
else parts.push(...await Promise.all(QUICK_SUBJECTS.map(runOne)));

const { summarize } = await import('../src/druid/lab/bench.js');
const runs = parts.map(p => JSON.parse(fs.readFileSync(p.out, 'utf8')));
const results = runs.flatMap(r => r.results);
const merged = { quick: true, backend: runs[0].backend, args: { ...runs[0].args, subjects: QUICK_SUBJECTS.join(','), parallel: !args.serial }, total: summarize(results), results, seconds: Math.round((Date.now() - t0) / 1000) };
fs.writeFileSync(outFile, JSON.stringify(merged));
for (const p of parts) if (fs.existsSync(p.rec)) fs.appendFileSync(recFile, fs.readFileSync(p.rec));
fs.rmSync(tmp, { recursive: true, force: true });
for (const p of parts) process.stdout.write(`${p.line}\n`);
process.stdout.write(`\nbench ${merged.seconds}s -> ${path.relative(root, outFile)}\n`);

const run = (script, extra = []) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(here, script), outFile, ...extra], { stdio: 'inherit' });
  c.on('exit', resolve);
});
process.stdout.write('\n');
await run('druid-ledger.mjs');
if (!args['no-truth']) { process.stdout.write('\n'); await run('druid-truth.mjs'); }
process.stdout.write(`\ntotal ${Math.round((Date.now() - t0) / 1000)}s\n`);
process.exit(0);
