// Postgres BeechStore (plan §3.2): method bodies are the existing SQL moved
// verbatim, executed on the same Db/tx the handler used — a pure refactor
// when call sites migrate, behavior-identical by construction.
//
// Implemented: the Stage 1 exemplars (beaches.byCode, money.balance,
// money.credit — the debt-first credit CTE from bucksDb.creditBalance,
// balance+ledger in one statement), Stage 3 wave 1 reads (beaches.byId,
// accounts.sessionUser, readModels.voteCounts), wave 2 beaches/social
// (beaches.star/unstar/listFavorites/linkNeighbors, readModels.voteCount/
// myVote/toggleVote), wave 3 comms (inbox/inboxSummary/markRead/
// appendInbox/foldDay/block/unblock/listBlocks/isBlocked/reportNote),
// wave 3 economy/money (economy.giftItem/tradeIn,
// money.clawBack/claimCreditPurchase/creditPurchaseReceipt — pgEconomy.ts),
// wave 4 accounts/auth (identity/session/profile/link-code/edit-session
// — pgAccounts.ts), wave 4 catalog (comments/submissions/offers/price
// history — pgCatalog.ts), wave 5 payments/webhooks (store/web/Steam
// settle, refund obligations, promo/gift-card — pgPayments.ts) and wave 5
// save/editor + inventory reads (loadSand/saveSand/saveSections/lease/
// section+pier counts, inventory/tradeBag/ownedCounts/itemsElsewhere/
// placedShort — pgSave.ts), wave 5 merch + admin (order queue
// claim/complete/fail + tick sweep — pgMerch.ts; user search/detail,
// audit, note suspension — pgAdmin.ts), wave 6 gameplay (pets
// aggregate — pgPets.ts; readModels.leaderboard — pgBeaches.ts),
// wave 7 push + live + shore (subscribe/unsubscribe, notify prefs,
// claim/recheck/complete, tick candidates — pgPush.ts; live-sim
// catch-up/here/viewed/status, shore lists/search/counts/images/
// random/sitemap, copy provenance, share meta, unique finders —
// pgShore.ts), and wave 8 admin remainder + money.ledger
// (pgAdmin.ts), whose call sites are migrated.
// pgShore.ts), and wave 9a app gameplay part 1 (checkpoints/castle
// designs, pulls/dig/guide/referrals, unique claim, submission
// sessions — pgGameplay.ts), and wave 9b final extractable remainder
// (player lock, dev age/grant, away, neighbor requests/unlink, code
// rotation, pier land/lift, copy, owned totals — pgFinal.ts), whose
// call sites are migrated. Everything else throws
// NotImplementedError; NOT_IMPLEMENTED_COMMANDS
// is the tracked list later waves shrink.

