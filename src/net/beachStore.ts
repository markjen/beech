import { BEACH_STORE, type GridSpec } from '../config';
import type { BeachSim } from '../sim/beachSim';
import { applyRockCover, type PlacedObject } from '../sim/objects';
import { decodeSand, encodeSand, fitDepth, fitWorld, objectsToSave, resampleWidth } from '../sim/sandCodec';
import type { UndoHistory } from '../sim/undoStack';
import { idbOutdatedSaveStore, type OutdatedSave, type OutdatedSaveStore } from './outdatedSaves';
import { BeachGrids } from '../world/beachGrids';
import { itemById } from '../world/items';

type BeachSimCtor = typeof BeachSim;
let editSimCtor: BeachSimCtor | null = null;
let editSimLoading: Promise<BeachSimCtor> | null = null;

function loadEditSimCtor(): Promise<BeachSimCtor> {
  if (editSimCtor) return Promise.resolve(editSimCtor);
  return (editSimLoading ??= import('../sim/beachSim')
    .then((m) => (editSimCtor = m.BeachSim))
    .catch((e: unknown) => {
      // A dropped chunk fetch must not poison the session: drop the cached
      // promise so the next use retries the load (the awaited caller in
      // fetch() already catches; the warm-up callers below swallow it).
      editSimLoading = null;
      throw e;
    }));
}

/**
 * Beach state on the client, kept in memory by beach id
 * (docs/BEACH_STORE.md). Drawing, editing and saving all name a beach id;
 * there is no "current" beach here. The view says which ids it shows
 * (`retain`), and the least recently used of the rest are let go (`gc`).
 */

/** The signed-out / sandbox beach: on this device only. */
export const LOCAL_BEACH = 'local';

/** What the store needs to know to fetch a beach. */
export interface BeachRef {
  id: string;
  /** anyone's beach is fetched by its code; yours by id */
  code?: string | null;
  /** one of yours (or the local one): editable and saved */
  owned: boolean;
  location?: string | null;
  /** the newest save the shore knows of (a newer one than held makes it stale) */
  updatedAt?: number | null;
}

/** A beach's sand at this device's grid: minus the rest beach, rock cover apart, and what's on it. */
export interface Sand {
  delta: Float32Array;
  objects: PlacedObject[];
  cover?: Float32Array;
}

export interface Saved {
  location: string;
  nx: number;
  ny: number;
  bytes: Uint8Array;
  updatedAt: number;
  epoch?: number;
  version?: number;
}

export interface SaveResult {
  updatedAt: number;
  /** the beach's version and epoch after this save (the server bumps the version only) */
  version?: number;
  epoch?: number;
  largeEdit?: boolean;
  largeEditCheckpoint?: boolean;
}

/** Where beaches come from and go to (the server, the device, or a test). */
export interface StoreBackend {
  /**
   * The saved beach, or null when there is none. Throws when it can't be
   * reached. `reload`: the store already holds a copy, so ask the source
   * itself (never a copy kept on the device).
   */
  load(ref: BeachRef, opts?: { reload?: boolean }): Promise<Saved | null>;
  /** Save one of your beaches. Throws an error with `status` (409 / 413 / 426…) when refused. */
  save(
    ref: BeachRef,
    bytes: Uint8Array,
    opts: { location: string; nx: number; ny: number; keepalive: boolean; items: Record<string, number>; epoch?: number },
  ): Promise<SaveResult>;
}

/** A simulation that holds a beach right now (the wave worker): saves read it first. */
export interface SandSource {
  read(): Promise<Sand>;
}

export interface BeachState {
  readonly id: string;
  code: string | null;
  owned: boolean;
  location: string | null;
  /** sand minus rest, rock cover apart (authoritative unless a sim or source holds the beach) */
  delta: Float32Array;
  cover?: Float32Array;
  objects: PlacedObject[];
  /** what to draw: sand minus rest with the rock cover baked in */
  display: Float32Array;
  epoch?: number;
  /** the bytes of the last save this device completed: the server's copy until something else writes it */
  savedBytes?: Uint8Array;
  updatedAt: number | null;
  version?: number;
  /** nothing was saved on the server when it was loaded */
  fresh: boolean;
  /** a newer save exists than the one held */
  stale: boolean;
  /** undo history while no simulation holds the beach */
  history?: UndoHistory;
  /** the main-thread edit simulation, once edited here (never while a source holds it) */
  sim?: BeachSim;
  /** bumps on each change; the beach is dirty while it's ahead of `savedRevision` */
  revision: number;
  savedRevision: number;
  lastUsed: number;
}

