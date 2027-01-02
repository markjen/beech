// Push notifications for the inbox (docs/INBOX_NOTIFICATIONS.md, "Push").
// The rules (who may be reached, how often, and what has to be one
// transaction under which lock) come from specs/tla/Push.tla.
//
// - Web (PWA, desktop and Android browsers, iPhone Home Screen apps): Web
//   Push with VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291),
//   done here with node:crypto, so there is no extra dependency.
// - iOS app: APNs over HTTP/2 with a token-based (.p8) key.
// - Android app: Firebase Cloud Messaging HTTP v1, authorised with the Cloud
//   Run service account (the metadata server), so no key file exists.
// - Steam (Electron) has no push service for games: the running app shows
import { createCipheriv, createECDH, createPrivateKey, createSign, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { connect as http2Connect, type ClientHttp2Session } from 'node:http2';
import type { Db } from './db.js';
import { logEvent } from './observability.js';
import { pushMessage, type PushMessage } from './pushRules.js';
import { createPgStore } from './store/pg.js';
import type { PushTarget } from './store/store.js';

// Pure rules (eligibility, quiet hours, message wording) live in
// pushRules.ts, shared with the BeechStore push commands; re-exported
// here for existing callers/tests. The database steps (subscribe,
// prefs, claim/recheck/complete, tick candidates) are BeechStore
// comms commands (store/pgPush.ts, plan §5.3); this file keeps the
// provider senders and the tick orchestration between them.
export {
  NOTIFY_PREFS, PUSH_CLAIM_STALE_MS, PUSH_DEVICES, PUSH_EVERY_MS,
  PUSH_FRESH_MS, PUSH_KINDS, QUIET_FROM, QUIET_TO, isQuiet, localHour,
  pushMessage, validTz,
  type NotifyPref, type PushMessage, type PushRow,
} from './pushRules.js';
export type { PushTarget } from './store/store.js';
export { PUSH_TICK_CANDIDATES_SQL } from './store/pgPush.js';

/** one HTTP request to a push service */
const SEND_TIMEOUT_MS = 5000;

/** A web endpoint must be a known push service (the server POSTs to it). */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', '.notify.windows.com', '.push.apple.com'];
export function validEndpoint(platform: string, endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  if (platform !== 'web') return /^[A-Za-z0-9:_\-.]{20,1024}$/.test(endpoint);
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:' || u.port) return false;
    return PUSH_HOSTS.some((h) => (h.startsWith('.') ? u.hostname.endsWith(h) : u.hostname === h));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ sending

/**
 * sent = the provider accepted the submission (not device delivery — no
 * provider here reports that); gone = the provider forgot the device
 * (delete that subscription generation); failed = definite non-acceptance;
 * unknown = ambiguous (timeout/reset after the request may have landed):
 * outcome unknown, counted lost and never resubmitted (EffectOutbox loss
 * policy, specs/tla/EffectOutbox.tla).
 */
export type SendResult = 'sent' | 'gone' | 'failed' | 'unknown';
export type PushSender = (target: PushTarget, msg: PushMessage) => Promise<SendResult>;

export interface PushConfig {
  /** VAPID: the public key (base64url, 65 bytes), the private key (base64url, 32 bytes), and a mailto: */
  web?: { publicKey: string; privateKey: string; subject: string };
  /** APNs token auth: the .p8 key (PEM), its key id, the team id, the app's bundle id */
  apns?: { key: string; keyId: string; teamId: string; bundleId: string; sandbox?: boolean };
  /** FCM HTTP v1: the Firebase project (the server's own identity sends) */
  fcm?: { projectId: string };
}

/** Push settings from the environment; a platform is on only when all of its settings are there. */
export function pushFromEnv(env: Record<string, string | undefined>): PushConfig {
  const cfg: PushConfig = {};
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT)
    cfg.web = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT };
  if (env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID)
    cfg.apns = {
      key: env.APNS_KEY,
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      bundleId: env.APNS_TOPIC || env.APPLE_BUNDLE_ID || 'app.beech.beach',
      sandbox: env.APNS_SANDBOX === '1',
    };
  if (env.FCM_PROJECT_ID) cfg.fcm = { projectId: env.FCM_PROJECT_ID };
  return cfg;
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

/** A fresh VAPID key pair, in the form `npx web-push generate-vapid-keys` prints (local development). */
export function devVapidKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j = publicKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), unb64u(j.x!), unb64u(j.y!)]);
  return { publicKey: b64u(pub), privateKey: privateKey.export({ format: 'jwk' }).d! };
}

