/**
 * The failure ledger: every moment of a bench run sorted into built (it wrote
 * something and the something belongs), failed (a move its own checks turned
 * away, by cause), or wasted (it moved or looked without building, kept what
 * is not about the subject, or did the same move again). Plain code, no model.
 */

/** A failure's text as a category. */
export function failureCategory(summary) {
  const s = String(summary || '').trim();
  if (!s) return 'other:(no text)';
  const rules = [
    [/left the blank empty|blank (was )?empty|empty (answer|name|blank)/i, 'empty-blank'],
    [/safety filter|would not answer|refus/i, 'refused-by-model'],
    [/decod|could not parse json|invalid json|unparseable|did not (return|give) (valid )?json|schema/i, 'decoding-failure'],
    [/too long|too many words|more than \d+ words|at most \d+ words|longer than/i, 'relation-too-long'],
    [/already here|already (a )?(part|inside)|name the new one differently|duplicate|already exists/i, 'duplicate-name'],
    [/already a kind of|is not a kind of|not a kind|isn'?t a kind|kind of .* is not/i, 'not-a-kind'],
    [/not a part of|is not part of|isn'?t part of|not (a )?part\b/i, 'not-a-part'],
    [/could not tell from|could not (read|understand|make sense of) .*relation|unparsed relation|no relation|relation .* (unclear|not understood)|did not say how/i, 'unparsed-relation'],
    [/has nothing to do with|keep to /i, 'off-subject'],
    [/describes a quality/i, 'quality-name'],
    [/aspect of something|names? something missing|something you do|start of a sentence|about this place itself|not a Thing|not a name/i, 'not-a-thing'],
    [/reported success but nothing changed/i, 'nothing-changed']
  ];
  for (const [re, name] of rules) if (re.test(s)) return name;
  return `other:${s.replace(/"[^"]*"/g, '"_"').replace(/\b\d+\b/g, 'N').slice(0, 60)}`;
}

/** Names a "kept ..." summary says it kept. */
export function keptNames(summary) {
  const m = /\bkept (.+?)(?: from that thought|, as noticed|$)/i.exec(String(summary || ''));
  return m ? m[1].split(/\s*,\s*|\s+and\s+/).map(x => x.trim()).filter(Boolean) : [];
}

const lc = (x) => String(x || '').toLowerCase();

/** Names the subject's universe holds, from a universe dump. */
export function universeNames(universe) {
  const out = new Set();
  for (const p of universe?.parts || []) { out.add(lc(p.part)); out.add(lc(p.whole)); }
  for (const k of universe?.kinds || []) { out.add(lc(k.a)); out.add(lc(k.b)); }
  for (const l of universe?.links || []) { out.add(lc(l.a)); out.add(lc(l.b)); }
  return out;
}

/**
 * One moment's class: { cls: 'built'|'failed'|'wasted', category, example }.
 * `names` is what the universe holds (kept Things outside it are off-subject);
 * `seen` is the moves already made in this run.
 */
export function classifyMoment(t, { names = null, seen = new Set() } = {}) {
  const line = `${t.move || '?'}: ${t.chose || ''} -> ${t.summary || ''}`;
  const sig = `${t.move}|${t.chose}`;
  const again = seen.has(sig);
  seen.add(sig);
  if (!t.ok) return { cls: 'failed', category: failureCategory(t.summary), line };
  if (again && !t.wrote) return { cls: 'wasted', category: 'repeated-move', line };
  if (t.move === 'remember') {
    const kept = keptNames(t.summary);
    if (!t.wrote || !kept.length) return { cls: 'wasted', category: 'kept-nothing', line };
    if (names && kept.every(n => !names.has(lc(n)))) return { cls: 'wasted', category: 'kept-off-subject', line };
  }
  if (!t.wrote) return { cls: 'wasted', category: `moved-without-building:${t.move}`, line };
  return { cls: 'built', category: 'built-ok', line };
}

/** The ledger of a run (run.json from the bench), or of bare records. */
export function ledgerOf(run) {
  const rows = new Map();
  let moments = 0;
  const per = [];
  for (const r of run.results || []) {
    const names = universeNames(r.universe);
    const seen = new Set();
    for (const t of r.trace || []) {
      const c = classifyMoment(t, { names: r.universe ? names : null, seen });
      moments++;
      const key = `${c.cls}|${c.category}`;
      const row = rows.get(key) || { class: c.cls, category: c.category, count: 0, example: `${r.subject}: ${c.line}` };
      row.count++;
      rows.set(key, row);
    }
    per.push(r.subject);
  }
  const table = [...rows.values()].map(r => ({ ...r, pct: moments ? Math.round((1000 * r.count) / moments) / 10 : 0 })).sort((a, b) => b.count - a.count);
  const sum = (cls) => table.filter(r => r.class === cls).reduce((a, r) => a + r.count, 0);
  const pct = (n) => (moments ? Math.round((1000 * n) / moments) / 10 : 0);
  return { moments, subjects: per, builtPct: pct(sum('built')), failedPct: pct(sum('failed')), wastedPct: pct(sum('wasted')), table };
}

/** Records (the --record JSONL) as a ledger of calls that failed, for when no run.json exists. */
export function ledgerOfRecords(recs) {
  const rows = new Map();
  for (const rec of recs) {
    const bad = rec.ok === false || rec.error;
    if (!bad) continue;
    const category = failureCategory(rec.error || 'call failed');
    const row = rows.get(category) || { class: 'failed', category, count: 0, example: `${rec.subject}: ${rec.kind}: ${String(rec.error || '').slice(0, 100)}` };
    row.count++;
    rows.set(category, row);
  }
  const n = recs.length;
  const table = [...rows.values()].map(r => ({ ...r, pct: n ? Math.round((1000 * r.count) / n) / 10 : 0 })).sort((a, b) => b.count - a.count);
  return { moments: n, unit: 'calls', table };
}