/** `tooBig`: refused as too large; `outdated`: this app is too old (426); `fenced`: another instance edits now */
export type SyncState = 'idle' | 'saving' | 'saved' | 'offline' | 'tooBig' | 'outdated' | 'fenced';
export type SaveProblem = 'tooBig' | 'outdated' | 'restored' | 'fenced' | 'short';

/**
 * How many of each non-free item are on a beach (so your bag can count across
 * beaches). Wild ones count too, as the server counts them.
 */
export function countItems(objects: PlacedObject[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of objects) {
    if (itemById(o.item)?.unlimited !== false) continue;
    out[o.item] = (out[o.item] ?? 0) + 1;
  }
  return out;
}

const statusOf = (e: unknown): number | undefined => (e as { status?: number } | null)?.status;

/** byte-for-byte, so a reload can tell the server's copy is the one this device saved */
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) return false;
  for (let k = 0; k < a.byteLength; k++) if (a[k] !== b[k]) return false;
  return true;
};

export class BeachStore {
  private readonly states = new Map<string, BeachState>();
  private readonly loading = new Map<string, Promise<BeachState | null>>();
  private readonly saving = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sources = new Map<string, SandSource>();
  /** beaches whose save was refused as over the bag, and are being retried once */
  private readonly shortRetry = new Set<string>();
  private retained = new Set<string>();
  private clock = 0;
  /** bumps on reset (another person): late answers for the last one are dropped */
  private generation = 0;
  /** this instance is no longer the editor: nothing saves until it takes over */
  fenced = false;
  /** the last save's outcome, for the settings panel */
  state: SyncState = 'idle';
  /** when a beach last saved */
  savedAt = 0;
  /** your things the last save had to leave out (over MAX_OBJECTS) */
  dropped = 0;
  /** saves are allowed at all (signed in, or the sandbox's device storage) */
  canSave: () => boolean = () => true;
  private readonly listeners = {
    state: [] as ((s: SyncState) => void)[],
    changed: [] as ((id: string) => void)[],
    reloaded: [] as ((id: string) => void)[],
    saved: [] as ((id: string, r: SaveResult & { items: Record<string, number> }) => void)[],
    problem: [] as ((id: string, p: SaveProblem) => void)[],
    dropped: [] as ((n: number) => void)[],
    largeEditUnprotected: [] as ((id: string) => void)[],
  };

  /** this device's grids, deeper with sand rows inland (docs/INLAND_SECTIONS.md) */
  readonly grids: BeachGrids;
  /**
   * How many sand rows a beach has straight behind it (its grid is that much
   * deeper), or null when not known: a load keeps the depth it was saved at.
   */
  sandRows: (id: string) => number | null = () => null;

  constructor(
    private readonly grid: GridSpec,
    rest: Float32Array,
    private backend: StoreBackend,
    private readonly seed = 1,
    readonly capacity = BEACH_STORE.capacity,
    /** where saves refused as out of date (426) are kept for the reload */
    private readonly outdated: OutdatedSaveStore = idbOutdatedSaveStore,
  ) {
    this.grids = new BeachGrids(grid, seed, rest);
  }

  /** a beach's grid as held here (deeper with sand rows) */
  gridOf(st: { delta: Float32Array }): GridSpec {
    return this.grids.deep(st.delta.length / this.grid.nx);
  }

  /**
   * The beach now has `k` sand rows behind it: its sand is made that deep
   * (untouched sand added, or the rows taken away dropped with what's on
   * them) and saved. Not for a beach a source holds (the caller resizes that).
   */
  setSandRows(id: string, k: number): void {
    const st = this.states.get(id);
    if (!st || this.sources.has(id)) return;
    const ny = this.grids.withSand(k).ny;
    if (st.delta.length === this.grid.nx * ny) return;
    if (st.sim) {
      st.delta = st.sim.sandDelta();
      st.cover = st.sim.sandCover();
      st.objects = st.sim.objects.persisted();
      st.sim = undefined;
    }
    const fit = fitDepth({ nx: this.grid.nx, ny: st.delta.length / this.grid.nx, delta: st.delta, objects: st.objects, ...(st.cover ? { cover: st.cover } : {}) }, ny);
    // (the undo history is for the old size: it doesn't carry over)
    st.history = undefined;
    this.applySand(st, { delta: fit.delta, objects: fit.objects, ...(fit.cover ? { cover: fit.cover } : {}) });
    if (st.owned) this.markDirty(id, 0);
    this.changed(id);
  }

