// Postgres catalog/submissions commands (plan §3, #330 wave 4): SQL moved
// verbatim from itemCatalog.ts (comments, creatorForItem), itemSubmissions.ts
// (create/list/detail/review) and creatorCredit.ts (offers, price history).
// Form parsing/validation and HTTP mapping stay in those modules; only the
// database statements live here, executed on the same Db/tx the caller used.

import type { Db } from '../db.js';
import type {
  AdminSubmissionDetail, AdminSubmissionRow, Catalog, CreatorOffer,
  CreatorSubmissionRow, ItemComment,
} from './store.js';

const DAY = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFER_FIELDS = 'id, submitter_user_id, product_id, item_id, approved_price_cents, for_sale, status';

export function pgCatalog(db: Db): Omit<Catalog, 'issueSubmissionSession' | 'submissionSessionUser'> {
  return {
    // Verbatim from itemCatalog.listComments.
    listComments: async (_ctx, { itemId }) => {
      const rows = await db.query<{ id: string; user_id: string; name: string; body: string; created_at: string }>(
        `SELECT c.id, c.user_id, u.name, c.body, c.created_at FROM item_comments c
           JOIN users u ON u.id = c.user_id WHERE c.item_id = $1
          ORDER BY c.created_at DESC, c.id DESC LIMIT 100`,
        [itemId],
        'catalog.listComments',
      );
      return rows.map((r): ItemComment => ({ id: r.id, userId: r.user_id, name: r.name || 'Someone', body: r.body, createdAt: Number(r.created_at) }));
    },
    // Verbatim from itemCatalog.addComment (id minted by caller now).
    addComment: async (ctx, { itemId, commentId, userId, userName, body }) => {
      await db.query('INSERT INTO item_comments (id, item_id, user_id, body, created_at) VALUES ($1, $2, $3, $4, $5)', [commentId, itemId, userId, body, ctx.now], 'catalog.addComment');
      return { id: commentId, userId, name: userName || 'Someone', body, createdAt: ctx.now };
    },
    // Verbatim from itemCatalog.myCommentIds.
    myCommentIds: async (_ctx, { itemId, userId }) => {
      const rows = await db.query<{ id: string }>(
        'SELECT id FROM item_comments WHERE item_id = $1 AND user_id = $2',
        [itemId, userId],
        'catalog.myCommentIds',
      );
      return rows.map((r) => r.id);
    },
    // Verbatim from itemCatalog.deleteComment.
    deleteComment: async (_ctx, { itemId, commentId, userId }) => {
      if (!UUID_RE.test(commentId)) return false;
      const rows = await db.query(
        'DELETE FROM item_comments WHERE id = $1 AND item_id = $2 AND user_id = $3 RETURNING id',
        [commentId, itemId, userId],
        'catalog.deleteComment',
      );
      return rows.length > 0;
    },
    // Verbatim from itemCatalog.creatorForItem.
    creatorForItem: async (_ctx, { itemId }) => {
      const rows = await db.query<{ name: string; approved_price_cents: number | null }>(
        `SELECT u.name, s.approved_price_cents FROM item_submissions s
           JOIN users u ON u.id = s.submitter_user_id
          WHERE s.item_id = $1 AND s.status = 'approved'
          ORDER BY s.reviewed_at DESC NULLS LAST, s.created_at DESC LIMIT 1`,
        [itemId],
        'catalog.creatorForItem',
      );
      if (!rows[0]) return null;
      return { name: rows[0].name || 'Someone', priceCents: rows[0].approved_price_cents };
    },
    // Verbatim from itemSubmissions.createItemSubmission's transaction;
    // its two HTTP outcomes return as results for the wrapper to map.
    createSubmission: async (ctx, a) =>
      db.withTransaction(async (tx) => {
        const [user] = await tx.query<{ neighbor_code: string }>('SELECT neighbor_code FROM users WHERE id = $1 FOR UPDATE', [a.userId], 'catalog.createSubmission');
        if (!user) return 'no-user' as const;
        const [limit] = await tx.query('SELECT 1 FROM item_submissions WHERE submitter_user_id = $1 AND created_at > $2 LIMIT 1 OFFSET 9', [a.userId, ctx.now - DAY], 'catalog.createSubmission');
        if (limit) return 'rate-limited' as const;
        await tx.query(
          `INSERT INTO item_submissions (
            id, submitter_user_id, submitter_beach_code, name, slug, description, behavior, size_min, size_max,
            fixed_size, proposed_price_cents, proposed_frequency, frequency_note, asset_format, asset_filename, asset_mime,
            asset_bytes, asset_size, asset_summary, preview_mime, preview_bytes, terms_accepted, terms_version,
            terms_accepted_at, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,true,$22,$23,$23,$23)`,
          [a.id, a.userId, user.neighbor_code, a.item.name, a.item.slug, a.item.description, a.item.behavior, a.item.sizeMin, a.item.sizeMax,
            a.item.fixedSize, a.priceCents, a.frequency, a.item.frequencyNote, a.asset.format, a.asset.filename, a.asset.mime, a.asset.bytes,
            a.asset.bytes.length, JSON.stringify(a.asset.summary), a.preview?.mime ?? null, a.preview?.bytes ?? null, a.termsVersion, ctx.now],
          'catalog.createSubmission',
        );
        return 'created' as const;
      }),
    // Verbatim from itemSubmissions.creatorSubmissions.
    creatorSubmissions: async (_ctx, { userId }) =>
      db.query<CreatorSubmissionRow>(
        `SELECT id, name, status, approved_item->>'name' AS approved_name, approved_price_cents, for_sale, approved_frequency,
                sales_count, total_credit_earned_cents, created_at
           FROM item_submissions WHERE submitter_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`,
        [userId],
        'catalog.creatorSubmissions',
      ),
    // Verbatim from itemSubmissions.adminSubmissions.
    adminSubmissions: async (_ctx, { status, offset }) =>
      db.query<AdminSubmissionRow>(
        `SELECT id, name, status, submitter_beach_code, proposed_price_cents, proposed_frequency, created_at
           FROM item_submissions WHERE status = $1 ORDER BY created_at DESC, id DESC LIMIT 26 OFFSET $2`,
        [status, offset],
        'catalog.adminSubmissions',
      ),
    // Verbatim from itemSubmissions.adminSubmission.
    adminSubmission: async (_ctx, { id }) =>
      (await db.query<AdminSubmissionDetail>(
        `SELECT id, submitter_beach_code, name, slug, description, behavior, size_min, size_max, fixed_size,
                proposed_price_cents, proposed_frequency, frequency_note, asset_format, asset_filename, asset_size,
                asset_summary, (preview_bytes IS NOT NULL) AS has_preview, terms_version, terms_accepted_at,
                status, approved_price_cents, for_sale, approved_frequency, approved_item, product_id, item_id, replacement_filename,
                admin_note, sales_count, total_credit_earned_cents, reviewed_by, reviewed_at
           FROM item_submissions WHERE id = $1`, [id], 'catalog.adminSubmission',
      ))[0] ?? null,
    // Verbatim from itemSubmissions.reviewSubmission's locked previous read.
    submissionLink: async (_ctx, { id }) =>
      (await db.query<{ product_id: string | null; item_id: string | null }>(
        'SELECT product_id, item_id FROM item_submissions WHERE id = $1 FOR UPDATE', [id], 'catalog.submissionLink',
      ))[0] ?? null,
    // Verbatim from itemSubmissions.reviewSubmission's writes; the 23505
    // product-link race returns 'product-taken' for the wrapper's 409.
    // Note: as before, a 23505 inside the caller's ambient transaction
    // leaves it aborted — the wrapper throws and the tx rolls back,
    // exactly the old behavior.
    applyReview: async (ctx, { id, actor, adminNote, decision }) => {
      if (decision.status === 'rejected') {
        await db.query(
          `UPDATE item_submissions SET status = $2, admin_note = $3, reviewed_by = $4, reviewed_at = $5, updated_at = $5
           WHERE id = $1`, [id, decision.status, adminNote, actor, ctx.now], 'catalog.applyReview',
        );
        if (decision.hadProduct) await db.query(
          'INSERT INTO creator_price_history (submission_id, price_cents, changed_at) VALUES ($1, NULL, $2)', [id, ctx.now], 'catalog.applyReview',
        );
        return 'applied' as const;
      }
      try {
        await db.query(
          `UPDATE item_submissions SET status = $2, approved_item = $3, approved_price_cents = $4, approved_frequency = $5,
             product_id = $6, item_id = $7,
             replacement_filename = COALESCE($9, replacement_filename), replacement_bytes = COALESCE($10, replacement_bytes),
             admin_note = $11, reviewed_by = $12, reviewed_at = $8, updated_at = $8, for_sale = $13
           WHERE id = $1`,
          [id, decision.status, JSON.stringify(decision.item), decision.priceCents, decision.frequency, decision.productId, decision.itemId, ctx.now,
            decision.replacement?.filename ?? null, decision.replacement?.bytes ?? null, adminNote, actor, decision.forSale],
          'catalog.applyReview',
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') return 'product-taken' as const;
        throw err;
      }
      if (decision.productId) await db.query(
        'INSERT INTO creator_price_history (submission_id, price_cents, changed_at) VALUES ($1, $2, $3)',
        // royalties on app-store receipts price from here; free and off-sale earn none
        [id, decision.forSale && decision.priceCents ? decision.priceCents : null, ctx.now],
        'catalog.applyReview',
      );
      return 'applied' as const;
    },
    // Verbatim from creatorCredit.creatorOffers.
    offers: async () => db.query<CreatorOffer>(`SELECT ${OFFER_FIELDS} FROM item_submissions WHERE product_id IS NOT NULL`, [], 'catalog.offers'),
    // Verbatim from creatorCredit.creatorOffer (product-shape guard stays
    // in the wrapper, which knows the Product).
    offerForProduct: async (_ctx, { productId, itemId, lock }) =>
      (await db.query<CreatorOffer>(
        `SELECT ${OFFER_FIELDS} FROM item_submissions
          WHERE product_id = $1 AND item_id = $2${lock ? ' FOR NO KEY UPDATE' : ''}`,
        [productId, itemId],
        'catalog.offerForProduct',
      ))[0] ?? null,
    // Verbatim from creatorCredit.awardCheckoutCreatorCredit's offer read.
    offerById: async (_ctx, { submissionId, lock }) =>
      (await db.query<CreatorOffer>(
        `SELECT ${OFFER_FIELDS} FROM item_submissions WHERE id = $1${lock ? ' FOR NO KEY UPDATE' : ''}`,
        [submissionId],
        'catalog.offerById',
      ))[0] ?? null,
    // Verbatim from creatorCredit.nativeSalePrice.
    priceAt: async (_ctx, { submissionId, purchasedAt }) => {
      const [revision] = await db.query<{ price_cents: number | null }>(
        `SELECT price_cents FROM creator_price_history WHERE submission_id = $1 AND changed_at <= $2
          ORDER BY changed_at DESC, id DESC LIMIT 1`, [submissionId, purchasedAt], 'catalog.priceAt',
      );
      return revision?.price_cents ?? 0;
    },
  };
}
