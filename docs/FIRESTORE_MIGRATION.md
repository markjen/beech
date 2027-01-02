# Beech: Cloud SQL Postgres → Firestore migration plan

**Status:** plan of record, tracking issue #330. Execution approved by
Mark 2027-01-01 ("begin work on the entire plan") — that approval decides
D0; the §0/§14 recommendation is the pre-decision record. The evidence gates in
§12 apply stage by stage; Stage 5 / D15 production cutover remains its
own decision. Revised after external review (disposition in Appendix E).
**Date:** 2027-01-01 · **Code baseline:** `origin/main` `e683811f5261`
**Evidence:** four research slices (schema, transactions/TLA+,
architecture/shadow/tests, live DB/logs/infra), each with `file:line` citations
against the baseline. The slices, the external review, and the prior cost
analysis are external working files, not in this repo:
`~/workspace/beech-firestore-plan/research-*.md`,
`~/workspace/user/files/beech-firestore-plan-review.md`,
`~/workspace/proactivity/beech-db-firestore-analysis-jan1.md`. Citations to
`research-*.md` below refer to those files. This plan is the synthesis.

## 0. Executive summary

**Recommendation (D0): keep PostgreSQL if monthly cost is the deciding
factor.** The recurring Cloud SQL baseline itself needs reconciling first
(§1.2: ~$15.60/mo steady-state estimate vs $19.03 December line), and even
the higher figure annualizes to ~$228 before replacement costs. If reducing
operational work or handling growth is the goal, approve a **limited staging
experiment** (Stage 1, §12) and defer the full port, push behavior change,
and production cutover until it answers the feasibility questions. The plan
below is therefore gated: decide → prove feasibility on synthetic staging
data → establish correctness (models before mechanisms) → build and compare
→ rehearse → decide again. Nothing in Stages 0–1 commits to the port.

Headline design calls (each is a numbered decision in §14):

1. **Abstraction at flow level, not query level.** One `BeechStore` interface
   of intent-revealing atomic commands (`settleStorePurchase`, `star`,
   `claimPush`, …), ~120 methods in 7 aggregate namespaces + read models +
   admin queries. Postgres impl = today's SQL moved verbatim. Firestore impl =
   same signatures, sentinel docs + transactions. (§3)
2. **Parallel running via shadow, not per-cluster primary flips.** The
   tx-coupled clusters (money/economy/accounts/beaches) transact across each
   other constantly — trade-in is economy+money, purchase is
   money+inventory+promo+royalty, merge is everything — so flipping writes
   cluster-by-cluster would need distributed transactions. Instead: shadow
   100% of writes by replaying **one commit-ordered command stream** (§7.1 —
   a naive outbox sequence has a skip-a-committed-command hole), keep
   production reads on Postgres during the initial soak, and cut over to a
   **separately built production target via a final frozen copy** in a
   maintenance window. The redacted shadow is validation only and is never
   promoted. (§7, §9)
3. **Repeatable migration as a rehearsed primitive.** Idempotent full-copy
   migrator with deterministic doc IDs, manifest + reconciliation gates,
   run N times against fresh staging databases before it ever touches prod.
   (§8)
4. **TLA+ rebuilt around Firestore primitives before the code that relies on
   them.** New shared `FirestoreTx` primitive layer (abort/retry/lost-commit),
   every existing model's atomic action re-examined as read-set → decide →
   commit, plus new saga models for merge/refund and mechanism models for
   sentinel uniqueness, outbox, shadow divergence, migration idempotency.
   (§6)
5. **Three flows cannot keep today's atomicity** and become sagas with
   visible intermediate states: account merge (~42 tables), refund/clawback
   fan-out (bounded fast path + saga overflow), system-message fan-out.
   Push claim/send cannot keep its block/mute guarantee atomically against
   an external provider and needs an explicit product decision. Everything
   else keeps atomicity in one Firestore transaction. (§5)

**Cost/effort honesty:** saving caps at ~$187–228/yr at current scale
(baseline unreconciled, §15); the full port is 15–30 PRs over multiple
weeks including soaks. Free-tier headroom is ~1.27× current reads, not
10× (§15). The case is ops/scale, not payback — and a sleepy staging-only
Postgres (§15) may capture half the saving for a fraction of the work.
Stage 1 prices that alternative against the Firestore experiment before
anyone moves hundreds of queries.

## 1. Evidence base (verified 2027-01-01)

### 1.1 Codebase

- **66 live application tables** (59 at research time; `push_claims` migration 58 §5.3, `command_receipts` migration 59 §3.1, `refund_obligations` migration 60 §5.2, `account_merges` migration 61 §5.1, `shadow_stream`/`shadow_commands` migration 62 §7.1, `deletion_jobs` migration 63 §5.4) (+ `schema_migrations` + dead `beaches_v1`,
  renamed never dropped, still physically in prod — verify/archive/drop).
  `account_promo_codes` was dropped in migration 43; do not migrate it.
  63 append-only migrations, `server/src/migrations.ts` (1,531 lines).
  Migrated-catalog counts (excluding `schema_migrations`/`beaches_v1`):
  91 FKs, 77 CHECKs (89/65 at research time; +royalty units CHECK migration 57, +push_claims FK/state CHECK migration 58, +command_receipts FK migration 59, +refund_obligations component CHECK migration 60, +account_merges state/users merge_state CHECKs migration 61, +shadow counter/version CHECKs migration 62, +deletion_jobs kind/state, users/beach deletion_state, system_messages state CHECKs migration 63), **18 unique constraints + 8 unique indexes** (6 at
  research time; `inventory_lot` added by migration 56, §3.4;
  `inbox_system_once` added by migration 63, §5.4),
  ~55 secondary indexes
  (~14 partial), 10 JSONB columns (always whole-read/write, never queried
  inside), 6 live BYTEA columns. No triggers/functions/extensions/arrays/
  full-text/LISTEN-NOTIFY.
- **544 database query call expressions outside `db.ts`** (TypeScript
  call-expression count; includes 1 in migrations.ts; 58 `c.req.query`
  HTTP-parameter calls excluded — an earlier grep-based ~601 double-counted
  those). The migration checklist must be **generated from the Postgres
  catalog**, not hand-maintained from grep counts.
  The existing `Db` interface (`server/src/db.ts:11-28`) is raw SQL — it swaps
  drivers (pg Pool max 5 / PGlite), not data models. One composition root per
  process, constructor injection everywhere, no global DB access: good news
  for strangling.
- **38 textual `withTransaction` sites, ~53 named transactional flows** once
  `withPlayerWriteLock` (10 callers, user row as mutex) and `asEditor`
  (6 callers) are counted. Correctness today = READ COMMITTED + explicit
  locks (`FOR NO KEY UPDATE` ×29, `FOR UPDATE` ×11, `SKIP LOCKED` ×1) +
  unique constraints (46 `ON CONFLICT`, 119 `RETURNING`) + conditional-update
  CAS + 3 advisory-lock kinds (migration, per-store-transaction,
  per-user restore/copy). Nested `withTransaction` joins the ambient tx —
  Firestore has no ambient join; the interface passes an explicit
  unit-of-work.
- **19 TLA+ models** in `specs/tla/`, all assuming atomic multi-row actions;
  none models abort/retry/lost-commit. CI runs `Fixed.cfg` only, not
  `--bugs`. Coverage gaps today: merge, gift-card, credit-shop, royalties,
  admin money, identity attach, deletion cascades.
- **69 server test files** (50 + 19 state-machine), PGlite locally, real
  Postgres 16 in CI. Tests contain **~392 direct-SQL mentions** — seeding/
  assertions in SQL are a real porting cost, budgeted in §10.
- **External calls are already disciplined**: Stripe/Printful/Steam/Apple
  verification and calls happen before/after transactions, never inside —
  **except push send, which runs inside its second transaction holding locks**
  (`push.ts:446-473`), including `FOR NO KEY UPDATE` on subscription rows
  (`push.ts:390-398`), so unsubscribe DELETE waits for an in-flight send
  today (comment at `app.ts:5081`; race tests in
  `server/test/stateMachines/push.test.ts:217-228`). Push is the hardest
  flow to shadow and to port, but it is **not currently broken**.
- No feature-flag service: env vars read at startup; flipping a switch = new
  Cloud Run revision (minutes), rollback = traffic shift. No email sending
  exists in the server.

### 1.2 Live database & logs

- Both projects: `beech-db` db-f1-micro, PG16, zonal, 10 GB SSD, us-central1.
  Prod PITR on + 7 daily backups (all SUCCESSFUL through Jan 1); staging
  PITR off. No Firestore DB/API in either project; prod has no app GCS
  bucket (tfstate only). Scheduler ticks (push + merch, per-minute) prod only.
- Disk ~110 MB prod / ~74 MB staging (Dec figures; Monitoring API 429'd
  during research and was not retried — re-verify in console). Pool usually
  idle (30-day mean backends ≈ 0.52). **Billing baseline unreconciled:**
  steady-state estimate ~$15.60/mo for both instances vs December Cloud SQL
  line $19.03 (zonal $15.62 + regional $3.40 + storage $0.01). Reconcile
  project/SKU/dates/credits/disk before quoting either (§13-U8); track the
  ~$7.72/mo Secret Manager line separately — Firestore migration does not
  remove it.
- **~10k SQL queries/day prod** (Dec 26–Jan 1: 7.9k–18.2k), **zero DB errors
  all week**, p50 ~4 ms, p95 ~40–55 ms, exactly one warm instance.
  **Over half the queries are the two per-minute ticks** (4/min idle floor ≈
  5,760/day). Gameplay API is a few hundred requests/day of 13,736
  (health 4,627 + `/` 4,568 + ticks 2,880 dominate; zero 5xx).
  Only recurring DB pain: `push.tick`/`merch.recover` slow/error lines
  (71 slow, 14 errors in 30d) on cold/throttled instances.
  `/api/health` returns static JSON (`app.ts:486`) — it does not touch the
  DB. The two per-minute jobs make 2,880 requests/day and the Postgres idle
  floor is 5,760 statements/day; Firestore tick cost must be budgeted
  **per query, including empty queries** (an empty query still bills
  1 read), not per request.
- **Not yet measured** (needs one read-only aggregate DB pass, §13-U1):
  per-table row counts/sizes, BYTEA max sizes, refund fan-out cardinality,
  max inventory rows/user. No PII needed for any of it.

### 1.3 Firestore facts that change the design

Verified against current Google/Firebase docs 2027-01-01/02 (URLs in
research-live-infra.md §3, research-transactions-tla.md §2.2):

- **No documented 500-document transaction/batch cap anymore.** Binding
  limits (Standard): doc ≤1 MiB, **transaction request ≤10 MiB** (index
  entries count; the 18 MiB figure in some notes is the general API-request
  limit — use the documented limit for the selected API/edition),
  ≤500 field transforms/doc/commit, tx 270 s / 60 s idle, pessimistic
  lock deadline 20 s, composite indexes ≤1000 with billing, ≤100 DBs/project.
  A ≤500-write engineering budget is **not** a design proof: worst-case
  legal shapes exceed it today (§3.4). Merge/refund/system-message are
  sagas because they're *unbounded*. Prove limits empirically with maximal
  fixtures on real Firestore (§13-U2).
