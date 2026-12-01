import { describe, expect, it } from 'vitest';
import { BEACH_STORE, GRID_TIERS } from '../src/config';
import { BeachStore, type BeachRef, type Saved, type StoreBackend } from '../src/net/beachStore';
import type { OutdatedSave, OutdatedSaveStore } from '../src/net/outdatedSaves';
import { buildRestProfile } from '../src/sim/profile';
import { decodeSand, encodeSand } from '../src/sim/sandCodec';

const grid = GRID_TIERS.low;
const rest = buildRestProfile(grid, 1);
const n = grid.nx * grid.ny;

/** A backend over an in-memory server; `fail` makes the next save throw with that status. */
function fakeBackend() {
  const server = new Map<string, Saved>();
  let fail: { status: number } | null = null;
  const backend: StoreBackend = {
    async load(ref: BeachRef) {
      return server.get(ref.id) ?? null;
    },
    async save(ref, bytes, opts) {
      if (fail) {
        const f = fail;
        fail = null;
        throw Object.assign(new Error('refused'), { status: f.status });
      }
      const updatedAt = Date.now();
      server.set(ref.id, { location: opts.location, nx: opts.nx, ny: opts.ny, bytes, updatedAt, epoch: opts.epoch });
      return { updatedAt };
    },
  };
  return { backend, server, failNext: (status: number) => (fail = { status }) };
}

/** An OutdatedSaveStore over a Map (the real one is IndexedDB, which node tests don't have). */
function memoryOutdatedStore() {
  const map = new Map<string, OutdatedSave>();
  const store: OutdatedSaveStore = {
    get: async (id) => map.get(id) ?? null,
    set: async (s) => {
      map.set(s.beachId, s);
    },
    delete: async (id) => {
      map.delete(id);
    },
  };
  return { map, store };
}

async function seed(server: Map<string, Saved>, id: string, height: number, updatedAt = 100, epoch = 2) {
  const delta = new Float32Array(n).fill(height);
  server.set(id, { location: 'bondi', nx: grid.nx, ny: grid.ny, bytes: await encodeSand(delta, grid.nx, grid.ny, []), updatedAt, epoch });
}

const mine = (id: string): BeachRef => ({ id, code: id.toUpperCase(), owned: true });

/** Pile some sand, so the beach is dirty with edits the server never got. */
async function pile(store: BeachStore, id: string) {
  const sim = store.editSim(id)!;
  sim.beginStroke(16, 10, 1, 'pile');
  // two ticks: one tick at the softened dig rate (2026-12-01) piles less
  // than the 0.01 m the assertions below look for
  sim.stepEdit(1 / 30);
  sim.stepEdit(1 / 30);
  sim.endStroke();
  store.edited(id);
}

describe('outdated saves (426)', () => {
  it('a refused save is kept, and the next load restores it and saves it again', async () => {
    const f = fakeBackend();
    await seed(f.server, 'a', 0);
    const kept = memoryOutdatedStore();
    const old = new BeachStore(grid, rest, f.backend, 1, BEACH_STORE.capacity, kept.store);
    let problem = '';
    old.onProblem((_id, p) => (problem = p));
    await old.load(mine('a'));
    await pile(old, 'a');
    f.failNext(426);
    await old.flush('a');
    expect(problem).toBe('outdated');
    expect(old.isDirty('a')).toBe(true);
    const stashed = kept.map.get('a');
    expect(stashed?.beachId).toBe('a');
    expect(stashed?.baseUpdatedAt).toBe(100);
    expect(stashed?.epoch).toBe(2);

    // the reloaded app: a new store, same server, same kept save
    const next = new BeachStore(grid, rest, f.backend, 1, BEACH_STORE.capacity, kept.store);
    const st = await next.load(mine('a'));
    expect(st!.delta.some((v) => v > 0.01)).toBe(true);
    expect(next.isDirty('a')).toBe(true);
    await next.flush('a');
    expect(next.isDirty('a')).toBe(false);
    expect(kept.map.size).toBe(0);
    const saved = await decodeSand(f.server.get('a')!.bytes);
    expect(saved.delta.some((v) => v > 0.01)).toBe(true);
  });

  it('a kept save is dropped when the server moved on since (another save, or a restore)', async () => {
    const f = fakeBackend();
    await seed(f.server, 'a', 0, 100, 2);
    await seed(f.server, 'b', 0, 100, 2);
    const kept = memoryOutdatedStore();
    const old = new BeachStore(grid, rest, f.backend, 1, BEACH_STORE.capacity, kept.store);
    for (const id of ['a', 'b', 'c']) {
      await old.load(mine(id));
      await pile(old, id);
      f.failNext(426);
      await old.flush(id);
    }
    expect(kept.map.size).toBe(3);
    expect(kept.map.get('c')?.baseUpdatedAt).toBeNull();
    // another device saved 'a' since; 'b' was restored (same time, new epoch);
    // 'c' was brand new (no server save) and another device saved to it first
    await seed(f.server, 'a', 0.5, 200, 2);
    await seed(f.server, 'b', 0.5, 100, 3);
    await seed(f.server, 'c', 0.5, 100, 0);
    const next = new BeachStore(grid, rest, f.backend, 1, BEACH_STORE.capacity, kept.store);
    const a = await next.load(mine('a'));
    const b = await next.load(mine('b'));
    const c = await next.load(mine('c'));
    expect(a!.delta[0]).toBeCloseTo(0.5, 3);
    expect(b!.delta[0]).toBeCloseTo(0.5, 3);
    expect(c!.delta[0]).toBeCloseTo(0.5, 3);
    expect(next.isDirty('a')).toBe(false);
    expect(next.isDirty('b')).toBe(false);
    expect(next.isDirty('c')).toBe(false);
    expect(kept.map.size).toBe(0);
  });

  it('an unreadable kept save falls back to the server copy', async () => {
    const f = fakeBackend();
    await seed(f.server, 'a', 0.3);
    const kept = memoryOutdatedStore();
    kept.map.set('a', {
      beachId: 'a',
      bytes: new Uint8Array([1, 2, 3]),
      location: 'bondi',
      nx: grid.nx,
      ny: grid.ny,
      epoch: 2,
      baseUpdatedAt: 100,
      stashedAt: Date.now(),
    });
    const store = new BeachStore(grid, rest, f.backend, 1, BEACH_STORE.capacity, kept.store);
    const st = await store.load(mine('a'));
    expect(st!.delta[0]).toBeCloseTo(0.3, 3);
    expect(store.isDirty('a')).toBe(false);
    expect(kept.map.size).toBe(0);
  });
});
