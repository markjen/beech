// BeechStore: the flow-level data-layer boundary for the Firestore migration
// (plan §3, tracking issue #330).
//
// Why commands, not repositories/CRUD: the load-bearing flows are
// single-statement atomic idioms (conditional UPDATE ... RETURNING,
// ON CONFLICT fold, CTE balance+ledger). A generic get/put/query layer would
// re-expose check-then-act races Postgres makes impossible. Each method here
// is one atomic unit with a domain name and a result type encoding its
// outcomes. Read models are separate because their Firestore forms are
// maintained counters/denormalization, not the same query.
//
// Unit-of-work contract (binding on every implementation and caller):
// - `transact(fn)` composes commands atomically. On Postgres it is one
//   transaction (nested calls join it); on Firestore it is one
//   runTransaction whose callback MAY RE-RUN. Therefore `fn` and every
//   command body must be pure and re-runnable: no I/O, no external calls,
//   no Date.now()/random — decisions arrive as arguments (CommandContext),
//   side effects leave as returned Effect[] (types.ts).
// - Inside a command: read-all -> decide -> write-all (Firestore requires
//   reads before writes). "Write then read back" becomes "compute, return".
// - Read order follows today's lock order (plan §3.1): promo before player,
//   both users/beaches sorted by id, order before purchase/promo/player,
//   submission before creator, push state before subs before inbox.
//   Read-set coverage is the reviewed artifact, replacing lock-set review.
// - Each command declares its write-set bound when implemented; flows that
//   can exceed it route to their saga path (plan §3.4, §5), never fail at
//   commit. Merge/delete/system fan-out are sagas with 'in-progress'
//   outcomes Postgres never returns — a named leak, not a hidden one.
//
// Status: Stage 3 extraction waves 1-4: beaches.byCode/byId/star/unstar/
// listFavorites/linkNeighbors, money.balance/credit/clawBack/
// claimCreditPurchase/creditPurchaseReceipt, economy.giftItem/tradeIn,
// readModels.voteCounts/voteCount/myVote/toggleVote
// are implemented on Postgres with call sites migrated; wave 3 (comms)
// adds inbox/inboxSummary/markRead/appendInbox/foldDay/block/unblock/
// listBlocks/isBlocked/reportNote on Postgres + Firestore shapes; wave 4
// (accounts/auth) adds identity resolution/creation, sessions, profile,
// link codes, identity attach/list, Apple-token storage, and edit-session
// claim/check on both backends (merge/delete sagas stay tracked); wave 4
// (beaches CRUD + shoreWalk) adds beaches.create/updateMine/deleteMine/
// listMine/allowance/count/resolveMine/linkedNeighbor,
// readModels.shoreWalk/publicAnchor/beachRating, comms.visitBeach and
// accounts.isNewAccount (Firestore gaps tracked in stubs.ts where the
// cascade saga / inventory-lot shapes are not yet committed); wave 4
// (catalog) adds comments/submissions/offers/price-history; wave 5
// (payments/webhooks) adds store/web/Steam settle, refund obligations,
// promo/gift-card (Firestore settle/revoke tracked in stubs.ts); wave 5
// (save/editor + inventory reads) adds beaches.loadSand/saveSand/
// saveSections/takeLease/giveUpLease/leaseState/sectionCounts/pierCounts
// and economy.inventory/tradeBag/ownedCounts/itemsElsewhere/placedShort on both
// backends; wave 5 (merch + admin) adds the merch order queue
// (claim/complete/fail + tick sweep) and bounded admin reads/actions
// (user search/detail incl. ledger, audit append, note suspension
// toggle — privacy-authoritative, PG-served until cutover); wave 6
// (gameplay) adds the pets aggregate (beach pet/bond/feed/adopt/
// stow/place/bag/visitor-feed/snack toss + return, treat
// consume/grant — pgPets.ts + firestorePets.ts) and
// readModels.leaderboard (Firestore velocity writers + expiry job
// landed in the gaps wave, with vote counter, link/unlink denorms,
// allowance); wave 7
// (push + live + shore) adds subscribe/unsubscribe, notify prefs,
// the claim/recheck/complete claim-token steps + tick candidates,
// live-sim catch-up/here/viewed/status, and shore lists/search/
// counts/images/random/sitemap, copy provenance, share meta, and
// unique finders on both backends (dispatch itself stays in
// push.ts, outside any transaction); wave 8 (admin remainder +
// ledger) adds admin sessions, stats, gift-card/promo admin,
// redemptions/referrals/bucks reads, beach admin
// (search/detail/update/new-code/unlink/clear), ledger
// adjustment/debt forgiveness/purchase refund, reports,
// system-message list and audit list, plus money.ledger —
// Postgres verbatim, Firestore forms where shapes are committed
// and tracked gaps elsewhere (stubs.ts); the system-message
// fan-out and admin beach delete stay saga-blocked in
// adminApp.ts (plan §5.4). The rest throw
// push.ts, outside any transaction); wave 9a (app gameplay part 1)
// adds checkpoints/castle designs, pull/dig state + claims, guide
// steps/probes, referral claim/list/settle, unique-item claim, and
// item-submission sessions on Postgres (pgGameplay.ts), with
// Firestore forms for the metadata/state shapes and tracked gaps
// where a grant writes inventory lots or sand bytes belong in GCS
// (stubs.ts); wave 9b (final extractable remainder) adds the player
// write lock, dev age/grant, away summary/seen, neighbor requests +
// unlink, code rotation, pier land/lift, copy source/write-onto/copy,
// and owned totals — after it, the only raw SQL left outside the
// store is the §5 saga work (accountMerge, delete account/beach,
// system-message fan-out) and the migrations runner; the §5.4 wave
// then landed accounts.deleteAccount + admin.deleteBeach +
// admin.sendSystemMessage on Postgres (pgDelete.ts: tombstone/job
// record + cascade drain, fan-out batches <=499) with Firestore
// forms tracked in stubs.ts, leaving zero raw SQL outside the store
// except the migrations runner, which the ratchet now excludes
// explicitly as offline schema tooling. The rest throw
// NotImplementedError and are tracked in NOT_IMPLEMENTED_COMMANDS
// (stubs.ts), plus FIRESTORE_NOT_IMPLEMENTED_COMMANDS for commands whose
// Postgres form landed before their Firestore shape exists. The raw-SQL
// ratchet (scripts/rawSqlRatchet.mjs) keeps the un-migrated count from
// growing and drops by exactly the migrated count each wave.

import type { BeachId, CommandContext, UserId, WithEffects } from './types.js';
import type { DbStatsSnapshot } from '../observability.js';
import type { BeachJson, NodeRow, Side, Step } from '../shore.js';
import type { PetAppearance } from '../petAppearance.js';

export type { BeachId, CommandContext, Effect, Page, PageResult, UserId, WithEffects } from './types.js';
export { NotImplementedError, StoreError, type StoreErrorKind } from './types.js';

/** DTOs tighten as each aggregate is extracted; until then they are opaque
    records so the taxonomy compiles without inventing shapes. */
export type Dto = Record<string, unknown>;

export interface SessionUser {
  id: UserId;
  name: string;
  /** epoch ms; the caller decides expiry against its clock, as today */
  expiresAt: number;
}

export interface AccountProfile {
  id: UserId;
  name: string;
  nameChosen: boolean;
}

export type CreateAccountResult =
  | { status: 'created'; profile: AccountProfile }
  | { status: 'identity-taken' | 'code-taken' };

export interface SessionInfo {
  /** SHA-256 of the bearer token — the session's id, never the token. */
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
}

/** What merging absorbed into survivor would do (account link preview). */
export interface MergePreview {
  survivor: { id: string; name: string };
  absorbed: { id: string; name: string };
  /** the absorbed account holds nothing to move: the old empty-account fast path */
  empty: boolean;
  /** things that stop the merge; empty means it can go ahead */
  blocks: string[];
  beaches: { moved: number; survivorHas: number; allowanceAfter: number; overAllowance: boolean };
  inventory: { rowsMerged: number; rowsMoved: number; quantitySummed: number };
  /** beech-buck credit (cents) and creator-credit debt (cents) moving to the survivor */
  creditCents: number;
  debtCents: number;
  purchases: number;
  checkpoints: number;
  favorites: { moved: number; deduped: number; discarded: number };
  stars: { moved: number; deduped: number; discarded: number };
  ratings: { moved: number; discarded: number };
  neighbors: { linksRetired: number; requestsRetired: number };
  referrals: { moved: number; dropped: number; reranked: number };
  submissions: number;
  inbox: { moved: number; folded: number };
  sessionsInvalidated: number;
  /** human-readable lines, in the order the UI shows them */
  notes: string[];
}

export type MergeResult =
  | { status: 'merged'; preview?: MergePreview }
  | { status: 'blocked' | 'needs-confirm'; preview: MergePreview }
  | { status: 'code-gone' | 'in-progress' };

export interface Accounts {
  /** Sign-in identity resolution: the account a verified provider
      identity belongs to. Privacy-authoritative (§2.7): PG-served until
      cutover. 0 writes; reads identity sentinel + user (Firestore:
      identities/{provider}_{hash(sub)} -> users/{id}, one snapshot). */
  findByIdentity(ctx: CommandContext, a: { provider: string; sub: string }): Promise<AccountProfile | null>;
  /** One account-creation attempt with caller-minted id + neighbor code
      (the sign-in handler retries collisions with fresh candidates, as
      today). Postgres runs the verbatim user + identity inserts and a
      unique violation still throws for the handler's retry; Firestore
      decides identity/code ownership from the sentinel read set and
      returns 'identity-taken'/'code-taken' with no partial writes.
      Neither form resolves a concurrent sign-in to the winner's account
      — that atomic create-or-resolve is decision D11, not smuggled in.
      Write-set bound: user + identity + neighborCodes sentinel. */
  createAccount(ctx: CommandContext, a: { id: UserId; provider: string; sub: string; name: string; neighborCode: string; email: string | null }): Promise<CreateAccountResult>;
  /** Everyone has a home beach (id == user id, code == neighbor code);
      create it if missing, else no-op (PG ON CONFLICT DO NOTHING: a
      code already naming another beach succeeds without one, never
      fails sign-in; Firestore also repairs a missing beachCodes
      sentinel for an existing beach). Write-set bound: ≤1 beach +
      ≤1 beachCodes sentinel. */
  ensureHomeBeach(ctx: CommandContext, a: { userId: UserId }): Promise<void>;
  /** Provider name refresh on sign-in: applies only while the user has
      not chosen a screen name; returns the resulting name, or null for
      a missing user. Write-set bound: ≤1 user. (Firestore owner-name
      denorm propagation to beach docs is the versioned projection of
      plan §4.1, not this command.) */
  refreshProviderName(ctx: CommandContext, a: { userId: UserId; name: string }): Promise<string | null>;
  /** Verified-email refresh (Google sign-in/attach): an absent address
      never reaches here, so a stored one is never blanked.
      Write-set bound: ≤1 user. */
  refreshVerifiedEmail(ctx: CommandContext, a: { userId: UserId; email: string }): Promise<void>;
  /** Privacy-authoritative (plan §2.7): PG-served until cutover.
      Write-set bound: 0 writes; reads ≤1 session + its user. Firestore
      sessions/{tokenHash} carries the user's sessionGeneration at
      issue; a generation bump (merge freeze, §5.1) invalidates it
      without deleting the doc. Expiry stays the caller's call. */
  sessionUser(ctx: CommandContext, a: { tokenHash: string }): Promise<SessionUser | null>;
  /** Account younger than freeTextAfterMs (quick-notes-only window).
      A missing account (or invalid id) reads as NOT new, matching
      today's lookup (created_at falls back to 0, far outside any
      window). 0 writes. */
  isNewAccount(ctx: CommandContext, a: { userId: UserId; freeTextAfterMs: number }): Promise<boolean>;
  /** Start a session for a caller-minted token hash; a duplicate hash
      throws (PG PK), never reassigns. Write-set bound:
      1 session doc/row (Firestore stamps sessionGeneration + TTL). */
  startSession(ctx: CommandContext, a: { userId: UserId; tokenHash: string; ttlMs: number }): Promise<void>;
  /** Delete the user's expired sessions (sign-in cleanup).
      Write-set bound: the user's expired sessions, batched ≤500/tx on
      Firestore (ambient transact: bounded by the caller's composition). */
  pruneExpiredSessions(ctx: CommandContext, a: { userId: UserId }): Promise<void>;
  /** The user's sessions, newest first. 0 writes; reads the user's
      sessions (Firestore: userId == alone, single-field, sorted in
      memory, unbounded; sessions(userId, expiresAt) serves prune). */
  listSessions(ctx: CommandContext, a: { userId: UserId }): Promise<SessionInfo[]>;
  /** Revoke one session by token hash (logout); missing is a no-op.
      Write-set bound: ≤1 session delete. */
  endSession(ctx: CommandContext, a: { tokenHash: string }): Promise<void>;
  /** Profile read. 0 writes; reads ≤1 user. */
  getProfile(ctx: CommandContext, a: { userId: UserId }): Promise<{ id: UserId; name: string } | null>;
  /** Chosen screen name (marks name_chosen). Null for a missing user.
      Write-set bound: ≤1 user (owner-name projection as above). */
  updateProfile(ctx: CommandContext, a: { userId: UserId; name: string }): Promise<{ id: UserId; name: string } | null>;
  /** Attach a verified identity to the signed-in account; never moves
      data. A missing user throws (PG FK), leaving no dangling identity.
      Write-set bound: ≤1 identity sentinel. */
  attachIdentity(ctx: CommandContext, a: { userId: UserId; provider: string; sub: string }): Promise<'attached' | 'already-mine' | 'owned-by-other'>;
  /** Providers attached to the account, alphabetical. 0 writes. */
  listIdentities(ctx: CommandContext, a: { userId: UserId }): Promise<string[]>;
  /** One attached identity's provider subject (Steam checkout needs the
      SteamID), or null. 0 writes; reads the user's identities. */
  identitySub(ctx: CommandContext, a: { userId: UserId; provider: string }): Promise<string | null>;
  /** Store the Apple refresh token for revocation on delete. The token
      is a secret: it never enters logs, manifests, or the command
      journal (§2.7). Missing identity is a no-op. Write-set: ≤1. */
  storeAppleRefreshToken(ctx: CommandContext, a: { sub: string; clientId: string; refreshToken: string }): Promise<void>;
  /** Apple tokens to revoke before account deletion (the delete itself
      is the §5.4 saga). 0 writes. */
  appleRevocationTokens(ctx: CommandContext, a: { userId: UserId }): Promise<{ refreshToken: string; clientId: string }[]>;
  /** Issue a one-time link code (caller-minted hash), replacing the
      user's previous code. Postgres also sweeps every expired code;
      Firestore leaves expired codes to TTL (lookup/consume check
      expiry either way). A missing user throws (PG FK), leaving no
      dangling code. Write-set bound: 1 code + own prior codes,
      Firestore batched ≤500 writes/tx (ambient transact: bounded by
      the caller's composition). */
  issueLinkCode(ctx: CommandContext, a: { userId: UserId; codeHash: string; ttlMs: number }): Promise<{ expiresAt: number }>;
  /** The account a link code belongs to, expiry included for the
      caller's check. 0 writes; reads ≤1 code. */
  lookupLinkCode(ctx: CommandContext, a: { codeHash: string }): Promise<{ userId: UserId; expiresAt: number } | null>;
  /** Consume a link code exactly once: delete + return its owner, or
      null when missing/expired. accounts.executeMerge consumes the
      code inside its own freeze; this command remains for tx-bound
      composition. Write-set bound: ≤1 code delete. */
  consumeLinkCode(ctx: CommandContext, a: { codeHash: string }): Promise<UserId | null>;
  /** Claim the one active edit session, fencing every older instance.
      Postgres holds the player write lock, as today; Firestore's
      users/{id}/private/editSession doc is the serializing read set
      (beach saves must include it when they extract — shape
      commitment). No TTL: fencing never expires (§4.7).
      created_at/last_seen_at sampled after the lock/read-set
      (ctx.nowAfterLock). Write-set bound: 1 edit-session row/doc. */
  claimEditSession(ctx: CommandContext, a: { userId: UserId; token: string }): Promise<{ wasEditing: boolean }>;
  /** Is this token the current editor? With touch, the heartbeat also
      refreshes last_seen_at (only when active, as today; sampled via
      ctx.nowAfterLock). Write-set bound: ≤1 edit-session update. */
  checkEditSession(ctx: CommandContext, a: { userId: UserId; token: string; touch: boolean }): Promise<boolean>;
  /** Take the player's write lock inside the caller's transaction
      (withPlayerWriteLock in app.ts): Postgres SELECT ... FOR NO KEY
      UPDATE; Firestore reads the user doc into the tx read set, which
      is the serialization point. A missing user locks nothing and does
      not throw, as today. Write-set bound: 0 writes. Compose inside
      transact — standalone it only reads. */
  lockForWrite(ctx: CommandContext, a: { userId: UserId }): Promise<void>;
  /** Merge preview (plan §5.1): read-only analysis of folding absorbed
      into survivor, incl. blocks and over-allowance (merged beaches may
      exceed the creation cap; nothing is deleted to fit). 0 writes. */
  planMerge(ctx: CommandContext, a: { survivorId: UserId; absorbedId: UserId; beachCap: number }): Promise<MergePreview>;
  /** Execute the merge. Postgres: freeze both accounts under their row
      locks, consume the link code exactly once at freeze, record the
      account_merges job, bump absorbed session generation, run every
      step in the same transaction (crash = rollback, retry with the
      same code; duplicate after success = 'merged'). Blocked /
      needs-confirm / code-gone write nothing and don't spend the code;
      a party already merge-frozen or deletion-tombstoned (§5.4)
      answers 'in-progress', also writing nothing.
      Firestore: the §5.1 saga (firestoreSagas.ts) freezes, then
      drains idempotent steps in-call, returning 'in-progress' only
      for a fence conflict or a guard that kept moving (job stays
      resumable). Ambient composition throws retryable. Write-set
      bound: unbounded (whole-account fold) on PG's one tx; saga
      steps <=499 writes per transaction on Firestore. */
  executeMerge(ctx: CommandContext, a: { survivorId: UserId; absorbedId: UserId; beachCap: number; linkCodeHash: string; confirmed: boolean }): Promise<MergeResult>;
  /** Delete the account (plan §5.4 saga). Postgres: committed
      tombstone first (deletion_jobs record + deletion_state fence,
      beaches hidden off-shore, session generation bumped so sessions
      fail closed), then the FK-cascade drain; a crash between leaves
      a resumable tombstoned job and calling again finishes it, a
      duplicate after success answers deleted from the done job, and
      a merge-frozen account answers 'in-progress' writing nothing.
      Firestore: tombstone + batched subcollection/sentinel sweep
      (firestoreSagas.ts) drains in-call; 'in-progress' only for a
      merge-frozen account. Write-set bound: tombstone 1 job + 1
      user + own beaches (hide remainder batches first); drain
      unbounded cascade on PG, <=499/step on Firestore. */
  deleteAccount(ctx: CommandContext, a: { userId: UserId }): Promise<WithEffects<{ deleted: boolean }> | 'in-progress'>;
}

