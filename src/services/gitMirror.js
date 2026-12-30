/**
 * Git as a one-way copy of a cloud-primary universe: what the app shows when
 * the repository was changed outside Redstring (gitSyncEngine holds it), and
 * the plain words for it. The decision itself is universeBackend.resolveMirrorEdit.
 */
import { create } from 'zustand';

/** bySlug: { [universeSlug]: { sha, readable, foundAt } } */
export const useGitMirrorStore = create(() => ({ bySlug: {} }));

export const noteMirrorEdit = (slug, edit) => useGitMirrorStore.setState((s) => ({
  bySlug: { ...s.bySlug, [slug]: { sha: edit?.sha || null, readable: !!edit?.readable, foundAt: edit?.foundAt || Date.now() } }
}));

export const clearMirrorEdit = (slug) => useGitMirrorStore.setState((s) => {
  if (!s.bySlug[slug]) return s;
  const { [slug]: _gone, ...rest } = s.bySlug;
  return { bySlug: rest };
});

export const mirrorEditFor = (slug) => useGitMirrorStore.getState().bySlug[slug] || null;
