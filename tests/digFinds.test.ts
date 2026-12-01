import { describe, expect, it } from 'vitest';
import { VENDING_SETS } from '../server/src/vending';
import {
  DIG_FIND_MIN_PATH_M,
  DIG_FIND_MIN_TIME_MS,
  DIG_METER_MAX_PER_STROKE_M,
  DIG_MOVE_SPEED_M_S,
  DIG_RATE_HELD_M_S,
  DIG_RATE_START_M_S,
  drawDigFind,
  dugMeters,
} from '../server/src/digFinds';
import { BRUSH } from '../src/config';
import { DIG_FIND_MIN_PATH_M as CLIENT_MIN_PATH_M, DIG_FIND_MIN_TIME_MS as CLIENT_MIN_TIME_MS, qualifiesForFind } from '../src/sim/digFinds';

describe('digging finds', () => {
  it('the client and the server agree on what counts as a real dig', () => {
    // the app decides whether to ask; the server re-checks the same numbers
    expect(CLIENT_MIN_PATH_M).toBe(DIG_FIND_MIN_PATH_M);
    expect(CLIENT_MIN_TIME_MS).toBe(DIG_FIND_MIN_TIME_MS);
  });

  it('the server meter uses the sim’s own dig rates', () => {
    // the meter credits dug metres at the brush’s rate, so a retune of the
    // ramp (src/config.ts BRUSH) must retune the meter with it
    expect(DIG_RATE_START_M_S).toBe(BRUSH.rateStart);
    expect(DIG_RATE_HELD_M_S).toBe(BRUSH.rateHeld);
    expect(DIG_MOVE_SPEED_M_S).toBe(BRUSH.moveSpeed);
  });

  it('a tap is not a dig; a drag, or digging in place, is', () => {
    expect(qualifiesForFind(0.1, 100)).toBe(false);
    expect(qualifiesForFind(1.9, 999)).toBe(false);
    expect(qualifiesForFind(2, 0)).toBe(true);
    expect(qualifiesForFind(5, 100)).toBe(true);
    expect(qualifiesForFind(0, 1000)).toBe(true);
    expect(qualifiesForFind(0.5, 3000)).toBe(true);
  });

  it('dug metres follow the dig rate: holding digs at the held rate, sweeping at the starting rate', () => {
    // holding still for a second digs a metre at the held rate
    expect(dugMeters(0, 1000)).toBeCloseTo(DIG_RATE_HELD_M_S, 5);
    // sweeping 3 m in 2 s is fast, so it digs at the starting rate
    expect(dugMeters(3, 2000)).toBeCloseTo(2 * DIG_RATE_START_M_S, 5);
    // no time, no digging — even a long path in no time banks nothing
    expect(dugMeters(3, 0)).toBe(0);
    // one stroke can never bank a find on its own
    expect(dugMeters(0, 60_000)).toBe(DIG_METER_MAX_PER_STROKE_M);
  });

  it('the dig draw follows the vending odds', () => {
    // the meter is the gate now, so the draw itself always finds — at the
    // vending odds, like the claw and the vending machine
    const n = 20000;
    const count: Record<string, number> = { common: 0, uncommon: 0, rare: 0, unique: 0 };
    let seed = 777;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const s = VENDING_SETS[0];
    for (let i = 0; i < n; i++) {
      const d = drawDigFind(s, rand);
      count[d.rarity]++;
    }
    for (const k of Object.keys(count)) expect(count[k] / n).toBeCloseTo(s.odds[k as keyof typeof s.odds], 1);
  });
});