/** One of my beaches as GET /beaches/mine serves it (myBeaches, app.ts). */
export interface MyBeach {
  id: BeachId;
  code: string;
  name: string;
  home: boolean;
  onShore: boolean;
  location: string | null;
  updatedAt: number | null;
  items: Record<string, number>;
  left: (BeachJson & { yours: boolean }) | null;
  right: (BeachJson & { yours: boolean }) | null;
  pierSite: boolean;
  pier: 'active' | 'paused' | null;
  sections: string[];
  sectionsRev: number;
}

/** A beach's saved sand + save metadata (sendBeach / save probes).
    sand is null for a beach that exists but was never saved; the whole
    result is null for no such beach. items is the placed-item count map
    the last save stored (distinct ids bounded by the save's object cap,
    2,000 — in practice catalog-sized; Firestore keeps it on the beach
    doc and the <=768 KiB sand bytes in beaches/{id}/sand/current, plan
    §4.5, so shore lists never fetch the blob). */
export interface SandSave {
  location: string | null;
  nx: number;
  ny: number;
  version: number;
  updatedAt: number | null;
  epoch: number;
  simulatedUntil: number | null;
  items: Record<string, number>;
  sand: Uint8Array | null;
}

export type SaveSandResult =
  | { status: 'saved'; version: number; epoch: number }
  | { status: 'fenced' | 'leased' | 'restored' | 'not-found' }
  | { status: 'over-bag'; short: { item: string; need: number; have: number }[] };

export type SaveSectionsResult =
  | { status: 'saved'; rev: number }
  | { status: 'fenced' | 'not-found' | 'stale-rev' | 'over-bag' };

/** One bag row as GET /inventory serves it (a lot since migration 56). */
export interface InventoryRow {
  item: string;
  quantity: number;
  source: string;
  acquiredAt: number;
  expiresAt: number | null;
  foundBy?: string;
  foundAt?: number;
}

/** One checkpoint as the API serves it (sand bytes only via
    beaches.checkpoint). `fromBeach.name` is the beach's current name
    when it still exists, else the name it had when checkpointed. */
export interface CheckpointSummary {
  id: string;
  name: string;
  kind: 'named' | 'auto' | 'tide';
  source: 'beach' | 'import' | 'copy';
  fromBeach: { id: string; name: string } | null;
  originBeachId: string | null;
  fromName: string;
  location: string | null;
  nx: number;
  ny: number;
  items: Record<string, number>;
  objects: number;
  bytes: number;
  createdAt: number;
}

export type PutCheckpointArgs =
  | { source: 'beach'; id: string; userId: UserId; beachId: BeachId; name: string; auto: boolean; allowanceNow: number }
  | { source: 'auto-snapshot'; id: string; userId: UserId; beachId: BeachId; name: string }
  | { source: 'copy'; id: string; userId: UserId; name: string; fromName: string; location: string | null; nx: number; ny: number; sand: Uint8Array; items: Record<string, number>; objects: number; allowanceNow: number }
  | { source: 'import'; id: string; userId: UserId; name: string; location: string; nx: number; ny: number; sand: Uint8Array; items: Record<string, number>; objects: number; allowanceNow: number };

export type PutCheckpointResult =
  | { status: 'stored'; id: string }
  | { status: 'no-sand' | 'full-bytes' }
  | { status: 'full-count'; limit: number };

export interface CastleDesign {
  id: string;
  name: string;
  /** the validated design, parsed (stored as canonical JSON) */
  design: unknown;
  createdAt: number;
  updatedAt: number;
}

/** "While you were away" aggregate over unseen beach events. */
export interface AwaySummary {
  from: number; to: number; highTides: number; lost: number;
  broughtIn: number; checkpoint: string | null;
}

/** A beach you may copy (public, or yours and saved), sand included. */
export interface CopySource {
  id: BeachId; ownerId: UserId; code: string; name: string;
  ownerName: string | null; location: string | null; version: number;
  updatedAt: number | null; onShore: boolean; sand: Uint8Array;
}

export type CopyBeachResult =
  | { status: 'copied'; beach: BeachId; code: string; version: number;
      epoch: number; updatedAt: number; undo: string | null; dropped: number;
      own: boolean }
  | { status: 'changed'; version: number }
  | { status: 'room' | 'same' | 'no-source' }
  | { status: 'short'; short: { item: string; need: number; have: number }[] };

