// Firestore inventory-lot grant shape + dependents (plan §3.4/§4.2/§5.2,
// #330): gift/trade/buy, store/web/Steam settle + revoke, pull/dig/guide/
// referral grants, visit, admin refund. Postgres forms are pgEconomy.ts,
// pgPayments.ts, pgGameplay.ts, pgBeaches.ts (visit), pgAdmin.ts (refund);
// this module mirrors their outcomes on the document shapes below.
//
// Lot shape (users/{id}/inventory/{lotId}): { itemId, quantity, source,
// acquiredAt, expiresAt, purchaseId, unitCents, royaltyRef } with explicit
// nulls, plus id/legacyId on migrated lots. Provenance is the migration-56
// key (item, source, expiry, purchase, unit value, royalty ref):
// - Predicate-eligible grants (LOT_PREDICATE: not nautilus, royaltyRef
//   null, source pull/reward/event, or shop with no purchase and a unit
//   value) consolidate into the identical-provenance lot; a spent-to-zero
//   lot revives with a fresh acquiredAt; a new eligible lot gets a
//   deterministic id from the key, so the next grant finds it.
// - Everything else never folds: gift lots (per-unit, royalty ref copied
//   or synthesized store:{purchaseId} / credit:{giverLotId}), store lots
//   (purchaseId set), creator lots (royaltyRef credit-agg:… / credit:…),
//   unique items, shop lots with neither purchase nor unit value. Each
//   grant mints its own lot doc, as PG plain-inserts it.
// users/{id}.bagTotals is the migrator's sum(quantity) over quantity>0
// lots (expiry does not move it); every lot writer here maintains it by
// delta, seeding the full map from the lots read in-tx when absent, so
// the user doc is always in the write set and serializes lot writers.
//
// Money: credit/clawback are debt-first with a creditLedger append only
// for the balance-moving part (pgCredit/pgClawBack). Multiple money moves
// on one user in a command coalesce on the user doc; ledger entries keep
// application order (pack before promo, royalty reversal before refund
// components, referral credits in user-id order).
//
// Royalties: creatorRoyalties/{sha256(purchaseRef)} is the claim (PG
// purchase_ref unique key); royaltyStorePurchases/{storePurchaseId}
// sentinel { owner: legacy royalty id, royaltyId: doc id } is the second
// unique key. Award/reverse maintain itemSubmissions salesCount /
// totalCreditEarnedCents in-tx. Reversal is component-keyed
// (reversedUnits/reversedCents, migration 57); refundedAt stamps when
// the last component reverses.
//
// Purchases: purchases/{store}_{sha256(transactionId)} is the settle
// claim; id/legacyId mint from meta/purchaseSeq in-tx (PG bigserial;
// migrator seeds past the largest migrated id, steamOrderSeq precedent).
// storeRefunds/{store}_{sha256(txn)} is the refund tombstone;
// refundObligations/{store}_{hash}_{beneficiary}_{component}_{hash(src)}
// markers are the exactly-once clawback claims (migration 60). Revoke
// expires every lot carrying the purchaseId (collection-group inventory
// where purchaseId == id; index CG inventory(purchaseId)), reverses the
// store royalty, and claws pack / trade-in (tradeIns where purchaseId)
// / promo-bonus (promoUses where purchaseId) components. Indexes:
// tradeIns(purchaseId), promoUses(purchaseId), purchases(legacyId),
// gifts(fromId, createdAt) for the gift hourly limit, notes(fromId,
// createdAt) for visit note limits, referrals(inviterId, rewardRank)
// is not needed (rank scan is the inviter's referral set).
//
// Receipts: users/{id}/receipts/{sha256(requestId)} bound to actor + op
// + payload digest (same digest shape as PG command_receipts, so a
// migrated receipt replays identically); definite-no outcomes write no
// receipt, so a same-requestId retry re-evaluates.
//
// Transaction contract (store.ts): reads all precede writes. Each
// command reads its full read set first (users, lots, sentinels,
// counters, queries), decides, then applies a coalesced write plan.
// Ambient composition joins the caller's transaction; a command that
// decides a definite-no outcome writes nothing, so composed ambient
// transactions stay healthy (visitBeach relies on this).
//
// Known limits (overflow saga scope, plan §3.4/§5.2): revoke, admin
// refund, and tradeIn are each a single transaction whose write set
// scales with lots/components touched (tradeIn: 2 writes per lot take
// plus royalty-reversal writes, up to 20 lines), so a purchase or
// trade spanning very many lots can exceed the 500-write tx budget;
// routing that tail to a saga is future work. Every lot command also
// reads the user's full inventory subcollection in-tx (lotsTx), so
// read cost grows with total inventory size, not just lots touched.

import type { CollectionReference, DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import { BUCK, centsToBucks } from '../bucks.js';
import { promoBlockedFor, promoBonusCents, type Promo } from '../giftCards.js';
import { beachAllowance } from '../limits.js';
import { bucksIn, storeProductById, type Product } from '../products.js';
import { pullDay } from '../pulls.js';
import { ladderReward } from '../referrals.js';
import { isSection } from '../sections.js';
import { payloadDigest, royaltyCentsForUnit } from './pgEconomy.js';
import type {
  AdminQueries, CommandContext, Comms, CreatorOffer, Economy, Money,
} from './store.js';
import { StoreError } from './types.js';

type Doc = Record<string, unknown>;
type Snap = { exists: boolean; data: () => unknown };

export interface FirestoreLotsDeps {
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<Snap>;
  queryGet: (q: { get: () => Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> }) =>
    Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }>;
  userRef: (userId: string) => DocumentReference;
  beachRef: (beachId: string) => DocumentReference;
  validId: (id: string) => boolean;
  sha256: (s: string) => string;
  logId: (now: number, unique: string) => string;
  planInboxWrite: (a: {
    userId: string; userData: Doc; existing: Doc | null;
    ref: DocumentReference; fields: Doc; actorId: string | null;
    blocked: Set<string>; now: number;
  }) => { seq: number; apply: (tx: Transaction) => void };
  blockedSet: (userId: string, tx?: Transaction) => Promise<Set<string>>;
  inboxCol: (userId: string) => CollectionReference;
  /** Catalog offer reads inside the caller's tx (firestore.ts shapes). */
  offerForProductTx: (tx: Transaction, productId: string, itemId: string) => Promise<CreatorOffer | null>;
  offerByIdTx: (tx: Transaction, submissionId: string) => Promise<CreatorOffer | null>;
  priceAtTx: (tx: Transaction, submissionId: string, purchasedAt: number) => Promise<number>;
  ambientTx?: Transaction;
}

interface LotState {
  id: string;
  userId: string;
  data: Doc;
  /** quantity as planned (starts at the read quantity) */
  quantity: number;
  acquiredAt: number;
  expiresAt: number | null;
  isNew: boolean;
  dirty: boolean;
}

interface UserState {
  id: string;
  exists: boolean;
  data: Doc;
  creditCents: number;
  debtCents: number;
  bagTotals: Record<string, number> | null;
  patch: Doc;
  dirty: boolean;
}

