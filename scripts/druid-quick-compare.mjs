#!/usr/bin/env node
/**
 * KEEP or DROP a change, by a paired comparison. Both runs are greedy (the
 * same code gives the same moments), so a difference is the change, not luck.
 *
 *   node scripts/druid-quick-compare.mjs --micro-base m0.json --micro-cand m1.json \
 *        --base quick-base.json --cand quick-cand.json
 *
 * KEEP only when both hold:
 *   1. the micro test for the move the change targets improves clearly: by at
 *      least MICRO_GAIN points on landed % (n of at least MIN_N) or on the
 *      share of what it built that is true (at least MIN_ITEMS items), and
 *      neither falls by that much;
 *   2. the greedy quick bench has not regressed beyond a small fixed bar,
 *      truth pooled over every graded item (not averaged over subjects):
 *        parts true %  down no more than 5 points
 *        links true %  down no more than 5 points
 *        failed %      up no more than 5 points
 *        things built  down no more than 15 %
 *
 * With --filter (a check that turns false items away) the micro part is judged by
 * counts instead: true items landed down no more than 10%, false items landed cut
 * by at least 25% (from at least 8). Added 2026-12-05, before any filter was tried.
 *
 * The thresholds are fixed here and are not tuned per change.
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';

export const MICRO_GAIN = 7.5;
export const MIN_N = 30;
export const MIN_ITEMS = 15;
export const FILTER_TRUE_LOSS = 0.1;
export const FILTER_FALSE_CUT = 0.25;
export const FILTER_MIN_FALSE = 8;
export const BARS = { truthDrop: 5, failedRise: 5, thingsDropPct: 15 };

const { values: args } = parseArgs({
  options: {
    base: { type: 'string', default: '' }, cand: { type: 'string', default: '' },
    'micro-base': { type: 'string', default: '' }, 'micro-cand': { type: 'string', default: '' },
    filter: { type: 'boolean', default: false }, 'no-micro': { type: 'boolean', default: false }
  }
});
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const pooled = (r, type) => {
  let t = 0; let n = 0;
  for (const s of r.truth?.subjects || []) { t += s.score[type].true; n += s.score[type].n; }
  return { pct: n ? Math.round((1000 * t) / n) / 10 : null, n };
};
const fmt = (x) => (x == null ? 'n/a' : String(x));
let ok = true;
const say = (s) => process.stdout.write(`${s}\n`);

if (args.filter && !args['no-micro']) {
  // A filter (a check that turns false things away): judged by counts of what landed,
  // not percentages. Fewer false items with about as many true ones is a KEEP even
  // when landed % falls.
  if (!args['micro-base'] || !args['micro-cand']) { say('--micro-base and --micro-cand are required'); process.exit(1); }
  const [a, b] = [read(args['micro-base']), read(args['micro-cand'])];
  const [ta, tb, fa, fb] = [a.truth?.all?.true ?? 0, b.truth?.all?.true ?? 0, a.truth?.all?.false ?? 0, b.truth?.all?.false ?? 0];
  const trueKept = tb >= ta * (1 - FILTER_TRUE_LOSS);
  const falseCut = fa >= FILTER_MIN_FALSE && fb <= fa * (1 - FILTER_FALSE_CUT);
  say(`filter ${a.move}: true items landed ${ta} -> ${tb} (may lose ${FILTER_TRUE_LOSS * 100}%) ${trueKept ? 'ok' : 'LOST TOO MANY'}`);
  say(`filter ${a.move}: false items landed ${fa} -> ${fb} (needs a cut of ${FILTER_FALSE_CUT * 100}%, from at least ${FILTER_MIN_FALSE}) ${falseCut ? 'ok' : 'NOT ENOUGH'}`);
  if (!trueKept || !falseCut) ok = false;
} else if (!args['no-micro']) {
  if (!args['micro-base'] || !args['micro-cand']) { say('--micro-base and --micro-cand are required (or --no-micro for a check with no targeted move)'); process.exit(1); }
  const [a, b] = [read(args['micro-base']), read(args['micro-cand'])];
  // Two measures: how often the move lands, and how much of what it built is true.
  const landed = (r) => ({ pct: r.landedPct, n: r.n });
  const truth = (r) => ({ pct: r.truth?.all?.truePct, n: r.truth?.all?.n });
  const ms = [['landed', landed, MIN_N], ['true', truth, MIN_ITEMS]].map(([name, get, minN]) => {
    const [x, y] = [get(a), get(b)];
    const enough = x.pct != null && y.pct != null && Math.min(x.n, y.n) >= minN;
    return { name, x, y, enough, gain: enough ? Math.round((y.pct - x.pct) * 10) / 10 : null };
  });
  for (const m of ms) say(`micro ${a.move} ${m.name.padEnd(6)} ${fmt(m.x.pct)}% (n ${m.x.n}) -> ${fmt(m.y.pct)}% (n ${m.y.n})  gain ${fmt(m.gain)}${m.enough ? '' : '  (too few to count)'}`);
  const up = ms.some(m => m.enough && m.gain >= MICRO_GAIN);
  const down = ms.some(m => m.enough && m.gain <= -MICRO_GAIN);
  say(`micro: ${up && !down ? `improves clearly (needs +${MICRO_GAIN} on one, no ${MICRO_GAIN} drop on the other)` : down ? 'a measure fell' : 'NOT ENOUGH'}`);
  if (!up || down) ok = false;
}

if (args.base && args.cand) {
  const [a, b] = [read(args.base), read(args.cand)];
  const rows = [];
  for (const [name, type] of [['parts true %', 'part'], ['links true %', 'link']]) {
    const [x, y] = [pooled(a, type), pooled(b, type)];
    const pass = x.pct == null || y.pct == null || y.pct >= x.pct - BARS.truthDrop;
    rows.push([name, `${fmt(x.pct)} (n ${x.n})`, `${fmt(y.pct)} (n ${y.n})`, pass]);
  }
  const [fa, fb] = [a.total.failedPct, b.total.failedPct];
  rows.push(['failed %', fa, fb, fb <= fa + BARS.failedRise]);
  const [ta, tb] = [a.total.thingsPerRun, b.total.thingsPerRun];
  rows.push(['things / run', ta, tb, tb >= ta * (1 - BARS.thingsDropPct / 100)]);
  for (const [name, x, y, pass] of rows) { say(`quick ${name.padEnd(14)} ${String(x).padStart(14)} -> ${String(y).padEnd(14)} ${pass ? 'ok' : 'REGRESSED'}`); if (!pass) ok = false; }
}
say(`\n${ok ? 'KEEP' : 'DROP'}`);
process.exit(ok ? 0 : 2);