export interface Beaches {
  /** Shore read exemplar (pg.ts): beach node by its 6-char shore code.
      Write-set bound: 0 writes; reads ≤1 beach. */
  byCode(ctx: CommandContext, a: { code: string }): Promise<NodeRow | null>;
  /** Same projection as byCode, by beach id. 0 writes; reads ≤1 beach. */
  byId(ctx: CommandContext, a: { beachId: BeachId }): Promise<NodeRow | null>;
  /** Saved sand + metadata, or null for no such beach (sand null =
      never saved). 0 writes; Firestore reads beach doc + sand/current
      subdoc in one snapshot so version/epoch/items never pair with
      another save's bytes. includeSand: false is the light probe form
      (epoch/grid checks on the save path): the blob is not fetched
      (PG omits the sand column, Firestore skips sand/current) and
      sand reads null even for a saved beach — metadata only. */
  loadSand(ctx: CommandContext, a: { beachId: BeachId; includeSand?: boolean }): Promise<SandSave | null>;
  /** The save write itself, one transaction holding the player's lock:
      fencing first (lease claim/renew when leaseHolder is set, else
      the edit-session token must still be current — read inside the
      tx, so a claim/takeover cannot land between check and write),
      then the within-bag validation (placedShort's reads, same tx),
      then the epoch compare-and-set update (epoch null = unchecked,
      as an app that sends no epoch header). Caller resolved ownership
      and validated the blob/grid; snapshots and stale-app probes stay
      in the handler, before this. A lease claim/renewal commits even
      on 'over-bag'/'restored', as today (the claim precedes the
      checks inside the tx). ctx.now is updated_at; simulated_until is
      sampled inside the tx via ctx.nowAfterLock (as lease expiry is),
      so a lock wait cannot stale it. Write-set bound: 1 beach row/doc +
      <=1 sand subdoc + <=1 lease row/doc. */
  saveSand(ctx: CommandContext, a: {
    beachId: BeachId; userId: UserId;
    editToken: string | null; leaseHolder: string | null; leaseTtlMs: number;
    location: string; nx: number; ny: number;
    sand: Uint8Array; items: Record<string, number>;
    epoch: number | null;
  }): Promise<SaveSandResult>;
  /** Replace the inland-sections layout made from revision `rev`, one
      transaction holding the player's lock: edit-session fencing read
      inside the tx, sections_rev compare-and-set ('stale-rev' — a
      second device's change is not silently undone), placed-vs-owned
      validation counting every other beach, rows replaced, revision
      bumped. Caller resolved ownership (the handler's mine() lookup —
      both backends replace rows by beach id with no owner check of
      their own) and validated row ids/count and token presence.
      Write-set bound: <=4 section row inserts/sets + <=4 stale row
      deletes (SECTION_ROWS) + 1 beach row/doc (sections denorm +
      sections_rev). */
  saveSections(ctx: CommandContext, a: { beachId: BeachId; userId: UserId; editToken: string; rows: string[]; rev: number; sectionIds: readonly string[] }): Promise<SaveSectionsResult>;
  /** Per section type: owned (unexpired lots) and placed (all my
      beaches). 0 writes. */
  sectionCounts(ctx: CommandContext, a: { userId: UserId; sectionIds: readonly string[] }): Promise<{ owned: Record<string, number>; placed: Record<string, number> }>;
  /** Piers owned (unexpired lots) and placed (all my beaches). 0 writes. */
  pierCounts(ctx: CommandContext, a: { userId: UserId }): Promise<{ owned: number; placed: number }>;
  /** Take/renew a beach's save lease: grant when none, lapsed, already
      mine, or forced; one statement/tx so two takes cannot both win.
      The caller holds the player's lock (or composes in transact) so
      a take cannot land between a save's lease claim and its write.
      Write-set bound: <=1 lease row/doc. */
  takeLease(ctx: CommandContext, a: { beachId: BeachId; holder: string; force: boolean; ttlMs: number }): Promise<{ ok: true; expiresAt: number } | { ok: false }>;
  /** Give the lease up; only its holder can. Write-set: <=1 delete. */
  giveUpLease(ctx: CommandContext, a: { beachId: BeachId; holder: string }): Promise<void>;
  /** Current lease holder/expiry, for the save fast-refusal. 0 writes. */
  leaseState(ctx: CommandContext, a: { beachId: BeachId }): Promise<{ holder: string; expiresAt: number } | null>;
  /** Live-sim catch-up input (docs/LIVE_SIM.md): the saved beach row
      the sea catches up from, or null for no such beach / never
      saved. 0 writes; sand bytes included. */
  liveState(ctx: CommandContext, a: { beachId: BeachId }): Promise<{
    ownerId: UserId; name: string; location: string | null; version: number;
    updatedAt: number | null; simulatedUntil: number | null;
    hereUntil: number | null; ownerSeenAt: number | null; sand: Uint8Array;
  } | null>;
  /** Stamp simulated_until under the version CAS (catch-up failed or
      changed nothing: don't retry until the next gap). A lost race
      writes nothing. Write-set bound: ≤1 beach row/doc. */
  markSimulated(ctx: CommandContext, a: { beachId: BeachId; version: number; until: number }): Promise<void>;
  /** Land a catch-up in one step under the version CAS: sand +
      version/epoch bump + simulated_until, the "Before the tide"
      checkpoint (kept only when `keepBefore`, and never overwriting
      one kept after the owner was last seen), the beach event, and
      the owner's day-folded tide inbox row with accumulated payload.
      Null = raced (someone changed the beach meanwhile), nothing
      written. Events older than `pruneEventsBefore` go after a
      landed catch-up. Write-set bound: 1 beach + ≤1 sand subdoc +
      ≤1 checkpoint (+slot sentinel) + 1 event + ≤1 inbox fold +
      owner seq/unread counter + pruned events (Firestore: the prune
      set is pre-read in the apply tx and capped at 490 deletes so
      the tx stays ≤500 writes; non-ambient calls loop ≤499-batch
      prune txs for the rest, ambient composition prunes that one
      bounded batch only). */
  applyCatchUp(ctx: CommandContext, a: {
    beachId: BeachId; version: number;
    sand: Uint8Array; nx: number; ny: number; items: Record<string, number>;
    until: number;
    checkpoint: {
      id: string; ownerId: UserId; name: string; beachName: string;
      location: string | null; nx: number; ny: number;
      sand: Uint8Array; items: Record<string, number>; objects: number;
    };
    keepBefore: boolean;
    ownerSeenAt: number;
    event: { from: number; tides: number; sandMoved: number; lost: number; brought: number };
    day: string;
    pruneEventsBefore: number;
  }): Promise<{ version: number } | null>;
  /** The owner's app has the beach open: stamp here_until, answer the
      epoch + whether anyone else is watching; with a holder, renew
      the lease it holds or take it when free, and say whether this
      holder holds it now. Null = no such beach. Write-set bound:
      1 beach row/doc + ≤1 lease row/doc. */
  here(ctx: CommandContext, a: { beachId: BeachId; holder?: string; hereMs: number; leaseTtlMs: number }): Promise<{ epoch: number; watched: boolean; leased?: boolean } | null>;
  /** Someone other than the owner is looking: stamp viewed_until.
      Write-set bound: ≤1 beach row/doc. */
  viewed(ctx: CommandContext, a: { beachId: BeachId; viewMs: number }): Promise<void>;
  /** A viewer's poll read: version/updatedAt/hereUntil of a saved
      beach, or null. 0 writes. (Catch-up + viewed stamps are the
      caller's, as before.) */
  liveStatus(ctx: CommandContext, a: { beachId: BeachId }): Promise<{ version: number; updatedAt: number | null; hereUntil: number | null } | null>;
  /** Whether any beach has this code (public or not — the shore site
      redirects shared off-shore links to the game, 404s only codes
      naming nothing). 0 writes. */
  codeExists(ctx: CommandContext, a: { code: string }): Promise<boolean>;
  /** Copy provenance for the shore page: how many copies, and the
      public beach it was copied from (name falls back to its owner).
      0 writes. */
  copyInfo(ctx: CommandContext, a: { beachId: BeachId }): Promise<{ copies: number; fromCode: string | null; fromName: string | null }>;
  /** Link-preview fields for a saved beach by code (shareMeta), or
      null. Privacy note: name/location only, image gated by the
      caller on onShore. 0 writes. */
  shareMeta(ctx: CommandContext, a: { code: string }): Promise<{
    name: string; beachName: string; location: string | null;
    onShore: boolean; updatedAt: number | null; version: number; pier: boolean;
  } | null>;
  /** Atomic mutual link step (the ask/accept/block checks stay in the
      handler, as today): both beaches locked in id order, paired check,
      both neighbor rows, obsolete requests deleted — one transaction.
      'already' = already neighbors (either side); 'taken' = a side was
      taken in the meantime (unique violation). Write-set bound: 2 neighbor
      rows + request deletions (bounded by requests naming these two
      beaches/sides; Firestore deletes <=498 in the link tx and drains
      any remainder in <=499 batches after commit, ambient composition
      over the cap throws retryable). Reads: 2 beach locks + paired check. */
  linkNeighbors(ctx: CommandContext, a: { a: BeachId; side: Side; b: BeachId }): Promise<'linked' | 'already' | 'taken'>;
  /** Star incl. star_first + folded owner inbox row, one statement;
      re-star is a no-op and never re-notifies (fold only on first-ever
      star, suppressed when the owner blocked the starrer). `day` is the
      caller's UTC day string for the fold key. Write-set bound: ≤3 rows
      on Postgres (favorite + star_first + ≤1 inbox fold); ≤5 docs on
      Firestore (favorite + starFirst + beach stars counter + owner
      seq/unread counter + ≤1 inbox fold). */
  star(ctx: CommandContext, a: { userId: UserId; beachId: BeachId; ownerId: UserId; day: string }): Promise<void>;
  /** Remove the favorite; star_first stays (re-star is not new).
      Write-set bound: ≤1 favorite delete (+ Firestore starFirst active
      flag + beach stars counter, same tx). */
  unstar(ctx: CommandContext, a: { userId: UserId; beachId: BeachId }): Promise<void>;
  /** Starred beaches, newest star first, cap 200. 0 writes. */
  listFavorites(ctx: CommandContext, a: { userId: UserId }): Promise<NodeRow[]>;
  /** Make another beach iff under allowance, one statement on Postgres
      (count checked inside the insert). A merged account over allowance
      gets 'no-room' until it deletes down (creation cap is not a hard
      maximum on owned count). A code collision throws (PG unique
      violation / Firestore sentinel present) so the caller retries
      with a fresh code, as today. id/code/name/location are caller-
      decided (purity contract). Write-set bound: 1 beach row/doc
      (+ Firestore beachCodes sentinel + owner beachCount counter). */
  create(ctx: CommandContext, a: { id: BeachId; ownerId: UserId; code: string; name: string; location: string; allowance: number }): Promise<'created' | 'no-room'>;
  /** Rename / relocate / make-home one of my beaches (caller resolved
      ownership via resolveMine). Postgres applies name, location, home
      as the same separate statements in the same order as today; the
      home flip is one statement so there is always exactly one home.
      Write-set bound: <=1 beach for name/location; home flip writes
      the owner's beach rows/docs (creation-capped; a merged account
      can exceed the cap, so this is not assumed <=8). */
  updateMine(ctx: CommandContext, a: { userId: UserId; beachId: BeachId; name?: string; location?: string; home?: boolean }): Promise<void>;
  /** Remove a non-home beach (caller resolved ownership via
      resolveMine — the delete is by beach id with no owner check, as
      in today's SQL, so an unresolved id deletes someone else's
      beach; userId is only the pet-stow target): beach row locked,
      its pet stowed to the bag, then delete (links/requests/favorites
      cascade on Postgres). 'home' = refused, nothing written. The
      Firestore form is the delete-beach cascade saga (plan §5.4,
      firestoreSagas.ts): tombstone + pet stow exactly once +
      batched cascade; duplicate after success answers 'home' as
      on PG. Write-set bound (PG): pet stow (<=3 rows) + 1 beach
      delete + FK cascades; Firestore <=499/step. */
  deleteMine(ctx: CommandContext, a: { userId: UserId; beachId: BeachId }): Promise<'deleted' | 'home'>;
  /** My beaches, home first then oldest, with linked neighbors.
      0 writes; reads the owner's beaches + 2 neighbor lookups each
      (Firestore: owner query + neighbor denorm point-gets). */
  listMine(ctx: CommandContext, a: { userId: UserId }): Promise<MyBeach[]>;
  /** How many beaches I may have: one plus each unexpired extra-beach
      item owned, capped (limits.beachAllowance). ctx.now is the
      caller's clock reading for item expiry. 0 writes. Firestore form
      waits on the inventory-lot shape (stubs.ts). */
  allowance(ctx: CommandContext, a: { userId: UserId }): Promise<number>;
  /** How many beaches I have. 0 writes (Firestore: beachCount counter). */
  count(ctx: CommandContext, a: { userId: UserId }): Promise<number>;
  /** Resolve one of my beaches: named beach iff mine, else null;
      unnamed: my home beach (earliest if none flagged home, the user
      id itself if I have no beach row — today's fallback).
      Privacy-authoritative ownership check (plan §2.7): PG-served
      until cutover. 0 writes. */
  resolveMine(ctx: CommandContext, a: { userId: UserId; beachId?: BeachId }): Promise<BeachId | null>;
  /** Which beach is on beachId's side, if any. 0 writes; Firestore
      point-gets via the beach doc's neighbor denorm (plan §4.6). */
  linkedNeighbor(ctx: CommandContext, a: { beachId: BeachId; side: Side }): Promise<NodeRow | null>;
  /** My checkpoints, newest first. 0 writes; metadata only (sand
      bytes are beaches.checkpoint). Firestore: users/{id}/
      checkpoints scan (named+auto+tide are allowance-bounded) +
      from-beach name point-gets. */
  checkpoints(ctx: CommandContext, a: { userId: UserId }): Promise<CheckpointSummary[]>;
  /** One of my checkpoints with its sand bytes, or null (not mine /
      no such id — the handler 404s either way). 0 writes. The
      Firestore form waits on the sand-blob shape (registry
      blobColumns: checkpoints sand belongs in GCS beside the
      metadata doc + sand subdoc the tide slot already uses). */
  checkpoint(ctx: CommandContext, a: { userId: UserId; id: string }): Promise<(CheckpointSummary & { sand: Uint8Array }) | null>;
  /** Named count + non-tide bytes toward the checkpoint limits
      (docs/CHECKPOINTS.md). 0 writes. Firestore sums the metadata
      docs (allowance-bounded); a maintained counter can replace the
      scan when putCheckpoint's Firestore form lands. */
  checkpointUse(ctx: CommandContext, a: { userId: UserId }): Promise<{ named: number; bytes: number }>;
  /** Store a checkpoint under the player lock, room check and write
      together (Checkpoints.tla): from-beach (named, or the beach's
      one auto slot replacing the last), auto-snapshot (the save
      path's safety copy: 'no-sand'/'full-bytes' write nothing and
      never block the save), or import (caller-inspected bytes).
      Caller minted id and validated the name/bytes; allowanceNow is
      the caller's Date.now() reading the allowance helper used
      (item-expiry clock, distinct from ctx.now in tests). The command
      inspects from-beach/auto sand itself, as today. Write-set
      bound: 1 checkpoint (+ checkpointSlots sentinel on
      Firestore). Firestore form waits on the sand-blob shape and
      the byte-accounting counter (stubs.ts). */
  putCheckpoint(ctx: CommandContext, a: PutCheckpointArgs): Promise<PutCheckpointResult>;
  /** Rename one of my checkpoints (caller resolved ownership via
      beaches.checkpoint first, so 404 precedes name validation, as
      today; the update is by id with no owner check). Write-set
      bound: <=1 checkpoint. */
  renameCheckpoint(ctx: CommandContext, a: { userId: UserId; id: string; name: string }): Promise<void>;
  /** Delete a checkpoint by id (caller resolved ownership first,
      as renameCheckpoint). Write-set bound: <=1 checkpoint
      (+ its sand blob/slot sentinel on Firestore). */
  deleteCheckpoint(ctx: CommandContext, a: { userId: UserId; id: string }): Promise<void>;
  /** When the beach's auto checkpoint was last written, or null
      (the daily auto-save clock). 0 writes; Firestore reads the
      checkpointSlots/{beachId}_auto sentinel's checkpoint doc. */
  lastAutoCheckpointAt(ctx: CommandContext, a: { beachId: BeachId }): Promise<number | null>;
  /** Stars standing on a beach (the status pane chip). 0 writes;
      Firestore reads the beaches/{id}.stars counter star/unstar
      maintain in-tx. */
  stars(ctx: CommandContext, a: { beachId: BeachId }): Promise<number>;
  /** My castle designs, most recently saved first. 0 writes;
      Firestore: users/{id}/castleDesigns scan (cap-bounded). */
  castleDesigns(ctx: CommandContext, a: { userId: UserId }): Promise<CastleDesign[]>;
  /** One of my designs, or null. 0 writes. */
  castleDesign(ctx: CommandContext, a: { userId: UserId; id: string }): Promise<CastleDesign | null>;
  /** Save a design under the player lock: same name overwrites
      (last write wins, createdAt kept), a new name at the cap is
      'limit' and writes nothing (Sandcastles.tla). Caller validated
      name + design (canonical JSON string) and minted id for the
      create case. Write-set bound: 1 design doc/row (Firestore doc
      id is hash(name), registry target; the legacy id rides as a
      field so castleDesign/delete by id still resolve). */
  putCastleDesign(ctx: CommandContext, a: { id: string; userId: UserId; name: string; design: string; max: number }): Promise<{ status: 'stored'; design: CastleDesign; created: boolean } | { status: 'limit' }>;
  /** Delete a design by id (caller resolved ownership via
      castleDesign first). Write-set bound: <=1 design. */
  deleteCastleDesign(ctx: CommandContext, a: { userId: UserId; id: string }): Promise<void>;
  /** Dev-only (DEV_AUTH): age a beach as if unopened — stamp
      simulated_until in the past, clear here_until. Caller resolved
      ownership. Missing beach is a no-op (PG UPDATE). Write-set
      bound: <=1 beach. */
  ageBeachForDev(ctx: CommandContext, a: { beachId: BeachId; simulatedUntil: number }): Promise<void>;
  /** Unseen catch-up events aggregated (docs/LIVE_SIM.md), or null
      when nothing happened since owner_seen_at. 0 writes; Firestore
      reads every unseen event doc (exact aggregate, no cap — PG
      aggregates DB-side) bounded by the 30d event retention
      (applyCatchUp prune + TTL backstop: at most one beach's
      catch-up events in a 30d window), then resolves the latest
      still-existing tide checkpoint with serial newest-first
      point-gets over checkpoint-bearing events only. Event docs
      must carry numeric createdAt or the range query misses them
      (firestoreFinal.ts header). */
  awaySummary(ctx: CommandContext, a: { beachId: BeachId }): Promise<AwaySummary | null>;
  /** Mark the away summary seen: stamp owner_seen_at = ctx.now.
      Write-set bound: <=1 beach. */
  markAwaySeen(ctx: CommandContext, a: { beachId: BeachId }): Promise<void>;
  /** Pending neighbor requests both ways: outgoing (mine, per side)
      and incoming (newest first, cap 50; side is the requester's
      side). 0 writes; Firestore queries neighborRequests by
      fromBeach / toBeach (index neighborRequests(toBeach,
      createdAt desc)) + beach point-gets, dangling beaches dropped
      and incoming paged past them to 50 valid rows (PG
      JOIN-then-LIMIT parity). Request docs must carry numeric
      createdAt or the incoming orderBy drops them (firestoreFinal.ts
      header). */
  neighborRequests(ctx: CommandContext, a: { beachId: BeachId }): Promise<{
    outgoing: (NodeRow & { side: Side })[];
    incoming: (NodeRow & { side: Side })[];
  }>;
  /** Did fromBeach already ask toBeach for `side` (the crossing-ask
      check)? 0 writes; Firestore point-gets
      neighborRequests/{fromBeach}_{side}. */
  hasNeighborRequest(ctx: CommandContext, a: { fromBeach: BeachId; toBeach: BeachId; side: Side }): Promise<boolean>;
  /** Ask: upsert my request for `side` + the owner's inbox row, one
      statement/tx (the checks stay in the handler, as today).
      Write-set bound: 1 request + 1 inbox entry + owner seq/unread
      counter (Firestore). */
  askNeighbor(ctx: CommandContext, a: {
    fromBeach: BeachId; toBeach: BeachId; side: Side;
    fromOwnerId: UserId; toOwnerId: UserId; code: string | undefined;
  }): Promise<void>;
  /** The side fromBeach asked toBeach for, or null (accept lookup).
      0 writes. */
  neighborRequestSide(ctx: CommandContext, a: { fromBeach: BeachId; toBeach: BeachId }): Promise<Side | null>;
  /** Decline: delete fromBeach's requests to toBeach (either side).
      Write-set bound: <=2 request deletes. */
  declineNeighborRequest(ctx: CommandContext, a: { fromBeach: BeachId; toBeach: BeachId }): Promise<void>;
  /** Move away: delete both ends of the link on `side` + take back
      my request for that side. Write-set bound (PG): <=2 neighbor
      rows + <=1 request. Firestore clears both neighbor denorms +
      stretchEndEligible in the same tx. */
  unlinkNeighbor(ctx: CommandContext, a: { beachId: BeachId; side: Side }): Promise<void>;
  /** Rotate a beach's shore code (caller minted the candidate and
      retries collisions, as today — a taken code throws). When the
      beach is the user's own-id beach, users.neighbor_code follows
      best-effort (PG failure swallowed). Write-set bound: 1 beach
      (+ code sentinels + <=1 user on Firestore). */
  rotateCode(ctx: CommandContext, a: { beachId: BeachId; userId: UserId; code: string }): Promise<void>;
  /** Land a pier (docs/PIERS.md, Piers.tla PlacementWasEligible +
      PaidAttachment): beach locked, both linked neighbors must be
      the owner's, no pier yet, one owned pier free — checked and
      inserted in one tx. Caller holds the player lock + edit token
      (asEditor composition) and resolved ownership. Refusals write
      nothing. Write-set bound: 1 pier row/doc + pier_attached
      denorm (Firestore). */
  landPier(ctx: CommandContext, a: { beachId: BeachId; userId: UserId }): Promise<'landed' | 'no-own-neighbors' | 'already' | 'no-pier-in-bag'>;
  /** Lift a pier back to the bag; false when none stands there.
      Caller composition as landPier. Write-set bound: <=1 pier
      delete + denorm. */
  liftPier(ctx: CommandContext, a: { beachId: BeachId; userId: UserId }): Promise<boolean>;
  /** A beach userId may copy by code: public (on shore + saved) or
      theirs and saved, else null (handler 404s). Sand bytes
      included. 0 writes; Firestore resolves beachCodes sentinel ->
      beach doc + sand/current + owner name. */
  copySource(ctx: CommandContext, a: { code: string; userId: UserId }): Promise<CopySource | null>;
  /** Put saved bytes onto a beach inside the caller's tx: current
      sand becomes the auto "Before ..." checkpoint (skipped when
      unsaved/unreadable-uncounted, as today), epoch bumps so other
      devices reload. Caller validated the incoming blob and the bag
      fit; checkpointId is caller-minted. Firestore form waits on
      the sand-blob + auto-checkpoint slot shape with putCheckpoint
      (stubs.ts). Write-set bound: 1 beach + <=1 auto checkpoint. */
  writeOnto(ctx: CommandContext, a: {
    targetId: BeachId; checkpointId: string; bytes: Uint8Array;
    nx: number; ny: number; placed: Record<string, number>;
    beforeName: string;
    copied?: { from: BeachId; code: string; version: number };
  }): Promise<{ version: number; epoch: number; updatedAt: number; undo: string | null }>;
  /** Copy a beach onto mine or a new one (docs/COPY_BEACH.md,
      BeachCopy.tla): source/target rows locked in id order, version
      pinned to the preview, allowance + bag fit checked, writeOnto,
      first-copy provenance + owner inbox — one tx. Caller holds the
      player lock + edit token (asEditor composition), resolved the
      target, and minted newBeachId/newBeachCode/checkpointId.
      'short' in strict mode may have created the new beach: the
      caller must throw inside the composition so it rolls back, as
      today. allowanceNow is the allowance helper's Date.now()
      reading. Firestore form waits with writeOnto (stubs.ts).
      Write-set bound: <=1 beach + writeOnto + <=1 copy row +
      <=1 inbox. */
  copyBeach(ctx: CommandContext, a: {
    userId: UserId; fromCode: string; version: number;
    targetId: BeachId | null; mode: 'strict' | 'drop-missing';
    name?: string; location?: string;
    newBeachId: BeachId; newBeachCode: string; checkpointId: string;
    allowanceNow: number;
  }): Promise<CopyBeachResult>;
}

export type GiftItemResult =
  | { status: 'sent'; inboxId: string; replayed: boolean }
  | { status: 'not-owned' | 'blocked' | 'rate-limited' | 'request-conflict' };

export interface TradeInLine { item: string; quantity: number; /** list trade-in value, cents (caller pricing) */ listCents: number }
export type TradeInResult =
  | { status: 'traded'; lines: { item: string; quantity: number; cents: number }[]; balanceCents: number; replayed: boolean }
  | { status: 'short'; item: string; free: number; reason: 'only' | 'beach-in-use' | 'placed' }
  | { status: 'not-tradeable'; item: string }
  | { status: 'request-conflict' };