  setBackend(b: StoreBackend): void {
    this.backend = b;
  }

  // ------------------------------------------------------------------ events
  onState(fn: (s: SyncState) => void): void {
    this.listeners.state.push(fn);
  }
  /** a beach's sand or things changed here (an edit, a load) */
  onChanged(fn: (id: string) => void): void {
    this.listeners.changed.push(fn);
  }
  /** a beach was replaced by what the server has (a restore, a catch-up) */
  onReloaded(fn: (id: string) => void): void {
    this.listeners.reloaded.push(fn);
  }
  onSaved(fn: (id: string, r: SaveResult & { items: Record<string, number> }) => void): void {
    this.listeners.saved.push(fn);
  }
  onProblem(fn: (id: string, p: SaveProblem) => void): void {
    this.listeners.problem.push(fn);
  }
  onDropped(fn: (n: number) => void): void {
    this.listeners.dropped.push(fn);
  }
  onLargeEditUnprotected(fn: (id: string) => void): void {
    this.listeners.largeEditUnprotected.push(fn);
  }
  private set(s: SyncState): void {
    this.state = s;
    for (const fn of this.listeners.state) fn(s);
  }
  private changed(id: string): void {
    for (const fn of this.listeners.changed) fn(id);
  }

  // ------------------------------------------------------------------ reading
  /** The state held for a beach (marks it recently used), or undefined. */
  get(id: string): BeachState | undefined {
    const st = this.states.get(id);
    if (st) st.lastUsed = ++this.clock;
    return st;
  }

  /** The state without touching its place in the LRU order. */
  peek(id: string): BeachState | undefined {
    return this.states.get(id);
  }

  has(id: string): boolean {
    return this.states.has(id);
  }

  get size(): number {
    return this.states.size;
  }

  ids(): string[] {
    return [...this.states.keys()];
  }

  isDirty(id: string): boolean {
    const st = this.states.get(id);
    return !!st && st.revision !== st.savedRevision;
  }

  isLoading(id: string): boolean {
    return this.loading.has(id);
  }

  isAttached(id: string): boolean {
    return this.sources.has(id);
  }

  hasPendingSaves(): boolean {
    for (const st of this.states.values()) if (st.revision !== st.savedRevision) return true;
    return this.saving.size > 0;
  }

  /** What's on a beach right now: the source's or the edit sim's if one holds it. */
  async current(id: string): Promise<Sand | null> {
    const src = this.sources.get(id);
    if (src) return src.read();
    const st = this.states.get(id);
    if (!st) return null;
    if (st.sim) return { delta: st.sim.sandDelta(), objects: st.sim.objects.persisted(), cover: st.sim.sandCover() };
    return { delta: st.delta, objects: st.objects, ...(st.cover ? { cover: st.cover } : {}) };
  }

  /** The things on a beach as the store has them (edit sim included), without asking a source. */
  objectsOf(id: string): PlacedObject[] | null {
    const st = this.states.get(id);
    if (!st) return null;
    return st.sim ? st.sim.objects.persisted() : st.objects;
  }

  // ------------------------------------------------------------------ loading
  /**
   * The beach's state: held (and not stale) right away, else fetched once
   * however many ask. Unsaved edits are never replaced. Null when it can't
   * be had (offline, or an unreadable save of yours: never edited as empty).
   */
  load(ref: BeachRef): Promise<BeachState | null> {
    const held = this.states.get(ref.id);
    if (held) {
      held.lastUsed = ++this.clock;
      held.code = ref.code ?? held.code;
      held.owned = ref.owned;
      if (ref.updatedAt !== undefined && ref.updatedAt !== null && held.updatedAt !== null && ref.updatedAt > held.updatedAt) held.stale = true;
      const busy = this.isDirty(ref.id) || this.saving.has(ref.id) || this.sources.has(ref.id);
      if (!held.stale || busy) return Promise.resolve(held);
    }
    return this.fetch(ref);
  }

