// BeechStore construction from env (plan §12 Stage 1, #330).
//
// DATA_BACKEND unset/postgres: the Postgres store over the caller's Db.
// DATA_BACKEND=firestore: the Firestore store over the explicitly
// named database + explicit BLOB_BUCKET (blob wave: submission/merch
// bytes are content-addressed GCS objects; the bucket is required so
// a Firestore boot can never silently run without blob storage).
// Remaining Firestore gaps throw NotImplementedError (stubs.ts). The Firestore
// module is lazy-imported so a Postgres boot never loads the
// Firestore/gRPC stack. Production call sites pin Postgres until
// cutover — they construct createPgStore directly (app.ts, shoreSite.ts)
// and do not consume this factory yet; this is the wiring the Stage 1
// proof, tests, and the eventual cutover use.

import type { Db } from '../db.js';
import { assertBackendImplemented } from './backend.js';
import { createPgStore } from './pg.js';
import type { BeechStore } from './store.js';

export async function createStoreFromEnv(env: NodeJS.ProcessEnv, db: Db): Promise<BeechStore> {
  const backend = assertBackendImplemented(env);
  if (backend === 'postgres') return createPgStore(db);
  const { createFirestoreStore, openFirestoreFromEnv } = await import('./firestore.js');
  const { openBlobStoreFromEnv } = await import('./blobStore.js');
  return createFirestoreStore(await openFirestoreFromEnv(env), undefined, {
    blobStore: openBlobStoreFromEnv(env),
  });
}
