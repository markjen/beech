// Postgres accounts/auth commands (plan §3, wave 4, #330): the SQL from
// app.ts's sign-in/session/profile/link-code/identity/edit-session flows
// moved verbatim, same Db/tx the handler used. Privacy-authoritative
// reads (findByIdentity, sessionUser) stay PG-served until cutover
// (§2.7); the Firestore shapes live in firestore.ts. Merge/delete sagas
// are in pgMerge.ts (§5.1); deleteAccount is in pgDelete.ts (§5.4).

import type { Db } from '../db.js';
import type { AccountProfile, CommandContext, CreateAccountResult, SessionInfo } from './store.js';
import { StoreError } from './types.js';

// Verbatim from createSession (app.ts): identity joined to its user.
export async function pgFindByIdentity(
  db: Db,
  _ctx: CommandContext,
  a: { provider: string; sub: string },
): Promise<AccountProfile | null> {
  const rows = await db.query<{ id: string; name: string; name_chosen: boolean }>(
    'SELECT u.id, u.name, u.name_chosen FROM user_identities ui JOIN users u ON u.id = ui.user_id WHERE ui.provider = $1 AND ui.provider_sub = $2',
    [a.provider, a.sub],
    'accounts.findByIdentity',
  );
  const row = rows[0];
  return row ? { id: row.id, name: row.name, nameChosen: Boolean(row.name_chosen) } : null;
}

// Verbatim from createSession's creation attempt: user row, then the
// identity row. A unique violation (neighbor code or provider/sub)
// throws, exactly as today — the handler retries with fresh candidates.
export async function pgCreateAccount(
  db: Db,
  ctx: CommandContext,
  a: { id: string; provider: string; sub: string; name: string; neighborCode: string; email: string | null },
): Promise<CreateAccountResult> {
  const rows = await db.query<{ id: string; name: string }>(
    'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, email, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, name',
    [a.id, a.provider, a.sub, a.name, a.neighborCode, a.email, ctx.now],
    'accounts.createAccount',
  );
  const user = rows[0];
  await db.query(
    'INSERT INTO user_identities (provider, provider_sub, user_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
    [a.provider, a.sub, user.id, ctx.now],
    'accounts.createAccount',
  );
  return { status: 'created', profile: { id: user.id, name: user.name, nameChosen: false } };
}

// Verbatim from createSession: home beach id is the user's, its code
// their neighbor code; ON CONFLICT DO NOTHING keeps the existing one.
export async function pgEnsureHomeBeach(db: Db, _ctx: CommandContext, a: { userId: string }): Promise<void> {
  await db.query(
    `INSERT INTO beach (id, owner_id, code, home, created_at)
     SELECT id, id, neighbor_code, true, created_at FROM users WHERE id = $1
     ON CONFLICT DO NOTHING`,
    [a.userId],
    'accounts.ensureHomeBeach',
  );
}

// Verbatim rename statement from createSession (the NOT name_chosen
// guard is in the SQL); the current name is read back only when the
// update did not apply, so the caller always gets the resulting name.
export async function pgRefreshProviderName(
  db: Db,
  _ctx: CommandContext,
  a: { userId: string; name: string },
): Promise<string | null> {
  if (a.name) {
    const updated = await db.query<{ name: string }>(
      'UPDATE users SET name = $1 WHERE id = $2 AND NOT name_chosen RETURNING name',
      [a.name, a.userId],
      'accounts.refreshProviderName',
    );
    if (updated[0]) return updated[0].name;
  }
  const rows = await db.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [a.userId], 'accounts.refreshProviderName');
  return rows[0]?.name ?? null;
}

// Verbatim from createSession / identity attach: verified email refresh.
export async function pgRefreshVerifiedEmail(
  db: Db,
  _ctx: CommandContext,
  a: { userId: string; email: string },
): Promise<void> {
  await db.query('UPDATE users SET email = $1 WHERE id = $2 AND (email IS NULL OR email <> $1)', [a.email, a.userId], 'accounts.refreshVerifiedEmail');
}

