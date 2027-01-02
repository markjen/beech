// Live beaches (docs/LIVE_SIM.md): the sea keeps working while nobody has a
// beach open. When a beach is read (by its owner, a neighbor, a visitor) and
// it hasn't been simulated for a while, the server catches it up first: the
// coarse catch-up model from src/sim/catchup.ts, bundled into
// ./generated/catchup.ts, run at the beach's place.
//
// - Not while the owner's app has it open (`here_until`): that app is
//   simulating it already.
// - Compare-and-set on `version`: two readers at once compute the same thing,
//   one write lands, the other reader serves it.
// - The epoch goes up, so a device still holding the old sand reloads
//   instead of saving it back over the sea's work (as after a restore).
// - A long gap first keeps the beach as its "Before the tide" checkpoint.
import { catchUpSaved as catchUpRaw, CATCHUP_DEFAULTS } from './generated/catchup.js';
import { BadBlob, inspectBlob } from './checkpoints.js';
import type { Db } from './db.js';
import { utcDay } from './inbox.js';
import { createPgStore } from './store/pg.js';

export interface SavedCatchUp {
  bytes: Uint8Array;
  nx: number;
  ny: number;
  changed: boolean;
  lost: string[];
  broughtIn: number;
  highTides: number;
  sandMoved: number;
  from: number;
  to: number;
}

/** src/world/catchupBeach.ts, typed (the bundle is plain JS) */
export const catchUpSaved = catchUpRaw as (
  bytes: Uint8Array,
  location: string,
  from: number,
  to: number,
  maxGapDays?: number,
) => Promise<SavedCatchUp | null>;

const DEFAULTS = CATCHUP_DEFAULTS as { minGapMin: number; maxGapDays: number; tideCheckpointGapH: number };

export interface LiveConfig {
  /** most of a gap simulated (days): CATCHUP_MAX_GAP_DAYS, default 14 */
  maxGapDays: number;
  /** gaps shorter than this (ms) are left */
  minGapMs: number;
  /** gaps longer than this (ms) keep a "Before the tide" checkpoint first */
  tideCheckpointGapMs: number;
}

/** The config from the environment (CATCHUP_MAX_GAP_DAYS), falling back to src/config.ts. */
export function liveConfig(env: Record<string, string | undefined> = process.env): LiveConfig {
  const days = Number(env.CATCHUP_MAX_GAP_DAYS);
  return {
    maxGapDays: Number.isFinite(days) && days > 0 ? Math.min(days, 365) : DEFAULTS.maxGapDays,
    minGapMs: DEFAULTS.minGapMin * 60000,
    tideCheckpointGapMs: DEFAULTS.tideCheckpointGapH * 3600000,
  };
}

/** how long a heartbeat from the owner's app keeps catch-ups off (it beats every 20 s) */
export const HERE_MS = 45000;
/** how long a viewer's read or poll counts as someone watching (they poll every 5 s) */
export const VIEW_MS = 15000;
/**
 * How long a save lease lasts without a renewal (docs/LIVE_SIM.md). The
 * /here heartbeat beats every 20 s and every save renews it, so 60 s
 * survives two missed beats; a crashed holder's lease then lapses on its
 * own and another device can take the beach.
 */
export const LEASE_TTL_MS = 60000;

/**
 * Take a beach's save lease (POST /beaches/mine/:id/lease): grant it when
 * there is none, when it lapsed, or when this holder already has it; a
 * forced take steals a live one. One statement, so two takes at once
 * cannot both win: the loser gets no row back. The caller holds the
 * player's lock (as Claim does for the edit token), so a take cannot land
 * between a save's lease check and its write.
 */
export async function takeLease(
  q: Db,
  beachId: string,
  holder: string,
  force: boolean,
  now: number,
): Promise<{ ok: true; expiresAt: number } | { ok: false }> {
  // SQL lives in store/pgSave.ts (beaches.takeLease, #330 wave 5).
  return createPgStore(q).beaches.takeLease({ now }, { beachId, holder, force, ttlMs: LEASE_TTL_MS });
}

/** Give a beach's save lease up (DELETE .../lease): only its holder can. */
export async function giveUpLease(q: Db, beachId: string, holder: string): Promise<void> {
  await createPgStore(q).beaches.giveUpLease({ now: 0 }, { beachId, holder });
}

// The save's lease check is the same one statement as a take (force off):
// a save renews the lease its holder holds, takes it when it is free, and
// is refused when another device holds it live. One statement, so the
// check and the claim cannot be split by another device's take — the
// loser's WHERE sees the winner's row (specs/tla/BeachEditing.tla,
// SaveAtomic). The save runs it inside its transaction, which holds the
// player's lock, so a forced take (which takes the same lock) cannot land
// between the check and the write either. Use {@link takeLease} with
// `force: false` for a save.

/** "while you were away" events are kept this long */
const EVENTS_KEPT_MS = 30 * 86400000;
export const TIDE_CHECKPOINT_NAME = 'Before the tide';

export type CatchUpOutcome = 'none' | 'here' | 'recent' | 'unchanged' | 'caught-up' | 'raced' | 'failed';