export interface Economy {
  /** The bag: unexpired lots, oldest first, unique-item provenance
      joined in. 0 writes; reads the user's inventory lots (+
      uniqueItems point reads on Firestore). */
  inventory(ctx: CommandContext, a: { userId: UserId }): Promise<InventoryRow[]>;
  /** Trade-in bag read: unexpired lots newest first with per-unit
      values, plus the item ids that are one-of-a-kind mine (never
      tradeable). 0 writes. */
  tradeBag(ctx: CommandContext, a: { userId: UserId }): Promise<{ lots: { item: string; quantity: number; unitCents: number | null }[]; uniqueItems: string[] }>;
  /** What you own of each item (unexpired lots summed). 0 writes. */
  ownedCounts(ctx: CommandContext, a: { userId: UserId }): Promise<Record<string, number>>;
  /** What's placed on your beaches other than `exceptBeachId`, plus
      every pier/section row you own (those count across ALL beaches,
      target included — today's itemsElsewhere quirk, preserved).
      0 writes. */
  itemsElsewhere(ctx: CommandContext, a: { userId: UserId; exceptBeachId: BeachId }): Promise<Record<string, number>>;
  /** What a save placing `placed` on this beach is short of, beyond
      what the beach already holds (checkpoints.saveShort). 0 writes;
      the same reads saveSand re-checks inside its transaction. */
  placedShort(ctx: CommandContext, a: { userId: UserId; beachId: BeachId; placed: Record<string, number> }): Promise<{ item: string; need: number; have: number }[]>;
  /** When each machine is free again + go count, by pool (no row =
      free now). 0 writes; Firestore: users/{id}/pullState scan. */
  pullState(ctx: CommandContext, a: { userId: UserId }): Promise<Record<string, { at: number; count: number }>>;
  /** Free-go prep, in today's order: ensure the pull_state row,
      read its count, and (claw only) the starter-gift history —
      first pull time + whether the beach starter was ever won.
      The draw itself (random) stays with the caller between this
      and claimPull, as today. Write-set bound: <=1 pull_state row. */
  pullHistory(ctx: CommandContext, a: { userId: UserId; pool: string; starterItem: string | null }): Promise<{ count: number; firstAt: number | null; gotBeachStarter: boolean }>;
  /** Claim a one-of-a-kind item before granting it: true = won
      (owner/foundBy/foundAt stamped), false = someone owns it and
      the caller draws its fallback. Write-set bound: 1 uniqueItems
      doc/row. */
  claimUnique(ctx: CommandContext, a: { userId: UserId; item: string }): Promise<boolean>;
  /** Undo a claimUnique whose grant then didn't happen (lost race /
      failed claim): only the exact (owner, foundAt=ctx.now) claim
      releases. Write-set bound: <=1 uniqueItems doc/row. */
  releaseUnique(ctx: CommandContext, a: { userId: UserId; item: string }): Promise<void>;
  /** Claim the free go the caller drew: one statement flips
      pull_state only if still free at the count pullHistory read;
      on a win it also logs the pull and grants the prize lot, on a
      miss only the claim runs (the go is spent). False = cooling
      down / lost race, nothing written. Write-set bound: <=3
      (pull_state + pull log + inventory lot). Firestore form waits
      on the inventory-lot grant shape with gift/trade/buy
      (stubs.ts). */
  claimPull(ctx: CommandContext, a: { userId: UserId; pool: string; missed: boolean; item: string; rarity: string; waitMs: number; count: number }): Promise<boolean>;
  /** Paid go: debit the price only if covered, log spend + pull,
      grant the prize — one statement, all or nothing; a miss
      deducts and grants nothing. Null = balance didn't cover it,
      nothing changed. Write-set bound: <=4 (user + ledger + pull
      log + inventory lot). Firestore form waits on the lot grant
      shape as claimPull (stubs.ts). */
  claimPaidPull(ctx: CommandContext, a: { userId: UserId; pool: string; priceCents: number; item: string | null; rarity: string | null }): Promise<{ bucks: number } | null>;
  /** The found collection: newest 200 dig finds + per-item totals
      past the cap. 0 writes; Firestore: users/{id}/pulls where
      pool == 'dig' (index pulls(pool, createdAt desc); totals scan
      the same set — dig finds are one player's, unbounded over
      years, so a maintained per-item counter is the eventual
      shape, noted in the firestore header). */
  digFinds(ctx: CommandContext, a: { userId: UserId }): Promise<{ finds: { item: string; rarity: string; at: number }[]; counts: { item: string; count: number }[] }>;
  /** Dig meter state, or null before the first bank. 0 writes. */
  digState(ctx: CommandContext, a: { userId: UserId }): Promise<{ day: string; finds: number; meterM: number } | null>;
  /** Bank dug metres in one atomic statement: day rollover resets
      finds, the bank is capped by real time since the last bank
      (rateMPerS) and rounded to the millimetre. Returns the meter
      after banking. Write-set bound: 1 dig_state doc/row. */
  bankDig(ctx: CommandContext, a: { userId: UserId; day: string; dugM: number; rateMPerS: number }): Promise<number>;
  /** Claim one meter threshold for the find the caller drew: the
      statement re-checks the meter, logs the find (created_at
      strictly increasing per player) and grants the lot. False =
      a racing stroke claimed it first; metres stay banked.
      Write-set bound: <=3 (dig_state + pull log + inventory lot).
      Firestore form waits on the lot grant shape (stubs.ts). */
  claimDigFind(ctx: CommandContext, a: { userId: UserId; day: string; thresholdM: number; item: string; rarity: string }): Promise<boolean>;
  /** Move one owned unit to the recipient (resolved from their beach code
      by the caller), log it, fold its inbox row — one statement, sender
      row locked, hourly limit and block checked inside. ctx.requestId is
      accepted and bound to actor + operation + payload digest with the
      result stored as a receipt (plan §3.1); it is not yet mandatory
      because the gift clients don't send one — replay/conflict semantics
      apply whenever it is present. Write-set bound: <=5 writes (giver lot
      decrement, recipient lot, gift log, unique_items owner, inbox row)
      + <=1 receipt. */
  giftItem(ctx: CommandContext, a: { from: UserId; to: UserId; toBeach: BeachId; item: string; perHourLimit: number }): Promise<GiftItemResult>;
  /** Trade lines in, every line or none, player row locked. Lines are
      pre-merged by item (<=20 lines, <=50 units each, caller-validated).
      ctx.requestId accepted + bound as giftItem (trade-in clients don't
      send one yet). Write-set bound: per line, <=2 writes per inventory
      lot touched (lot decrement + trade record) + <=4 writes per royalty
      reversal (royalty row + creator user + ledger + submission
      counters; <=1 reversal per lot) + <=2 credit/ledger; with lots
      consolidated (migration 56) lots touched <= lines x distinct
      (unit value, royalty ref) groups,
      hard-capped by 1,000 units worst case (plan §3.4) + <=1 receipt. */
  tradeIn(ctx: CommandContext, a: { userId: UserId; lines: TradeInLine[] }): Promise<TradeInResult>;
  /** Guide steps done, oldest first. 0 writes; Firestore:
      users/{id}/guideSteps scan (step-bounded). */
  guideDone(ctx: CommandContext, a: { userId: UserId }): Promise<{ step: string; at: number }[]>;
  /** A server-checked guide step's evidence (a claw/vending go, a
      named checkpoint, a first star, a joined invite). 0 writes. */
  guideProbe(ctx: CommandContext, a: { userId: UserId; probe: 'claw' | 'vending' | 'checkpoint' | 'star' | 'invite' }): Promise<boolean>;
  /** Mark a guide step done once, its gift in the same statement;
      completing every counted step also claims the bonus marker +
      gift once. Caller resolved the step definition (gift,
      server-check) and the bonus parameters. Write-set bound:
      <=4 (step + gift lot + bonus marker + bonus lot). Firestore
      form waits on the lot grant shape (stubs.ts). */
  guideStep(ctx: CommandContext, a: { userId: UserId; step: string; gift: string | null; bonusGift: string; bonusSteps: number }): Promise<{ isNew: boolean; gift: string | null; bonus: string | null }>;
  /** Legacy-referral settle: if the invitee came through an invite
      before the buck bonus and has done enough counted guide
      steps, qualify them and give the inviter the next ladder
      rung (unique rank per inviter, retrying rank races) + inbox
      row, one statement. No-op otherwise. Write-set bound: <=3
      (referral + gift lot + inbox). Firestore form waits on the
      lot grant shape (stubs.ts). */
  settleReferral(ctx: CommandContext, a: { inviteeId: UserId; settleSteps: number }): Promise<void>;
  /** Claim an invite once (Invites.tla ClaimAtomic): referral row
      with its rank (unique per inviter, cap-bounded; rank races
      retry), both buck bonuses credited in user-id order, the
      inviter's guide step + inbox row — one transaction. Caller
      resolved the code to the inviter and refused own-code.
      'too-old' = past the new-player claim window (nothing
      written); 'already' = a referral already exists. Write-set
      bound: referral + <=2 credit/ledger pairs + guide step +
      inbox. Firestore form waits on the referralRanks sentinel +
      inbox-sequence composition landing together (stubs.ts). */
  claimReferral(ctx: CommandContext, a: { inviteeId: UserId; inviterId: UserId; code: string; bonusBucks: number; bonusCents: number; cap: number; claimWindowMs: number }): Promise<{ status: 'claimed'; rank: number | null } | { status: 'already' | 'too-old' }>;
  /** Your invites: home code + who joined and what each earned,
      oldest first. 0 writes; Firestore: referrals where
      inviterId == me (index referrals(inviterId, createdAt)) +
      invitee name point-gets (a deleted invitee drops out, PG
      JOIN parity). */
  referrals(ctx: CommandContext, a: { userId: UserId; homeBeachId: BeachId }): Promise<{ code: string; friends: { name: string; joinedAt: number; settled: boolean; reward: string | null; bucks: number }[] }>;
  /** Dev-only (DEV_AUTH): grant yourself an item. A unique item is
      claimed first (only while unowned) so a later draw cannot
      claim it for someone else; if the inventory insert then fails
      the claim is released (PG, as today; Firestore claims + grants
      in one tx). Quantity is caller-clamped (unique grants 1).
      Write-set bound: <=1 unique claim + 1 inventory lot
      (+ bagTotals delta when populated, Firestore). */
  devGrantItem(ctx: CommandContext, a: { userId: UserId; item: string; quantity: number; unique: boolean }): Promise<'granted' | 'unique-owned'>;
  /** Owned totals per item (unexpired, positive lots), item order —
      the shore-account summary bag. 0 writes; Firestore aggregates
      the user's lot docs. */
  ownedTotals(ctx: CommandContext, a: { userId: UserId }): Promise<{ item: string; owned: number }[]>;
}

export interface CreditPurchaseGrant { item: string; quantity: number; unitCents: number; mergeable: boolean; royaltyRef: string | null }
export interface CreditPurchaseRoyalty {
  offerId: string; creatorId: UserId; productId: string; offerStatus: string;
  ref: string; paidCents: number; units: number; creditCents: number;
}
export type CreditPurchaseResult =
  | { status: 'granted' | 'already'; paidCents: number; discountCents: number; creditCents: number }
  | { status: 'insufficient'; neededCents: number; availableCents: number }
  | { status: 'request-conflict' };

export interface WebOrder {
  id: string; userId: UserId; productId: string; amountCents: number;
  creatorSubmissionId: string | null; provider: string;
  providerOrderId: string | null; sandbox: boolean; status: string;
  createdAt: number; paidAt: number | null; promoCode: string | null;
}
export interface SteamOrder {
  orderId: string; userId: UserId; productId: string; amountCents: number;
  creatorSubmissionId: string | null; sandbox: boolean; status: string;
}
export interface Money {
  /** Balance read exemplar (pg.ts): credit + creator-credit debt, in cents.
      Write-set bound: 0 writes; reads ≤1 user. Missing user reads as
      {0, 0} — deliberate contract (absent/deleted account has no balance),
      matching today's callers; not an error. */
  balance(ctx: CommandContext, a: { userId: UserId }): Promise<{ creditCents: number; debtCents: number }>;
  /** Newest `limit` credit_ledger rows with product/traded/inviter
      enrichment (ledger.ts labels them; admin userDetail reads the
      same enrichment at limit 200). 0 writes. Firestore form waits
      on the creditLedger enrichment shape (stubs.ts). */
  ledger(ctx: CommandContext, a: { userId: UserId; limit: number }): Promise<AdminLedgerRow[]>;
  /** Credit exemplar (pg.ts): debt-first credit + ledger, one statement.
      Returns cents actually credited (the rest recovered debt).
      ctx.requestId, when present, is bound to actor + operation +
      payload digest with the delta stored as a receipt on BOTH
      backends (command_receipts / receipts doc, same digest shape):
      replay returns the stored delta, a different payload under the
      same id conflicts. No caller sends one yet.
      Write-set bound: ≤2 writes (user row + ≤1 ledger entry) + ≤1
      receipt; reads 1 user (locked). Missing user credits 0 and writes
      nothing, receipt included — deliberate contract, same as
      bucksDb.creditBalance today. */
  credit(ctx: CommandContext, a: { userId: UserId; cents: number; kind: string; ref: string }): Promise<number>;
  /** Bucks back out: take what's there, remainder becomes debt, ledger
      the taken part — one statement. ctx.requestId binds as credit's
      (replay no-ops, payload mismatch conflicts, missing user writes
      nothing incl. receipt). Write-set bound: <=2 writes (user row +
      <=1 ledger entry) + <=1 receipt. */
  clawBack(ctx: CommandContext, a: { userId: UserId; cents: number; kind: string; ref: string }): Promise<void>;
  /** Record a verified store purchase once and grant it in the same tx
      (pack bucks / legacy things + creator royalty when awardCreator).
      The provider-event claim is the deterministic purchases sentinel
      (store, transactionId) — Firestore purchases/{store}_{hash(txn)} —
      taken under the same serialization as revokePurchase, so a refund
      tombstone that landed first wins ('refunded', no grant) and a
      duplicate delivery answers 'already' with the recorded owner.
      External verification stays with the caller, outside the tx.
      Write-set bound: 1 purchase + grant (<=2 credit/ledger or <=grants
      inventory lots) + <=4 royalty. */
  settleStorePurchase(ctx: CommandContext, a: { userId: UserId; store: string; transactionId: string; productId: string; environment: string; purchasedAt: number; awardCreator: boolean }): Promise<{ status: 'granted' | 'already' | 'refunded'; purchaseId: string | null; ownerId: UserId | null }>;
  /** Grant a paid web order once (Xsolla/Stripe webhook): order lock,
      purchases sentinel claim, order paid, pack grant, promo bonus and
      creator royalty in one tx. A canceled/refunded order is not
      revived by a late payment ('already', nothing granted); a
      duplicate webhook likewise. Caller verified signature, buyer,
      items and amount against webOrder() first, outside the tx.
      Write-set bound: as settleStorePurchase + 1 order + <=4 promo. */
  settleWebOrder(ctx: CommandContext, a: { orderId: string; provider: 'xsolla' | 'stripe'; providerOrderId: string; testPayment: boolean }): Promise<{ status: 'granted' | 'already'; promo: string | null }>;
  /** Cancel an unpaid web order or refund a paid one (webhook
      order_canceled/refund, session expired): order status flip and
      revokePurchase in one tx, order lock first as in settlement.
      Write-set bound: 1 order + revokePurchase's bound. */
  cancelWebOrder(ctx: CommandContext, a: { orderId: string }): Promise<void>;
  /** Refund/clawback (plan §5.2): write the storeRefunds tombstone
      (wins over a later settle), mark the purchase refunded once, and
      claw back component-keyed obligations — pack, trade-in per
      beneficiary, promo bonus — each recorded in refund_obligations
      (migration 60) keyed (store, transaction, beneficiary, component,
      source) in the same tx, so a duplicate delivery or a second
      component owed to the same buyer can neither double-claw nor
      suppress the other. 'unknown' = no purchase recorded yet (the
      tombstone is still kept); 'already' = purchase already refunded.
      Fast path is one tx; the unbounded tail routes to the §5.2 saga
      overflow when its job shape lands. Write-set bound: 1 tombstone +
      1 purchase + inventory expiry (purchase lots) + <=4 royalty
      reversal + 2/obligation (marker + clawback ledger/user). */
  revokePurchase(ctx: CommandContext, a: { store: string; transactionId: string }): Promise<'revoked' | 'already' | 'unknown'>;
  /** Checkout order create (provider call follows, outside the tx;
      attachWebOrderProvider/dropWebOrder settle the outcome).
      Write-set bound: 1 webOrders doc/row. */
  createWebOrder(ctx: CommandContext, a: { id: string; userId: UserId; productId: string; amountCents: number; sandbox: boolean; creatorSubmissionId: string | null; promoCode: string | null; provider: 'xsolla' | 'stripe' }): Promise<void>;
  attachWebOrderProvider(ctx: CommandContext, a: { orderId: string; providerOrderId: string }): Promise<void>;
  dropWebOrder(ctx: CommandContext, a: { orderId: string }): Promise<void>;
  /** One web order by id (optionally owner-scoped), or null. 0 writes. */
  webOrder(ctx: CommandContext, a: { orderId: string; userId?: UserId }): Promise<WebOrder | null>;
  /** Webhook order lookup: by provider order id (sentinel
      webOrderProviderIds/{provider}_{hash}) else by our id. 0 writes. */
  findWebOrder(ctx: CommandContext, a: { provider: 'xsolla' | 'stripe'; providerOrderId?: string | null; orderId?: string | null }): Promise<WebOrder | null>;
  /** Steam order create; returns the minted order id. Provider InitTxn
      follows outside the tx. Write-set bound: 1 steamOrders doc/row. */
  createSteamOrder(ctx: CommandContext, a: { userId: UserId; steamId: string; productId: string; amountCents: number; sandbox: boolean; creatorSubmissionId: string | null }): Promise<{ orderId: string }>;
  attachSteamOrderTrans(ctx: CommandContext, a: { orderId: string; transId: string }): Promise<void>;
  dropSteamOrder(ctx: CommandContext, a: { orderId: string }): Promise<void>;
  steamOrder(ctx: CommandContext, a: { orderId: string; userId: UserId }): Promise<SteamOrder | null>;
  /** Grant a finalized Steam order once (FinalizeTxn already done by
      the caller, outside the tx): purchases sentinel claim + order
      paid + pack grant + creator royalty, one tx. A cancel that
      landed meanwhile does not stop the grant; refunded/closed
      orders answer 'closed'. Write-set bound: as settleWebOrder. */
  settleSteamOrder(ctx: CommandContext, a: { orderId: string; userId: UserId; transId: string }): Promise<{ status: 'granted' | 'already' | 'closed' }>;
  cancelSteamOrder(ctx: CommandContext, a: { orderId: string; userId: UserId }): Promise<void>;
  /** Refund-sync mark: steam order -> refunded by transaction id;
      returns how many orders flipped. Write-set bound: <=1 order. */
  markSteamOrderRefunded(ctx: CommandContext, a: { transId: string }): Promise<number>;
  /** Claim a promo code's bonus bucks (standalone or on a paid pack):
      code lock, eligibility, one-use claim sentinel
      promoUseClaims/{code}_{user}, lifetime uses counter and credit in
      one tx (promo before player, §3.1 lock order). Write-set bound:
      <=5 (use, claim, counter, user, ledger). */
  claimPromo(ctx: CommandContext, a: { userId: UserId; code: string; pack: { productId: string; purchaseId: string; packBucks: number } | null }): Promise<{ bonusCents: number } | { status: 404 | 409; error: string }>;
  /** Checkout promo check: what the code would give, nothing used. */
  promoPreview(ctx: CommandContext, a: { userId: UserId; code: string; productId: string; packBucks: number }): Promise<{ bonusCents: number } | { status: 400 | 404; error: string }>;
  /** Gift-card state by code hash (redeem pre-check; the claim itself
      is redeemGiftCard's CAS). 0 writes. */
  giftCardState(ctx: CommandContext, a: { codeHash: string }): Promise<{ status: string; expiresAt: number | null } | null>;
  /** Claim a gift card once (active + unexpired CAS) and credit its
      bucks (rounded up to whole bucks, debt-first) in one tx.
      Write-set bound: <=4 (card, user, ledger). */
  redeemGiftCard(ctx: CommandContext, a: { userId: UserId; codeHash: string }): Promise<{ creditedCents: number; creditCents: number } | 'invalid' | 'spent' | 'disabled' | 'expired' | 'just-used'>;
  /** Replay check for a credit-shop requestId, before pricing: a stored
      receipt (or legacy credit_shop_orders row) answers 'already' even
      if the product has since left sale; a digest mismatch is
      'request-conflict'; null = never seen. 0 writes. */
  creditPurchaseReceipt(ctx: CommandContext, a: { userId: UserId; ref: string; freeOnly: boolean; payload: unknown }): Promise<CreditPurchaseResult | null>;
  /** Credit-shop buy, priced by the caller under the offer locks: debit +
      ledger + inventory lots + aggregated royalties (one per creator
      offer, migration 57) + order/receipt, one transaction.
      ctx.requestId is MANDATORY (the shop client persists one per basket)
      and bound to actor + operation + full payload digest — the truncated
      basket label in `ref` is not the binding (plan §3.1). Write-set
      bound: <=3 (user debit, ledger, order) + <=1 lot per grant row
      (<=20 lines' distinct item/value/ref groups) + <=4 per royalty
      (royalty row, creator user, creator ledger, submission counters;
      royalties <= distinct creator offers in the basket) + 1 receipt. */
  claimCreditPurchase(ctx: CommandContext, a: {
    userId: UserId; ref: string; paidCents: number; freeOnly: boolean; payload: unknown;
    grant: CreditPurchaseGrant[]; royalties: CreditPurchaseRoyalty[];
  }): Promise<CreditPurchaseResult>;
  /** Issue a gift card (admin); only the code hash is stored.
      Write-set bound: 1 giftCards doc/row + hash sentinel. */
  issueGiftCard(ctx: CommandContext, a: { id: string; codeHash: string; amountCents: number; expiresAt: number | null; note: string }): Promise<'issued' | 'hash-collision'>;
}

