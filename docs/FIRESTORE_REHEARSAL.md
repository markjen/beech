# Firestore staging rehearsal runbook

Plan: [FIRESTORE_MIGRATION.md](FIRESTORE_MIGRATION.md) §8.3 (rehearsal
loop), §9 (cutover/rollback), §7.4 (soak gates). Issue #330.
Driver: `server/scripts/firestore-rehearsal.mjs`; index/TTL manifest
and cloud guard: `server/src/migrate/rehearsal.ts`.

A rehearsal proves the whole procedure — fresh database, indexes/TTL,
migrator write, independent reconciliation, Firestore-backed smoke,
restart, and a timed rollback or forward-recovery drill — against a
recorded maximum outage and abort deadline. Three green staging
rehearsals plus the §7.4 soak are Stage 4 evidence; cutover itself is
a separate decision (D15) and nothing here authorizes production.

## Safety rails (structural, not procedural)

- Cloud steps target **beech-staging only**, a **fresh named database**
  `fs-rehearsal-YYYYMMDD[-n]` per rehearsal (delete protection off,
  Standard edition, `us-central1`, Firestore Native). Production and
  `(default)` are refused by the rehearsal guard *and* by the
  migrator's own staging allowlist (`src/migrate/target.ts`).
- Executing cloud steps requires both `--execute-cloud` and
  `REHEARSAL_ALLOW_STAGING_MUTATION=<database>` naming the exact
  database. `--plan` prints the commands and mutates nothing.
- Seed data is synthetic fixtures for mechanics/shape. A production
  snapshot is used only under the plan §14-D13 boundary, pinned as an
  immutable image (`SOURCE_SNAPSHOT`), never a live source.
- The redacted shadow is validation only and is never promoted (§9).

## 0. Local synthetic rehearsal (no cloud, run anytime)

```
cd server && npm run build
node scripts/firestore-rehearsal.mjs            # --local is default
```

Seeds a PGlite fixture (users, beach+sand, star/block/inbox fold,
inventory lot, ledger), then dry-run → streaming write to the
in-memory target → independent verifier → idempotent re-run, and
prints the timing record + redacted report as JSON. Exit 3 on
verification mismatch or non-idempotent re-run. This proves
mechanics; it proves nothing about indexes (fake/emulator do not
enforce them, §10) or same-region latency.

## 1. Plan the cloud rehearsal

```
cd server   # driver resolves the migrator relative to itself either way
node scripts/firestore-rehearsal.mjs --plan --database=fs-rehearsal-20270102
```

Review the printed plan: enable API → create named DB → create every
composite index in the manifest → enable TTL policies → list indexes
(poll to READY) → migrator `--write --wipe-first` → `--verify`.

Index/TTL manifest (source of truth: `COMPOSITE_INDEXES` /
`TTL_POLICIES` in `src/migrate/rehearsal.ts`, compiled from the
query-inventory headers in `store/firestore*.ts`): 25 composite
indexes (inbox markRead/block/push shapes incl. collection-group
`inbox(pushedAt, kind)` and `starFirst(active, at)`, neighbor
requests, sessions prune, identities, beaches stretch/publicAnchor,
comments, itemSubmissions ×3, priceHistory, merchOrders ×3, notes
hide, pushSubscriptions, pulls, referrals, tradeIns,
creatorRoyalties) and 4 TTL policies on `expireAt` (sessions,
adminSessions, accountLinkCodes, itemSubmissionSessions).
Edit-session fencing docs and giftCards deliberately have no TTL.
Load-bearing single-field indexes are automatic; the manifest lists
them for verification, not creation.

Index creation is async (Stage 1: READY in ≤5 min over ~2k docs).
Do not migrate or smoke until every index reports READY; a query
against a building index fails `FAILED_PRECONDITION` — that failure
is the index proof working, record it, wait, retry.

## 2. Execute (gated staging mutation)

```
REHEARSAL_ALLOW_STAGING_MUTATION=fs-rehearsal-20270102 \
  node scripts/firestore-rehearsal.mjs --cloud --execute-cloud \
    --database=fs-rehearsal-20270102
```

Without `DATABASE_URL` the migrator writes the empty synthetic
source (mechanics + index/TTL proof). For a fixture/snapshot
rehearsal set `DATABASE_URL` to the pinned image and
`SOURCE_SNAPSHOT=<image id>`; the migrator warns on unpinned sources
and full `--write` verifies after copying (exit 3 on mismatch).
Record: manifest hash, docs written/swept, blob count/bytes, redacted
verifier report. Attach all three to the rehearsal record on #330 —
decisions/claims go on GitHub.