// Verbatim session insert from createSession / account link.
export async function pgStartSession(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; tokenHash: string; ttlMs: number },
): Promise<void> {
  // Stamp the user's current session_generation (migration 61, §5.1):
  // a merge freeze bumps it, invalidating every earlier session. The
  // INSERT…SELECT inserts nothing for a missing user — RETURNING +
  // throw (as Firestore's not-found) so no caller hands out a token
  // with no session row behind it.
  const rows = await db.query<{ token_hash: string }>(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, session_generation)
     SELECT $1, id, $3, $4, session_generation FROM users WHERE id = $2
     RETURNING token_hash`,
    [a.tokenHash, a.userId, ctx.now, ctx.now + a.ttlMs],
    'accounts.startSession',
  );
  if (!rows[0]) throw new StoreError('not-found', 'accounts.startSession user does not exist');
}

// Verbatim expired-session cleanup from createSession.
export async function pgPruneExpiredSessions(db: Db, ctx: CommandContext, a: { userId: string }): Promise<void> {
  await db.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at < $2', [a.userId, ctx.now], 'accounts.pruneExpiredSessions');
}

export async function pgListSessions(db: Db, _ctx: CommandContext, a: { userId: string }): Promise<SessionInfo[]> {
  const rows = await db.query<{ token_hash: string; created_at: string; expires_at: string }>(
    'SELECT token_hash, created_at, expires_at FROM sessions WHERE user_id = $1 ORDER BY created_at DESC, token_hash',
    [a.userId],
    'accounts.listSessions',
  );
  return rows.map((r) => ({ tokenHash: r.token_hash, createdAt: Number(r.created_at), expiresAt: Number(r.expires_at) }));
}

// Verbatim from POST /auth/logout.
export async function pgEndSession(db: Db, _ctx: CommandContext, a: { tokenHash: string }): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [a.tokenHash], 'accounts.endSession');
}

export async function pgGetProfile(
  db: Db,
  _ctx: CommandContext,
  a: { userId: string },
): Promise<{ id: string; name: string } | null> {
  const rows = await db.query<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = $1', [a.userId], 'accounts.getProfile');
  return rows[0] ?? null;
}

// Verbatim from updateScreenName (PATCH /me, shore account name).
export async function pgUpdateProfile(
  db: Db,
  _ctx: CommandContext,
  a: { userId: string; name: string },
): Promise<{ id: string; name: string } | null> {
  const rows = await db.query<{ id: string; name: string }>(
    'UPDATE users SET name = $1, name_chosen = true WHERE id = $2 RETURNING id, name',
    [a.name, a.userId],
    'accounts.updateProfile',
  );
  return rows[0] ?? null;
}

// Verbatim from attachIdentity's transaction, with its 409 returned as
// the 'owned-by-other' outcome for the handler to map back.
export async function pgAttachIdentity(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; provider: string; sub: string },
): Promise<'attached' | 'already-mine' | 'owned-by-other'> {
  return db.withTransaction(async (tx) => {
    const rows = await tx.query<{ user_id: string }>(
      'SELECT user_id FROM user_identities WHERE provider = $1 AND provider_sub = $2',
      [a.provider, a.sub],
      'accounts.attachIdentity',
    );
    const owner = rows[0]?.user_id;
    if (owner && owner !== a.userId) return 'owned-by-other' as const;
    if (owner === a.userId) return 'already-mine' as const;
    await tx.query(
      'INSERT INTO user_identities (provider, provider_sub, user_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [a.provider, a.sub, a.userId, ctx.now],
      'accounts.attachIdentity',
    );
    return 'attached' as const;
  });
}

// Verbatim from identitiesOf (the attachable-provider filter stays in
// the handler, as today).
export async function pgListIdentities(db: Db, _ctx: CommandContext, a: { userId: string }): Promise<string[]> {
  const rows = await db.query<{ provider: string }>(
    'SELECT provider FROM user_identities WHERE user_id = $1 ORDER BY provider',
    [a.userId],
    'accounts.listIdentities',
  );
  return rows.map((r) => r.provider);
}

export async function pgIdentitySub(db: Db, _ctx: CommandContext, a: { userId: string; provider: string }): Promise<string | null> {
  const rows = await db.query<{ provider_sub: string }>(
    'SELECT provider_sub FROM user_identities WHERE user_id = $1 AND provider = $2 LIMIT 1',
    [a.userId, a.provider],
    'accounts.identitySub',
  );
  return rows[0]?.provider_sub ?? null;
}

// Verbatim from saveAppleRefreshToken. The token is a secret (§2.7):
// it is a bind parameter only, never logged.
export async function pgStoreAppleRefreshToken(
  db: Db,
  _ctx: CommandContext,
  a: { sub: string; clientId: string; refreshToken: string },
): Promise<void> {
  await db.query(
    "UPDATE user_identities SET apple_refresh_token = $1, apple_client_id = $2 WHERE provider = 'apple' AND provider_sub = $3",
    [a.refreshToken, a.clientId, a.sub],
    'accounts.storeAppleRefreshToken',
  );
}

// Verbatim from DELETE /account's revocation read.
export async function pgAppleRevocationTokens(
  db: Db,
  _ctx: CommandContext,
  a: { userId: string },
): Promise<{ refreshToken: string; clientId: string }[]> {
  const rows = await db.query<{ apple_refresh_token: string; apple_client_id: string }>(
    "SELECT apple_refresh_token, apple_client_id FROM user_identities WHERE user_id = $1 AND provider = 'apple' AND apple_refresh_token IS NOT NULL AND apple_client_id IS NOT NULL",
    [a.userId],
    'accounts.appleRevocationTokens',
  );
  return rows.map((r) => ({ refreshToken: r.apple_refresh_token, clientId: r.apple_client_id }));
}

// Verbatim from POST /account/link-code: own + expired codes swept,
// then the new code inserted (not one transaction, as today).
export async function pgIssueLinkCode(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; codeHash: string; ttlMs: number },
): Promise<{ expiresAt: number }> {
  const expiresAt = ctx.now + a.ttlMs;
  await db.query('DELETE FROM account_link_codes WHERE user_id = $1 OR expires_at <= $2', [a.userId, ctx.now], 'accounts.issueLinkCode');
  await db.query('INSERT INTO account_link_codes (code_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)', [
    a.codeHash,
    a.userId,
    ctx.now,
    expiresAt,
  ], 'accounts.issueLinkCode');
  return { expiresAt };
}

// Verbatim from lookupLinkCode (expiry decision stays with the caller).
export async function pgLookupLinkCode(
  db: Db,
  _ctx: CommandContext,
  a: { codeHash: string },
): Promise<{ userId: string; expiresAt: number } | null> {
  const rows = await db.query<{ user_id: string; expires_at: string }>(
    'SELECT user_id, expires_at FROM account_link_codes WHERE code_hash = $1',
    [a.codeHash],
    'accounts.lookupLinkCode',
  );
  const row = rows[0];
  return row ? { userId: row.user_id, expiresAt: Number(row.expires_at) } : null;
}

// Verbatim from POST /account/link, inside the merge transaction: the
// code is consumed exactly once, only while unexpired. The merge passes
// expectedUserId (the survivor): the delete then only fires for that
// owner's code, so a hash reissued to someone else between lookup and
// consume reads as code-gone without spending their code.
export async function pgConsumeLinkCode(
  db: Db,
  ctx: CommandContext,
  a: { codeHash: string; expectedUserId?: string },
): Promise<string | null> {
  const rows = a.expectedUserId
    ? await db.query<{ user_id: string }>(
        'DELETE FROM account_link_codes WHERE code_hash = $1 AND expires_at > $2 AND user_id = $3 RETURNING user_id',
        [a.codeHash, ctx.now, a.expectedUserId],
        'accounts.consumeLinkCode',
      )
    : await db.query<{ user_id: string }>(
        'DELETE FROM account_link_codes WHERE code_hash = $1 AND expires_at > $2 RETURNING user_id',
        [a.codeHash, ctx.now],
        'accounts.consumeLinkCode',
      );
  return rows[0]?.user_id ?? null;
}

// Verbatim from POST /edit-session under the player write lock: claiming
// replaces the stored token, fencing every older instance at once. The
// lock query is the same one withPlayerWriteLock takes in app.ts, so a
// claim still serializes against beach saves (specs/tla/BeachEditing.tla).
export async function pgClaimEditSession(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; token: string },
): Promise<{ wasEditing: boolean }> {
  return db.withTransaction(async (tx) => {
    await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'accounts.claimEditSession');
    const prev = await tx.query('SELECT 1 FROM edit_sessions WHERE user_id = $1', [a.userId], 'accounts.claimEditSession');
    // Sampled inside the lock (the old handler stamped Date.now() here),
    // not at handler time before the lock wait.
    const now = ctx.nowAfterLock?.() ?? ctx.now;
    await tx.query(
      `INSERT INTO edit_sessions (user_id, token, created_at, last_seen_at) VALUES ($1, $2, $3, $3)
       ON CONFLICT (user_id) DO UPDATE SET token = EXCLUDED.token, created_at = EXCLUDED.created_at, last_seen_at = EXCLUDED.last_seen_at`,
      [a.userId, a.token, now],
      'accounts.claimEditSession',
    );
    return { wasEditing: prev.length > 0 };
  });
}

// Verbatim from GET /edit-session (heartbeat, touch) and
// requireEditToken (check only, possibly inside the editor transaction
// via a tx-bound store).
export async function pgCheckEditSession(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; token: string; touch: boolean },
): Promise<boolean> {
  const rows = await db.query<{ token: string }>('SELECT token FROM edit_sessions WHERE user_id = $1', [a.userId], 'accounts.checkEditSession');
  const active = !!rows[0] && rows[0].token === a.token;
  if (active && a.touch) {
    await db.query('UPDATE edit_sessions SET last_seen_at = $2 WHERE user_id = $1', [a.userId, ctx.nowAfterLock?.() ?? ctx.now], 'accounts.checkEditSession');
  }
  return active;
}
