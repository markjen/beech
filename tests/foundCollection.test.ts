import { describe, expect, it } from 'vitest';
import { ITEMS, WASH_ASHORE } from '../src/world/items';
import { buildFoundCollection } from '../src/ui/foundCollection';

const kept = (entries: [string, number][]) => new Map(entries);
const dug = (entries: [string, number][]) => new Map(entries);
const WEEK_1 = ['pink-shell', 'blue-seaglass', 'pebble', 'spiral-conch', 'gold-sanddollar', 'sunset-starfish', 'green-bottle', 'nautilus'];

describe('the found collection', () => {
  it('lists every findable item, none found yet', () => {
    const c = buildFoundCollection({ items: ITEMS, washAshore: WASH_ASHORE, diggable: WEEK_1, keptFromSea: kept([]), dugUp: dug([]) });
    expect(c.entries.map((e) => e.item).sort()).toEqual([...WASH_ASHORE, ...WEEK_1].sort());
    expect(c.entries.every((e) => !e.found && e.count === 0)).toBe(true);
    expect(c.seaTotal).toBe(0);
    expect(c.dugTotal).toBe(0);
    expect(c.foundTotal).toBe(0);
    expect(c.rare).toEqual([]);
  });

  it('counts kept-from-the-sea and dug-up together, with their sources', () => {
    const c = buildFoundCollection({
      items: ITEMS,
      washAshore: WASH_ASHORE,
      diggable: WEEK_1,
      keptFromSea: kept([['shell', 2], ['cowrie', 1]]),
      dugUp: dug([['nautilus', 1], ['pink-shell', 3]]),
    });
    const byId = new Map(c.entries.map((e) => [e.item, e]));
    expect(byId.get('shell')).toMatchObject({ count: 2, sea: 2, dug: 0, found: true, sources: ['sea'] });
    expect(byId.get('cowrie')).toMatchObject({ count: 1, sea: 1, dug: 0, found: true, sources: ['sea'] });
    expect(byId.get('nautilus')).toMatchObject({ count: 1, sea: 0, dug: 1, found: true, sources: ['dig'] });
    expect(byId.get('pink-shell')).toMatchObject({ count: 3, sea: 0, dug: 3, found: true, sources: ['dig'] });
    expect(c.seaTotal).toBe(3);
    expect(c.dugTotal).toBe(4);
    expect(c.foundTotal).toBe(4);
  });

  it('an item from both halves counts both ways', () => {
    const c = buildFoundCollection({
      items: ITEMS,
      washAshore: WASH_ASHORE,
      // a future set buries shells too: one kept, one dug
      diggable: [...WEEK_1, 'shell'],
      keptFromSea: kept([['shell', 1]]),
      dugUp: dug([['shell', 1]]),
    });
    expect(c.entries.find((e) => e.item === 'shell')).toMatchObject({ count: 2, sea: 1, dug: 1, sources: ['sea', 'dig'] });
  });

  it('rare finds are the rare tiers you found, rarest first', () => {
    const c = buildFoundCollection({
      items: ITEMS,
      washAshore: WASH_ASHORE,
      diggable: WEEK_1,
      keptFromSea: kept([['cowrie', 2], ['shell', 1]]),
      dugUp: dug([['nautilus', 1], ['spiral-conch', 1], ['sunset-starfish', 1]]),
    });
    // unique, then rare; uncommon (spiral-conch) and common (shell) are not rare finds
    expect(c.rare.map((e) => e.item)).toEqual(['nautilus', 'cowrie', 'sunset-starfish']);
    // the whole collection sorts rarest first, then by name
    const order = c.entries.map((e) => e.item);
    expect(order.indexOf('nautilus')).toBeLessThan(order.indexOf('cowrie'));
    expect(order.indexOf('cowrie')).toBeLessThan(order.indexOf('spiral-conch'));
    expect(order.indexOf('spiral-conch')).toBeLessThan(order.indexOf('shell'));
  });

  it("past sets' items stay listed once you've dug one up", () => {
    const c = buildFoundCollection({
      items: ITEMS,
      washAshore: WASH_ASHORE,
      // Week 2 is live: sunset-starfish sits this week out, but you dug one up in Week 1
      diggable: ['beach-ball', 'blue-seaglass', 'pebble', 'sandals', 'spiral-conch', 'bucket', 'green-bottle', 'nautilus'],
      keptFromSea: kept([]),
      dugUp: dug([['sunset-starfish', 1]]),
    });
    expect(c.entries.find((e) => e.item === 'sunset-starfish')).toMatchObject({ found: true, count: 1, sources: ['dig'] });
  });

  it('an item this app does not know yet still lists, under its id', () => {
    const c = buildFoundCollection({
      items: ITEMS,
      washAshore: WASH_ASHORE,
      diggable: [...WEEK_1, 'future-thing'],
      keptFromSea: kept([]),
      dugUp: dug([['future-thing', 2]]),
    });
    expect(c.entries.find((e) => e.item === 'future-thing')).toMatchObject({ name: 'future-thing', rarity: 'common', count: 2, found: true });
  });
});
