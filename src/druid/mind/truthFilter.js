/**
 * The truth filter: one contextless yes/no question about one candidate part
 * or link, anchored to the subject in plain words. A helper in the
 * mind/helpers.js sense: one question a call, nothing else in view, low
 * temperature. Calibrated against Gemini's grades by
 * scripts/druid-filter-calibrate.mjs.
 */

const parse = (content) => { try { return typeof content === 'string' ? JSON.parse(content) : content; } catch { return null; } };

const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** Phrasings by kind; each takes the item and gives the question. */
export const PHRASINGS = {
  part: {
    // The parent is dropped when it is the subject itself.
    p1: (i) => (sameName(i.parent, i.subject)
      ? `Does ${i.subject} have ${i.part} as one of its parts? Answer yes or no.`
      : `Does ${i.subject}'s ${i.parent} have ${i.part} as one of its parts? Answer yes or no.`),
    p2: (i) => (sameName(i.parent, i.subject)
      ? `Is ${i.part} a real part of ${i.subject}? Answer yes or no.`
      : `Is ${i.part} a real part of the ${i.parent} of ${i.subject}? Answer yes or no.`),
    p3: (i) => (sameName(i.parent, i.subject)
      ? `In ${i.subject}, is ${i.part} one of the pieces it is made of? Answer yes or no.`
      : `In ${i.subject}, is ${i.part} one of the pieces that the ${i.parent} is made of? Answer yes or no.`),
    // A pick of three, the way aboutKnowing is asked: it refuses where yes/no lets everything through.
    p4: (i) => ({ pick: true, question: `In ${i.subject}, which is true?\nA: ${i.part} is a part of ${sameName(i.parent, i.subject) ? i.subject : `the ${i.parent}`}.\nB: ${sameName(i.parent, i.subject) ? i.subject : `the ${i.parent}`} is a part of ${i.part}.\nC: Neither is a part of the other.\nAnswer A, B or C.` })
  },
  kind: {
    k1: (i) => `Are there different kinds of ${i.thing}? Answer yes or no.`,
    k3: (i) => `Is there a well-known list of named types of ${i.thing}, each with its own name? Answer yes or no.`,
    k2: (i) => `Does ${i.thing} come in several different types? Answer yes or no.`
  },
  link: {
    l1: (i) => `In ${i.subject}, is it true that ${i.a} ${i.rel} ${i.b}? Answer yes or no.`,
    l2: (i) => `Is this true of ${i.subject}: ${i.a} ${i.rel} ${i.b}? Answer yes or no.`,
    l3: (i) => `Is the statement "${i.a} ${i.rel} ${i.b}" true for ${i.subject}? Answer yes or no.`,
    l4: (i) => ({ pick: true, question: `In ${i.subject}, which is true?\nA: ${i.a} ${i.rel} ${i.b}.\nB: ${i.b} ${i.rel} ${i.a}.\nC: Neither is true.\nAnswer A, B or C.` })
  }
};

/** 'yes', 'no', or null (no usable answer). */
export async function askTruth(mind, kind, phrasing, item) {
  const q = PHRASINGS[kind][phrasing](item);
  const pick = typeof q === 'object';
  const keys = pick ? ['A', 'B', 'C'] : ['yes', 'no'];
  const r = await mind.helper({
    name: `truth-${kind}`,
    task: pick ? q.question : q,
    input: '',
    schema: { name: `truth-${kind}`, schema: { type: 'object', properties: { answer: { type: 'string', enum: keys } }, required: ['answer'], additionalProperties: false } },
    read: (content) => { const a = parse(content)?.answer; return keys.includes(a) ? a : null; },
    maxTokens: 16,
    temperature: 0
  });
  if (!r.ok) return null;
  // A pick says yes only to A (the claim as stated).
  return pick ? (r.value === 'A' ? 'yes' : 'no') : r.value;
}

/**
 * Is a link true of the subject? The AND of two phrasings (l2, l3): a link is
 * turned away only when both say no. Calibrated on 70 graded links: catches
 * 37% of the false ones and rejects 9% of the true ones (LOOP_LOG.md, round R2).
 *
 * @returns {Function} async ({ subject, a, rel, b }) -> false (turn it away) | true | null
 */
export function linkTruth(mind) {
  const cache = new Map();
  return async (item) => {
    const key = `${item.subject}\u0000${item.a}\u0000${item.rel}\u0000${item.b}`;
    if (cache.has(key)) return cache.get(key);
    const first = await askTruth(mind, 'link', 'l2', item);
    let value = first === 'no' ? null : first === 'yes' ? true : null;
    if (first === 'no') {
      const second = await askTruth(mind, 'link', 'l3', item);
      value = second === 'no' ? false : second === 'yes' ? true : null;
    }
    cache.set(key, value);
    return value;
  };
}
