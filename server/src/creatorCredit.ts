//@ backend dafny
import type { Db } from './db.js';
import type { BeechStore } from './store/store.js';
import type { Product } from './products.js';
import {
  awardCreatorCredit as awardRoyalty, lockCreditUsers as lockUsers,
  reverseCreatorCredit as reverseByPurchase, reverseCreatorCreditByRef as reverseByRef,
  reverseCreatorCreditUnits as reverseUnits,
} from './store/pgEconomy.js';
export { royaltyCentsForUnit } from './store/pgEconomy.js';

// Offer reads live behind BeechStore (catalog.offers/offerForProduct/
// offerById/priceAt, #330 wave 4); pricing/matching logic stays here.
// Structurally the store's CreatorOffer row; declared here because the
// Dafny generator (creatorCredit.dfy.gen) reads this file's types.
interface Offer {
  id: string;
  submitter_user_id: string;
  product_id: string;
  item_id: string;
  approved_price_cents: number | null;
  for_sale: boolean;
  status: 'approved' | 'pending' | 'rejected';
}

/** A binding is for one catalog item, even when a SKU grants several copies of it. */
function matches(offer: Offer, product: Product) {
  return product.grants.length === 1 && product.grants[0].item !== 'beach' &&
    offer.product_id === product.id && offer.item_id === product.grants[0].item;
}

/**
 * What a product sells for in USD cents, or null when it isn't for sale. A
 * creator item sells only once approved and marked for sale, at its
 * approved price; 0 means free (claimed with no payment, through
 * /store/credit-purchase).
 */
export function salePriceCents(product: Product, offer?: Offer): number | null {
  //@ verify
  //@ ensures offer !== undefined && \result !== null ==> offer.status === 'approved' && offer.for_sale && \result === offer.approved_price_cents
  if (!offer) return Math.round(product.usd * 100);
  return offer.status === 'approved' && offer.for_sale && offer.approved_price_cents !== null ? offer.approved_price_cents : null;
}

export async function creatorOffers(store: BeechStore, now: number) {
  const offers = await store.catalog.offers({ now });
  const byProduct = new Map(offers.map((offer) => [offer.product_id, offer]));
  return (product: Product) => {
    const offer = byProduct.get(product.id);
    return salePriceCents(product, offer && matches(offer, product) ? offer : undefined);
  };
}

export async function creatorOffer(store: BeechStore, now: number, product: Product, lock = false) {
  if (product.grants.length !== 1 || product.grants[0].item === 'beach') return undefined;
  return (await store.catalog.offerForProduct({ now }, { productId: product.id, itemId: product.grants[0].item, lock })) ?? undefined;
}

/** Apple and Google receipts can be delivered after an admin changes the price. */
export async function nativeSalePrice(store: BeechStore, now: number, submissionId: string, purchasedAt: number) {
  return store.catalog.priceAt({ now }, { submissionId, purchasedAt });
}

/** Checkout providers hold the offer and USD price at order creation. */
export async function awardCheckoutCreatorCredit(store: BeechStore, db: Db, args: {
  submissionId: string; product: Product; storePurchaseId: string; buyer: string; paidCents: number; now: number;
}) {
  const offer = (await store.catalog.offerById({ now: args.now }, { submissionId: args.submissionId, lock: true })) ?? undefined;
  if (offer && matches(offer, args.product)) {
    await awardCreatorCredit(db, { ...args, offer, purchaseRef: `store:${args.storePurchaseId}` });
  }
}

export async function lockCreditUsers(db: Db, buyer: string, offer: Offer) {
  return lockUsers(db, buyer, offer);
}

// Royalty award/reverse SQL lives in store/pgEconomy.ts (#330 wave 3:
// money.claimCreditPurchase / economy.tradeIn); delegates keep existing
// callers (checkout award, store refund) on the one copy.
export async function awardCreatorCredit(db: Db, args: {
  offer: Offer; buyer: string; purchaseRef: string; storePurchaseId?: string;
  paidCents: number; now: number; units?: number; creditCents?: number;
}) {
  return awardRoyalty(db, args);
}

export async function reverseCreatorCredit(db: Db, purchaseId: string, now: number) {
  return reverseByPurchase(db, purchaseId, now);
}

export async function reverseCreatorCreditByRef(db: Db, purchaseRef: string, now: number) {
  return reverseByRef(db, purchaseRef, now);
}

export async function reverseCreatorCreditUnits(
  db: Db, purchaseRef: string, units: number, amountCents: number, now: number,
) {
  return reverseUnits(db, purchaseRef, units, amountCents, now);
}
