// Pure push rules shared by the tick orchestration (push.ts) and the
// BeechStore push commands (store/pgPush.ts, store/firestore.ts):
// who may be reached, how often, quiet hours, and what a push says.
// No database or provider I/O here, so both backends decide eligibility
// identically inside their claim/recheck transactions (plan §5.3,
// specs/tla/EffectOutbox.tla loss policy + D1 recheck semantics).
import { PUSH_KINDS, type NotifyPref } from './notifyKinds.js';

export { PUSH_KINDS, type NotifyPref } from './notifyKinds.js';
export const NOTIFY_PREFS: readonly NotifyPref[] = ['gifts', 'neighbors', 'invites', 'beach', 'news'];
/** inbox kinds that can push, in PUSH_KINDS declaration order */
export const PUSHED_KINDS: readonly string[] = Object.keys(PUSH_KINDS);

/** at most one push an hour per player; more in the hour folds into the next */
export const PUSH_EVERY_MS = 3600_000;
/** quiet hours, in the device's time zone: none from 22:00 to 08:00 */
export const QUIET_FROM = 22;
export const QUIET_TO = 8;
/** rows older than this when a push is due are only marked done (a new device doesn't get last week) */
export const PUSH_FRESH_MS = 24 * 3600_000;
/** most devices one player can have subscribed (the oldest goes) */
export const PUSH_DEVICES = 10;
/** a claim older than this with no completion is lost (crashed worker);
 * never resubmitted. Tick candidates include stale-claim players (stale
 * first) and recovery runs before the hourly/quiet/subscription gates,
 * so it fires around this bound, not at the next eligible push. */
export const PUSH_CLAIM_STALE_MS = 10 * 60_000;

export function validTz(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** the hour of the day (0-23) at `now` in `tz` */
export function localHour(tz: string, now: number): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: validTz(tz) ? tz : 'UTC', hour: 'numeric', hourCycle: 'h23' }).format(now);
  return Number(h) % 24;
}

export const isQuiet = (tz: string, now: number): boolean => {
  const h = localHour(tz, now);
  return h >= QUIET_FROM || h < QUIET_TO;
};

export interface PushRow {
  kind: string;
  name: string | null;
  /** a system message's words (the admin's, never a player's) */
  text?: string | null;
}

export interface PushMessage {
  title: string;
  body: string;
  /** where a tap goes */
  url: string;
  /** a later push replaces an earlier one on the device */
  tag: string;
}

/** What a push says. Never a note's text: pushes show on lock screens. */
export function pushMessage(rows: PushRow[]): PushMessage {
  const base = { title: 'beech', url: '/?inbox=1', tag: 'beech-inbox' };
  const names = [...new Set(rows.map((r) => r.name?.trim() || 'Someone'))];
  if (rows.length === 1) {
    const who = names[0];
    const body = {
      visit: `${who} left you something`,
      gift: `${who} gave you a gift`,
      neighbor_request: `${who} wants to be your neighbor`,
      neighbor_linked: `You and ${who} are neighbors`,
      invite_settled: `${who} settled in`,
      tide: 'The sea changed your beach while you were away',
      pet_fed: `${who} fed your pet`,
      system: (rows[0].text ?? '').slice(0, 140) || 'News from beech',
    }[rows[0].kind] ?? 'Something new in your inbox';
    return { ...base, body };
  }
  if (rows.every((r) => r.kind === 'tide')) return { ...base, body: 'The sea worked on your beach while you were away' };
  if (names.length === 1) return { ...base, body: `${names[0]} left you ${rows.length} things` };
  const others = names.length - 1;
  return { ...base, body: `${names[0]} and ${others} other${others === 1 ? '' : 's'} left you something` };
}

/** One inbox row as the claim/recheck eligibility filter sees it. */
export interface PushCandidateRow {
  kind: string;
  actorId: string | null;
  readAt: number | null;
  createdAt: number;
}

/**
 * The rows a push may show: unread, fresh, not from a blocked actor, and
 * not muted by the recipient's notify prefs (absent prefs read as all
 * on). Identical on both backends; the claim marks every due row done
 * (shown or skipped) so a later tick never replays it.
 */
export function visiblePushRows<T extends PushCandidateRow>(
  rows: readonly T[],
  prefs: Partial<Record<NotifyPref, boolean>> | null | undefined,
  blockedIds: ReadonlySet<string>,
  now: number,
): T[] {
  return rows.filter(
    (r) =>
      r.readAt === null &&
      now - r.createdAt < PUSH_FRESH_MS &&
      !(r.actorId && blockedIds.has(r.actorId)) &&
      prefs?.[PUSH_KINDS[r.kind as keyof typeof PUSH_KINDS]] !== false,
  );
}
