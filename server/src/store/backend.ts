// DATA_BACKEND selection (plan §12): postgres is the default and the only
// implemented backend. `firestore` is recognized so deploy config can be
// prepared, but fails fast until the Firestore store exists — selecting it
// must never silently fall back to Postgres. Unset/empty means postgres, so
// existing deployments are byte-identical.

export type DataBackend = 'postgres' | 'firestore';

export function parseDataBackend(env: NodeJS.ProcessEnv): DataBackend {
  const raw = env.DATA_BACKEND?.trim().toLowerCase();
  if (!raw || raw === 'postgres') return 'postgres';
  if (raw === 'firestore') return 'firestore';
  throw new Error(`DATA_BACKEND must be "postgres" or "firestore", got ${JSON.stringify(env.DATA_BACKEND)}`);
}

/** Fail fast at startup when a not-yet-implemented backend is selected. */
export function assertBackendImplemented(env: NodeJS.ProcessEnv): DataBackend {
  const backend = parseDataBackend(env);
  if (backend === 'firestore') {
    throw new Error('DATA_BACKEND=firestore is not implemented yet (Firestore migration #330); unset it to run on Postgres');
  }
  return backend;
}