- **Standard edition defaults to pessimistic concurrency for server
  libraries** (Node included); mobile/web are always optimistic; mode is
  configurable per database. Design is written correct under both
  (pure callbacks, reads-before-writes, deterministic IDs); choose by shadow
  measurement before cutover (§14-D2).
- Serializable isolation is *stronger* than today's READ COMMITTED + locks:
  the port rule is **lock set becomes read set**, preserved in the same
  order. Contention becomes abort+callback-retry (optimistic) or lock-wait
  (pessimistic) instead of queueing. **Callback purity is the pervasive
  hazard**: today callbacks draw randomness, generate UUIDs, read clocks/
  files, and (push) call providers — all break under retry.
- Pricing Standard us-central1: free tier per project (one DB) 50k reads/
  20k writes/20k deletes per day + 1 GiB; beyond $0.03/$0.09/$0.01 per 100k.
  PITR/backups/TTL have no free quota. Named DBs bill from first op.
  ~1 sustained write/sec/doc guidance (hot docs: promo code, user balance).
  TTL deletes are eventual (≤24h), non-transactional, don't delete
  subcollections — cleanup, never correctness.
- **Datastream cannot target Firestore** (BigQuery/GCS only); watermark
  delta is not viable alone (11 `updated_at` vs 66 `created_at` mentions,
  deletes invisible). Hence full-copy + outbox, §8.
- Edition is immutable per database. Standard recommended; Enterprise
  (unique indexes, pipeline joins, byte-tranche pricing) gets a staging
  spike before the prod DB is created (§14-D3).

## 2. Principles & invariants to preserve

1. **Money invariants are non-negotiable**: balance+ledger atomic, debt-first
   arithmetic, receipt-replay guard, refund tombstone wins, gift-card
   exactly-once, promo hard cap + once-per-player, royalty no-double-pay,
   credit-shop idempotency. Any design that weakens one needs Mark's explicit
   sign-off in §14, not an implementation note.
2. **Model first** (repo rule): TLA+ update + TLC green before code for any
   flow whose atomicity/intermediate states change.
3. **Parallel until proven**: Postgres stays primary until shadow divergence
   is zero over the soak gates in §7.4. Every stage before write-cutover is
   revertible by env flip or PR revert.
4. **Deterministic everything**: doc IDs, ledger IDs, job IDs derived from
   natural/idempotency keys. Any flow that moves money or grants items must
   be safely re-executable with the same key and produce the same documents.
   This is what makes shadow replay, migration reruns, and lost-commit
   retries all safe with one mechanism.
5. **Effects out, never inside**: store commands return `Effect[]`
   (push send, merch send, Apple revoke); callers/workers execute after
   commit via outbox. Shadow compares effects, never executes them.
6. **No silent behavior change**: parity breaks found along the way (auth
   race fix, vote toggle serialization, ledger name snapshots, inbox cursor)
   are listed as decisions, not smuggled in.
7. **Privacy stays authoritative until cutover**: authorization, blocks,
   account deletion, suspension, and public beach visibility are never
   served from a lagging projection. Filter before paginating visible
   results; verify unread counts on block/unblock. Staging fixtures are
   anonymized; manifests, error samples, effect payloads, and logs are
   redacted; raw Apple tokens never enter the general command journal.


## 3. Target architecture: the abstraction boundary

### 3.1 Where to abstract

New package `server/src/store/`: `types.ts` (DTOs/results), `store.ts`
(interface), `pg/` (existing SQL moved verbatim), `firestore/`, `shadow.ts`,
`routing.ts`. Injected at the existing composition roots
(`createApp/createAdminApp/createRootApp/createMerch` — today they take `Db`).
During transition `store.pg` exposes raw `Db` for not-yet-extracted routes;
a CI grep ratchet counts raw-SQL sites outside `store/pg/` and only allows
the number to fall to zero.

Why flow-level commands, not repositories/CRUD: the load-bearing flows are
single-statement atomic idioms (conditional UPDATE…RETURNING, ON CONFLICT
fold, CTE balance+ledger). A generic get/put/query layer re-exposes
check-then-act races Postgres makes impossible and Firestore makes likely.
Each interface method = one atomic unit with a domain name and a result type
encoding outcomes (`'granted' | 'already' | 'refunded'`), never exceptions
for domain conflicts, never SQLSTATEs (today admin gift-card issue catches
`code === '23505'` — that becomes `'hash-collision'`).

```ts
export interface BeechStore {
  accounts: Accounts; beaches: Beaches; economy: Economy; money: Money;
  merch: MerchStore; pets: Pets; comms: Comms;
  readModels: ReadModels; admin: AdminQueries;
  /** Compose repo calls atomically. fn must be pure/re-runnable:
      no I/O, no Date.now/random — pass decisions in, return effects out. */
  transact<T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T>;
  close(): Promise<void>; stats?(): StoreStatsSnapshot;
}
export type Effect =
  | { kind: 'push.send'; userId: string; claimId: string }
  | { kind: 'merch.send'; orderId: string }
  | { kind: 'apple.revoke'; refreshToken: string; clientId: string };
```

Full representative signatures per aggregate (~120 methods total) are in
research-architecture.md §3. Shape examples:

```ts
interface Money {  // every method is a command; balance+ledger never separable
  settleStorePurchase(a: {userId; store; transactionId; product; promoCode?; now}):
    Promise<'granted'|'already'|'refunded'>;   // app.ts:3327
  redeemGiftCard(a: {userId; codeHash; now}):
    Promise<{creditedCents: number} | 'invalid'|'spent'|'expired'>;
  claimCreditPurchase(a: CreditPurchaseArgs):
    Promise<'granted'|'already'|'insufficient'>;  // idempotency PK
}
interface Beaches {
  saveSand(a: {beachId; userId; editToken; sand; items; objects; now; autoCheckpoint?}):
    Promise<'saved'|'fenced'|'over-bag'|'not-found'>;
  star(a: {userId; beachId; ownerId; now; day}): Promise<void>; // incl. inbox fold
}
interface Comms {
  claimPush(a: {userId; claimId; now}):
    Promise<{claimId; targets; message} | null>;  // redesigned, no send inside
  completePush(a: {userId; claimId; goneEndpoints; now}): Promise<void>;
}
```

Rules the interface enforces:

- **Purity**: `now`, generated ids/codes, random draw outcomes, pricing are
  decided by the caller and passed in. Determinism leaks to fix during
  extraction: 31 direct `Date.now()` sites bypassing `cfg.now`, ~21
  `crypto.randomUUID()` in handlers/domain. `cfg.rand` is already injectable.
- **Read-all → decide → write-all** inside every command (Firestore
  reads-before-writes). "Write then read back balance" becomes "compute and
  return".
- **Global read order** = today's lock order (§1.1): promo before player,
  both users/beaches sorted by ID, order before purchase/promo/player,
  submission before creator, push state before subs before inbox.
  Read-set coverage is the reviewed artifact, replacing lock-set review.
- **Declared write-set bound** per command, proven against the largest
  legal shape (§3.4); flows that can exceed it route to their saga path
  instead of failing at commit.
- **Request IDs bind payloads**: for gifts/trades/buys, the client persists
  a request ID across retries and the server binds it to actor, operation,
  and full payload digest. A truncated basket label (today's 200-char label,
  `app.ts:4234-4256`) is not an idempotency key; a beach epoch spans
  multiple legitimate saves and isn't one either.
- **`ABORTED` after retries** maps to a retryable API/webhook error, never a
  domain 409. Domain conflicts are decided from read state.
- **Read models are separate interfaces** (leaderboard, shore, search, vote
  counts, admin reports): their Firestore impls are maintained counters/
  denormalization, can lag, shadow read-only, and flip earlier than writes.
  Interface carries `asOf` where staleness is possible.

### 3.2 How each backend satisfies it

- **Postgres**: method body = existing statement(s) lifted from handler/
  module, same `Db`/`tx`. Pure refactor, behavior-identical, reviewable PR
  by PR. This *is* the parallel-running requirement: routes migrate one
  aggregate at a time behind the interface while un-migrated routes keep
  raw `Db`, all against the same Postgres.
- **Firestore**: sentinel docs for global uniqueness, subcollections for
  bounded-per-parent data, tx-maintained counters, write-buffered
  unit-of-work over `runTransaction` (read-your-writes overlay hides
  reads-before-writes from composed repo calls), blob handling per §4.5.
  Hot-doc methods (`credit`, promo claim, `claimPull`) get retry budgets +
  contention metrics from day one.

### 3.3 Named leaks (don't hide them)

1. Merge/delete/system-fan-out exceed one tx → saga outcomes
   (`'in-progress'`) Postgres never returns. Product-visible, §5.
2. Pagination cursors opaque but not portable across backends or across the
   cutover mid-scroll; inbox `before=<bigint>`/`markRead(upToId)`/note
   reporting assume numeric IDs (`src/net/account.ts:1385-1410`). Preserve
   numeric compatibility through a versioned transition: a **per-recipient
   monotonic sequence** on inbox docs preserves ordering when a fold updates
   an existing row, so old clients keep working; test an old client
   acknowledging a page while a new fold arrives (§14-D8). Admin OFFSET →
   cursor or bounded scan.
3. Substring search has no Firestore equivalent (§4.6).
4. Leaderboard velocity decays with no writes → scheduled recompute,
   eventually consistent, tie-order can differ (§4.6).
5. Admin joins/full scans → denormalized counters/rollups/aggregation
   queries; accept staleness or export (§4.6).
6. Blob atomicity if sand moves to GCS (§4.5) → version-check/retry outcome.
7. Lock-as-mutex semantics: `withPlayerWriteLock`/push lock/promo row lock
   serialize *unrelated* writes today; Firestore re-expresses each as a
   specific doc in the read set, changing which concurrent ops conflict
   (more retries, possible user-visible retryable errors where PG queued).

### 3.4 Prove the largest legal transaction

Worst-case legal shapes already exceed a 500-write budget:

- **Trade-in**: 20 lines × 50 units (`app.ts:4295-4362`); with one unit per
  inventory row that is up to **1,000 inventory updates + 1,000 trade
  records**, plus creator-credit reversals and ledger.
- **Credit shop**: 400 qualifying creator units can generate **400
  royalties** on top of 400 inventory writes, ledger, and counters.

Stage 1 must count documents, serialized bytes, index impact, and retries
with maximal fixtures on **real Firestore** (not the emulator), including
every write — replay receipts and outbox rows included. Outcomes, in order
of preference: compact lot records preserving ownership/price/royalty
provenance so write count scales with lots, not units; or an explicitly
approved smaller public limit. Splitting an all-or-nothing basket into
independent commits changes the contract and needs Mark's sign-off, not an
implementation choice.

**Transaction-size reduction is its own workstream, valuable on either
backend.** Large transactions are expensive in Postgres too (lock hold
time, WAL, vacuum horizon, rollback cost) — but at Beech's current scale
(~10k queries/day, pool usually idle) that cost is not measurable money;
the fixed instance price dominates. The reason to shrink them is
worst-case correctness and contention, not current cost: in Firestore
every doc read/written bills, contention aborts multiply the whole write
set on retry, and the 10 MiB request limit is a hard wall a legal request
must never hit. Target shape: a small atomic core (balance + ledger +
receipt + summary/counter docs) with history/projection/fan-out moved to
idempotent jobs only where intermediate visibility is acceptable (§5).
Concretely, only four workflows need redesign; the rest are bounded and
small:

