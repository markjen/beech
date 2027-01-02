// Shadow writer-participation coverage (plan §7.1, #330): every one of
// the 263 declared BeechStore commands classified as participating
// (journaled through withShadowCommand at its serving call site),
// read-only (no mutation to journal; read-compare is §7.2), or gap
// (a writer that does not participate yet, with the reason). The
// snapshot boundary only fences participating writers, so enablement
// requires the gap list empty — this inventory is the gate checklist,
// asserted complete against the store.ts interface in
// test/shadowWiring.test.ts (a new command fails that test until it
// is classified here).
//
// Bounded first participating set: gift / trade-in / credit-shop buy /
// star / visit — the high-value gameplay mutations whose args are
// fully determined at the command boundary (buy journals its priced
// claim args, royalty refs included, via the argsOf extractor).
// Dispatch lives in shadowDispatch.ts (worker-side; the serving path
// imports only this module + shadow.ts, never the Firestore stack).

export const SHADOW_PARTICIPATING_COMMANDS = [
  'economy.giftItem', 'economy.tradeIn', 'money.claimCreditPurchase', 'beaches.star',
  'comms.visitBeach',
] as const;
export type ShadowParticipatingCommand = (typeof SHADOW_PARTICIPATING_COMMANDS)[number];

/** No mutation: nothing to journal. Includes planMerge (preview) and
    creditPurchaseReceipt (replay lookup; the claim journals). */
export const SHADOW_READ_ONLY_COMMANDS: readonly string[] = [
  'accounts.appleRevocationTokens', 'accounts.findByIdentity', 'accounts.getProfile',
  'accounts.identitySub', 'accounts.isNewAccount', 'accounts.listIdentities',
  'accounts.listSessions', 'accounts.lookupLinkCode', 'accounts.planMerge', 'accounts.sessionUser',
  'admin.beach', 'admin.beachDetail', 'admin.beachSand', 'admin.bucks', 'admin.listAudit',
  'admin.listGiftCards', 'admin.listPromos', 'admin.listReports', 'admin.listSystemMessages',
  'admin.redemptions', 'admin.referrals', 'admin.searchBeaches', 'admin.searchUsers',
  'admin.sessionByTokenHash', 'admin.stats', 'admin.submissionFile', 'admin.userDetail',
  'beaches.allowance', 'beaches.awaySummary', 'beaches.byCode', 'beaches.byId',
  'beaches.castleDesign', 'beaches.castleDesigns', 'beaches.checkpoint', 'beaches.checkpointUse',
  'beaches.checkpoints', 'beaches.codeExists', 'beaches.copyInfo', 'beaches.copySource',
  'beaches.count', 'beaches.hasNeighborRequest', 'beaches.lastAutoCheckpointAt',
  'beaches.leaseState', 'beaches.linkedNeighbor', 'beaches.listFavorites', 'beaches.listMine',
  'beaches.liveState', 'beaches.liveStatus', 'beaches.loadSand', 'beaches.neighborRequestSide',
  'beaches.neighborRequests', 'beaches.pierCounts', 'beaches.resolveMine', 'beaches.sectionCounts',
  'beaches.shareMeta', 'beaches.stars', 'catalog.adminSubmission', 'catalog.adminSubmissions',
  'catalog.creatorForItem', 'catalog.creatorSubmissions', 'catalog.listComments',
  'catalog.myCommentIds', 'catalog.offerById', 'catalog.offerForProduct', 'catalog.offers',
  'catalog.priceAt', 'catalog.submissionLink', 'catalog.submissionSessionUser',
  'comms.inboxSummary', 'comms.isBlocked', 'comms.listBlocks', 'comms.notifyPrefs',
  'comms.pushCandidates', 'economy.digFinds', 'economy.digState', 'economy.guideDone',
  'economy.guideProbe', 'economy.inventory', 'economy.itemsElsewhere', 'economy.ownedCounts',
  'economy.ownedTotals', 'economy.placedShort', 'economy.pullState', 'economy.referrals',
  'economy.tradeBag', 'merch.order', 'merch.orderIdForPaymentIntent', 'merch.orderLines',
  'merch.ownBeaches', 'merch.paidQueue', 'merch.printDesign', 'merch.shoreUser',
  'merch.unconfirmedSends', 'money.balance', 'money.creditPurchaseReceipt', 'money.findWebOrder',
  'money.giftCardState', 'money.ledger', 'money.promoPreview', 'money.steamOrder',
  'money.webOrder', 'pets.bag', 'pets.beachPet', 'pets.bondProgress', 'pets.countConsumable',
  'pets.hasVisitorFedToday', 'pets.recentFeeders', 'readModels.beachRating',
  'readModels.leaderboard', 'readModels.myVote', 'readModels.publicAnchor',
  'readModels.publicBeachSand', 'readModels.randomPublicCode', 'readModels.searchBeaches',
  'readModels.shoreBeach', 'readModels.shoreCounts', 'readModels.shoreList',
  'readModels.shoreWalk', 'readModels.sitemapBeaches', 'readModels.uniqueFinders',
  'readModels.voteCount', 'readModels.voteCounts',
];

