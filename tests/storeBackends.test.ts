import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Account } from '../src/net/account';
import { BeachStore } from '../src/net/beachStore';
import { beachBackend } from '../src/net/storeBackends';
import { buildRestProfile } from '../src/sim/profile';

// The Account talks to fetch, so it is stubbed here: fetch answers from a
// per-test table and every call is recorded.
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
const SAND = '/api/beaches/mine/b1/sand';

const setup = () => {
  const account = new Account();
  account.user = { id: 'u1', name: 'Ana' };
  return { account, backend: beachBackend(account, { saveLocal: false }) };
};

beforeEach(() => {
  calls = [];
  handler = () => jsonRes(404, { error: 'no handler' });
});

describe('beachBackend: a beach that was never saved', () => {
  it('does not ask the server for sand it cannot have yet (no GET /mine/:id/sand)', async () => {
    const { backend } = setup();
    // updatedAt null means never saved: the row was created with sand NULL
    // (sign-in makes the home beach, POST /beaches/mine an extra one), and
    // every sand write sets updated_at. Before this fix the load below was
    // the recurring GET /mine/:id/sand 404 — one per new user sign-in and
    // per new extra beach (Nov 29, 2026: 6 in 24h, each a different beach,
    // each followed minutes later by its first PUT /sand 200).
    const saved = await backend.load({ id: 'b1', code: 'B1', owned: true, updatedAt: null });
    expect(saved).toBeNull();
    expect(calls.filter((c) => c.url.endsWith(SAND))).toEqual([]);
  });

  it('starts that beach fresh in the store, without a request', async () => {
    const { account, backend } = setup();
    const store = new BeachStore(grid, rest, backend);
    store.canSave = () => !!account.user;
    const st = await store.load({ id: 'b1', code: 'B1', owned: true, updatedAt: null });
    expect(st!.fresh).toBe(true);
    expect(st!.epoch).toBe(0);
    expect(calls.filter((c) => c.url.endsWith(SAND))).toEqual([]);
  });

  it('still fetches when the beach was saved (updatedAt set)', async () => {
    const { backend } = setup();
    handler = (url, init) =>
      url.endsWith(SAND) && (init.method ?? 'GET') === 'GET'
        ? new Response(new Uint8Array(0), {
            status: 200,
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Beach-Location': 'bondi',
              'X-Beach-Nx': '16',
              'X-Beach-Ny': '16',
              'X-Beach-Updated': '100',
              'X-Beach-Epoch': '2',
            },
          })
        : jsonRes(404, { error: 'no handler' });
    const saved = await backend.load({ id: 'b1', code: 'B1', owned: true, updatedAt: 100 });
    expect(saved).not.toBeNull();
    expect(calls.filter((c) => c.url.endsWith(SAND))).toHaveLength(1);
  });

  it('still fetches when updatedAt is unknown (older refs carry none)', async () => {
    const { backend } = setup();
    const saved = await backend.load({ id: 'b1', code: 'B1', owned: true });
    expect(saved).toBeNull(); // the stubbed server 404s, as the real one would for a saved beach
    expect(calls.filter((c) => c.url.endsWith(SAND))).toHaveLength(1);
  });

  it('still fetches on a reload: another device may have saved it since', async () => {
    const { backend } = setup();
    const saved = await backend.load({ id: 'b1', code: 'B1', owned: true, updatedAt: null }, { reload: true });
    expect(saved).toBeNull();
    expect(calls.filter((c) => c.url.endsWith(SAND))).toHaveLength(1);
  });

  it('still fetches someone else’s beach by code (their updatedAt is not the signal)', async () => {
    const { backend } = setup();
    const saved = await backend.load({ id: 'b2', code: 'B2', owned: false, updatedAt: null });
    expect(saved).toBeNull();
    expect(calls.filter((c) => c.url.includes('/api/beaches/B2'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith(SAND))).toEqual([]);
  });
});