1. **Inventory lots** (root cause of trade-in size): consolidate grant rows
   by (item, unit price, royalty ref, purchase, expiry, source) on
   grant/merge/trade so write count scales with lots, not units. Internal
   change; provenance preserved. Benefits Postgres equally (fewer row
   locks/WAL). **Done on Postgres** (migration 56 + `inventoryLots.ts`):
   pull/reward/event and non-creator credit-shop grants upsert into one
   lot row per provenance tuple (partial unique index `inventory_lot`),
   existing duplicates backfilled with trade-in references repointed.
   Creator credit rows stay per-unit (royalty ref stamped explicitly),
   gift and store-purchase rows never fold, unique items untouched.
   Measured worst-case trade-in (20 lines × 50): 2,000 row writes
   unconsolidated → 40 as lots (`server/test/inventoryLots.test.ts`).
2. **Royalty aggregation** (implemented, migration 57): one royalty record
   per (creator, submission, purchase) with unit count, not per unit;
   reversal keyed by component (§5.2) — per-unit rounding preserved in the
   aggregate total, each unit's component is a deterministic function of
   its stamped unit value, so partial trade-in/gift reversal timing and
   amounts are unchanged. Historical per-unit rows are not folded (same
   buyer/submission/time does not prove same purchase); they read as
   units=1. History granularity is per purchase — one royalty row and one
   ledger entry; sales_count still counts units.
3. **Refund obligations**: aggregate by (beneficiary, component, source
   line) before applying (§5.2); saga overflow for the unbounded tail.
4. **Merge/delete/system-message**: inherently unbounded — sagas (§5),
   never one transaction on either backend.

Plus duration, not just size: external/file IO inside a transaction (push
send, item-review file read) holds locks far longer than row count costs;
moving it out (§5.3, outbox) matters more in Postgres than shaving rows.
Proposed budgets to validate in Stage 0/1 against measured distributions
(log rows-affected/duration per command in Postgres first): p99 ≤50 writes
per transaction, hard design ceiling 500, typical request ≤1 MiB;
exceptions route to sagas. Basket-limit reductions are a product change,
last resort only.

## 4. Firestore data model

Full per-table inventory + mapping: research-schema.md §3 (all 59 tables).
Appendix A below is the compact version. Conventions:

### 4.1 Conventions

- **IDs**: existing UUIDs verbatim (home beach id == owner user id is
  load-bearing). BIGSERIALs become `legacyId` fields + new doc IDs;
  append-log IDs are `<createdAtMs padded>_<uuid-or-legacyId>` so ID-ordered
  scans are chronological (preserves `(created_at,id)` keyset pagination).
  Untrusted components (provider_sub, transaction_id, endpoint, castle name,
  print_key) SHA-256-hashed into IDs, raw value kept as field. Short codes
  (beach/promo/day/item/pool/species/step) raw.
- **Timestamps stay epoch-ms numbers** (preserves comparisons, client
  payloads, TLA+ time model); TTL gets a separate Timestamp `expireAt`.
  Money stays integer cents. Explicit nulls for state-bearing fields
  (sand, expires_at, refunded_at, provider_order_id, reward_rank,
  pushed_at, read_at) — absent-vs-null is deliberate.
- **Server-only access**; security rules deny all client access (same trust
  model as today).
- **Hot-doc splitting**: `users/{id}` carries balance+debt (the money
  mutex). Dig/pull/edit-token/push-state/prefs live in `users/{id}/private/*`
  so heartbeats/digs/saves don't contend with buck movements under retry.
  Beach metadata doc never carries sand (shore lists must not fetch
  768 KiB/doc); sand is `beaches/{id}/sand/current`.
- **Owner-name denormalization is not bounded by the beach cap**: merged
  accounts can exceed the creation allowance (5+4=9 beaches verified;
  `accountMerge.ts:514-517` — nothing deleted, creation blocked until under
  allowance). Rename propagation therefore uses a versioned owner profile /
  resumable projection, not an assumed ≤8-doc batch.
- **Layout**: top-level collections where access is cross-owner/admin/
  worker (`users`, `beaches`, `purchases`, `merchOrders`, `notes`,
  `referrals`, `gifts`, `tradeIns`, `pushSubscriptions`, `systemMessages`,
  `items`, sentinel collections, `meta`); bounded subcollections elsewhere
  (`users/{id}/{inbox,inventory,checkpoints,favorites,starFirst,
  creditLedger,castleDesigns,…}`, `beaches/{id}/{neighbors,ratings,
  sections,events,pet,snack,pier,lease,…}`). Collection-group indexes
  wherever merge/delete/admin must find a user's docs across parents.

### 4.2 Uniqueness: sentinel docs & deterministic IDs

Firestore's only uniqueness is doc ID. Every one of the 18 unique
constraints + 7 unique indexes maps to a deterministic ID or a sentinel doc
created in the same tx as the entity (read sentinel first, so absence is in
the read set and a concurrent creator aborts/retries one side). Catalog
(Appendix B): purchases `{store}_{hash(txn)}` *is* the replay guard;
identities `{provider}_{hash(sub)}`; giftCardHashes, beachCodes,
neighborCodes, neighborSlots, checkpointSlots (auto/tide), referralRanks,
promoUseClaims, merchStripeSessions/PaymentIntents, printKeys,
submissionProductIds, webOrderProviderIds, steamTransIds,
systemMessageRequests; deterministic IDs for favorites/starFirst/ratings/
blocks/guideSteps/castleDesigns-by-name-hash/inbox-fold
`fold_{kind}_{beach}_{day}`/creditShopOrders-by-requestId/pushSubscriptions-
by-endpoint-hash/reports-by-hash/creatorRoyalties-by-purchaseRef-hash.
Sentinel transfer on rename/merge/re-id happens in the same tx/step;
reconciler compares each sentinel's **actual owner** (counts can match with
two owners swapped). Both royalty unique keys are preserved, including
non-null `store_purchase_id` (`migrations.ts:535-543`) — an ordinary index
cannot enforce it, so it gets its own sentinel; test two purchase refs
pointing at one store purchase, only one royalty commits. The
`uniqueItems/{itemId}` doc is authoritative for ownership: duplicate
inventory projections confer no rights.

Weakest replacement, flagged: **inventory one-live-unique-item** partial
unique index has no equivalent — correctness rests on every grant path
claiming `uniqueItems/{itemId}` in-tx + reconciler duplicate scan. Same
class: 65 CHECKs become data-layer validation + invariant scan (no DB
backstop). Highest-risk validations: credit/debt ≥0, quantity ≥0, gift-card
amount/status, promo bounds, ledger kind (14 values), inbox kind (12).

### 4.3 Referential integrity: cascades become jobs