const num = (v: unknown): number => Number(v ?? 0);
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function firestoreLots(db: Firestore, deps: FirestoreLotsDeps): {
  economy: Pick<Economy, 'giftItem' | 'tradeIn' | 'claimPull' | 'claimPaidPull' |
    'claimDigFind' | 'guideStep' | 'settleReferral' | 'claimReferral'>;
  money: Pick<Money, 'claimCreditPurchase' | 'creditPurchaseReceipt' |
    'settleStorePurchase' | 'settleWebOrder' | 'cancelWebOrder' |
    'settleSteamOrder' | 'revokePurchase'>;
  comms: Pick<Comms, 'visitBeach'>;
  admin: Pick<AdminQueries, 'refundPurchase'>;
} {
  const { runTx, userRef, beachRef, validId, sha256, logId } = deps;
  const inventoryCol = (userId: string) => userRef(userId).collection('inventory');
  const receiptsCol = (userId: string) => userRef(userId).collection('receipts');

  // ---------------------------------------------------------- write plan
  /** Coalesced write plan for one command: user-doc patches, lot writes,
      and one-off doc writes, applied after every read is done. */
  class Plan {
    users = new Map<string, UserState>();
    lots = new Map<string, LotState>();
    writes: ((tx: Transaction) => void)[] = [];
    private ledgerSeq = 0;
    /** Planned royalty reversals / submission counters, keyed so
        repeated takes/awards in one command accumulate instead of
        each overwriting from the same read snapshot. The write
        closure reads the final state at apply time. */
    royaltyReversals = new Map<string, { reversedUnits: number; reversedCents: number; refundedAt: number | null }>();
    submissionCounters = new Map<string, { salesCount: number; totalCreditEarnedCents: number }>();
    awardedRoyalties = new Set<string>();

    user(id: string, snap: Snap): UserState {
      let u = this.users.get(id);
      if (!u) {
        const data = (snap.data() as Doc | undefined) ?? {};
        u = {
          id, exists: snap.exists, data,
          creditCents: num(data.creditCents), debtCents: num(data.debtCents),
          bagTotals: (data.bagTotals as Record<string, number> | undefined) ?? null,
          patch: {}, dirty: false,
        };
        this.users.set(id, u);
      }
      return u;
    }

    /** Register a user's lots (read in-tx) and seed bagTotals from them
        when the migrator map is absent. Seeding assumes `lots` is the
        user's FULL inventory; partial registrations (revoke registers
        only purchase lots per owner) must pass seedBagTotals: false,
        or an absent map would be seeded partial and persisted. */
    registerLots(
      userId: string, lots: { id: string; data: Doc }[],
      opts: { seedBagTotals?: boolean } = {},
    ): LotState[] {
      const out: LotState[] = [];
      for (const l of lots) {
        const key = `${userId}/${l.id}`;
        let s = this.lots.get(key);
        if (!s) {
          s = {
            id: l.id, userId, data: l.data,
            quantity: num(l.data.quantity),
            acquiredAt: num(l.data.acquiredAt),
            expiresAt: optNum(l.data.expiresAt),
            isNew: false, dirty: false,
          };
          this.lots.set(key, s);
        }
        out.push(s);
      }
      const u = this.users.get(userId);
      if (u && u.exists && u.bagTotals === null && opts.seedBagTotals !== false) {
        const totals: Record<string, number> = {};
        for (const l of lots) {
          const q = num(l.data.quantity);
          if (q > 0) totals[String(l.data.itemId)] = (totals[String(l.data.itemId)] ?? 0) + q;
        }
        u.bagTotals = totals;
      }
      return out;
    }

    lotsOf(userId: string): LotState[] {
      return [...this.lots.values()].filter((l) => l.userId === userId);
    }

    private bagDelta(userId: string, itemId: string, delta: number): void {
      const u = this.users.get(userId);
      if (!u || !u.exists) return;
      if (u.bagTotals === null) u.bagTotals = {};
      u.bagTotals[itemId] = num(u.bagTotals[itemId]) + delta;
      u.dirty = true;
    }

    /** Grant quantity into a lot, consolidating only predicate-eligible
        provenance (migration 56). Returns the lot id. */
    grant(userId: string, g: {
      itemId: string; quantity: number; source: string; now: number;
      expiresAt?: number | null; purchaseId?: number | null;
      unitCents?: number | null; royaltyRef?: string | null;
    }): string {
      const expiresAt = g.expiresAt ?? null;
      const purchaseId = g.purchaseId ?? null;
      const unitCents = g.unitCents ?? null;
      const royaltyRef = g.royaltyRef ?? null;
      const eligible = g.itemId !== 'nautilus' && royaltyRef === null &&
        (g.source === 'pull' || g.source === 'reward' || g.source === 'event' ||
          (g.source === 'shop' && purchaseId === null && unitCents !== null));
      const sameProvenance = (l: LotState): boolean =>
        String(l.data.itemId) === g.itemId && String(l.data.source) === g.source &&
        optNum(l.data.expiresAt) === expiresAt &&
        optNum(l.data.purchaseId) === purchaseId &&
        optNum(l.data.unitCents) === unitCents &&
        ((l.data.royaltyRef as string | null) ?? null) === royaltyRef;
      if (eligible) {
        const match = this.lotsOf(userId).find(sameProvenance);
        if (match) {
          if (match.quantity === 0) match.acquiredAt = g.now;
          match.quantity += g.quantity;
          match.dirty = true;
          this.bagDelta(userId, g.itemId, g.quantity);
          return match.id;
        }
      }
      const identical = this.lotsOf(userId).filter(sameProvenance).length;
      const key = eligible
        ? `${userId}|${g.itemId}|${g.source}|${expiresAt}|${purchaseId}|${unitCents}|${royaltyRef}`
        : `${userId}|${g.itemId}|${g.source}|${expiresAt}|${purchaseId}|${unitCents}|${royaltyRef}|${g.now}|${identical}`;
      const id = `lot_${sha256(key).slice(0, 32)}`;
      const state: LotState = {
        id, userId,
        data: {
          itemId: g.itemId, quantity: g.quantity, source: g.source,
          acquiredAt: g.now, expiresAt, purchaseId, unitCents, royaltyRef,
        },
        quantity: g.quantity, acquiredAt: g.now, expiresAt,
        isNew: true, dirty: true,
      };
      this.lots.set(`${userId}/${id}`, state);
      this.bagDelta(userId, g.itemId, g.quantity);
      return id;
    }

    /** Decrement a specific lot (consume paths pick the lot first). */
    consume(lot: LotState, quantity: number): void {
      lot.quantity -= quantity;
      lot.dirty = true;
      this.bagDelta(lot.userId, String(lot.data.itemId), -quantity);
    }

    expire(lot: LotState, now: number): void {
      lot.expiresAt = now;
      lot.dirty = true;
    }

    private ledger(
      userId: string, kind: string, amountCents: number, ref: string, now: number,
      discriminator = '',
    ): void {
      // State-derived discriminator (resulting balance/debt, plus any
      // caller discriminator for zero-cent debits): a same-millisecond
      // repeat of the same kind/ref lands on a different doc, while a
      // tx-conflict retry replays the same planned state and id.
      const u = this.users.get(userId);
      const state = u ? `${u.creditCents}:${u.debtCents}` : '';
      const id = logId(now, `${kind}:${ref}:${userId}:${this.ledgerSeq++}:${state}:${discriminator}`);
      this.writes.push((tx) => {
        tx.set(userRef(userId).collection('creditLedger').doc(id), {
          kind, amountCents, ref, createdAt: now,
        });
      });
    }

    /** Debt-first credit (pgCredit). Returns the balance delta. */
    credit(userId: string, cents: number, kind: string, ref: string, now: number): number {
      const u = this.users.get(userId);
      if (!u || !u.exists || cents <= 0) return 0;
      const recovered = Math.min(u.debtCents, cents);
      const delta = cents - recovered;
      u.creditCents += delta;
      u.debtCents -= recovered;
      u.dirty = true;
      if (delta > 0) this.ledger(userId, kind, delta, ref, now);
      return delta;
    }

    /** Clawback (pgClawBack): shortfall becomes debt. */
    clawBack(userId: string, cents: number, kind: string, ref: string, now: number): void {
      const u = this.users.get(userId);
      if (!u || !u.exists || cents <= 0) return;
      const taken = Math.min(u.creditCents, cents);
      u.creditCents -= taken;
      u.debtCents += cents - taken;
      u.dirty = true;
      if (taken > 0) this.ledger(userId, kind, -taken, ref, now);
    }

    /** Spend debit + ledger (claimPaidPull / credit-shop statement).
        Caller checked the balance covers it. The ledger row is
        unconditional, as PG's claim statements insert it: a zero-cent
        debit (free claim, zero-price pull) still logs a 0 spend row.
        `discriminator` separates same-ms zero-cent repeats, whose
        resulting balance does not change. */
    debit(
      userId: string, cents: number, kind: string, ref: string, now: number,
      discriminator = '',
    ): void {
      const u = this.users.get(userId);
      if (!u || !u.exists) return;
      u.creditCents -= cents;
      u.dirty = true;
      this.ledger(userId, kind, cents === 0 ? 0 : -cents, ref, now, discriminator);
    }

    patchUser(userId: string, fields: Doc): void {
      const u = this.users.get(userId);
      if (!u || !u.exists) return;
      Object.assign(u.patch, fields);
      u.dirty = true;
    }

    apply(tx: Transaction): void {
      for (const lot of this.lots.values()) {
        if (!lot.dirty) continue;
        const ref = inventoryCol(lot.userId).doc(lot.id);
        if (lot.isNew) {
          tx.set(ref, { ...lot.data, quantity: lot.quantity, acquiredAt: lot.acquiredAt, expiresAt: lot.expiresAt });
        } else {
          tx.update(ref, { quantity: lot.quantity, acquiredAt: lot.acquiredAt, expiresAt: lot.expiresAt });
        }
      }
      for (const u of this.users.values()) {
        if (!u.dirty || !u.exists) continue;
        tx.update(userRef(u.id), {
          ...u.patch,
          creditCents: u.creditCents,
          debtCents: u.debtCents,
          ...(u.bagTotals !== null ? { bagTotals: u.bagTotals } : {}),
        });
      }
      for (const w of this.writes) w(tx);
    }
  }

  const lotsTx = async (tx: Transaction, userId: string): Promise<{ id: string; data: Doc }[]> => {
    if (!validId(userId)) return [];
    const snap = await tx.get(inventoryCol(userId));
    return snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
  };

  const numericId = (id: string): number | null => (/^-?\d+$/.test(id) ? Number(id) : null);
  /** PG lot order: acquired_at, then id (numeric legacy ids by value,
      minted lot_… ids after them — they are always the newer rows). */
  const lotOrder = (dir: 1 | -1) => (x: LotState, y: LotState): number => {
    const byAcquired = (x.acquiredAt - y.acquiredAt) * dir;
    if (byAcquired) return byAcquired;
    const nx = numericId(x.id);
    const ny = numericId(y.id);
    if (nx !== null && ny !== null) return (nx - ny) * dir;
    if (nx !== null) return -dir;
    if (ny !== null) return dir;
    return x.id.localeCompare(y.id) * dir;
  };
  const liveLots = (lots: LotState[], itemId: string, now: number): LotState[] =>
    lots.filter((l) => String(l.data.itemId) === itemId && l.quantity > 0 &&
      (l.expiresAt === null || l.expiresAt > now));

  // ---------------------------------------------------------- receipts
  type ReceiptRead =
    | { state: 'none' }
    | { state: 'replay'; result: Doc }
    | { state: 'conflict' };
  const readReceipt = async (
    tx: Transaction, userId: string, requestId: string, op: string, digest: string,
  ): Promise<ReceiptRead> => {
    const doc = await tx.get(receiptsCol(userId).doc(sha256(requestId)));
    if (!doc.exists) return { state: 'none' };
    const d = doc.data() as Doc;
    if (d.op !== op || d.payloadDigest !== digest || d.result === null || d.result === undefined) {
      return { state: 'conflict' };
    }
    return { state: 'replay', result: d.result as Doc };
  };
  const writeReceipt = (
    plan: Plan, userId: string, requestId: string, op: string, digest: string,
    actorId: string | null, result: Doc, now: number,
  ): void => {
    plan.writes.push((tx) => {
      tx.set(receiptsCol(userId).doc(sha256(requestId)), {
        userId, requestId, op, payloadDigest: digest, actorId, result, createdAt: now,
      });
    });
  };

  // ---------------------------------------------------------- royalties
  const royaltyRef = (purchaseRef: string) => db.collection('creatorRoyalties').doc(sha256(purchaseRef));

  /** Award plan (awardCreatorCredit): claim doc + sentinel, creator
      credit, submission counters. Reads (existing royalty/sentinel,
      creator user, submission) are the caller's read phase; this only
      plans writes. Returns false when the claim already exists. */
  const planAwardRoyalty = (plan: Plan, a: {
    offer: CreatorOffer; buyer: string; purchaseRef: string;
    storePurchaseId?: number; paidCents: number; now: number;
    units?: number; creditCents?: number;
    existing: Snap; sentinel: Snap | null; submission: Snap;
    royaltySeq: number | null;
  }): boolean => {
    const units = a.units ?? 1;
    if (a.paidCents <= 0) return false;
    if (a.offer.status !== 'approved' || a.buyer === a.offer.submitter_user_id) return false;
    if (a.existing.exists || a.sentinel?.exists) return false;
    if (plan.awardedRoyalties.has(a.purchaseRef)) return false;
    plan.awardedRoyalties.add(a.purchaseRef);
    const cents = a.creditCents ?? royaltyCentsForUnit(a.paidCents);
    const royaltyId = a.royaltySeq;
    plan.writes.push((tx) => {
      tx.set(royaltyRef(a.purchaseRef), {
        ...(royaltyId !== null ? { id: royaltyId, legacyId: royaltyId } : {}),
        submissionId: a.offer.id,
        creatorUserId: a.offer.submitter_user_id,
        buyerUserId: a.buyer,
        productId: a.offer.product_id,
        purchaseRef: a.purchaseRef,
        storePurchaseId: a.storePurchaseId ?? null,
        salePriceCents: a.paidCents,
        creditCents: cents,
        units,
        reversedUnits: 0,
        reversedCents: 0,
        refundedAt: null,
        createdAt: a.now,
      });
      if (a.storePurchaseId !== undefined) {
        tx.set(db.collection('royaltyStorePurchases').doc(String(a.storePurchaseId)), {
          owner: royaltyId !== null ? String(royaltyId) : sha256(a.purchaseRef),
          royaltyId: sha256(a.purchaseRef),
        });
      }
    });
    if (a.submission.exists) {
      let counters = plan.submissionCounters.get(a.offer.id);
      if (!counters) {
        const s = a.submission.data() as Doc;
        counters = { salesCount: num(s.salesCount), totalCreditEarnedCents: num(s.totalCreditEarnedCents) };
        plan.submissionCounters.set(a.offer.id, counters);
        const planned = counters;
        plan.writes.push((tx) => {
          tx.update(db.collection('itemSubmissions').doc(a.offer.id), { ...planned });
        });
      }
      counters.salesCount += units;
      counters.totalCreditEarnedCents += cents;
    }
    plan.credit(a.offer.submitter_user_id, cents, 'creator_royalty',
      royaltyId !== null ? String(royaltyId) : a.purchaseRef, a.now);
    return true;
  };

  /** Reverse plan (reverseRoyalty): component or full remainder.
      Over-reversal of a live royalty throws, as PG does; an already
      refunded royalty no-ops. Caller read royalty + submission +
      creator user in the read phase. */
  const planReverseRoyalty = (plan: Plan, a: {
    purchaseRef: string; royalty: Snap; submission: Snap; now: number;
    component?: { units: number; amountCents: number };
  }): void => {
    if (!a.royalty.exists) return;
    const r = a.royalty.data() as Doc;
    if (r.refundedAt !== null && r.refundedAt !== undefined) return;
    const units = num(r.units ?? 1);
    const planned = plan.royaltyReversals.get(a.purchaseRef);
    const reversedUnits = planned?.reversedUnits ?? num(r.reversedUnits);
    const creditCents = num(r.creditCents);
    const reversedCents = planned?.reversedCents ?? num(r.reversedCents);
    const revUnits = a.component?.units ?? units - reversedUnits;
    const revCents = a.component?.amountCents ?? creditCents - reversedCents;
    if (revUnits > units - reversedUnits || revCents > creditCents - reversedCents) {
      throw new Error(`royalty component over-reverses ${a.purchaseRef}`);
    }
    const submissionId = String(r.submissionId);
    let state = planned;
    if (!state) {
      state = { reversedUnits, reversedCents, refundedAt: null };
      plan.royaltyReversals.set(a.purchaseRef, state);
      const finalState = state;
      plan.writes.push((tx) => { tx.update(royaltyRef(a.purchaseRef), { ...finalState }); });
    }
    state.reversedUnits += revUnits;
    state.reversedCents += revCents;
    state.refundedAt = state.reversedUnits >= units ? a.now : null;
    if (a.submission.exists) {
      let counters = plan.submissionCounters.get(submissionId);
      if (!counters) {
        const s = a.submission.data() as Doc;
        counters = { salesCount: num(s.salesCount), totalCreditEarnedCents: num(s.totalCreditEarnedCents) };
        plan.submissionCounters.set(submissionId, counters);
        const plannedCounters = counters;
        plan.writes.push((tx) => {
          tx.update(db.collection('itemSubmissions').doc(submissionId), { ...plannedCounters });
        });
      }
      counters.salesCount -= revUnits;
      counters.totalCreditEarnedCents -= revCents;
    }
    plan.clawBack(String(r.creatorUserId), revCents, 'creator_royalty_refund',
      r.id !== undefined && r.id !== null ? String(r.id) : a.purchaseRef, a.now);
  };

  /** Read a royalty + its submission + creator user for a reversal. */
  const readRoyalty = async (tx: Transaction, purchaseRef: string) => {
    const royalty = await tx.get(royaltyRef(purchaseRef));
    if (!royalty.exists) return { royalty, submission: royalty, creator: royalty };
    const r = royalty.data() as Doc;
    const [submission, creator] = await Promise.all([
      tx.get(db.collection('itemSubmissions').doc(String(r.submissionId))),
      tx.get(userRef(String(r.creatorUserId))),
    ]);
    return { royalty, submission, creator };
  };

  /** meta counter mint (purchaseSeq / royaltySeq): read in the read
      phase, plan the increment. Absent counter starts at 1 — the
      migrator seeds it past migrated ids. */
  const planCounter = (plan: Plan, name: string, snap: Snap): number => {
    const next = snap.exists ? num((snap.data() as Doc).next ?? 1) : 1;
    plan.writes.push((tx) => {
      tx.set(db.collection('meta').doc(name), { next: next + 1 });
    });
    return next;
  };

  // ---------------------------------------------------------- gift

  /** Gift core shared by giftItem and visitBeach: reads + plans the
      lot move, gift log, unique owner, and inbox row. Caller registered
      both users in the plan and checked the merge/deletion fence.
      Definite-no outcomes plan nothing. */
  const planGift = async (tx: Transaction, plan: Plan, a: {
    from: string; to: string; toBeach: string; item: string;
    perHourLimit: number; now: number; inboxFields?: Doc;
  }): Promise<{ status: 'sent'; inboxId: string } | { status: 'not-owned' | 'blocked' | 'rate-limited' }> => {
    const to = plan.users.get(a.to)!;
    const [blockDoc, giftsSnap, fromLotsRaw, toLotsRaw, blocked, uniqueDoc] = await Promise.all([
      tx.get(userRef(a.to).collection('blocks').doc(a.from)),
      tx.get(db.collection('gifts').where('fromId', '==', a.from).where('createdAt', '>', a.now - 3600000)),
      lotsTx(tx, a.from),
      lotsTx(tx, a.to),
      deps.blockedSet(a.to, tx),
      tx.get(db.collection('uniqueItems').doc(a.item)),
    ]);
    if (blockDoc.exists) return { status: 'blocked' } as const;
    if (giftsSnap.docs.length >= a.perHourLimit) return { status: 'rate-limited' } as const;
    const fromLots = plan.registerLots(a.from, fromLotsRaw);
    plan.registerLots(a.to, toLotsRaw);
    if (a.item === 'pier' || isSection(a.item)) {
      const beaches = await tx.get(db.collection('beaches').where('owner_id', '==', a.from));
      const owned = liveLots(fromLots, a.item, a.now).reduce((n, l) => n + l.quantity, 0);
      let placed = 0;
      for (const b of beaches.docs) {
        const d = b.data() as Doc;
        if (a.item === 'pier') { if (d.pier_attached) placed++; }
        else placed += (d.sections ? String(d.sections).split(',') : []).filter((s) => s === a.item).length;
      }
      if (owned <= placed) return { status: 'not-owned' } as const;
    }
    const giver = liveLots(fromLots, a.item, a.now).sort(lotOrder(1))[0];
    if (!giver) return { status: 'not-owned' } as const;
    plan.consume(giver, 1);
    const purchaseId = optNum(giver.data.purchaseId);
    plan.grant(a.to, {
      itemId: a.item, quantity: 1, source: 'gift', now: a.now,
      expiresAt: giver.expiresAt, purchaseId,
      unitCents: optNum(giver.data.unitCents),
      royaltyRef: (giver.data.royaltyRef as string | null) ??
        (purchaseId !== null ? `store:${purchaseId}` : `credit:${giver.id}`),
    });
    const giftLogId = logId(a.now, `gift:${a.from}:${a.to}:${a.item}:${giftsSnap.docs.length}`);
    plan.writes.push((tx2) => {
      tx2.set(db.collection('gifts').doc(giftLogId), {
        fromId: a.from, toId: a.to, itemId: a.item, createdAt: a.now,
      });
      if (uniqueDoc.exists && (uniqueDoc.data() as Doc).ownerId === a.from) {
        tx2.update(db.collection('uniqueItems').doc(a.item), { ownerId: a.to });
      }
    });
    const inbox = deps.planInboxWrite({
      userId: a.to, userData: to.data, existing: null,
      ref: deps.inboxCol(a.to).doc(`seq_${String(num(to.data.inboxSeq) + 1).padStart(12, '0')}`),
      fields: a.inboxFields ?? { kind: 'gift', beachId: a.toBeach, itemId: a.item, shells: null, noteId: null, payload: {} },
      actorId: a.from, blocked, now: a.now,
    });
    const inboxSeq = inbox.seq;
    plan.writes.push((tx2) => inbox.apply(tx2));
    return { status: 'sent', inboxId: String(inboxSeq) } as const;
  };

  const giftItem: Economy['giftItem'] = async (ctx, a) => {
    const digest = payloadDigest('economy.giftItem', ctx.actorId ?? a.from,
      { from: a.from, to: a.to, toBeach: a.toBeach, item: a.item });
    return runTx('economy.giftItem', async (tx) => {
      const plan = new Plan();
      const [fromDoc, toDoc] = await Promise.all([tx.get(userRef(a.from)), tx.get(userRef(a.to))]);
      const from = plan.user(a.from, fromDoc);
      const to = plan.user(a.to, toDoc);
      // Merge/deletion fence: either party frozen/missing masks as blocked.
      if (!from.exists || !to.exists ||
        from.data.mergeState != null || to.data.mergeState != null ||
        from.data.deletionState != null || to.data.deletionState != null) {
        return { status: 'blocked' } as const;
      }
      if (ctx.requestId) {
        const receipt = await readReceipt(tx, a.from, ctx.requestId, 'economy.giftItem', digest);
        if (receipt.state === 'conflict') return { status: 'request-conflict' } as const;
        if (receipt.state === 'replay') {
          return { status: 'sent', inboxId: String(receipt.result.inboxId), replayed: true } as const;
        }
      }
      const gift = await planGift(tx, plan, { ...a, now: ctx.now });
      if (gift.status !== 'sent') return gift;
      const inboxSeq = Number(gift.inboxId);
      if (ctx.requestId) {
        writeReceipt(plan, a.from, ctx.requestId, 'economy.giftItem', digest,
          ctx.actorId ?? a.from, { inboxId: String(inboxSeq) }, ctx.now);
      }
      plan.apply(tx);
      return { status: 'sent', inboxId: String(inboxSeq), replayed: false } as const;
    });
  };

  // ---------------------------------------------------------- trade-in
  const tradeIn: Economy['tradeIn'] = async (ctx, a) => {
    const digest = payloadDigest('economy.tradeIn', ctx.actorId ?? a.userId, {
      userId: a.userId, lines: a.lines.map((l) => ({ item: l.item, quantity: l.quantity })),
    });
    return runTx('economy.tradeIn', async (tx) => {
      const plan = new Plan();
      const userDoc = await tx.get(userRef(a.userId));
      const user = plan.user(a.userId, userDoc);
      if (ctx.requestId) {
        const receipt = await readReceipt(tx, a.userId, ctx.requestId, 'economy.tradeIn', digest);
        if (receipt.state === 'conflict') return { status: 'request-conflict' } as const;
        if (receipt.state === 'replay') {
          return {
            status: 'traded',
            lines: receipt.result.lines as { item: string; quantity: number; cents: number }[],
            balanceCents: num(receipt.result.balanceCents),
            replayed: true,
          } as const;
        }
      }
      const [lotsRaw, beachesSnap, ...uniqueDocs] = await Promise.all([
        lotsTx(tx, a.userId),
        tx.get(db.collection('beaches').where('owner_id', '==', a.userId)),
        ...a.lines.map((l) => tx.get(db.collection('uniqueItems').doc(l.item))),
      ]);
      for (let i = 0; i < a.lines.length; i++) {
        if (uniqueDocs[i].exists) return { status: 'not-tradeable', item: a.lines[i].item } as const;
      }
      const lots = plan.registerLots(a.userId, lotsRaw);
      // Placed counts across ALL beaches (itemsElsewhere NO_BEACH quirk).
      const placed: Record<string, number> = {};
      let piers = 0;
      for (const b of beachesSnap.docs) {
        const d = b.data() as Doc;
        for (const [k, v] of Object.entries((d.items as Record<string, number>) ?? {})) {
          placed[k] = (placed[k] ?? 0) + num(v);
        }
        if (d.pier_attached) piers++;
        for (const t of d.sections ? String(d.sections).split(',') : []) {
          placed[t] = (placed[t] ?? 0) + 1;
        }
      }
      if (piers) placed.pier = (placed.pier ?? 0) + piers;
      for (const { item, quantity } of a.lines) {
        const owned = liveLots(lots, item, ctx.now).reduce((n, l) => n + l.quantity, 0);
        let free: number;
        if (item === 'beach') {
          const allowanceQty = lots
            .filter((l) => String(l.data.itemId) === 'beach' &&
              (l.expiresAt === null || l.expiresAt > ctx.now))
            .reduce((n, l) => n + l.quantity, 0);
          free = Math.min(owned, beachAllowance(allowanceQty) - beachesSnap.docs.length);
        } else {
          free = owned - (placed[item] ?? 0);
        }
        if (free < quantity) {
          return {
            status: 'short', item, free: Math.max(0, free),
            reason: free > 0 ? 'only' : item === 'beach' ? 'beach-in-use' : 'placed',
          } as const;
        }
      }
      // Plan consumption newest-first; collect royalty reversals to read.
      interface Take { lot: LotState; take: number; unit: number; item: string }
      const takes: Take[] = [];
      const lines: { item: string; quantity: number; cents: number }[] = [];
      for (const { item, quantity, listCents } of a.lines) {
        let left = quantity;
        let cents = 0;
        for (const lot of liveLots(lots, item, ctx.now).sort(lotOrder(-1))) {
          if (left <= 0) break;
          const take = Math.min(left, lot.quantity);
          const unit = lot.data.unitCents === null || lot.data.unitCents === undefined
            ? listCents : num(lot.data.unitCents);
          takes.push({ lot, take, unit, item });
          cents += unit * take;
          left -= take;
        }
        lines.push({ item, quantity, cents });
      }
      const royaltyRefOf = (lot: LotState): string =>
        (lot.data.royaltyRef as string | null) ??
        (optNum(lot.data.purchaseId) !== null
          ? `store:${optNum(lot.data.purchaseId)}` : `credit:${lot.id}`);
      const reversalRefs = [...new Set(takes.map((t) => royaltyRefOf(t.lot)))];
      const royaltyReads = new Map<string, Awaited<ReturnType<typeof readRoyalty>>>();
      for (const ref of reversalRefs) royaltyReads.set(ref, await readRoyalty(tx, ref));
      for (const read of royaltyReads.values()) {
        if (read.royalty.exists) {
          plan.user(String((read.royalty.data() as Doc).creatorUserId), read.creator);
        }
      }
      for (const t of takes) {
        const lotQtyBefore = t.lot.quantity;
        plan.consume(t.lot, t.take);
        // Lot quantity before + balance/debt discriminate a same-ms
        // repeat trade of the same lot/take/unit (the first trade
        // moved all three, unless it was worth 0 — then the doc it
        // would overwrite is identical and clawback loses nothing).
        const tradeId = logId(ctx.now,
          `trade:${a.userId}:${t.lot.id}:${t.take}:${t.unit}:${lotQtyBefore}:${user.creditCents}:${user.debtCents}`);
        const purchaseId = optNum(t.lot.data.purchaseId);
        plan.writes.push((tx2) => {
          tx2.set(db.collection('tradeIns').doc(tradeId), {
            userId: a.userId,
            inventoryId: numericId(t.lot.id) ?? t.lot.id,
            itemId: t.item, quantity: t.take, valueCents: t.unit * t.take,
            purchaseId, createdAt: ctx.now,
          });
        });
        const ref = royaltyRefOf(t.lot);
        const read = royaltyReads.get(ref)!;
        if (ref.startsWith('credit-agg:')) {
          if (t.lot.data.unitCents !== null && t.lot.data.unitCents !== undefined &&
            num(t.lot.data.unitCents) > 0) {
            planReverseRoyalty(plan, {
              purchaseRef: ref, royalty: read.royalty, submission: read.submission,
              now: ctx.now,
              component: { units: t.take, amountCents: t.take * royaltyCentsForUnit(num(t.lot.data.unitCents)) },
            });
          }
        } else if (t.take === lotQtyBefore) {
          planReverseRoyalty(plan, {
            purchaseRef: ref, royalty: read.royalty, submission: read.submission, now: ctx.now,
          });
        }
      }
      for (const line of lines) plan.credit(a.userId, line.cents, 'trade_in', line.item, ctx.now);
      if (ctx.requestId) {
        writeReceipt(plan, a.userId, ctx.requestId, 'economy.tradeIn', digest,
          ctx.actorId ?? a.userId, { lines, balanceCents: user.creditCents }, ctx.now);
      }
      plan.apply(tx);
      return { status: 'traded', lines, balanceCents: user.creditCents, replayed: false } as const;
    });
  };

  // ---------------------------------------------------------- credit shop
  const creditPurchaseReceiptTx = async (tx: Transaction, ctx: CommandContext, a: Parameters<Money['creditPurchaseReceipt']>[1]) => {
    if (!ctx.requestId) throw new StoreError('conflict', 'money.claimCreditPurchase requires ctx.requestId');
    const digest = payloadDigest('money.claimCreditPurchase', ctx.actorId ?? null, a.payload);
    const read = async () => {
      const [receipt, order, userDoc] = await Promise.all([
        tx.get(receiptsCol(a.userId).doc(sha256(ctx.requestId!))),
        tx.get(userRef(a.userId).collection('creditShopOrders').doc(ctx.requestId!)),
        tx.get(userRef(a.userId)),
      ]);
      const balance = num((userDoc.data() as Doc | undefined)?.creditCents);
      if (receipt.exists) {
        const d = receipt.data() as Doc;
        if (d.op !== 'money.claimCreditPurchase' || d.payloadDigest !== digest || d.result == null) {
          return { status: 'request-conflict' } as const;
        }
        const result = d.result as Doc;
        return {
          status: 'already', paidCents: num(result.paidCents),
          discountCents: num(result.discountCents), creditCents: balance,
        } as const;
      }
      if (!order.exists) return null;
      const o = order.data() as Doc;
      if (String(o.productId) !== a.ref || (o.promoCode ?? null) !== null) {
        return { status: 'request-conflict' } as const;
      }
      if (a.freeOnly && num(o.paidCents) !== 0) return { status: 'request-conflict' } as const;
      return {
        status: 'already', paidCents: num(o.paidCents),
        discountCents: num(o.discountCents), creditCents: balance,
      } as const;
    };
    return read();
  };
  const creditPurchaseReceipt: Money['creditPurchaseReceipt'] = async (ctx, a) =>
    deps.ambientTx ? creditPurchaseReceiptTx(deps.ambientTx, ctx, a)
      : runTx('money.creditPurchaseReceipt', (tx) => creditPurchaseReceiptTx(tx, ctx, a));

  const claimCreditPurchase: Money['claimCreditPurchase'] = async (ctx, a) => {
    if (!ctx.requestId) throw new StoreError('conflict', 'money.claimCreditPurchase requires ctx.requestId');
    const requestId = ctx.requestId;
    const digest = payloadDigest('money.claimCreditPurchase', ctx.actorId ?? null, a.payload);
    return runTx('money.claimCreditPurchase', async (tx) => {
      const plan = new Plan();
      const lockIds = [...new Set([a.userId, ...a.royalties.map((r) => r.creatorId)])].sort();
      const userDocs = await Promise.all(lockIds.map((id) => tx.get(userRef(id))));
      lockIds.forEach((id, i) => plan.user(id, userDocs[i]));
      const buyer = plan.users.get(a.userId)!;
      const prior = await creditPurchaseReceiptTx(tx, ctx, a);
      if (prior) {
        if (prior.status === 'already') {
          const receipt = await readReceipt(tx, a.userId, requestId, 'money.claimCreditPurchase', digest);
          if (receipt.state === 'none') {
            writeReceipt(plan, a.userId, requestId, 'money.claimCreditPurchase', digest,
              ctx.actorId ?? null,
              { paidCents: prior.paidCents, discountCents: prior.discountCents }, ctx.now);
            plan.apply(tx);
          }
        }
        return prior;
      }
      if (buyer.creditCents < a.paidCents) {
        // PG checks the balance first: a missing buyer reads as 0, so
        // a priced claim answers insufficient, not conflict.
        return { status: 'insufficient', neededCents: a.paidCents, availableCents: buyer.creditCents } as const;
      }
      if (!buyer.exists) {
        // Zero-price ghost: PG's debit statement grants nothing and
        // conflicts — never mint lots/receipt under a ghost user.
        throw new StoreError('conflict', 'money.claimCreditPurchase buyer does not exist');
      }
      const [lotsRaw, royaltySeqDoc, ...royaltyReads] = await Promise.all([
        lotsTx(tx, a.userId),
        tx.get(db.collection('meta').doc('royaltySeq')),
        ...a.royalties.map(async (r) => {
          const [existing, submission] = await Promise.all([
            tx.get(royaltyRef(r.ref)),
            tx.get(db.collection('itemSubmissions').doc(r.offerId)),
          ]);
          return { existing, submission };
        }),
      ]);
      plan.registerLots(a.userId, lotsRaw);
      let royaltySeq = royaltySeqDoc.exists ? num((royaltySeqDoc.data() as Doc).next ?? 1) : 1;
      const royaltySeqStart = royaltySeq;
      plan.debit(a.userId, a.paidCents, 'spend', a.ref, ctx.now, requestId);
      for (const g of a.grant) {
        plan.grant(a.userId, {
          itemId: g.item, quantity: g.quantity, source: 'shop', now: ctx.now,
          unitCents: g.unitCents,
          // Creator lots carry the aggregated ref; a mergeable row has
          // none. A non-mergeable row without a ref is a creator row
          // whose ref PG synthesizes as credit:{row id} — here the
          // deterministic lot key stands in (unique per grant).
          royaltyRef: g.mergeable ? null
            : g.royaltyRef ?? `credit:lot_${sha256(`${a.userId}|${g.item}|${g.unitCents}|${ctx.now}|${requestId}`).slice(0, 32)}`,
        });
      }
      a.royalties.forEach((r, i) => {
        const awarded = planAwardRoyalty(plan, {
          offer: {
            id: r.offerId, submitter_user_id: r.creatorId, product_id: r.productId,
            item_id: '', approved_price_cents: null, for_sale: false,
            status: r.offerStatus as CreatorOffer['status'],
          },
          buyer: a.userId, purchaseRef: r.ref, paidCents: r.paidCents, now: ctx.now,
          units: r.units, creditCents: r.creditCents,
          existing: royaltyReads[i].existing, sentinel: null,
          submission: royaltyReads[i].submission,
          royaltySeq,
        });
        if (awarded) royaltySeq++;
      });
      if (royaltySeq !== royaltySeqStart) {
        const next = royaltySeq;
        plan.writes.push((tx2) => { tx2.set(db.collection('meta').doc('royaltySeq'), { next }); });
      }
      plan.writes.push((tx2) => {
        tx2.set(userRef(a.userId).collection('creditShopOrders').doc(requestId), {
          userId: a.userId, requestId, productId: a.ref, promoCode: null,
          paidCents: a.paidCents, discountCents: 0,
        });
      });
      writeReceipt(plan, a.userId, requestId, 'money.claimCreditPurchase', digest,
        ctx.actorId ?? null, { paidCents: a.paidCents, discountCents: 0 }, ctx.now);
      plan.apply(tx);
      return {
        status: 'granted', paidCents: a.paidCents, discountCents: 0,
        creditCents: buyer.creditCents,
      } as const;
    });
  };


  // ---------------------------------------------------------- purchases
  const purchaseRef = (store: string, transactionId: string) =>
    db.collection('purchases').doc(`${store}_${sha256(transactionId)}`);
  const tombstoneRef = (store: string, transactionId: string) =>
    db.collection('storeRefunds').doc(`${store}_${sha256(transactionId)}`);

  const planGrantPurchase = (plan: Plan, buyerId: string, purchaseId: number, product: Product, now: number): void => {
    const bucks = bucksIn(product);
    if (bucks > 0) plan.credit(buyerId, bucks * BUCK, 'pack', `purchase:${purchaseId}`, now);
    for (const g of product.grants.filter((x) => x.item !== 'bucks')) {
      plan.grant(buyerId, {
        itemId: g.item, quantity: g.quantity, source: 'shop', now, purchaseId,
      });
    }
  };

  /** Checkout royalty reads + plan (awardCheckoutCreatorCredit /
      settleStorePurchase awardCreator): offer must match the product's
      single non-beach grant. Caller already read buyer + lots. */
  const planCheckoutRoyalty = async (tx: Transaction, plan: Plan, a: {
    buyerId: string; product: Product; purchaseId: number; now: number;
    offer: CreatorOffer | null; paidCents: number;
  }): Promise<void> => {
    const offer = a.offer;
    if (!offer) return;
    if (a.product.grants.length !== 1 || a.product.grants[0].item === 'beach') return;
    if (offer.product_id !== a.product.id || offer.item_id !== a.product.grants[0].item) return;
    const purchaseRefStr = `store:${a.purchaseId}`;
    const [existing, sentinel, submission, creatorDoc, royaltySeqDoc] = await Promise.all([
      tx.get(royaltyRef(purchaseRefStr)),
      tx.get(db.collection('royaltyStorePurchases').doc(String(a.purchaseId))),
      tx.get(db.collection('itemSubmissions').doc(offer.id)),
      tx.get(userRef(offer.submitter_user_id)),
      tx.get(db.collection('meta').doc('royaltySeq')),
    ]);
    plan.user(offer.submitter_user_id, creatorDoc);
    const royaltySeq = royaltySeqDoc.exists ? num((royaltySeqDoc.data() as Doc).next ?? 1) : 1;
    const awarded = planAwardRoyalty(plan, {
      offer, buyer: a.buyerId, purchaseRef: purchaseRefStr,
      storePurchaseId: a.purchaseId, paidCents: a.paidCents, now: a.now,
      existing, sentinel, submission, royaltySeq,
    });
    if (awarded) {
      plan.writes.push((tx2) => {
        tx2.set(db.collection('meta').doc('royaltySeq'), { next: royaltySeq + 1 });
      });
    }
  };

  /** Revoke effects (revokeEffects): expire purchase lots, reverse the
      store royalty, claw component obligations exactly once. Reads
      everything, then plans; caller applies. */
  const planRevokeEffects = async (tx: Transaction, plan: Plan, a: {
    store: string; transactionId: string;
    purchase: { id: number; userId: string; productId: string }; now: number;
  }): Promise<void> => {
    const purchaseId = a.purchase.id;
    const [lotsSnap, tradeSnap, promoSnap, royaltyRead] = await Promise.all([
      tx.get(db.collectionGroup('inventory').where('purchaseId', '==', purchaseId)),
      tx.get(db.collection('tradeIns').where('purchaseId', '==', purchaseId)),
      tx.get(db.collection('promoUses').where('purchaseId', '==', purchaseId)),
      readRoyalty(tx, `store:${purchaseId}`),
    ]);
    // Register lot owners + component beneficiaries + creator.
    interface Component { beneficiaryId: string; component: string; sourceRef: string; cents: number; kind: string }
    const components: Component[] = [];
    const product = storeProductById(a.purchase.productId);
    const bucks = product ? bucksIn(product) : 0;
    if (bucks > 0) {
      components.push({
        beneficiaryId: a.purchase.userId, component: 'pack',
        sourceRef: `purchase:${purchaseId}`, cents: bucks * BUCK, kind: 'pack_refund',
      });
    }
    const tradedBy = new Map<string, number>();
    for (const d of tradeSnap.docs) {
      const t = d.data() as Doc;
      tradedBy.set(String(t.userId), (tradedBy.get(String(t.userId)) ?? 0) + num(t.valueCents));
    }
    for (const beneficiaryId of [...tradedBy.keys()].sort()) {
      components.push({
        beneficiaryId, component: 'trade_in', sourceRef: `purchase:${purchaseId}`,
        cents: tradedBy.get(beneficiaryId)!, kind: 'trade_in_refund',
      });
    }
    const promoUses = promoSnap.docs
      .map((d) => ({ id: d.id, data: d.data() as Doc }))
      .filter((u) => u.data.bonusCents !== null && u.data.bonusCents !== undefined)
      .sort((x, y) => x.id.localeCompare(y.id));
    for (const u of promoUses) {
      components.push({
        beneficiaryId: String(u.data.userId), component: 'promo_bonus',
        sourceRef: `promo_use:${u.data.id ?? u.id}`, cents: num(u.data.bonusCents),
        kind: 'promo_bonus_refund',
      });
    }
    const obligationId = (c: Component): string =>
      `${a.store}_${sha256(a.transactionId)}_${c.beneficiaryId}_${c.component}_${sha256(c.sourceRef)}`;
    const userIds = new Set<string>([
      a.purchase.userId,
      ...components.map((c) => c.beneficiaryId),
      ...lotsSnap.docs.map((d) => d.ref.path.split('/')[1]),
    ]);
    if (royaltyRead.royalty.exists) {
      userIds.add(String((royaltyRead.royalty.data() as Doc).creatorUserId));
    }
    const [userDocs, obligationDocs] = await Promise.all([
      Promise.all([...userIds].map(async (id) => ({ id, doc: await tx.get(userRef(id)) }))),
      Promise.all(components.map((c) => tx.get(db.collection('refundObligations').doc(obligationId(c))))),
    ]);
    for (const { id, doc } of userDocs) plan.user(id, doc);
    // Expire every lot carrying the purchase, any owner. bagTotals is
    // quantity-based (migrator definition), so expiry does not move it.
    const lotsByOwner = new Map<string, { id: string; data: Doc }[]>();
    for (const d of lotsSnap.docs) {
      const owner = d.ref.path.split('/')[1];
      const list = lotsByOwner.get(owner) ?? [];
      list.push({ id: d.id, data: d.data() as Doc });
      lotsByOwner.set(owner, list);
    }
    for (const [owner, lots] of lotsByOwner) {
      // Partial lot set (purchase lots only): never seed bagTotals.
      for (const lot of plan.registerLots(owner, lots, { seedBagTotals: false })) {
        plan.expire(lot, a.now);
      }
    }
    planReverseRoyalty(plan, {
      purchaseRef: `store:${purchaseId}`, royalty: royaltyRead.royalty,
      submission: royaltyRead.submission, now: a.now,
    });
    components.forEach((c, i) => {
      if (obligationDocs[i].exists) return;
      plan.writes.push((tx2) => {
        tx2.set(db.collection('refundObligations').doc(obligationId(c)), {
          store: a.store, transactionId: a.transactionId,
          beneficiaryId: c.beneficiaryId, component: c.component,
          sourceRef: c.sourceRef, cents: c.cents, createdAt: a.now,
        });
      });
      plan.clawBack(c.beneficiaryId, c.cents, c.kind, `purchase:${purchaseId}`, a.now);
    });
  };

  const planRevoke = async (
    tx: Transaction, plan: Plan, store: string, transactionId: string, now: number,
  ): Promise<'revoked' | 'already' | 'unknown'> => {
    const [tombstone, purchase] = await Promise.all([
      tx.get(tombstoneRef(store, transactionId)),
      tx.get(purchaseRef(store, transactionId)),
    ]);
    if (!tombstone.exists) {
      plan.writes.push((tx2) => {
        tx2.set(tombstoneRef(store, transactionId), { store, transactionId, refundedAt: now });
      });
    }
    if (!purchase.exists) return 'unknown';
    const p = purchase.data() as Doc;
    if (p.refundedAt !== null && p.refundedAt !== undefined) return 'already';
    plan.writes.push((tx2) => {
      tx2.update(purchaseRef(store, transactionId), { refundedAt: now });
    });
    await planRevokeEffects(tx, plan, {
      store, transactionId, now,
      purchase: { id: num(p.id ?? p.legacyId), userId: String(p.userId), productId: String(p.productId) },
    });
    return 'revoked';
  };

  const revokePurchaseTx = async (
    tx: Transaction, store: string, transactionId: string, now: number,
  ): Promise<'revoked' | 'already' | 'unknown'> => {
    const plan = new Plan();
    const outcome = await planRevoke(tx, plan, store, transactionId, now);
    plan.apply(tx);
    return outcome;
  };

  const revokePurchase: Money['revokePurchase'] = async (ctx, a) =>
    runTx('money.revokePurchase', (tx) => revokePurchaseTx(tx, a.store, a.transactionId, ctx.now));

  const settleStorePurchase: Money['settleStorePurchase'] = async (ctx, a) => {
    const product = storeProductById(a.productId)!;
    const now = ctx.now;
    return runTx('money.settleStorePurchase', async (tx) => {
      const plan = new Plan();
      // Merge fence + absorbed-buyer redirect to the survivor.
      let buyerId = a.userId;
      let buyerDoc = await tx.get(userRef(buyerId));
      for (let hop = 0; ; hop++) {
        if (buyerDoc.exists) {
          if ((buyerDoc.data() as Doc).mergeState != null) throw new Error('account merge in progress');
          break;
        }
        if (hop >= 10) throw new Error('account no longer exists');
        const merges = await tx.get(db.collection('accountMerges').where('absorbedId', '==', buyerId));
        const done = merges.docs
          .map((d) => d.data() as Doc)
          .filter((m) => m.state === 'done')
          .sort((x, y) => num(y.completedAt) - num(x.completedAt) || num(y.createdAt) - num(x.createdAt));
        if (!done.length) throw new Error('account no longer exists');
        buyerId = String(done[0].survivorId);
        buyerDoc = await tx.get(userRef(buyerId));
      }
      plan.user(buyerId, buyerDoc);
      const [purchase, tombstone, lotsRaw, purchaseSeqDoc] = await Promise.all([
        tx.get(purchaseRef(a.store, a.transactionId)),
        tx.get(tombstoneRef(a.store, a.transactionId)),
        lotsTx(tx, buyerId),
        tx.get(db.collection('meta').doc('purchaseSeq')),
      ]);
      if (purchase.exists) {
        return { status: 'already', purchaseId: null, ownerId: String((purchase.data() as Doc).userId) } as const;
      }
      if (tombstone.exists) return { status: 'refunded', purchaseId: null, ownerId: null } as const;
      plan.registerLots(buyerId, lotsRaw);
      const purchaseId = planCounter(plan, 'purchaseSeq', purchaseSeqDoc);
      plan.writes.push((tx2) => {
        tx2.set(purchaseRef(a.store, a.transactionId), {
          id: purchaseId, legacyId: purchaseId, userId: buyerId, store: a.store,
          transactionId: a.transactionId, productId: product.id,
          environment: a.environment, purchasedAt: a.purchasedAt,
          grantedAt: now, refundedAt: null,
        });
      });
      planGrantPurchase(plan, buyerId, purchaseId, product, now);
      if (a.awardCreator && product.grants.length === 1 && product.grants[0].item !== 'beach') {
        const offer = await deps.offerForProductTx(tx, product.id, product.grants[0].item);
        if (offer) {
          const paidCents = await deps.priceAtTx(tx, offer.id, a.purchasedAt);
          await planCheckoutRoyalty(tx, plan, { buyerId, product, purchaseId, now, offer, paidCents });
        }
      }
      plan.apply(tx);
      return { status: 'granted', purchaseId: String(purchaseId), ownerId: buyerId } as const;
    });
  };

  /** Promo claim inside a settle tx (pgClaimPromoTx): reads promo +
      claim, plans use/claim/counter/credit or returns the error. */
  const planClaimPromo = async (tx: Transaction, plan: Plan, a: {
    userId: string; code: string;
    pack: { productId: string; purchaseId: number; packBucks: number };
    now: number;
  }): Promise<{ bonusCents: number } | { error: string }> => {
    const promoRef = db.collection('promoCodes').doc(a.code);
    const claimRef = db.collection('promoUseClaims').doc(`${a.code}_${a.userId}`);
    const [promoDoc, claimDoc] = await Promise.all([tx.get(promoRef), tx.get(claimRef)]);
    if (!promoDoc.exists) return { error: "that code isn't valid" };
    const d = promoDoc.data() as Doc;
    const promo: Promo = {
      code: a.code, kind: d.kind as Promo['kind'], value: num(d.value),
      appliesTo: (d.appliesTo as string | null) ?? null,
      maxUses: optNum(d.maxUses), uses: num(d.uses),
      active: Boolean(d.active), expiresAt: optNum(d.expiresAt),
    };
    const why = promoBlockedFor(promo, a.pack.productId, a.now);
    if (why) return { error: why };
    if (claimDoc.exists) return { error: 'you’ve already used that code' };
    const bonus = promoBonusCents(promo, a.pack.packBucks);
    if (bonus <= 0) return { error: 'that code has nothing to give here' };
    const useId = logId(a.now, `${a.code}:${a.userId}`);
    plan.writes.push((tx2) => {
      tx2.set(db.collection('promoUses').doc(useId), {
        code: a.code, userId: a.userId, productId: a.pack.productId,
        discountCents: 0, bonusCents: bonus, purchaseId: a.pack.purchaseId,
        createdAt: a.now,
      });
      tx2.set(claimRef, { owner: useId });
      tx2.update(promoRef, { uses: promo.uses + 1 });
    });
    plan.credit(a.userId, bonus, 'promo_bonus', `promo:${a.code}`, a.now);
    return { bonusCents: bonus };
  };

  const settleWebOrder: Money['settleWebOrder'] = async (ctx, a) => {
    const now = ctx.now;
    return runTx('money.settleWebOrder', async (tx) => {
      const plan = new Plan();
      const orderDoc = await tx.get(db.collection('webOrders').doc(a.orderId));
      if (!orderDoc.exists) return { status: 'already', promo: null } as const;
      const order = orderDoc.data() as Doc;
      if (String(order.status) !== 'created') return { status: 'already', promo: null } as const;
      const buyerId = String(order.userId);
      const [buyerDoc, purchase, lotsRaw, purchaseSeqDoc] = await Promise.all([
        tx.get(userRef(buyerId)),
        tx.get(purchaseRef(a.provider, a.providerOrderId)),
        lotsTx(tx, buyerId),
        tx.get(db.collection('meta').doc('purchaseSeq')),
      ]);
      if (!buyerDoc.exists || (buyerDoc.data() as Doc).mergeState != null) {
        throw new Error('account merge in progress');
      }
      plan.user(buyerId, buyerDoc);
      if (purchase.exists) return { status: 'already', promo: null } as const;
      const product = storeProductById(String(order.productId))!;
      plan.registerLots(buyerId, lotsRaw);
      const purchaseId = planCounter(plan, 'purchaseSeq', purchaseSeqDoc);
      plan.writes.push((tx2) => {
        tx2.set(purchaseRef(a.provider, a.providerOrderId), {
          id: purchaseId, legacyId: purchaseId, userId: buyerId, store: a.provider,
          transactionId: a.providerOrderId, productId: product.id,
          environment: a.testPayment ? 'Sandbox' : 'Production',
          purchasedAt: now, grantedAt: now, refundedAt: null,
        });
        tx2.update(db.collection('webOrders').doc(a.orderId), { status: 'paid', paidAt: now });
      });
      planGrantPurchase(plan, buyerId, purchaseId, product, now);
      let promoResult: string | null = null;
      if (order.promoCode) {
        const got = await planClaimPromo(tx, plan, {
          userId: buyerId, code: String(order.promoCode), now,
          pack: { productId: product.id, purchaseId, packBucks: bucksIn(product) },
        });
        promoResult = 'bonusCents' in got ? `bonus:${got.bonusCents}` : `no_bonus:${got.error}`;
      }
      if (order.creatorSubmissionId && !a.testPayment && !order.sandbox) {
        const offer = await deps.offerByIdTx(tx, String(order.creatorSubmissionId));
        await planCheckoutRoyalty(tx, plan, {
          buyerId, product, purchaseId, now, offer, paidCents: num(order.amountCents),
        });
      }
      plan.apply(tx);
      return { status: 'granted', promo: promoResult } as const;
    });
  };

  const cancelWebOrder: Money['cancelWebOrder'] = async (ctx, a) => {
    await runTx('money.cancelWebOrder', async (tx) => {
      const orderDoc = await tx.get(db.collection('webOrders').doc(a.orderId));
      if (!orderDoc.exists) return;
      const order = orderDoc.data() as Doc;
      const status = String(order.status);
      if (status !== 'created' && status !== 'paid') return;
      const plan = new Plan();
      plan.writes.push((tx2) => {
        tx2.update(db.collection('webOrders').doc(a.orderId), {
          status: status === 'paid' ? 'refunded' : 'canceled',
        });
      });
      if (order.providerOrderId) {
        await planRevoke(tx, plan, String(order.provider), String(order.providerOrderId), ctx.now);
      }
      plan.apply(tx);
    });
  };

  const settleSteamOrder: Money['settleSteamOrder'] = async (ctx, a) => {
    const now = ctx.now;
    return runTx('money.settleSteamOrder', async (tx) => {
      const plan = new Plan();
      const orderDoc = await tx.get(db.collection('steamOrders').doc(a.orderId));
      if (!orderDoc.exists) return { status: 'closed' } as const;
      const order = orderDoc.data() as Doc;
      if (String(order.userId) !== a.userId) return { status: 'closed' } as const;
      if (String(order.status) === 'paid') return { status: 'already' } as const;
      if (String(order.status) !== 'created' && String(order.status) !== 'canceled') {
        return { status: 'closed' } as const;
      }
      const [buyerDoc, purchase, lotsRaw, purchaseSeqDoc, transSentinel] = await Promise.all([
        tx.get(userRef(a.userId)),
        tx.get(purchaseRef('steam', a.transId)),
        lotsTx(tx, a.userId),
        tx.get(db.collection('meta').doc('purchaseSeq')),
        tx.get(db.collection('steamTransIds').doc(sha256(a.transId))),
      ]);
      if (!buyerDoc.exists || (buyerDoc.data() as Doc).mergeState != null) {
        throw new Error('account merge in progress');
      }
      plan.user(a.userId, buyerDoc);
      if (purchase.exists) return { status: 'already' } as const;
      const product = storeProductById(String(order.productId))!;
      plan.registerLots(a.userId, lotsRaw);
      const purchaseId = planCounter(plan, 'purchaseSeq', purchaseSeqDoc);
      const previousTrans = (order.transId as string | null) ?? null;
      const staleSentinel = previousTrans && previousTrans !== a.transId
        ? await tx.get(db.collection('steamTransIds').doc(sha256(previousTrans))) : null;
      plan.writes.push((tx2) => {
        tx2.set(purchaseRef('steam', a.transId), {
          id: purchaseId, legacyId: purchaseId, userId: a.userId, store: 'steam',
          transactionId: a.transId, productId: product.id,
          environment: order.sandbox ? 'Sandbox' : 'Production',
          purchasedAt: now, grantedAt: now, refundedAt: null,
        });
        tx2.update(db.collection('steamOrders').doc(a.orderId), {
          status: 'paid', transId: a.transId, paidAt: now,
        });
        if (!transSentinel.exists || String((transSentinel.data() as Doc).owner) !== a.orderId) {
          tx2.set(db.collection('steamTransIds').doc(sha256(a.transId)), { owner: a.orderId });
        }
        if (staleSentinel?.exists && String((staleSentinel.data() as Doc).owner) === a.orderId) {
          tx2.delete(db.collection('steamTransIds').doc(sha256(previousTrans!)));
        }
      });
      planGrantPurchase(plan, a.userId, purchaseId, product, now);
      if (order.creatorSubmissionId && !order.sandbox) {
        const offer = await deps.offerByIdTx(tx, String(order.creatorSubmissionId));
        await planCheckoutRoyalty(tx, plan, {
          buyerId: a.userId, product, purchaseId, now, offer, paidCents: num(order.amountCents),
        });
      }
      plan.apply(tx);
      return { status: 'granted' } as const;
    });
  };

  const refundPurchase: AdminQueries['refundPurchase'] = async (ctx, a) => {
    return runTx('admin.refundPurchase', async (tx) => {
      const plan = new Plan();
      const numeric = Number(a.purchaseId);
      const snap = Number.isSafeInteger(numeric)
        ? await tx.get(db.collection('purchases').where('legacyId', '==', numeric).limit(1))
        : { docs: [] };
      const purchaseDoc = snap.docs[0];
      if (!purchaseDoc) return 'not-found' as const;
      const p = purchaseDoc.data() as Doc;
      if (p.refundedAt !== null && p.refundedAt !== undefined) return 'already-refunded' as const;
      const store = String(p.store);
      const transactionId = String(p.transactionId);
      // Order flip read (paid only), via the provider sentinel.
      let orderRef: DocumentReference | null = null;
      if (store === 'xsolla' || store === 'stripe') {
        const sentinel = await tx.get(db.collection('webOrderProviderIds').doc(`${store}_${sha256(transactionId)}`));
        if (sentinel.exists) orderRef = db.collection('webOrders').doc(String((sentinel.data() as Doc).owner));
      } else if (store === 'steam') {
        const sentinel = await tx.get(db.collection('steamTransIds').doc(sha256(transactionId)));
        if (sentinel.exists) orderRef = db.collection('steamOrders').doc(String((sentinel.data() as Doc).owner));
      }
      const orderDoc = orderRef ? await tx.get(orderRef) : null;
      plan.writes.push((tx2) => {
        tx2.update(purchaseDoc.ref, { refundedAt: ctx.now });
        if (orderRef && orderDoc?.exists && String((orderDoc.data() as Doc).status) === 'paid') {
          tx2.update(orderRef, { status: 'refunded' });
        }
      });
      await planRevokeEffects(tx, plan, {
        store, transactionId, now: ctx.now,
        purchase: { id: num(p.id ?? p.legacyId), userId: String(p.userId), productId: String(p.productId) },
      });
      const buyer = plan.users.get(String(p.userId));
      const user = {
        id: String(p.userId),
        bucks: centsToBucks(buyer?.exists ? buyer.creditCents : 0),
        debt: centsToBucks(buyer?.exists ? buyer.debtCents : 0),
      };
      const auditId = logId(ctx.now, `purchase.refund:${a.purchaseId}:${a.actor}`);
      plan.writes.push((tx2) => {
        tx2.set(db.collection('adminAudit').doc(auditId), {
          actor: a.actor, action: 'purchase.refund', targetType: 'purchase',
          targetId: a.purchaseId,
          detail: {
            userId: String(p.userId), store, transactionId,
            productId: String(p.productId),
            ...(a.reason ? { reason: a.reason } : {}),
            after: { bucks: user.bucks, debt: user.debt },
          },
          createdAt: ctx.now,
        });
      });
      plan.apply(tx);
      return { purchaseId: a.purchaseId, refundedAt: ctx.now, user } as const;
    });
  };


  // ---------------------------------------------------------- pulls / dig / guide / referrals
  const pullLogWrite = (plan: Plan, userId: string, pool: string, day: string,
    item: string, rarity: string, createdAt: number, discriminator: string): void => {
    // State-derived discriminator (pull count / granted lot quantity /
    // dig finds) so same-ms repeats of the same pool+item cannot
    // overwrite each other's log doc; retries replay the same id.
    const id = logId(createdAt, `pull:${userId}:${pool}:${item}:${createdAt}:${discriminator}`);
    plan.writes.push((tx) => {
      tx.set(userRef(userId).collection('pulls').doc(id), {
        pool, day, itemId: item, rarity, createdAt,
      });
    });
  };

  const claimPull: Economy['claimPull'] = async (ctx, a) => {
    return runTx('economy.claimPull', async (tx) => {
      const plan = new Plan();
      const stateRef = userRef(a.userId).collection('pullState').doc(a.pool);
      const [userDoc, stateDoc, lotsRaw] = await Promise.all([
        tx.get(userRef(a.userId)), tx.get(stateRef), lotsTx(tx, a.userId),
      ]);
      const user = plan.user(a.userId, userDoc);
      if (!user.exists || !stateDoc.exists) return false;
      const state = stateDoc.data() as Doc;
      if (num(state.nextAt) > ctx.now || num(state.count) !== a.count) return false;
      plan.registerLots(a.userId, lotsRaw);
      plan.writes.push((tx2) => {
        tx2.update(stateRef, { count: a.count + 1, nextAt: ctx.now + a.waitMs });
      });
      if (!a.missed) {
        pullLogWrite(plan, a.userId, a.pool, pullDay(ctx.now), a.item, a.rarity, ctx.now,
          `count:${a.count}`);
        plan.grant(a.userId, { itemId: a.item, quantity: 1, source: 'pull', now: ctx.now });
      }
      plan.apply(tx);
      return true;
    });
  };

  const claimPaidPull: Economy['claimPaidPull'] = async (ctx, a) => {
    return runTx('economy.claimPaidPull', async (tx) => {
      const plan = new Plan();
      const [userDoc, lotsRaw] = await Promise.all([tx.get(userRef(a.userId)), lotsTx(tx, a.userId)]);
      const user = plan.user(a.userId, userDoc);
      if (!user.exists || user.creditCents < a.priceCents) return null;
      plan.registerLots(a.userId, lotsRaw);
      // Grant first so the granted lot's planned quantity can
      // discriminate the pull log and the (possibly zero-cent) spend
      // ledger row from a same-ms repeat.
      let discriminator = '';
      if (a.item !== null && a.rarity !== null) {
        const lotId = plan.grant(a.userId, { itemId: a.item, quantity: 1, source: 'pull', now: ctx.now });
        const qty = plan.lotsOf(a.userId).find((l) => l.id === lotId)?.quantity ?? 0;
        discriminator = `qty:${qty}`;
        pullLogWrite(plan, a.userId, a.pool, pullDay(ctx.now), a.item, a.rarity, ctx.now,
          discriminator);
      }
      plan.debit(a.userId, a.priceCents, 'spend', `pull:${a.pool}`, ctx.now, discriminator);
      plan.apply(tx);
      return { bucks: centsToBucks(user.creditCents) };
    });
  };

  const claimDigFind: Economy['claimDigFind'] = async (ctx, a) => {
    return runTx('economy.claimDigFind', async (tx) => {
      const plan = new Plan();
      const digRef = userRef(a.userId).collection('private').doc('digState');
      const [userDoc, digDoc, lotsRaw, digPulls] = await Promise.all([
        tx.get(userRef(a.userId)), tx.get(digRef), lotsTx(tx, a.userId),
        tx.get(userRef(a.userId).collection('pulls').where('pool', '==', 'dig')),
      ]);
      const user = plan.user(a.userId, userDoc);
      if (!user.exists || !digDoc.exists) return false;
      const dig = digDoc.data() as Doc;
      if (num(dig.meterM) < a.thresholdM) return false;
      plan.registerLots(a.userId, lotsRaw);
      const maxAt = digPulls.docs.reduce(
        (m, d) => Math.max(m, num((d.data() as Doc).createdAt)), 0);
      plan.writes.push((tx2) => {
        tx2.update(digRef, { meterM: num(dig.meterM) - a.thresholdM, finds: num(dig.finds) + 1 });
      });
      pullLogWrite(plan, a.userId, 'dig', a.day, a.item, a.rarity, Math.max(ctx.now, maxAt + 1),
        `finds:${num(dig.finds) + 1}`);
      plan.grant(a.userId, { itemId: a.item, quantity: 1, source: 'pull', now: ctx.now });
      plan.apply(tx);
      return true;
    });
  };

  const COUNTED_EXCLUDE = new Set(['invite', 'discord', 'notify', 'bonus']);
  const guideStep: Economy['guideStep'] = async (ctx, a) => {
    return runTx('economy.guideStep', async (tx) => {
      const plan = new Plan();
      const stepsCol = userRef(a.userId).collection('guideSteps');
      const [userDoc, stepsSnap, lotsRaw] = await Promise.all([
        tx.get(userRef(a.userId)), tx.get(stepsCol), lotsTx(tx, a.userId),
      ]);
      const user = plan.user(a.userId, userDoc);
      if (!user.exists) return { isNew: false, gift: null, bonus: null };
      plan.registerLots(a.userId, lotsRaw);
      const done = new Set(stepsSnap.docs.map((d) => d.id));
      if (done.has(a.step)) return { isNew: false, gift: null, bonus: null };
      plan.writes.push((tx2) => { tx2.set(stepsCol.doc(a.step), { doneAt: ctx.now }); });
      if (a.gift !== null) {
        plan.grant(a.userId, { itemId: a.gift, quantity: 1, source: 'reward', now: ctx.now });
      }
      let bonus: string | null = null;
      if (a.step !== 'invite' && !done.has('bonus')) {
        const counted = [...done].filter((s) => !COUNTED_EXCLUDE.has(s)).length +
          (COUNTED_EXCLUDE.has(a.step) ? 0 : 1);
        if (counted >= a.bonusSteps) {
          plan.writes.push((tx2) => { tx2.set(stepsCol.doc('bonus'), { doneAt: ctx.now }); });
          plan.grant(a.userId, { itemId: a.bonusGift, quantity: 1, source: 'reward', now: ctx.now });
          bonus = a.bonusGift;
        }
      }
      plan.apply(tx);
      return { isNew: true, gift: a.gift, bonus };
    });
  };

  const settleReferral: Economy['settleReferral'] = async (ctx, { inviteeId, settleSteps }) => {
    await runTx('economy.settleReferral', async (tx) => {
      const plan = new Plan();
      const referralRef = db.collection('referrals').doc(inviteeId);
      const [referralDoc, stepsSnap] = await Promise.all([
        tx.get(referralRef),
        tx.get(userRef(inviteeId).collection('guideSteps')),
      ]);
      if (!referralDoc.exists) return;
      const referral = referralDoc.data() as Doc;
      if (referral.qualifiedAt != null || referral.bonusBucks != null) return;
      const counted = stepsSnap.docs.filter((d) => !COUNTED_EXCLUDE.has(d.id)).length;
      if (counted < settleSteps) return;
      const inviterId = String(referral.inviterId);
      const [inviterDoc, inviterLotsRaw, siblings, blocked] = await Promise.all([
        tx.get(userRef(inviterId)),
        lotsTx(tx, inviterId),
        tx.get(db.collection('referrals').where('inviterId', '==', inviterId)),
        deps.blockedSet(inviterId, tx),
      ]);
      const inviter = plan.user(inviterId, inviterDoc);
      if (!inviter.exists) return;
      plan.registerLots(inviterId, inviterLotsRaw);
      let rank = siblings.docs.reduce(
        (m, d) => Math.max(m, num((d.data() as Doc).rewardRank)), 0) + 1;
      // Sentinel read serializes rank claims and skips orphan ranks.
      for (;;) {
        const sentinel = await tx.get(db.collection('referralRanks').doc(`${inviterId}_${rank}`));
        if (!sentinel.exists || String((sentinel.data() as Doc).owner) === inviteeId) break;
        rank++;
      }
      const item = ladderReward(rank);
      plan.writes.push((tx2) => {
        tx2.update(referralRef, { qualifiedAt: ctx.now, rewardRank: rank, rewardItem: item });
        tx2.set(db.collection('referralRanks').doc(`${inviterId}_${rank}`), { owner: inviteeId });
      });
      if (item !== null) {
        plan.grant(inviterId, { itemId: item, quantity: 1, source: 'reward', now: ctx.now });
      }
      const inbox = deps.planInboxWrite({
        userId: inviterId, userData: inviter.data, existing: null,
        ref: deps.inboxCol(inviterId).doc(`seq_${String(num(inviter.data.inboxSeq) + 1).padStart(12, '0')}`),
        fields: { kind: 'invite_settled', beachId: null, itemId: item, shells: null, noteId: null, payload: {} },
        actorId: inviteeId, blocked, now: ctx.now,
      });
      plan.writes.push((tx2) => inbox.apply(tx2));
      plan.apply(tx);
    });
  };

  const claimReferral: Economy['claimReferral'] = async (ctx, a) => {
    return runTx('economy.claimReferral', async (tx) => {
      const plan = new Plan();
      const [inviteeDoc, inviterDoc, referralDoc, siblings, blocked, inviteStep] = await Promise.all([
        tx.get(userRef(a.inviteeId)),
        tx.get(userRef(a.inviterId)),
        tx.get(db.collection('referrals').doc(a.inviteeId)),
        tx.get(db.collection('referrals').where('inviterId', '==', a.inviterId)),
        deps.blockedSet(a.inviterId, tx),
        tx.get(userRef(a.inviterId).collection('guideSteps').doc('invite')),
      ]);
      const invitee = plan.user(a.inviteeId, inviteeDoc);
      const inviter = plan.user(a.inviterId, inviterDoc);
      const created = invitee.exists ? num(invitee.data.createdAt ?? invitee.data.created_at) : 0;
      if (ctx.now - created > a.claimWindowMs) return { status: 'too-old' } as const;
      if (referralDoc.exists) return { status: 'already' } as const;
      let top = siblings.docs.reduce(
        (m, d) => Math.max(m, num((d.data() as Doc).rewardRank)), 0);
      let rank = top < a.cap ? top + 1 : null;
      while (rank !== null) {
        const sentinel = await tx.get(db.collection('referralRanks').doc(`${a.inviterId}_${rank}`));
        if (!sentinel.exists || String((sentinel.data() as Doc).owner) === a.inviteeId) break;
        top = rank;
        rank = top < a.cap ? top + 1 : null;
      }
      plan.writes.push((tx2) => {
        tx2.set(db.collection('referrals').doc(a.inviteeId), {
          inviteeId: a.inviteeId, inviterId: a.inviterId, code: a.code, createdAt: ctx.now,
          qualifiedAt: null, rewardRank: rank, rewardItem: null, bonusBucks: a.bonusBucks,
        });
        if (rank !== null) {
          tx2.set(db.collection('referralRanks').doc(`${a.inviterId}_${rank}`), { owner: a.inviteeId });
        }
        // PG INSERT ... ON CONFLICT DO NOTHING: never move doneAt.
        if (!inviteStep.exists) {
          tx2.set(userRef(a.inviterId).collection('guideSteps').doc('invite'), { doneAt: ctx.now });
        }
      });
      const credits: [string, string][] = [[a.inviteeId, `invited_by:${a.inviterId}`]];
      if (rank !== null) credits.push([a.inviterId, `invited:${a.inviteeId}`]);
      credits.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
      for (const [uid, ref] of credits) plan.credit(uid, a.bonusCents, 'invite_bonus', ref, ctx.now);
      const inbox = deps.planInboxWrite({
        userId: a.inviterId, userData: inviter.data, existing: null,
        ref: deps.inboxCol(a.inviterId).doc(`seq_${String(num(inviter.data.inboxSeq) + 1).padStart(12, '0')}`),
        fields: { kind: 'invite_joined', beachId: null, itemId: null, shells: null, noteId: null, payload: {} },
        actorId: a.inviteeId, blocked, now: ctx.now,
      });
      plan.writes.push((tx2) => inbox.apply(tx2));
      plan.apply(tx);
      return { status: 'claimed', rank } as const;
    });
  };

  // ---------------------------------------------------------- visit
  const visitBeach: Comms['visitBeach'] = async (ctx, a) => {
    const now = ctx.now;
    return runTx('comms.visitBeach', async (tx) => {
      const plan = new Plan();
      const [senderDoc, ownerDoc, beachDoc, ratingDoc, notesSnap, blocked, foldDoc, noteSeqDoc] =
        await Promise.all([
          tx.get(userRef(a.userId)),
          tx.get(userRef(a.ownerId)),
          tx.get(beachRef(a.beachId)),
          tx.get(beachRef(a.beachId).collection('ratings').doc(a.userId)),
          a.note !== null
            ? tx.get(db.collection('notes').where('fromId', '==', a.userId)
                .where('createdAt', '>', now - 86400000))
            : Promise.resolve({ docs: [] }),
          deps.blockedSet(a.ownerId, tx),
          tx.get(deps.inboxCol(a.ownerId).doc(`fold_rating_${a.beachId}_${a.day}`)),
          tx.get(db.collection('meta').doc('noteSeq')),
        ]);
      const sender = plan.user(a.userId, senderDoc);
      const owner = plan.user(a.ownerId, ownerDoc);
      if (!sender.exists || !owner.exists ||
        sender.data.mergeState != null || owner.data.mergeState != null ||
        sender.data.deletionState != null || owner.data.deletionState != null) {
        return { status: 'gift-not-owned' } as const;
      }
      if (a.note !== null && sender.data.notesSuspendedUntil != null &&
        num(sender.data.notesSuspendedUntil) > now) {
        return { status: 'notes-suspended', until: num(sender.data.notesSuspendedUntil) } as const;
      }
      if (a.note !== null) {
        let hour = 0;
        let here = 0;
        for (const d of notesSnap.docs) {
          const n = d.data() as Doc;
          if (num(n.createdAt) > now - 3600000) hour++;
          if (num(n.createdAt) > now - 86400000 && String(n.beachId) === a.beachId) here++;
        }
        if (hour >= a.notesPerHour) return { status: 'note-rate-limited', scope: 'hour' } as const;
        if (here >= a.notesPerBeachDay) return { status: 'note-rate-limited', scope: 'beach-day' } as const;
      }
      let changedRating = a.shells;
      if (a.shells !== null && ratingDoc.exists) {
        const prev = ratingDoc.data() as Doc;
        if (num(prev.shells) === a.shells) changedRating = null;
        else if (now - num(prev.updatedAt) < a.ratingEveryMs) {
          return { status: 'rating-rate-limited' } as const;
        }
      }
      // Note identity first so the gift inbox row can carry it (the
      // gift row becomes the visit row, as PG's UPDATE inbox does).
      let noteDocId: string | null = null;
      let noteLegacyId: number | null = null;
      if (a.note !== null) {
        noteLegacyId = noteSeqDoc.exists ? num((noteSeqDoc.data() as Doc).next ?? 1) : 1;
        noteDocId = `${String(now).padStart(15, '0')}_${noteLegacyId}`;
      }
      let giftRow: string | null = null;
      if (a.item !== null) {
        const gift = await planGift(tx, plan, {
          from: a.userId, to: a.ownerId, toBeach: a.beachId, item: a.item,
          perHourLimit: a.giftPerHourLimit, now,
          inboxFields: {
            kind: 'visit', beachId: a.beachId, itemId: a.item,
            shells: a.shells, noteId: noteDocId, payload: {},
          },
        });
        if (gift.status === 'rate-limited') return { status: 'gift-rate-limited' } as const;
        if (gift.status !== 'sent') return { status: 'gift-not-owned' } as const;
        giftRow = gift.inboxId;
      }
      const alone = a.note === null && giftRow === null;
      if (a.note !== null) {
        const legacyId = noteLegacyId!;
        plan.writes.push((tx2) => {
          tx2.set(db.collection('notes').doc(noteDocId!), {
            fromId: a.userId, toId: a.ownerId, beachId: a.beachId,
            body: a.note, quick: a.quick, createdAt: now,
            hiddenAt: null, legacyId,
          });
          tx2.set(db.collection('meta').doc('noteSeq'), { next: legacyId + 1 });
        });
      }
      if (changedRating !== null) {
        const prevShells = ratingDoc.exists ? num((ratingDoc.data() as Doc).shells) : null;
        plan.writes.push((tx2) => {
          tx2.set(beachRef(a.beachId).collection('ratings').doc(a.userId), {
            raterId: a.userId, beachId: a.beachId, shells: changedRating, updatedAt: now,
          });
          if (beachDoc.exists) {
            const b = beachDoc.data() as Doc;
            const count = num(b.rating_count);
            const avg = b.rating_avg === null || b.rating_avg === undefined ? null : num(b.rating_avg);
            const nextCount = prevShells === null ? count + 1 : count;
            const nextAvg = prevShells === null
              ? ((avg ?? 0) * count + changedRating) / nextCount
              : ((avg ?? 0) * count - prevShells + changedRating) / count;
            tx2.update(beachRef(a.beachId), { rating_count: nextCount, rating_avg: nextAvg });
          }
        });
      }
      if (giftRow === null && !alone) {
        const inbox = deps.planInboxWrite({
          userId: a.ownerId, userData: owner.data, existing: null,
          ref: deps.inboxCol(a.ownerId).doc(`seq_${String(num(owner.data.inboxSeq) + 1).padStart(12, '0')}`),
          fields: {
            kind: 'visit', beachId: a.beachId, itemId: null,
            shells: a.shells, noteId: noteDocId, payload: {},
          },
          actorId: a.userId, blocked, now,
        });
        plan.writes.push((tx2) => inbox.apply(tx2));
      }
      if (alone && changedRating !== null) {
        const existing = foldDoc.exists ? (foldDoc.data() as Doc) : null;
        const inbox = deps.planInboxWrite({
          userId: a.ownerId, userData: owner.data, existing,
          ref: deps.inboxCol(a.ownerId).doc(`fold_rating_${a.beachId}_${a.day}`),
          fields: {
            kind: 'rating', beachId: a.beachId, day: a.day, itemId: null,
            shells: null, noteId: null, payload: {},
          },
          actorId: a.userId, blocked, now,
        });
        plan.writes.push((tx2) => inbox.apply(tx2));
      }
      plan.apply(tx);
      return { status: 'visited' } as const;
    });
  };


  return {
    economy: { giftItem, tradeIn, claimPull, claimPaidPull, claimDigFind, guideStep, settleReferral, claimReferral } as never,
    money: { claimCreditPurchase, creditPurchaseReceipt, settleStorePurchase, settleWebOrder, cancelWebOrder, settleSteamOrder, revokePurchase } as never,
    comms: { visitBeach } as never,
    admin: { refundPurchase } as never,
  };
}