export function createLiveBeaches(db: Db, now: () => number, cfg: LiveConfig = liveConfig(), log: (e: Record<string, unknown>) => void = () => {}) {
  /** one catch-up per beach at a time in this instance */
  const inflight = new Map<string, Promise<CatchUpOutcome>>();

  const store = createPgStore(db);
  async function run(beachId: string): Promise<CatchUpOutcome> {
    const row = await store.beaches.liveState({ now: now() }, { beachId });
    if (!row || !row.location) return 'none';
    const t = now();
    if (row.hereUntil !== null && row.hereUntil > t) return 'here';
    const since = row.simulatedUntil ?? row.updatedAt ?? t;
    if (t - since < cfg.minGapMs) return 'recent';
    const before = row.sand;
    let res: SavedCatchUp | null;
    try {
      res = await catchUpSaved(before, row.location, since, t, cfg.maxGapDays);
    } catch (e) {
      // an unreadable save: leave it as it is, and don't try again until the next gap
      log({ event: 'catchup_failed', beach: beachId, error: String(e) });
      await store.beaches.markSimulated({ now: t }, { beachId, version: row.version, until: t });
      return 'failed';
    }
    if (!res || !res.changed) {
      // nothing the water reached: the beach is as the sea would leave it
      await store.beaches.markSimulated({ now: t }, { beachId, version: row.version, until: t });
      return 'unchanged';
    }
    let items: Record<string, number>;
    let beforeInfo: { items: Record<string, number>; objects: number } = { items: {}, objects: 0 };
    try {
      items = inspectBlob(res.bytes).items;
      beforeInfo = inspectBlob(before);
    } catch (e) {
      if (!(e instanceof BadBlob)) throw e;
      log({ event: 'catchup_failed', beach: beachId, error: e.message });
      return 'failed';
    }
    const keepBefore = t - since > cfg.tideCheckpointGapMs;
    const seenAt = row.ownerSeenAt ?? 0;
    // one statement: the beach, its "Before the tide" checkpoint, the event
    // and the owner's inbox row all land together, and only if nobody
    // changed the beach meanwhile. The inbox row is one per beach per UTC
    // day (like stars): repeated catch-ups fold into it, adding up what the
    // sea did and keeping the newest "Before the tide" checkpoint, so a
    // popular beach doesn't flood the inbox. It is the owner's notice that
    // the sea worked while they were away — opening the beach shows no card
    // for it any more (docs/INBOX_NOTIFICATIONS.md).
    // Don't overwrite a "Before the tide" kept earlier during this same away
    // period (created after owner_seen_at), or repeated visitor reads would
    // replace the owner's original pre-away beach with an already-eroded one.
    const applied = await store.beaches.applyCatchUp({ now: t }, {
      beachId,
      version: row.version,
      sand: res.bytes,
      nx: res.nx,
      ny: res.ny,
      items,
      until: t,
      checkpoint: {
        id: crypto.randomUUID(),
        ownerId: row.ownerId,
        name: TIDE_CHECKPOINT_NAME,
        beachName: row.name,
        location: row.location,
        // the checkpoint holds the beach as it was
        nx: gridOf(before)[0],
        ny: gridOf(before)[1],
        sand: before,
        items: beforeInfo.items,
        objects: beforeInfo.objects,
      },
      keepBefore,
      ownerSeenAt: seenAt,
      event: {
        from: res.from, tides: res.highTides, sandMoved: res.sandMoved,
        lost: res.lost.length, brought: res.broughtIn,
      },
      day: utcDay(t),
      pruneEventsBefore: t - EVENTS_KEPT_MS,
    });
    if (!applied) return 'raced';
    log({ event: 'catchup', beach: beachId, hours: Math.round((t - res.from) / 360000) / 10, tides: res.highTides, lost: res.lost.length, kept: keepBefore });
    return 'caught-up';
  }

  return {
    cfg,
    /** Catch a beach up if it's due (safe to call on every read). */
    ensure(beachId: string): Promise<CatchUpOutcome> {
      const running = inflight.get(beachId);
      if (running) return running;
      const p = run(beachId).finally(() => inflight.delete(beachId));
      inflight.set(beachId, p);
      return p;
    },
    /**
     * The owner's app has the beach open: no catch-ups for a while. Returns
     * its epoch (the app reloads if that moved on) and whether anyone else is
     * watching (then the app saves every few seconds, so they see it live).
     * With a holder, the beat also renews the lease that holder holds, or
     * takes it when it is free — and says whether this holder holds it now,
     * so a device that lost the lease learns it here, not on its next save.
     */
    async here(beachId: string, holder?: string): Promise<{ epoch: number; watched: boolean; leased?: boolean } | null> {
      return store.beaches.here(
        { now: now() },
        { beachId, holder, hereMs: HERE_MS, leaseTtlMs: LEASE_TTL_MS },
      );
    },
    /** Someone other than the owner is looking at this beach. */
    async viewed(beachId: string): Promise<void> {
      await store.beaches.viewed({ now: now() }, { beachId, viewMs: VIEW_MS });
    },
    /**
     * A viewer's poll: the beach's version (fetch the sand again when it
     * changes) and whether its owner's app has it open right now (poll fast).
     * Catches it up first if it's due, like any read.
     */
    async status(beachId: string): Promise<{ version: number; updatedAt: number | null; live: boolean } | null> {
      await this.ensure(beachId);
      await this.viewed(beachId);
      const t = now();
      const r = await store.beaches.liveStatus({ now: t }, { beachId });
      if (!r) return null;
      return { version: r.version, updatedAt: r.updatedAt, live: r.hereUntil !== null && r.hereUntil > t };
    },
  };
}

export type LiveBeaches = ReturnType<typeof createLiveBeaches>;

/** nx, ny from a saved beach's header (both formats keep them at bytes 4..8) */
function gridOf(bytes: Uint8Array): [number, number] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [dv.getUint16(4, true), dv.getUint16(6, true)];
}