export type MerchStatus = 'open' | 'expired' | 'paid' | 'sending' | 'sent' | 'shipped' | 'canceled' | 'refunded';

/** Merch order row, snake_case mirroring Postgres (and the JSON the order
    page builds from it) so extraction changes no wire shape; the
    Firestore merchOrders/{id} doc is camelCase and maps here. `claim`
    is the send lease token: claimForSend stamps it, markSent must
    present it, recoverStaleClaims clears it once stale (plan §5.3
    claim-lease shape; specs/tla/MerchOrders.tla). */
export interface MerchOrderRow {
  id: string;
  status: MerchStatus;
  stripe_session: string;
  payment_intent: string | null;
  subtotal_cents: number;
  shipping_cents: number;
  total_cents: number | null;
  email: string | null;
  recipient: Record<string, unknown> | null;
  claim: string | null;
  tracking: { carrier?: string | null; number?: string | null; url?: string | null } | null;
  created_at: string;
}

export interface MerchLineRow {
  id: string;
  product: string;
  label: string;
  choice: Record<string, unknown>;
  parts: Record<string, Record<string, unknown>> | null;
  quantity: number;
  unit_cents: number;
  beach_name: string | null;
  print_key: string | null;
}

/** One priced checkout line (caller priced it from merchCatalog). A
    beachId line snapshots that beach's sand as the print design inside
    createOrder, only while the shopper still owns it. printKey is
    caller-minted (purity contract). */
export interface MerchCheckoutLine {
  product: string;
  label: string;
  choice: Record<string, unknown>;
  parts: Record<string, Record<string, unknown>> | null;
  quantity: number;
  unitCents: number;
  beachId: BeachId | null;
  printKey: string | null;
}

export interface MerchOwnBeach {
  id: BeachId;
  name: string;
  code: string;
  location: string | null;
  sand: unknown;
  pier: boolean;
  sections: string | null;
  updated_at: string | null;
}

export interface MerchStore {
  /** The shopper behind a shore token hash: item-submission session ->
      account session -> user, both unexpired at ctx.now. 0 writes;
      privacy-authoritative, PG-served until cutover. */
  shoreUser(ctx: CommandContext, a: { tokenHash: string }): Promise<{ id: UserId; name: string } | null>;
  /** My saved beaches, home first, with sand for print previews.
      0 writes. Firestore form waits on sand blobs in GCS (stubs.ts). */
  ownBeaches(ctx: CommandContext, a: { userId: UserId }): Promise<MerchOwnBeach[]>;
  /** Checkout, one transaction: the order, its lines, and each beach
      print's snapshot read from a beach the shopper still owns.
      'beach-not-yours' rolls the whole order back. Write-set bound:
      1 order + 1 line per cart line. Firestore form waits on the
      design snapshot blob in GCS (registry blobColumns, stubs.ts). */
  createOrder(ctx: CommandContext, a: { id: string; userId: UserId | null; stripeSession: string; lines: MerchCheckoutLine[]; subtotalCents: number; shippingCents: number; email: string | null }): Promise<'created' | 'beach-not-yours'>;
  /** Stripe Completed, one conditional update: open/expired -> paid.
      True only for the handler that got the row — it kicks the send
      (the merch.send effect stays the caller's, as today).
      Write-set bound: <=1 order (+ Firestore payment-intent sentinel). */
  markPaid(ctx: CommandContext, a: { orderId: string; stripeSession: string; paymentIntent: string | null; totalCents: number | null; taxCents: number | null; email: string | null; recipient: Record<string, unknown> | null }): Promise<boolean>;
  /** Stripe Expired: open -> expired, else no-op. Write-set: <=1 order. */
  markExpired(ctx: CommandContext, a: { orderId: string; stripeSession: string }): Promise<void>;
  /** Stripe Refunded: before sent -> canceled (never printed), after ->
      refunded; already canceled/refunded is a no-op returning null.
      Write-set bound: <=1 order. */
  markRefunded(ctx: CommandContext, a: { orderId: string }): Promise<MerchStatus | null>;
  /** Order id for a Stripe payment intent (refund-before-completed
      lookup; the Stripe fetch fallback stays in the handler). 0 writes;
      Firestore reads the merchPaymentIntents sentinel. */
  orderIdForPaymentIntent(ctx: CommandContext, a: { paymentIntent: string }): Promise<string | null>;
  /** One order + its lines in line order (the order page). 0 writes. */
  order(ctx: CommandContext, a: { orderId: string }): Promise<{ order: MerchOrderRow; lines: MerchLineRow[] } | null>;
  /** The print snapshot behind a print key, or null. 0 writes.
      Firestore form waits on the design blob in GCS (stubs.ts). */
  printDesign(ctx: CommandContext, a: { printKey: string }): Promise<{ product: string; design: unknown; design_location: string | null; design_pier: boolean | null; design_sections: string | null } | null>;
  /** Claim a paid order for sending: paid -> sending stamping the
      caller-minted claim lease token + claimed_at, returning the order;
      null when not paid (another sender, refund, sweep took it).
      Write-set bound: <=1 order. */
  claimForSend(ctx: CommandContext, a: { orderId: string; claimToken: string }): Promise<MerchOrderRow | null>;
  /** An order's lines in line order (the send's Printful items). 0 writes. */
  orderLines(ctx: CommandContext, a: { orderId: string }): Promise<MerchLineRow[]>;
  /** Mark sent, only while this claim lease still holds. False = the
      claim was lost (refund or sweep) and the draft must not confirm.
      Write-set bound: <=1 order. */
  markSent(ctx: CommandContext, a: { orderId: string; claimToken: string; printfulId: number }): Promise<boolean>;
  /** Printful confirm landed: stamp confirmed_at on a sent/shipped
      order. Write-set bound: <=1 order. */
  markConfirmed(ctx: CommandContext, a: { orderId: string }): Promise<void>;
  /** Printful shipped: sent -> shipped with tracking, else no-op.
      Write-set bound: <=1 order. */
  markShipped(ctx: CommandContext, a: { orderId: string; tracking: { carrier: string | null; number: string | null; url: string | null } }): Promise<void>;
  /** Tick step 1 (Recover): stale sending claims back to paid, claim
      cleared; returns recovered ids. Write-set bound: the stale
      claims, batched <=500/tx on Firestore (ambient transact: bounded
      by the caller's composition). */
  recoverStaleClaims(ctx: CommandContext, a: { staleBefore: number }): Promise<string[]>;
  /** Tick step 2 candidates: sent, unconfirmed, sent before staleBefore,
      cap 20. 0 writes. */
  unconfirmedSends(ctx: CommandContext, a: { staleBefore: number }): Promise<string[]>;
  /** Tick step 3 candidates: paid orders oldest-paid first, cap 20.
      0 writes. Read after the confirm step, as today, so an order paid
      during confirms is picked up in the same tick. */
  paidQueue(ctx: CommandContext): Promise<string[]>;
}

export type PetMood = 'happy' | 'peckish' | 'hungry' | 'sleepy';

/** A resident pet as the API serves it (animals.ts PetDto, moved here so
    the boundary owns the shape; mood is computed from ctx.now). */
export interface PetDto {
  beachId: BeachId;
  species: string;
  name: string;
  variant: number;
  /** Pet Builder look (docs/PET_BUILDER.md); null = Classic preset */
  appearance: PetAppearance | null;
  source: 'befriended' | 'shop';
  lastFedAt: number;
  fedCount: number;
  mood: PetMood;
  /** where on its beach the pet hangs out (beach frame), or null */
  home: { x: number; z: number } | null;
}

/** A pet in its owner's bag (docs/PETS.md). `id` is the numeric bag id
    the client places/renames by; Firestore mints it from a per-user
    counter in the stow tx (migrator seeds past the largest migrated id). */
export interface BagPetDto {
  id: number;
  species: string;
  name: string;
  variant: number;
  appearance: PetAppearance | null;
  source: 'befriended' | 'shop';
  fedCount: number;
}

export interface BondDto {
  species: string;
  feedCount: number;
  threshold: number;
  ready: boolean;
}

export interface PetFeederDto {
  name: string;
  at: number;
}

export type AdoptPetResult =
  | { ok: true; pet: PetDto }
  | { ok: false; status: 409; error: string };

export type PlacePetResult =
  | { ok: true; pet: PetDto }
  | { ok: false; status: 404 | 409; error: string };

export type VisitorFeedResult =
  | { ok: true; pet: PetDto; usedFood: boolean; remaining?: number; freeUsedToday: true }
  | { ok: false; status: 404 | 409; error: string; freeUsedToday?: boolean };

/** Tossing a snack on your own beach: the resident pet eats it, or a
    wild visitor's bond grows. Null = no snacks left (nothing written). */
export type TossSnackResult =
  | { remaining: number; pet: PetDto }
  | { remaining: number; bond: BondDto }
  | null;

export interface Pets {
  /** The beach's resident pet, or null. 0 writes; Firestore point-gets
      beaches/{id}/pet/current (structural one-pet, plan §4.2). */
  beachPet(ctx: CommandContext, a: { beachId: BeachId }): Promise<PetDto | null>;
  /** Wild-feeding bond progress for one species. 0 writes. */
  bondProgress(ctx: CommandContext, a: { beachId: BeachId; species: string }): Promise<BondDto>;
  /** One wild feed toward befriending. Write-set bound: 1 wildFeed doc/row. */
  recordWildFeed(ctx: CommandContext, a: { beachId: BeachId; species: string }): Promise<BondDto>;
  /** Feed the resident pet + append the feed log, as today (two
      statements; callers compose under the beach lock / transact when
      the feed must be atomic with a snack toss). Null = no pet.
      Write-set bound: 1 pet + 1 feed-log entry. */
  feed(ctx: CommandContext, a: { beachId: BeachId; userId: UserId; userName: string }): Promise<PetDto | null>;
  /** Toss one beach snack on your own beach, one transaction holding
      the beach lock: consume a treat, then feed the resident pet (and
      remember the snack is out, undoable) or grow the wild bond.
      Write-set bound: 1 inventory lot + 1 pet/bond + 1 snack doc/row
      (+ feed log when a pet eats; Firestore + <=1 user doc for the
      bagTotals delta when the migrator populated that map). */
  tossSnack(ctx: CommandContext, a: { beachId: BeachId; userId: UserId; userName: string; species: string }): Promise<TossSnackResult>;
  /** Pick the tossed snack back up, one transaction holding the beach
      lock: treat returns to the bag and the toss's effect (wild feed
      or pet feed) is undone. Null = no snack out (or it expired).
      Write-set bound: 1 snack delete + 1 inventory lot + <=1 bond/pet
      + <=1 feed-log delete (Firestore + <=1 user doc, bagTotals delta
      when populated). */
  returnSnack(ctx: CommandContext, a: { beachId: BeachId; userId: UserId }): Promise<{ remaining: number; pet: PetDto | null; bond: BondDto } | null>;
  /** Adopt via befriending (bond ready; wild progress + snack cleared)
      or by consuming a shop pet item, one transaction holding the
      beach lock (specs/tla/Snacks.tla, BefriendedFairly). Caller
      resolved ownership + species/name/home/appearance validation.
      Write-set bound: 1 pet + <=1 inventory lot + <=2 deletes
      (Firestore + <=1 user doc, bagTotals delta when populated). */
  adopt(ctx: CommandContext, a: {
    beachId: BeachId; userId: UserId; species: string; name: string;
    mode: 'befriend' | 'shop'; home?: { x: number; z: number } | null;
    appearance?: PetAppearance | null;
  }): Promise<AdoptPetResult>;
  /** Put the beach's pet in its owner's bag, one transaction holding
      the beach lock (specs/tla/Pets.tla, Stow); hunger is preserved.
      Null = no pet; a missing user throws StoreError not-found (the
      Postgres pet_bag FK; Firestore must not mint bag ids under a
      nonexistent user doc). Write-set bound: 1 pet delete + 1 bag pet
      + <=1 snack delete (Firestore + 1 user doc, the petBagNextId
      counter bump). */
  stow(ctx: CommandContext, a: { beachId: BeachId; userId: UserId }): Promise<BagPetDto | null>;
  /** Put a bag pet on one of your beaches, one transaction holding
      the player + beach locks (Pets.tla NeverTwice/NeverLost).
      Write-set bound: 1 bag delete + 1 pet. */
  place(ctx: CommandContext, a: { petId: number; beachId: BeachId; userId: UserId; home?: { x: number; z: number } | null }): Promise<PlacePetResult>;
  /** Your bag pets, oldest first. 0 writes. */
  bag(ctx: CommandContext, a: { userId: UserId }): Promise<BagPetDto[]>;
  /** Visitor feed: one free feed per beach per UTC day, else spend a
      treat; owner inbox row in the same transaction (specs/tla/
      Snacks.tla, OneFreeFeedADay). Caller did the block check.
      Write-set bound: 1 pet + 1 feed log + <=1 inventory lot +
      <=1 inbox row (Firestore + <=1 visitor user doc for the
      bagTotals delta when populated, + <=1 owner user doc for the
      inbox seq/unread counters). */
  visitorFeed(ctx: CommandContext, a: { beachId: BeachId; visitorId: UserId; visitorName: string; useFood?: boolean }): Promise<VisitorFeedResult>;
  /** Rename the resident pet. Null = no pet. Write-set bound: 1 pet. */
  renameBeachPet(ctx: CommandContext, a: { beachId: BeachId; name: string }): Promise<PetDto | null>;
  /** Rename a bag pet (owner-only). Null = not in your bag. */
  renameBagPet(ctx: CommandContext, a: { petId: number; userId: UserId; name: string }): Promise<BagPetDto | null>;
  /** Customise the resident pet, one transaction holding the beach
      lock so the look is validated against the species it lands on
      (Pets.tla CustomiseRead). Null = no pet. */
  updateBeachAppearance(ctx: CommandContext, a: { beachId: BeachId; appearance: unknown }): Promise<PetDto | null>;
  /** Customise a bag pet (owner-only). Null = not in your bag. */
  updateBagAppearance(ctx: CommandContext, a: { petId: number; userId: UserId; appearance: unknown }): Promise<BagPetDto | null>;
  /** Move the resident pet's home spot. Null = no pet. */
  setHome(ctx: CommandContext, a: { beachId: BeachId; home: { x: number; z: number } | null }): Promise<PetDto | null>;
  /** Recent non-owner feeds, newest first, cap 5. 0 writes. */
  recentFeeders(ctx: CommandContext, a: { beachId: BeachId; ownerId?: UserId }): Promise<PetFeederDto[]>;
  /** Has this visitor already fed this beach's pet today (UTC)? 0 writes. */
  hasVisitorFedToday(ctx: CommandContext, a: { beachId: BeachId; visitorId: UserId }): Promise<boolean>;
  /** Unexpired units of a consumable owned. 0 writes. */
  countConsumable(ctx: CommandContext, a: { userId: UserId; itemId: string }): Promise<number>;
  /** Consume one unexpired consumable unit, oldest lot first
      (SKIP LOCKED on Postgres; Firestore serializes on the lot docs
      in the tx read set). Write-set bound: <=1 inventory lot
      (Firestore + <=1 user doc, bagTotals delta when populated). */
  consumeItem(ctx: CommandContext, a: { userId: UserId; itemId: string }): Promise<{ ok: boolean; remaining: number; rowId?: number }>;
  /** Grant one bonus beach snack (the caller rolled the chance —
      decisions arrive as arguments). Write-set bound: 1 inventory lot
      (consolidated upsert on Postgres; Firestore + <=1 user doc,
      bagTotals delta when populated). */
  grantBonusTreat(ctx: CommandContext, a: { userId: UserId }): Promise<void>;
}

