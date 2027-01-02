# Firestore migrator (skeleton)

Plan: `docs/FIRESTORE_MIGRATION.md` §8, Appendix A/B. Issue #330.

This skeleton implements the read-only half of the repeatable migrator:

- `catalog.ts` — migration checklist generated from `pg_catalog` /
  `information_schema`, verified against the plan §1.1 counts (59 live
  tables excluding flagged `schema_migrations`/`beaches_v1`, 89 FKs,
  65 CHECKs, 18 unique constraints + 6 unique indexes). Drift fails loudly
  before any copy: update the registry/Appendix A first.
- `registry.ts` — one mapper per live table: deterministic doc path from
  PK/natural key (same row → same path → re-runs overwrite in place),
  Appendix B sentinels, secret columns hashed, BYTEA content-addressed.
- `manifest.ts` — dry-run: plans every doc, writes nothing, emits a
  redacted manifest (counts + hash rollups only). Re-running over the same
  source yields the identical `manifestHash`.
- `verify.ts` — independent verifier. Imports nothing from the registry,
  so a mapper bug cannot certify its own output. Money is compared
  per-account/component (credit, debt, individual ledger entries,
  references) — never ledger-sum, which is false after merge/debt. Promo
  lifetime counter and surviving use rows are separate facts. Sentinels
  are compared by actual owner, not count. **Coverage is partial, not
  complete §8.3**: only 5 of the 15 Appendix B sentinel collections are
  checked (`neighborCodes`, `beachCodes`, `giftCardHashes`,
  `promoUseClaims`, `royaltyStorePurchases`); the other 10, per-collection
  counts/hash rollups vs the target, FK orphan scans, blob
  count/bytes/sha256 + generations, and the report artifact are not
  implemented yet. A green verifier report is not a §8.3 pass.

CLI: `scripts/migrate-to-firestore.mjs --dry-run` (the only mode; the
write path does not exist yet and the CLI refuses anything else).

## Resume semantics

A lost `REPEATABLE READ` connection loses its snapshot, and a saved
primary-key cursor cannot restore it. A copy therefore resumes only from
a **pinned immutable source image** (restored backup/clone), or restarts
the whole copy into a clean target. There is no mid-table resume. A
finished run re-run is a no-op verify.

## Run fencing

Every run carries a `runId` + fencing token issued by the lease holder.
Sweeps (deleting target docs absent from the source) may delete only doc
IDs owned by that run's manifest, only on a full run, and only while the
presented token matches the run that owns the target — a stale worker or
partial `--tables` run must never sweep another run's documents
(`assertSweepAllowed`). Orphan sweeps must also respect backups and
immutable blob versions (plan §9). The manifest carries only
`fencingTokenHash` (sha256 of the token), never the raw token, so the
printed manifest JSON is safe to share as the §8.3 report artifact.
Nullable path columns (`reports.reporter_id`, `pet_feed_log.feeder_id`,
both `ON DELETE SET NULL`) get deterministic unique fallback IDs
carrying the legacy row id, so preserved rows never crash the dry-run.

## Not in this skeleton

Firestore writes (BulkWriter), GCS blob upload, index/TTL application,
streaming reads, the rehearsal loop, cutover, and the remaining §8.3
verifier coverage listed above. Those land only after the Stage 1/2
evidence gates (plan §12).
