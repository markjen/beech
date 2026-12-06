import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Account } from '../src/net/account';
import { BeachStore } from '../src/net/beachStore';
import { BeachSync } from '../src/net/beachSync';
import { beachBackend } from '../src/net/storeBackends';
import { BeachSim } from '../src/sim/beachSim';
import { buildRestProfile } from '../src/sim/profile';
import { keepCastleDesign } from '../src/world/castleDesign';

// A stamped castle, saved, then undone: the undo must take the whole
// castle back. The save bumps the server's epoch; the client records the
// epoch its own save got, so the next heartbeat does not mistake its own
// save for the beach moving on and reload the beach — a reload writes the
// sand into the worker without its undo history, and the castle's imprint
// stays in the sand (Discord #bugs, miso, 2026-12-05).

const timers = {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
};
vi.stubGlobal('window', timers);

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Handler = (url: string, init: RequestInit) => Response;
let handler: Handler = () => jsonRes(404, { error: 'no handler' });
let calls: { method: string; url: string }[] = [];
vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
  calls.push({ method: init.method ?? 'GET', url });
  return handler(url, init);
});

const grid = { nx: 16, ny: 16, dx: 2 };
const rest = buildRestProfile(grid, 1);
const quiet = { waves: false, erosion: false, healing: false, seep: false };
const SAND = '/api/beaches/mine/b1/sand';
const HERE = '/api/beaches/mine/b1/here';

const setup = async () => {
  const account = new Account();
  account.user = { id: 'u1', name: 'Ana' };
  const store = new BeachStore(grid, rest, beachBackend(account, { saveLocal: false }));
  store.canSave = () => !!account.user;
  const sim = new BeachSim(grid, 1, quiet);
  const host = {
    read: async (history = false) => ({
      delta: sim.sandDelta(),
      objects: sim.objects.persisted(),
      ...(history ? { history: sim.undo.take() } : {}),
    }),
    write: (sand: { delta: Float32Array; objects: []; cover?: Float32Array; history?: never }) => {
      sim.loadDelta(sand.delta, sand.objects, sand.cover, sand.history);
    },
  };
  const sync = new BeachSync(account, store, host);
  const prev = handler;
  handler = (url, init) => (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET' ? jsonRes(404, { error: 'no saved beach yet' }) : prev(url, init));
  await sync.bind({ id: 'b1', code: 'B1', owned: true });
  handler = prev;
  return { account, store, sync, sim };
};

beforeEach(() => {
  calls = [];
  handler = () => jsonRes(404, { error: 'no handler' });
});

describe('a stamped castle survives its own save', () => {
  it('your own save does not reload the beach and wipe the castle undo', async () => {
    const { store, sync, sim } = await setup();
    // stamp a castle, as the worker does on 'castle-design'
    const before = sim.sand.slice();
    sim.moldCastleDesign(16, 21, keepCastleDesign());
    expect(sim.undo.undoCount).toBe(1);
    expect(sim.sand).not.toEqual(before);

    // the server bumps the epoch on save and returns the new one
    let savedBytes: Uint8Array | null = null;
    handler = (url, init) => {
      if (url.endsWith(SAND) && init.method === 'PUT') {
        savedBytes = init.body as Uint8Array;
        return jsonRes(200, { version: 2, updatedAt: 123, epoch: 1 });
      }
      if (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET') {
        if (!savedBytes) return jsonRes(404, { error: 'no saved beach yet' });
        return new Response(savedBytes as unknown as BodyInit, {
          status: 200,
          headers: {
            'X-Beach-Location': 'santa-monica',
            'X-Beach-Nx': '16',
            'X-Beach-Ny': '16',
            'X-Beach-Updated': '123',
            'X-Beach-Epoch': '1',
          },
        });
      }
      if (url.endsWith(HERE)) return jsonRes(200, { epoch: 1, watched: false });
      return jsonRes(404, { error: 'no handler' });
    };
    sync.markDirty(1e9);
    await sync.flush();
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith(SAND))).toBe(true);
    // the save's epoch is the beach's epoch now
    expect(store.peek('b1')?.epoch).toBe(1);

    // the next heartbeat sees the same epoch: no reload, undo survives
    const getsBefore = calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length;
    await (sync as unknown as { beat(): Promise<void> }).beat();
    expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length).toBe(getsBefore);
    expect(sim.undo.undoCount).toBe(1);
    expect(sim.undoStroke(false)).toBe(true);
    for (let k = 0; k < sim.n; k++) expect(sim.sand[k]).toBeCloseTo(before[k], 6);
  });

  it('a genuinely newer epoch still reloads the beach', async () => {
    const { store, sync, sim } = await setup();
    let savedBytes: Uint8Array | null = null;
    handler = (url, init) => {
      if (url.endsWith(SAND) && init.method === 'PUT') {
        savedBytes = init.body as Uint8Array;
        return jsonRes(200, { version: 2, updatedAt: 123, epoch: 1 });
      }
      if (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET') {
        if (!savedBytes) return jsonRes(404, { error: 'no saved beach yet' });
        return new Response(savedBytes as unknown as BodyInit, {
          status: 200,
          headers: {
            'X-Beach-Location': 'santa-monica',
            'X-Beach-Nx': '16',
            'X-Beach-Ny': '16',
            'X-Beach-Updated': '123',
            'X-Beach-Epoch': '1',
          },
        });
      }
      // the beach moved on elsewhere (a restore, a catch-up): epoch 2
      if (url.endsWith(HERE)) return jsonRes(200, { epoch: 2, watched: false });
      return jsonRes(404, { error: 'no handler' });
    };
    sync.markDirty(1e9);
    await sync.flush();
    expect(store.peek('b1')?.epoch).toBe(1);
    const getsBefore = calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length;
    await (sync as unknown as { beat(): Promise<void> }).beat();
    // a newer epoch than the save's still reloads: the restore/catch-up path is intact
    expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length).toBeGreaterThan(getsBefore);
    expect(sim.undo.undoCount).toBe(0);
  });
});
