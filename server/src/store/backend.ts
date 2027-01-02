// DATA_BACKEND selection (plan §12): postgres is the default and remains
// the backend every production call site runs on. `firestore` (Stage 1,
// #330) wires only the BeechStore exemplars (beaches.byCode,
// money.balance, money.credit) to a named Firestore database; it requires
// explicit FIRESTORE_PROJECT_ID/FIRESTORE_DATABASE_ID so selecting it can
// never silently fall back to Postgres or point at a default database.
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
    const projectId = env.FIRESTORE_PROJECT_ID ?? env.GOOGLE_CLOUD_PROJECT;
    if (!projectId || !env.FIRESTORE_DATABASE_ID) {
      throw new Error(
        'DATA_BACKEND=firestore requires FIRESTORE_PROJECT_ID (or GOOGLE_CLOUD_PROJECT) and FIRESTORE_DATABASE_ID (Firestore migration #330)',
      );
    }
  }
  return backend;
}
