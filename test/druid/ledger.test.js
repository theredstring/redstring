import { describe, it, expect } from 'vitest';
import { failureCategory, keptNames, classifyMoment, ledgerOf, ledgerOfRecords } from '../../src/druid/lab/ledger.js';

describe('failure ledger', () => {
  it('normalizes failure text into categories', () => {
    expect(failureCategory('connect: left the blank empty')).toBe('empty-blank');
    expect(failureCategory('"is the ingredient that causes" is too long for a relation; say how')).toBe('relation-too-long');
    expect(failureCategory('Wheels is already here; name the new one differently')).toBe('duplicate-name');
    expect(failureCategory('Steel is not a kind of Frame')).toBe('not-a-kind');
    expect(failureCategory('could not tell from "A and B are joined" how A relates to B')).toBe('unparsed-relation');
    expect(failureCategory('"Sand" has nothing to do with Coral reef; keep to Coral reef')).toBe('off-subject');
    expect(failureCategory('"Coral" describes a quality; name the thing it describes')).toBe('quality-name');
    expect(failureCategory('could not decode the schema answer')).toBe('decoding-failure');
    expect(failureCategory('something odd happened 12 times')).toBe('other:something odd happened N times');
  });

  it('reads the names a keep move kept', () => {
    expect(keptNames('kept Keys, Soundboard from that thought, as noticed')).toEqual(['Keys', 'Soundboard']);
    expect(keptNames('went to Soundboard')).toEqual([]);
  });

  it('classifies moments as built, failed or wasted', () => {
    const seen = new Set();
    const names = new Set(['keys']);
    expect(classifyMoment({ move: 'make', ok: true, wrote: true, summary: 'added Keys' }, { names, seen }).cls).toBe('built');
    expect(classifyMoment({ move: 'make', ok: false, summary: 'Steel is not a kind of Frame' }, { names, seen }).category).toBe('not-a-kind');
    expect(classifyMoment({ move: 'follow', chose: 'go to A', ok: true, wrote: false, summary: 'went to A' }, { names, seen }).category).toBe('moved-without-building:follow');
    expect(classifyMoment({ move: 'follow', chose: 'go to A', ok: true, wrote: false, summary: 'went to A' }, { names, seen }).category).toBe('repeated-move');
    expect(classifyMoment({ move: 'remember', ok: true, wrote: true, summary: 'kept Citizens from that thought, as noticed' }, { names, seen }).category).toBe('kept-off-subject');
    expect(classifyMoment({ move: 'remember', ok: true, wrote: true, summary: 'kept Keys from that thought, as noticed' }, { names, seen }).cls).toBe('built');
  });

  it('ranks a run', () => {
    const run = { results: [{ subject: 'Piano', universe: { parts: [{ part: 'Keys', whole: 'Piano' }] }, trace: [
      { move: 'make', ok: true, wrote: true, summary: 'a' }, { move: 'connect', ok: false, summary: 'connect: left the blank empty' }, { move: 'connect', ok: false, summary: 'connect: left the blank empty' }
    ] }] };
    const l = ledgerOf(run);
    expect(l.moments).toBe(3);
    expect(l.table[0]).toMatchObject({ category: 'empty-blank', count: 2, pct: 66.7 });
    expect(l.failedPct).toBe(66.7);
  });

  it('counts failed calls in records', () => {
    const l = ledgerOfRecords([{ ok: true }, { ok: false, error: 'safety filter would not answer', subject: 'X', kind: 'list' }]);
    expect(l.table[0].category).toBe('refused-by-model');
  });
});
