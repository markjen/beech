# Firestore migrator

Plan: `docs/FIRESTORE_MIGRATION.md` §8, Appendix A/B. Issue #330.

The repeatable migrator: catalog checklist, mapper registry, dry-run
manifest, streaming write path, and the independent verifier.

- `catalog.ts` — migration checklist generated from `pg_catalog` /
  `information_schema`, verified against the plan §1.1 counts (66 live
  tables excluding flagged `schema_migrations`/`beaches_v1`, 91 FKs,
  77 CHECKs, 18 unique constraints + 8 unique indexes). Drift fails
  loudly before any copy: update the registry/Appendix A first.
- `registry.ts` — one mapper per live table: deterministic doc path from
  PK/natural key (same row → same path → re-runs overwrite in place),
  Appendix B sentinels, secret columns, BYTEA columns.
- `transform.ts` — row → document data in the runtime shapes the
  Firestore BeechStore reads (camelCase, money as creditCents/debtCents,
  inbox fold/seq identity with seq = legacy PG id, sand split to its
  subdoc, other BYTEA as content-addressed blob references in the
  runtime namespaces, `generation: null` until upload stamps it).
  Secrets are
  written raw into their docs (live credentials) and redacted from every
  manifest/report/log.
- `manifest.ts` — dry-run: plans every doc, writes nothing, emits a
  redacted manifest (counts + hash rollups only). Re-running over the
  same source yields the identical `manifestHash`.
- `write.ts` — streaming copy: keyset pagination by primary key inside
  one REPEATABLE READ READ ONLY snapshot, bounded batches to the target.
  Catalog and `--tables` are validated BEFORE the run claims the target,
  so a typo'd table name with `--wipe-first` errors with the target
  untouched. Two passes over the snapshot: pass 1 plans every
  path/sentinel and detects collisions BEFORE any doc write; pass 2
  writes (with `snapshot:false`, a source change between passes aborts
  and recovery is a `--wipe-first` restart from a pinned snapshot).
  Shadow counter/journal tables (`copy:false`) are counted/hashed,
  never copied over the applier's progress/receipts; applier-owned docs
  (`shadowMeta/stream`, `shadowReceipts/*`, `meta/*` seq counters) are
  exempt from the sweep and from wipe-first alike — a wipe restarts the
  copy, not the applier. With a blob store (`--blob-bucket`), non-sand
  BYTEA uploads content-addressed during the write pass and observed
  generations stamp into doc refs. A derived counter/denorm pass
  (beachCount, inboxSeq/unreadInboxCount, bagTotals, petBagNextId,
  checkpoint counters, submission-rate window, beach stars /
  eligibility / rating denorms, starFirst.active, neighbor-request owner
  denorms, trade-in purchaseId, `meta/*Seq` seeded past the largest
  migrated legacy ids), then a fencing-checked sweep on full runs.
  Returns the redacted manifest plus written/deleted/blob counts.
- `target.ts` — the target interface, the in-memory fake used by CI
  rehearsals, and the real Firestore target (BulkWriter). Construction
  is the prod guard: only allowlisted staging projects (`beech-staging`)
  with an explicitly named database; `beech-prod` and `(default)` are
  refused before any client exists. Removing that guard is the Stage 5 /
  D15 cutover decision.
- `verify.ts` — independent verifier. Imports nothing from the
  registry/transform/write path, so a mapper bug cannot certify its own
  output. PARTIAL §8.3 coverage — a green report is not a §8.3 pass:
  per-account/component money (credit, debt, individual ledger entries,
  references — never ledger-sum), promo lifetime counter vs surviving
  uses by identity, all 15 Appendix B sentinel collections by actual
  owner, per-collection doc counts (applier-owned `shadowMeta` /
  `shadowReceipts` / `meta` excluded), derived counters/denorms, named
  runtime-shape fields (`commentId`, `hasPreview`, meta seq seeds),
  FK-reference orphan scan (named subset — see verify.ts header; not
  full referential proof), and per-doc blob attachment (path+field →
  sha/bytes/canonical ref; object existence/generation when a blob
  store is supplied). Not yet checked: canonical per-doc hash →
  per-collection rollup / field-level comparison and FK references
  outside the orphan subset (BACKLOG follow-up).
  `redactedReport` is the shareable artifact (counts by kind + hashed
  sample subjects, no values).

CLI (`scripts/migrate-to-firestore.mjs`, exactly one explicit mode):

```
--dry-run [--tables=a,b]
--write  --project=beech-staging --database=<named-db>
         [--tables=a,b] [--wipe-first | --force-restart] [--page-size=N]
--verify --project=beech-staging --database=<named-db>
```

`--write` copies, then (full runs) verifies and prints the redacted
manifest + report; exit 3 on verification mismatch. Verification runs
after the copy, outside its snapshot: against a live source it can
report drift that is really source movement. Copying a production
snapshot also copies live credentials (Apple refresh tokens, push
endpoints/keys, edit-session tokens) into the staging database —
within the plan's D13 boundary, but the staging target is then
credential-bearing. The CLI warns about both on every `--write`.
Source is `DATABASE_URL` (prefer a pinned image named by
`SOURCE_SNAPSHOT`) or an empty synthetic PGlite source.

## Resume semantics

A lost `REPEATABLE READ` connection loses its snapshot, and a saved
primary-key cursor cannot restore it. A copy therefore resumes only from
a **pinned immutable source image** (restored backup/clone), or restarts
the whole copy into a clean target (`--wipe-first`, or `--force-restart`
to take over a crashed run's target). There is no mid-table resume. A
finished run re-run overwrites in place and sweeps only docs absent from
its own manifest.

## Run fencing

Every run carries a `runId` + fencing token. The target's
`_migration/meta` doc names the owning run by token **hash** (the raw
token is never stored or printed). Claiming is atomic
(`tryClaimMeta`, one transaction; wipe happens after the claim, with
ownership re-asserted between delete batches). A second run with a
different token while one is running is refused; a stale worker is refused before its
next batch write once it no longer owns the target. Sweeps delete only
doc IDs absent from the sweeping run's manifest, only on a full run, and
only while the presented token matches the run that owns the target
(`assertSweepAllowed`) — a stale worker or partial `--tables` run must
never sweep another run's documents. Orphan sweeps must also respect
backups and immutable blob versions (plan §9). Each finished run leaves
a redacted `_migration_runs/{runId}` record.
Nullable path columns (`reports.reporter_id`, `pet_feed_log.feeder_id`,
both `ON DELETE SET NULL`) get deterministic unique fallback IDs
carrying the legacy row id, so preserved rows never crash the copy.

## Not yet

The §8.3 verifier remainder (canonical per-doc hash → per-collection
rollup / field-level comparison, full FK orphan scan — see verify.ts
header; until then a green report is not a §8.3 pass), a real GCS
bucket + first staging blob upload (Terraform §11; the upload path
and generation verification landed in the blob wave, fake-tested),
orphan-object sweep, index/TTL application (Terraform), the staging
rehearsal loop against Cloud Run, shadow/cutover, and any production
target.
Those land only after the Stage 1/2 evidence gates (plan §12);
production cutover is its own decision (D15).
