// BeechStore construction from env (plan §12 Stage 1, #330).
//
// DATA_BACKEND unset/postgres: the Postgres store over the caller's Db —
// the production path, unchanged. DATA_BACKEND=firestore: the Firestore
// exemplar store (beaches.byCode, money.balance, money.credit only; the
// rest throw NotImplementedError) over the explicitly named database.
// The Firestore module is lazy-imported so a Postgres boot never loads
// the Firestore/gRPC stack. No production call site consumes the store
// yet; this is the wiring the Stage 1 proof and later extraction use.

import type { Db } from '../db.js';
import { assertBackendImplemented } from './backend.js';
import { createPgStore } from './pg.js';
import type { BeechStore } from './store.js';

export async function createStoreFromEnv(env: NodeJS.ProcessEnv, db: Db): Promise<BeechStore> {
  const backend = assertBackendImplemented(env);
  if (backend === 'postgres') return createPgStore(db);
  const { createFirestoreStore, openFirestoreFromEnv } = await import('./firestore.js');
  return createFirestoreStore(await openFirestoreFromEnv(env));
}
