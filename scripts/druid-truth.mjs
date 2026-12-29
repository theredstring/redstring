#!/usr/bin/env node
/**
 * Is what the Druid built true? For each subject's final universe (the bench
 * saves it in its --out file), every part (X inside Y), kind and connection is
 * graded true / false / dubious by Gemini, one batched call a subject at
 * temperature 0. Graded items are cached by text, so a rerun costs nothing.
 *
 *   node scripts/druid-truth.mjs training/druid/runs/quick-baseline-afm.json
 *   node scripts/druid-truth.mjs run.json --judge gemini --model gemini-3.8-flash
 *
 * Writes the score into the run file (run.truth). Keys: GEMINI_API_KEY in .env.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { teacherBackend } from '../src/druid/lab/teacher.js';
import { truthItems, judgePrompt, readGrades, scoreOf } from '../src/druid/lab/truth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    judge: { type: 'string', default: 'gemini' },
    model: { type: 'string', default: 'gemini-3.8-flash' },
    effort: { type: 'string', default: 'low' },
    'price-in': { type: 'string', default: '0.75' },
    'price-out': { type: 'string', default: '3.75' },
    cache: { type: 'string', default: path.join(here, '..', 'training', 'druid', 'runs', 'truth-cache.json') },
    'no-write': { type: 'boolean', default: false }
  }
});
const file = positionals[0];
if (!file) { process.stdout.write('node scripts/druid-truth.mjs <run.json> [--judge gemini]\n'); process.exit(1); }
try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch { /* the environment only */ }

const run = JSON.parse(fs.readFileSync(file, 'utf8'));
const cache = fs.existsSync(args.cache) ? JSON.parse(fs.readFileSync(args.cache, 'utf8')) : {};
let teacher = null;
const judge = async (subject, items) => {
  teacher ||= teacherBackend({ provider: 'gemini', model: args.model, effort: args.effort === 'none' ? undefined : args.effort });
  const p = judgePrompt(subject, items);
  const r = await teacher.complete(p);
  return { grades: readGrades(r.text, items.length), usage: r.usage };
};

const usage = { input: 0, output: 0, calls: 0 };
const subjects = [];
for (const r of run.results) {
  const items = truthItems(r.subject, r.universe);
  const key = (x) => `${args.model}|${r.subject}|${x.type}|${x.text}`;
  const todo = items.filter(x => !cache[key(x)]);
  if (todo.length) {
    let got = await judge(r.subject, todo);
    // Entries the judge skipped get one more try, alone in a smaller batch.
    const missing = todo.filter((_, i) => !got.grades[i]);
    usage.input += got.usage.input; usage.output += got.usage.output; usage.calls++;
    todo.forEach((x, i) => { if (got.grades[i]) cache[key(x)] = got.grades[i]; });
    if (missing.length && missing.length < todo.length) {
      got = await judge(r.subject, missing);
      usage.input += got.usage.input; usage.output += got.usage.output; usage.calls++;
      missing.forEach((x, i) => { if (got.grades[i]) cache[key(x)] = got.grades[i]; });
    }
  }
  const graded = items.map(x => ({ ...x, grade: cache[key(x)] || null }));
  subjects.push({ subject: r.subject, score: scoreOf(graded), false: graded.filter(g => g.grade === 'false').map(g => `[${g.type}] ${g.text}`), dubious: graded.filter(g => g.grade === 'dubious').map(g => `[${g.type}] ${g.text}`), ungraded: graded.filter(g => !g.grade).length, graded });
}
fs.mkdirSync(path.dirname(args.cache), { recursive: true });
fs.writeFileSync(args.cache, JSON.stringify(cache));

const allGraded = subjects.flatMap(s => s.graded);
const overall = scoreOf(allGraded);
const cost = Math.round(((usage.input * Number(args['price-in']) + usage.output * Number(args['price-out'])) / 1e6) * 10000) / 10000;
const pc = (s, t) => (s.score[t].n ? `${s.score[t].truePct}% (${s.score[t].true}/${s.score[t].n})` : 'n/a');
process.stdout.write(`Truth (${args.model}) \n${'subject'.padEnd(14)} ${'parts'.padEnd(14)} ${'kinds'.padEnd(14)} ${'links'.padEnd(14)} all\n`);
for (const s of subjects) process.stdout.write(`${s.subject.padEnd(14)} ${pc(s, 'part').padEnd(14)} ${pc(s, 'kind').padEnd(14)} ${pc(s, 'link').padEnd(14)} ${pc(s, 'all')}\n`);
process.stdout.write(`${'OVERALL'.padEnd(14)} ${pc({ score: overall }, 'part').padEnd(14)} ${pc({ score: overall }, 'kind').padEnd(14)} ${pc({ score: overall }, 'link').padEnd(14)} ${pc({ score: overall }, 'all')}\n`);
for (const s of subjects) if (s.false.length) process.stdout.write(`\nFalse in ${s.subject}:\n${s.false.map(x => `  ${x}`).join('\n')}\n`);
if (subjects.some(s => s.ungraded)) process.stdout.write(`\nUngraded (judge skipped): ${subjects.map(s => `${s.subject} ${s.ungraded}`).join(', ')}\n`);
process.stdout.write(`\nGemini: ${usage.calls} call(s), ${usage.input} in / ${usage.output} out tokens, about $${cost}${usage.calls ? '' : ' (all cached)'}\n`);

const truth = { judge: args.model, overall, cost, usage, subjects: subjects.map(({ graded, ...s }) => s) };
if (!args['no-write']) fs.writeFileSync(file, JSON.stringify({ ...run, truth }));
process.exit(0);
