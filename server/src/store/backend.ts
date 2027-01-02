// DATA_BACKEND selection (plan §12): postgres is the default. Production
// call sites pin Postgres until cutover — they construct createPgStore
// directly (app.ts, shoreSite.ts), so DATA_BACKEND does not switch any
// serving path yet. `firestore` (#330) only selects the Firestore store
// in createStoreFromEnv (factory.ts; proof/test wiring), where the
// implemented commands are beaches.byCode/byId and money.balance/credit
// (accounts.sessionUser and readModels.voteCounts are Postgres-only so
// far, tracked in stubs.ts); it requires explicit
// FIRESTORE_PROJECT_ID/FIRESTORE_DATABASE_ID so selecting it can never
// silently fall back to Postgres or point at a default database.
// Unset/empty means postgres, so existing deployments are byte-identical.

export type DataBackend = 'postgres' | 'firestore';

export function parseDataBackend(env: NodeJS.ProcessEnv): DataBackend {
  const raw = env.DATA_BACKEND?.trim().toLowerCase();
  if (!raw || raw === 'postgres') return 'postgres';
  if (raw === 'firestore') return 'firestore';
  throw new Error(`DATA_BACKEND must be "postgres" or "firestore", got ${JSON.stringify(env.DATA_BACKEND)}`);
}

/** Fail fast at startup when the selected backend is not fully configured. */
export function assertBackendImplemented(env: NodeJS.ProcessEnv): DataBackend {
  const backend = parseDataBackend(env);
  if (backend === 'firestore') {
    // Explicit only: no GOOGLE_CLOUD_PROJECT fallback (prod-safety).
    if (!env.FIRESTORE_PROJECT_ID || !env.FIRESTORE_DATABASE_ID) {
      throw new Error(
        'DATA_BACKEND=firestore requires explicit FIRESTORE_PROJECT_ID and FIRESTORE_DATABASE_ID (Firestore migration #330)',
      );
    }
  }
  return backend;
}