/** One inbox entry as the API serves it (rating enrichment stays with the
    caller). `id` is the per-recipient monotonic sequence (plan §3.3):
    Postgres' bigserial id already behaves as one per recipient — a day
    fold bumps the row to a fresh id — and Firestore assigns `seq` from
    the recipient's counter doc in the same tx as the write/fold. Old
    clients keep paging with before=<id> and acknowledging with
    markRead(upToSeq=<id>): a fold that lands after the ack carries a
    higher seq, so it reappears unread instead of being acked unseen. */
export interface InboxEntry {
  id: number;
  kind: string;
  from: { name: string; code: string | null } | null;
  beach: { code: string; name: string | null } | null;
  beachId: BeachId | null;
  item: string | null;
  shells: number | null;
  note: { id: number; removed: true } | { id: number; text: string | null } | null;
  count: number;
  payload: Record<string, unknown>;
  at: number;
  read: boolean;
}

export interface InboxSummary {
  /** Unread entries whose actor is not blocked (§2.7: block/unblock move
      this count immediately; it is never a lagging projection). */
  unread: number;
  latest: { id: number; kind: string; name: string | null } | null;
}

export type VisitBeachResult =
  | { status: 'visited' }
  | { status: 'notes-suspended'; until: number }
  | { status: 'note-rate-limited'; scope: 'hour' | 'beach-day' }
  | { status: 'rating-rate-limited' }
  | { status: 'gift-rate-limited' }
  | { status: 'gift-not-owned' };

/** Notify preferences; an absent row/doc reads as all on. */
export interface NotifyPrefs {
  gifts: boolean;
  neighbors: boolean;
  invites: boolean;
  beach: boolean;
  news: boolean;
}

/** One subscribed device as dispatch sees it. `id` is the subscription
    row id on Postgres, the endpoint-hash doc id on Firestore; with
    `generation` + `createdAt` + `endpoint` it names the exact
    subscription incarnation a claim dispatched to, so a stale 410
    can never delete a rebound — or deleted-and-recreated at
    generation 0 — endpoint (migration 58). Endpoint/keys are
    secrets: never logged. */
export interface PushTarget {
  id: string;
  platform: 'web' | 'ios' | 'android';
  endpoint: string;
  p256dh: string | null;
  auth: string | null;
  generation: number;
  /** Subscription incarnation stamp (rebind/recreate restamps it). */
  createdAt: number;
}

/** A committed push claim: due rows are marked done, `ids` are the
    shown rows (inbox row ids on PG, per-recipient seqs on Firestore,
    both as strings) the recheck re-reads before dispatch. */
export interface PushClaim {
  id: string;
  at: number;
  ids: string[];
}

export interface ClaimPushResult {
  claim: PushClaim | null;
  /** a stale prior claim recovered as lost in the same step (counted
      in `lost` only when it actually transitioned) */
  recoveredClaimId: string | null;
  lost: number;
}

export type RecheckPushResult =
  | {
      status: 'dispatch';
      targets: PushTarget[];
      /** shown rows for the message body (kind + actor name; a system
          row's text is not carried, as before extraction) */
      rows: { kind: string; name: string | null }[];
    }
  | { status: 'abandoned'; transitioned: boolean };

export interface Comms {
  /** Newest-first page, blocked actors filtered BEFORE the page limit
      (§2.7), plus the summary. Postgres also trims (read+180d / newest
      500) verbatim as today; Firestore trim is a scheduled prune job
      (plan §4.6), so its list is read-only. The prune job carries the
      counter obligation: deleting unread entries beyond the newest 500
      must drop unreadInboxCount by their visible (non-blocked) share in
      the same step, or the summary overstates unread after the first
      prune. Write-set bound (PG): the trim delete; reads ≤ limit
      entries + summary. */
  inbox(ctx: CommandContext, a: { userId: UserId; beforeSeq?: number; limit?: number }): Promise<InboxSummary & { entries: InboxEntry[] }>;
  /** The 30 s poll: unread count + newest visible entry. 0 writes. */
  inboxSummary(ctx: CommandContext, a: { userId: UserId }): Promise<InboxSummary>;
  /** Acknowledge everything with seq <= upToSeq; returns the summary
      after. Entries folded in after the client's page carry higher
      seqs and stay unread. Write-set bound: read marks in batches of
      ≤499 + the unread counter per batch (≤500 writes per transaction),
      looping until every unread entry at/below the ack is marked — the
      keep-500 trim bounds the inbox only once the prune job has run, so
      a single batch cannot assume ≤500 unread. The loop is capped at
      the recipient's inboxSeq observed at start, so a future-dated ack
      cannot swallow arrivals after the call began. */
  markRead(ctx: CommandContext, a: { userId: UserId; upToSeq: number }): Promise<InboxSummary>;
  /** One standalone inbox row (actions with no statement to join).
      Write-set bound: 1 entry + seq/unread counter. */
  appendInbox(ctx: CommandContext, a: { userId: UserId; kind: string; actorId: UserId | null; beachId: BeachId | null; payload?: Record<string, unknown> }): Promise<void>;
  /** Day-batched fold (star/rating/tide shape): one entry per
      (recipient, kind, beach, day); a repeat increments count, takes
      the latest actor, moves to a fresh seq, and reopens unread.
      Firestore identity is deterministic: fold_{kind}_{beachId}_{day}.
      Suppressed entirely when the recipient blocked the actor and
      `respectBlock` is set (star semantics; rating folds rely on the
      visit handler's earlier block check). Write-set bound: 1 entry +
      seq/unread counter. */
  foldDay(ctx: CommandContext, a: { userId: UserId; kind: string; actorId: UserId | null; beachId: BeachId; day: string; respectBlock?: boolean }): Promise<void>;
  /** Leave a rating and/or note and/or gift on someone's beach, all or
      nothing in one transaction: sender row locked (note suspension +
      note/rating limits checked under it), gift first (its inbox row
      becomes the visit row), note+rating+inbox in one statement, a
      rating alone folds into the day's ratings row. Caller validated
      shells/note/item and the own-beach/block pre-checks, as today;
      outcomes map back to the handler's exact statuses/messages.
      Ambient composition: a non-'visited' outcome does NOT roll back
      a composed ambient transaction (the outcome error is caught
      inside the command, and no writes precede a non-visited outcome
      — a non-sent gift writes nothing), so the ambient tx stays
      healthy and the composer decides what the outcome means; do
      not rely on rollback to undo earlier composed writes.
      Write-set bound: <=1 note + <=1 rating + <=1 inbox row/fold +
      the gift's bound when item is set. Firestore form waits on the
      gift inventory-lot shape + note-limit/suspension shapes (stubs.ts). */
  visitBeach(ctx: CommandContext, a: {
    userId: UserId; ownerId: UserId; beachId: BeachId;
    shells: number | null; note: string | null; quick: boolean; item: string | null;
    day: string; notesPerHour: number; notesPerBeachDay: number;
    ratingEveryMs: number; giftPerHourLimit: number;
  }): Promise<VisitBeachResult>;
  /** Only the note's recipient can report it; repeat reports are no-ops.
      Write-set bound: ≤1 report. */
  reportNote(ctx: CommandContext, a: { userId: UserId; noteId: number; reason: string }): Promise<'reported' | 'not-found'>;
  /** Block + drop their pending neighbor requests, serialized against
      push claim/recheck (push lock); created_at is sampled after the
      lock (ctx.nowAfterLock) since listBlocks orders by it. Unread
      count drops by their unread entries in the same step (§2.7).
      Write-set bound: ≤1 block row/doc + ≤1 unread counter + pending
      neighbor-request deletions between the pair; reads include the
      blocked actor's unread entries (counter adjustment scan). */
  block(ctx: CommandContext, a: { userId: UserId; blockedId: UserId }): Promise<void>;
  /** Unblock; their still-unread entries count again immediately.
      Write-set bound: ≤1 block delete + ≤1 unread counter; reads
      include the actor's unread entries (counter adjustment scan). */
  unblock(ctx: CommandContext, a: { userId: UserId; blockedId: UserId }): Promise<void>;
  /** Blocked users, newest block first; a deleted blocked user drops
      out (Postgres JOIN / FK cascade). 0 writes. */
  listBlocks(ctx: CommandContext, a: { userId: UserId }): Promise<{ name: string; code: string | null }[]>;
  /** Privacy-authoritative point check (§2.7). 0 writes. */
  isBlocked(ctx: CommandContext, a: { userId: UserId; actorId: UserId }): Promise<boolean>;
  /** Subscribe (or rebind) one device: one row/doc per endpoint, a
      device signing in as someone else moves to them, every rebind
      bumps `generation` so a stale claim's 410 cleanup can never
      delete the rebound subscription (migration 58). Then the oldest
      devices past `maxDevices` go (`maxDevices` 0 keeps none, the new
      one included). A nonexistent user writes nothing on Firestore
      (Postgres FK-fails). Caller validated platform,
      endpoint, and keys. Write-set bound: 1 subscription + pruned
      excess (bounded by the caller's device cap). */
  subscribePush(ctx: CommandContext, a: {
    userId: UserId; sessionHash: string; platform: string; endpoint: string;
    p256dh: string | null; auth: string | null; tz: string; maxDevices: number;
  }): Promise<void>;
  /** This device stops. It no longer waits for a send in progress:
      the pre-dispatch recheck observes the deletion and initiates no
      dispatch to it; an in-flight dispatch may still complete (D1
      residual). Only the owner's own subscription goes.
      Write-set bound: ≤1 subscription delete. */
  unsubscribePush(ctx: CommandContext, a: { userId: UserId; endpoint: string }): Promise<void>;
  /** The player's notify prefs; absent reads as all on. 0 writes. */
  notifyPrefs(ctx: CommandContext, a: { userId: UserId }): Promise<NotifyPrefs>;
  /** Merge a prefs patch under the push lock, serializing against
      claim/recheck: a mute observed at recheck initiates no dispatch
      carrying the muted kind; one already in flight may complete
      (D1). Returns the merged prefs; a nonexistent user writes
      nothing on Firestore (Postgres FK-fails). Write-set bound: 1 prefs
      row/doc (+ pushState creation on PG, the lock row). */
  setNotifyPrefs(ctx: CommandContext, a: { userId: UserId; patch: Partial<NotifyPrefs> }): Promise<NotifyPrefs>;
  /** Claim-token step 1 (plan §5.3, migration 58): under the push
      lock, recover a stale prior claim as lost (before every gate,
      never resubmitted), then — hourly gate, live-session
      subscription, newest device outside quiet hours — mark every
      due inbox row done (shown or skipped; a later tick never
      replays a claim) and, if anything is showable, commit the
      caller-minted claim. `ctx.nowAfterLock` is the claim time, as
      the clock was sampled inside the lock before extraction.
      Write-set bound: due-row marks (inbox keep-500 bounds the set
      once pruned) + ≤1 claim + pushState. Firestore marks in the
      claim tx, so a backlog past 498 due rows (497 when a prior
      claim may also transition to lost) must first drain-mark in
      batches (loss-policy leak, firestore.ts) — Postgres is atomic
      at any size. Ambient transact composition cannot drain, so a
      Firestore claim past that bound inside transact fails
      retryable instead of blowing the 500-write cap; run claimPush
      outside transact. */
  claimPush(ctx: CommandContext, a: { userId: UserId; claimId: string }): Promise<ClaimPushResult>;
  /** Claim-token step 2, immediately before dispatch: retake the push
      lock, verify claim currency, re-read subscriptions/prefs/
      blocks/rows; only if still eligible, mark the claim dispatching
      with its target generations and commit — the point of no
      return (a crash after it is unknown/lost, no resubmit). A
      block/mute/unsubscribe observed here initiates no dispatch
      (D1); the claim is abandoned and its pointer cleared so stale
      recovery never counts it lost a second time. Provider calls
      happen after this returns, outside any transaction.
      Write-set bound: 1 claim + ≤1 pushState pointer clear. */
  recheckPush(ctx: CommandContext, a: { userId: UserId; claimId: string; claimAt: number; ids: string[] }): Promise<RecheckPushResult>;
  /** Claim-token step 4, after dispatch: record outcome counts
      (submitted = provider accepted, not device delivery; unknown =
      ambiguous, claim lost, never resubmitted), clear the claim
      pointer only if it still names this claim, and delete gone
      subscriptions only at the exact generation+incarnation
      dispatched to.
      Terminal claims clear their endpoint snapshots. A user deleted
      mid-dispatch completes as a no-op for the pointer (gone cleanup
      still runs, generation-bound). Write-set bound: 1 claim +
      ≤1 pushState + gone deletes (≤ subscribed devices). */
  completePush(ctx: CommandContext, a: {
    userId: UserId; claimId: string;
    counts: { submitted: number; gone: number; failed: number; unknown: number };
    goneTargets: { id: string; generation: number; createdAt: number; endpoint: string }[];
  }): Promise<void>;
  /** Tick candidates, stale-claim players first so the limit cannot
      starve recovery, then players with a live-session subscription,
      an unpushed row of a pushed kind, and no push inside the hour.
      0 writes. Postgres drives from the subscription set with a
      sessions PK probe per subscription (EXPLAIN-guarded); Firestore
      is the collection-group inbox scan (plan §4.6) with the
      session/hourly filters applied per candidate. */
  pushCandidates(ctx: CommandContext, a: { limit: number }): Promise<UserId[]>;
}


/** One item comment as the catalog page serves it. */
export interface ItemComment {
  id: string;
  userId: UserId;
  name: string;
  body: string;
  createdAt: number;
}

