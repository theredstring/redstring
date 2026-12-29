/**
 * What a bench run left in its universe, as plain claims a judge can grade
 * (scripts/druid-truth.mjs): parts (X inside Y, with Y's way back up to the
 * subject), kinds (X is a kind of Y), and connections (A -relation-> B).
 */

import { isOwnPlace, topLevelWebs } from '../attention.js';
import { isBookkeeping } from '../roles.js';

export function dumpUniverse(world) {
  const parts = [];
  const kinds = [];
  const links = [];
  const seenWebs = new Set();
  const content = topLevelWebs(world).filter(w => !isOwnPlace(world, w) && !world.isSystemWeb(w));
  const walk = (web) => {
    if (seenWebs.has(web)) return;
    seenWebs.add(web);
    const whole = world.graph(web)?.name;
    const path = [whole, ...world.pathUp(web).map(w => world.graph(w)?.name)].filter(Boolean);
    for (const id of world.thingsIn(web)) {
      if (isBookkeeping(world, id)) continue;
      const name = world.nameOf(id);
      if (whole && name && name !== whole) parts.push({ part: name, whole, path });
      const inside = world.insideOf(id);
      if (inside && !isOwnPlace(world, inside)) walk(inside);
    }
    for (const l of world.linksIn(web)) {
      if (!world.proto(l.a) || !world.proto(l.b)) continue;
      links.push({ a: world.nameOf(l.a), relation: l.relation, b: world.nameOf(l.b), web: whole });
    }
  };
  for (const w of content) walk(w);
  // Kinds live on the Things themselves, wherever they sit (a kind named by
  // the Druid is noticed, in no content web).
  for (const id of world.allThings()) {
    if (isBookkeeping(world, id) || world.druidOf(id).roleType || world.druidOf(id).system) continue;
    const k = world.typeChain(id)[0];
    if (!k || !world.proto(k) || world.proto(k).semanticMetadata?.druid?.system) continue;
    const kn = world.nameOf(k);
    if (kn && !/^(thing|node|concept)$/i.test(kn)) kinds.push({ a: world.nameOf(id), b: kn });
  }
  return { parts, kinds, links };
}
