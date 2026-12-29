import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const files = vi.hoisted(() => ({ contents: new Map(), sameAs: new Map() }));

vi.mock('../../src/utils/fileAccessAdapter.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readFileBytes: vi.fn(async (handle) => {
    if (!files.contents.has(handle)) throw new Error('not found');
    return new TextEncoder().encode(files.contents.get(handle));
  }),
  isSameFile: vi.fn(async (a, b) => a === b || files.sameAs.get(a) === b),
}));

vi.mock('../../src/utils/capacitorAdapter.js', async (importOriginal) => ({
  ...(await importOriginal()),
  usesPathHandles: () => true,
}));

import universeBackend from '../../src/services/universeBackend.js';

const UniverseBackend = Object.getPrototypeOf(universeBackend).constructor;

const doc = JSON.stringify({
  format: 'redstring-v4.0.0-semantic',
  '@context': 'https://redstring.io/contexts/v1.jsonld',
  '@type': 'redstring:CognitiveSpace',
  prototypeSpace: { prototypes: {} },
  spatialGraphs: { graphs: {} },
  relationships: { edges: {} }
});

const makeBackend = ({ universes = [], handles = [], active = null, storeState = { isUniverseLoaded: true, isUniverseLoading: false } } = {}) => {
  const backend = Object.create(UniverseBackend.prototype);
  backend.isInitialized = true;
  backend.universes = new Map(universes.map((u) => [u.slug, u]));
  backend.fileHandles = new Map(handles);
  backend.activeUniverseSlug = active;
  backend.notifyStatus = vi.fn();
  backend.saveToStorage = vi.fn();
  backend.storeOperations = { getState: () => storeState };
  backend.setFileHandle = vi.fn(async (slug, handle) => { backend.fileHandles.set(slug, handle); });
  backend.switchActiveUniverse = vi.fn(async (slug) => { backend.activeUniverseSlug = slug; });
  return backend;
};

const linked = (slug, path) => ({ slug, name: slug, localFile: { enabled: true, path, lastFilePath: path } });

