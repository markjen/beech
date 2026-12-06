import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Account } from '../src/net/account';
import { BeachStore } from '../src/net/beachStore';
import { BeachSync } from '../src/net/beachSync';
import { beachBackend } from '../src/net/storeBackends';
import { BeachSim } from '../src/sim/beachSim';
import { buildRestProfile } from '../src/sim/profile';
import { encodeSand } from '../src/sim/sandCodec';
import { keepCastleDesign } from '../src/world/castleDesign';

// A stamped castle, saved, then undone — after the app went to the
// background and came back: the undo must take the whole castle back.
//
// The server's save bumps the version only, never the epoch
// (server/src/app.ts: the UPDATE is `version = version + 1`); a save
// returns the epoch it found. So the epoch cannot move on a plain save,
// and the heartbeat cannot mistake your own save for the beach moving
// on. What wipes the castle's undo is the return from the background:
// coming back after more than CATCHUP.minGapMin (10 min) reloads the
// bound beach unconditionally (src/net/beachSync.ts), and the reload
// writes the sand back into the worker without its undo history — even
// when the server's sand is exactly what this device saved (no
// catch-up change, no restore). The fix is in the store: a reload whose
// bytes are the bytes this device last saved has nothing new, so it
// leaves the worker (and its undo history) alone — the fetch still
// happens, so a due catch-up still runs and lands when it changed
// anything (Discord #bugs, miso, 2026-12-05).

const timers = {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
};
vi.stubGlobal('window', timers);

// BeachSync listens for visibilitychange on document (node has none), so
// the test stands in a fake one and drives it by hand.
type Listener = () => void;
const listeners: Record<string, Listener[]> = {};
const fakeDocument = {
  hidden: false,
  addEventListener: (type: string, fn: Listener) => {
    (listeners[type] ??= []).push(fn);
  },
  removeEventListener: () => {},
};
vi.stubGlobal('document', fakeDocument);

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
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
const MIN = 60000;