/** Gap writers whose reason is more specific than the default. */
export const SHADOW_GAP_REASONS: Readonly<Record<string, string>> = {
  'accounts.attachIdentity': 'secret-bearing args (redaction/replay design first)',
  'accounts.checkEditSession': 'read with write side-effect (trim/ensure/touch)',
  'accounts.consumeLinkCode': 'secret-bearing args (redaction/replay design first)',
  'accounts.createAccount': 'secret-bearing args (redaction/replay design first)',
  'accounts.deleteAccount': 'saga/multi-transaction drain (§5)',
  'accounts.executeMerge': 'saga/multi-transaction drain (§5)',
  'accounts.issueLinkCode': 'secret-bearing args (redaction/replay design first)',
  'accounts.lockForWrite': 'composition primitive (journal the outer command, not the part)',
  'accounts.startSession': 'secret-bearing args (redaction/replay design first)',
  'accounts.storeAppleRefreshToken': 'secret-bearing args (redaction/replay design first)',
  'admin.audit': 'composition primitive (journal the outer command, not the part)',
  'admin.clearBeach': 'blob/sand bytes (journal args carry digests; replay design first)',
  'admin.deleteBeach': 'saga/multi-transaction drain (§5)',
  'admin.sendSystemMessage': 'saga/multi-transaction drain (§5)',
  'admin.startSession': 'secret-bearing args (redaction/replay design first)',
  'beaches.ageBeachForDev': 'dev-only writer',
  'beaches.copyBeach': 'blob/sand bytes (journal args carry digests; replay design first)',
  'beaches.deleteMine': 'saga/multi-transaction drain (§5)',
  'beaches.putCheckpoint': 'blob/sand bytes (journal args carry digests; replay design first)',
  'beaches.saveSand': 'blob/sand bytes (journal args carry digests; replay design first)',
  'beaches.writeOnto': 'blob/sand bytes (journal args carry digests; replay design first)',
  'catalog.applyReview': 'blob/sand bytes (journal args carry digests; replay design first)',
  'catalog.createSubmission': 'blob/sand bytes (journal args carry digests; replay design first)',
  'catalog.issueSubmissionSession': 'secret-bearing args (redaction/replay design first)',
  'comms.appendInbox': 'composition primitive (journal the outer command, not the part)',
  'comms.claimPush': 'saga/multi-transaction drain (§5)',
  'comms.completePush': 'saga/multi-transaction drain (§5)',
  'comms.foldDay': 'composition primitive (journal the outer command, not the part)',
  'comms.inbox': 'read with write side-effect (trim/ensure/touch)',
  'comms.recheckPush': 'saga/multi-transaction drain (§5)',
  'comms.subscribePush': 'secret-bearing args (redaction/replay design first)',
  'economy.devGrantItem': 'dev-only writer',
  'economy.pullHistory': 'read with write side-effect (trim/ensure/touch)',
  'merch.claimForSend': 'saga/multi-transaction drain (§5)',
  'readModels.expireRisingStars': 'Firestore-only maintenance job (PG no-op; journal at shadow wiring)',
  'merch.createOrder': 'blob/sand bytes (journal args carry digests; replay design first)',
  'merch.markConfirmed': 'external provider effect outside tx',
  'merch.markPaid': 'external provider effect outside tx',
  'merch.markRefunded': 'external provider effect outside tx',
  'merch.markSent': 'external provider effect outside tx',
  'merch.markShipped': 'external provider effect outside tx',
  'merch.recoverStaleClaims': 'saga/multi-transaction drain (§5)',
  'money.cancelSteamOrder': 'external provider effect outside tx',
  'money.cancelWebOrder': 'external provider effect outside tx',
  'money.markSteamOrderRefunded': 'external provider effect outside tx',
  'money.revokePurchase': 'external provider effect outside tx',
  'money.settleSteamOrder': 'external provider effect outside tx',
  'money.settleStorePurchase': 'external provider effect outside tx',
  'money.settleWebOrder': 'external provider effect outside tx',
  'pets.consumeItem': 'composition primitive (journal the outer command, not the part)',
};

