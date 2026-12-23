import type { ScreenplayDocument } from "../types/screenplay";

export type MutableCollectionKey = "entities" | "relations" | "scenes";

export type ProjectCollections = Pick<ScreenplayDocument, MutableCollectionKey>;

type SharedCollectionFlags = Record<MutableCollectionKey, boolean>;

const sharedCollections = new WeakMap<ProjectCollections, SharedCollectionFlags>();

export function markSharedCollections(
  state: ProjectCollections,
  flags: SharedCollectionFlags,
): void {
  sharedCollections.set(state, { ...flags });
}

export function cloneCollectionIfShared<K extends MutableCollectionKey>(
  state: ProjectCollections,
  key: K,
): boolean {
  const flags = sharedCollections.get(state);
  if (!flags?.[key]) {
    return false;
  }
  state[key] = structuredClone(state[key]);
  flags[key] = false;
  return true;
}

export function ensureWritableCollection<K extends MutableCollectionKey>(
  state: ProjectCollections,
  key: K,
): ProjectCollections[K] {
  cloneCollectionIfShared(state, key);
  return state[key];
}
