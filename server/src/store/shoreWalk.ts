// The shore walk algorithm, shared by both BeechStore backends (plan
// §4.6, tracking issue #330): linked neighbors make stretches of shore;
// past the end of a stretch the shore carries on into the next stretch,
// in a fixed order (by when each stretch's right-hand end joined), round
// and round. Only the primitives differ per backend — Postgres runs the
// verbatim neighbor/stretch-end SQL, Firestore point-gets the beach
// doc's neighbor denorm and keysets over stretchEndEligible — so the
// traversal itself lives once, here, lifted verbatim from shore.ts.

import { beachJson, isPublic, SIDES, type NodeRow, type Side, type Step } from '../shore.js';

export interface ShoreWalkPrimitives {
  /** which beach is on beach `id`'s `side`, if any */
  linked(id: string, side: Side): Promise<NodeRow | null>;
  /** the far end of a's stretch, going `side` */
  endOf(a: NodeRow, side: Side): Promise<NodeRow>;
  /** From the end of a stretch, the first beach of the next stretch going `dir`. */
  nextStretch(at: NodeRow, dir: Side): Promise<NodeRow | null>;
}

/** endOf over any linked primitive: follow links until they run out or
    repeat (bounded, as the Postgres original was). */
export async function endOfWalk(
  linked: ShoreWalkPrimitives['linked'],
  a: NodeRow,
  side: Side,
): Promise<NodeRow> {
  let at = a;
  const seen = new Set([a.id]);
  for (let i = 0; i < 2000; i++) {
    const next = await linked(at.id, side);
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    at = next;
  }
  return at;
}

/**
 * Walk up to `count` beaches each way from `from` (one step left, one step
 * right, and so on, so the nearest come first and a small world isn't all
 * used up on one side). `linked` says if a beach is a real neighbor of the
 * one before it. Stops in a direction once it comes round to someone seen.
 *
 * `publicOnly` (the public site) walks past beaches that aren't public
 * without listing them, so both sites keep the same order; a beach after
 * a skipped one isn't `linked`. At most `count × 4` steps each way.
 */
export async function shoreWalk(
  prim: ShoreWalkPrimitives,
  from: NodeRow,
  dirs: readonly Side[],
  count: number,
  seenInit: readonly string[] = [from.id],
  publicOnly = false,
): Promise<Record<Side, Step[]>> {
  const out: Record<Side, Step[]> = { left: [], right: [] };
  const at: Record<Side, NodeRow> = { left: from, right: from };
  const chain: Record<Side, boolean> = { left: true, right: true };
  const seen = new Set(seenInit);
  const done = new Set<Side>(SIDES.filter((d) => !dirs.includes(d)));
  const maxSteps = publicOnly ? count * 4 : count;
  for (let i = 0; i < maxSteps && done.size < 2; i++) {
    for (const dir of dirs) {
      if (done.has(dir)) continue;
      let next = await prim.linked(at[dir].id, dir);
      let isLink = true;
      if (!next) {
        next = await prim.nextStretch(at[dir], dir);
        isLink = false;
      }
      if (!next || seen.has(next.id)) {
        done.add(dir); // been all the way round
        continue;
      }
      seen.add(next.id);
      at[dir] = next;
      if (publicOnly && !isPublic(next)) {
        chain[dir] = false;
        continue;
      }
      out[dir].push({ ...beachJson(next), linked: isLink && chain[dir] });
      chain[dir] = true;
      if (out[dir].length >= count) done.add(dir);
    }
  }
  return out;
}