  /** Fetch it again from the server, unless it has unsaved edits (or `force`: drop them). */
  reload(ref: BeachRef, force = false): Promise<BeachState | null> {
    const held = this.states.get(ref.id);
    if (held && !force && (this.isDirty(ref.id) || this.saving.has(ref.id))) return Promise.resolve(held);
    if (held) held.stale = true;
    return this.fetch(ref, force);
  }

  /** A newer save than the one held exists (the shore said so). */
  markStale(id: string, updatedAt: number | null): void {
    const st = this.states.get(id);
    if (st && updatedAt !== null && (st.updatedAt === null || updatedAt > st.updatedAt)) st.stale = true;
  }

  private fetch(ref: BeachRef, force = false): Promise<BeachState | null> {
    const inflight = this.loading.get(ref.id);
    if (inflight) return inflight;
    const gen = this.generation;
    const reload = this.states.has(ref.id);
    const p = (async () => {
      const needSim = ref.owned && ref.id !== LOCAL_BEACH && !this.sources.has(ref.id);
      let serverSaved: Saved | null;
      let kept: OutdatedSave | null = null;
      try {
        [serverSaved, kept] = await Promise.all([
          this.backend.load(ref, { reload }),
          ref.owned ? this.outdated.get(ref.id).catch(() => null) : Promise.resolve(null),
          needSim ? loadEditSimCtor() : Promise.resolve(null),
        ]);
      } catch {
        return gen === this.generation ? this.states.get(ref.id) ?? null : null;
      }
      if (gen !== this.generation) return null;
      const rows = this.sandRows(ref.id);
      let n = this.grid.nx * this.grids.withSand(rows ?? 0).ny;
      let sand: Sand = { delta: new Float32Array(n), objects: [] };
      // A save this app's older build couldn't send (426) is kept on the
      // device: it holds edits the server never got, so try it before the
      // server's copy — unless the server moved on since it was kept
      // (another device saved, or a restore), when it's no longer the
      // newest work and is dropped. An unreadable kept save falls back to
      // the server's copy instead of an empty beach.
      const keptSaved: Saved | null =
        kept &&
        !(
          (serverSaved !== null && (kept.baseUpdatedAt === null || serverSaved.updatedAt > kept.baseUpdatedAt)) ||
          (serverSaved !== null && serverSaved.epoch !== undefined && kept.epoch !== undefined && serverSaved.epoch !== kept.epoch)
        )
          ? { location: kept.location, nx: kept.nx, ny: kept.ny, bytes: kept.bytes, updatedAt: serverSaved?.updatedAt ?? kept.baseUpdatedAt ?? 0, epoch: kept.epoch, version: serverSaved?.version }
          : null;
      if (kept && !keptSaved) void this.outdated.delete(ref.id);
      const candidates = [...(keptSaved ? [keptSaved] : []), ...(serverSaved ? [serverSaved] : [])];
      /** the save was another depth than the beach's rows now: save it as it is now */
      let refit = false;
      let saved: Saved | null = null;
      let fromKept = false;
      let fromServer = false;
      for (const candidate of candidates) {
        try {
          let d = resampleWidth(fitWorld(await decodeSand(candidate.bytes)), this.grid.nx);
          // as deep as its sand rows (a layout changed since the save), else as saved
          if (rows !== null && d.ny !== this.grids.withSand(rows).ny) {
            d = fitDepth(d, this.grids.withSand(rows).ny);
            refit = true;
          }
          else if (d.ny < this.grid.ny) d = fitDepth(d, this.grid.ny);
          n = d.nx * d.ny;
          sand = { delta: d.delta, objects: d.objects, ...(d.cover ? { cover: d.cover } : {}) };
          saved = candidate;
          fromKept = candidate === keptSaved;
          fromServer = candidate === serverSaved;
          break;
        } catch {
          // an unreadable candidate falls through to the next one
          if (candidate === keptSaved) void this.outdated.delete(ref.id);
          continue;
        }
      }
      if (candidates.length > 0 && !saved) {
        // never make an unreadable save of yours editable as an empty beach
        if (ref.owned) return this.states.get(ref.id) ?? null;
        saved = serverSaved;
      }
      if (gen !== this.generation) return null;
      const held = this.states.get(ref.id);
      // edited while it loaded: what's here wins (the save will say if the server moved on)
      if (held && !force && (this.isDirty(ref.id) || this.saving.has(ref.id))) return held;
      // The server's copy is the bytes this device last saved: nothing new
      // arrived (no catch-up change, no restore, no other device's save),
      // so the beach on this device stays as it is — the worker's sand and
      // its undo history, or an edit sim's. Writing the same sand back
      // would clear the undo history for nothing: an edit made just before
      // the save on the way out (a stamped castle) could no longer be
      // undone and its imprint would stay in the sand (Discord #bugs,
      // miso, 2026-12-05). The version and epoch below still update, and
      // the fetch still happened, so a due catch-up still runs on the read
      // and lands when it changed anything. A refit (a different depth)
      // still writes: the sim's grid has to change.
      const sameAsSaved =
        !!held && !refit && !!saved && !!held.savedBytes && bytesEqual(saved.bytes, held.savedBytes);
      const st: BeachState = held ?? {
        id: ref.id,
        code: ref.code ?? null,
        owned: ref.owned,
        location: null,
        delta: sand.delta,
        objects: [],
        display: new Float32Array(n),
        updatedAt: null,
        fresh: false,
        stale: false,
        revision: 0,
        savedRevision: 0,
        lastUsed: 0,
      };
      st.code = ref.code ?? st.code;
      st.owned = ref.owned;
      st.location = saved?.location || ref.location || st.location;
      st.updatedAt = saved?.updatedAt ?? ref.updatedAt ?? null;
      st.version = saved?.version;
      st.epoch = saved ? saved.epoch : ref.owned ? 0 : undefined;
      st.fresh = !saved;
      st.stale = false;
      // nothing new arrived: unsaved edits stay unsaved, and the undo
      // history (the worker's, or an edit sim's) stays with the sand
      if (!sameAsSaved) st.revision = st.savedRevision;
      st.lastUsed = ++this.clock;
      if (!sameAsSaved) st.history = undefined;
      if (!sameAsSaved) {
        // the bytes just written came from the server: remember them, or
        // the next return reload would rewrite the same sand and clear
        // the undo history again. Only for a beach already held: on a
        // first load there is nothing to refresh, and a restore after it
        // must still reload (its bytes may match, but the event stands).
        // A kept save never refreshes this: the server's copy is not those bytes.
        if (held && fromServer && saved) st.savedBytes = saved.bytes;
        this.applySand(st, sand);
        if (st.sim) st.sim.loadDelta(sand.delta, sand.objects, sand.cover);
      }
      this.states.set(ref.id, st);
      if (held && !sameAsSaved) for (const fn of this.listeners.reloaded) fn(ref.id);
      // a kept save (or a refit) is newer than the server's copy: save it
      if ((refit || fromKept) && ref.owned) this.markDirty(ref.id);
      this.changed(ref.id);
      return st;
    })().finally(() => {
      if (this.loading.get(ref.id) === p) this.loading.delete(ref.id);
    });
    this.loading.set(ref.id, p);
    return p;
  }