/** A creator offer row: the submission linked to a shop product, with the
    fields pricing/royalty decisions read. Snake_case mirrors the Postgres
    row (and the admin/creator JSON built from these rows) so extraction
    changes no wire shape; the Firestore doc is camelCase and maps here.
    Caveat: product_id/item_id are non-null only for a linked submission.
    PG's offerById returns an unlinked submission's row with nulls in
    both fields despite this type; Firestore's offerById returns null
    for it instead. The sole caller rejects unlinked rows either way. */
export interface CreatorOffer {
  id: string;
  submitter_user_id: UserId;
  product_id: string;
  item_id: string;
  approved_price_cents: number | null;
  for_sale: boolean;
  status: 'approved' | 'pending' | 'rejected';
}

/** Creator's own submission list row (sales/royalty counters included —
    this is the creator-facing sales history read). */
export interface CreatorSubmissionRow {
  id: string; name: string; status: string; approved_name: string | null;
  approved_price_cents: number | null; for_sale: boolean;
  approved_frequency: string | null; sales_count: number;
  total_credit_earned_cents: number; created_at: string;
}

export interface AdminSubmissionRow {
  id: string; name: string; status: string; submitter_beach_code: string;
  proposed_price_cents: number; proposed_frequency: string; created_at: string;
}

/** Full admin detail row (asset/preview bytes never cross; has_preview
    stands in, file download stays a separate read). */
export interface AdminSubmissionDetail extends AdminSubmissionRow {
  slug: string; description: string; behavior: string;
  size_min: number; size_max: number; fixed_size: boolean;
  frequency_note: string; asset_format: string; asset_filename: string;
  asset_size: number; asset_summary: Record<string, unknown>;
  has_preview: boolean; terms_version: string; terms_accepted_at: string;
  approved_price_cents: number | null; for_sale: boolean;
  approved_frequency: string | null; approved_item: Record<string, unknown> | null;
  product_id: string | null; item_id: string | null;
  replacement_filename: string | null; admin_note: string | null;
  sales_count: number; total_credit_earned_cents: number;
  reviewed_by: string | null; reviewed_at: string | null;
}

export interface SubmissionItemFields {
  name: string; slug: string; description: string; behavior: string;
  sizeMin: number; sizeMax: number; fixedSize: boolean; frequencyNote: string;
}

export type CreateSubmissionResult = 'created' | 'no-user' | 'rate-limited';
export type ReviewSubmissionResult = 'applied' | 'product-taken';

export interface Catalog {
  /** Newest 100 comments; a deleted author's comments drop out (PG JOIN).
      0 writes. */
  listComments(ctx: CommandContext, a: { itemId: string }): Promise<ItemComment[]>;
  /** Write-set bound: 1 comment. Caller mints commentId (purity). */
  addComment(ctx: CommandContext, a: { itemId: string; commentId: string; userId: UserId; userName: string; body: string }): Promise<ItemComment>;
  /** Ids of this user's comments on the item (delete-button marks). */
  myCommentIds(ctx: CommandContext, a: { itemId: string; userId: UserId }): Promise<string[]>;
  /** Author-only delete. Write-set bound: <=1 comment delete. */
  deleteComment(ctx: CommandContext, a: { itemId: string; commentId: string; userId: UserId }): Promise<boolean>;
  /** Community creator behind a catalog item, latest approval wins. */
  creatorForItem(ctx: CommandContext, a: { itemId: string }): Promise<{ name: string; priceCents: number | null } | null>;
  /** Submit an item: submitter row locked, 10/day limit, one insert.
      Asset/preview bytes arrive parsed; on Firestore they belong in GCS
      (registry blobColumns), so that form waits (stubs.ts).
      Write-set bound: 1 submission. */
  createSubmission(ctx: CommandContext, a: {
    id: string; userId: UserId; item: SubmissionItemFields; priceCents: number;
    frequency: string; asset: { format: string; filename: string; mime: string; bytes: Uint8Array; summary: unknown };
    preview: { mime: string; bytes: Uint8Array } | null; termsVersion: string;
  }): Promise<CreateSubmissionResult>;
  /** Creator's submissions, newest first, cap 50, with sales counters. */
  creatorSubmissions(ctx: CommandContext, a: { userId: UserId }): Promise<CreatorSubmissionRow[]>;
  /** Admin queue page (26 rows; caller slices 25 + more flag). */
  adminSubmissions(ctx: CommandContext, a: { status: string; offset: number }): Promise<AdminSubmissionRow[]>;
  adminSubmission(ctx: CommandContext, a: { id: string }): Promise<AdminSubmissionDetail | null>;
  /** The product/item link a review must preserve, row locked for the
      ambient transaction (validation reads it, applyReview writes).
      Null = no such submission. */
  submissionLink(ctx: CommandContext, a: { id: string }): Promise<{ product_id: string | null; item_id: string | null } | null>;
  /** Apply an admin decision + price-history append. Caller validated
      the form against submissionLink in the same transaction.
      'product-taken' = unique product link lost a race (409 today).
      Write-set bound: 1 submission + <=1 price-history row (+ Firestore
      submissionProductIds sentinel, whose maintenance shape lands with
      this command's Firestore form, stubs.ts). */
  applyReview(ctx: CommandContext, a: {
    id: string; actor: string; adminNote: string;
    decision:
      | { status: 'rejected'; hadProduct: boolean }
      | { status: 'approved'; item: SubmissionItemFields; priceCents: number | null;
          forSale: boolean; frequency: string; productId: string | null; itemId: string | null;
          replacement: { filename: string; bytes: Uint8Array } | null };
  }): Promise<ReviewSubmissionResult>;
  /** Every product-linked offer (shop listing pricing). 0 writes;
      bounded by linked products. */
  offers(ctx: CommandContext): Promise<CreatorOffer[]>;
  /** Offer linked to a product+item; `lock` takes the row lock inside
      the caller's transaction (price/creator can't change under a
      claim). On Firestore the ambient-transaction read is the lock. */
  offerForProduct(ctx: CommandContext, a: { productId: string; itemId: string; lock?: boolean }): Promise<CreatorOffer | null>;
  /** Offer by submission id (checkout award path), locked as above. */
  offerById(ctx: CommandContext, a: { submissionId: string; lock?: boolean }): Promise<CreatorOffer | null>;
  /** Price in force at purchasedAt from price history; 0 = none/free.
      Append-log read, newest revision at/before the purchase. */
  priceAt(ctx: CommandContext, a: { submissionId: string; purchasedAt: number }): Promise<number>;
  /** Mint a short-lived item-submission session bound to a live
      game session (the shore account token): expired sessions are
      swept, the new one expires at min(session expiry, ctx.now +
      ttlMs). Caller minted the token and hashed it (purity);
      false = no live session to bind to. Write-set bound: <=1
      session doc/row + expired sweep (Firestore: TTL deletes,
      the sweep is a bounded query delete, deferred when composed
      into an ambient transact — expiry is rechecked on read; the
      session read itself must run in the composition's read
      phase, before the caller's writes). */
  issueSubmissionSession(ctx: CommandContext, a: { tokenHash: string; sessionHash: string; ttlMs: number }): Promise<boolean>;
  /** Who a submission-session token belongs to, if both it and the
      game session it binds are still live. Privacy-authoritative
      auth read: PG-served until cutover. 0 writes. */
  submissionSessionUser(ctx: CommandContext, a: { tokenHash: string }): Promise<{ id: UserId; name: string } | null>;
}

/** Rising-board velocity parameters, shared by the query that computes
    velocity (pgBeaches.ts), the API response that advertises them
    (app.ts), and the shore site's rising list (shoreSite.ts) so the
    advertised window can never drift from the queried one. */
export const LEADERBOARD_RISING_WINDOW = 7 * 86400000;
export const LEADERBOARD_RISING_HALF_LIFE = 2 * 86400000;

/** One leaderboard row: the shore node plus its star aggregates.
    `velocity` is the decayed recent-star score at ctx.now (7-day
    window, 2-day half-life, counted from star_first so re-starring is
    not new), rounded to 2dp as the API serves it. */
export interface LeaderboardEntry {
  node: NodeRow;
  stars: number;
  recent: number;
  velocity: number;
  starred: boolean;
}

/** One public-shore list row: the node projection plus star score.
    `stars` excludes the owner's own star; `recent`/`velocity` are the
    rising window's count and decayed sum (event-driven, decay at
    display time — plan §4.6), computed from star_first times. */
export interface ShoreListRow extends NodeRow {
  stars: number;
  recent: number;
  velocity: number;
}

export interface ReadModels {
  /** Most-starred public beaches: 'all' by standing stars, 'rising'
      by star velocity (plan §4.6: event-driven maintenance + decay at
      display, never a periodic rebuild). Postgres computes the decay
      aggregate verbatim today; the Firestore form reads maintained
      beaches/{id}.{stars,recentStars,velocity,velocityAt} counters —
      star/unstar maintain them in-tx on star changes and a bounded
      expiry job (expireRisingStars) removes stars crossing the 7-day
      window, decay applied at display from velocityAt. 0 writes. */
  leaderboard(ctx: CommandContext, a: { board: 'all' | 'rising'; limit: number; viewerId: UserId }): Promise<LeaderboardEntry[]>;
  /** Walk up to count beaches each way from `from` (nearest first,
      alternating sides): linked neighbors, then past a stretch's end
      into the next stretch in fixed (created_at, id) order, round and
      round until someone repeats. publicOnly walks past non-public
      beaches without listing them (a beach after a skipped one isn't
      linked; at most count*4 steps each way) — public visibility is
      privacy-authoritative (plan §2.7), PG-served until cutover.
      0 writes; reads are neighbor point-lookups + stretch-end keyset
      queries (Firestore: neighbor denorm point-gets + stretchEndEligible
      keyset, plan §4.6). */
  shoreWalk(ctx: CommandContext, a: { from: NodeRow; dirs: readonly Side[]; count: number; seen?: readonly BeachId[]; publicOnly?: boolean }): Promise<Record<Side, Step[]>>;
  /** The public shore's anchor when no code is given: most-starred
      public beach (on shore + saved), ties by latest update then id.
      0 writes. */
  publicAnchor(ctx: CommandContext): Promise<NodeRow | null>;
  /** A beach's rating summary: count, average in shells (null until
      enough ratings to show), and the rater's own shells when raterId
      is given. 0 writes; Firestore reads the beach doc counters
      (rating_count/rating_avg, maintained by the visitBeach writer
      when its Firestore form lands — stubs.ts) + ratings/{raterId}
      point read. */
  beachRating(ctx: CommandContext, a: { beachId: BeachId; raterId?: UserId }): Promise<{ count: number; average: number | null; mine: number | null }>;
  /** Public shore list (on shore + saved — privacy-authoritative,
      PG-served until cutover): top = stars, rising = decayed recent
      velocity (recent > 0 only), new = recently updated; optional
      place filter. Caller passes the rising window/half-life.
      0 writes; Firestore read cost is the publicEligible beaches
      plus every active starFirst doc (including stars on
      non-public beaches), plan §4.6. */
  shoreList(ctx: CommandContext, a: {
    sort: 'top' | 'rising' | 'new'; limit: number; offset: number;
    place?: string; risingWindowMs: number; risingHalfLifeMs: number;
  }): Promise<ShoreListRow[]>;
  /** Public beaches whose beach or owner name contains the query
      (case-insensitive substring), most-starred first. 0 writes;
      Firestore scans the publicEligible beaches plus every active
      starFirst doc for scores (search parity for substring has no
      index form — bounded scan, plan §4.6). */
  searchBeaches(ctx: CommandContext, a: {
    query: string; limit: number; risingWindowMs: number; risingHalfLifeMs: number;
  }): Promise<ShoreListRow[]>;
  /** One public beach by code with its star score, or null. 0 writes. */
  shoreBeach(ctx: CommandContext, a: { code: string; risingWindowMs: number; risingHalfLifeMs: number }): Promise<ShoreListRow | null>;
  /** Public beach counts total + per place. 0 writes. */
  shoreCounts(ctx: CommandContext): Promise<{ beaches: number; places: Record<string, number> }>;
  /** A public beach's node + sand bytes by code (shore images), or
      null when off-shore/unsaved/unknown. 0 writes. */
  publicBeachSand(ctx: CommandContext, a: { code: string }): Promise<(NodeRow & { sand: Uint8Array }) | null>;
  /** A random public beach's code, or null when the shore is empty.
      `pick` is the caller's [0,1) draw (Firestore picks by it over
      the code-ordered public set; PG ORDER BY random() verbatim).
      0 writes. */
  randomPublicCode(ctx: CommandContext, a: { pick: number }): Promise<string | null>;
  /** Sitemap rows: public codes, recently updated first, capped.
      0 writes. */
  sitemapBeaches(ctx: CommandContext, a: { limit: number }): Promise<{ code: string; updatedAt: number | null }[]>;
  /** Who first found each one-of-a-kind item that has an owner now
      (guide catalog), itemId -> finder name. 0 writes. */
  uniqueFinders(ctx: CommandContext): Promise<Record<string, string>>;
  /** Item vote totals for the catalog. 0 writes; PG aggregates item_votes,
      Firestore reads items/{id}.voteCount (toggleVote maintains it). */
  voteCounts(ctx: CommandContext): Promise<Record<string, number>>;
  /** One item's vote total. 0 writes; PG counts item_votes, Firestore
      form is items/{id}.voteCount, maintained by toggleVote. */
  voteCount(ctx: CommandContext, a: { itemId: string }): Promise<number>;
  /** Whether this user voted for the item. 0 writes; Firestore point
      read items/{id}/votes/{userId}. */
  myVote(ctx: CommandContext, a: { itemId: string; userId: UserId }): Promise<boolean>;
  /** Toggle one user's vote; returns voted-after. Write-set bound:
      ≤1 vote row (+ Firestore voteCount counter, same tx). Concurrent
      toggles collapse on Postgres today; Firestore serializes them
      (each toggle flips) — D12: the serialized form is implemented
      behind the dark backend, cutover decision still Mark's. */
  toggleVote(ctx: CommandContext, a: { itemId: string; userId: UserId }): Promise<boolean>;
  /** Bounded expiry job for the rising board: remove velocity/recent
      contributions of active first-stars that crossed the 7-day window
      (Firestore beaches/{id}.{recentStars,velocity} counters; Postgres
      aggregates at read time, so its form is a no-op returning 0).
      Returns stars expired this run; call until it returns < limit.
      Write-set bound: <= limit starFirst docs + their beach docs. */
  expireRisingStars(ctx: CommandContext, a: { limit: number }): Promise<number>;
}

/** Admin user-search row, snake_case mirroring Postgres; beaches/
    purchases are counts (strings on PG, numbers mapped here). */
export interface AdminUserRow {
  id: UserId;
  name: string;
  email: string | null;
  provider: string;
  credit_cents: number;
  creator_credit_debt_cents: number;
  created_at: string;
  beaches: number;
  purchases: number;
}

export interface AdminLedgerRow {
  id: string;
  kind: string;
  amount_cents: number;
  ref: string;
  created_at: string;
  product_id: string | null;
  traded: string | null;
  who: string | null;
}

export interface AdminPurchaseRow {
  id: string;
  store: string;
  transaction_id: string;
  product_id: string;
  environment: string;
  purchased_at: string;
  granted_at: string;
  refunded_at: string | null;
  promo_code: string | null;
  bonus_cents: number | null;
}

export interface AdminUserDetail {
  user: {
    id: UserId; name: string; email: string | null; provider: string;
    credit_cents: number; creator_credit_debt_cents: number; created_at: string;
  };
  beaches: { id: BeachId; code: string; name: string; home: boolean; on_shore: boolean }[];
  /** Newest 200 ledger entries with product/traded/inviter enrichment. */
  ledger: AdminLedgerRow[];
  /** Newest 100 purchases with promo enrichment. */
  purchases: AdminPurchaseRow[];
}

/** Admin console counts (GET /api/stats), numbers mapped from PG. */
export interface AdminStats {
  users: number; beaches: number; built: number; hidden: number;
  activeDay: number; links: number;
}

export interface AdminGiftCardRow {
  id: string; amount_cents: number; status: string; issued_at: string;
  expires_at: string | null; redeemed_at: string | null; note: string;
  redeemed_name: string | null;
}

export interface AdminPromoRow {
  code: string; kind: string; value: number; applies_to: string | null;
  max_uses: number | null; uses: number; active: boolean;
  created_at: string; expires_at: string | null;
}

export interface AdminRedemptions {
  cards: { id: string; amount_cents: number; redeemed_at: string; note: string; redeemed_name: string | null }[];
  promos: { code: string; product_id: string | null; discount_cents: number; bonus_cents: number | null; purchase_id: string | null; created_at: string; user_name: string | null }[];
  ledger: { kind: string; amount_cents: number; ref: string; created_at: string; user_name: string | null }[];
}

