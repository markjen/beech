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
  'economy.recordDigFind', 'economy.giftItem', 'economy.tradeIn',
  'economy.guideStep', 'economy.claimReferral',
  'money.ledger', 'money.clawBack', 'money.settleStorePurchase',
  'money.settleWebOrder', 'money.revokePurchase', 'money.redeemGiftCard',
  'money.claimCreditPurchase', 'money.issueGiftCard',
  'merch.createOrder', 'merch.markPaid', 'merch.claimForSend', 'merch.markSent',
  'merch.sweepCandidates', 'merch.order', 'merch.printDesign',
  'pets.beachPet', 'pets.feed', 'pets.adopt', 'pets.stow', 'pets.place',
  'pets.bag', 'pets.visitorFeed',
  'comms.inbox', 'comms.markRead', 'comms.visitBeach', 'comms.reportNote',
  'comms.block', 'comms.unblock', 'comms.subscribePush', 'comms.unsubscribePush',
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
  // favorites/starFirst shapes are committed, but star also writes the
  // folded owner inbox row; the inbox per-recipient sequence + unread
  // counter shape lands with the comms extraction, and a fold doc
  // without its sequence would be a second shape to migrate.
  'beaches.star',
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