  private applySand(st: BeachState, sand: Sand): void {
    st.delta = sand.delta;
    st.cover = sand.cover;
    st.objects = sand.objects;
    this.refreshDisplay(st);
  }

  /** the rest beach under a beach as held here */
  restOf(st: { delta: Float32Array }): Float32Array {
    return this.grids.rest(st.delta.length / this.grid.nx);
  }

  private refreshDisplay(st: BeachState): void {
    const n = st.delta.length;
    const rest = this.restOf(st);
    if (st.sim) {
      if (st.display.length !== n) st.display = new Float32Array(n);
      const sand = st.sim.sand;
      for (let k = 0; k < n; k++) st.display[k] = sand[k] - rest[k];
      return;
    }
    const display = st.delta.slice();
    const g = this.gridOf(st);
    if (st.cover) applyRockCover(display, rest, g.nx, g.ny, g.dx, st.objects, st.cover);
    st.display = display;
  }

  /** Put a beach into the store as given (the sandbox's device beach, a first sign-in's sand). */
  put(ref: BeachRef, sand: Sand, opts: { dirty?: boolean; epoch?: number; updatedAt?: number | null } = {}): BeachState {
    const n = sand.delta.length;
    const st: BeachState = this.states.get(ref.id) ?? {
      id: ref.id,
      code: ref.code ?? null,
      owned: ref.owned,
      location: ref.location ?? null,
      delta: new Float32Array(n),
      objects: [],
      display: new Float32Array(n),
      updatedAt: opts.updatedAt ?? null,
      fresh: false,
      stale: false,
      revision: 0,
      savedRevision: 0,
      lastUsed: 0,
    };
    if (ref.location) st.location = ref.location;
    if (opts.epoch !== undefined) st.epoch = opts.epoch;
    st.lastUsed = ++this.clock;
    if (st.sim) st.sim.loadDelta(sand.delta, sand.objects, sand.cover);
    this.applySand(st, sand);
    this.states.set(ref.id, st);
    if (opts.dirty) this.markDirty(ref.id, 0);
    this.changed(ref.id);
    return st;
  }

