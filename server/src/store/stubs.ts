// Tracked not-yet-implemented BeechStore commands, shared by every backend
// (Firestore migration #330). Shrinks as aggregates are extracted; contract
// tests assert every entry really throws on each backend and no implemented
// command is listed.

import { NotImplementedError } from './types.js';

export const AREAS = ['accounts', 'beaches', 'economy', 'money', 'merch', 'pets', 'comms', 'readModels', 'admin'] as const;
export type Area = (typeof AREAS)[number];

/** Commands declared in store.ts but not yet implemented on any backend. */
export const NOT_IMPLEMENTED_COMMANDS: readonly string[] = [
  'accounts.findByIdentity', 'accounts.createWithHomeBeach', 'accounts.sessionUser',
  'accounts.startSession', 'accounts.endSession', 'accounts.attachIdentity',
  'accounts.claimEditSession', 'accounts.planMerge', 'accounts.executeMerge',
  'accounts.deleteAccount',
  'beaches.byId', 'beaches.loadSand', 'beaches.saveSand', 'beaches.takeLease',
  'beaches.linkNeighbors', 'beaches.star', 'beaches.unstar', 'beaches.listMine',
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
  'readModels.searchBeaches', 'readModels.voteCounts',
  'admin.stats', 'admin.searchUsers', 'admin.userLedger', 'admin.audit',
];

export type AnyFn = (...args: never[]) => Promise<never>;

export function stubArea(area: Area): Record<string, AnyFn> {
  const out: Record<string, AnyFn> = {};
  for (const cmd of NOT_IMPLEMENTED_COMMANDS) {
    if (cmd.startsWith(`${area}.`)) {
      out[cmd.slice(area.length + 1)] = () => Promise.reject(new NotImplementedError(cmd));
    }
  }
  return out;
}

