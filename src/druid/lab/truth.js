/**
 * The truth score: what a run's universe claims, as items a judge can grade
 * true / false / dubious for the subject (scripts/druid-truth.mjs).
 */

const uniq = (xs, key) => { const seen = new Set(); return xs.filter(x => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); };

/** Items of one subject's universe dump: { type: 'part'|'kind'|'link', text }. */
export function truthItems(subject, universe) {
  const u = universe || {};
  const parts = (u.parts || []).map(p => {
    // Y's way back to the subject: "Pins in Bridge in Soundboard in Piano".
    const way = (p.path || [p.whole]).filter(Boolean);
    const up = way.length > 1 ? ` (the way up: ${way.join(' inside ')})` : '';
    return { type: 'part', text: `${p.part} as a part of ${p.whole}${up}` };
  });
  const kinds = (u.kinds || []).map(k => ({ type: 'kind', text: `${k.a} is a kind of ${k.b}` }));
  const links = (u.links || []).map(l => ({ type: 'link', text: `${l.a} ${String(l.relation || 'connected to').toLowerCase()} ${l.b}` }));
  return uniq([...parts, ...kinds, ...links], x => `${x.type}|${x.text}`);
}

/** The judge's prompt for a batch of items. */
export function judgePrompt(subject, items) {
  const system = 'You grade claims from a knowledge graph built about a subject. Be a careful, literal expert. Respond with one JSON object and nothing else.';
  const list = items.map((x, i) => `${i + 1}. [${x.type}] ${x.text}`).join('\n');
  const user = `Subject: ${subject}

Grade each claim as "true", "false" or "dubious", for this subject:
- [part]: is the first thing really a part (a component, a piece, something found inside) of the second, in a ${subject}? The "way up" only says where the second sits in the graph. Ingredients and materials count as parts only when they really are in it.
- [kind]: is the first really a kind of the second?
- [link]: is the connection true as read left to right ("A relation B")?
Use "dubious" when it depends on the sense, is strained, or too vague to call. Example: "Thorns as a part of the bark of a redwood tree" is false.

Claims:
${list}

Answer as {"grades": ["true" | "false" | "dubious", ...]} with exactly ${items.length} entries in the same order.`;
  return { system, user };
}

/** The grades in a judge's reply, one per item (missing ones are null). */
export function readGrades(text, n) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  let grades = null;
  try { grades = JSON.parse(s.slice(a, b + 1)).grades; } catch { /* below */ }
  if (!Array.isArray(grades)) return Array(n).fill(null);
  return Array.from({ length: n }, (_, i) => { const g = String(grades[i] ?? '').toLowerCase().trim(); return ['true', 'false', 'dubious'].includes(g) ? g : null; });
}

/** Percent true by type, from graded items [{ type, grade }]. */
export function scoreOf(graded) {
  const out = {};
  for (const type of ['part', 'kind', 'link', 'all']) {
    const xs = graded.filter(g => (type === 'all' || g.type === type) && g.grade);
    const n = xs.length;
    const k = (grade) => xs.filter(g => g.grade === grade).length;
    out[type] = { n, true: k('true'), false: k('false'), dubious: k('dubious'), truePct: n ? Math.round((1000 * k('true')) / n) / 10 : null };
  }
  return out;
}