export interface AdminReferralRow {
  created_at: string; qualified_at: string | null; reward_rank: number | null;
  reward_item: string | null; bonus_bucks: number | null; code: string;
  inviter_id: string; inviter_name: string; inviter_email: string | null;
  invitee_id: string; invitee_name: string; invitee_email: string | null;
  invitee_provider: string; invitee_joined: string;
}

export interface AdminReferrals {
  rows: AdminReferralRow[]; // 51 rows; caller slices 50 + more flag
  top: { id: string; name: string; email: string | null; n: string; settled: string; day: string; same_provider: string; rewarded: string }[];
  totals: { n: string; settled: string; day: string };
}

export interface AdminBucks {
  totals: { day_n: string; day_cents: string | null; week_n: string; week_cents: string | null; debtors: string; debt: string | null; balance: string | null };
  trades: { id: string; item_id: string; quantity: number; value_cents: number; created_at: string; user_id: string; name: string; email: string | null }[]; // 51; caller slices
  debts: { id: string; name: string; email: string | null; debt: number; balance: number; last_refund: string | null }[];
}

/** Admin beach row (snake_case mirroring Postgres), owner + neighbor
    codes joined/denormalized. `bytes` is the sand length (null: never
    saved); sand bytes themselves never ride this row. */
export interface AdminBeachRow {
  id: string; code: string; name: string; home: boolean; on_shore: boolean;
  location: string | null; nx: number | null; ny: number | null;
  version: number; epoch: number; updated_at: string | null;
  created_at: string; bytes: number | null;
  items: Record<string, number> | string;
  owner_id: string; owner_name: string; owner_email: string | null;
  owner_provider: string; left_code: string | null; right_code: string | null;
}

export interface AdminBeachDetail {
  others: { id: string; code: string; name: string; home: boolean }[];
  requests: { dir: string; side: string; code: string; created_at: string }[];
  checkpoints: { id: string; name: string; kind: string; created_at: string }[];
  favoritedBy: number;
}

export interface AdminBalance { bucks: number; debt: number }

export interface AdminReportRow {
  id: string; note_id: string; body: string; hidden_at: string | null;
  reason: string; created_at: string; resolved_at: string | null;
  resolution: string | null; resolved_by: string | null;
  from_name: string | null; from_email: string | null; from_code: string | null;
  to_name: string; to_code: string | null; sender_reports: string;
  from_id: string | null; from_suspended_until: string | null;
}

export interface AdminQueries {
  /** Console session lookup by token hash. The caller checks expiry
      and the ADMIN_EMAILS allowlist on every request, as today.
      Privacy-authoritative (§2.7): PG-served until cutover. 0 writes;
      Firestore adminSessions/{tokenHash} point read. */
  sessionByTokenHash(ctx: CommandContext, a: { tokenHash: string }): Promise<{ email: string; expires_at: string } | null>;
  /** Start a console session and prune expired ones, as today (two
      statements, not one tx). A duplicate tokenHash throws (PG PK
      insert; Firestore conflict guard, never a silent overwrite).
      Write-set bound: 1 session + expired prune (Firestore:
      batched <=499/tx, reads before writes so it composes under
      an ambient tx; TTL is the backstop). */
  startSession(ctx: CommandContext, a: { tokenHash: string; email: string; createdAt: number; expiresAt: number }): Promise<void>;
  /** End a console session (logout). Write-set bound: <=1 delete. */
  endSession(ctx: CommandContext, a: { tokenHash: string }): Promise<void>;
  /** One submission upload's bytes (original/preview/replacement).
      Bytes belong in GCS on Firestore (registry blobColumns), so
      that form waits (stubs.ts). 0 writes. */
  submissionFile(ctx: CommandContext, a: { id: string; file: string }): Promise<{ filename: string | null; bytes: unknown } | null>;
  /** Console counts. 0 writes; Firestore form waits on maintained
      counters — counting users/beaches/links by scan would bill
      the whole collections per console load (stubs.ts). */
  stats(ctx: CommandContext): Promise<AdminStats>;
  /** Newest 100 gift cards with redeemer name. 0 writes; Firestore
      giftCards orderBy(issuedAt desc) + redeemer batch-read —
      issuer/migrator must stamp issuedAt or the card vanishes
      from the list (orderBy excludes docs missing the field). */
  listGiftCards(ctx: CommandContext): Promise<AdminGiftCardRow[]>;
  /** Disable an active gift card; false = no active card with that
      id. Write-set bound: <=1 card. */
  disableGiftCard(ctx: CommandContext, a: { id: string }): Promise<boolean>;
  /** Create a promo code; a duplicate code throws with code '23505'
      on both backends (the handler maps it to 409), as today.
      Write-set bound: 1 promo doc/row. */
  createPromo(ctx: CommandContext, a: { code: string; kind: string; value: number; appliesTo: string | null; maxUses: number | null; expiresAt: number | null }): Promise<void>;
  /** Newest 100 promo codes. 0 writes; Firestore promoCodes
      orderBy(createdAt desc) — createPromo/migrator must write
      createdAt or the doc vanishes from the list. */
  listPromos(ctx: CommandContext): Promise<AdminPromoRow[]>;
  /** Disable an active promo code; false = none active with that
      code. Write-set bound: <=1 promo. */
  disablePromo(ctx: CommandContext, a: { code: string }): Promise<boolean>;
  /** Latest gift-card redemptions, promo uses and credit-ledger
      rows (50 each). 0 writes; Firestore form waits on the
      promoUses/creditLedger admin-read shapes (stubs.ts). */
  redemptions(ctx: CommandContext): Promise<AdminRedemptions>;
  /** Referral list (51 rows, substring search) + top inviters +
      totals. 0 writes; Firestore form waits on search parity and
      maintained referral counters (stubs.ts). */
  referrals(ctx: CommandContext, a: { query: string; offset: number; dayAgo: number }): Promise<AdminReferrals>;
  /** Trade-in totals/list (51 rows, substring search) + debtors.
      0 writes; Firestore form waits on search parity and
      maintained trade-in/debt aggregates (stubs.ts). */
  bucks(ctx: CommandContext, a: { query: string; offset: number; now: number }): Promise<AdminBucks>;
  /** One beach for the console, owner + neighbor codes included.
      Null = no such beach (or owner gone: PG JOIN parity).
      Privacy-authoritative (§2.7): PG-served until cutover.
      0 writes; Firestore beach doc + owner/neighbor point reads +
      sand subdoc length. */
  beach(ctx: CommandContext, a: { beachId: BeachId }): Promise<AdminBeachRow | null>;
  /** Beach search (substring name/owner/email, exact code/id,
      hidden/built filters), limit+1 rows. 0 writes; Firestore
      form waits on search parity (stubs.ts). */
  searchBeaches(ctx: CommandContext, a: { query: string; limit: number; offset: number; filter: string }): Promise<AdminBeachRow[]>;
  /** Owner's other beaches, neighbor requests, checkpoints,
      favorite count for one beach. 0 writes; Firestore form waits
      on the requests/checkpoints/favorites admin-read shapes
      (stubs.ts). */
  beachDetail(ctx: CommandContext, a: { beachId: BeachId; ownerId: UserId }): Promise<AdminBeachDetail>;
  /** Rename and/or shore-toggle one beach (separate statements in
      that order, as today; the handler audits). Privacy-
      authoritative on_shore (§2.7): PG-served until cutover, and
      the Firestore form maintains publicEligible/
      stretchEndEligible in the same tx. Write-set bound: <=1 beach. */
  updateBeach(ctx: CommandContext, a: { beachId: BeachId; name?: string; onShore?: boolean }): Promise<void>;
  /** Rotate a beach's code (caller retries collisions; a collision
      throws code '23505' on both backends). When the beach is the
      owner's home beach itself, the owner's neighbor_code follows,
      best-effort as today (a failure there is swallowed).
      Write-set bound: 1 beach + <=1 user + code sentinels. */
  setBeachCode(ctx: CommandContext, a: { beachId: BeachId; code: string; home: boolean; ownerId: UserId }): Promise<void>;
  /** Part two neighbors (both link ends); false = no neighbor on
      that side. Firestore clears both neighbor denorms +
      stretchEndEligible in the same tx. Write-set bound: <=2 docs. */
  unlinkBeach(ctx: CommandContext, a: { beachId: BeachId; side: 'left' | 'right' }): Promise<boolean>;
  /** A beach's raw sand bytes for the clear flow's inspect step;
      null = no such beach. Bytes live in beaches/{id}/sand/current
      on Firestore. 0 writes. */
  beachSand(ctx: CommandContext, a: { beachId: BeachId }): Promise<{ sand: unknown } | null>;
  /** Clear a beach's sand: what was there becomes its 'before'
      (auto) checkpoint, epoch/version bump so stale devices can't
      save it back — one statement on PG. Firestore form waits on
      the auto-checkpoint slot shape (stubs.ts). Write-set bound:
      1 checkpoint + 1 beach. Returns the checkpoint id. */
  clearBeach(ctx: CommandContext, a: { beachId: BeachId; checkpointId: string; itemsJson: string; objects: number }): Promise<string | null>;
  /** Admin-remove a non-home beach (plan §5.4 saga, same shape as
      accounts.deleteAccount): tombstone + hide off-shore + job
      record, then cascade drain; resumable/idempotent via the done
      job. 'home' writes nothing for a never-tombstoned beach (a home
      beach goes only with its account); a home flip between the
      tombstone and drain phases restores visibility, marks the job
      failed-retryable and answers 'home', never 'deleted'.
      'not-found' = no such beach and no done job.
      Firestore form is the same saga (firestoreSagas.ts).
      Write-set bound: tombstone 1 job + 1 beach; drain cascade
      <=499/step on Firestore. */
  deleteBeach(ctx: CommandContext, a: { beachId: BeachId }): Promise<'deleted' | 'home' | 'not-found'>;
  /** Ledger correction (+bb credit debt-first, -bb clawback) with
      before/after balances and its audit line, one transaction,
      user row locked first. 'not-found' writes nothing.
      Write-set bound: 1 user + <=1 ledger + 1 audit. */
  adjustLedger(ctx: CommandContext, a: { userId: UserId; bucks: number; kind: string; reason: string; actor: string }): Promise<{ before: AdminBalance; after: AdminBalance } | 'not-found'>;
  /** Forgive refund debt (all, or up to requestedBucks) without
      minting balance, with its audit line, one transaction.
      'not-found'/'no-debt' write nothing. Write-set bound:
      1 user + 1 audit. */
  forgiveDebt(ctx: CommandContext, a: { userId: UserId; requestedBucks: number | null; reason: string; actor: string }): Promise<{ forgiven: number; before: AdminBalance; after: AdminBalance } | 'not-found' | 'no-debt'>;
  /** Refund a recorded purchase (revokePurchaseById: tombstone,
      component clawback) with its audit line, one transaction,
      purchase row locked first. Firestore form waits with
      money.revokePurchase (stubs.ts). Write-set bound:
      revokePurchase's + 1 audit. */
  refundPurchase(ctx: CommandContext, a: { purchaseId: string; reason: string; actor: string }): Promise<{ purchaseId: string; refundedAt: number; user: { id: UserId; bucks: number; debt: number } } | 'not-found' | 'already-refunded'>;
  /** Reported notes (open only unless all), sender/recipient
      joined, sender report count. Privacy-authoritative (§2.7):
      PG-served until cutover. 0 writes; Firestore form waits on
      the reports legacy-id index + sender-count shape (stubs.ts). */
  listReports(ctx: CommandContext, a: { open: boolean }): Promise<AdminReportRow[]>;
  /** Hide the reported note or dismiss; every open report on the
      note closes, with its audit line. `now` stamps the
      hide/resolution, `auditNow` the audit line (the handler
      samples them from different clocks today — preserved).
      Null = no such report. Firestore form waits with listReports.
      Write-set bound: <=1 note + open reports on it + 1 audit. */
  resolveReport(ctx: CommandContext, a: { reportId: number; action: 'hide' | 'dismiss'; actor: string; now: number; auditNow: number }): Promise<{ noteId: string } | null>;
  /** Latest 30 system messages. 0 writes; Firestore systemMessages
      orderBy(createdAt desc) — the fan-out write is
      sendSystemMessage below (plan §5.4). Migrator/fan-out
      writer must stamp createdAt (orderBy excludes docs missing
      it) and legacyId, the numeric PG id the handler Number()s;
      without legacyId the day-string doc id surfaces as NaN. */
  listSystemMessages(ctx: CommandContext): Promise<{ id: string; day: string; text: string; created_by: string; created_at: string }[]>;
  /** Send the day's system message (plan §5.4): acceptance
      exactly-once on (day, requestId), delivery drains to every
      user created at/before acceptance in <=499-recipient batches
      with a committed cursor; a same-requestId retry resumes a
      draining fan-out, answers 'already' once done, and another
      request on a taken day answers 'day-taken' — both write
      nothing. The sent result carries the stored text actually
      fanned out (a resume may carry different retry text), so the
      caller's audit line records what recipients received.
      Firestore: day doc + request sentinel + deterministic
      system_{day} inbox ids (firestoreSagas.ts); legacy ids mint
      from meta/systemMessageSeq.
      Write-set bound: acceptance 1 message + sentinel + counter;
      PG <=499 recipients/batch, Firestore <=249 scanned users per
      batch (inbox + recipient counter + cursor <=499 writes). */
  sendSystemMessage(ctx: CommandContext, a: { day: string; requestId: string; text: string; actor: string }): Promise<{ status: 'sent'; id: number; day: string; recipients: number; text: string } | 'already' | 'day-taken'>;
  /** Latest 100 admin audit lines. 0 writes; Firestore adminAudit
      orderBy(createdAt desc, __name__ desc) so the limit cut
      breaks ties as PG id desc does; every audit writer/migrator
      must stamp createdAt or the line vanishes from the list. */
  listAudit(ctx: CommandContext): Promise<{ actor: string; action: string; target_type: string; target_id: string; detail: unknown; created_at: string }[]>;
  /** User lookup for the console: substring match on name/email, plus
      exact beach code (6 chars) and exact user id when the query has
      those shapes; newest first, limit+1 rows so the caller can flag
      `more`. 0 writes. Firestore form waits on search parity
      (substring ILIKE has no Firestore form; stubs.ts). */
  searchUsers(ctx: CommandContext, a: { query: string; limit: number; offset: number }): Promise<AdminUserRow[]>;
  /** One user: profile, beaches, ledger, purchases. Null = no such
      user. 0 writes. Firestore form waits on the purchases shape +
      ledger enrichment joins (stubs.ts). */
  userDetail(ctx: CommandContext, a: { userId: UserId }): Promise<AdminUserDetail | null>;
  /** Append one admin audit line. `detail` must never hold a gift card
      code. Composes inside the caller's transaction on Postgres (the
      tx-bound store); Firestore appends adminAudit/{logId}.
      Write-set bound: 1 audit row/doc. */
  audit(ctx: CommandContext, a: { actor: string; action: string; targetType: string; targetId: string; detail: Record<string, unknown> }): Promise<void>;
  /** Suspend a sender's notes until `until`, optionally hiding every
      note of theirs still shown, with its audit line — one transaction,
      user row first: a visit checks the suspension under that row's
      lock, so no note of theirs lands after this commits
      (specs/tla/NoteSuspension.tla). Privacy-authoritative (§2.7):
      PG-served until cutover. 'not-found' writes nothing.
      Write-set bound: 1 user + hidden notes (batched <=500/tx on
      Firestore; ambient transact: bounded by the composition) + 1 audit. */
  suspendNotes(ctx: CommandContext, a: { userId: UserId; until: number; hide: boolean; actor: string; days: number }): Promise<{ hidden: number } | 'not-found'>;
  /** Lift a note suspension, with its audit line. Privacy-authoritative
      as suspendNotes. Write-set bound: 1 user + 1 audit. */
  liftNotes(ctx: CommandContext, a: { userId: UserId; actor: string }): Promise<'lifted' | 'not-found'>;
}

/** The tx-bound view handed to `transact` callbacks: same command areas,
    minus read models/admin (never composed into a write transaction). */
export interface UnitOfWork {
  accounts: Accounts;
  beaches: Beaches;
  economy: Economy;
  money: Money;
  merch: MerchStore;
  pets: Pets;
  comms: Comms;
  catalog: Catalog;
}

export interface BeechStore extends UnitOfWork {
  readModels: ReadModels;
  admin: AdminQueries;
  /** Compose commands atomically. `fn` must obey the purity contract above:
      it may run more than once (Firestore retry) and must return effects
      rather than performing them. */
  transact<T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  stats?(): DbStatsSnapshot;
}
