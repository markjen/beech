// Inventory lots (docs/FIRESTORE_MIGRATION.md §3.4, #330): grant rows that
// are identical in every provenance field — (user, item, source, expiry,
// purchase, unit trade-in value, royalty ref) — consolidate into one lot row
// whose quantity sums, so a trade-in's write count scales with lots, not
// units. Migration 56 backfills existing duplicates and adds the partial
// unique index `inventory_lot`; grant paths upsert against it with
// LOT_UPSERT below. The fragments here must match that index exactly or
// Postgres cannot infer the conflict target.
//
// What never consolidates, and why:
// - unique items (nautilus): unique_items is authoritative, one live row.
// - gift rows: each carries its giver row's royalty ref explicitly; they
//   stay per-unit (gift quantity is 1), so a traded gift reverses exactly
//   its own royalty component.
// - store-purchase rows (purchase_id set): bounded by purchases, already
//   quantity-aggregated per grant line; refund expiry/clawback key off
//   purchase_id and stay untouched.
// - creator credit-shop rows: units share their purchase's aggregated
//   royalty ref ('credit-agg:<uuid>', migration 57; legacy rows
//   'credit:<row id>'), grouped by unit value at grant, which excludes
//   them from the index predicate. Non-creator credit rows
//   (royalty_ref NULL, unit_cents set) consolidate freely: no royalty
//   exists or can later exist for them.
// - shop rows with neither purchase nor unit value (pet-adopt refunds):
//   outside the predicate, plain inserts as before.
//
// A consolidated lot keeps the earliest acquired_at: merged units trade in
// (newest-first) and gift out (oldest-first) as if acquired with the lot.
// Exception: reviving a lot spent to zero resets acquired_at to the new
// grant — none of the old units remain, so the lot must not sort as old.
// Unit value, purchase, expiry, source, and royalty ref are identical by
// construction, so trade-in value and refund clawback per purchase are
// exact; only ordering against *other* lots can shift.

/** Partial-index predicate of inventory_lot (migration 56). */
export const LOT_PREDICATE = `item_id <> 'nautilus' AND royalty_ref IS NULL AND (source IN ('pull', 'reward', 'event') OR (source = 'shop' AND purchase_id IS NULL AND unit_cents IS NOT NULL))`;

/** Append to a grant INSERT INTO inventory ... to merge into an identical lot. */
export const LOT_UPSERT = `ON CONFLICT (user_id, item_id, source, (COALESCE(expires_at, -1)), (COALESCE(purchase_id, -1)), (COALESCE(unit_cents, -1)), (COALESCE(royalty_ref, ''))) WHERE ${LOT_PREDICATE} DO UPDATE SET quantity = inventory.quantity + EXCLUDED.quantity, acquired_at = CASE WHEN inventory.quantity = 0 THEN EXCLUDED.acquired_at ELSE inventory.acquired_at END`;