const setup = async () => {
  const account = new Account();
  account.user = { id: 'u1', name: 'Ana' };
  const store = new BeachStore(grid, rest, beachBackend(account, { saveLocal: false }));
  store.canSave = () => !!account.user;
  const sim = new BeachSim(grid, 1, quiet);
  let writes = 0;
  const host = {
    read: async (history = false) => ({
      delta: sim.sandDelta(),
      objects: sim.objects.persisted(),
      ...(history ? { history: sim.undo.take() } : {}),
    }),
    write: (sand: { delta: Float32Array; objects: []; cover?: Float32Array; history?: never }) => {
      writes++;
      sim.loadDelta(sand.delta, sand.objects, sand.cover, sand.history);
    },
  };
  const sync = new BeachSync(account, store, host);
  const prev = handler;
  handler = (url, init) => (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET' ? jsonRes(404, { error: 'no saved beach yet' }) : prev(url, init));
  await sync.bind({ id: 'b1', code: 'B1', owned: true });
  handler = prev;
  return { account, store, sync, sim, writes: () => writes };
};

beforeEach(() => {
  calls = [];
  handler = () => jsonRes(404, { error: 'no handler' });
  fakeDocument.hidden = false;
  for (const k of Object.keys(listeners)) delete listeners[k];
});

// the visibility handler reads Date.now; the mock only covers the
// synchronous dispatch, so the async reload runs on the real clock
const at = (ms: number, fn: () => void) => {
  const spy = vi.spyOn(Date, 'now').mockReturnValue(ms);
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
};
const emitVisibility = () => {
  for (const fn of listeners.visibilitychange ?? []) fn();
};
const hide = (ms: number) => {
  fakeDocument.hidden = true;
  at(ms, emitVisibility);
};
const show = (ms: number) => {
  fakeDocument.hidden = false;
  at(ms, emitVisibility);
};
const settle = async (ms = 50) => new Promise((r) => setTimeout(r, ms));

const stamp = (sim: BeachSim) => {
  const before = sim.sand.slice();
  sim.moldCastleDesign(16, 21, keepCastleDesign());
  expect(sim.undo.undoCount).toBe(1);
  expect(sim.sand).not.toEqual(before);
  return before;
};

// the server's save, as it really behaves: version up, epoch unchanged
const saving = (savedBytes: { current: Uint8Array | null }) => (url: string, init: RequestInit) => {
  if (url.endsWith(SAND) && init.method === 'PUT') {
    savedBytes.current = init.body as Uint8Array;
    return jsonRes(200, { version: 2, updatedAt: 123, epoch: 0 });
  }
  if (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET') {
    if (!savedBytes.current) return jsonRes(404, { error: 'no saved beach yet' });
    return new Response(savedBytes.current as unknown as BodyInit, {
      status: 200,
      headers: {
        'X-Beach-Location': 'santa-monica',
        'X-Beach-Nx': '16',
        'X-Beach-Ny': '16',
        'X-Beach-Updated': '123',
        'X-Beach-Version': '2',
        'X-Beach-Epoch': '0',
      },
    });
  }
  if (url.endsWith(HERE)) return jsonRes(200, { epoch: 0, watched: false });
  return jsonRes(404, { error: 'no handler' });
};

describe('a stamped castle survives its own save', () => {
  it('coming back after a while does not reload the beach or wipe the castle undo', async () => {
    const { store, sync, sim, writes } = await setup();
    const before = stamp(sim);
    const savedBytes: { current: Uint8Array | null } = { current: null };
    handler = saving(savedBytes);
    sync.markDirty(1e9);
    await sync.flush();
    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith(SAND))).toBe(true);
    // the save bumped the version, not the epoch
    expect(store.peek('b1')?.version).toBe(2);
    expect(store.peek('b1')?.epoch).toBe(0);

    // away for 11 minutes: the app saves on the way out (already saved),
    // and coming back reloads the beach — the fetch still happens, so a
    // due catch-up would land, but the server's sand is what was saved,
    // so the worker is left alone and the undo survives
    const getsBefore = calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length;
    const writesBefore = writes();
    hide(1_000_000);
    show(1_000_000 + 11 * MIN);
    await settle();
    expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length).toBe(getsBefore + 1);
    expect(writes()).toBe(writesBefore);
    expect(sim.undo.undoCount).toBe(1);
    expect(sim.undoStroke(false)).toBe(true);
    for (let k = 0; k < sim.n; k++) expect(sim.sand[k]).toBeCloseTo(before[k], 6);
  });

  it('a short absence does not reload either', async () => {
    const { store, sync, sim, writes } = await setup();
    stamp(sim);
    const savedBytes: { current: Uint8Array | null } = { current: null };
    handler = saving(savedBytes);
    sync.markDirty(1e9);
    await sync.flush();
    expect(store.peek('b1')?.epoch).toBe(0);

    const getsBefore = calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length;
    const writesBefore = writes();
    hide(1_000_000);
    show(1_000_000 + 5 * MIN);
    await settle();
    // under the gap: no reload, just the heartbeat — the epoch is unchanged
    expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length).toBe(getsBefore);
    expect(writes()).toBe(writesBefore);
    expect(sim.undo.undoCount).toBe(1);
  });

  it('a genuinely changed beach still reloads on return', async () => {
    const { store, sync, sim, writes } = await setup();
    stamp(sim);
    const savedBytes: { current: Uint8Array | null } = { current: null };
    const flat = await encodeSand(new Float32Array(16 * 16), 16, 16, []);
    handler = (url, init) => {
      if (url.endsWith(SAND) && init.method === 'PUT') {
        savedBytes.current = init.body as Uint8Array;
        return jsonRes(200, { version: 2, updatedAt: 123, epoch: 0 });
      }
      if (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET') {
        if (!savedBytes.current) return jsonRes(404, { error: 'no saved beach yet' });
        // the sea worked while away (a catch-up): new sand, new version, new epoch
        return new Response(flat as unknown as BodyInit, {
          status: 200,
          headers: {
            'X-Beach-Location': 'santa-monica',
            'X-Beach-Nx': '16',
            'X-Beach-Ny': '16',
            'X-Beach-Updated': '123',
            'X-Beach-Version': '3',
            'X-Beach-Epoch': '1',
          },
        });
      }
      if (url.endsWith(HERE)) return jsonRes(200, { epoch: 1, watched: false });
      return jsonRes(404, { error: 'no handler' });
    };
    sync.markDirty(1e9);
    await sync.flush();
    expect(store.peek('b1')?.epoch).toBe(0);

    const writesBefore = writes();
    hide(1_000_000);
    show(1_000_000 + 11 * MIN);
    await settle();
    // the server's sand moved on: the reload writes it, and the undo goes with it
    expect(writes()).toBeGreaterThan(writesBefore);
    expect(sim.undo.undoCount).toBe(0);
    expect(store.peek('b1')?.epoch).toBe(1);
  });

  it('a genuine reload refreshes what counts as saved, so the next return does not wipe an unsaved edit', async () => {
    const { store, sync, sim, writes } = await setup();
    stamp(sim);
    const savedBytes: { current: Uint8Array | null } = { current: null };
    const flat = await encodeSand(new Float32Array(16 * 16), 16, 16, []);
    handler = (url, init) => {
      if (url.endsWith(SAND) && init.method === 'PUT') {
        savedBytes.current = init.body as Uint8Array;
        return jsonRes(200, { version: 2, updatedAt: 123, epoch: 0 });
      }
      if (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET') {
        // the sea worked while away (a catch-up): flat sand, new version, new epoch
        return new Response(flat as unknown as BodyInit, {
          status: 200,
          headers: {
            'X-Beach-Location': 'santa-monica',
            'X-Beach-Nx': '16',
            'X-Beach-Ny': '16',
            'X-Beach-Updated': '123',
            'X-Beach-Version': '3',
            'X-Beach-Epoch': '1',
          },
        });
      }
      if (url.endsWith(HERE)) return jsonRes(200, { epoch: 1, watched: false });
      return jsonRes(404, { error: 'no handler' });
    };
    sync.markDirty(1e9);
    await sync.flush();
    expect(store.peek('b1')?.epoch).toBe(0);

    // away for 11 minutes: the server's sand moved on, so the return
    // reloads for real — the flat sand lands and the castle undo goes
    hide(1_000_000);
    show(1_000_000 + 11 * MIN);
    await settle();
    expect(sim.undo.undoCount).toBe(0);
    expect(store.peek('b1')?.epoch).toBe(1);

    // a new castle, stamped after that reload and never saved (the save
    // on the way out never made it): the next return fetches the same
    // flat sand the reload already landed, so it must not write the sand
    // back and wipe this castle's undo
    const before = stamp(sim);
    const putsBefore = calls.filter((c) => c.method === 'PUT' && c.url.endsWith(SAND)).length;
    const writesBefore = writes();
    hide(2_000_000);
    show(2_000_000 + 11 * MIN);
    await settle();
    expect(calls.filter((c) => c.method === 'PUT' && c.url.endsWith(SAND)).length).toBe(putsBefore);
    expect(writes()).toBe(writesBefore);
    expect(sim.undo.undoCount).toBe(1);
    expect(sim.undoStroke(false)).toBe(true);
    for (let k = 0; k < sim.n; k++) expect(sim.sand[k]).toBeCloseTo(before[k], 6);
  });

  it('a genuinely newer epoch still reloads the beach on heartbeat', async () => {
    const { store, sync, sim } = await setup();
    stamp(sim);
    const savedBytes: { current: Uint8Array | null } = { current: null };
    const flat = await encodeSand(new Float32Array(16 * 16), 16, 16, []);
    handler = (url, init) => {
      if (url.endsWith(SAND) && init.method === 'PUT') {
        savedBytes.current = init.body as Uint8Array;
        return jsonRes(200, { version: 2, updatedAt: 123, epoch: 0 });
      }
      if (url.endsWith(SAND) && (init.method ?? 'GET') === 'GET') {
        if (!savedBytes.current) return jsonRes(404, { error: 'no saved beach yet' });
        // the beach moved on elsewhere (a restore): new sand, epoch 2
        return new Response(flat as unknown as BodyInit, {
          status: 200,
          headers: {
            'X-Beach-Location': 'santa-monica',
            'X-Beach-Nx': '16',
            'X-Beach-Ny': '16',
            'X-Beach-Updated': '123',
            'X-Beach-Version': '3',
            'X-Beach-Epoch': '2',
          },
        });
      }
      // the beach moved on elsewhere (a restore, a catch-up): epoch 2
      if (url.endsWith(HERE)) return jsonRes(200, { epoch: 2, watched: false });
      return jsonRes(404, { error: 'no handler' });
    };
    sync.markDirty(1e9);
    await sync.flush();
    expect(store.peek('b1')?.epoch).toBe(0);
    const getsBefore = calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length;
    await (sync as unknown as { beat(): Promise<void> }).beat();
    // a newer epoch than the save's still reloads: the restore/catch-up path is intact
    expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith(SAND)).length).toBeGreaterThan(getsBefore);
    expect(sim.undo.undoCount).toBe(0);
  });
});
