// The save lease: one saving device per beach (docs/LIVE_SIM.md,
// specs/tla/BeachEditing.tla). Endpoint-level tests: the lease endpoints
// themselves, the old-app fallback for saves, and the dig-find roll going
// through the lease. The lease's save gating is covered in
// test/stateMachines/editing.test.ts, against the model.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { beachBytes, startServer, type Server } from './stateMachines/harness.js';

let s: Server;
beforeAll(async () => {
  s = await startServer();
});
afterAll(() => s.close());

const leasePath = (home: boolean, id: string) => (home ? '/beach/lease' : `/beaches/mine/${id}/lease`);
const take = (token: string, home: boolean, id: string, holder: string, force = false) =>
  s.post(leasePath(home, id), token, { force }, { 'X-Lease-Holder': holder });
const giveUp = (token: string, home: boolean, id: string, holder: string) =>
  s.req(leasePath(home, id), { method: 'DELETE', headers: { 'X-Lease-Holder': holder } }, token);
const leaseRow = async (id: string) => {
  const rows = await s.db.query<{ holder: string; expires_at: string }>('SELECT holder, expires_at FROM sim_lease WHERE beach_id = $1', [id]);
  return rows[0] ? { holder: rows[0].holder, expiresAt: Number(rows[0].expires_at) } : null;
};
const save = (token: string, id: string, holder: string | null, editToken = '') =>
  s.req(
    `/beaches/mine/${id}/sand`,
    {
      method: 'PUT',
      body: beachBytes({}),
      headers: {
        'X-Beach-Location': 'bondi',
        'X-Beach-Nx': '16',
        'X-Beach-Ny': '16',
        'X-Beach-Max': '2000',
        'X-Beach-Epoch': '0',
        ...(editToken ? { 'X-Edit-Token': editToken } : {}),
        ...(holder ? { 'X-Lease-Holder': holder } : {}),
      },
    },
    token,
  );
/** a real dig: the brush travelled 3 m over 2 s */
const digRoll = (token: string, beachId: string, holder: string | null, editToken = '') =>
  s.post(
    '/dig-finds',
    token,
    { pathM: 3, durationMs: 2000, beachId },
    { ...(editToken ? { 'X-Edit-Token': editToken } : {}), ...(holder ? { 'X-Lease-Holder': holder } : {}) },
  );

describe('lease endpoints', () => {
  it('take grants, retakes, and refuses another holder; only the holder gives it up', async () => {
    const u = await s.signIn('Lease endpoints');
    const b = u.id; // the home beach
    const r = await take(u.token, true, b, 'h1');
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
    expect((await leaseRow(b))?.holder).toBe('h1');
    expect((await take(u.token, true, b, 'h1')).status).toBe(200); // retake: a renewal
    expect((await take(u.token, true, b, 'h2')).status).toBe(409);
    expect(((await (await take(u.token, true, b, 'h2')).json()) as { error: string }).error).toBe('lease');
    expect((await giveUp(u.token, true, b, 'h2')).status).toBe(204); // not the holder: nothing happens
    expect((await leaseRow(b))?.holder).toBe('h1');
    expect((await giveUp(u.token, true, b, 'h1')).status).toBe(204);
    expect(await leaseRow(b)).toBeNull();
    expect((await take(u.token, true, b, 'h2')).status).toBe(200);
  });

  it('take and give-up without a holder are 400', async () => {
    const u = await s.signIn('Lease 400s');
    expect((await s.post('/beach/lease', u.token, { force: false })).status).toBe(400);
    expect((await s.req('/beach/lease', { method: 'DELETE' }, u.token)).status).toBe(400);
  });

  it('a second beach takes its own lease: leases are per beach, not per player', async () => {
    const u = await s.signIn('Lease per beach');
    await s.grant(u.token, 'beach');
    const edit = await s.claim(u.token);
    const r = await s.post('/beaches/mine', u.token, { name: 'Second' }, { 'X-Edit-Token': edit });
    expect(r.status).toBe(200);
    const second = ((await r.json()) as { beach: { id: string } }).beach.id;
    expect((await take(u.token, false, second, 'h1')).status).toBe(200);
    expect((await take(u.token, true, u.id, 'h2')).status).toBe(200);
    expect((await leaseRow(second))?.holder).toBe('h1');
    expect((await leaseRow(u.id))?.holder).toBe('h2');
  });
});

describe('old apps and the lease', () => {
  it('an old app saves through the token while a lease is held, and is fenced without one', async () => {
    const u = await s.signIn('Lease fallback');
    const edit = await s.claim(u.token);
    const b = u.id;
    expect((await take(u.token, true, b, 'h2')).status).toBe(200);
    // no holder header: the edit token decides, lease or not
    expect((await save(u.token, b, null, edit)).status).toBe(200);
    // a stale token with no holder: fenced, as before
    const edit2 = await s.claim(u.token);
    expect(edit2).not.toBe(edit);
    expect((await save(u.token, b, null, edit)).status).toBe(409);
    expect((await save(u.token, b, null, edit2)).status).toBe(200);
    // no token at all: an app too old to save (426, reload to save)
    expect((await save(u.token, b, null)).status).toBe(426);
  });
});

describe('dig finds and the lease', () => {
  it('the lease holder rolls without the edit token; a device with neither is fenced', async () => {
    const u = await s.signIn('Lease digs');
    const b = u.id;
    expect((await take(u.token, true, b, 'h1')).status).toBe(200);
    const r = await digRoll(u.token, b, 'h1');
    expect(r.status).toBe(200);
    expect(typeof ((await r.json()) as { found: boolean }).found).toBe('boolean');
    // another device, no lease and a stale token: the roll is refused (fenced);
    // with no token at all it is an app too old to roll (426)
    const stale = await s.claim(u.token);
    await s.claim(u.token); // stales the one above
    const denied = await digRoll(u.token, b, 'h2', stale);
    expect(denied.status).toBe(409);
    expect(((await denied.json()) as { error: string }).error).toBe('fenced');
    expect((await digRoll(u.token, b, 'h2')).status).toBe(426);
  });
});
