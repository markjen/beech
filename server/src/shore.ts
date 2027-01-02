// The global beachfront: beaches, their neighbor links, and the walk along
// the shore. Shared by the game API (app.ts, signed in) and the public shore
// site (shoreSite.ts, beechshore.com), so both walk the shore in the same
// order.
//
// Linked neighbors make stretches of shore. Past the end of a stretch the
// shore carries on into the next stretch, in a fixed order (by when each
// stretch's right-hand end joined), round and round. So you can keep walking
// either way and meet everyone.

import { RATING_SHOWN_AT } from './inbox.js';
import type { BeechStore } from './store/store.js';

export const SIDES = ['left', 'right'] as const;
export type Side = (typeof SIDES)[number];

/** "k7f 2qx", "K7F-2QX" -> "K7F2QX" */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export interface NodeRow {
  id: string;
  name: string;
  beach_name: string;
  owner_id: string;
  code: string;
  created_at: string;
  location: string | null;
  updated_at: string | null;
  /** bumped by every change to the sand: saves, restores, and the sea's catch-up (docs/LIVE_SIM.md) */
  version: string | number;
  on_shore: boolean;
  saved: boolean;
  /** a pier is attached and its beach qualifies, so it shows (docs/PIERS.md) */
  pier: boolean;
  /** its inland sections' types, front row first, comma-separated (docs/INLAND_SECTIONS.md); null: none */
  sections: string | null;
  /** its ratings: how many, and their average in shells (docs/INBOX_NOTIFICATIONS.md) */
  rating_count: string | number;
  rating_avg: string | number | null;
}
/**
 * A beach of `b`'s owner is linked on `b`'s `side` (docs/PIERS.md): the
 * pier site test. Links are mutual and a beach can't be both neighbors of
 * another, so a left and a right one are two different beaches.
 */
export const OWN_SIDE = (side: 'left' | 'right') =>
  `EXISTS (SELECT 1 FROM neighbors pn JOIN beach pb ON pb.id = pn.neighbor_beach_id
            WHERE pn.beach_id = b.id AND pn.side = '${side}' AND pb.owner_id = b.owner_id)`;
/** `b` sits between two of its owner's own beaches */
export const PIER_SITE = `(${OWN_SIDE('left')} AND ${OWN_SIDE('right')})`;
/** `b` shows a pier: one is attached, and the beach still qualifies (a dormant one doesn't show) */
export const PIER_SHOWN = `(EXISTS (SELECT 1 FROM beach_piers bp WHERE bp.beach_id = b.id) AND ${PIER_SITE})`;
/** a beach and its owner's first name (select list, with `BEACH` as the FROM) */
/** `b`'s inland sections, front row first (docs/INLAND_SECTIONS.md). Rows are kept packed from 0. */
export const SECTIONS_OF = `(SELECT string_agg(bs.item_id, ',' ORDER BY bs.row) FROM beach_sections bs WHERE bs.beach_id = b.id)`;
/** `b`'s ratings, how many and their average (ratings_beach index) */
export const RATING_OF = `(SELECT COUNT(*) FROM ratings rt WHERE rt.beach_id = b.id) AS rating_count, (SELECT AVG(rt.shells) FROM ratings rt WHERE rt.beach_id = b.id) AS rating_avg`;
export const NODE = `b.id, u.name, b.name AS beach_name, b.owner_id, b.code, b.created_at, b.location, b.updated_at, b.version, b.on_shore, (b.sand IS NOT NULL) AS saved, ${PIER_SHOWN} AS pier, ${SECTIONS_OF} AS sections, ${RATING_OF}`;

/** A beach's average for its name tag: shown once it has RATING_SHOWN_AT ratings, to one decimal. */
export function ratingShown(count: string | number | null | undefined, avg: string | number | null | undefined): { average: number; count: number } | null {
  const n = Number(count ?? 0);
  if (!(n >= RATING_SHOWN_AT) || avg === null || avg === undefined) return null;
  return { average: Math.round(Number(avg) * 10) / 10, count: n };
}
export const BEACH = `beach b JOIN users u ON u.id = b.owner_id`;

