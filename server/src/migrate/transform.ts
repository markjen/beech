// Row -> document transform for the write path (plan §8.1, Appendix A/B).
//
// The registry owns paths/sentinels/secret+blob policy; this module owns
// the document DATA shape the Firestore BeechStore actually reads (the
// extraction waves committed camelCase shapes with a few snake_case
// NodeRow fields on the beach doc — see store/firestore.ts header).
// Generic rule: snake_case column -> camelCase field, coerced by catalog
// column type so pg (int8 as string) and PGlite (int8 as number) produce
// identical docs. Explicit overrides/aliases below are the exceptions the
// runtime shapes demand; derived counters/denorms that need cross-table
// aggregates are a second pass in write.ts, not here.
//
// Secrets (Apple refresh token, edit token, push endpoint/keys, claim
// targets) are written RAW into their docs — they are live credentials the
// cutover target needs — and are redacted from every manifest, report, and
// log line (canonicalDoc hashes them; plan §2.7). Blobs: beach/checkpoint
// sand lands in its sand/current subdoc as bytes; other BYTEA (submission
// assets, merch design) becomes a content-addressed blob reference
// {blobSha256, bytes, blobRef, generation} in the runtime namespace
// (blobStore.ts: submission-assets/merch-designs). generation is null
// until the write path uploads the object through a blob store and
// stamps the observed generation (write.ts); the verifier reconciles
// per-doc attachment, ref shape, and — with a blob store — object
// existence/hash/generation against the source.
import { createHash } from 'node:crypto';
import { blobBytes, type Row, type TableMapper } from './registry.js';
import type { DocData, PlannedDoc } from './target.js';

const camel = (col: string): string =>
  col.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** field-name overrides where the runtime shape is not plain camelCase */
const FIELD_OVERRIDES: Record<string, string> = {
  credit_cents: 'creditCents',
  creator_credit_debt_cents: 'debtCents',
};

/**
 * Snake_case aliases the runtime still reads (NodeRow projection on the
 * beach doc, users.created_at for isNewAccount). Written beside the
 * camelCase field with the same value; writers maintain both until the
 * readers move.
 */
const FIELD_ALIASES: Record<string, string[]> = {
  beach: ['owner_id', 'created_at', 'updated_at', 'on_shore', 'sections_rev'],
  users: ['created_at'],
};

const NUMERIC_TYPES = new Set([
  'bigint',
  'integer',
  'smallint',
  'real',
  'double precision',
  'numeric',
]);

function coerce(value: unknown, dataType: string | undefined, col: string): unknown {
  if (value === null || value === undefined) return null;
  if (dataType && NUMERIC_TYPES.has(dataType)) {
    const n = typeof value === 'bigint' ? Number(value) : Number(value);
    if (!Number.isFinite(n)) throw new Error(`column ${col}: non-finite numeric ${String(value)}`);
    if (Number.isInteger(n) && !Number.isSafeInteger(n)) {
      throw new Error(`column ${col}: integer ${String(value)} exceeds JS safe range; refusing lossy copy`);
    }
    return n;
  }
  if (dataType === 'boolean') return Boolean(value);
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map((v) => coerce(v, undefined, col));
  return value;
}

function blobRefDoc(value: unknown, table: string): DocData {
  const buf = blobBytes(value);
  const sha = createHash('sha256').update(buf).digest('hex');
  const namespace = table === 'merch_lines' ? 'merch-designs' : 'submission-assets';
  return {
    blobSha256: sha, bytes: buf.length,
    blobRef: `${namespace}/sha256/${sha}`, generation: null,
  };
}

/** sentinel doc data: {owner} plus the field the runtime reader expects */
function sentinelData(collection: string, owner: string, row: Row): DocData {
  const data: DocData = { owner };
  if (collection === 'neighborCodes') data.userId = owner;
  if (collection === 'beachCodes') data.beachId = owner;
  if (collection === 'merchPaymentIntents' || collection === 'merchStripeSessions') {
    data.orderId = owner;
  }
  if (collection === 'printKeys') {
    // Runtime printDesign resolves sentinel -> order line doc.
    data.orderId = row.order_id ?? null;
    data.lineId = String(row.id);
  }
  if (collection === 'checkpointSlots') {
    data.ownerId = row.owner_id ?? null;
    data.createdAt = row.created_at === null || row.created_at === undefined ? null : Number(row.created_at);
  }
  return data;
}

/**
 * Every doc one source row produces: the main doc, its sentinels, and a
 * sand subdoc where the shape splits bytes out. Deterministic paths come
 * from the registry; data shape from here.
 */
