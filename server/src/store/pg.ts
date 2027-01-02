// Postgres BeechStore (plan §3.2): method bodies are the existing SQL moved
// verbatim, executed on the same Db/tx the handler used — a pure refactor
// when call sites migrate, behavior-identical by construction.
//
// Skeleton status: three exemplar commands are implemented, chosen because
// each is self-contained today (one statement, no handler state) and together
// they cover the shapes the rest must follow:
// - beaches.byCode  — shore read; the NODE/BEACH projection shoreGraph uses.
// - money.balance   — point read of credit + debt (never separable).
// - money.credit    — the debt-first credit CTE from bucksDb.creditBalance,
//                     balance+ledger in one statement (SandBucks CreditIn).
// Everything else throws NotImplementedError; NOT_IMPLEMENTED_COMMANDS is the
// tracked list later PRs shrink. No call sites use this yet.

import type { Db } from '../db.js';
import { BEACH, NODE, normalizeCode, type NodeRow } from '../shore.js';
import { stubArea } from './stubs.js';
export { NOT_IMPLEMENTED_COMMANDS } from './stubs.js';
import type { BeechStore, UnitOfWork } from './store.js';

export function createPgStore(db: Db): BeechStore {
  const store: BeechStore = {
    accounts: stubArea('accounts') as unknown as BeechStore['accounts'],
    beaches: {
      ...stubArea('beaches'),
      // Verbatim from shoreGraph().nodeByCode (shore.ts), incl. code
      // normalization and the 6-char guard.
      byCode: async (_ctx, { code: raw }) => {
        const code = normalizeCode(raw ?? '');
        if (code.length !== 6) return null;
        return (await db.query<NodeRow>(`SELECT ${NODE} FROM ${BEACH} WHERE b.code = $1`, [code], 'shore.nodeByCode'))[0] ?? null;
      },
    } as BeechStore['beaches'],
    economy: stubArea('economy') as unknown as BeechStore['economy'],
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
      // Verbatim from bucksDb.creditBalance (bucksDb.ts): pay debt first,
      // credit the rest, log it — one statement, player row locked.
      // Missing user -> 0, no writes: deliberate contract, see store.ts.
      credit: async (ctx, { userId, cents, kind, ref }) => {
        if (cents <= 0) return 0;
        const rows = await db.query<{ delta: number }>(
          `WITH balance AS (
             SELECT id, LEAST(creator_credit_debt_cents, $2) AS recovered FROM users WHERE id = $1 FOR NO KEY UPDATE
           ), credited AS (
             UPDATE users u SET credit_cents = credit_cents + $2 - balance.recovered,
                                creator_credit_debt_cents = creator_credit_debt_cents - balance.recovered
              FROM balance WHERE u.id = balance.id RETURNING u.id, $2 - balance.recovered AS delta
           ), logged AS (
             INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
             SELECT id, $3, delta, $4, $5 FROM credited WHERE delta > 0
             RETURNING 1
           )
           SELECT delta FROM credited`,
          [userId, cents, kind, ref, ctx.now],
          'money.credit',
        );
        return Number(rows[0]?.delta ?? 0);
      },
    } as BeechStore['money'],
    merch: stubArea('merch') as unknown as BeechStore['merch'],
    pets: stubArea('pets') as unknown as BeechStore['pets'],
    comms: stubArea('comms') as unknown as BeechStore['comms'],
    readModels: stubArea('readModels') as unknown as BeechStore['readModels'],
    admin: stubArea('admin') as unknown as BeechStore['admin'],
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