export const beachJson = (r: NodeRow) => ({
  /** the client keeps beach state by id (docs/BEACH_STORE.md); id-scoped endpoints still check the owner */
  id: r.id,
  code: r.code,
  name: r.name,
  /** the beach's own name, if its owner gave it one ("Bondi") */
  beachName: r.beach_name || undefined,
  location: r.location,
  updatedAt: r.updated_at === null ? null : Number(r.updated_at),
  /** the sand's version: a catch-up moves it without a save (pictures carry it) */
  version: Number(r.version ?? 0),
  /** it shows a pier (left out when it doesn't) */
  ...(r.pier ? { pier: true as const } : {}),
  /** its inland sections' types, front row first (left out when it has none) */
  ...(r.sections ? { sections: r.sections.split(',') } : {}),
  /** its average in shells and how many rated it, once there are enough (left out before) */
  ...((rating) => (rating ? { rating } : {}))(ratingShown(r.rating_count, r.rating_avg)),
});
export type BeachJson = ReturnType<typeof beachJson>;
export type Step = BeachJson & { linked: boolean };

/**
 * The version a beach's pictures carry (`?v=`): its save time, and whether
 * its pier shows, since placing, removing or pausing one changes the
 * pictures without a save (docs/PIERS.md). Picture URLs are cached for
 * good, so anything drawn has to be in here.
 */
export const imageVersion = (
  updatedAt: number | string | null | undefined,
  pier: boolean | undefined,
  version?: number | string | null,
  sections?: readonly string[] | string | null,
): string => `${updatedAt ?? 0}${version ? `-${version}` : ''}${pier ? PIER_LOOK : ''}${rowsTag(sections)}`;
/** the pier's look in pictures: bump when its shape changes (2: the higher deck, 2026-11-27) */
const PIER_LOOK = 'p2';

/** the inland rows in a picture's version: their types change the picture without a save (docs/INLAND_SECTIONS.md) */
function rowsTag(sections: readonly string[] | string | null | undefined): string {
  const list = typeof sections === 'string' ? sections.split(',') : sections ?? [];
  if (!list.length) return '';
  let h = 0;
  for (const ch of list.join(',')) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return `s${list.length}${(h >>> 0).toString(36)}`;
}

/** Can anyone, signed in or not, see this beach (beechshore.com)? On the shore and saved. */
export const isPublic = (r: Pick<NodeRow, 'on_shore' | 'saved'>): boolean => !!r.on_shore && !!r.saved;

/** Node lookups and the walk go through BeechStore (Stage 3 waves 1+4,
    #330): byId/byCode/linkedNeighbor point reads and readModels.shoreWalk
    (the traversal algorithm is store/shoreWalk.ts, shared by both
    backends). `now` feeds the CommandContext; these reads ignore it.
    Public visibility stays privacy-authoritative on Postgres until
    cutover (plan §2.7) — callers pass publicOnly, the store enforces. */
export function shoreGraph(store: Pick<BeechStore, 'beaches' | 'readModels'>, now: () => number = Date.now) {
  const nodeById = (id: string): Promise<NodeRow | null> => store.beaches.byId({ now: now() }, { beachId: id });
  const nodeByCode = (raw: string): Promise<NodeRow | null> => store.beaches.byCode({ now: now() }, { code: raw });
  /** which beach is on beach `id`'s `side`, if any */
  const linked = (id: string, side: Side): Promise<NodeRow | null> =>
    store.beaches.linkedNeighbor({ now: now() }, { beachId: id, side });
  /**
   * Walk up to `count` beaches each way from `from`. `publicOnly` walks
   * past non-public beaches without listing them (the public site), so
   * both sites keep the same order.
   */
  const walk = (from: NodeRow, dirs: readonly Side[], count: number, seen: Set<string>, publicOnly = false) =>
    store.readModels.shoreWalk({ now: now() }, { from, dirs, count, seen: [...seen], publicOnly });
  return { nodeById, nodeByCode, linked, walk };
}
