// Paid random items (loot boxes): where they may not be sold.
// docs/PRICING.md, "Paid random items: the country check", has the policy
// findings and the sources; this file is only the rule itself.
//
// Belgium: the Gaming Commission treats paid loot boxes as unlicensed games
// of chance under the Gambling Act of 7 May 1999 — a criminal offence —
// and a Belgian court confirmed it in January 2025 (LS v Apple, Enterprise
// Court of Antwerp). The Netherlands is NOT blocked: the Council of State
// held in March 2022 that loot boxes integrated in a larger skill-based
// game, with non-transferable prizes, are not standalone games of chance —
// which is Beech's design (prizes can't be traded or cashed out).
//
// The country is the one the client declares from its locale region — the
// same signal the web checkout already sends to Xsolla. There is no
// server-verified geo-IP source today, so a client that declares nothing
// (an old app version) is allowed through: the gate binds what clients
// declare, and the day a geo-IP source lands the unknown case can flip to
// refused. Keep this set in step with the note in docs/PRICING.md.

/** countries where a paid claw go or vending ball may not be sold */
export const PAID_RANDOM_BLOCKED_COUNTRIES: ReadonlySet<string> = new Set(['BE']);

/**
 * A two-letter country code from a request value: uppercased when it is
 * one, `null` when it is present but malformed, `undefined` when absent.
 */
export function countryCode(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z]{2}$/.test(value)) return null;
  return value.toUpperCase();
}

/** true when paid random items may not be sold to this country (undefined: unknown, allowed — see above) */
export function paidRandomBlocked(country: string | undefined): boolean {
  return country !== undefined && PAID_RANDOM_BLOCKED_COUNTRIES.has(country);
}