export function rowToDocs(
  mapper: TableMapper,
  row: Row,
  columnTypes: Record<string, string>,
): PlannedDoc[] {
  const blobs = new Set(mapper.blobColumns ?? []);
  const data: DocData = {};
  const extra: PlannedDoc[] = [];
  const path = mapper.docPath(row);

  for (const col of Object.keys(row)) {
    const raw = row[col];
    const field = FIELD_OVERRIDES[col] ?? camel(col);
    if (blobs.has(col)) {
      if (raw === null || raw === undefined) {
        data[field] = null;
        continue;
      }
      if ((mapper.table === 'beach' || mapper.table === 'checkpoints') && col === 'sand') {
        // Sand bytes live in the subdoc (plan §4.1/§4.5); the main doc
        // carries saved/metadata only, never the bytes.
        const buf = blobBytes(raw);
        extra.push({
          path: `${path}/sand/current`,
          data: {
            sand: buf,
            blobSha256: createHash('sha256').update(buf).digest('hex'),
            bytes: buf.length,
          },
        });
        continue;
      }
      data[field] = blobRefDoc(raw, mapper.table);
      continue;
    }
    data[field] = coerce(raw, columnTypes[col], col);
  }

  // Numeric legacy ids stay addressable (notes/merch lines/system
  // messages readers query legacyId; plan §4.1).
  if (typeof row.id === 'number' || (typeof row.id === 'string' && /^\d+$/.test(row.id) && columnTypes.id === 'bigint')) {
    data.legacyId = Number(row.id);
    data.id = Number(row.id);
  }

  for (const col of FIELD_ALIASES[mapper.table] ?? []) {
    if (col in row) data[col] = coerce(row[col], columnTypes[col], col);
  }

  if (mapper.table === 'beach') {
    // NodeRow: beach_name is the beach's name; `name` is the OWNER name
    // denorm, set by the derived pass in write.ts. Placeholder is null —
    // never the beach's own name, which a crash between copy and derived
    // pass (or a partial run) would leave masquerading as the owner.
    data.beach_name = row.name ?? null;
    data.name = null;
    data.saved = row.sand !== null && row.sand !== undefined;
    delete data.sand;
  }
  if (mapper.table === 'user_identities') {
    // Runtime identity doc is { provider, sub, userId, ... }
    // (firestore.ts identitySub reads `sub`); plain camelCase would
    // write providerSub and identitySub would return "undefined".
    // (users.provider_sub -> providerSub on the USER doc is correct.)
    data.sub = row.provider_sub ?? null;
    delete data.providerSub;
  }
  if (mapper.table === 'command_receipts') {
    // PG stores the outcome in result JSONB; Firestore money.credit
    // replay reads top-level `delta`. Lift it (result kept verbatim for
    // the other ops whose Firestore forms are still tracked gaps).
    const result = row.result;
    const parsed =
      typeof result === 'string'
        ? (() => {
            try {
              return JSON.parse(result) as Record<string, unknown>;
            } catch {
              return null;
            }
          })()
        : (result as Record<string, unknown> | null);
    if (parsed && typeof parsed === 'object' && 'delta' in parsed) {
      data.delta = Number(parsed.delta ?? 0);
    }
  }
  if (mapper.table === 'item_comments') {
    // Runtime comment doc is { commentId, userId, body, createdAt }
    // (firestore.ts header): the list orderBys commentId and delete
    // queries where('commentId','==',…), so a doc carrying only the
    // generic camelCase `id` vanishes from lists and cannot be deleted.
    data.commentId = String(row.id);
  }
  if (mapper.table === 'checkpoints') {
    // Runtime checkpoint shape reads fromBeachId (firestoreBlobs.ts);
    // generic camelCase would write fromBeach.
    data.fromBeachId = row.from_beach ?? null;
    delete data.fromBeach;
  }
  if (mapper.table === 'item_submissions') {
    // Registry/runtime commitment: hasPreview mirrors preview_bytes
    // presence (PG: (preview_bytes IS NOT NULL) AS has_preview; reader
    // does Boolean(d.hasPreview)). The bytes themselves land as the
    // previewBytes blob reference above.
    data.hasPreview = row.preview_bytes !== null && row.preview_bytes !== undefined;
  }
  if (mapper.table === 'inbox') {
    data.seq = Number(row.id);
    data.legacyId = Number(row.id);
  }
  if (mapper.table === 'star_first') {
    // active mirrors favorite existence; derived pass sets the true value.
    data.active = false;
  }
  if (mapper.table === 'neighbor_requests') {
    // fromOwnerId/toOwnerId denorms: derived pass (needs beach owners).
    data.fromOwnerId = null;
    data.toOwnerId = null;
  }
  if (mapper.table === 'trade_ins') {
    // purchaseId denorm from inventory: derived pass.
    data.purchaseId = null;
  }
  if (mapper.table === 'system_messages') {
    data.legacyId = Number(row.id);
  }
  if (
    (mapper.table === 'sessions' ||
      mapper.table === 'admin_sessions' ||
      mapper.table === 'account_link_codes' ||
      mapper.table === 'item_submission_sessions') &&
    row.expires_at !== null &&
    row.expires_at !== undefined
  ) {
    // TTL Timestamp beside the epoch-ms expiresAt the readers check.
    data.expireAt = new Date(Number(row.expires_at));
  }

  const docs: PlannedDoc[] = [{ path, data }, ...extra];
  for (const s of mapper.sentinels?.(row) ?? []) {
    docs.push({ path: s.path, data: sentinelData(s.path.split('/')[0], s.owner, row) });
  }
  return docs;
}
