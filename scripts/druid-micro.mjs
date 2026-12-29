#!/usr/bin/env node
/**
 * Micro tests: one kind of move, 40 cases, a success rate. Fast and low-noise
 * next to a whole run: each case is a small universe, the Druid placed in it,
 * and ONE moment with only that move on offer (Apple's model, greedy).
 *
 *   npm run druid:micro -- --move link        connect two parts (the blank between the names)
 *   npm run druid:micro -- --move parts       name the parts of a Thing, top level and one level down
 *   npm run druid:micro -- --move kind        name a kind of a Thing
 *   npm run druid:micro -- --move make        add one more part to a web
 *   --no-truth skips the Gemini grading of what was built (then only "landed" is reported)
 *   --out f.json writes the run (training/druid/runs/micro/<move>-<stamp>.json by default)
 *
 * landed: the move wrote something and its checks passed. true: what it wrote
 * (only what the move added) graded by Gemini, cached by text (druid-truth.mjs).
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
    move: { type: 'string', default: 'link' },
    shards: { type: 'string', default: '4' },
    shard: { type: 'string', default: '' },
    bridge: { type: 'string', default: path.join(root, 'native', 'afm-bridge', '.build', 'release', 'afm-bridge') },
    sampled: { type: 'boolean', default: false },
    'no-truth': { type: 'boolean', default: false },
    out: { type: 'string', default: '' },
    limit: { type: 'string', default: '' }
  }
});
const MOVES = { link: 'connect', parts: 'open', kind: 'specialize', make: 'make' };
if (!MOVES[args.move]) { process.stdout.write(`--move: ${Object.keys(MOVES).join(', ')}\n`); process.exit(1); }
const { microCases } = await import('./druid-micro-cases.mjs');
let cases = microCases(args.move);
if (args.limit) cases = cases.slice(0, Number(args.limit));

if (!args.shard) {
  // The orchestrator: shards side by side, then the judge.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'druid-micro-'));
  const n = Number(args.shards);
  const t0 = Date.now();
  const files = await Promise.all(Array.from({ length: n }, (_, i) => new Promise((resolve, reject) => {
    const out = path.join(tmp, `${i}.json`);
    const argv = [path.join(here, 'druid-micro.mjs'), '--move', args.move, '--shard', `${i}/${n}`, '--out', out, '--bridge', args.bridge, ...(args.sampled ? ['--sampled'] : []), ...(args.limit ? ['--limit', args.limit] : [])];
    const c = spawn(process.execPath, argv, { stdio: ['ignore', 'ignore', 'inherit'] });
    c.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`shard ${i} exited ${code}`))));
  })));
  const trials = files.flatMap(f => JSON.parse(fs.readFileSync(f, 'utf8')).trials);
  fs.rmSync(tmp, { recursive: true, force: true });
  const { failureCategory } = await import('../src/druid/lab/ledger.js');
  const landed = trials.filter(t => t.landed).length;
  const causes = {};
  for (const t of trials.filter(t => !t.landed)) { const c = failureCategory(t.summary); causes[c] = (causes[c] || 0) + 1; }
  const run = { micro: true, move: args.move, n: trials.length, landed, landedPct: Math.round((1000 * landed) / (trials.length || 1)) / 10, causes, trials, seconds: Math.round((Date.now() - t0) / 1000) };
  if (!args['no-truth']) {
    try { process.loadEnvFile(path.join(root, '.env')); } catch { /* environment only */ }
    const { teacherBackend } = await import('../src/druid/lab/teacher.js');
    const { judgePrompt, readGrades, scoreOf } = await import('../src/druid/lab/truth.js');
    const cachePath = path.join(root, 'training', 'druid', 'runs', 'truth-cache.json');
    const cache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : {};
    const model = 'gemini-3.8-flash';
    const teacher = teacherBackend({ provider: 'gemini', model, effort: 'low' });
    const usage = { input: 0, output: 0 };
    const bySubject = new Map();
    for (const t of trials) for (const it of t.items || []) { const k = `${model}|${t.subject}|${it.type}|${it.text}`; (bySubject.get(t.subject) || bySubject.set(t.subject, []).get(t.subject)).push({ ...it, k }); }
    for (const [subject, items] of bySubject) {
      const todo = [...new Map(items.filter(x => !cache[x.k]).map(x => [x.k, x])).values()];
      for (let tries = 0; todo.length && tries < 2; tries++) {
        const pending = todo.filter(x => !cache[x.k]);
        if (!pending.length) break;
        const r = await teacher.complete(judgePrompt(subject, pending));
        usage.input += r.usage.input; usage.output += r.usage.output;
        readGrades(r.text, pending.length).forEach((g, i) => { if (g) cache[pending[i].k] = g; });
      }
    }
    fs.writeFileSync(cachePath, JSON.stringify(cache));
    const graded = trials.flatMap(t => (t.items || []).map(it => ({ ...it, grade: cache[`${model}|${t.subject}|${it.type}|${it.text}`] || null })));
    run.truth = scoreOf(graded);
    run.falseItems = graded.filter(g => g.grade === 'false').map(g => `[${g.type}] ${g.text}`);
    run.cost = Math.round(((usage.input * 0.75 + usage.output * 3.75) / 1e6) * 10000) / 10000;
  }
  const out = path.resolve(root, args.out || `training/druid/runs/micro/${args.move}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(run));
  process.stdout.write(`micro ${args.move}: n ${run.n} · landed ${run.landed}/${run.n} (${run.landedPct}%)${run.truth ? ` · built true ${run.truth.all.truePct}% (${run.truth.all.true}/${run.truth.all.n})` : ''} · ${run.seconds}s${run.cost != null ? ` · $${run.cost}` : ''}\n`);
  process.stdout.write(`failures: ${Object.entries(causes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}\n`);
  if (run.falseItems?.length) process.stdout.write(`false:\n${run.falseItems.slice(0, 12).map(x => `  ${x}`).join('\n')}\n`);
  process.stdout.write(`-> ${path.relative(root, out)}\n`);
  process.exit(0);
}

// A shard: its cases, one by one.
for (const k of ['log', 'info', 'debug', 'warn', 'error']) console[k] = () => {};
const [si, sn] = args.shard.split('/').map(Number);
const mine = cases.filter((_, i) => i % sn === si);
const { createHeadlessStore } = await import('../src/headless/createHeadlessStore.js');
const { useGraphStore } = await createHeadlessStore();
const { applyToolResultToStore, configureToolResultApplier } = await import('../src/services/toolResultApplier.js');
const { executeTool } = await import('../src/wizard/tools/index.js');
const { createWorld } = await import('../src/druid/world.js');
const { createMind } = await import('../src/druid/mind/createMind.js');
const { createDruid, druidMoves } = await import('../src/druid/druid.js');
const { afmBackend } = await import('../src/druid/mind/afmBackend.js');
const { promptSpaceFrom } = await import('../src/druid/promptSpace.js');
const { buildUniverse } = await import('../src/druid/lab/scenarios.js');
const { dumpUniverse } = await import('../src/druid/lab/universeDump.js');
const { truthItems } = await import('../src/druid/lab/truth.js');
configureToolResultApplier({});
const backend = await afmBackend({ executable: args.bridge, greedy: !args.sampled });
const promptSpace = promptSpaceFrom(JSON.parse(fs.readFileSync(path.join(root, 'src', 'druid', 'prompt-space.redstring'), 'utf8')));
const moves = druidMoves().filter(m => m.id === MOVES[args.move]);
const empty = () => ({
  graphs: new Map(), nodePrototypes: new Map(), edges: new Map(), openGraphIds: [], activeGraphId: null,
  activeDefinitionNodeId: null, expandedGraphIds: new Set(), rightPanelTabs: [{ type: 'home', isActive: true }],
  savedNodeIds: new Set(), savedGraphIds: new Set(), showConnectionNames: true
});

const trials = [];
for (const c of mine) {
  useGraphStore.getState().loadUniverseFromFile(empty());
  const world = createWorld({ store: useGraphStore, executeTool, applyToolResult: (n, r, id, cid) => applyToolResultToStore(n, r, id, cid, { confirmed: true }) });
  const mind = createMind({ backend, temperature: 0 });
  // The druid's roles are seeded by createDruid; the universe is built first.
  const { ids, webs } = await buildUniverse(world, c.spec);
  const web = c.where.inside ? world.insideOf(ids[c.where.inside]) : webs[c.where.web];
  const locus = { web, focus: ids[c.where.focus], path: (c.where.path || []).map(n => ids[n]) };
  const dumpBefore = dumpUniverse(world);
  const before = new Set(truthItems(c.subject, dumpBefore).map(i => `${i.type}|${i.text}`));
  let rec = null;
  try {
    for await (const r of createDruid({ world, mind, promptSpace }, { moves, maxCycles: 1, resume: { tick: 0, locus }, sleeps: false })) if (r.type === 'cycle') rec = r;
  } catch (err) { rec = { result: { ok: false, summary: `error: ${err?.message}` } }; }
  const dumpAfter = dumpUniverse(world);
  const items = truthItems(c.subject, dumpAfter).filter(i => !before.has(`${i.type}|${i.text}`));
  const had = new Set(dumpBefore.links.map(l => `${l.a}|${l.relation}|${l.b}`));
  const links = dumpAfter.links.filter(l => !had.has(`${l.a}|${l.relation}|${l.b}`));
  trials.push({ id: c.id, subject: c.subject, chose: rec?.chose, text: rec?.text, landed: !!(rec?.result?.ok && rec?.result?.wrote), summary: rec?.result?.summary || '', items, links });
}
fs.writeFileSync(args.out, JSON.stringify({ trials }));
backend.close?.();
process.exit(0);