  setLocation(id: string, location: string): void {
    const st = this.states.get(id);
    if (st && st.location !== location) {
      st.location = location;
      if (st.owned) this.markDirty(id, 1500);
    }
  }

  // ------------------------------------------------------------------ a simulation holds it
  /**
   * Hand a beach to a simulation (the wave worker): its sand and its undo
   * history leave the store (an edit sim's too), and saves read the source.
   */
  checkout(id: string, source: SandSource): (Sand & { history?: UndoHistory }) | null {
    const st = this.states.get(id);
    if (!st) return null;
    st.lastUsed = ++this.clock;
    let out: Sand & { history?: UndoHistory };
    if (st.sim) {
      out = { delta: st.sim.sandDelta(), objects: st.sim.objects.persisted(), cover: st.sim.sandCover(), history: st.sim.undo.take() };
      st.sim = undefined;
    } else {
      out = { delta: st.delta.slice(), objects: st.objects.map((o) => ({ ...o })), ...(st.cover ? { cover: st.cover.slice() } : {}), ...(st.history ? { history: st.history } : {}) };
    }
    st.history = undefined;
    this.sources.set(id, source);
    return out;
  }

  /** The simulation gives the beach back (with its history); the store holds it again. */
  checkin(id: string, sand: Sand & { history?: UndoHistory }): void {
    this.sources.delete(id);
    const st = this.states.get(id);
    if (!st) return;
    if (st.owned && id !== LOCAL_BEACH) void loadEditSimCtor().catch(() => {});
    this.applySand(st, sand);
    st.history = sand.history;
    this.changed(id);
  }

  /** A simulation's newest sand (for drawing it as a snapshot later), without giving it back. */
  absorb(id: string, sand: Sand): void {
    const st = this.states.get(id);
    if (!st) return;
    this.applySand(st, sand);
  }

  // ------------------------------------------------------------------ editing on the main thread
  /** The beach's edit simulation (made on first use): yours, loaded, and not held by a source. */
  editSim(id: string): BeachSim | null {
    const st = this.states.get(id);
    if (!st || !st.owned || this.sources.has(id)) return null;
    st.lastUsed = ++this.clock;
    if (!st.sim) {
      if (!editSimCtor) {
        void loadEditSimCtor().catch(() => {});
        return null;
      }
      const sim = new editSimCtor(this.gridOf(st), this.seed, { waves: false, tide: false, erosion: false, healing: false, seep: false });
      sim.loadDelta(st.delta, st.objects, st.cover, st.history);
      st.history = undefined;
      st.sim = sim;
    }
    return st.sim;
  }

  /** An edit sim changed the beach: refresh what's drawn (and save soon, with `save`). */
  edited(id: string, save = true, delayMs: number = BEACH_STORE.saveDelayMs): void {
    const st = this.states.get(id);
    if (!st?.sim) return;
    st.objects = st.sim.objects.persisted();
    this.refreshDisplay(st);
    if (save) this.markDirty(id, delayMs);
    this.changed(id);
  }

  undoCount(id: string): { undo: number; redo: number } {
    const st = this.states.get(id);
    if (st?.sim) return { undo: st.sim.undo.undoCount, redo: st.sim.undo.redoCount };
    return { undo: st?.history?.undos.length ?? 0, redo: st?.history?.redos.length ?? 0 };
  }

