// Firestore payments shapes (plan §4.2/§5.2, #330 wave 5): web/Steam
// checkout orders, promo claim, gift cards. Settle/revoke stay tracked
// gaps (stubs.ts) — they grant/claw back inventory lots, royalties and
// promo components whose shapes land with gift/trade/buy; the
// purchases/storeRefunds sentinels and component-keyed
// refundObligations shape are committed in migrate/registry.ts.
//
// Shapes (registry.ts targets):
// - webOrders/{id} + webOrderProviderIds/{provider}_{hash(providerId)}
//   sentinel -> { owner: orderId } (webhook lookup is a point get).
// - steamOrders/{orderId} + steamTransIds/{hash(transId)} sentinel;
//   order ids mint from meta/steamOrderSeq counter in-tx (PG bigserial;
//   the migrator must seed next past the largest migrated order_id).
// - promoCodes/{CODE} hot doc (lifetime uses counter, never rebuilt
//   from surviving uses) + promoUseClaims/{code}_{userId} one-use
//   sentinel + promoUses/{paddedTs}_{hash} append log.
// - giftCards/{id} + giftCardHashes/{codeHash} sentinel (no TTL: a
//   redeemed/expired card must keep answering 'spent'/'expired').

import type { DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import { BUCK } from '../bucks.js';
import { promoBlockedFor, promoBonusCents, type Promo } from '../giftCards.js';
import type { BeechStore, SteamOrder, WebOrder } from './store.js';

export interface FirestorePaymentsDeps {
  ambientTx?: Transaction;
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<{ exists: boolean; data: () => unknown }>;
  userRef: (userId: string) => DocumentReference;
  sha256: (s: string) => string;
  logId: (now: number, unique: string) => string;
}

type Doc = Record<string, unknown>;

export function firestorePayments(db: Firestore, deps: FirestorePaymentsDeps): Partial<BeechStore['money']> {
  const { runTx, get, userRef, sha256, logId } = deps;
  const webOrderRef = (id: string) => db.collection('webOrders').doc(id);
  const webProviderRef = (provider: string, pid: string) =>
    db.collection('webOrderProviderIds').doc(`${provider}_${sha256(pid)}`);
  const steamOrderRef = (id: string) => db.collection('steamOrders').doc(id);
  const steamTransRef = (transId: string) => db.collection('steamTransIds').doc(sha256(transId));

  const toWebOrder = (id: string, d: Doc): WebOrder => ({
    id,
    userId: String(d.userId),
    productId: String(d.productId),
    amountCents: Number(d.amountCents),
    creatorSubmissionId: (d.creatorSubmissionId as string | null) ?? null,
    provider: String(d.provider),
    providerOrderId: (d.providerOrderId as string | null) ?? null,
    sandbox: Boolean(d.sandbox),
    status: String(d.status),
    createdAt: Number(d.createdAt),
    paidAt: d.paidAt === null || d.paidAt === undefined ? null : Number(d.paidAt),
    promoCode: (d.promoCode as string | null) ?? null,
  });

  /** Debt-first credit inside an open tx whose reads are done; the
      caller read the user doc. Mirrors money.credit's write set. */
  const creditWrites = (
    tx: Transaction,
    userDoc: { exists: boolean; data: () => unknown },
    userId: string,
    cents: number,
    kind: string,
    ref: string,
    now: number,
  ): number => {
    if (!userDoc.exists) return 0;
    const d = userDoc.data() as Doc;
    const creditCents = Number(d.creditCents ?? 0);
    const debtCents = Number(d.debtCents ?? 0);
    const recovered = Math.min(debtCents, cents);
    const delta = cents - recovered;
    tx.update(userRef(userId), { creditCents: creditCents + delta, debtCents: debtCents - recovered });
    if (delta > 0) {
      tx.set(userRef(userId).collection('creditLedger').doc(logId(now, `${kind}:${ref}:${userId}`)), {
        kind, amountCents: delta, ref, createdAt: now,
      });
    }
    return creditCents + delta;
  };

  const readPromo = (code: string, d: Doc): Promo => ({
    code,
    kind: d.kind as 'bucks' | 'percent',
    value: Number(d.value),
    appliesTo: (d.appliesTo as string | null) ?? null,
    maxUses: d.maxUses === null || d.maxUses === undefined ? null : Number(d.maxUses),
    uses: Number(d.uses ?? 0),
    active: Boolean(d.active),
    expiresAt: d.expiresAt === null || d.expiresAt === undefined ? null : Number(d.expiresAt),
  });

  return {
    createWebOrder: async (ctx, a) => {
      await runTx('money.createWebOrder', async (tx) => {
        const existing = await tx.get(webOrderRef(a.id));
        if (existing.exists) throw new Error(`money.createWebOrder order ${a.id} already exists`);
        tx.set(webOrderRef(a.id), {
          userId: a.userId, productId: a.productId, amountCents: a.amountCents,
          sandbox: a.sandbox, createdAt: ctx.now, creatorSubmissionId: a.creatorSubmissionId,
          promoCode: a.promoCode, provider: a.provider, providerOrderId: null,
          status: 'created', paidAt: null,
        });
      });
    },
    attachWebOrderProvider: async (_ctx, a) => {
      await runTx('money.attachWebOrderProvider', async (tx) => {
        const doc = await tx.get(webOrderRef(a.orderId));
        if (!doc.exists) return;
        const d = doc.data() as Doc;
        const provider = String(d.provider);
        const previous = (d.providerOrderId as string | null) ?? null;
        // On re-attach the old id must stop resolving (PG overwrites
        // provider_order_id); delete its sentinel if it is still ours.
        const staleRef = previous && previous !== a.providerOrderId ? webProviderRef(provider, previous) : null;
        const stale = staleRef ? await tx.get(staleRef) : null;
        if (staleRef && stale?.exists && String((stale.data() as Doc).owner) === a.orderId) tx.delete(staleRef);
        tx.update(webOrderRef(a.orderId), { providerOrderId: a.providerOrderId });
        tx.set(webProviderRef(provider, a.providerOrderId), { owner: a.orderId });
      });
    },
    dropWebOrder: async (_ctx, a) => {
      await runTx('money.dropWebOrder', async (tx) => {
        const doc = await tx.get(webOrderRef(a.orderId));
        if (!doc.exists) return;
        const d = doc.data() as Doc;
        if (d.providerOrderId) tx.delete(webProviderRef(String(d.provider), String(d.providerOrderId)));
        tx.delete(webOrderRef(a.orderId));
      });
    },
    webOrder: async (_ctx, a) => {
      const doc = await get(webOrderRef(a.orderId));
      if (!doc.exists) return null;
      const order = toWebOrder(a.orderId, doc.data() as Doc);
      return a.userId && order.userId !== a.userId ? null : order;
    },
    findWebOrder: async (_ctx, a) => {
      if (a.providerOrderId) {
        const sentinel = await get(webProviderRef(a.provider, a.providerOrderId));
        if (sentinel.exists) {
          const owner = String((sentinel.data() as Doc).owner);
          const doc = await get(webOrderRef(owner));
          if (doc.exists) return toWebOrder(owner, doc.data() as Doc);
        }
      }
      if (a.orderId) {
        const doc = await get(webOrderRef(a.orderId));
        if (doc.exists) return toWebOrder(a.orderId, doc.data() as Doc);
      }
      return null;
    },
    createSteamOrder: async (ctx, a) => {
      return runTx('money.createSteamOrder', async (tx) => {
        const counterRef = db.collection('meta').doc('steamOrderSeq');
        const counter = await tx.get(counterRef);
        const next = Number((counter.data() as Doc | undefined)?.next ?? 1);
        const orderId = String(next);
        // Fail rather than overwrite if the counter is ever behind
        // migrated orders (mirrors createWebOrder's exists guard).
        const existing = await tx.get(steamOrderRef(orderId));
        if (existing.exists) throw new Error(`money.createSteamOrder order ${orderId} already exists`);
        tx.set(counterRef, { next: next + 1 });
        tx.set(steamOrderRef(orderId), {
          userId: a.userId, steamId: a.steamId, productId: a.productId,
          amountCents: a.amountCents, sandbox: a.sandbox, createdAt: ctx.now,
          creatorSubmissionId: a.creatorSubmissionId, transId: null,
          status: 'created', paidAt: null,
        });
        return { orderId };
      });
    },
    attachSteamOrderTrans: async (_ctx, a) => {
      await runTx('money.attachSteamOrderTrans', async (tx) => {
        const doc = await tx.get(steamOrderRef(a.orderId));
        if (!doc.exists) return;
        const previous = ((doc.data() as Doc).transId as string | null) ?? null;
        // On re-attach the old transId must stop resolving (PG
        // overwrites trans_id); delete its sentinel if it is still ours.
        const staleRef = previous && previous !== a.transId ? steamTransRef(previous) : null;
        const stale = staleRef ? await tx.get(staleRef) : null;
        if (staleRef && stale?.exists && String((stale.data() as Doc).owner) === a.orderId) tx.delete(staleRef);
        tx.update(steamOrderRef(a.orderId), { transId: a.transId });
        tx.set(steamTransRef(a.transId), { owner: a.orderId });
      });
    },
    dropSteamOrder: async (_ctx, a) => {
      await runTx('money.dropSteamOrder', async (tx) => {
        const doc = await tx.get(steamOrderRef(a.orderId));
        if (!doc.exists) return;
        const d = doc.data() as Doc;
        if (d.transId) tx.delete(steamTransRef(String(d.transId)));
        tx.delete(steamOrderRef(a.orderId));
      });
    },
    steamOrder: async (_ctx, a) => {
      const doc = await get(steamOrderRef(a.orderId));
      if (!doc.exists) return null;
      const d = doc.data() as Doc;
      if (String(d.userId) !== a.userId) return null;
      const out: SteamOrder = {
        orderId: a.orderId, userId: a.userId, productId: String(d.productId),
        amountCents: Number(d.amountCents),
        creatorSubmissionId: (d.creatorSubmissionId as string | null) ?? null,
        sandbox: Boolean(d.sandbox), status: String(d.status),
      };
      return out;
    },
    cancelSteamOrder: async (_ctx, a) => {
      await runTx('money.cancelSteamOrder', async (tx) => {
        const doc = await tx.get(steamOrderRef(a.orderId));
        if (!doc.exists) return;
        const d = doc.data() as Doc;
        if (String(d.userId) === a.userId && d.status === 'created') {
          tx.update(steamOrderRef(a.orderId), { status: 'canceled' });
        }
      });
    },
    markSteamOrderRefunded: async (_ctx, a) => {
      return runTx('money.markSteamOrderRefunded', async (tx) => {
        const sentinel = await tx.get(steamTransRef(a.transId));
        if (!sentinel.exists) return 0;
        const owner = String((sentinel.data() as Doc).owner);
        const doc = await tx.get(steamOrderRef(owner));
        if (!doc.exists) return 0;
        const status = String((doc.data() as Doc).status);
        if (!['created', 'paid', 'canceled'].includes(status)) return 0;
        tx.update(steamOrderRef(owner), { status: 'refunded' });
        return 1;
      });
    },
    claimPromo: async (ctx, a) => {
      return runTx('money.claimPromo', async (tx) => {
        const promoRef = db.collection('promoCodes').doc(a.code);
        const claimRef = db.collection('promoUseClaims').doc(`${a.code}_${a.userId}`);
        const [promoDoc, claimDoc, userDoc] = await tx.getAll(promoRef, claimRef, userRef(a.userId));
        if (!promoDoc.exists) return { status: 404 as const, error: "that code isn't valid" };
        const promo = readPromo(a.code, promoDoc.data() as Doc);
        const why = promoBlockedFor(promo, a.pack ? a.pack.productId : null, ctx.now);
        if (why) return { status: 409 as const, error: why };
        if (claimDoc.exists) return { status: 409 as const, error: 'you’ve already used that code' };
        const bonus = promoBonusCents(promo, a.pack ? a.pack.packBucks : 0);
        if (bonus <= 0) return { status: 409 as const, error: 'that code has nothing to give here' };
        const useId = logId(ctx.now, `${a.code}:${a.userId}`);
        tx.set(db.collection('promoUses').doc(useId), {
          code: a.code, userId: a.userId, productId: a.pack?.productId ?? null,
          discountCents: 0, bonusCents: bonus, purchaseId: a.pack?.purchaseId ?? null,
          createdAt: ctx.now,
        });
        tx.set(claimRef, { owner: useId });
        tx.update(promoRef, { uses: promo.uses + 1 });
        creditWrites(tx, userDoc, a.userId, bonus, 'promo_bonus', `promo:${a.code}`, ctx.now);
        return { bonusCents: bonus };
      });
    },
    promoPreview: async (ctx, a) => {
      const promoDoc = await get(db.collection('promoCodes').doc(a.code));
      if (!promoDoc.exists) return { status: 404 as const, error: "that code isn't valid" };
      const promo = readPromo(a.code, promoDoc.data() as Doc);
      const why = promoBlockedFor(promo, a.productId, ctx.now);
      if (why) return { status: 400 as const, error: why };
      const claim = await get(db.collection('promoUseClaims').doc(`${a.code}_${a.userId}`));
      if (claim.exists) return { status: 400 as const, error: 'you’ve already used that code' };
      return { bonusCents: promoBonusCents(promo, a.packBucks) };
    },
    giftCardState: async (_ctx, a) => {
      const sentinel = await get(db.collection('giftCardHashes').doc(a.codeHash));
      if (!sentinel.exists) return null;
      const doc = await get(db.collection('giftCards').doc(String((sentinel.data() as Doc).owner)));
      if (!doc.exists) return null;
      const d = doc.data() as Doc;
      return {
        status: String(d.status),
        expiresAt: d.expiresAt === null || d.expiresAt === undefined ? null : Number(d.expiresAt),
      };
    },
    redeemGiftCard: async (ctx, a) => {
      return runTx('money.redeemGiftCard', async (tx) => {
        const sentinel = await tx.get(db.collection('giftCardHashes').doc(a.codeHash));
        if (!sentinel.exists) return 'invalid' as const;
        const cardRef = db.collection('giftCards').doc(String((sentinel.data() as Doc).owner));
        const [cardDoc, userDoc] = await tx.getAll(cardRef, userRef(a.userId));
        if (!cardDoc.exists) return 'invalid' as const;
        const card = cardDoc.data() as Doc;
        if (card.status === 'redeemed') return 'spent' as const;
        if (card.status !== 'active') return 'disabled' as const;
        if (card.expiresAt !== null && card.expiresAt !== undefined && Number(card.expiresAt) <= ctx.now) {
          return 'expired' as const;
        }
        const cents = Math.ceil(Number(card.amountCents) / BUCK) * BUCK;
        tx.update(cardRef, { status: 'redeemed', redeemedBy: a.userId, redeemedAt: ctx.now });
        const creditCents = creditWrites(tx, userDoc, a.userId, cents, 'gift_card', cardRef.id, ctx.now);
        return { creditedCents: cents, creditCents };
      });
    },
    issueGiftCard: async (ctx, a) => {
      return runTx('money.issueGiftCard', async (tx) => {
        const hashRef = db.collection('giftCardHashes').doc(a.codeHash);
        const cardRef = db.collection('giftCards').doc(a.id);
        const [hashDoc, cardDoc] = await tx.getAll(hashRef, cardRef);
        if (hashDoc.exists || cardDoc.exists) return 'hash-collision' as const;
        tx.set(cardRef, {
          codeHash: a.codeHash, amountCents: a.amountCents, status: 'active',
          issuedAt: ctx.now, expiresAt: a.expiresAt, note: a.note,
          redeemedBy: null, redeemedAt: null,
        });
        tx.set(hashRef, { owner: a.id });
        return 'issued' as const;
      });
    },
  };
}
