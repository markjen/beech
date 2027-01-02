# Firestore Stage 1 feasibility report

Plan: [FIRESTORE_MIGRATION.md](FIRESTORE_MIGRATION.md) §12 Stage 1, §3.4,
§4. Tracking issue #330. Run 2027-01-01/02 against real Firestore with
synthetic fixtures only.

## Database

- Project `beech-staging` only (production untouched; no Firestore
  database exists in beech-prod).
- Database `fs-stage1-20270101`: **Standard edition**, `us-central1`,
  FIRESTORE_NATIVE, delete protection **disabled**, PITR off, free tier.
  Disposable. Declared in `infra/staging/firestore.tf` with import
  instructions (created via gcloud; no terraform binary on the agent VM,
  so state import is still pending before the next staging apply).
- Concurrency mode: PESSIMISTIC (Standard server-library default);
  flipped to OPTIMISTIC for the contention comparison and back.

## What was built

- `server/src/store/firestore.ts`: Firestore exemplars behind the
  existing `BeechStore` interface — `beaches.byCode` (sentinel
  `beachCodes/{code}` → `beaches/{id}`, two point reads),
  `money.balance`, `money.credit` (debt-first, ledger subcollection,
  receipt doc `users/{id}/receipts/{sha256(requestId)}` bound to
  actor (`ctx.actorId`) + operation + payload digest when
  `ctx.requestId` is supplied; replay returns the
  stored delta, payload mismatch is a conflict, contention exhaustion
  maps to `StoreError` kind `retryable`). Everything else throws the
  tracked `NotImplementedError`, same list as Postgres
  (`server/src/store/stubs.ts`).
- `DATA_BACKEND=firestore` wiring (`store/factory.ts`, lazy import so a
  Postgres boot never loads the Firestore/gRPC stack) requires explicit
  `FIRESTORE_PROJECT_ID` + `FIRESTORE_DATABASE_ID`. Default unchanged;
  no production call site consumes the store yet.
- CI: `server/test/firestoreStore.test.ts` (in-memory fake modeling
  buffered tx writes, rollback, callback re-run, ABORTED mapping).
- Proof: `server/scripts/firestore-stage1-proof.mjs` (not in CI; needs
  ADC + the disposable database; refuses beech-prod).

## Parity (real Firestore)

All matched the Postgres contract: byCode found via normalized code,
short/missing code → null; balance 0/300 → credit 500 → delta 200,
balance 200/0, exactly 1 ledger entry; receipt replay returned 200
without re-applying; same requestId with different payload rejected as
conflict; missing user balance 0/0, credit 0, no user/receipt doc
created; non-positive credit no-op.

## Latency (n=200 sequential, this VM → us-central1)

WAN RTT from the agent VM dominates (~150 ms/op through the egress
proxy), so absolute numbers are **not** comparable to same-region Cloud
Run. What transfers is the round-trip count:

| op | Firestore p50 | p95 | round trips |
|---|---|---|---|
| money.balance | 154 ms | 160 ms | 1 |
| beaches.byCode | 308 ms | 319 ms | 2 reads (sentinel + beach, now one read-only tx) |
| money.credit | 311 ms | 377 ms | 2 (tx read + commit) |

PGlite in-process lower bound (no network): balance p50 0.43 ms,
credit 1.49 ms, byCode 2.76 ms. Plan prod baseline: Cloud SQL ~4 ms
p50 same-region. Same-region Firestore latency remains unmeasured —
that needs a staging Cloud Run revision, not this VM. Design note:
byCode's sentinel costs an extra round trip vs a `code ==` query
(single-field index, 1 read); keep the sentinel for uniqueness, but
consider querying by code and treating the sentinel as write-side only
when shore reads are extracted.

## Worst-case legal shapes (§3.4), single transactions