  // ------------------------------------------------------------------ saving
  /** Something changed on a beach of yours: save it a little after the last change. */
  markDirty(id: string, delayMs: number = BEACH_STORE.saveDelayMs): void {
    const st = this.states.get(id);
    if (!st || !st.owned || this.fenced || !this.canSave()) return;
    st.revision++;
    const t = this.timers.get(id);
    if (t !== undefined) clearTimeout(t);
    this.timers.set(id, setTimeout(() => void this.flush(id), delayMs));
  }

  /** Save one beach now if it has changes (waits for a save already running, then saves again). */
  async flush(id: string, keepalive = false): Promise<void> {
    const t = this.timers.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      this.timers.delete(id);
    }
    const gen = this.generation;
    while (gen === this.generation && this.saving.has(id)) await this.saving.get(id);
    if (gen !== this.generation || !this.isDirty(id) || this.fenced || !this.canSave()) return;
    const p = this.save(id, keepalive).finally(() => {
      if (this.saving.get(id) === p) this.saving.delete(id);
    });
    this.saving.set(id, p);
    await p;
  }

  /** Save every beach with changes. */
  async flushAll(keepalive = false): Promise<void> {
    const ids = [...this.states.keys()].filter((id) => this.isDirty(id) || this.saving.has(id));
    await Promise.all(ids.map((id) => this.flush(id, keepalive)));
  }

  private async save(id: string, keepalive: boolean): Promise<void> {
    const st = this.states.get(id);
    if (!st) return;
    const gen = this.generation;
    const revision = st.revision;
    this.set('saving');
    // the save as encoded, so a refusal (426) can keep it on the device
    let pending: { bytes: Uint8Array; ny: number } | null = null;
    try {
      const sand = await this.current(id);
      if (!sand || gen !== this.generation) return;
      const ny = sand.delta.length / this.grid.nx;
      const bytes = await encodeSand(sand.delta, this.grid.nx, ny, sand.objects, sand.cover);
      if (gen !== this.generation) return;
      pending = { bytes, ny };
      const items = countItems(sand.objects);
      const ref: BeachRef = { id, code: st.code, owned: true, location: st.location };
      const r = await this.backend.save(ref, bytes, {
        location: st.location || 'santa-monica',
        nx: this.grid.nx,
        ny,
        keepalive,
        items,
        epoch: st.epoch,
      });
      if (gen !== this.generation) return;
      this.shortRetry.delete(id);
      // the server has it now: nothing kept is owed anymore
      void this.outdated.delete(id);
      st.savedRevision = Math.max(st.savedRevision, revision);
      st.updatedAt = r.updatedAt;
      // the save bumped the server's version (never its epoch: the epoch
      // only moves on a catch-up, a restore or a clear — server/src/app.ts):
      // record them, or the next heartbeat sees a "newer" epoch and
      // reloads the beach — a reload writes the sand back without its undo
      // history, so an edit made just before the save (a stamped castle)
      // can no longer be undone and its imprint stays in the sand
      if (r.version !== undefined) st.version = r.version;
      if (r.epoch !== undefined) st.epoch = r.epoch;
      // the server holds these bytes now: a reload that fetches the same
      // bytes has nothing new, so it must not write the sand back
      if (pending) st.savedBytes = pending.bytes;
      st.fresh = false;
      this.savedAt = r.updatedAt;
      // what was saved is what's held now, unless a sim still holds it
      if (st.revision === revision && !st.sim && !this.sources.has(id)) this.applySand(st, sand);
      for (const fn of this.listeners.saved) fn(id, { ...r, items });
      if (r.largeEdit && r.largeEditCheckpoint === false) for (const fn of this.listeners.largeEditUnprotected) fn(id);
      const dropped = objectsToSave(sand.objects).dropped;
      if (dropped !== this.dropped) {
        this.dropped = dropped;
        for (const fn of this.listeners.dropped) fn(dropped);
      }
      this.set('saved');
    } catch (e) {
      if (gen !== this.generation) return;
      const status = statusOf(e);
      const message = (e as Error | null)?.message;
      if (status === 409 && (message === 'fenced' || message === 'lease')) {
        this.enterFenced(id);
        return;
      }
      if (status === 409 && message === 'short' && !this.shortRetry.has(id)) {
        // more of something than the bag holds. Usually a thing moved across
        // a seam whose new beach saved before the one it left: save the
        // others, then try once more
        this.shortRetry.add(id);
        this.set('idle');
        setTimeout(() => void this.retryShort(id, gen), 0);
        return;
      }
      if (status === 409 && message === 'short') {
        // still over the bag: the server's copy stands
        this.shortRetry.delete(id);
        st.savedRevision = st.revision;
        this.set('idle');
        for (const fn of this.listeners.problem) fn(id, 'short');
        void this.reload({ id, code: st.code, owned: st.owned }, true);
        return;
      }
      if (status === 409) {
        // a checkpoint was restored onto this beach since it loaded here:
        // don't save the old sand over it; load the restored beach instead
        st.savedRevision = st.revision;
        this.set('idle');
        for (const fn of this.listeners.problem) fn(id, 'restored');
        void this.reload({ id, code: st.code, owned: st.owned }, true);
        return;
      }
      if (status === 426) {
        // the server won't take this build's saves: keep the refused save
        // on the device, so the reload the app now offers doesn't lose
        // what's unsaved. Awaited, so a reload straight after this save
        // still finds it kept; a kept save that can't be written just
        // means the reload loses the edits, as before.
        if (pending) {
          try {
            await this.outdated.set({
              beachId: id,
              bytes: pending.bytes,
              location: st.location || 'santa-monica',
              nx: this.grid.nx,
              ny: pending.ny,
              epoch: st.epoch,
              baseUpdatedAt: st.updatedAt,
              stashedAt: Date.now(),
            });
          } catch {
            // keeping it is best effort
          }
        }
        this.set('outdated');
        for (const fn of this.listeners.problem) fn(id, 'outdated');
        return;
      }
      if (status === 413) {
        this.set('tooBig');
        for (const fn of this.listeners.problem) fn(id, 'tooBig');
        return;
      }
      this.set('offline');
      this.timers.set(id, setTimeout(() => void this.flush(id), BEACH_STORE.retryMs));
    }
  }

  private async retryShort(id: string, gen: number): Promise<void> {
    const others = [...this.states.keys()].filter((o) => o !== id && (this.isDirty(o) || this.saving.has(o)));
    await Promise.all(others.map((o) => this.flush(o)));
    if (gen !== this.generation) return;
    await this.flush(id);
  }

  /** Another instance took over editing: nothing here saves until it takes over again. */
  enterFenced(id?: string): void {
    if (this.fenced) return;
    this.fenced = true;
    for (const [k, t] of this.timers) {
      clearTimeout(t);
      this.timers.delete(k);
    }
    for (const st of this.states.values()) st.savedRevision = st.revision;
    this.set('fenced');
    for (const fn of this.listeners.problem) fn(id ?? '', 'fenced');
  }

  /** Nothing waiting to save: say saved (a beach just came in from the server as it is there). */
  settle(): void {
    if (!this.fenced && !this.hasPendingSaves() && (this.state === 'idle' || this.state === 'saved')) this.set('saved');
  }

  /** Editing is back here: saves run again. */
  unfence(): void {
    if (!this.fenced) return;
    this.fenced = false;
    this.set('idle');
  }

  // ------------------------------------------------------------------ memory
  /** The beaches in view now: never let go. */
  retain(ids: Iterable<string>): void {
    this.retained = new Set(ids);
  }

  /**
   * Keep at most `capacity` beaches: let go of the least recently used that
   * aren't in view, held by a simulation, changed, saving or loading.
   */
  gc(): string[] {
    const dropped: string[] = [];
    if (this.states.size <= this.capacity) return dropped;
    const candidates = [...this.states.values()]
      .filter((st) => !this.retained.has(st.id) && !this.sources.has(st.id) && !this.isDirty(st.id) && !this.saving.has(st.id) && !this.loading.has(st.id) && !this.timers.has(st.id))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const st of candidates) {
      if (this.states.size <= this.capacity) break;
      this.states.delete(st.id);
      dropped.push(st.id);
    }
    return dropped;
  }

  /** Someone else signed in (or nobody): forget everything held for the last person. */
  reset(): void {
    this.generation++;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.states.clear();
    this.loading.clear();
    this.saving.clear();
    this.sources.clear();
    this.retained.clear();
    this.fenced = false;
    this.savedAt = 0;
    this.dropped = 0;
    this.set('idle');
  }

  /** Forget one beach (it was deleted). */
  forget(id: string): void {
    const t = this.timers.get(id);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(id);
    this.sources.delete(id);
    this.states.delete(id);
  }
}