import type { Db } from '../db.js';
import { INBOX_KEEP, INBOX_READ_TTL_MS } from '../inbox.js';
import { lockPush, pgPush } from './pgPush.js';
import { BEACH, NODE, normalizeCode, type NodeRow } from '../shore.js';
import { stubArea } from './stubs.js';
import {
  pgClaimCreditPurchase, pgCreditPurchaseReceipt, pgGiftItem, pgMoneyClawBack, pgMoneyCredit, pgTradeIn,
} from './pgEconomy.js';
import {
  pgAppleRevocationTokens, pgAttachIdentity, pgCheckEditSession, pgClaimEditSession,
  pgConsumeLinkCode, pgCreateAccount, pgEndSession, pgEnsureHomeBeach, pgFindByIdentity,
  pgGetProfile, pgIdentitySub, pgIssueLinkCode, pgListIdentities, pgListSessions, pgLookupLinkCode,
  pgPruneExpiredSessions, pgRefreshProviderName, pgRefreshVerifiedEmail, pgStartSession,
  pgStoreAppleRefreshToken, pgUpdateProfile,
} from './pgAccounts.js';
import {
  pgAllowance, pgBeachCount, pgBeachRating, pgCreateBeach, pgDeleteMine,
  pgIsNewAccount, pgLinkedNeighbor, pgListMine, pgPublicAnchor,
  pgLeaderboard, pgResolveMine, pgShoreWalk, pgUpdateMine, pgVisitBeach,
} from './pgBeaches.js';
export { FIRESTORE_NOT_IMPLEMENTED_COMMANDS, NOT_IMPLEMENTED_COMMANDS } from './stubs.js';
import { pgCatalog } from './pgCatalog.js';
import { pgPayments } from './pgPayments.js';
import {
  pgGiveUpLease, pgInventory, pgItemsElsewhere, pgLeaseState, pgLoadSand,
  pgOwnedCounts, pgPierCounts, pgPlacedShort, pgSaveSand, pgSaveSections,
  pgSectionCounts, pgTakeLease, pgTradeBag,
} from './pgSave.js';
import { pgMerch } from './pgMerch.js';
import { pgPets } from './pgPets.js';
import { pgLiveShore, pgShoreReads } from './pgShore.js';
import { pgAdmin } from './pgAdmin.js';
import { pgCastleDesigns, pgCheckpoints, pgGameplayEconomy, pgSubmissionSessions } from './pgGameplay.js';
import { pgExecuteMerge, pgPlanMerge } from './pgMerge.js';
import { pgFinalAccounts, pgFinalBeaches, pgFinalEconomy } from './pgFinal.js';
import { pgDeleteAccount, pgDeleteBeach, pgSendSystemMessage } from './pgDelete.js';
import type { BeechStore, CommandContext, InboxEntry, InboxSummary, UnitOfWork } from './store.js';

// Verbatim from inboxSummary (app.ts): unread excludes blocked actors,
// latest is the newest visible row — filter before limit (§2.7).
async function inboxSummaryPg(db: Db, userId: string): Promise<InboxSummary> {
  const rows = await db.query<{ unread: string; id: string | null; kind: string | null; name: string | null }>(
    `SELECT (SELECT COUNT(*) FROM inbox i WHERE i.user_id = $1 AND i.read_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker_id = $1 AND k.blocked_id = i.actor_id)) AS unread,
            l.id, l.kind, u.name
       FROM (SELECT 1) one
       LEFT JOIN LATERAL (
         SELECT i.id, i.kind, i.actor_id FROM inbox i
          WHERE i.user_id = $1 AND NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker_id = $1 AND k.blocked_id = i.actor_id)
          ORDER BY i.id DESC LIMIT 1
       ) l ON true
       LEFT JOIN users u ON u.id = l.actor_id`,
    [userId],
    'comms.inboxSummary',
  );
  const r = rows[0];
  return {
    unread: Number(r?.unread ?? 0),
    latest: r?.id ? { id: Number(r.id), kind: r.kind!, name: r.name?.trim() || null } : null,
  };
}

