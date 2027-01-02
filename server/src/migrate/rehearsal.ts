// Staging rehearsal prep (plan §8.3/§9, #330): the index/TTL manifest
// a fresh named Firestore database needs before the migrator writes to
// it, the cloud-mutation guard, and the gated command plan. The
// runbook is docs/FIRESTORE_REHEARSAL.md; the driver is
// scripts/firestore-rehearsal.mjs.
//
// Index list is compiled from the query-inventory headers in
// store/firestore.ts (+ firestorePush/Final/Gameplay). The fake and
// the emulator do not enforce composite indexes (plan §10), so this
// manifest applied to a fresh staging database is the only index
// proof. Single-field indexes are automatic and listed only where a
// header calls one out as load-bearing.

export interface CompositeIndex {
  collectionGroup: string;
  /** 'collection' = queried inside one parent doc; 'collection-group'
   *  = collectionGroup() query across parents. */
  scope: 'collection' | 'collection-group';
  fields: { path: string; order: 'asc' | 'desc' }[];
  purpose: string;
}

const idx = (
  collectionGroup: string,
  scope: CompositeIndex['scope'],
  fields: string,
  purpose: string,
): CompositeIndex => ({
  collectionGroup,
  scope,
  fields: fields.split(',').map((f) => {
    const [path, order] = f.trim().split(/\s+/);
    return { path, order: order === 'desc' ? 'desc' : 'asc' };
  }),
  purpose,
});

export const COMPOSITE_INDEXES: CompositeIndex[] = [
  idx('inbox', 'collection', 'readAt, seq', 'markRead batch loop'),
  idx('inbox', 'collection', 'actorId, readAt', 'block/unblock unread counter adjustment'),
  idx('inbox', 'collection', 'pushedAt, seq', 'push claim/recheck row re-read'),
  idx('inbox', 'collection-group', 'pushedAt, kind', 'push tick due candidates'),
  idx('neighborRequests', 'collection', 'toOwnerId, fromOwnerId', 'block cleanup'),
  idx('neighborRequests', 'collection', 'toBeach, createdAt desc', 'incoming requests list'),
  idx('sessions', 'collection', 'userId, expiresAt', 'expired-session prune (listSessions is single-field + in-memory sort)'),
  idx('identities', 'collection', 'userId, provider', 'identitySub lookup'),
  idx('beaches', 'collection', 'stretchEndEligible, stretchKey', 'shoreWalk stretch ends'),
  idx('beaches', 'collection', 'publicEligible, stars desc, updated_at desc, __name__', 'publicAnchor (explicit __name__ asc tie-break)'),
  idx('comments', 'collection', 'createdAt desc, commentId desc', 'item comments page'),
  idx('itemSubmissions', 'collection', 'submitterUserId, createdAt desc, id desc', 'creator submission list'),
  idx('itemSubmissions', 'collection', 'status, createdAt desc, id desc', 'review queue'),
  idx('itemSubmissions', 'collection', 'itemId, status', 'approved submission for item'),
  idx('priceHistory', 'collection', 'changedAt desc, legacyId desc', 'priceAt revision lookup'),
  idx('merchOrders', 'collection', 'status, paidAt', 'merch paid queue'),
  idx('merchOrders', 'collection', 'status, claimedAt', 'merch stale-claim recovery'),
  idx('merchOrders', 'collection', 'status, confirmedAt, sentAt', 'merch unconfirmed sends'),
  idx('notes', 'collection', 'fromId, hiddenAt', 'suspension hide sweep'),
  idx('pushSubscriptions', 'collection', 'userId, createdAt', 'push candidate subscriptions'),
  idx('starFirst', 'collection-group', 'active, at', 'shore velocity scan'),
  idx('pulls', 'collection', 'pool, createdAt desc', 'pull history page'),
  idx('referrals', 'collection', 'inviterId, createdAt', 'referral list'),
  idx('tradeIns', 'collection', 'userId, createdAt desc', 'trade-in history (Stage 1 proof)'),
  idx('creatorRoyalties', 'collection', 'creatorUserId, createdAt desc', 'royalty history (Stage 1 proof)'),
  // Saga sweeps (firestoreSagas.ts): collection-group equality by
  // reference field, paged by document id.
  idx('favorites', 'collection-group', 'beachId, __name__', 'beach deletion favorite sweep'),
  idx('starFirst', 'collection-group', 'beachId, __name__', 'beach deletion starFirst sweep'),
  idx('blocks', 'collection-group', 'blockedId, __name__', 'account deletion/merge block sweep'),
  idx('inbox', 'collection-group', 'beachId, __name__', 'beach deletion inbox cascade'),
  idx('inbox', 'collection-group', 'actorId, __name__', 'account deletion/merge actor scrub'),
  idx('inbox', 'collection-group', 'noteId, __name__', 'note deletion inbox scrub'),
  idx('votes', 'collection-group', 'userId, __name__', 'account deletion/merge vote sweep'),
  idx('comments', 'collection-group', 'userId, __name__', 'account deletion comment sweep'),
  idx('ratings', 'collection-group', 'raterId, __name__', 'account deletion/merge rating sweep'),
  idx('checkpoints', 'collection-group', 'fromBeachId, __name__', 'beach deletion/merge checkpoint scrub'),
  idx('checkpoints', 'collection-group', 'originBeachId, __name__', 'beach deletion/merge checkpoint scrub'),
  idx('copies', 'collection-group', 'copier, __name__', 'account deletion/merge copy sweep'),
  idx('neighbors', 'collection-group', 'neighborBeachId, __name__', 'beach deletion/merge neighbor sweep'),
  idx('lines', 'collection-group', 'beachId, __name__', 'beach deletion merch-line scrub'),
  idx('snack', 'collection-group', 'userId, __name__', 'account deletion/merge snack sweep'),
  idx('pier', 'collection-group', 'ownerId, __name__', 'account deletion/merge pier sweep'),
  idx('sections', 'collection-group', 'ownerId, __name__', 'account deletion/merge section sweep'),
  idx('pet', 'collection-group', 'lastFedBy, __name__', 'account deletion/merge pet scrub'),
  idx('petFeedLog', 'collection-group', 'feederId, __name__', 'account deletion/merge feed-log scrub'),
];

