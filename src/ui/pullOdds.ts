import type { Rarity } from '../world/items';

const ORDER: Rarity[] = ['common', 'uncommon', 'rare', 'legendary', 'unique'];
const NAME: Record<Rarity, string> = {
  common: 'Common',
  uncommon: 'Uncommon',
  rare: 'Rare',
  legendary: 'Legendary',
  unique: 'One of a kind',
};

/**
 * One line of odds for a paid try, from the server's published pool odds —
 * shown on the machine itself, next to the price, before the player buys.
 * Apple guideline 3.1.1 wants the odds disclosed "prior to purchase" and
 * Google Play's Payments policy wants them "in advance of, and in close
 * and timely proximity to" the purchase: a link to the guide is not that.
 * `grab` is the claw's hold-on chance per rarity, when the machine can drop
 * the ball (the vending ball never slips, so it passes none).
 */
export function formatPaidOdds(odds: Partial<Record<Rarity, number>>, grab?: Partial<Record<Rarity, number>>): string {
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  const drawn = ORDER.filter((r) => (odds[r] ?? 0) > 0)
    .map((r) => `${NAME[r]} ${pct(odds[r] ?? 0)}`)
    .join(' · ');
  const held = grab
    ? ORDER.filter((r) => grab[r] !== undefined)
        .map((r) => `${pct(grab[r] ?? 0)} of ${NAME[r].toLowerCase()}`)
        .join(', ')
    : '';
  return held ? `Odds: ${drawn}. The claw holds on to ${held} balls.` : `Odds: ${drawn}.`;
}