export function createPgStore(db: Db): BeechStore {
  const store: BeechStore = {
    accounts: {
      ...stubArea('accounts'),
      // Wave 4 accounts/auth: verbatim SQL in pgAccounts.ts.
      findByIdentity: (ctx, a) => pgFindByIdentity(db, ctx, a),
      createAccount: (ctx, a) => pgCreateAccount(db, ctx, a),
      ensureHomeBeach: (ctx, a) => pgEnsureHomeBeach(db, ctx, a),
      refreshProviderName: (ctx, a) => pgRefreshProviderName(db, ctx, a),
      refreshVerifiedEmail: (ctx, a) => pgRefreshVerifiedEmail(db, ctx, a),
      startSession: (ctx, a) => pgStartSession(db, ctx, a),
      pruneExpiredSessions: (ctx, a) => pgPruneExpiredSessions(db, ctx, a),
      listSessions: (ctx, a) => pgListSessions(db, ctx, a),
      endSession: (ctx, a) => pgEndSession(db, ctx, a),
      getProfile: (ctx, a) => pgGetProfile(db, ctx, a),
      updateProfile: (ctx, a) => pgUpdateProfile(db, ctx, a),
      attachIdentity: (ctx, a) => pgAttachIdentity(db, ctx, a),
      listIdentities: (ctx, a) => pgListIdentities(db, ctx, a),
      identitySub: (ctx, a) => pgIdentitySub(db, ctx, a),
      storeAppleRefreshToken: (ctx, a) => pgStoreAppleRefreshToken(db, ctx, a),
      appleRevocationTokens: (ctx, a) => pgAppleRevocationTokens(db, ctx, a),
      issueLinkCode: (ctx, a) => pgIssueLinkCode(db, ctx, a),
      lookupLinkCode: (ctx, a) => pgLookupLinkCode(db, ctx, a),
      consumeLinkCode: (ctx, a) => pgConsumeLinkCode(db, ctx, a),
      claimEditSession: (ctx, a) => pgClaimEditSession(db, ctx, a),
      planMerge: (ctx, a) => pgPlanMerge(db, ctx, a),
      executeMerge: (ctx, a) => pgExecuteMerge(db, ctx, a),
      deleteAccount: (ctx, a) => pgDeleteAccount(db)(ctx, a),
      checkEditSession: (ctx, a) => pgCheckEditSession(db, ctx, a),
      // Verbatim from requireUser (app.ts): session row joined to its user.
      // Expiry is the caller's call against its clock, as today.
      sessionUser: async (_ctx, { tokenHash }) => {
        const rows = await db.query<{ id: string; name: string; expires_at: string }>(
          'SELECT u.id, u.name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.session_generation = u.session_generation AND u.deletion_state IS NULL',
          [tokenHash],
          'accounts.sessionUser',
        );
        const row = rows[0];
        return row ? { id: row.id, name: row.name, expiresAt: Number(row.expires_at) } : null;
      },
      isNewAccount: (ctx, a) => pgIsNewAccount(db, ctx, a),
      ...pgFinalAccounts(db),
    } as BeechStore['accounts'],
    beaches: {
      ...stubArea('beaches'),
      ...pgLiveShore(db),
      // Verbatim from shoreGraph().nodeByCode (shore.ts), incl. code
      // normalization and the 6-char guard.
      byCode: async (_ctx, { code: raw }) => {
        const code = normalizeCode(raw ?? '');
        if (code.length !== 6) return null;
        return (await db.query<NodeRow>(`SELECT ${NODE} FROM ${BEACH} WHERE b.code = $1`, [code], 'shore.nodeByCode'))[0] ?? null;
      },
      // Verbatim from shoreGraph().nodeById (shore.ts).
      byId: async (_ctx, { beachId }) =>
        (await db.query<NodeRow>(`SELECT ${NODE} FROM ${BEACH} WHERE b.id = $1`, [beachId], 'shore.nodeById'))[0] ?? null,
      // Verbatim from PUT /favorites/:code (app.ts): favorite + star_first
      // + folded owner inbox row in one statement. ctx.now is the caller's
      // clock reading (was `at`), day its UTC fold key.
      star: async (ctx, { userId, beachId, ownerId, day }) => {
        await db.query(
          `WITH f AS (INSERT INTO favorites (user_id, beach_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING),
                s AS (INSERT INTO star_first (user_id, beach_id, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1)
           INSERT INTO inbox (user_id, kind, actor_id, beach_id, day, created_at)
           SELECT $4, 'star', $1, $2, $5, $3 FROM s
            WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $4 AND blocked_id = $1)
           ON CONFLICT (user_id, kind, beach_id, day) WHERE day IS NOT NULL
           DO UPDATE SET id = EXCLUDED.id, count = inbox.count + 1, actor_id = EXCLUDED.actor_id, created_at = EXCLUDED.created_at, read_at = NULL`,
          [userId, beachId, ctx.now, ownerId, day],
          'beaches.star',
        );
      },
      // Verbatim from DELETE /favorites/:code (app.ts).
      unstar: async (_ctx, { userId, beachId }) => {
        await db.query('DELETE FROM favorites WHERE user_id = $1 AND beach_id = $2', [userId, beachId], 'beaches.unstar');
      },
      // Verbatim from GET /favorites (app.ts).
      listFavorites: async (_ctx, { userId }) =>
        db.query<NodeRow>(
          `SELECT ${NODE}
             FROM favorites f JOIN ${BEACH} ON b.id = f.beach_id
            WHERE f.user_id = $1 ORDER BY f.created_at DESC LIMIT 200`,
          [userId],
          'beaches.listFavorites',
        ),
      // Verbatim from link() (app.ts), with its two fail(409)s returned as
      // outcomes for the handler to map back to the same messages. One
      // transaction holding both beaches' locks in id order, so an accept
      // and an ask crossing can't end up neighbors on both sides
      // (specs/tla/Neighbors.tla, LinkedOnce); the table's keys catch a
      // side taken in the meantime. Nested transact joins the ambient tx.
      linkNeighbors: async (ctx, { a, side, b }) => {
        const opposite = side === 'left' ? 'right' : 'left';
        // 'already' throws inside the tx (as fail(409) did) and maps to
        // its outcome outside; it writes nothing before the throw, so a
        // composed ambient tx is left healthy. 'taken' is handled at the
        // savepoint below.
        const outcome = (o: 'already') => Object.assign(new Error(o), { outcome: o });
        try {
          return await db.withTransaction(async (tx) => {
            for (const id of [a, b].sort()) await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [id], 'beaches.linkNeighbors');
            const paired = await tx.query('SELECT 1 FROM neighbors WHERE beach_id = $1 AND neighbor_beach_id = $2', [a, b], 'beaches.linkNeighbors');
            if (paired.length) throw outcome('already');
            // Savepoint around the paired insert: a unique violation
            // aborts the whole transaction in Postgres, so without it a
            // 'taken' outcome swallowed under transact would leave the
            // ambient tx poisoned (25P02 on the next query, or COMMIT
            // silently rolling back the outer writes). Rolling back to
            // the savepoint un-aborts it, so 'taken' returns as an
            // outcome and outer writes survive; standalone, the tx then
            // commits having written nothing.
            await tx.query('SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
            try {
              await tx.query(
                `WITH l1 AS (INSERT INTO neighbors (beach_id, side, neighbor_beach_id, created_at) VALUES ($1, $2, $3, $5) RETURNING 1),
                      l2 AS (INSERT INTO neighbors (beach_id, side, neighbor_beach_id, created_at) VALUES ($3, $4, $1, $5) RETURNING 1)
                 SELECT (SELECT COUNT(*) FROM l1) + (SELECT COUNT(*) FROM l2) AS n`,
                [a, side, b, opposite, ctx.now],
                'beaches.linkNeighbors',
              );
            } catch (e) {
              if ((e as { code?: string }).code !== '23505') throw e;
              await tx.query('ROLLBACK TO SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
              await tx.query('RELEASE SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
              return 'taken' as const;
            }
            await tx.query('RELEASE SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
            // requests that can't happen any more: these two, and anyone else
            // asking for the sides now taken
            await tx.query(
              `DELETE FROM neighbor_requests
                WHERE (from_beach = $1 AND (side = $2 OR to_beach = $3)) OR (from_beach = $3 AND (side = $4 OR to_beach = $1))
                   OR (to_beach = $1 AND side = $4) OR (to_beach = $3 AND side = $2)`,
              [a, side, b, opposite],
              'beaches.linkNeighbors',
            );
            return 'linked' as const;
          });
        } catch (e) {
          const o = (e as { outcome?: 'already' }).outcome;
          if (o) return o;
          throw e;
        }
      },
      create: (ctx, a) => pgCreateBeach(db, ctx, a),
      updateMine: (_ctx, a) => pgUpdateMine(db, a),
      deleteMine: (ctx, a) => pgDeleteMine(db, ctx, a),
      listMine: (_ctx, { userId }) => pgListMine(db, userId),
      allowance: (ctx, { userId }) => pgAllowance(db, ctx, userId),
      count: (_ctx, { userId }) => pgBeachCount(db, userId),
      resolveMine: (_ctx, a) => pgResolveMine(db, a),
      linkedNeighbor: (_ctx, { beachId, side }) => pgLinkedNeighbor(db, beachId, side),
      // Wave 5 save/editor: verbatim SQL in pgSave.ts.
      loadSand: (_ctx, { beachId, includeSand }) => pgLoadSand(db, beachId, includeSand),
      saveSand: (ctx, a) => pgSaveSand(db, ctx, a),
      saveSections: (ctx, a) => pgSaveSections(db, ctx, a),
      sectionCounts: (ctx, a) => pgSectionCounts(db, ctx, a),
      pierCounts: (ctx, { userId }) => pgPierCounts(db, ctx, userId),
      takeLease: (ctx, a) => pgTakeLease(db, ctx, a),
      giveUpLease: (_ctx, a) => pgGiveUpLease(db, a),
      leaseState: (_ctx, { beachId }) => pgLeaseState(db, beachId),
      // Wave 9a: checkpoints + castle designs (pgGameplay.ts).
      ...pgCheckpoints(db),
      ...pgCastleDesigns(db),
      // Wave 9b final remainder (pgFinal.ts).
      ...pgFinalBeaches(db),
    } as BeechStore['beaches'],
    economy: {
      ...stubArea('economy'),
      inventory: (ctx, { userId }) => pgInventory(db, ctx, userId),
      tradeBag: (ctx, { userId }) => pgTradeBag(db, ctx, userId),
      ownedCounts: (ctx, { userId }) => pgOwnedCounts(db, ctx, userId),
      itemsElsewhere: (_ctx, a) => pgItemsElsewhere(db, a),
      placedShort: (ctx, a) => pgPlacedShort(db, ctx, a),
      giftItem: (ctx, a) => pgGiftItem(db, ctx, a),
      tradeIn: (ctx, a) => pgTradeIn(db, ctx, a),
      // Wave 9a: pulls/dig/guide/referrals (pgGameplay.ts).
      ...pgGameplayEconomy(db),
      ...pgFinalEconomy(db),
    } as BeechStore['economy'],
    money: {
      ...stubArea('money'),
      // Missing user -> {0, 0}: deliberate contract, see store.ts.
      balance: async (_ctx, { userId }) => {
        const rows = await db.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1',
          [userId],
          'money.balance',
        );
        return {
          creditCents: Number(rows[0]?.credit_cents ?? 0),
          debtCents: Number(rows[0]?.creator_credit_debt_cents ?? 0),
        };
      },
      // Verbatim SQL in pgEconomy.pgCredit/pgClawBack (bucksDb now
      // delegates there too, so there is one copy); the pgMoney* forms
      // additionally bind ctx.requestId through command_receipts,
      // matching the Firestore receipt contract.
      // Verbatim from ledger.ts ledgerOf (which now delegates here):
      // newest rows with product/traded/inviter enrichment.
      ledger: async (_ctx, { userId, limit }) => {
        return db.query(
          `SELECT l.id, l.kind, l.amount_cents, l.ref, l.created_at,
                  p.product_id,
                  (SELECT SUM(t.quantity) FROM trade_ins t
                    WHERE l.kind = 'trade_in' AND t.user_id = l.user_id AND t.item_id = l.ref AND t.created_at = l.created_at) AS traded,
                  u.name AS who
             FROM credit_ledger l
             LEFT JOIN purchases p ON l.kind IN ('pack', 'pack_refund') AND l.ref = 'purchase:' || p.id::text
             LEFT JOIN users u ON l.kind = 'invite_bonus'
                              AND u.id::text = substring(l.ref FROM '^invited(?:_by)?:(.*)$')
            WHERE l.user_id = $1
            ORDER BY l.created_at DESC, l.id DESC
            LIMIT $2`,
          [userId, limit],
          'money.ledger',
        );
      },
      credit: (ctx, a) => pgMoneyCredit(db, ctx, a),
      clawBack: (ctx, a) => pgMoneyClawBack(db, ctx, a),
      creditPurchaseReceipt: (ctx, a) => pgCreditPurchaseReceipt(db, ctx, a),
      claimCreditPurchase: (ctx, a) => pgClaimCreditPurchase(db, ctx, a),
      ...pgPayments(db, (tx) => createPgStore(tx)),
    } as BeechStore['money'],
    merch: pgMerch(db),
    pets: pgPets(db),
    comms: {
      ...stubArea('comms'),
      ...pgPush(db),
      // Verbatim from GET /inbox (app.ts): trim, then newest-first page
      // with blocked actors filtered before LIMIT, then the summary.
      // Entry mapping verbatim; rating enrichment stays in the handler.
      inbox: async (ctx, { userId, beforeSeq = 0, limit = 30 }) => {
        await db.query(
          `DELETE FROM inbox WHERE user_id = $1 AND (
             (read_at IS NOT NULL AND created_at < $2)
             OR id < (SELECT MIN(id) FROM (SELECT id FROM inbox WHERE user_id = $1 ORDER BY id DESC LIMIT $3) keep)
           )`,
          [userId, ctx.now - INBOX_READ_TTL_MS, INBOX_KEEP],
          'comms.inbox',
        );
        const rows = await db.query<{
          id: string; kind: string; actor_id: string | null; actor_name: string | null; actor_code: string | null;
          beach_id: string | null; beach_code: string | null; beach_name: string | null; item_id: string | null; shells: number | null;
          note_id: string | null; note: string | null; note_hidden: string | null; count: number; payload: Record<string, unknown>;
          created_at: string; read_at: string | null;
        }>(
          `SELECT i.id, i.kind, i.actor_id, u.name AS actor_name, h.code AS actor_code,
                  i.beach_id, b.code AS beach_code, b.name AS beach_name, i.item_id, i.shells,
                  i.note_id, n.body AS note, n.hidden_at AS note_hidden, i.count, i.payload, i.created_at, i.read_at
             FROM inbox i
             LEFT JOIN users u ON u.id = i.actor_id
             LEFT JOIN beach h ON h.id = i.actor_id
             LEFT JOIN beach b ON b.id = i.beach_id
             LEFT JOIN notes n ON n.id = i.note_id
            WHERE i.user_id = $1 AND ($2::bigint = 0 OR i.id < $2::bigint)
              AND NOT EXISTS (SELECT 1 FROM blocks k WHERE k.blocker_id = $1 AND k.blocked_id = i.actor_id)
            ORDER BY i.id DESC LIMIT $3`,
          [userId, Number.isSafeInteger(beforeSeq) && beforeSeq > 0 ? beforeSeq : 0, limit],
          'comms.inbox',
        );
        const entries: InboxEntry[] = rows.map((r) => ({
          id: Number(r.id),
          kind: r.kind,
          // a deleted sender: no name, no code (the app says "a former visitor")
          from: r.actor_id ? { name: r.actor_name?.trim() || 'Someone', code: r.actor_code } : null,
          beach: r.beach_code ? { code: r.beach_code, name: r.beach_name || null } : null,
          beachId: r.beach_id,
          item: r.item_id,
          shells: r.shells === null ? null : Number(r.shells),
          note: r.note_id ? (r.note_hidden ? { id: Number(r.note_id), removed: true as const } : { id: Number(r.note_id), text: r.note }) : null,
          count: Number(r.count),
          payload: r.payload ?? {},
          at: Number(r.created_at),
          read: r.read_at !== null,
        }));
        return { ...(await inboxSummaryPg(db, userId)), entries };
      },
      inboxSummary: async (_ctx, { userId }) => inboxSummaryPg(db, userId),
      // Verbatim from POST /inbox/read (app.ts). upToSeq is the row id an
      // old client acked; a fold landing after its page has a higher id
      // (the fold upsert bumps id), so it stays unread.
      markRead: async (ctx, { userId, upToSeq }) => {
        await db.query('UPDATE inbox SET read_at = $3 WHERE user_id = $1 AND id <= $2 AND read_at IS NULL', [userId, upToSeq, ctx.now], 'comms.markRead');
        return inboxSummaryPg(db, userId);
      },
      // Verbatim from inboxRow (app.ts).
      appendInbox: async (ctx, { userId, kind, actorId, beachId, payload = {} }) => {
        await db.query('INSERT INTO inbox (user_id, kind, actor_id, beach_id, payload, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [
          userId,
          kind,
          actorId,
          beachId,
          JSON.stringify(payload),
          ctx.now,
        ], 'comms.appendInbox');
      },
      // The day-fold upsert from beaches.star / the visit rating fold,
      // standalone: repeat folds bump id (fresh seq), count, latest
      // actor, reopen unread. With respectBlock, a blocked actor's fold
      // is suppressed entirely (star semantics).
      foldDay: async (ctx, { userId, kind, actorId, beachId, day, respectBlock = false }) => {
        await db.query(
          `INSERT INTO inbox (user_id, kind, actor_id, beach_id, day, created_at)
           SELECT $1, $2, $3, $4, $5, $6
            WHERE NOT $7::boolean OR NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $3)
           ON CONFLICT (user_id, kind, beach_id, day) WHERE day IS NOT NULL
           DO UPDATE SET id = EXCLUDED.id, count = inbox.count + 1, actor_id = EXCLUDED.actor_id, created_at = EXCLUDED.created_at, read_at = NULL`,
          [userId, kind, actorId, beachId, day, ctx.now, respectBlock],
          'comms.foldDay',
        );
      },
      // Verbatim from POST /notes/:id/report (app.ts); the 404 mapping
      // and event log stay in the handler.
      reportNote: async (ctx, { userId, noteId, reason }) => {
        const note = (await db.query<{ to_id: string }>('SELECT to_id FROM notes WHERE id = $1', [noteId], 'comms.reportNote'))[0];
        if (!note || note.to_id !== userId) return 'not-found' as const;
        await db.query(
          `INSERT INTO reports (reporter_id, note_id, reason, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (reporter_id, note_id) DO NOTHING`,
          [userId, noteId, reason.slice(0, 200), ctx.now],
          'comms.reportNote',
        );
        return 'reported' as const;
      },
      // Verbatim from PUT /blocks/:code (app.ts) minus beach-code
      // resolution: under the push lock, so this serializes against a
      // push claim and its pre-dispatch recheck; their pending neighbor
      // requests go too. Unread excludes blocked actors in the summary
      // query, so the count drops in the same step. created_at is
      // sampled after the lock (ctx.nowAfterLock), as clock() was inside
      // the transaction before extraction — listBlocks orders by it, so
      // it must reflect lock acquisition, not call time.
      block: async (ctx, { userId, blockedId }) => {
        await db.withTransaction(async (tx) => {
          await lockPush(tx, userId);
          await tx.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
            userId,
            blockedId,
            ctx.nowAfterLock?.() ?? ctx.now,
          ], 'comms.block');
        });
        await db.query(
          `DELETE FROM neighbor_requests r USING beach f, beach t
            WHERE f.id = r.from_beach AND t.id = r.to_beach AND f.owner_id = $2 AND t.owner_id = $1`,
          [userId, blockedId],
          'comms.block',
        );
      },
      // Verbatim from DELETE /blocks/:code (app.ts).
      unblock: async (_ctx, { userId, blockedId }) => {
        await db.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [userId, blockedId], 'comms.unblock');
      },
      // Verbatim from GET /blocks (app.ts).
      listBlocks: async (_ctx, { userId }) => {
        const rows = await db.query<{ name: string; code: string | null }>(
          `SELECT u.name, h.code FROM blocks k JOIN users u ON u.id = k.blocked_id LEFT JOIN beach h ON h.id = k.blocked_id
            WHERE k.blocker_id = $1 ORDER BY k.created_at DESC`,
          [userId],
          'comms.listBlocks',
        );
        return rows.map((r) => ({ name: r.name?.trim() || 'Someone', code: r.code }));
      },
      // Verbatim from blocked() (app.ts).
      isBlocked: async (_ctx, { userId, actorId }) =>
        (await db.query('SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [userId, actorId], 'comms.isBlocked')).length > 0,
      visitBeach: (ctx, a) => pgVisitBeach(db, ctx, a, (tx) => createPgStore(tx)),
    } as BeechStore['comms'],
    catalog: { ...pgCatalog(db), ...pgSubmissionSessions(db) } as BeechStore['catalog'],
    readModels: {
      ...stubArea('readModels'),
      ...pgShoreReads(db),
      // Verbatim from itemCatalog.voteCounts.
      voteCounts: async () => {
        const rows = await db.query<{ item_id: string; n: string }>(
          'SELECT item_id, COUNT(*) AS n FROM item_votes GROUP BY item_id',
          [],
          'readModels.voteCounts',
        );
        const out: Record<string, number> = {};
        for (const r of rows) out[r.item_id] = Number(r.n);
        return out;
      },
      // Verbatim from itemCatalog.voteCount.
      voteCount: async (_ctx: CommandContext, { itemId }: { itemId: string }) => {
        const rows = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM item_votes WHERE item_id = $1', [itemId], 'readModels.voteCount');
        return Number(rows[0]?.n ?? 0);
      },
      // Verbatim from itemCatalog.myVote.
      myVote: async (_ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) => {
        const rows = await db.query('SELECT 1 FROM item_votes WHERE item_id = $1 AND user_id = $2', [itemId, userId], 'readModels.myVote');
        return rows.length > 0;
      },
      // Verbatim from itemCatalog.toggleVote, incl. its transaction (and
      // today's concurrent-toggle collapse; see store.ts D12 note).
      toggleVote: async (ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) =>
        db.withTransaction(async (tx) => {
          const [existing] = await tx.query('SELECT 1 FROM item_votes WHERE item_id = $1 AND user_id = $2', [itemId, userId], 'readModels.toggleVote');
          if (existing) {
            await tx.query('DELETE FROM item_votes WHERE item_id = $1 AND user_id = $2', [itemId, userId], 'readModels.toggleVote');
            return false;
          }
          await tx.query('INSERT INTO item_votes (item_id, user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [itemId, userId, ctx.now], 'readModels.toggleVote');
          return true;
        }),
      shoreWalk: (_ctx: CommandContext, a: Parameters<BeechStore['readModels']['shoreWalk']>[1]) => pgShoreWalk(db, a),
      publicAnchor: () => pgPublicAnchor(db),
      beachRating: (_ctx: CommandContext, a: { beachId: string; raterId?: string }) => pgBeachRating(db, a),
      leaderboard: (ctx: CommandContext, a: Parameters<BeechStore['readModels']['leaderboard']>[1]) => pgLeaderboard(db, ctx, a),
      // Postgres aggregates velocity at read time; nothing to expire.
      expireRisingStars: async () => 0,
    } as unknown as BeechStore['readModels'],
    admin: { ...pgAdmin(db), deleteBeach: (ctx, a) => pgDeleteBeach(db)(ctx, a), sendSystemMessage: (ctx, a) => pgSendSystemMessage(db)(ctx, a) },
    // One Postgres transaction; nested transact joins it (db.withTransaction
    // semantics). The callback still obeys the purity contract so the same
    // composition is legal on Firestore, where it may re-run.
    transact: <T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T> =>
      db.withTransaction((tx) => fn(createPgStore(tx))),
    close: () => db.close(),
    stats: db.stats ? () => db.stats!() : undefined,
  };
  return store;
}