/** TTL policies: collection group + the Timestamp field Firestore
 *  deletes on. Writers/migrator stamp `expireAt` beside the epoch-ms
 *  `expiresAt` readers check (transform.ts). editSession fencing docs
 *  and giftCards deliberately have NO TTL. */
export const TTL_POLICIES: { collectionGroup: string; field: string; purpose: string }[] = [
  { collectionGroup: 'sessions', field: 'expireAt', purpose: 'expired user sessions (generation bump invalidates first)' },
  { collectionGroup: 'adminSessions', field: 'expireAt', purpose: 'expired admin sessions (batched prune is primary)' },
  { collectionGroup: 'accountLinkCodes', field: 'expireAt', purpose: 'expired merge link codes (consume checks expiry too)' },
  { collectionGroup: 'itemSubmissionSessions', field: 'expireAt', purpose: 'expired submission sessions (sweep is primary)' },
];

/** Load-bearing single-field indexes (automatic; verify present, do
 *  not create): inbox(seq desc), notes(legacyId), beaches(owner_id),
 *  identities(userId), accountLinkCodes(userId),
 *  itemSubmissionSessions(expiresAt), neighborRequests(fromBeach),
 *  neighborRequests(toBeach), events(createdAt),
 *  CG private(claimId) stale-claim candidates, comments(userId),
 *  comments(commentId), and the admin orderBy lists
 *  giftCards(issuedAt desc), promoCodes(createdAt desc),
 *  systemMessages(createdAt desc), adminAudit(createdAt desc). */
export const SINGLE_FIELD_INDEX_NOTES: string[] = [
  'inbox(seq desc)', 'notes(legacyId)', 'beaches(owner_id)',
  'identities(userId)', 'accountLinkCodes(userId)',
  'itemSubmissionSessions(expiresAt)', 'neighborRequests(fromBeach)',
  'neighborRequests(toBeach)', 'events(createdAt)',
  'CG private(claimId)', 'comments(userId)', 'comments(commentId)',
  'giftCards(issuedAt desc)', 'promoCodes(createdAt desc)',
  'systemMessages(createdAt desc)', 'systemMessages(legacyId desc)', 'adminAudit(createdAt desc)',
];

export const REHEARSAL_PROJECT = 'beech-staging';
export const REHEARSAL_DATABASE_PATTERN = /^fs-rehearsal-\d{8}(-\d+)?$/;