~65 CASCADE + ~23 SET NULL have no Firestore equivalent; deleting a doc
does not delete subcollections. Delete-user/delete-beach become explicit
resumable multi-batch jobs (§5.4), tombstone-first, with orphan-sweep
reconciler. SET NULL relationships: scrub-on-delete for user-referencing
fields (erasure; dangling UUIDs in other users' docs are a leak),
dangle-tolerant reads as backstop. `promo_uses.code` NO ACTION → tx check
in admin delete + reconciler. Rename propagation: ownerName denormalized
onto ≤8 beach docs (bounded batch); actor/sender names *not* denormalized
(unbounded) — batch `getAll` at read (pages ≤30), preserving current-name/
null-after-delete join semantics.

### 4.4 Counters & aggregates

Tx-maintained counters (same tx as the fact, + nightly reconciler because
there's no FK/CHECK backstop): `users.{beachCount,checkpointNamedCount,
checkpointBytesUsed,castleDesignCount,unreadInboxCount}`,
`beaches.{stars,recentStars,velocity,ratingCount,ratingSum,copies,
sections[],hasPier,pierShown,stretchEndEligible,ownerName,searchTokens}`,
`items/{id}.voteCount`, bagTotals map, digCounts map, `meta/locationCounts`,
`meta/stats`, `meta/steamOrderSeq` (Steam orderid counter doc; rare,
low contention). Every counter doc enumerates its writers; each writer
maintains it in-tx; reconciler recomputes from source docs (also the
shadow-diff oracle).

### 4.5 Blobs

- **Sand (beach + checkpoints, ≤768 KiB)**: default **keep in Firestore**
  in `sand/current` subdoc — same-tx write with metadata preserves
  sand↔version↔epoch↔items atomicity that GCS would lose. Gate: prove
  worst-case doc (sand + items map + overhead) <900 KiB and 2-sand restore
  tx well under 10 MiB from prod data (§13-U1); if it fails, GCS
  content-addressed objects + pointer/hash/version in doc, orphan sweep.
- **Submission assets (≤2 MiB) exceed the 1 MiB doc limit → Cloud Storage**
  mandatory. Preview/replacement likewise. Write object first, then doc
  referencing path+size+hash; orphan sweep for abandoned uploads.
- **Merch designs → GCS** `merch-designs/{printKey}` (content-addressed,
  immutable; print fetch already immutable-cached), sentinel `printKeys/…`
  makes fetch one point-get + GCS read.
- All 10 JSONB columns → map fields (whole-read/write verified; one
  exception: inbox `payload->>'text'` → denorm `text` field).
- **Legacy numeric refs** (`credit_ledger.ref='purchase:<id>'` + 8 others):
  rewrite to doc IDs during migration (preferred; ledger rewrite audited —
  it's the money explanation) vs permanent legacy-ID sentinel layer
  (§14-D9).

### 4.6 Query redesigns

~40 composite indexes enumerated in research-schema.md §5 / Appendix C —
generated from the data-layer query inventory, not hand-maintained; a
missing composite fails at runtime, so emulator contract tests must exercise
every query shape. Redesigns with no equivalent:

1. **Leaderboard velocity** `SUM(POWER(0.5,…))` decay → **event-driven,
   no periodic rebuild**. Between events every eligible score decays by the
   same factor, so relative order is unchanged: maintain the score on star
   changes and seven-day expirations, preserve original star time on
   re-star, apply decay at display time. (A five-minute rebuild reading
   100 qualifying stars would add 28,800 reads/day before writing scores —
   rejected.) Expiry events are bounded queries for stars crossing the
   7-day window. `beach.stars` counter stays exact; recent-count maintained
   on the same events.
2. **Shore walk/stretch ends**: NOT EXISTS + keyset → denorm
   `stretchEndEligible` maintained in link/unlink/save txs; walk is
   point-gets via denorm neighbor IDs; NODE subqueries become beach-doc
   fields.
3. **Substring search** ILIKE → trigram `searchTokens` + array-contains +
   app verify over bounded candidates; <3 chars prefix fallback. Exact
   parity needs Algolia/Typesense (§14-D7). Admin trade-in free-text search
   loses its form (query by userId/itemId + date instead). Visibility/
   block filtering happens **before** pagination (§2.7).
4. **GROUP BYs** → counters (§4.4), aggregation queries where indexed
   (admin frequency), daily rollup docs, or bounded app-side aggregation
   (away-events 30d scan, guide-step count).
5. **Joins** → denorm bounded fields or `getAll`. Ledger history denorms
   label fields at write time (productId, tradedQty, counterparty snapshot,
   promoCode) killing all three ledger joins — name snapshot vs
   current-name is a behavior change (§14-D10).
6. **Push tick scan** → collection-group `inbox(pushedAt==null, kind in
   pushable)`, distinct userIds in app, per-user claim tx rechecks.
7. **Random beach** ORDER BY random() → `randomKey` field + range query
   with wrap; slight bias flagged.
8. **Rate-limit windows** → indexed range count-aggregation or bounded scan.

### 4.7 TTL

Only: sessions, adminSessions, accountLinkCodes, itemSubmissionSessions,
beach events (30d). Explicitly **no TTL**: edit_sessions (fencing — never
expires by design), sim_lease (logical expiry), gift_cards/inventory/promo
expiry (business state/history), inbox (keep-500 count rule → trim job),
notes/ledger/audit (never pruned). Code still filters expired on read;
TTL is cleanup. Inbox prune (read+180d / newest 500) = scheduled per-user
trim job + keep prune-on-read as belt-and-braces.


## 5. Flow-by-flow atomicity

Full analysis per flow: research-transactions-tla.md §4. Verdicts:

| Flow | Verdict | Key mechanism |
|---|---|---|
| Money core (balance/debt/ledger) | keeps w/ redesign | deterministic ledger IDs (new load-bearing; ledger has no idempotency key today) |
| Native store purchase | keeps | purchase sentinel = replay guard; tombstone point-get; verify outside tx |
| Web order settle/cancel | keeps w/ redesign | status CAS; promo-invalid-but-pack-grants outcome explicit; ABORTED → retryable webhook status |
| Steam finalize/refund sync | keeps w/ redesign | finalize intent doc; refund-sync watermark becomes durable job state |
| Promo claim | keeps w/ redesign | alias-aware once-per-player sentinel; hot-doc retry policy; hard cap stays exact (no sharding) |
| Gift card redeem | keeps | sentinel → card → status check → balance+ledger, one tx |
| Credit shop + royalties | keeps w/ redesign | request-ID receipt bound to payload digest; both royalty unique keys; worst case §3.4 |
| Trade-in | keeps w/ redesign | inventory summary/bagTotals doc; denorm purchaseId; worst case 2,000 writes (§3.4) |
| Referral + guide settle | keeps | rank counter doc replaces 23505-retry; sentinel backstop |
| Push claim/send | **weaker** | §5.3 — guarantee decision required; not broken today |
| Leases, beach save/copy/restore, checkpoints, sections, piers | keeps w/ redesign | summary/counter docs; sand subdoc or blob pointer; lease redundancy proven in model |
| Neighbor link/unlink | keeps | ≤8-doc tx: both neighbor docs + slots + denorms + stretch flags |
| Merch checkout/worker | keeps w/ redesign | already saga-shaped; intent-first checkout; outbox Printful |
| Account merge | **saga** | §5.1 — highest risk |
| Refund/clawback fan-out | fast path + **saga overflow** | §5.2 — second-highest |
| Auth identity/account creation | keeps w/ redesign | atomic create-or-resolve; fixes latent concurrent-sign-in race (§14-D11) |
| Beach/account deletion | **saga** | §5.4 explicit cascade jobs + orphan sweep |
| System messages | **saga** | day doc + request sentinel; batched deterministic inbox docs |
| Pets/snacks/wild progress | keeps w/ redesign | pet doc ID = beach ID (structural one-pet); SKIP LOCKED → candidate-read retry |
| Pulls/dig/unique items | keeps w/ redesign | draw as input (attempt key); unique doc in grant tx; stranded-unique protocol deleted |
| Inbox fold/star/rating/visit/gift/block/prefs/vote/submission | keeps (mostly) | fold deterministic ID; vote serialization decision (§14-D12); submission blob to GCS |

Cross-cutting hazard above all flows: **callback purity**. Mitigations:
interface rules (§3.1), dev-mode double-run assertion in tests, contention-
injecting harness (force abort on first attempt for every flow), TLA+
naive-port counterexamples (§6).

### 5.1 Account merge saga (cannot keep atomicity)

Today: one tx, ~42 tables, 788 lines, all-or-nothing. Firestore: unbounded
docs + 10 MiB request + cross-collection discovery queries. Design:

- **Merge job doc**, deterministic ID from link-code hash. States:
  `planned → frozen → home-beach-reidentified → beaches-moved →
  inventory-folded → money-moved → social-deduped → referrals-reranked →
  inbox-folded → identities-moved → absorbed-deleted → done`
  (+ `blocked`/`needs-confirm`/`failed-retryable`). Plan computed + stored
  at `planned`, revalidated at freeze; preview/blocked semantics preserved
  before freeze.
- **Freeze first**: both user docs fenced (`mergeState`) in one small tx
  that consumes the link code exactly once (consumption moves from
  end-of-merge to freeze — modeled semantic change). Fencing covers
  **incoming** writes too — gifts, ratings, webhooks, workers — by checking
  account state in every participating transaction, not just the two
  accounts' own writes. A **session generation** bump invalidates all
  absorbed sessions without deleting them inside the freeze transaction.
  Recommendation: fence **both** accounts (read-only survivor,
  product-visible "merging…" state, bounded completion SLO); merges are
  rare and user-initiated (§14-D4). Merged beach count can exceed the
  creation allowance (§4.1) — no step may assume ≤8 beaches.
- **Each step idempotent, cursor-based**: deterministic destination IDs,
  source tombstones/aliases, progress cursor on job doc; crash-resume is
  no-op for completed batches. Dedupe/fold steps (favorites, castle names,
  inbox folds, promo claims, ratings, votes, copies, referral rerank) get
  dedicated steps with survivor-wins rules copied from today's plan.
  Promo: both uses survive merge (alias sentinels), as today.
- **Money move is one bounded atomic tx** (both user docs + deterministic
  `merge:{mergeId}:credit` ledger doc + absorbed zeroed/fenced) even though
  the merge is not.
- **Identity alias from freeze**: sign-in during merge resolves
  absorbed → survivor, never duplicate account, never half-merged account.
  Home-beach code sentinel + beach-ID alias: share links resolve at every
  intermediate state, never neither.
- **No rollback after money/identity move.** Forward recovery + admin repair
  tooling (inspect job, resume step, force-complete with audit).

### 5.2 Refund/clawback: bounded fast path + saga overflow

Fan-out (inventory expiry, royalty reversal, buyer clawback, trade-in
clawbacks grouped by user, promo clawbacks) is unbounded in principle, no
explicit cap today. Two-tier: if measured fan-out (§13-U1) fits the tx
budget with margin, one tx exactly as today (likely ~all real refunds);
else deterministic refund job `tombstoned → purchase-marked →
inventory-expired → royalty-reversed → buyer-clawed → tradein-clawbacks →
promo-clawbacks → done`, with clawback markers keyed by **(refund,
beneficiary, component, source line)** — one buyer can owe both pack and
promo reversals for the same purchase, and a single per-user marker could
suppress the second debit — or an immutable obligation list aggregated
before applying. Marker + deterministic ledger ID land in the same tx as
that user's balance update (exactly-once per component). Every gift,
trade-in, and spend that could use pending value must check the relevant
hold/tombstone; a UI warning leaves it spendable. Tests: duplicate
delivery, refund before purchase, gifted item traded during refund, merge
racing clawback.
Tombstone-first ordering preserved at every saga state. Intermediate
visibility (refunded before clawed) must be tolerated or masked by job
status (§14-D5). Saga path must exist even if rarely exercised: unbounded +
hard request limit = a refund that can never complete.

### 5.3 Push: guarantee must be restated

Today the send happens under lock — push_state, inbox rows, and
subscription rows (`FOR NO KEY UPDATE`, `push.ts:390-398`) — so block/mute/
unsubscribe during send cannot leak (Push.tla `NeverBlocked`/`NeverMuted`/
`NotAfterGone`; unsubscribe DELETE conflicts with the subscription lock and
waits, `app.ts:5081`). An earlier draft claimed unsubscribe bypasses the
lock; that was wrong. Firestore tx callbacks may re-run — a send inside
can double-send; an external provider cannot join a tx. Redesign (only if
the port proceeds past Stage 1; ship + soak on Postgres first): claim tx
writes `claimId + claimed_at`, marks inbox rows; **recheck eligibility
immediately before dispatch**; send outside any tx via outbox worker;
complete tx rechecks claim currency. Cleanup binds to the **exact
subscription generation** — a stale 410 must never remove a newly rebound
endpoint. Distinguish provider submission from eventual device delivery,
and specify loss vs retry after ambiguous provider success. Decision
(§14-D1): accept weaker invariant (in-flight submission may complete after
block/mute returns) vs lease-fence block/mute behind dispatch (residual
window modeled honestly either way).

### 5.4 Deletion & system-message sagas

Delete user/beach: tombstone first (block sign-in/writes, reads fail
closed), then fan-out batches (subcollections, sentinels, counters
decremented — beach.stars, voteCount; neighbor slots cleared on *other*
beaches; SET-NULL scrubs; GCS objects; unique_items owner=null), user doc
last, orphan sweep after. Apple revoke = outbox job, "failure logged,
deletion proceeds" as explicit policy. Note-suspension hide sweep: bounded
fast path + job overflow; mask-by-suspension-at-read vs eventual sweep
modeled. System messages: acceptance exactly-once (day doc + request
sentinel), delivery = batched fan-out with deterministic inbox IDs
`system_{day}` per user (idempotent retry), push eligibility keyed to
inbox-doc existence; lazy materialization documented as escape hatch if
user count grows.

## 6. TLA+ rebuild

Existing 19 models (BeachCopy, BeachEditing, Checkpoints, Claw, DigFinds,
InlandSections, Invites, MerchOrders, Neighbors, NoteSuspension, Pets,
Piers, PromoBucks, Push, SandBucks, Sandcastles, ShopOrders, Snacks,
SystemMessages): keep domain invariants; split each `Fixed=TRUE` atomic
action into **ReadSet → Decide → Commit** with abort/retry interleavings;
`Fixed=FALSE` becomes the naive port (check-then-write without read-set
coverage, random IDs in callback, external effect inside callback) whose
counterexample is the regression test for the porting rules. Specifics per
model: research-transactions-tla.md §7.2 (e.g. ShopOrders gains
lost-commit + webhook redelivery; Claw/DigFinds stranded-unique becomes
structural; Invites rank counter replaces retry; Push restated per §5.3;
SystemMessages `OneRowEach` → `OneRowEachEventually + NoDuplicateRow`).

New models:

- **`FirestoreTx.tla`** (shared primitive layer): docs+versions, tx states,
  read/write sets, attempts, commit-time ordering; Begin/Read/Decide/
  Commit/AbortRetry/AbortFinal/LoseCommitResponse. Invariants:
  Serializable, NoPartialWrites, RetryHasNoEffects, ReadsBeforeWrites.
  Optimistic + pessimistic config variants (pessimistic: lock acquisition
  in read order, deadlock ⇒ abort one). Every domain model states its read
  set — that becomes the reviewed artifact.
- **`SentinelUniqueness.tla`**: OneOwner, DependentImpliesSentinel,
  LoserGetsDomainOutcome. Instantiated by purchase/gift-card/identity/
  product-link/credit-shop.
- **`OutboxDelivery.tla`**: lease/fencing/provider-ambiguity;
  AtMostOnceEffect (or AtLeastOnceWithDedupeKey, per-domain parameter),
  NoEffectWithoutDomainCommit, ZombieCannotComplete, EventuallyDone.
  Instantiated by push/Printful/Steam/Apple-revoke.
- **`AccountMergeSaga.tla`**: MoneyConserved at every state,
  CodeConsumedOnce, IdentityResolves, HomeCodeResolves,
  NoWriteToFrozenAbsorbed, EventuallyDone, NoRollbackAfterMoney.
- **`RefundSaga.tla`**: TombstoneWins, ExactlyOnceClawbackPerUser,
  ValueConserved, RefundEventuallyComplete. Fast path = degenerate schedule.
- **`ShadowDivergence.tla`**: ShadowNeverAffectsPrimary,
  ShadowSuppressesExternalEffects (structural), DivergenceDetected,
  RetryConverges. Defines "compare" = canonical domain outcome, not raw docs.
- **`MigrationIdempotency.tla`**: RerunIsNoOp, NoResurrection, SumsMatch,
  CursorMonotone.
- Smaller, closing money gaps: `GiftCard`, `CreditShop`, `IdentityAttach`,
  `AdminMoney` (admin request-ID idempotency + audit atomicity). Vote/
  submission-review: model only if semantics decision changes behavior,
  else documented reviewed-no-model per CLAUDE.md exception.

Mechanics: tiny bounds as today (attempts ≤3, batch 1–2, actors 2–3,
symmetry where interchangeable); each new model ships `.cfg` (naive,
expected counterexample per invariant) + `Fixed.cfg` (must pass);
`check.sh` gains new models in both modes; **CI adds `--bugs` at least for
new/changed models** (today CI runs Fixed only). Counterexample replay +
reference TS harness (`docs/STATE_MACHINES.md`) learn abort/retry and
saga-step actions so traces replay against Firestore as they replay
against PGlite today — including pauses **after reads, before commit, and
after commit before acknowledgment** (a pause only before a command misses
those races), crash/resume, and liveness checks with explicit fairness
assumptions. **Gate: replay, migration, and effect models land before the
mechanisms they govern** (§12 Stage 2); existing domain models stay as
reference behavior until their area is ported. The soak clock starts only
when the tested paths and their dependencies exist.

## 7. Parallel running & shadow mode

### 7.1 Write-shadow by command replay (not dual-write)

Synchronous dual-write is rejected: doubles write latency, couples Postgres
availability to Firestore, forces fail-the-player-or-diverge-silently on
Firestore error. Volume is tiny, so async replay affords **100% of writes**
— but only if shadow and source represent **the same history**. A naive
outbox sequence does not: sequence values are allocated before commit, so
transaction A can reserve 41 and stall while B commits 42; a snapshot
recording watermark 42 then permanently skips A when it commits. A
multi-user gift or merge also belongs to more than one per-aggregate queue,
and a fresh Postgres read after command A can already contain B.

Design:

- **One ordered stream.** For this workload, a transactional counter locked
  by every participating command (first lock in the global order, §3.1)
  assigns commit-order sequence numbers and serializes mutations; measure
  the added contention in Stage 1/3. The alternative is a proven
  commit-ordered change stream (logical decoding). A sequence or sampled
  WAL position alone is insufficient.
- **Snapshot boundary** established by a short writer pause + drain:
  backfill (§8) seeds shadow from the frozen snapshot, replay applies only
  commands after the boundary, in stream order.
- **Record inside the primary transaction**: command name + version,
  canonical inputs, expected result, effect digest, and relevant post-state
  digest. Target mutation and **receipt apply atomically** in Firestore;
  multi-step jobs persist receipt + progress per batch. Replay **stops at
  a missing or failed predecessor** — never skips ahead.
- **Compare only at matching versions.** Read-shadow results are compared
  only when source and target are at the same stream version; stale,
  skipped, and incomparable reads are counted separately, never silently
  dropped or counted as matches.
- **No double side effects**: effects returned, not executed (§2.5); shadow
  executor records + compares `Effect[]`. No Stripe/Printful/push/Apple/
  Steam calls; inbound webhooks execute once on primary, their commands
  replay. Ticks never run against shadow; candidate-selection queries are
  read-shadowed. **Shadow workers hold no provider credentials** and have
  restricted database/bucket access; shadow effect jobs are marked
  non-dispatchable permanently (§9). Secrets: token/gift-code *hashes*
  replay fine; Apple refresh tokens are redacted from the journal and
  allowlisted in comparison — which is exactly why the shadow can never be
  promoted to authoritative (§9). Shadow DB is prod data with prod IAM —
  separate database in beech-prod, **not** staging project (§14-D13).
- **Acceptance tests** (§10): force the 41/42 interleaving, a two-user
  gift, worker death after target commit, source deletion during restart.
  Require one applied effect per command, no resurrected rows, and
  detection of a deliberately omitted update.

**Mechanism landed dark** (`server/src/store/shadow.ts`, migration 62,
`SHADOW_STREAM` defaults off; the bounded first participating set —
gift/trade-in/credit-shop buy/star/visit — is wired at its app.ts
call sites and journals only when the flag is explicitly on):
transactional counter locked first by participating commands
(commit-order seq, abort consumes none), journal row in the primary
transaction (canonical redacted inputs + result/effect/post-state
digests), snapshot boundary = counter-lock drain + writer pause,
applier with mutation + receipt (`shadowReceipts/{paddedSeq}`) +
progress (`shadowMeta/stream`) in one target transaction, stop at
missing/failed predecessor, version-matched compare with
stale/skipped/incomparable counters. Acceptance tests in
`server/test/shadowStream.test.ts` (41/42 incl. a real-Postgres
two-connection variant in CI, two-user gift, worker death, source
deletion, omitted update). Writer-participation coverage is inventoried
in `server/src/store/shadowCoverage.ts` (all 262 commands classified:
5 participating / 122 read-only / 135 gap writers with reasons,
asserted complete in `server/test/shadowWiring.test.ts`) and the
dispatch table in `server/src/store/shadowDispatch.ts` (one entry per
participating command; gift/trade/buy/visit Firestore forms still wait
on inventory lots, so replay stops at their first row until those
land). Buy journals its priced claim args (grant + royalty refs) via
an `argsOf` extractor; definite noes throw and roll back unjournaled.
Synthetic counter contention: 20 concurrent participating commands
serialize with contiguous seqs in ~68ms on PGlite (~3.4ms/command,
single-connection floor; CI runs the same test on real Postgres) —
far above the ~300–600 tuple writes/day production volume, but
same-region staging measurement is still owed before enablement.
Enablement still requires every writer participating (gap list empty),
Firestore dispatch forms, shadow worker credentials/IAM, and the
§7.4 soak — none of that is claimed here, and there is no production
enablement.

### 7.2 Read-shadow

ReadModels + point reads (`sessionUser`, `balance`, `loadSand` metadata):
sampled requests execute the Firestore read too, compare canonical results
**at matching stream versions** (§7.1), serve the Postgres result.
1% → 10% → 50%, deterministic by `hash(userId|route)`. **Production reads
stay on Postgres during the initial soak**; read-model serving flips, if
any, come only after Stage 4 evidence (§12) and never for privacy-
authoritative reads (§2.7).

### 7.3 Divergence detection

Per command compare: (a) result value, (b) effect digest, (c) post-state
digest recorded inside the primary transaction (§7.1) against the target's
post-state. Counts are reported **by command and outcome**; rare flows are
exercised synthetically when live traffic is absent — a soak with zero
merges proves nothing about merge.
Canonicalization: sorted keys; bigint-string → number; blobs →
`{len, sha256}`; surrogate IDs mapped by natural key or excluded with
count+order compared; timestamps equal by construction; floats rounded as
API does; arrays sorted by natural key unless order is contractual.
Allowlist file with per-field expiry dates — entry without expiry fails CI.
Nightly + on-demand reconciliation: per-aggregate counts, balance+ledger
sums per user, star/vote counters, order status histograms, sentinel vs
unique-column cross-check. Zero-diff is the flip gate.

Kill switches (env, parsed + logged at startup like existing `*_config`):
`DATA_SHADOW=off|read|write|both`, `DATA_SHADOW_READ_PCT=n`,
`DATA_ROUTE_<READMODEL>=pg|shadow|firestore`, `DATA_BACKEND=postgres|firestore`.
Flip = new revision; emergency off = traffic-shift to previous revision.
Polled config doc (30 s) only if faster kill is required — not v1.

Metrics (`logEvent` JSON → Cloud Logging, low-cardinality labels, never
ids/SQL/params): `shadow_command{command,cluster,outcome,duration_ms}`,
`shadow_divergence{command,fields:[paths],severity}` (money = ERROR),
`shadow_summary` per minute beside `db_summary` (counts, divergence rate,
outbox lag, replay retries, Firestore units), `shadow_read{route,outcome}`.
Alerts: any money divergence, outbox lag >5 min, replay error rate.

### 7.4 Soak gates (proposed; §14-D14)

- Write-shadow: ≥2 weeks zero unexplained divergence before cutover;
  money flows ≥4 weeks including staging drills (refund, promo exhaustion,
  merge, merch end-to-end with Printful drafts). Clock starts only when
  the tested paths and dependencies exist (§6).
- Zero missing commands, zero unexplained money or privacy mismatches,
  injected divergence detected, stale/skipped/incomparable reads accounted.
- Reconciliation zero-diff on 3 consecutive nightly runs + 3 staging
  rehearsals (§8.3) green, including a **timed rollback or forward-
  recovery drill** (§9).
- Contention drills on real Firestore (staging): hot promo, same-user
  balance hammer, neighbor-link race; abort rate/latency recorded for both
  concurrency modes (§14-D2).


## 8. Repeatable migration tool

### 8.1 Migrator: full copy as the primitive

One CLI (`scripts/migrate-to-firestore.ts`), run N times against any target
DB ID, safe to re-run. At ~110 MB a copy is minutes — optimize for
rehearsability and reconciliation, not CDC machinery.

- **Deterministic doc IDs** from PKs/natural keys (§4.1): same source row →
  same doc path → re-runs overwrite in place (BulkWriter `set` upserts;
  BulkWriter is the right primitive — parallel, ramp-aware, per-doc retry).
- **Per-table mapper registry**: table → collection path, field transforms,
  BYTEA → content-addressed GCS (re-runs dedupe) or sand subdoc, sentinel
  docs, counters, denorms, legacy-ref rewrites. Registry is the single
  source reconciliation also reads.
- **Consistent snapshot**: one PG `REPEATABLE READ` transaction or,
  preferably, a restored backup/clone — a **pinned, immutable source
  image**. Record snapshot identity + per-table counts in
  `_migration_runs/{runId}` + JSON manifest in GCS (redacted, §2.7).
- **Checkpoint/resume**: a lost REPEATABLE READ connection loses its
  snapshot; a saved primary-key cursor cannot restore it. Resume only from
  the pinned immutable image, or **restart the whole copy into a clean
  target**. Finished run re-run is a no-op verify
  (`MigrationIdempotency.tla` contract). Flags (implemented):
  `--dry-run` (counts+hash only), `--write` / `--verify` with explicit
  `--project=beech-staging --database=<named-db>`, `--tables=a,b`,
  `--wipe-first` / `--force-restart` (staging only, project allowlist
  guard; `beech-prod` and `(default)` refused structurally).
- **Run fencing**: each run holds a lease/fencing token; a stale worker or
  partial table run must never sweep another run's documents. Deletes:
  fresh named DB per rehearsal makes deletes moot; re-run into same DB
  sweeps only IDs owned by that run's manifest (recursive delete incl.
  subcollections; deletes $0.01/100k — trivial). Orphan sweeps respect
  backups and immutable blob versions (§9).
- Money-in-flight at cutover: purchases/refunds/merges in non-terminal
  states migrate as job docs in the corresponding saga state, not
  half-applied rows.

### 8.2 Incremental delta, ranked

1. **Maintenance-window final copy (primary)**: §9. No CDC at all.
2. **Outbox catch-up**: the §7.1 command stream can shrink the frozen
   window, but a **redacted shadow cannot become authoritative through
   catch-up alone** (Apple refresh tokens omitted from replay can be
   missing/stale; dormant shadow effect jobs could send twice). Catch-up
   therefore feeds a separately built production target, never promotes
   the shadow (§9).
3. Watermark polling: not viable alone (§1.3). Supplement only.
4. Datastream/logical replication → custom applier: correct but heavy
   (instance flag + restart, publication/slot, private connectivity).
   Rejected unless window *and* outbox are both ruled out.
5. Synchronous dual-write: rejected (§7.1).

### 8.3 Reconciliation (every run, automated) & staging rehearsals

Money reconciliation is **per-account and component-wise**, never a single
sum. A valid state can have a 300¢ balance with 600¢ of signed ledger
entries: merge moves the absorbed ledger history *and* adds a merge entry
(`accountMerge.ts:652-665`), and debt movements don't always produce ledger
rows (`bucksDb.ts:12-49`) — so balance-vs-ledger-sum equality is false in
production-shaped data and must not be a gate. Instead:

- Compare source and target **credit, debt, individual ledger entries, and
  references independently per account**. Preserve pre-existing
  discrepancies for investigation; do not "fix" them during migration.
  Validate new operations by expected credit/debt deltas.
- Per-collection doc count vs per-table row count (exact); canonical
  per-doc hash → per-collection rollup, mismatches by ID (capped, redacted
  sample).
- **Promo usage survives deletion**: deleting a user cascades away their
  `promo_uses` row while `promo_codes.uses` correctly stays incremented
  (promo stays exhausted). Compare the source **lifetime counter** and the
  **surviving use records** as two independent facts; never rebuild the
  counter from surviving rows — that would reopen an exhausted promo.
- Uniqueness: each sentinel's **actual owner** equals the source owner
  (counts can match with owners swapped); every reference target resolves
  to the same entity. Referential orphan scan per FK-turned-reference
  (sampled in shadow, full in rehearsal). Blobs: GCS count/bytes/sha256 vs
  BYTEA, including object generations.
- **Independent verifier**: reconciliation reads source and target through
  code paths independent of the mapper registry, so a mapper bug cannot
  certify its own output.
- Report artifact per run (manifest JSON + human summary in GCS, redacted),
  linked from the PR — decisions/claims on GitHub per repo rules.
- **Rehearsal loop = one command**: create fresh named DB in beech-staging
  (delete protection off; named DBs bill from first op — cents at staging
  volume) → apply indexes/TTL from Terraform → migrate → reconcile → e2e
  against staging Cloud Run with `DATA_BACKEND=firestore` → report →
  optionally delete DB. Seed: anonymized synthetic fixtures for mechanics
  and shape; prod snapshot only under the §14-D13 boundary. Plugs into the
  existing staging-first promotion gate: during migration staging e2e runs
  Firestore while prod runs Postgres; env backend must be part of the
  e2e-verified config with an explicit backend-parity check in the gate.
  Measure the **whole** procedure — validation, restart, queue drain,
  restoring Firestore into a new database, reapplying TTL, restoring
  matching object generations — against a recorded maximum outage and
  abort deadline (§9).

## 9. Cutover & rollback

Single write cutover (rationale §0.2), to a **separately built production
target via a final frozen copy** if measured downtime allows it — preferred
over promoting the shadow or catching it up (§8.2). Runbook skeleton:

1. **Pre**: Stage 4 gates green (§12); PITR + backup schedule on prod
   Firestore; managed export of target DB; PG backup taken + verified;
   maintenance page ready; **maximum outage and abort deadline recorded**;
   concurrency mode (§14-D2) and edition (§14-D3) decided. Verify required
   secret fields (e.g. Apple refresh tokens) in a restricted process
   without logging values. Classify pending, completed, and ambiguous
   provider work explicitly; shadow jobs are never dispatchable.
2. **Writer fence**: maintenance covers game **and** admin revisions,
   scheduled jobs, the optional Steam timer (`server.ts:145-173`),
   webhooks, and routes that look read-only but write — beach loads advance
   the simulation (`app.ts:988-1004`), inbox reads delete rows
   (`app.ts:4922-4933`), merch order GET can mark payment complete
   (`merch.ts:317-327`). Enforce a shared writer fence, drain transactions,
   then **verify the source stays unchanged** before copying. For each
   provider, durably capture verified events before acknowledgment or use a
   documented retry response; reconcile pending orders before resuming
   fulfillment.
3. **Final frozen copy** into the production target; reconcile (§8.3) —
   all gates exact. Abort by deadline if not.
4. **Flip**: Cloud Run revision with `DATA_BACKEND=firestore`; smoke with
   isolated fixtures only (health, login, beach load/save) — **no live
   payment or push tests before the boundary below**.
5. **Reopen**: unpause ticks (Firestore-backed); watch error/divergence/
   latency alerts; Postgres stays running, fenced read-only.

Rollback boundary, defined exactly:

| Point in rollout | Permitted recovery |
|---|---|
| Before the first authoritative Firestore mutation or external effect | Discard isolated smoke fixtures, route both services back to PostgreSQL, release queued events exactly once. |
| After that boundary | **Default: forward recovery.** A rollback window (e.g. seven days) is promised only after a rehearsal proves reverse application of receipts, aliases, jobs, secrets, blobs, and effect status: fence Firestore, drain reverse replay, reconcile, reopen PostgreSQL, with only the reverse applier holding write access during that window. |

Keep immutable blob versions through the longest supported restore point;
orphan sweeps respect backups. Decommission (separate reviewed PRs, ≥30d
soak + restore test): final PG dump to GCS (keep 30–90d), flip deletion
protection, remove instances/users/password secret/IAM, drop
`--add-cloudsql-instances` + DB env from deploy workflows, delete SQL
alerts. Deleting Cloud SQL does not delete the Secret Manager line —
separate cleanup.

## 10. Test strategy

- **Parameterize, don't fork**: `openTestStore()` with
  `TEST_STORE=pg|pglite|firestore`; same 69 server files against each
  backend. Firestore via official emulator, one namespace per Vitest worker
  (mirrors PG schema-per-worker), wiped between files. CI server job matrix
  gains emulator leg: non-blocking initially, blocking per area as its
  Firestore impl lands. Keep real-PG CI job until decommission (PGlite is
  single-connection; true lock contention only tests there today).
- **Direct-SQL tests are the blocker** (~392 mentions): test-only
  seeding/assertion helpers on the store (`store.test.seedUser…`, snapshot
  readers), migrated aggregate-by-aggregate with the code. Migrations tests
  stay PG-only forever.
- **Contract tests per interface method**: one suite per command run against
  PG impl, Firestore impl, and shadow pair, asserting result + post-state +
  effects — the executable spec of §3 and fixture source for shadow
  canonicalization. **The emulator does not enforce composite indexes**, so
  every query shape also runs on a **fresh indexed staging database**;
  emulator green is not index proof.
- **Concurrency tests**: existing Promise.all races (gift redeem, credit
  purchase, pulls, gifts, referrals, checkpoints, webhook double-delivery)
  on emulator + **contention-injecting harness** (force first-attempt abort
  per flow) + staging real-Firestore drills (emulator contention behavior
  differs from prod). Determinism tests: dev-mode double-run of `transact`
  callbacks; command replay from recorded outbox fixtures.
- **State-machine harness**: SQL gate re-expressed at store-command
  boundaries (`pauseBeforeCommand(name)`) — cleaner and backend-neutral;
  TLC counterexample replay against emulator (§6).
- **Migration/shadow fixtures**: golden PG snapshot → backfill →
  reconciliation zero-diff; replay-twice idempotency; kill-worker-mid-replay
  resume; divergence injection (mutate shadow, expect detection + alert
  shape). Shadow acceptance (§7.1): 41/42 interleaving, two-user gift,
  worker death after target commit, source deletion during restart,
  deliberately omitted update detected. Worst-case transaction fixtures
  (§3.4) and refund/merge/promo-deletion cases (§5, §8.3) are named tests,
  not soak hopes. Locking behavior verified with concurrent Postgres
  connections (PGlite is single-connection) and Firestore behavior on a
  real staging database.
- **CI ratchets**: raw-SQL site count outside `store/pg/` only falls;
  shadow allowlist entries require expiry; TLA+ Fixed all + `--bugs` for
  new/changed models.

## 11. Infra delta

**Add** (Terraform `infra/` + `infra/staging/`): `firestore.googleapis.com`;
`google_firestore_database` (Standard, us-central1, FIRESTORE_NATIVE,
delete protection on in prod/off staging, PITR prod); `google_firestore_index`
×~40 + `google_firestore_field` (TTL + index exemptions for large/TTL/
sequential fields); `google_firestore_backup_schedule` daily 14d + weekly
14w (prod); GCS buckets `beech-prod-blobs` (versioning, uniform access,
orphan lifecycle) + `beech-prod-firestore-exports` (+ staging equivalents);
budget alert (Firestore has no spend cap). Blob serving (signed URLs vs
Run proxy) is a new design surface — no app bucket exists today (§13-U7).

**IAM**: runtime `beech-run` += `roles/datastore.user`, storage object
access scoped to blob bucket; keep `cloudsql.client` + DB-password secret
during parallel run. New `beech-migrator` SA (or Mark via ADC for
rehearsals): read-only PG user (create one; never reuse app user) via Cloud
SQL connector, `datastore.user` + `datastore.importExportAdmin` on target,
storage admin on export/blob buckets. No SA keys (WIF/ADC, matching today).
Deployer gets no new roles if indexes/TTL/DB are Terraform-applied.
No new Secret Manager secrets for Firestore (IAM/ADC); DB-password secret
eventually removed.

**Deploy workflows**: parallel phase *adds* `DATA_BACKEND`, `DATA_SHADOW*`,
`FIRESTORE_DATABASE_ID`, `BLOB_BUCKET` env, keeps Cloud SQL wiring;
post-cutover drops `--add-cloudsql-instances` + DB env/secret. Staging-first
promotion unchanged in shape; backend-parity check added to gate (§8.3).

**Monitoring** (`infra/monitoring.tf`): replace `sql_cpu`/`sql_connections`
alerts + tiles; keep `db_errors`/`db_slow_queries` log-event names from the
new data layer so dashboards survive (runbook text updated: no pool state;
operation + doc-path-shape labels, never IDs); add Firestore usage vs
free-tier/budget alerts, `shadow_diff` rate, outbox lag, migrator/reconcile
failure, backup-schedule failure, TTL-delete sanity. Uptime/latency/5xx/
push alerts unchanged. Tick cost is budgeted per query including empty queries (§1.2): query
only due work, and count every poll query in the §15 estimate. Leaderboard
maintenance is event-driven (§4.6), adding no periodic rebuild reads.

## 12. Evidence gates (replaces a flat PR sequence)

An earlier draft started production replay before the write handlers
existed and scheduled migration/shadow models after the mechanisms they
govern. Instead: stages with exit evidence. PRs inside a stage follow
existing rules (fix nits, self-review counts, land when clean, model-first,
one worktree per agent).

| Stage | Work and evidence required to proceed |
|---|---|
| **0 · Decide** | Verify billing baseline (§1.2), table/blob sizes, largest historical fan-outs, traffic (U1/U8). Name one operational outcome worth the port. **Stop here if cost alone is the objective.** Price the sleepy staging-Postgres alternative (§15) in the same pass. |
| **1 · Prove feasibility** | Model one example transaction and its retries first. On synthetic staging data, port **one shore read and one difficult money transaction** through the proposed interface. Test worst-case fan-out (§3.4), hot contention, index readiness on a fresh indexed staging DB, end-to-end latency vs Postgres baseline. **Avoid a full abstraction rewrite before this decision.** Compare against the staging-Postgres alternative. |
| **2 · Establish correctness** | Land replay, migration, and effect models first (§6); keep existing domain models as reference behavior. Retry/crash/liveness checks with explicit fairness; pauses after reads, before commit, after commit before ack. Push redesign (§5.3) only here, if proceeding, soaked on Postgres. |
| **3 · Build and compare** | Extract commands behind `BeechStore` (PG SQL verbatim; raw-SQL ratchet to zero), implement Firestore per area with every dependency and writer accounted for, shadow stream + migrator + independent verifier. Compare only complete paths; production reads stay on Postgres. Each query runs on fresh indexed staging. |
| **4 · Rehearse** | §7.4 soak durations + three rehearsals. Counts by command/outcome, zero unexplained money/privacy mismatches, zero missing commands, injected divergence detected, timed rollback or forward recovery (§9). Rare flows exercised synthetically. |
| **5 · Decide again** | Present cost, downtime, parity, recovery, and old-client results for D15. Cut over only after the selected recovery path passes. Decommission separately after soak + restore test. |

Indicative PR shapes inside Stages 2–3 (S/M/L ≈ <300/300–1000/>1000 lines;
safe = no behavior change, revertible alone): interface + PG skeleton +
env/ratchet (S, safe); read-model extraction (M, safe); accounts/beaches
reads + determinism fixes (M, safe); beaches/social + economy + pets
commands (L, safe); money/merch/comms/admin commands, typed errors (L,
safe); push claim-token redesign (M, **behavior**, D1-gated); TLA+ primitive
+ mechanism models (M, specs); Firestore read models + emulator CI (M,
dark); command stream + shadow worker + migrator + verifier (M, dark);
infra staging-first (M, ops); Firestore impls per area (M×7, dark, models
first); cutover (S, **behavior**, D15-gated); decommission (S, ops).
Total if all stages proceed: 15–30 PRs, multi-week elapsed; soaks, not
coding, set the floor.

## 13. Unknowns to resolve first (before/at plan approval)

- **U1. Aggregate DB pass** (read-only, no PII): per-table counts/sizes,
  BYTEA max (sand/items worst case), refund fan-out cardinality
  (inventory/trade-in-users/promo per purchase), max inventory rows/user,
  `beaches_v1` contents. Decides blob scope, saga fast-path budget,
  bagTotals necessity, dead-table disposition.
- **U2. Real tx write cap**: prove empirically (emulator + staging named DB)
  what current Firestore allows; design budget stays ≤500 writes/tx
  regardless.
- **U3. Edition spike**: Standard vs Enterprise in staging shadow DBs
  before prod DB creation (immutable). Re-run cost table if Enterprise wins.
- **U4. Write fraction / per-route query counts**: logs don't label them;
  shadow metering replaces §15 estimates before cost/latency sign-off.
  (`/api/health` is static JSON — settled, §1.2.)
- **U5. Fresh CPU/disk/connection metrics** (429-blocked; Dec figures
  carried). Console check.
- **U6. Composite index count** from final query inventory vs 1000 cap +
  index-build time on prod-sized data. (Estimate ~40 — comfortable.)
- **U7. Blob serving design**: signed URLs vs Run proxy; orphan GC cadence.
- **U8. Billing baseline reconciliation** (Stage 0 gate): project/SKU/
  dates/credits/disk behind $15.60/mo estimate vs $19.03 December line;
  Secret Manager tracked separately. No net-savings quote until done.
- **U9. Maximum outage / abort deadline** for cutover, recorded before the
  Stage 4 drill (§9); measured frozen-copy duration decides whether the
  preferred cutover shape is viable.

## 14. Decisions for Mark

Recommendation first; silence = recommendation stands for planning, but
D0 needs an explicit answer before Stage 1; D1 before the push redesign; D15 at Stage 5.

- **D0. Do it at all?** Rec: **keep PostgreSQL if cost is the deciding
  factor**; approve a limited staging experiment (Stage 1) only if ops/
  growth is the goal, and defer full port/push change/cutover until it
  reports. Price sleepy staging Postgres alongside (§15).
- **D1. Push guarantee** (§5.3): weaker invariant vs lease-fencing.
  Rec: weaker + honest model; fencing block/mute behind provider latency
  is worse UX. Gates PR 6.
- **D2. Concurrency mode**: design optimistic-safe; choose pessimistic
  (Standard default) vs optimistic by shadow abort/latency measurement.
  Rec: measure, decide pre-cutover, don't inherit by accident.
- **D3. Edition**: Standard, after Enterprise staging spike. Rec: Standard
  (predictable pricing, automatic indexes); sentinels needed either way.
- **D4. Merge fencing**: both accounts read-only during merge vs
  absorbed-only. Rec: both, with "merging…" state + completion SLO.
  Accept link-code consumption at freeze.
- **D5. Refund intermediate visibility**: tolerate refunded-before-clawed
  balances vs mask by job status. Rec: tolerate (fast path covers ~all;
  saga is overflow), document it.
- **D6. Leaderboard velocity**: event-driven maintenance + decay at
  display (§4.6) replaces periodic recompute. Rec: adopt; no cadence
  decision remains, expiry-event job is the only new moving part.
- **D7. Search parity**: trigram approximation vs Algolia/Typesense.
  Rec: trigram; external service is overkill at this scale.
- **D8. Inbox numeric compatibility**: per-recipient monotonic sequence +
  versioned transition (§3.3), old-client ack-vs-fold test. Rec: preserve
  numeric API; no flag-day client change.
- **D9. Legacy numeric refs**: rewrite (audited) vs sentinel layer forever.
  Rec: rewrite during migration with reconciliation proof.
- **D10. Ledger counterparty name**: snapshot at write vs current-name join
  semantics. Rec: snapshot (ledger is history; arguably more correct).
- **D11. Auth race fix** + mandatory idempotency keys bound to actor/
  operation/payload digest (§3.1): behavior improvements vs exact parity.
  Rec: fix + require; shadow will surface any client breakage.
- **D12. Vote toggle serialization** (Firestore tx) vs today's concurrent-
  toggle collapse. Rec: serialized (simpler invariant, model it).
- **D13. Prod data boundaries**: shadow DB in beech-prod (rec, ~$0.49/mo)
  vs staging project; prod-snapshot rehearsals anonymized vs isolated.
  Rec: prod-project shadow; anonymized rehearsal seed.
- **D14. Soak gates** (§7.4 durations/thresholds, Stage 4 evidence).
  Rec: as proposed; clock starts when paths+dependencies exist.
- **D15. Cutover go/no-go** at Stage 5, with the §9 rollback boundary.
  Explicit Mark approval required; maintenance window timing his call.
- Smaller: castle-design API by uuid vs name-hash; pet-feed-log same-ms
  dedupe; random-beach bias; `beaches_v1` archive/drop (after U1);
  promo cap strictness under viral load (rec: exact cap, accept retries;
  sharding makes cap approximate); scrub-vs-dangle per SET-NULL (rec:
  scrub user refs).

## 15. Cost model

Standard, us-central1, prod (staging ~$0 own free tier; rehearsal named DBs
= cents). Reads/writes estimated from logs (§1.2), to be replaced by shadow
metering (U4). Recovery priced as specified in §11: PITR + 14 daily + 14
weekly backups (28 restore points) at steady 0.11 GiB ≈ $0.11/mo
(PITR $0.15/GiB-mo + 28 × $0.03/GiB-mo backups). Postgres disk usage does
not determine Firestore data+index size; these are scenarios. Next estimate
must include scheduled work (tick queries incl. empty, expiry events),
reconciliation, index reads, object storage + old object versions.

| Scale | Reads/day | Writes/day | Firestore prod $/mo | Cloud SQL both $/mo |
|---|---|---|---|---|
| Current | ~40k | ~5k | **~$0.11** (free tier ops; PITR+backups) | $15.60 est. / $19.03 Dec line (U8) |
| 10x users | ~373k | ~50k | **~$4.82** | ~$25–50 (est.) |
| 100x users | ~3.7M | ~500k | **~$58.20** | ~$100–300 (est.) |

Free-tier headroom: at 40k reads/day against a 50k allowance, with 2,880
fixed tick reads and the rest proportional, the free tier ends at
**~1.27× current traffic** — the 10× row already assumes paid reads.
Shadow double-run is small (named DB in prod, no free tier); real
parallel-run cost is keeping Cloud SQL until decommission.
Read-amplification design errors are a latency/correctness risk, not a
money risk at current scale. Savings ceiling ~$187–228/yr before
replacement costs — see D0.

**Lower-cost alternative to price in Stage 0/1:** staging-only PostgreSQL
that sleeps when idle. Both services already support `DATABASE_URL`
(`dbEnv.ts:10-15`); staging has no scheduled ticks. Verify cold starts
under the staging release gate and session-compatible connections for
migration/restore locks. Compare measured savings + operational burden
against the Firestore experiment before moving hundreds of queries —
it may capture roughly half the saving (one of two instances) with no
data-model port.

## Appendix A. Table → Firestore mapping (compact; full detail research-schema.md §3)

| Table | Firestore | Notes |
|---|---|---|
| users | `users/{uuid}` + counters/searchTokens; `neighborCodes/{code}` sentinel | balance+debt hot doc |
| sessions / admin_sessions | `sessions/{tokenHash}` / `adminSessions/{tokenHash}` + TTL | index userId,expiresAt |
| user_identities | `identities/{provider}_{hash(sub)}` | deterministic = PK |
| account_link_codes | `accountLinkCodes/{codeHash}` + TTL | consume = tx read+delete |
| edit_sessions | `users/{id}/private/editSession` | fencing, **no TTL** |
| beach | `beaches/{uuid}` metadata+denorms; `beaches/{id}/sand/current`; `beachCodes/{code}` | sand gate §4.5 |
| neighbors | `beaches/{id}/neighbors/{side}` + `neighborSlots/{n}_{side}` + beach denorms | ≤8-doc link tx |
| neighbor_requests | `neighborRequests/{from}_{side}` | index toBeach,createdAt |
| favorites / star_first | `users/{id}/favorites/{beachId}` / `starFirst/{beachId}`{at,active} | CG starFirst(active,at) |
| ratings | `beaches/{id}/ratings/{raterId}` + beach counters | CG raterId |
| blocks | `users/{id}/blocks/{blockedId}` | app-side inbox filter |
| notes | `notes/{ts_uuid}` | indexes to/from,createdAt |
| reports | `reports/{hash(reporter_note)}` | status,createdAt queue |
| beach_copies | `beaches/{src}/copies/{copierId}` + counter | CG copierId |
| checkpoints | `users/{id}/checkpoints/{uuid}` + `…/sand/current` + `checkpointSlots/{beach}_auto\|_tide` | caps via user counters |
| beach_sections | `beaches/{id}/sections/{row}` + `beach.sections[]` | kills string_agg/GROUP BY |
| beach_piers | `beaches/{id}/pier/current` + `beach.hasPier/pierShown` | |
| beach_snacks | `beaches/{id}/snack/current` | inventory ref already dangling-tolerant |
| castle_designs | `users/{id}/castleDesigns/{hash(name)}` | deterministic = UNIQUE(owner,name) |
| sim_lease | `beaches/{id}/lease/sim` | CAS, no TTL |
| beach_events | `beaches/{id}/events/{ts_id}` + TTL 30d | app-side away aggregate |
| inventory | `users/{id}/inventory/{id}` + bagTotals map | unique backstop loss §4.2 |
| unique_items | `uniqueItems/{itemId}` | claim = tx check-and-set |
| pulls / pull_state / dig_state | `users/{id}/pulls/{ts_uuid}` / `pullState/{pool}` / `private/digState` + digCounts | |
| gifts / trade_ins | `gifts/{ts_uuid}` / `tradeIns/{ts_uuid}` + denorm purchaseId | clawback without join |
| guide_steps | `users/{id}/guideSteps/{step}` | deterministic once-only |
| referrals | `referrals/{inviteeId}` + `referralRanks/{inviter}_{rank}` | rank counter doc |
| purchases / store_refunds | `purchases/{store}_{hash(txn)}` / `storeRefunds/{store}_{hash(txn)}` | replay guard / tombstone |
| web_orders / steam_orders | `webOrders/{uuid}`+provider sentinel / `steamOrders/{orderId}`+trans sentinel, `meta/steamOrderSeq` | status CAS |
| gift_cards | `giftCards/{uuid}` + `giftCardHashes/{hash}` | no TTL |
| promo_codes / promo_uses | `promoCodes/{CODE}` (hot doc) / `promoUses/{ts_uuid}` + `promoUseClaims/{code}_{userId}` | exact cap, no sharding |
| credit_ledger | `users/{id}/creditLedger/{paddedTs}_{id}` + denorm labels | ID-ordered history |
| credit_shop_orders | `users/{id}/creditShopOrders/{requestId}` | idempotency |
| command_receipts | `users/{id}/receipts/{sha256(requestId)}` | actor+op+payload-digest binding + stored result (migration 59) |
| refund_obligations | `refundObligations/{store}_{hash(txn)}_{beneficiary}_{component}_{hash(source)}` | component-keyed clawback marker, insert is the exactly-once claim (migration 60, §5.2) |
| creator_royalties | `creatorRoyalties/{hash(purchaseRef)}` + `royaltyStorePurchases/{purchaseId}` sentinel | both unique keys (§4.2) |
| creator_price_history | `itemSubmissions/{id}/priceHistory/{ts_id}` | |
| item_submissions | `itemSubmissions/{uuid}` + GCS blobs + `submissionProductIds/{productId}` | asset >1 MiB → GCS |
| item_submission_sessions | `itemSubmissionSessions/{tokenHash}` + TTL | |
| item_votes / item_comments | `items/{itemId}/votes/{userId}` + `items/{itemId}.voteCount` / `items/{itemId}/comments/{ts_uuid}` | CG userId |
| beach_pets / wild_feed_progress / pet_feed_log / pet_bag | `beaches/{id}/pet/current` / `wildFeed/{species}` / `petFeedLog/{paddedFedAt}_{feederId}` / `users/{id}/petBag/{id}` | pet ID = beach ID |
| merch_orders / merch_lines | `merchOrders/{uuid}` + session/intent sentinels / `merchOrders/{id}/lines/{id}` + GCS design + `printKeys/{key}` | worker queue indexes |
| inbox | `users/{id}/inbox/{fold_…\|ts_uuid\|system_day}` + per-recipient sequence + unread counter | CG pushedAt,kind; numeric API preserved (§3.3) |
| push_subscriptions / push_state / notify_prefs | `pushSubscriptions/{hash(endpoint)}` / `users/{id}/private/pushState` / `private/notifyPrefs` | |
| system_messages | `systemMessages/{day}` + `systemMessageRequests/{requestId}` | fan-out saga |
| admin_audit | `adminAudit/{ts_uuid}` | ID-ordered |
| schema_migrations | `meta/schema` + `meta/migrationLock` lease | data-model version |
| beaches_v1 | do not migrate; verify/archive/drop (U1) | dead |

## Appendix B. Sentinel catalog

Deterministic-ID uniqueness (no separate sentinel doc): identities,
purchases, storeRefunds, favorites, starFirst, ratings, blocks, guideSteps,
pullState, wildFeed, sections, neighbors PK, neighborRequests, beachCopies,
castleDesigns, creditShopOrders, creatorRoyalties, reports, inbox folds,
pushSubscriptions, systemMessages day, uniqueItems, referrals invitee,
itemVotes, sessions/adminSessions/linkCodes/submissionSessions token hashes,
pet/snack/pier/lease/edit/pushState/prefs/dig singletons.
Sentinel collections: `neighborCodes`, `beachCodes`, `neighborSlots`,
`checkpointSlots`, `referralRanks`, `promoUseClaims`, `giftCardHashes`,
`royaltyStorePurchases`,
`webOrderProviderIds`, `steamTransIds`, `submissionProductIds`,
`merchStripeSessions`, `merchPaymentIntents`, `printKeys`,
`systemMessageRequests`. All created/deleted/moved in the same tx/step as
the entity; reconciler-verified.

## Appendix C. Composite indexes (initial set, ~40)

`beaches(publicEligible,stars desc,velocity desc,createdAt,id)`,
`beaches(publicEligible,velocity desc,stars desc,createdAt,id)`,
`beaches(publicEligible,updatedAt desc,id)`,
`beaches(publicEligible,location,updatedAt desc,id)`,
`beaches(ownerId,createdAt)`, `beaches(stretchEndEligible,createdAt,id)`,
`users(createdAt,id)`, `sessions(userId,expiresAt)`, `identities(userId)`,
`neighborRequests(toBeach,createdAt)`, `purchases(userId,grantedAt desc)`,
`webOrders/steamOrders(userId,createdAt desc)` + `(creatorSubmissionId)`,
`giftCards(status,issuedAt desc)`, `promoUses(code,createdAt desc)`,
`promoUses(userId,createdAt desc)`,
`creatorRoyalties(creatorUserId,createdAt desc)`,
`itemSubmissions(status,createdAt desc)`,
`itemSubmissions(submitterUserId,createdAt desc)`,
`notes(toId,createdAt desc)`, `notes(fromId,createdAt desc)`,
`reports(status,createdAt)`, `referrals(inviterId,createdAt)`,
`gifts(fromId,createdAt desc)`, `gifts(toId,createdAt desc)`,
`tradeIns(userId,createdAt desc)`, `tradeIns(purchaseId)`,
`merchOrders(status,createdAt)`, `merchOrders(status,claimedAt)`,
`merchOrders(userId,createdAt desc)`,
`pushSubscriptions(userId,createdAt desc)`, `pushSubscriptions(sessionHash)`,
CG `inbox(pushedAt,kind)`, CG `starFirst(active,at)`,
CG `starFirst(velocityCounted,at)` (expireRisingStars), CG `ratings(raterId)`,
CG `copies(copierId)`, CG `votes(userId)`, CG `comments(userId)`,
subcollection `inbox(seq desc)`, `pulls(pool,createdAt)`,
`castleDesigns(updatedAt desc,name)`. Generated from query inventory;
emulator contract tests exercise every shape.

## Appendix D. Research slices (evidence of record)

External working files at `~/workspace/beech-firestore-plan/`, not in this
repo; cited by bare filename in the body.

- `research-schema.md` — 59-table inventory, mapping, invariants, indexes.
- `research-transactions-tla.md` — 53 flows, primitive mapping, saga
  designs, 19-model inventory, new model set, risk ranking.
- `research-architecture.md` — abstraction sketch with signatures, shadow
  design, test strategy, PR sequence.
- `research-live-infra.md` — live DB/logs, Firestore facts/pricing,
  migrator/reconciliation, infra delta, cost model.

## Appendix E. External review disposition (2027-01-01)

Review: `~/workspace/user/files/beech-firestore-plan-review.md`
(external working file, not in this repo). Verified against code at
`e683811` before adopting (push lock, query count, health, merge cap,
ledger/promo examples, trade-in limits all confirmed).

| Review point | Disposition |
|---|---|
| D0: keep PG if cost decides; staging experiment; defer full port | **Adopted** — §0, §12 stages, §14-D0 |
| Billing baseline $15.60 vs $19.03; Secret Manager separate | **Adopted** — §1.2, U8 Stage 0 gate |
| Free-tier headroom 1.27×, not 10× | **Adopted** — §0, §15 |
| Recovery cost $0.11 / $4.82 / $58.20 scenarios | **Adopted** — §15 |
| Health static; tick cost per query incl. empty | **Adopted** — §1.2, §11 |
| 544 query calls; catalog counts 59/89/65/18+6; generate checklist from catalog | **Adopted** — §1.1, §4.2 |
| Leaderboard event-driven, decay at display | **Adopted** — §4.6, D6 |
| Sleepy staging Postgres alternative | **Adopted** — §12 Stage 0/1, §15 |
| Shadow same-history: one ordered stream, counter/commit-ordered, receipts, version-matched compare, acceptance tests | **Adopted** — §7.1–7.4, §10 |
| Migrator resume from pinned image or restart; run fencing | **Adopted** — §8.1 |
| Rollback boundary; separately built target + frozen copy; shadow never promoted; writer fence incl. read-only-looking routes; webhook capture; outage/abort deadline; restore drill | **Adopted** — §8.2, §9 |
| Money reconciliation per-account/component; promo lifetime counter; refund component keys + holds | **Adopted** — §5.2, §8.3 |
| Largest legal transaction worst cases (§3.4) | **Adopted** — Stage 1 gate |
| Push not broken today; generation-bound cleanup; submission vs delivery | **Adopted, prior claim corrected** — §1.1, §5.3 |
| Merge >8 beaches; fence incoming; session generation | **Adopted** — §4.1, §5.1 |
| Royalty both unique keys; unique-item doc authoritative | **Adopted** — §4.2, Appendix A/B |
| Client numeric compat; request-ID payload binding | **Adopted** — §3.1, §3.3, D8/D11 |
| Privacy authoritative; filter before paginate; redaction | **Adopted** — §2.7, §7.1, §8.3 |
| Evidence gates replace PR sequence; models before mechanisms; soak clock; emulator index caveat | **Adopted** — §6, §10, §12 |

Nothing in the review was rejected. Two design choices remain Mark's:
transactional-counter serialization vs commit-ordered change stream
(§7.1, measure in Stage 1/3), and frozen-copy downtime acceptability
(U9, measured in Stage 4 rehearsal).
