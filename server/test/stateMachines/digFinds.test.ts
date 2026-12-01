// Buried finds, against specs/tla/DigFinds.tla (docs/STATE_MACHINES.md).
// Fast: the real server in-process, no rendering.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DIG_METER_PER_FIND_M, dugMeters } from '../../src/digFinds.js';
import { DigFindsModel } from './digFindsModel.js';
import { rng, startServer, type Server } from './harness.js';

const THRESHOLD = DIG_METER_PER_FIND_M;
/** every find draws the week's first rare (the draw never decides found/not-found now) */
let rand: () => number = () => 0.05;
let s: Server;
beforeAll(async () => {
  s = await startServer({ rand: () => rand() });
});
afterAll(() => s.close());

let n = 0;
async function digger() {
  n++;
  const u = await s.signIn(`Digger ${n}`);
  const edit = await s.claim(u.token);
  return { ...u, edit };
}
type Who = Awaited<ReturnType<typeof digger>>;
/** one dig: a hold of `seconds` in place (banking that many metres), or a
    3 m sweep over `seconds` (banking dugMeters of it) */
async function dig(w: Who, pathM = 0, seconds = 10): Promise<{ status: number; found: boolean }> {
  const r = await s.post('/dig-finds', w.token, { pathM, durationMs: seconds * 1000 }, { 'X-Edit-Token': w.edit });
  const j = (await r.json()) as { found?: boolean };
  return { status: r.status, found: !!j.found };
}
const findsBy = async (id: string) =>
  (await s.db.query<{ day: string; n: string }>("SELECT day, COUNT(*) AS n FROM pulls WHERE user_id = $1 AND pool = 'dig' GROUP BY day", [id])).reduce(
    (m, r) => m.set(r.day, Number(r.n)),
    new Map<string, number>(),
  );
async function interleave<T>(first: () => Promise<T>, second: () => Promise<T>, between?: () => void, re = /WITH s AS|INSERT INTO dig_state/) {
  const g = s.gate.pauseBefore(re);
  const a = first();
  await g.reached;
  between?.();
  const b = await second();
  g.release();
  return [await a, b] as const;
}

describe('dig finds: transitions', () => {
  it('Bank: two devices digging at once past one threshold get one find', async () => {
    const w = await digger();
    // a real 25 s hold banks 10 m (the per-stroke cap) first. Then two
    // 25 s holds race: the first dig pauses before its bank, 25 s of real
    // time pass, and the second banks 10 m (20 m: one threshold, not two)
    // and claims the find; the first banks second and finds no real time
    // has passed since that bank, so it banks nothing — the wall-clock
    // throttle, not a lost race.
    expect(await dig(w, 0, 25)).toEqual({ status: 200, found: false }); // 10 m banked
    const [a, b] = await interleave(
      () => dig(w, 0, 25),
      () => dig(w, 0, 25),
      () => {
        s.clock.now += 25_000;
      },
    );
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.found, b.found]).toEqual([false, true]);
    expect([...(await findsBy(w.id)).values()]).toEqual([1]);
    const st = await s.db.query<{ meter_m: number }>('SELECT meter_m FROM dig_state WHERE user_id = $1', [w.id]);
    expect(Number(st[0].meter_m)).toBe(5);
  });

  it('Claim: a stroke that banked past the threshold loses it to a racing stroke (the DigFinds.cfg GrantedBounded trace)', async () => {
    const w = await digger();
    expect(await dig(w, 0, 25)).toEqual({ status: 200, found: false }); // 10 m banked
    // 25 s of real time pass, so the next stroke can bank in full. The
    // first dig banks 10 m more (20 m: past the threshold) and pauses
    // before its claim; 25 s more pass and the second banks 3 m (23 m) and
    // claims the one threshold, so the first's claim finds the meter short.
    s.clock.now += 25_000;
    const [a, b] = await interleave(
      () => dig(w, 0, 25),
      () => dig(w, 0, 5),
      () => {
        s.clock.now += 25_000;
      },
      /WITH s AS/,
    );
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.found, b.found]).toEqual([false, true]);
    expect([...(await findsBy(w.id)).values()]).toEqual([1]);
    const st = await s.db.query<{ meter_m: number }>('SELECT meter_m FROM dig_state WHERE user_id = $1', [w.id]);
    expect(Number(st[0].meter_m)).toBe(8);
  });
});

describe('dig finds: random walks, server vs model', () => {
  for (const seed of [71, 72, 73, 74, 75, 76]) {
    it(`seed ${seed}: digs (some at once) and the clock agree with the model`, async () => {
      const r = rng(seed);
      const w = await digger();
      const m = new DigFindsModel(THRESHOLD);
      const trace: string[] = [];
      for (let step = 0; step < 40; step++) {
        const x = r.next();
        if (x < 0.35) {
          const dt = r.pick([10_000, 60_000, 6 * 3600_000, 25 * 3600_000]);
          s.clock.now += dt;
          trace.push(`+${dt}`);
          continue;
        }
        const now = s.clock.now;
        // a stroke: a hold (banks its seconds) or a 3 m sweep (banks less)
        const seconds = r.pick([1, 2, 5, 10]);
        const pathM = r.next() < 0.5 ? 0 : 3;
        const dug = dugMeters(pathM, seconds * 1000);
        const batch = await Promise.all(Array.from({ length: x < 0.75 ? 1 : 2 }, () => dig(w, pathM, seconds)));
        trace.push(batch.map((g) => `${g.status}${g.found ? '*' : ''}`).join(' '));
        // every dig banks and answers 200; the found ones are exactly the
        // thresholds the batch crossed (the order inside a batch is the
        // server's, so only the count is checked, not which one found)
        const before = [...m.granted.values()].reduce((a, b) => a + b, 0);
        for (const g of batch) {
          expect(g.status, trace.join('\n')).toBe(200);
          m.dig(now, dug);
        }
        const after = [...m.granted.values()].reduce((a, b) => a + b, 0);
        expect(batch.filter((g) => g.found).length, trace.join('\n')).toBe(after - before);
        expect(m.check(), trace.join('\n')).toEqual([]);
        expect(await findsBy(w.id), trace.join('\n')).toEqual(m.granted);
      }
    });
  }
});