Restart drill (same database): re-run `--write` without
`--wipe-first`; expect identical manifest hash and zero swept.
Then kill a run mid-copy (or simulate with `--force-restart` against
a crashed run's target) and restart with `--wipe-first`; expect a
clean verify. There is no mid-table resume (§8.1).

## 3. DATA_BACKEND=firestore smoke checklist

Against a staging Cloud Run revision (never prod) with
`DATA_BACKEND=firestore`, `FIRESTORE_PROJECT_ID=beech-staging`,
`FIRESTORE_DATABASE_ID=fs-rehearsal-YYYYMMDD`, isolated fixtures
only — no live payment or push tests before the §9 boundary.
Note: serving call sites still pin Postgres today
(`store/backend.ts`); until the factory wiring lands, smoke runs
through the store/proof harness, and this checklist is the gate it
must pass when wired. Env backend is part of the e2e-verified config
with an explicit backend-parity check (§8.3).

- [ ] Health + boot with explicit project/database (missing env fails fast, no silent Postgres fallback)
- [ ] Login/session resolve; session generation bump invalidates
- [ ] Beach load by code (sentinel), save sand + sections rev CAS, stale rev refused
- [ ] Star/unstar + favorites order; block hides inbox/unread immediately (privacy-authoritative)
- [ ] Money balance/credit with requestId: replay returns stored delta, payload mismatch conflicts
- [ ] Gift/trade/buy bounded shapes; royalty aggregation exact cents
- [ ] Inbox list/markRead ack-vs-fold; unread counter exact after block/unblock
- [ ] Push claim → recheck abandon on block/mute/unsubscribe (no dispatch initiated); stale claim lost, never resubmitted
- [ ] Merge preview/execute; deletion tombstone fail-closed; system-message fan-out exactly once
- [ ] Every composite-index query shape succeeds (no FAILED_PRECONDITION) — the fresh-DB index proof
- [ ] TTL fields present (`expireAt` Timestamp) on sessions/link codes; fencing doc has none
- [ ] Same-region latency/contention recorded (p50/p95 per command, abort rate; feeds D2)

## 4. Rollback / forward-recovery drill (timed)

Rollback boundary (§9): before the first authoritative Firestore
mutation or external effect, route back to PostgreSQL after
discarding isolated smoke fixtures and releasing queued events
exactly once. After that boundary the default is forward recovery;
a rollback window is promised only if this drill proves reverse
application of receipts, aliases, jobs, secrets, blobs, and effect
status.

Drill A (pre-boundary rollback): flip staging revision to Firestore,
run smoke fixtures only, flip back to Postgres, verify fixtures
discarded, queued events released exactly once, source unchanged.
Time it end to end.

Drill B (forward recovery): inject divergence (mutate a target doc),
confirm the verifier/shadow comparison detects and localizes it,
restore Firestore into a *new* named database (managed export →
import), reapply indexes/TTL from the manifest, re-verify zero-diff,
resume. Time restore + index build + verify separately — index
build is usually the long pole.

Abort rule: if any phase exceeds the recorded abort deadline,
stop, keep Postgres authoritative, record where time went. The
deadline is set before the drill, not negotiated during it.

## 5. Timing template

Record one JSON record per rehearsal (the local driver emits this
shape; cloud runs fill the same fields):

```json
{
  "runId": "fs-rehearsal-20270102",
  "database": "fs-rehearsal-20270102",
  "sourceSnapshot": "synthetic-fixture | <pinned image id>",
  "startedAt": "<iso>",
  "phasesMs": {
    "dbCreate": 0, "indexBuild": 0, "ttlApply": 0,
    "dryRun": 0, "write": 0, "verify": 0, "rerun": 0,
    "smoke": 0, "rollbackDrill": 0, "forwardRecoveryDrill": 0
  },
  "docsWritten": 0, "docsDeleted": 0,
  "verifyOk": true, "manifestHash": "<hash>",
  "maxOutageMs": 0, "abortDeadlineMs": 0,
  "notes": ["index FAILED_PRECONDITION observed pre-READY: yes/no", "..."]
}
```

`maxOutageMs` / `abortDeadlineMs` are recorded decisions (§9 pre-
conditions), filled before the first cloud rehearsal — not derived
from whatever the rehearsal happened to take.

## 6. Cleanup

Optionally delete the rehearsal database when evidence is recorded
(delete protection is off by design). Keep the manifest, redacted
report, and timing record on #330 regardless. Orphan sweeps respect
backups and immutable blob versions (§9). Non-sand BYTEA upload
lands with `--blob-bucket=beech-staging-<name>` (blob wave; bucket
must exist first — Terraform §11, not yet created): pass it on both
`--write` and `--verify` so generations are stamped and object
existence/generation verified per doc. Without it refs land with
`generation: null` and verify checks attachment/shape only.