/** Cloud steps mutate staging. They run only when the operator passes
 *  --execute-cloud AND sets the guard env to the exact database name,
 *  so a copied command line cannot mutate a database the operator did
 *  not name twice. Production is refused unconditionally. */
export function assertRehearsalCloudGuard(args: {
  project: string;
  database: string;
  executeCloud: boolean;
  guardEnv: string | undefined;
}): void {
  if (args.project !== REHEARSAL_PROJECT) {
    throw new Error(
      `rehearsal cloud steps are staging-only: project must be ${REHEARSAL_PROJECT}, got ${args.project}`,
    );
  }
  if (!REHEARSAL_DATABASE_PATTERN.test(args.database)) {
    throw new Error(
      `rehearsal database must match fs-rehearsal-YYYYMMDD[-n], got ${args.database} ` +
        '(fresh named DB per rehearsal, plan §8.3; never (default), never a shared DB)',
    );
  }
  if (!args.executeCloud) {
    throw new Error(
      'cloud steps are plan-only without --execute-cloud; nothing was mutated',
    );
  }
  if (args.guardEnv !== args.database) {
    throw new Error(
      `set REHEARSAL_ALLOW_STAGING_MUTATION=${args.database} to confirm staging mutation of exactly that database`,
    );
  }
}

/** The gated cloud command plan, as argv arrays (no shell). Index
 *  creation is async: poll each index to READY before migrating —
 *  a query against a building index fails FAILED_PRECONDITION, which
 *  is the proof working as intended, not a migrator bug. */
export function rehearsalCloudPlan(
  database: string,
  // Resolved by the driver relative to itself, never the operator's
  // cwd: a plan run from the repo root must not create the DB/indexes
  // and then fail to find the migrator (partial staging mutation).
  migratorPath = 'scripts/migrate-to-firestore.mjs',
): string[][] {
  const plan: string[][] = [
    ['gcloud', 'services', 'enable', 'firestore.googleapis.com', `--project=${REHEARSAL_PROJECT}`],
    [
      'gcloud', 'firestore', 'databases', 'create',
      `--project=${REHEARSAL_PROJECT}`, `--database=${database}`,
      '--location=us-central1', '--type=firestore-native', '--edition=standard',
    ],
  ];
  for (const index of COMPOSITE_INDEXES) {
    plan.push([
      'gcloud', 'firestore', 'indexes', 'composite', 'create',
      `--project=${REHEARSAL_PROJECT}`, `--database=${database}`,
      `--collection-group=${index.collectionGroup}`,
      `--query-scope=${index.scope}`,
      ...index.fields.map(
        (f) => `--field-config=field-path=${f.path},order=${f.order === 'desc' ? 'descending' : 'ascending'}`,
      ),
    ]);
  }
  for (const ttl of TTL_POLICIES) {
    plan.push([
      'gcloud', 'firestore', 'fields', 'ttls', 'update', ttl.field,
      `--project=${REHEARSAL_PROJECT}`, `--database=${database}`,
      `--collection-group=${ttl.collectionGroup}`, '--enable-ttl',
    ]);
  }
  plan.push(
    ['gcloud', 'firestore', 'indexes', 'composite', 'list',
      `--project=${REHEARSAL_PROJECT}`, `--database=${database}`],
    // Synthetic-source write+verify (empty PGlite source when
    // DATABASE_URL is unset). A fixture-seeded or snapshot source is
    // the operator's explicit DATABASE_URL + SOURCE_SNAPSHOT choice.
    ['node', migratorPath, '--write',
      `--project=${REHEARSAL_PROJECT}`, `--database=${database}`, '--wipe-first'],
    ['node', migratorPath, '--verify',
      `--project=${REHEARSAL_PROJECT}`, `--database=${database}`],
  );
  return plan;
}

/** Timing template (plan §8.3/§9): record every phase against the
 *  recorded maximum outage and abort deadline. Local synthetic runs
 *  fill the same fields so rehearsals are comparable. */
export interface RehearsalTiming {
  runId: string;
  database: string;
  sourceSnapshot: string;
  startedAt: string;
  phasesMs: Record<string, number>;
  docsWritten?: number;
  docsDeleted?: number;
  verifyOk?: boolean;
  manifestHash?: string;
  maxOutageMs?: number;
  abortDeadlineMs?: number;
  notes: string[];
}