describe('openUniverseFile', () => {
  beforeEach(() => {
    files.contents.clear();
    files.sameAs.clear();
  });
  afterEach(() => vi.restoreAllMocks());

  it('goes to the universe already linked to that exact path, and makes nothing', async () => {
    const backend = makeBackend({
      universes: [linked('a', '/x/a.redstring'), linked('b', '/x/b.redstring')],
      handles: [['a', '/x/a.redstring'], ['b', '/x/b.redstring']],
      active: 'a'
    });
    expect(await backend.openUniverseFile('/x/b.redstring')).toEqual({ slug: 'b', created: false });
    expect(backend.switchActiveUniverse).toHaveBeenCalledWith('b', {});
    expect(backend.universes.size).toBe(2);
    expect(backend.setFileHandle).not.toHaveBeenCalled();
  });

  it('knows the same file under another path (a link, another case, a mapped drive)', async () => {
    files.sameAs.set('/volumes/x/b.redstring', '/real/b.redstring');
    files.contents.set('/real/b.redstring', doc);
    const backend = makeBackend({
      universes: [linked('b', '/volumes/x/b.redstring')],
      handles: [['b', '/volumes/x/b.redstring']],
    });
    expect(await backend.openUniverseFile('/real/b.redstring')).toEqual({ slug: 'b', created: false });
    expect(backend.universes.size).toBe(1);
  });

  it('stays put when the file is the open universe', async () => {
    const backend = makeBackend({ universes: [linked('a', '/x/a.redstring')], handles: [['a', '/x/a.redstring']], active: 'a' });
    expect(await backend.openUniverseFile('/x/a.redstring')).toEqual({ slug: 'a', created: false });
    expect(backend.switchActiveUniverse).not.toHaveBeenCalled();
  });

  it('reconnects a linked universe whose handle was lost', async () => {
    const backend = makeBackend({ universes: [linked('a', '/x/a.redstring')] });
    await backend.openUniverseFile('/x/a.redstring');
    expect(backend.setFileHandle).toHaveBeenCalledWith('a', '/x/a.redstring', { suppressNotification: true });
    expect(backend.switchActiveUniverse).toHaveBeenCalledWith('a', {});
  });

  it('ignores an unlinked universe and a read-only one that merely remember a path', async () => {
    files.contents.set('/x/a.redstring', doc);
    const backend = makeBackend({
      universes: [
        { slug: 'old', name: 'old', localFile: { enabled: false, path: '/x/a.redstring', lastFilePath: '/x/a.redstring' } },
        { slug: 'ro', name: 'ro', readOnly: { sourceUrl: 'u' }, localFile: { enabled: true, path: '/x/a.redstring' } },
      ],
    });
    expect((await backend.openUniverseFile('/x/a.redstring')).created).toBe(true);
  });

  it('otherwise makes a universe linked to the file, named for it, through the ordinary switch', async () => {
    files.contents.set('/x/My Ideas.redstring', doc);
    const backend = makeBackend({ universes: [linked('a', '/x/a.redstring')], handles: [['a', '/x/a.redstring']], active: 'a' });
    const { slug, created } = await backend.openUniverseFile('/x/My Ideas.redstring');
    expect(created).toBe(true);
    const universe = backend.universes.get(slug);
    expect(universe.name).toBe('My Ideas');
    expect(universe.localFile.enabled).toBe(true);
    expect(universe.gitRepo.enabled).toBe(false);
    expect(backend.setFileHandle).toHaveBeenCalledWith(slug, '/x/My Ideas.redstring', expect.anything());
    expect(backend.switchActiveUniverse).toHaveBeenCalledWith(slug, {});
  });

  it.each([
    ['garbage', 'not json', /not a valid/],
    ['JSON that is no universe', '{"name":"package","version":"1.0.0"}', /./],
    ['nothing', '', /is empty/],
    ['a newer format', doc.replace('v4.0.0', 'v99.0.0'), /newer version/],
  ])('refuses %s without making a universe or linking it', async (_label, content, message) => {
    files.contents.set('/x/bad.redstring', content);
    const backend = makeBackend({ universes: [linked('a', '/x/a.redstring')], handles: [['a', '/x/a.redstring']], active: 'a' });
    await expect(backend.openUniverseFile('/x/bad.redstring')).rejects.toThrow(message);
    expect([...backend.universes.keys()]).toEqual(['a']);
    expect(backend.setFileHandle).not.toHaveBeenCalled();
    expect(backend.switchActiveUniverse).not.toHaveBeenCalled();
    expect(backend.activeUniverseSlug).toBe('a');
  });

  it('a load that fails leaves no universe and no link behind', async () => {
    files.contents.set('/x/new.redstring', doc);
    const backend = makeBackend({ universes: [linked('a', '/x/a.redstring')], handles: [['a', '/x/a.redstring']], active: 'a' });
    backend.switchActiveUniverse = vi.fn(async () => { throw new Error('load failed'); });
    await expect(backend.openUniverseFile('/x/new.redstring')).rejects.toThrow('load failed');
    expect([...backend.universes.keys()]).toEqual(['a']);
    expect([...backend.fileHandles.keys()]).toEqual(['a']);
    expect(backend.activeUniverseSlug).toBe('a');
  });

  it.each([
    [{ isUniverseLoaded: false, isUniverseLoading: true }],
    [{ isUniverseLoaded: true, isUniverseLoading: true }],
    [{ isUniverseLoaded: false, isUniverseLoading: false }],
  ])('does not save a store that has not finished loading: %j', async (storeState) => {
    const backend = makeBackend({
      universes: [linked('a', '/x/a.redstring'), linked('b', '/x/b.redstring')],
      handles: [['a', '/x/a.redstring'], ['b', '/x/b.redstring']],
      active: 'a',
      storeState
    });
    await backend.openUniverseFile('/x/b.redstring');
    expect(backend.switchActiveUniverse).toHaveBeenCalledWith('b', { saveCurrent: false });
  });

  it('several files open one at a time, in order, and two opens of one file make one universe', async () => {
    files.contents.set('/x/one.redstring', doc);
    files.contents.set('/x/two.redstring', doc);
    const backend = makeBackend();
    const order = [];
    backend.switchActiveUniverse = vi.fn(async (slug) => {
      order.push(`start ${slug}`);
      await new Promise((r) => setTimeout(r, 5));
      backend.activeUniverseSlug = slug;
      order.push(`end ${slug}`);
    });
    const [one, two, again] = await Promise.all([
      backend.openUniverseFile('/x/one.redstring'),
      backend.openUniverseFile('/x/two.redstring'),
      backend.openUniverseFile('/x/one.redstring'),
    ]);
    expect(order).toEqual([`start ${one.slug}`, `end ${one.slug}`, `start ${two.slug}`, `end ${two.slug}`, `start ${one.slug}`, `end ${one.slug}`]);
    expect(again).toEqual({ slug: one.slug, created: false });
    expect(backend.universes.size).toBe(2);
  });

  it('a linked file on a volume that never answers does not hold up the open', async () => {
    vi.useFakeTimers();
    try {
      const adapter = await import('../../src/utils/fileAccessAdapter.js');
      adapter.isSameFile.mockImplementationOnce(() => new Promise(() => {}));
      files.contents.set('/x/new.redstring', doc);
      const backend = makeBackend({ universes: [linked('gone', '/offline/a.redstring')], handles: [['gone', '/offline/a.redstring']] });
      const opening = backend.openUniverseFile('/x/new.redstring');
      await vi.advanceTimersByTimeAsync(2500);
      expect((await opening).created).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
