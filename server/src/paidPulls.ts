// Paid extra tries on the claw and vending machines (docs/PRICING.md): when
// the free go is gone, one more try for beech bucks.
//
// The price is 10 beech bucks on both machines (Mark's call, Nov 26, 2026):
// the vending ball's EV is 8.5 (~18% edge) and the claw go's is 5.84
// (~71% edge). Both prices sit above what a try is worth on average, so a
// try can never be farmed for trade-ins: buying tries to trade the prizes
// back in loses beech bucks. A won item is valued at its trade-in value
// (RARITY_BUCKS), the codebase's own "what a pull item is worth in bucks"
// — except unique, a one-of-a-kind item with no trade-in value, where the
// EV assumes 40, one step above legendary's 30.
//
// A paid try is exactly one draw, same as a free one: the vending ball
// never slips, the claw can still drop the ball (the go is spent), and a
// paid try never gets a starter gift. The odds are the published ones, and
// the machines show them before the player buys (the store rule for paid
// random items — see the note in server/src/pulls.ts).

import { RARITY_BUCKS } from './bucks.js';
import { GRAB_CHANCE, POOLS, type Rarity } from './pulls.js';
import { VENDING_ODDS } from './vending.js';

/** what a won item of each rarity is worth, in beech bucks (see above) */
export const PAID_PULL_VALUE_BUCKS: Record<Rarity, number> = {
  common: RARITY_BUCKS.common,
  uncommon: RARITY_BUCKS.uncommon,
  rare: RARITY_BUCKS.rare,
  legendary: RARITY_BUCKS.legendary,
  // one of a kind: no trade-in value, so the EV assumes one step above legendary
  unique: 40,
};

/**
 * Expected beech bucks of one draw: over rarities, odds × value — times the
 * hold-on chance where given (a ball the claw drops wins nothing).
 */
export function expectedBucks(
  odds: Partial<Record<Rarity, number>>,
  values: Record<Rarity, number> = PAID_PULL_VALUE_BUCKS,
  grab?: Partial<Record<Rarity, number>>,
): number {
  let ev = 0;
  for (const [rarity, o] of Object.entries(odds)) {
    const v = values[rarity as Rarity] ?? 0;
    const hold = grab?.[rarity as Rarity] ?? 1;
    ev += (o ?? 0) * hold * v;
  }
  return ev;
}

/** expected beech bucks of one extra ball from the current vending odds */
export const vendingExtraBallEV = (): number => expectedBucks(VENDING_ODDS, PAID_PULL_VALUE_BUCKS);

/** expected beech bucks of one extra go on the claw (a miss wins nothing) */
export const clawExtraGoEV = (): number => expectedBucks(POOLS.daily.odds, PAID_PULL_VALUE_BUCKS, GRAB_CHANCE);

/** one extra ball from the vending machine, in beech bucks (EV 8.5) */
export const VENDING_EXTRA_BALL_BUCKS = 10;
/** one extra go on the claw machine, in beech bucks (EV 5.84) */
export const CLAW_EXTRA_GO_BUCKS = 10;

/** the price of one extra try on a machine, or null when it has none */
export const paidTryPrice = (poolId: string): number | null =>
  poolId === 'vending' ? VENDING_EXTRA_BALL_BUCKS : poolId === 'daily' ? CLAW_EXTRA_GO_BUCKS : null;

// The paid-try statement itself lives behind BeechStore
// (economy.claimPaidPull, server/src/store/pgGameplay.ts, #330 wave 9a).
