import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { type Db } from '../src/db.js';
import { VENDING_SETS, currentSet } from '../src/vending.js';
import { DIG_METER_PER_FIND_M, drawDigFind } from '../src/digFinds.js';
import { openTestDb } from './testDb.js';

let db: Db;
/** the server's clock in these tests: real time plus however far a test moved it on */
let skew = 0;
/** the server's dice in these tests: a test can force them, then put them back */
let forcedRand: (() => number) | null = null;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await openTestDb();
  app = createApp(db, {
    googleClientIds: ['web'],
    appleClientIds: [],
    allowedOrigins: ['capacitor://localhost'],
    devAuth: true,
    now: () => Date.now() + skew,
    rand: () => (forcedRand?.() ?? Math.random()),
  });
});

afterAll(() => db.close());

const req = (path: string, init: RequestInit = {}, token?: string) =>
  app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
const json = (method: string, data: unknown): RequestInit => ({ method, body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } });
async function signIn(name: string) {
  const r = await req('/auth/dev', json('POST', { name }));
  expect(r.status).toBe(200);
  return (await r.json()) as { token: string; user: { id: string; name: string } };
}
async function owned(token: string, item: string): Promise<number> {
  const r = await req('/inventory', {}, token);
  expect(r.status).toBe(200);
  const items = ((await r.json()) as { items: { item: string; quantity: number }[] }).items;
  return items.filter((i) => i.item === item).reduce((s, i) => s + i.quantity, 0);
}
/** one edit token per bearer token: claim once, reuse (a new claim would fence the old one) */
const editTokens = new Map<string, string>();
const editToken = async (t: string) => {
  const hit = editTokens.get(t);
  if (hit) return hit;
  const r = await req('/edit-session', { method: 'POST' }, t);
  expect(r.status).toBe(200);
  const { token } = (await r.json()) as { token: string };
  editTokens.set(t, token);
  return token;
};
/** a request from the current editor (saves, restores, the beach roster, dig finds) */
const reqE = async (path: string, init: RequestInit = {}, token?: string) => {
  const headers = { ...(init.headers as Record<string, string>), ...(token ? { 'X-Edit-Token': await editToken(token) } : {}) };
  return req(path, { ...init, headers }, token);
};
/** a real dig: the brush travelled 3 m over 2 s (0.7 m dug, at the starting rate) */
const dig = (token: string) => reqE('/dig-finds', json('POST', { pathM: 3, durationMs: 2000 }), token);
/** a hold in one place for `seconds`: the brush digs at the held rate, so a
    hold banks 0.6 m a second (up to the per-stroke cap) */
const hold = (token: string, seconds: number) => reqE('/dig-finds', json('POST', { pathM: 0, durationMs: seconds * 1000 }), token);
/** a hold in real time: move the server clock on by the stroke first, so
    the wall-clock throttle (a bank is capped by the real seconds since the
    last bank) lets the stroke bank in full — a real player digging for
    `seconds` before asking. A bare hold() with no clock move is a second
    stroke in the same instant, which banks almost nothing. */
const holdReal = async (token: string, seconds: number) => {
  skew += seconds * 1000;
  return hold(token, seconds);
};
/** the rare item a forced 0.05 draw picks: the first rare in the set live on
    the server's clock (Date.now() + skew) — the set rotates weekly, so the
    item is 'sunset-starfish' in Week 1 and 'bucket' in Week 2. */
const thisWeeksRare = () => currentSet(Date.now() + skew)!.items.rare[0];

