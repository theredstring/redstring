/**
 * A cloud-primary universe with a linked repository: the repository is a
 * one-way copy (gitSyncEngine mirror). These cover the backend's part:
 * turning the mirror on and off with the primary, remembering what was
 * written, and settling an edit made in the repository outside Redstring.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { universeBackend } from '../../../src/services/universeBackend.js';
import { GitSyncEngine } from '../../../src/services/gitSyncEngine.js';
import { exportToRedstring, importFromRedstring } from '../../../src/formats/redstringFormat.js';
import useAccountStore from '../../../src/services/accounts/accountStore.js';
import { detachCloud, __resetCloudSlotForTests } from '../../../src/services/accounts/cloudSlot.js';
import { useGitMirrorStore } from '../../../src/services/gitMirror.js';

const UniverseBackend = Object.getPrototypeOf(universeBackend).constructor;

const buildState = (names) => {
  const nodePrototypes = new Map(names.map((n) => [n, { id: n, name: n, description: '', definitionGraphIds: [], abstractionChains: {} }]));
  const graphs = new Map([['g1', { id: 'g1', name: 'Main', description: '', instances: new Map(), edgeIds: [], definingNodeIds: [] }]]);
  return importFromRedstring(exportToRedstring({
    graphs, nodePrototypes, edges: new Map(), openGraphIds: ['g1'], activeGraphId: 'g1', activeDefinitionNodeId: null,
    expandedGraphIds: new Set(), rightPanelTabs: [], savedNodeIds: new Set(), savedGraphIds: new Set(), showConnectionNames: false,
  }), {}).storeState;
};

function backendWith(universe, engine) {
  const b = Object.create(UniverseBackend.prototype);
  b.rows = new Map([[universe.slug, universe]]);
  b.gitSyncEngines = new Map(engine ? [[universe.slug, engine]] : []);
  b.activeUniverseSlug = universe.slug;
  b.notifyStatus = vi.fn();
  b.getUniverse = (slug) => b.rows.get(slug);
  b.updateUniverse = vi.fn(async (slug, updates) => { b.rows.set(slug, { ...b.rows.get(slug), ...updates }); });
  b.loaded = null;
  b.storeOperations = { loadUniverseFromFile: (st) => { b.loaded = st; }, getState: () => buildState(['a']) };
  b.forceSave = vi.fn(async () => true);
  return b;
}

const engineStub = () => {
  const e = new GitSyncEngine({ name: 'stub', authMethod: 'oauth' }, 'git', 'u', 'u', 'u');
  return e;
};

beforeEach(() => {
  __resetCloudSlotForTests();
  useGitMirrorStore.setState({ bySlug: {} });
  useAccountStore.setState({ status: 'signed-in', me: { user: { id: 'acct-ada' } } });
});

describe('a repository beside Redstring Cloud as primary', () => {
  it('making Cloud primary with a repository linked turns the repository into a one-way copy', async () => {
    const engine = engineStub();
    engine.lastKnownRemoteSha = 'sha-synced';
    const b = backendWith({
      slug: 'u', name: 'Map', sourceOfTruth: 'git',
      gitRepo: { enabled: true, linkedRepo: { user: 'o', repo: 'r' } },
      cloud: { enabled: true, slug: 'map', accountId: 'acct-ada', etag: '"e1"' }
    }, engine);
    vi.spyOn(await import('../../../src/services/accounts/cloudSlot.js'), 'pushCloudNow');
    b._makeCloudPrimary = UniverseBackend.prototype._makeCloudPrimary;
    // The upload before the switch: stand in a successful one.
    const cloudSlot = await import('../../../src/services/accounts/cloudSlot.js');
    cloudSlot.pushCloudNow.mockResolvedValueOnce({ ok: true });
    await b._makeCloudPrimary(b.getUniverse('u'));
    expect(b.getUniverse('u').sourceOfTruth).toBe('cloud');
    expect(engine.mirror).toBe(true);
    expect(engine.mirrorSha).toBe('sha-synced');
  });

  it('remembers the version it wrote with the cloud slot, and shows an outside edit', () => {
    const engine = engineStub();
    const b = backendWith({ slug: 'u', name: 'Map', sourceOfTruth: 'cloud', cloud: { enabled: true, slug: 'map', accountId: 'acct-ada' } }, engine);
    const seen = [];
    window.addEventListener('redstring:git-mirror-edit', (e) => seen.push(e.detail));
    b._wireGitMirror(engine, 'u');
    engine.onMirrorWrite('sha-9');
    expect(b.updateUniverse).toHaveBeenCalledWith('u', { cloud: expect.objectContaining({ gitMirrorSha: 'sha-9' }) }, { silent: true });
    engine.onOutsideEdit({ sha: 'outside-1', readable: true, foundAt: 1 });
    expect(useGitMirrorStore.getState().bySlug.u).toMatchObject({ sha: 'outside-1', readable: true });
    expect(seen.at(-1)).toMatchObject({ universeSlug: 'u', readable: true });
  });

  it('bring it in: the repository version becomes the open universe, saved to the cloud', async () => {
    const engine = engineStub();
    engine.setMirror(true, { mirrorSha: 'sha-1' });
    engine.outsideEdit = { sha: 'outside-2', readable: true, data: exportToRedstring(buildState(['a', 'from-github'])) };
    const b = backendWith({ slug: 'u', name: 'Map', sourceOfTruth: 'cloud', cloud: { enabled: true, slug: 'map', accountId: 'acct-ada' } }, engine);
    useGitMirrorStore.setState({ bySlug: { u: { sha: 'outside-2', readable: true } } });
    await b.resolveMirrorEdit('u', 'bring-in');
    expect([...b.loaded.nodePrototypes.values()].map((p) => p.name)).toContain('from-github');
    expect(b.loaded._universeSlug).toBe('u');
    expect(b.forceSave).toHaveBeenCalledWith('u');
    expect(engine.outsideEdit).toBeNull();
    expect(engine.lastKnownRemoteSha).toBe('outside-2');
    expect(useGitMirrorStore.getState().bySlug.u).toBeUndefined();
  });

  it('skip it: the cloud copy is saved over it, nothing is loaded', async () => {
    const engine = engineStub();
    engine.setMirror(true, { mirrorSha: 'sha-1' });
    engine.outsideEdit = { sha: 'outside-2', readable: false, data: null };
    const b = backendWith({ slug: 'u', name: 'Map', sourceOfTruth: 'cloud', cloud: { enabled: true, slug: 'map', accountId: 'acct-ada' } }, engine);
    await expect(b.resolveMirrorEdit('u', 'bring-in')).rejects.toThrow(/only be skipped/);
    await b.resolveMirrorEdit('u', 'skip');
    expect(b.loaded).toBeNull();
    expect(b.forceSave).toHaveBeenCalledWith('u');
    expect(engine.lastKnownRemoteSha).toBe('outside-2');
  });

  it("won't settle it for a universe that isn't open", async () => {
    const engine = engineStub();
    engine.outsideEdit = { sha: 'x', readable: true, data: exportToRedstring(buildState(['a'])) };
    const b = backendWith({ slug: 'u', name: 'Map', sourceOfTruth: 'cloud', cloud: { enabled: true, slug: 'map' } }, engine);
    b.activeUniverseSlug = 'other';
    await expect(b.resolveMirrorEdit('u', 'bring-in')).rejects.toMatchObject({ code: 'NOT_ACTIVE' });
    expect(engine.outsideEdit).toBeTruthy();
  });

  it('turning the Cloud slot off makes the repository the primary again, syncing both ways', async () => {
    const engine = engineStub();
    engine.setMirror(true, { mirrorSha: 'sha-1' });
    const b = backendWith({
      slug: 'u', name: 'Map', sourceOfTruth: 'cloud',
      gitRepo: { enabled: true, linkedRepo: { user: 'o', repo: 'r' } }, localFile: { enabled: false },
      cloud: { enabled: true, slug: 'map', accountId: 'acct-ada' }
    }, engine);
    await detachCloud(b, 'u');
    expect(b.getUniverse('u').sourceOfTruth).toBe('git');
    expect(engine.mirror).toBe(false);
    expect(engine.getSourceOfTruth()).toBe('git');
  });
});
