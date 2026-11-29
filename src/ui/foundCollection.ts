import type { Item, Rarity } from '../world/items';

/**
 * The "found" collection (docs/FOUND_COLLECTION.md): every item the sea can
 * bring in or digging can turn up, with how many of each you've kept.
 *
 * Two halves, two sources of truth:
 * - kept from the sea: counted on the beach you're standing on, from the
 *   `found` flag the sim sets when you pick a stray up and put it down
 *   (src/sim/beachSim.ts). Free items are never inventoried, so there is
 *   no server count for these.
 * - dug up: counted on the server, from `pulls` (pool 'dig') — GET
 *   /api/dig-finds returns per-item counts, so the totals never truncate.
 *
 * A row appears for every item that can be found — washed in, in this
 * week's vending set (diggable), or already dug up (past sets' items stay
 * listed) — so a new find source adds rows here without touching this
 * module. Items you haven't found yet show as not found yet.
 */

/** Where a find can come from (and did, for one you've found). */
export type FoundSource = 'sea' | 'dig';

/** Rare finds: the tiers that stand out in the collection. */
export const RARE_RARITIES: Rarity[] = ['rare', 'legendary', 'unique'];

export const isRareFind = (rarity: Rarity): boolean => RARE_RARITIES.includes(rarity);

/** Rarest first: the order the collection sorts in. */
const RARITY_RANK: Record<Rarity, number> = { unique: 0, legendary: 1, rare: 2, uncommon: 3, common: 4 };

export interface FoundEntry {
  item: string;
  name: string;
  rarity: Rarity;
  /** kept from the sea on this beach + dug up, all time */
  count: number;
  /** kept from the sea on this beach */
  sea: number;
  /** dug up, all time (server counts) */
  dug: number;
  found: boolean;
  /** where it can come from: sea, dig, or both */
  sources: FoundSource[];
}

export interface FoundCollection {
  /** every findable item, rarest first, then by name */
  entries: FoundEntry[];
  /** the rare finds you've made, rarest first */
  rare: FoundEntry[];
  /** kept from the sea, on this beach */
  seaTotal: number;
  /** dug up, all time */
  dugTotal: number;
  /** distinct items found */
  foundTotal: number;
}

export function buildFoundCollection(args: {
  items: Item[];
  /** item ids the sea washes in (WASH_ASHORE in src/world/items.ts) */
  washAshore: string[];
  /** item ids this week's vending set can bury (GET /api/dig-finds) */
  diggable: string[];
  /** kept from the sea, on this beach */
  keptFromSea: Map<string, number>;
  /** dug up, all time (GET /api/dig-finds counts) */
  dugUp: Map<string, number>;
}): FoundCollection {
  const { items, washAshore, diggable, keptFromSea, dugUp } = args;
  const byId = new Map(items.map((i) => [i.id, i]));
  const seaSet = new Set(washAshore);
  const digSet = new Set(diggable);
  const ids = new Set([...washAshore, ...diggable, ...keptFromSea.keys(), ...dugUp.keys()]);
  const entries: FoundEntry[] = [...ids].map((id) => {
    const known = byId.get(id);
    const sea = keptFromSea.get(id) ?? 0;
    const dug = dugUp.get(id) ?? 0;
    const sources: FoundSource[] = [];
    if (seaSet.has(id) || sea > 0) sources.push('sea');
    if (digSet.has(id) || dug > 0) sources.push('dig');
    return {
      item: id,
      // an item the server knows and this app doesn't yet (a newer set than
      // the app): still list it, under its id, rather than dropping the count
      name: known?.name ?? id,
      rarity: known?.rarity ?? 'common',
      count: sea + dug,
      sea,
      dug,
      found: sea + dug > 0,
      sources,
    };
  });
  entries.sort((a, b) => RARITY_RANK[a.rarity] - RARITY_RANK[b.rarity] || a.name.localeCompare(b.name));
  let seaTotal = 0;
  let dugTotal = 0;
  let foundTotal = 0;
  for (const e of entries) {
    seaTotal += e.sea;
    dugTotal += e.dug;
    if (e.found) foundTotal++;
  }
  return {
    entries,
    rare: entries.filter((e) => e.found && isRareFind(e.rarity)),
    seaTotal,
    dugTotal,
    foundTotal,
  };
}