/** An ES256 JWT (header.claims.signature, the signature as raw r||s). */
export function es256Jwt(header: Record<string, unknown>, claims: Record<string, unknown>, key: KeyObject): string {
  const head = `${b64u(Buffer.from(JSON.stringify({ alg: 'ES256', ...header })))}.${b64u(Buffer.from(JSON.stringify(claims)))}`;
  const sig = createSign('SHA256').update(head).sign({ key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${b64u(sig)}`;
}

/** the VAPID private key (raw d, base64url) as a KeyObject, using the public key for x and y */
export function vapidKey(publicKey: string, privateKey: string): KeyObject {
  const pub = unb64u(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY is not an uncompressed P-256 key');
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
}

/**
 * RFC 8291 (aes128gcm): encrypt `payload` for a browser's subscription keys.
 * `salt` and `serverKeys` are only passed by tests.
 */
export function encryptWebPush(
  payload: Buffer,
  p256dh: string,
  authSecret: string,
  opts: { salt?: Buffer; serverPrivate?: Buffer } = {},
): Buffer {
  const uaPublic = unb64u(p256dh);
  const auth = unb64u(authSecret);
  const ecdh = createECDH('prime256v1');
  if (opts.serverPrivate) ecdh.setPrivateKey(opts.serverPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, keyInfo, 32));
  const salt = opts.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // one record: the payload, then the last-record delimiter (no padding)
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head.writeUInt8(asPublic.length, 20);
  return Buffer.concat([head, asPublic, body]);
}

async function timed(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
}

function webSender(cfg: NonNullable<PushConfig['web']>, fetchImpl: typeof fetch, clock: () => number): PushSender {
  const key = vapidKey(cfg.publicKey, cfg.privateKey);
  const jwts = new Map<string, { jwt: string; until: number }>();
  return async (t, msg) => {
    if (!t.p256dh || !t.auth) return 'gone';
    // Everything up to the POST is pre-submit: a throw there (bad endpoint,
    // VAPID signing, payload encryption) definitely never reached the
    // provider, so it is 'failed', not the ambiguous 'unknown'.
    let jwt: string;
    let body: Buffer;
    try {
      const aud = new URL(t.endpoint).origin;
      const now = clock();
      let j = jwts.get(aud);
      if (!j || j.until < now) {
        j = { jwt: es256Jwt({ typ: 'JWT' }, { aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: cfg.subject }, key), until: now + 6 * 3600_000 };
        jwts.set(aud, j);
      }
      jwt = j.jwt;
      body = encryptWebPush(Buffer.from(JSON.stringify(msg)), t.p256dh, t.auth);
    } catch {
      return 'failed';
    }
    const res = await timed(
      t.endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(24 * 3600),
          Urgency: 'normal',
          Topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32),
          Authorization: `vapid t=${jwt}, k=${cfg.publicKey}`,
        },
        body: new Uint8Array(body),
      },
      fetchImpl,
    );
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'sent' : 'failed';
  };
}

function apnsSender(cfg: NonNullable<PushConfig['apns']>, clock: () => number): PushSender {
  const key = createPrivateKey(cfg.key.replace(/\\n/g, '\n'));
  const host = cfg.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  let jwt = { token: '', until: 0 };
  let session: ClientHttp2Session | null = null;
  const conn = () => {
    if (!session || session.closed || session.destroyed) {
      session = http2Connect(host);
      session.on('error', () => (session = null));
      session.unref();
    }
    return session;
  };
  return (t, msg) =>
    new Promise<SendResult>((resolve) => {
      const now = clock();
      try {
        // Apple wants a token refreshed between 20 and 60 minutes
        if (jwt.until < now) jwt = { token: es256Jwt({ kid: cfg.keyId }, { iss: cfg.teamId, iat: Math.floor(now / 1000) }, key), until: now + 40 * 60_000 };
      } catch {
        return resolve('failed'); // pre-submit: signing never reached Apple
      }
      let req;
      try {
        req = conn().request({
          ':method': 'POST',
          ':path': `/3/device/${t.endpoint}`,
          authorization: `bearer ${jwt.token}`,
          'apns-topic': cfg.bundleId,
          'apns-push-type': 'alert',
          'apns-collapse-id': msg.tag,
          'apns-expiration': String(Math.floor(now / 1000) + 24 * 3600),
        });
      } catch {
        session = null;
        return resolve('failed');
      }
      req.setTimeout(SEND_TIMEOUT_MS, () => req.close());
      let status = 0;
      let data = '';
      req.on('response', (h) => (status = Number(h[':status'])));
      req.on('data', (d) => (data += d));
      // An error after a 200 response still means Apple accepted it; only
      // an error with no response is ambiguous.
      req.on('error', () => resolve(status === 200 ? 'sent' : 'unknown'));
      req.on('close', () => {
        if (status === 200) return resolve('sent');
        if (!status) return resolve('unknown'); // timed out / reset: may have been accepted
        const reason = (() => {
          try {
            return (JSON.parse(data) as { reason?: string }).reason ?? '';
          } catch {
            return '';
          }
        })();
        resolve(status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered' ? 'gone' : 'failed');
      });
      req.end(JSON.stringify({ aps: { alert: { title: msg.title, body: msg.body }, sound: 'default', 'thread-id': msg.tag }, url: msg.url }));
    });
}

function fcmSender(cfg: NonNullable<PushConfig['fcm']>, fetchImpl: typeof fetch, clock: () => number): PushSender {
  let token = { value: '', until: 0 };
  const accessToken = async () => {
    if (token.until > clock()) return token.value;
    // Cloud Run's own identity (roles/firebasecloudmessaging.admin), no key file
    const res = await timed(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/firebase.messaging',
      { headers: { 'Metadata-Flavor': 'Google' } },
      fetchImpl,
    );
    if (!res.ok) throw new Error(`metadata token ${res.status}`);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    token = { value: j.access_token, until: clock() + (j.expires_in - 120) * 1000 };
    return token.value;
  };
  return async (t, msg) => {
    // The metadata-token fetch is pre-submit: if it fails, nothing was
    // sent to FCM, so that is 'failed', not the ambiguous 'unknown'.
    let bearer: string;
    try {
      bearer = await accessToken();
    } catch {
      return 'failed';
    }
    const res = await timed(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: t.endpoint,
            notification: { title: msg.title, body: msg.body },
            data: { url: msg.url },
            android: { collapse_key: msg.tag, ttl: '86400s', notification: { tag: msg.tag } },
          },
        }),
      },
      fetchImpl,
    );
    if (res.ok) return 'sent';
    if (res.status === 404) return 'gone';
    if (res.status === 400) {
      const text = await res.text();
      // a token that was never valid
      if (/registration token|UNREGISTERED|INVALID_ARGUMENT/.test(text) && /token/i.test(text)) return 'gone';
    }
    return 'failed';
  };
}

/** One sender for every platform that is set up; platforms that aren't answer 'failed'. */
export function makeSender(cfg: PushConfig, fetchImpl: typeof fetch = fetch, clock: () => number = Date.now): PushSender {
  const web = cfg.web ? webSender(cfg.web, fetchImpl, clock) : null;
  const ios = cfg.apns ? apnsSender(cfg.apns, clock) : null;
  const android = cfg.fcm ? fcmSender(cfg.fcm, fetchImpl, clock) : null;
  return async (t, msg) => {
    const s = t.platform === 'web' ? web : t.platform === 'ios' ? ios : android;
    if (!s) return 'failed';
    try {
      return await s(t, msg);
    } catch {
      // A thrown send may or may not have reached the provider. Loss
      // policy: call it unknown and never resubmit this claim.
      return 'unknown';
    }
  };
}

// ------------------------------------------------------------------ the tick

export interface TickResult {
  players: number;
  pushes: number;
  /** provider accepted the submission; NOT device delivery (unreported by providers) */
  submitted: number;
  /** legacy alias of submitted, kept for log/dashboard compatibility */
  sent: number;
  gone: number;
  failed: number;
  /** ambiguous provider outcome: lost, never resubmitted (loss policy) */
  unknown: number;
  /** claims abandoned at recheck or recovered stale */
  lost: number;
}

/**
 * Claim-token dispatch (plan §5.3, migration 58), orchestrated over the
 * BeechStore comms commands:
 *  1. claimPush — under the push lock, mark due inbox rows and, if
 *     anything is showable, commit a claim. A stale prior claim is
 *     marked lost here, never resubmitted.
 *  2. recheckPush — retake the lock, verify claim currency, re-read
 *     subscriptions/prefs/blocks/rows; only if still eligible, mark
 *     the claim dispatching with its target generations and commit. A
 *     block/mute/unsubscribe observed here means no dispatch is
 *     initiated (D1).
 *  3. dispatch — provider calls outside any transaction, no locks
 *     held. An in-flight dispatch may complete after a
 *     block/mute/unsubscribe lands (D1 residual); ambiguous outcomes
 *     are unknown/lost.
 *  4. completePush — recheck claim currency; record outcome counts;
 *     delete gone subscriptions only at the exact generation
 *     dispatched to, so a stale 410 never removes a rebound endpoint.
 */
export async function pushPlayer(db: Db, user: string, send: PushSender, clock: () => number, out: TickResult): Promise<void> {
  const store = createPgStore(db);
  const ctx = () => ({ now: clock(), nowAfterLock: clock });
  const { claim, recoveredClaimId, lost } = await store.comms.claimPush(ctx(), { userId: user, claimId: randomUUID() });
  out.lost += lost;
  // log stale recovery per claim so a lost-only tick is not silent
  if (recoveredClaimId) logEvent('push_claim_lost', { claim: recoveredClaimId, reason: 'stale' });
  if (!claim) return;

  // Recheck immediately before dispatch; committing 'dispatching' is the
  // point of no return — after it, a crash means unknown/lost, no resubmit.
  const dispatch = await store.comms.recheckPush(ctx(), {
    userId: user, claimId: claim.id, claimAt: claim.at, ids: claim.ids,
  });
  if (dispatch.status === 'abandoned') {
    // Count only an actual claimed -> abandoned transition: if stale
    // recovery already marked this claim lost, it was counted there.
    if (dispatch.transitioned) {
      out.lost++;
      logEvent('push_claim_abandoned', { claim: claim.id });
    }
    return;
  }

  out.pushes++;
  const msg = pushMessage(dispatch.rows);
  const results = await Promise.all(dispatch.targets.map((sub) => send(sub, msg).catch((): SendResult => 'unknown')));
  const counts = { submitted: 0, gone: 0, failed: 0, unknown: 0 };
  for (const r of results) counts[r === 'sent' ? 'submitted' : r]++;
  out.submitted += counts.submitted;
  out.sent += counts.submitted;
  out.gone += counts.gone;
  out.failed += counts.failed;
  out.unknown += counts.unknown;
  if (counts.unknown) out.lost++;
  const goneTargets = dispatch.targets
    .filter((_, i) => results[i] === 'gone')
    .map((sub) => ({
      id: sub.id, generation: sub.generation, createdAt: sub.createdAt, endpoint: sub.endpoint,
    }));

  await store.comms.completePush(ctx(), { userId: user, claimId: claim.id, counts, goneTargets });
  logEvent('push_dispatch', { claim: claim.id, ...counts });
}

/** One tick: every player with a subscription and something due. Safe to run twice at once. */
export async function pushTick(
  db: Db,
  send: PushSender,
  clock: () => number = Date.now,
  limit = 500,
  env: Record<string, string | undefined> = process.env,
): Promise<TickResult> {
  const out: TickResult = { players: 0, pushes: 0, submitted: 0, sent: 0, gone: 0, failed: 0, unknown: 0, lost: 0 };
  // Claim-token dispatch is the default (plan §5.3 soak on Postgres).
  // PUSH_CLAIM_TOKENS=0 is the emergency stop: no claims, no dispatch;
  // due rows stay unpushed and go out once it is re-enabled — but only
  // inside the PUSH_FRESH_MS (24 h) window; older rows are then marked
  // done without a push, like any stale row.
  if (env.PUSH_CLAIM_TOKENS === '0') return out;
  const players = await createPgStore(db).comms.pushCandidates({ now: clock() }, { limit });
  for (const user of players) {
    out.players++;
    await pushPlayer(db, user, send, clock, out);
  }
  return out;
}
