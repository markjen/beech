// Shadow decals for canopy things (parasols, beach umbrellas) in the sand
// shader (src/render/shaders.ts, `shadows`). Pure — no Babylon — so the
// geometry is unit-testable (tests/shadowSpots.test.ts).
//
// A canopy is a disc of sand darkened under it, pushed away from the sun:
// the light travels along `sunDir` (down, toward the sand), so a point at
// canopy height casts its shadow at pole + sunDir.xz * height / -sunDir.y.
// The offset is clamped — near sunrise the true shadow would run off the
// beach — and the disc stays a circle (no stretch along the sun), which
// reads fine at this size. Unused slots are zero, so the shader can loop
// the whole array and skip them on strength.

import { WORLD_SIZE_X, WORLD_SIZE_Z } from '../config';
import { SHOP_SCALE } from './storeMeshes';

/** how many canopy shadows the sand shader draws (uniform vec4 shadows[N]) */
export const MAX_SHADOWS = 8;
/** how much a shadow darkens the sand at its centre (0..1) */
export const SHADOW_STRENGTH = 0.35;
/** the longest a shadow is pushed from its pole (m) */
export const MAX_SHADOW_OFFSET = 3;

/** canopy radius and height (m), as drawn: the parasol is a shop piece so
 * it renders at SHOP_SCALE; the umbrella is free, so it renders at 1× */
const CANOPY: Record<string, { r: number; h: number }> = {
  parasol: { r: 1.05 * SHOP_SCALE, h: 1.8 * SHOP_SCALE },
  umbrella: { r: 0.9, h: 1.75 },
};

export interface ShadowSource {
  kind: string;
  /** sim metres (x alongshore, y from the offshore edge) */
  x: number;
  y: number;
}

/**
 * Flat vec4s for the sand shader: world x, world z, radius, strength, per
 * spot. `offsetX` is the beach's world X offset (0 for the live beach).
 * At most MAX_SHADOWS spots; the rest of the array is zero.
 */
export function canopyShadowSpots(
  objects: readonly ShadowSource[],
  offsetX: number,
  sunDir: readonly [number, number, number],
): number[] {
  const out = new Array(MAX_SHADOWS * 4).fill(0);
  const len = Math.hypot(sunDir[0], sunDir[1], sunDir[2]) || 1;
  const sx = sunDir[0] / len;
  const sy = sunDir[1] / len;
  const sz = sunDir[2] / len;
  let n = 0;
  for (const o of objects) {
    if (n >= MAX_SHADOWS) break;
    const c = CANOPY[o.kind];
    if (!c) continue;
    // the sun's fall: -sy is near 0 at sunrise, so clamp the push
    const drop = Math.min(MAX_SHADOW_OFFSET, c.h / Math.max(0.15, -sy));
    out[n * 4] = -WORLD_SIZE_X / 2 + offsetX + o.x + sx * drop;
    out[n * 4 + 1] = -WORLD_SIZE_Z / 2 + o.y + sz * drop;
    out[n * 4 + 2] = c.r * 1.1;
    out[n * 4 + 3] = SHADOW_STRENGTH;
    n++;
  }
  return out;
}
