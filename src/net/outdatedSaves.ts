// A save the server refused as out of date (426), kept on the device so
// reloading to pick up the new version doesn't lose the edits that were in
// it (docs/BACKLOG.md, "Reload stale tabs"). The new build loads the kept
// save in place of the server's copy and saves it again under its own build
// — the bytes never go to the server in the old shape, because the store
// re-encodes them from the sand it holds (src/net/beachStore.ts).
//
// Best effort: a private window or blocked storage just means nothing is
// kept, and the app carries on as before (the reload still loses what's
// unsaved, but the notice still appears first).

import { localDelete, localGet, localSet } from './localStore';

/** One refused save, kept on the device until the new build saves it. */
export interface OutdatedSave {
  beachId: string;
  /** the save's bytes as the old build encoded them */
  bytes: Uint8Array;
  location: string;
  nx: number;
  ny: number;
  /** the edit epoch the save carried, so a restore since doesn't get overwritten */
  epoch?: number;
  /**
   * the server copy's updatedAt when this was stashed: a newer server save
   * (another device, a restore) means this one is no longer the newest work
   * and is discarded instead of applied.
   */
  baseUpdatedAt: number | null;
  stashedAt: number;
}

/** Where refused saves are kept (an injectable seam so tests can stand in). */
export interface OutdatedSaveStore {
  get(beachId: string): Promise<OutdatedSave | null>;
  set(save: OutdatedSave): Promise<void>;
  delete(beachId: string): Promise<void>;
}

const key = (beachId: string): string => `outdated:${beachId}`;

/** IndexedDB-backed (the sandbox beach's store): nothing extra to open. */
export const idbOutdatedSaveStore: OutdatedSaveStore = {
  get: (beachId) => localGet<OutdatedSave>(key(beachId)),
  set: async (save) => {
    await localSet(key(save.beachId), save);
  },
  delete: async (beachId) => {
    await localDelete(key(beachId));
  },
};