| shape | reads | writes | approx bytes | index entries | committed | duration |
|---|---|---|---|---|---|---|
| Trade-in per-unit (20×50 lots + 1,000 records) | 1,001 | 2,002 | 534 KB | ~15,007 | yes | 4.7 s |
| Trade-in compact lots (20 lots + 20 records) | 21 | 42 | 11 KB | ~307 | yes | 0.34 s |
| Credit-shop per-unit (400 royalties + 400 lots) | 1 | 802 | 223 KB | ~6,007 | yes | 1.5 s |
| Credit-shop aggregated (20 royalties + 20 lots) | 1 | 42 | 12 KB | ~307 | yes | 0.41 s |

Findings:

- The 500-write engineering budget is **not** a hard Firestore limit:
  both per-unit shapes commit, well inside 10 MiB (534 KB / 223 KB).
  The budget's value is duration/contention/index cost — per-unit
  trade-in holds a 4.7 s transaction (WAN-inflated; still ~14× the
  compact form) and writes ~15k index entries.
- Compact lots / aggregated royalties bring both shapes to 42 writes,
  inside budget with room for receipts/outbox. The §3.4 redesign
  workstream (lot consolidation, royalty aggregation) is sufficient;
  no basket-limit cut is forced by Firestore limits.
- Byte counts are JSON approximations, not wire size; index entries
  count one single-field entry per field per doc (composite indexes
  add more).
- Read-set footnote: the credit-shop shapes read only the user doc
  (1 read) because the synthetic fixture pre-decides pricing/royalty
  provenance. The real `claimCreditPurchase` read set is larger —
  submission/creator docs, royalty uniqueness sentinels, receipt,
  inventory summary — so its duration/bytes here are a lower bound,
  and Stage 3 must re-measure with the full read set. (Trade-in reads
  its lots, so its read set is representative.)

## Hot contention (50 concurrent, same doc)

| mode | same-user credits aborted 1st pass | hot counter attempts | counter aborted | wall |
|---|---|---|---|---|
| PESSIMISTIC | 16/50 | 208 | 15/50 | ~13 s |
| OPTIMISTIC | 8/50 | 186 | 10/50 | ~12 s |

- Correctness held in both modes: retrying aborted credits with the
  same requestId (receipt) landed exactly 500¢ total, no double-apply.
- Abort rates are WAN-inflated (each transaction spans ~300 ms of
  contention window from this VM). All counts above are at the client
  library's default `maxAttempts` — the proof script sets no override,
  so there is no maxAttempts comparison in this evidence (an earlier
  draft's "5 → 20 barely helped" line did not come from this script
  and is withdrawn). Optimistic was modestly better here, but this
  does not decide §14-D2 — same-region measurement must.
- Caller contract confirmed necessary: money commands must surface
  `retryable` and callers must retry with the same requestId; the
  client's internal retries alone do not absorb 50-way same-doc
  contention.

## Composite indexes

`tradeIns(userId, createdAt desc)` query before index creation failed
`FAILED_PRECONDITION` on real Firestore — the emulator would not have
caught it (plan §10 caveat confirmed in practice). Index create issued
03:11:56Z, READY by the 03:16:20Z list (build ≤4.5 min over ~2,040
synthetic tradeIns docs; the gcloud operation waiter lagged past READY
and was abandoned). Query then succeeds (5 docs). A second index,
`creatorRoyalties(creatorUserId, createdAt desc)`, created async
03:16:20Z, READY by 03:21Z (build ≤5 min). Both are declared in
`infra/staging/firestore.tf`.

## Blockers / open items

- Terraform state import for the database + indexes pending (no
  terraform binary on the agent VM); import commands with live index
  ids are in `infra/staging/firestore.tf`, and PITR is pinned to the
  live value for a clean import plan (edition STANDARD is live but
  can't be declared on google provider ~> 5.0, which has no
  edition/database_edition argument). Until imported and a
  clean plan confirmed, do not run a staging `terraform apply` — it
  would try to recreate them. Tracked in docs/BACKLOG.md.
- Same-region latency/contention unmeasured (needs staging Cloud Run).
- Sleepy staging-Postgres alternative (§15) not priced in this PR.
- Synthetic proof data remains in the disposable database under
  `stage1Run` run-id fields; delete the database when Stage 1 evidence
  is no longer needed.
