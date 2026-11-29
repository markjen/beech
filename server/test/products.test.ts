// Real money buys beech-buck packs only (docs/BEECH_BUCKS.md). The legacy
// item products stay in PRODUCTS as the beech-bucks shop catalog — and so
// old receipts still verify — but no checkout can start one for real money.
import { describe, expect, it } from 'vitest';
import { PACKS, PRODUCTS, packById, realMoneyProductById, storeProductById } from '../src/products.js';

/** every legacy item product: the 17 old store offers, the pier, the pets */
const LEGACY_IDS = [
  'pack_founder',
  'beach_1',
  'beach_3',
  'item_lighthouse',
  'item_beachhut',
  'item_sandcastle',
  'item_surfboard',
  'item_tikitorch',
  'item_parasol',
  'item_deckchair',
  'item_palmtree',
  'item_lifeguardtower',
  'item_bonfire',
  'item_hammock',
  'item_towel',
  'food_pack_10',
  'food_pack_35',
  'item_pier',
  'pet_crab',
  'pet_sandpiper',
  'pet_octopus',
  'pet_seal',
  'pet_turtle',
  'pet_dolphin',
];

describe('real money buys packs only', () => {
  it('every pack is a real-money product, with its Steam item id', () => {
    expect(PACKS.map((p) => p.id)).toEqual(['bucks_10', 'bucks_30', 'bucks_50', 'bucks_100', 'bucks_200']);
    for (const p of PACKS) {
      expect(realMoneyProductById(p.id), p.id).toBe(packById(p.id));
      expect(p.steamItemId, p.id).toBeGreaterThan(1100);
    }
    expect(PACKS.map((p) => p.steamItemId)).toEqual([1101, 1102, 1103, 1104, 1105]);
  });

  it('no legacy item product is a real-money product, anywhere', () => {
    for (const id of LEGACY_IDS) expect(realMoneyProductById(id), id).toBeUndefined();
    expect(realMoneyProductById('nope')).toBeUndefined();
  });

  it('no legacy item product carries a Steam item id any more', () => {
    for (const id of LEGACY_IDS) expect(storeProductById(id)?.steamItemId, id).toBeUndefined();
    const steamIds = [...PRODUCTS, ...PACKS].flatMap((p) => (p.steamItemId === undefined ? [] : [p.steamItemId]));
    expect(new Set(steamIds).size).toBe(steamIds.length);
  });

  it('old receipts still resolve, for verification and refunds', () => {
    for (const id of LEGACY_IDS) expect(storeProductById(id)?.id, id).toBe(id);
    expect(storeProductById('item_lighthouse')?.bucks).toBe(30);
    expect(storeProductById('pet_crab')?.bucks).toBe(20);
  });
});
