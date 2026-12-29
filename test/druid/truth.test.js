import { describe, it, expect } from 'vitest';
import { truthItems, judgePrompt, readGrades, scoreOf } from '../../src/druid/lab/truth.js';

const universe = {
  parts: [
    { part: 'Pins', whole: 'Bridge', path: ['Bridge', 'Soundboard', 'Piano'] },
    { part: 'Keys', whole: 'Piano', path: ['Piano'] },
    { part: 'Keys', whole: 'Piano', path: ['Piano'] }
  ],
  kinds: [{ a: 'Grand piano', b: 'Piano' }],
  links: [{ a: 'Keys', relation: 'Strike', b: 'Strings', web: 'Piano' }]
};

describe('truth items', () => {
  it('extracts parts with their way up, kinds and links, without duplicates', () => {
    const items = truthItems('Piano', universe);
    expect(items.map(i => i.type)).toEqual(['part', 'part', 'kind', 'link']);
    expect(items[0].text).toBe('Pins as a part of Bridge (the way up: Bridge inside Soundboard inside Piano)');
    expect(items[1].text).toBe('Keys as a part of Piano');
    expect(items[2].text).toBe('Grand piano is a kind of Piano');
    expect(items[3].text).toBe('Keys strike Strings');
  });

  it('handles an empty universe', () => {
    expect(truthItems('X', null)).toEqual([]);
  });

  it('puts every item in the judge prompt, numbered', () => {
    const p = judgePrompt('Piano', truthItems('Piano', universe));
    expect(p.user).toContain('4. [link] Keys strike Strings');
    expect(p.user).toContain('exactly 4 entries');
  });
});

describe('grades', () => {
  it('reads grades and nulls what is missing or invalid', () => {
    expect(readGrades('```json\n{"grades":["true","False","maybe"]}\n```', 4)).toEqual(['true', 'false', null, null]);
    expect(readGrades('nonsense', 2)).toEqual([null, null]);
  });

  it('scores percent true by type', () => {
    const s = scoreOf([{ type: 'part', grade: 'true' }, { type: 'part', grade: 'false' }, { type: 'link', grade: 'true' }, { type: 'kind', grade: null }]);
    expect(s.part).toMatchObject({ n: 2, truePct: 50 });
    expect(s.link.truePct).toBe(100);
    expect(s.kind.truePct).toBeNull();
    expect(s.all.n).toBe(3);
  });
});