export const SHADOW_GAP_DEFAULT_REASON = 'not-yet-wired writer';

export type ShadowCoverage =
  | { status: 'participating' }
  | { status: 'read-only' }
  | { status: 'gap'; reason: string };

const PARTICIPATING = new Set<string>(SHADOW_PARTICIPATING_COMMANDS);
const READ_ONLY = new Set<string>(SHADOW_READ_ONLY_COMMANDS);

export function shadowCoverage(command: string): ShadowCoverage {
  if (PARTICIPATING.has(command)) return { status: 'participating' };
  if (READ_ONLY.has(command)) return { status: 'read-only' };
  return { status: 'gap', reason: SHADOW_GAP_REASONS[command] ?? SHADOW_GAP_DEFAULT_REASON };
}

/** Result form whose digest is journaled and re-derived on replay.
    Target-assigned ids are dropped (gift inboxId: Postgres row id vs
    Firestore seq are not comparable); everything else is the command
    result verbatim. Shared by the journaling call sites and the
    dispatch table so the two digests are computed over the same form. */
export function shadowResultOf(command: string, result: unknown): unknown {
  if (command === 'economy.giftItem' && result && typeof result === 'object') {
    const { inboxId: _dropped, ...rest } = result as Record<string, unknown>;
    return rest;
  }
  return result ?? null;
}

/** Effect summary journaled beside the result: the externally visible
    consequences a replay must reproduce, derived deterministically
    from args + result (no target-assigned ids). */
export function shadowEffectsOf(command: string, args: unknown, result: unknown): unknown {
  const a = (args ?? {}) as Record<string, unknown>;
  const r = (result ?? {}) as Record<string, unknown>;
  // A replayed attempt mutated nothing; emitting the effect again
  // would double-count it in §7.4 outcome accounting (buy 'already'
  // likewise emits [] via its status check below).
  if (r.replayed === true) return [];
  switch (command) {
    case 'economy.giftItem':
      return r.status === 'sent' ? [{ type: 'gift', from: a.from, to: a.to, item: a.item }] : [];
    case 'economy.tradeIn':
      return r.status === 'traded' ? [{ type: 'trade-in', userId: a.userId, lines: r.lines }] : [];
    case 'money.claimCreditPurchase':
      return r.status === 'granted'
        ? [{ type: 'credit-purchase', userId: a.userId, ref: a.ref, grant: a.grant, royalties: a.royalties }]
        : [];
    case 'beaches.star':
      return [{ type: 'star', userId: a.userId, beachId: a.beachId }];
    case 'comms.visitBeach':
      return r.status === 'visited'
        ? [{ type: 'visit', userId: a.userId, ownerId: a.ownerId, beachId: a.beachId,
             shells: a.shells, note: a.note, item: a.item }]
        : [];
    default:
      return [];
  }
}
