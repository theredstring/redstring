/**
 * Cases for the micro tests (scripts/druid-micro.mjs): ten held-out subjects,
 * each with four parts, and two of those with parts of their own. A case is a
 * universe, a place in it, and the one move being tried.
 */

export const MICRO_SUBJECTS = {
  Bicycle: { Frame: ['Fork', 'Top tube'], Wheel: ['Rim', 'Spoke', 'Hub'], Drivetrain: [], Brake: [] },
  Piano: { Keyboard: ['White key', 'Black key'], Strings: ['Bass string', 'Treble string'], Soundboard: [], Action: [] },
  Honeybee: { Head: ['Antenna', 'Compound eye'], Thorax: ['Wing', 'Leg'], Abdomen: [], Stinger: [] },
  Volcano: { Crater: ['Rim', 'Floor'], Cone: ['Ash layer', 'Lava layer'], 'Magma chamber': [], Vent: [] },
  'Human heart': { Atrium: ['Left atrium', 'Right atrium'], Ventricle: ['Left ventricle', 'Right ventricle'], Valve: [], Aorta: [] },
  Lighthouse: { Tower: ['Staircase', 'Wall'], 'Lantern room': ['Lens', 'Lamp'], Gallery: [], Foundation: [] },
  Octopus: { Mantle: ['Gill', 'Heart'], Arm: ['Sucker', 'Nerve cord'], Beak: [], Eye: [] },
  Thunderstorm: { Cloud: ['Anvil', 'Base'], Updraft: [], Downdraft: [], Lightning: [] },
  'Medieval castle': { 'Curtain wall': ['Battlement', 'Arrow slit'], Gatehouse: ['Portcullis', 'Drawbridge'], Keep: [], Moat: [] },
  Microscope: { Eyepiece: [], 'Objective lens': [], Stage: ['Clip', 'Aperture'], 'Light source': [] }
};

/**
 * Each case: { id, subject, spec (for buildUniverse), where: { web, focus, path } by name }.
 * link, kinds: focus is each of the four parts, in the subject's web.
 * parts: two parts with nothing inside, and two parts inside a part.
 */
export function microCases(move) {
  const out = [];
  for (const [subject, parts] of Object.entries(MICRO_SUBJECTS)) {
    const names = Object.keys(parts);
    const things = Object.fromEntries(names.map(n => [n, `A part of a ${subject.toLowerCase()}.`]));
    const insides = Object.fromEntries(names.filter(n => parts[n].length).map(n => [n, Object.fromEntries(parts[n].map(c => [c, `A part of the ${n.toLowerCase()}.`]))]));
    const spec = { webs: { [subject]: { description: `What a ${subject.toLowerCase()} is made of.`, things, insides } } };
    if (move === 'parts') {
      const bare = names.filter(n => !parts[n].length).slice(0, 2);
      const nested = names.filter(n => parts[n].length).slice(0, 2);
      for (const n of bare) out.push({ id: `${subject}/${n}`, subject, spec, where: { web: subject, focus: n, path: [] } });
      for (const n of nested) out.push({ id: `${subject}/${n}/${parts[n][0]}`, subject, spec, where: { inside: n, focus: parts[n][0], path: [n] } });
    } else {
      for (const n of names) out.push({ id: `${subject}/${n}`, subject, spec, where: { web: subject, focus: n, path: [] } });
    }
  }
  return out;
}
