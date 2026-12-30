import { describe, it, expect, beforeEach } from 'vitest';
import { GitSyncEngine } from '../../src/services/gitSyncEngine.js';

// Git as a one-way copy of a universe whose primary is Redstring Cloud:
// saves go out, nothing comes in by itself, nothing is merged, and an edit
// made in the repository outside Redstring is never written over unasked.

const remoteFile = (names) => JSON.stringify({
  metadata: {},
  prototypeSpace: { prototypes: Object.fromEntries(names.map((n) => [n, { name: n }])) },
  spatialGraphs: {}
});
const store = (names) => ({ graphs: new Map(), nodePrototypes: new Map(names.map((n) => [n, { id: n, name: n }])), edges: new Map() });

/** A repository holding one file; `writeFileRaw` refuses a stale expectedSha like GitHub does. */
function repo(initial = null) {
  let n = 0;
  const r = {
    name: 'stub', authMethod: 'oauth',
    file: initial ? { content: initial, sha: 'sha-0' } : null,
    writes: [],
    async readFileRawWithMeta() {
      if (!r.file) { const e = new Error('File not found'); e.code = 'FILE_NOT_FOUND'; throw e; }
      return { ...r.file };
    },
    async getRemoteFileSha() { return r.file?.sha || null; },
    async readFileAtSha() { return r.file?.content || ''; },
    async writeFileRaw(path, content, { expectedSha } = {}) {
      const current = r.file?.sha ?? null;
      if (expectedSha !== undefined && expectedSha !== current) { const e = new Error('diverged'); e.code = 'REMOTE_DIVERGED'; throw e; }
      n += 1;
      r.file = { content, sha: `sha-${n}` };
      r.writes.push(content);
      return { content: { sha: r.file.sha } };
    },
    /** Someone edits the file on GitHub. */
    editOutside(content) { n += 1; r.file = { content, sha: `outside-${n}` }; }
  };
  return r;
}

function mirrorEngine(provider, mirrorSha = null) {
  const engine = new GitSyncEngine(provider, 'cloud', 'u', 'u', 'u');
  engine.networkRetryMs = 1;
  engine.staleReadRetryMs = [1, 1];
  engine.setMirror(true, { mirrorSha });
  engine.found = [];
  engine.remembered = [];
  engine.onOutsideEdit = (edit) => engine.found.push(edit);
  engine.onMirrorWrite = (sha) => engine.remembered.push(sha);
  engine.onRemoteUpdate = async () => { throw new Error('a mirror must never apply remote changes'); };
  engine.onMergeRemote = async () => { throw new Error('a mirror must never merge'); };
  return engine;
}

/** Save now, without the wait between commits that autosave keeps. */
const save = (engine, state) => { engine.lastCommitTime = 0; return engine.forceCommit(state); };

beforeEach(() => {
  if (typeof window !== 'undefined' && window.localStorage) window.localStorage.clear();
});

describe('Git as a one-way copy of the cloud', () => {
  it('creates the file, then keeps writing over its own last version, remembering it', async () => {
    const r = repo();
    const engine = mirrorEngine(r);
    expect(await save(engine, store(['a']))).toBe(true);
    expect(await save(engine, store(['a', 'b']))).toBe(true);
    expect(r.writes).toHaveLength(2);
    expect(engine.remembered).toEqual(['sha-1', 'sha-2']);
    expect(engine.found).toEqual([]);
  });

  it("after a restart, writes over the version it remembers writing, and nothing else", async () => {
    const r = repo(remoteFile(['a']));
    const engine = mirrorEngine(r, 'sha-0');
    expect(await save(engine, store(['a', 'b']))).toBe(true);
    expect(r.file.sha).toBe('sha-1');
  });

  it('holds an edit made in the repository, and stops every write until you choose', async () => {
    const r = repo();
    const engine = mirrorEngine(r);
    await save(engine, store(['a']));
    r.editOutside(remoteFile(['a', 'from-github']));
    await expect(save(engine, store(['a', 'b']))).resolves.toBe(false);
    expect(engine.found).toHaveLength(1);
    expect(engine.outsideEdit).toMatchObject({ sha: 'outside-2', readable: true });
    expect(r.file.content).toContain('from-github');
    // Autosave and Save now both wait.
    engine.updateState(store(['a', 'b', 'c']));
    await engine.processPendingCommits();
    expect(await save(engine, store(['a', 'b', 'c']))).toBe(false);
    expect(r.file.content).toContain('from-github');
  });

  it('finds an outside edit on its own check too, and brings nothing in', async () => {
    const r = repo();
    const engine = mirrorEngine(r);
    await save(engine, store(['a']));
    r.editOutside(remoteFile(['a', 'from-github']));
    const checked = await engine.checkRemote();
    expect(checked).toMatchObject({ outsideEdit: true, applied: false });
    expect(engine.outsideEdit.sha).toBe('outside-2');
  });

  it('a first write over a file it never wrote is held too, unless it already matches', async () => {
    const r = repo(remoteFile(['someone', 'else']));
    const engine = mirrorEngine(r, null);
    await save(engine, store(['mine']));
    expect(engine.outsideEdit).toBeTruthy();
    expect(r.writes).toHaveLength(0);
  });

  it('skip: the cloud copy goes on top of the outside edit, which stays in Git history', async () => {
    const r = repo();
    const engine = mirrorEngine(r);
    await save(engine, store(['a']));
    r.editOutside(remoteFile(['from-github']));
    await save(engine, store(['a', 'b']));
    const edit = engine.resolveOutsideEdit('skip');
    expect(edit.sha).toBe('outside-2');
    expect(engine.remembered.at(-1)).toBe('outside-2');
    expect(await save(engine, store(['a', 'b']))).toBe(true);
    expect(r.file.content).not.toContain('from-github');
    expect(engine.outsideEdit).toBeNull();
  });

  it('bring in: hands back the repository version to load, and writes it as the base', async () => {
    const r = repo();
    const engine = mirrorEngine(r);
    await save(engine, store(['a']));
    r.editOutside(remoteFile(['a', 'from-github']));
    await engine.checkRemote();
    const edit = engine.resolveOutsideEdit('bring-in');
    expect(Object.keys(edit.data.prototypeSpace.prototypes)).toEqual(['a', 'from-github']);
    expect(await save(engine, store(['a', 'from-github']))).toBe(true);
    expect(r.file.sha).toBe('sha-3');
  });

  it("an unreadable file in the repository can only be skipped", async () => {
    const r = repo();
    const engine = mirrorEngine(r);
    await save(engine, store(['a']));
    r.editOutside('not a universe at all');
    await save(engine, store(['a', 'b']));
    expect(engine.outsideEdit.readable).toBe(false);
    expect(() => engine.resolveOutsideEdit('bring-in')).toThrow(/only be skipped/);
    expect(engine.outsideEdit).toBeTruthy();
    engine.resolveOutsideEdit('skip');
    expect(await save(engine, store(['a', 'b']))).toBe(true);
  });

  it('turning the mirror off forgets a held edit and syncs as before', () => {
    const engine = mirrorEngine(repo());
    engine.outsideEdit = { sha: 'x' };
    engine.setMirror(false);
    expect(engine.mirror).toBe(false);
    expect(engine.outsideEdit).toBeNull();
  });
});
