// Tracked not-yet-implemented BeechStore commands, shared by every backend
// (Firestore migration #330). Shrinks as aggregates are extracted; contract
// tests assert every entry really throws on each backend and no implemented
// command is listed.

import { NotImplementedError } from './types.js';

export const AREAS = ['accounts', 'beaches', 'economy', 'money', 'merch', 'pets', 'comms', 'readModels', 'admin'] as const;
export type Area = (typeof AREAS)[number];

/** Commands declared in store.ts but not yet implemented on any backend. */
export const NOT_IMPLEMENTED_COMMANDS: readonly string[] = [
  'accounts.findByIdentity', 'accounts.createWithHomeBeach',
  'accounts.startSession', 'accounts.endSession', 'accounts.attachIdentity',
  'accounts.claimEditSession', 'accounts.planMerge', 'accounts.executeMerge',
  'accounts.deleteAccount',
  'beaches.loadSand', 'beaches.saveSand', 'beaches.takeLease',
  'beaches.listMine',
  'beaches.checkpoints', 'beaches.putCheckpoint', 'beaches.castleDesigns',
  'beaches.putCastleDesign',
  'economy.inventory', 'economy.claimPull', 'economy.claimPaidPull',
  'economy.recordDigFind',
  'economy.guideStep', 'economy.claimReferral',
  'money.ledger', 'money.settleStorePurchase',
  'money.settleWebOrder', 'money.revokePurchase', 'money.redeemGiftCard',
  'money.issueGiftCard',
  'merch.createOrder', 'merch.markPaid', 'merch.claimForSend', 'merch.markSent',
  'merch.sweepCandidates', 'merch.order', 'merch.printDesign',
  'pets.beachPet', 'pets.feed', 'pets.adopt', 'pets.stow', 'pets.place',
  'pets.bag', 'pets.visitorFeed',
  'comms.visitBeach', 'comms.subscribePush', 'comms.unsubscribePush',
  'comms.notifyPrefs', 'comms.setNotifyPrefs', 'comms.claimPush',
  'comms.completePush', 'comms.pushCandidates',
  'readModels.leaderboard', 'readModels.shoreWalk', 'readModels.shoreList',
  'readModels.searchBeaches',
  'admin.stats', 'admin.searchUsers', 'admin.userLedger', 'admin.audit',
];

/** Implemented on Postgres (call sites migrated) but not yet on Firestore,
    with the reason each waits. Firestore stubs throw for these too; the
    list shrinks as their document shapes land (plan §4). */
export const FIRESTORE_NOT_IMPLEMENTED_COMMANDS: readonly string[] = [
  // Session lookup is privacy-authoritative (§2.7) and stays PG-served
  // until cutover; no sessions/{tokenHash} shape is committed yet.
  'accounts.sessionUser',
  // Needs the maintained per-item counter shape (§4.6), not a scan of
  // vote docs; lands with the read-model counters.
  'readModels.voteCounts',
  // neighborSlots sentinels are committed, but the obsolete-request
  // cleanup is an unbounded fan-out (any number of requests naming the
  // taken sides) and the beach-doc neighbor denorm fields land with
  // shoreWalk; both need their shape decided together.
  'beaches.linkNeighbors',
  // items/{id}.voteCount counter (§4.4) has no writer until toggleVote's
  // Firestore form lands; reading an unmaintained counter would lie.
  'readModels.voteCount',
  // Firestore transactions serialize concurrent toggles where Postgres
  // collapses them today; that is decision D12, not yet taken.
  'readModels.toggleVote',
  // Wave 3 economy/money: PG forms landed, Firestore shapes wait on the
  // inventory-lot document shape (users/{id}/inventory lots with royalty
  // provenance); gift also writes the recipient inbox entry, whose
  // sequence shape landed with wave 3 comms.
  'economy.giftItem',
  'economy.tradeIn',
  // Needs inventory lots + creatorRoyalties/royaltyStorePurchases
  // sentinel shapes committed together (plan §4.2, Appendix B).
  'money.claimCreditPurchase',
  'money.creditPurchaseReceipt',
];

export type AnyFn = (...args: never[]) => Promise<never>;

export function stubArea(area: Area, extra: readonly string[] = []): Record<string, AnyFn> {
  const out: Record<string, AnyFn> = {};
  for (const cmd of [...NOT_IMPLEMENTED_COMMANDS, ...extra]) {
    if (cmd.startsWith(`${area}.`)) {
      out[cmd.slice(area.length + 1)] = () => Promise.reject(new NotImplementedError(cmd));
    }
  }
  return out;
}