describe('digging finds', () => {
  it('sign-in required, and the body is checked', async () => {
    expect((await req('/dig-finds', json('POST', { pathM: 3, durationMs: 2000 }))).status).toBe(401);
    const { token } = await signIn('digger-auth');
    expect((await req('/dig-finds', json('POST', {}), token)).status).toBe(400);
    expect((await req('/dig-finds', json('POST', { pathM: -1, durationMs: 2000 }), token)).status).toBe(400);
  });

  it('a tap is not a dig', async () => {
    const { token } = await signIn('digger-tap');
    const r = await req('/dig-finds', json('POST', { pathM: 0.1, durationMs: 100 }), token);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toMatch(/dig a little more/);
  });

  it('a short dig banks metres but finds nothing yet', async () => {
    const { token, user } = await signIn('digger-short');
    const r = await hold(token, 5); // 3 m dug, 15 m per find
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ found: false, meterM: 3, meterPerFindM: DIG_METER_PER_FIND_M });
    expect(await owned(token, 'pink-shell')).toBe(0);
    const st = await db.query<{ meter_m: number }>('SELECT meter_m FROM dig_state WHERE user_id = $1', [user.id]);
    expect(Number(st[0].meter_m)).toBe(3);
  });

  it('a fixed amount of digging yields exactly the expected finds', async () => {
    const { token, user } = await signIn('digger-meter');
    forcedRand = () => 0.05; // every find draws the first rare
    try {
      // 30 m dug, 15 m per find: exactly two finds, nothing left banked
      for (let i = 0; i < 3; i++) {
        const r = await holdReal(token, 25);
        expect(r.status).toBe(200);
      }
      expect(await owned(token, thisWeeksRare())).toBe(2);
      const list = (await (await req('/dig-finds', {}, token)).json()) as { finds: { item: string }[] };
      expect(list.finds).toHaveLength(2);
      const st = await db.query<{ meter_m: number; finds: number }>('SELECT meter_m, finds FROM dig_state WHERE user_id = $1', [user.id]);
      expect(Number(st[0].meter_m)).toBe(0);
      expect(Number(st[0].finds)).toBe(2);
    } finally {
      forcedRand = null;
    }
  });

  it('the meter carries the remainder across strokes', async () => {
    const { token, user } = await signIn('digger-carry');
    forcedRand = () => 0.05;
    try {
      expect(await (await hold(token, 10)).json()).toEqual({ found: false, meterM: 6, meterPerFindM: DIG_METER_PER_FIND_M });
      const r = await holdReal(token, 15); // 6 + 9 = 15 m: one find, nothing left
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ found: true, item: thisWeeksRare(), rarity: 'rare', findsToday: 1, meterM: 0 });
      expect(await owned(token, thisWeeksRare())).toBe(1);
      const st = await db.query<{ meter_m: number }>('SELECT meter_m FROM dig_state WHERE user_id = $1', [user.id]);
      expect(Number(st[0].meter_m)).toBe(0);
    } finally {
      forcedRand = null;
    }
  });

  it('a find draws from this week’s set and lands in the bag', async () => {
    const { token, user } = await signIn('digger-hit');
    // a 10 s hold banks 6 m, a 15 s hold 9 m: 15 m, one find. Draw 0.05: rare (0.03–0.15), first rare item.
    forcedRand = () => 0.05;
    try {
      expect((await hold(token, 10)).status).toBe(200);
      const r = await holdReal(token, 15);
      expect(r.status).toBe(200);
      const body = (await r.json()) as { found: boolean; item: string; rarity: string; findsToday: number; meterM: number };
      expect(body).toMatchObject({ found: true, item: thisWeeksRare(), rarity: 'rare', findsToday: 1, meterM: 0 });
      expect(await owned(token, thisWeeksRare())).toBe(1);
      const logged = await db.query<{ pool: string; item_id: string }>('SELECT pool, item_id FROM pulls WHERE user_id = $1', [user.id]);
      expect(logged).toEqual([{ pool: 'dig', item_id: thisWeeksRare() }]);
      // the bag's "found" list
      const list = (await (await req('/dig-finds', {}, token)).json()) as {
        finds: { item: string; rarity: string; at: number }[];
        counts: { item: string; count: number }[];
        diggable: string[];
      };
      expect(list.finds.map((f) => [f.item, f.rarity])).toEqual([[thisWeeksRare(), 'rare']]);
      // per-item totals (the collection counts from these, not the capped list)
      expect(list.counts).toEqual([{ item: body.item, count: 1 }]);
      // what this week's set can bury — the finds not made yet
      const set = currentSet(Date.now())!;
      expect(list.diggable.sort()).toEqual(Object.values(set.items).flat().sort());
    } finally {
      forcedRand = null;
    }
  });

  it('a new digger has no counts, but sees what this week can bury', async () => {
    const { token } = await signIn('digger-fresh');
    const list = (await (await req('/dig-finds', {}, token)).json()) as {
      finds: { item: string; rarity: string; at: number }[];
      counts: { item: string; count: number }[];
      diggable: string[];
    };
    expect(list.finds).toEqual([]);
    expect(list.counts).toEqual([]);
    const set = currentSet(Date.now())!;
    expect(list.diggable.sort()).toEqual(Object.values(set.items).flat().sort());
  });

  it('a lucky draw can dig up the unique', async () => {
    const { token } = await signIn('digger-unique');
    forcedRand = () => 0.005; // draw 0.005 < 0.03: unique
    try {
      expect((await hold(token, 10)).status).toBe(200);
      const r = await holdReal(token, 15); // 15 m: one find
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ found: true, item: 'nautilus', rarity: 'unique' });
      expect(await owned(token, 'nautilus')).toBe(1);
    } finally {
      forcedRand = null;
    }
  });

  it('a dug-up unique that is taken gives a rare instead, and names the first finder', async () => {
    // the test above already found it: free it so this test owns the claim
    await db.query("DELETE FROM unique_items WHERE item_id = 'nautilus'");
    await db.query("DELETE FROM inventory WHERE item_id = 'nautilus'");
    const first = await signIn('digger-first');
    const second = await signIn('digger-second');
    forcedRand = () => 0.005; // draw 0.005 < 0.03: unique
    try {
      expect((await hold(first.token, 10)).status).toBe(200);
      const r1 = await holdReal(first.token, 15);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({ found: true, item: 'nautilus', rarity: 'unique' });
      // the same dice for someone else: the nautilus is taken, so a rare
      expect((await hold(second.token, 10)).status).toBe(200);
      const r2 = await holdReal(second.token, 15);
      expect(r2.status).toBe(200);
      const won = (await r2.json()) as { found: boolean; item: string; rarity: string };
      expect(won).toMatchObject({ found: true, rarity: 'rare' });
      expect(won.item).not.toBe('nautilus');
      expect(await owned(first.token, 'nautilus')).toBe(1);
      expect(await owned(second.token, 'nautilus')).toBe(0);
      const inv = ((await (await req('/inventory', {}, first.token)).json()) as { items: { item: string; foundBy?: string }[] }).items;
      expect(inv.find((i) => i.item === 'nautilus')?.foundBy).toBe('digger-first');
    } finally {
      forcedRand = null;
    }
  });

  it('the meter carries across midnight, while finds today start over', async () => {
    const { token, user } = await signIn('digger-midnight');
    forcedRand = () => 0.05;
    // start just before midnight UTC, so the second hold lands the next day
    const real = Date.now();
    skew = Math.floor(real / 86400000) * 86400000 + 24 * 3600000 - 60_000 - real;
    try {
      expect((await hold(token, 25)).status).toBe(200); // 10 m banked, no find
      skew += 120_000; // past midnight
      const r = await hold(token, 25); // 10 + 10 = 20 m: one find, 5 m left
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ found: true, findsToday: 1, meterM: 5 });
      expect(await owned(token, thisWeeksRare())).toBe(1);
      const st = await db.query<{ meter_m: number; finds: number }>('SELECT meter_m, finds FROM dig_state WHERE user_id = $1', [user.id]);
      expect(Number(st[0].meter_m)).toBe(5);
      expect(Number(st[0].finds)).toBe(1);
    } finally {
      forcedRand = null;
      skew = 0;
    }
  });

  it('two digs at once past one threshold grant only one find', async () => {
    const { token } = await signIn('digger-race');
    forcedRand = () => 0.05; // both draws are hits
    try {
      // warm the edit token first: two concurrent claims would fence each other
      await editToken(token);
      // a real 25 s hold banks 10 m (the per-stroke cap); then let 25 s pass
      // and fire two 25 s holds at once. The first to bank finds 25 s of
      // real time since the last bank and banks 10 m (20 m: one threshold,
      // not two); the second finds no real time has passed since that bank
      // and banks almost nothing — the wall-clock throttle, not a lost race.
      expect((await holdReal(token, 25)).status).toBe(200);
      skew += 25_000;
      const [a, b] = await Promise.all([hold(token, 25), hold(token, 25)]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      const found = [await a.json(), await b.json()].filter((j) => (j as { found: boolean }).found);
      expect(found).toHaveLength(1);
      expect(await owned(token, thisWeeksRare())).toBe(1);
    } finally {
      forcedRand = null;
      skew = 0;
    }
  });

  it('a scripted client firing as fast as it likes banks almost nothing', async () => {
    const { token, user } = await signIn('digger-scripted');
    forcedRand = () => 0.05; // every find draws the first rare
    try {
      expect((await hold(token, 25)).status).toBe(200); // first bank: 10 m
      // ten more 25 s holds with no real time passing: a lying client can
      // claim any stroke duration it likes, but the bank is capped by the
      // real seconds since the last bank — a few milliseconds each — so the
      // meter barely moves and no find is granted
      for (let i = 0; i < 10; i++) expect((await hold(token, 25)).status).toBe(200);
      expect(await owned(token, thisWeeksRare())).toBe(0);
      const st = await db.query<{ meter_m: number }>('SELECT meter_m FROM dig_state WHERE user_id = $1', [user.id]);
      expect(Number(st[0].meter_m)).toBeLessThan(11);
      // ... but real digging time still banks: 25 s later a hold banks 10 m
      skew += 25_000;
      const r = await hold(token, 25);
      expect(r.status).toBe(200);
      const body = (await r.json()) as { found: boolean; meterM: number };
      expect(body.found).toBe(true);
      expect(body.meterM).toBeCloseTo(5, 0);
      expect(await owned(token, thisWeeksRare())).toBe(1);
    } finally {
      forcedRand = null;
      skew = 0;
    }
  });
});

describe('drawDigFind', () => {
  it('always draws, at the vending odds', () => {
    const n = 20000;
    const count: Record<string, number> = { common: 0, uncommon: 0, rare: 0, unique: 0 };
    let seed = 4242;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const s = VENDING_SETS[0];
    for (let i = 0; i < n; i++) {
      const d = drawDigFind(s, rand);
      count[d.rarity]++;
    }
    for (const k of Object.keys(count)) expect(count[k] / n).toBeCloseTo(s.odds[k as keyof typeof s.odds], 1);
  });
});
