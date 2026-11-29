// The edit sim's chunk: a dropped fetch must not poison the session — the
// load retries on the next use, and the warm-up callers swallow the failure
// instead of reporting an unhandled rejection (same bug class as the
// sections chunk, PR #222). The mock stands in for a dropped fetch by
// failing the constructor lookup once: the load itself is what is retried,
// whatever made it fail.
import { describe, expect, it, vi } from 'vitest';
import { GRID_TIERS } from '../src/config';
import { BeachStore, type BeachRef, type StoreBackend } from '../src/net/beachStore';
import { buildRestProfile } from '../src/sim/profile';

const state = vi.hoisted(() => ({ accesses: 0 }));

vi.mock('../src/sim/beachSim', () => ({
  get BeachSim() {
    state.accesses++;
    if (state.accesses === 1) throw new Error('chunk failed');
    return class FakeSim {
      loadDelta() {}
    };
  },
}));

const grid = GRID_TIERS.low;
const rest = buildRestProfile(grid, 1);
const n = grid.nx * grid.ny;
const mine = (id: string): BeachRef => ({ id, code: id.toUpperCase(), owned: true });

const backend: StoreBackend = {
  async load() {
    return null;
  },
  async save() {
    return { updatedAt: Date.now() };
  },
};

describe('BeachStore edit sim after a failed chunk load', () => {
  it('the warm-up fails quietly, and the next edit loads the sim', async () => {
    const store = new BeachStore(grid, rest, backend);
    store.put(mine('a'), { delta: new Float32Array(n), objects: [] });
    // first use: the chunk fails — editSim returns null, no unhandled
    // rejection, and the failed load is forgotten
    expect(store.editSim('a')).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    // second use: the warm-up retries the load (still null this call —
    // the load is fire-and-forget)
    expect(store.editSim('a')).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    // third use: the retried load has landed, so the sim is made
    expect(store.editSim('a')).not.toBeNull();
  });
});
