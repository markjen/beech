// Digging finds: digging fills a meter — every DIG_METER_PER_FIND_M
// metres dug turns up something buried, drawn here on the server (never in
// the app), from this week's vending set at the vending odds
// (docs/VENDING_MACHINE.md, docs/DIGGING_FINDS.md).
//
// The app only reports how much was dug (brush travel in metres, stroke
// duration in ms); the server turns that into dug metres with the sim's own
// dig rate (src/config.ts BRUSH, src/sim/beachSim.ts applyBrush): a stroke
// sweeping fast digs at the starting rate, one holding still ramps to the
// held rate. Dug metres are volume in disguise — the brush removes sand at
// rate × footprint wherever it is, so time × rate is the amount dug,
// whether the stroke sweeps a trench or holds one hole deep.
//
// One thing keeps digging from becoming a free-item faucet: a stroke only
// banks when it really dug (the thresholds below), each stroke banks at
// most DIG_METER_MAX_PER_STROKE_M, and — the part that binds a lying
// client — a bank is capped by real time: at most the seconds since the
// player's last bank × DIG_RATE_HELD_M_S. A scripted client firing
// requests as fast as it likes banks almost nothing, because no real time
// has passed; an honest player digging steadily is never capped, because
// real digging takes at least as long as the metres it banks. There is no
// chance roll, no cooldown and no daily cap — real time is the throttle.
// The finds themselves are logged in `pulls` (pool 'dig') and granted in
// `inventory` (source 'pull', like any other random draw), so a find that
// lands in the bag is indistinguishable from a claw or vending win — and
// just as hard to mint twice.

import { drawVending, type VendingRarity, type VendingSet } from './vending.js';

/** metres dug per buried find */
export const DIG_METER_PER_FIND_M = 15;
/** most one stroke can bank (m) — a lying client can't farm a find a stroke */
export const DIG_METER_MAX_PER_STROKE_M = 10;
/** the sim's dig rate at the brush centre when first touching (m/s) — keep
 * in step with BRUSH.rateStart in src/config.ts (tests/digFinds.test.ts) */
export const DIG_RATE_START_M_S = 0.35;
/** the sim's dig rate after holding (m/s) — keep in step with BRUSH.rateHeld */
export const DIG_RATE_HELD_M_S = 0.6;
/** pointer speed (m/s) below which the brush counts as holding still — keep
 * in step with BRUSH.moveSpeed */
export const DIG_MOVE_SPEED_M_S = 0.6;
/** a stroke counts as a real dig when the brush travels this far (m) ... */
export const DIG_FIND_MIN_PATH_M = 2;
/** ... or digs in one place this long (ms) */
export const DIG_FIND_MIN_TIME_MS = 1000;

/** Did this stroke dig enough to bank? A tap, or a wiggle, doesn't. */
export function qualifiesForFind(pathM: number, durationMs: number): boolean {
  return pathM >= DIG_FIND_MIN_PATH_M || durationMs >= DIG_FIND_MIN_TIME_MS;
}

/**
 * How many metres a stroke dug, from what the app reports: brush travel
 * (m) and stroke duration (ms). The sim digs at DIG_RATE_START_M_S while
 * the brush moves and ramps to DIG_RATE_HELD_M_S while it holds still
 * (below DIG_MOVE_SPEED_M_S), so the stroke's mean speed picks the rate —
 * a slow stroke digs at up to the held rate, a fast sweep at the starting
 * rate. That is an approximation of the sim, not its exact behaviour: the
 * sim ramps over BRUSH.holdRamp (2 s), so a 1 s hold digs ~0.40 m in the
 * sim while this credits the full held rate (0.6 m) from t=0. The
 * difference is bounded by the per-stroke cap and the wall-clock throttle
 * in POST /dig-finds, and it errs towards the player. Capped per stroke,
 * so one (lying) stroke can never bank a find on its own.
 */
export function dugMeters(pathM: number, durationMs: number): number {
  const seconds = durationMs / 1000;
  if (seconds <= 0) return 0;
  const meanSpeed = pathM / seconds;
  const holdFrac = Math.min(1, Math.max(0, 1 - meanSpeed / DIG_MOVE_SPEED_M_S));
  const rate = DIG_RATE_START_M_S + (DIG_RATE_HELD_M_S - DIG_RATE_START_M_S) * holdFrac;
  // rounded to the millimetre, so banked metres stay clean numbers
  return Math.min(DIG_METER_MAX_PER_STROKE_M, Math.round(seconds * rate * 1000) / 1000);
}

/**
 * One digging find from a set: the vending draw, nothing else — the meter
 * is the gate, there is no chance roll. `rand` returns [0, 1); the server
 * uses crypto randomness, tests force it. The distribution is the vending
 * machine's (60/25/12/3) — see server/test/digFinds.test.ts for the
 * seeded check.
 */
export function drawDigFind(set: VendingSet, rand: () => number): { item: string; rarity: VendingRarity } {
  return drawVending(set, rand);
}
