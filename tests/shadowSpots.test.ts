// Canopy shadows for the sand shader (src/render/shadowSpots.ts): where
// each parasol's and umbrella's shadow disc lands, and how big it is.
import { describe, expect, it } from 'vitest';
import { MAX_SHADOWS, MAX_SHADOW_OFFSET, SHADOW_STRENGTH, canopyShadowSpots } from '../src/render/shadowSpots';

/** a parasol at sim (16, 16): world (0, 0) on the live beach (offset 0) */
const parasol = { kind: 'parasol', x: 16, y: 16 };
/** midday-ish sun, high in the east: light travels down and toward +x/+z */
const sun: [number, number, number] = [0.6, -0.55, 0.45];

describe('canopyShadowSpots', () => {
  it('puts the shadow away from the sun, beside the pole', () => {
    const s = canopyShadowSpots([parasol], 0, sun);
    expect(s[0]).toBeGreaterThan(0); // +x: away from a sun in the east
    expect(s[1]).toBeGreaterThan(0); // +z: away from a sun in the south
    expect(s[2]).toBeCloseTo(1.05 * 1.5 * 1.1, 6); // canopy radius, shop-scaled, with a little spread
    expect(s[3]).toBe(SHADOW_STRENGTH);
  });

  it('flips sides when the sun does', () => {
    const s = canopyShadowSpots([parasol], 0, [-0.6, -0.55, -0.45]);
    expect(s[0]).toBeLessThan(0);
    expect(s[1]).toBeLessThan(0);
  });

  it('shades umbrellas too, with a smaller disc than the parasol', () => {
    const u = canopyShadowSpots([{ kind: 'umbrella', x: 16, y: 16 }], 0, sun);
    expect(u[3]).toBe(SHADOW_STRENGTH);
    expect(u[2]).toBeLessThan(canopyShadowSpots([parasol], 0, sun)[2]);
    expect(u[2]).toBeCloseTo(0.9 * 1.1, 6); // free item: no shop scale
  });

  it('ignores things without a canopy, and leaves unused slots at zero', () => {
    const s = canopyShadowSpots([parasol, { kind: 'rock', x: 20, y: 20 }], 0, sun);
    expect(s[3]).toBe(SHADOW_STRENGTH);
    expect(s.slice(4)).toEqual(new Array((MAX_SHADOWS - 1) * 4).fill(0));
    expect(canopyShadowSpots([], 0, sun)).toEqual(new Array(MAX_SHADOWS * 4).fill(0));
  });

  it('caps at MAX_SHADOWS spots', () => {
    const many = Array.from({ length: MAX_SHADOWS + 4 }, (_, i) => ({ kind: 'parasol', x: 4 + i, y: 16 }));
    const s = canopyShadowSpots(many, 0, sun);
    expect(s.length).toBe(MAX_SHADOWS * 4);
    for (let i = 0; i < MAX_SHADOWS; i++) expect(s[i * 4 + 3]).toBe(SHADOW_STRENGTH);
  });

  it('clamps the push at sunrise, when the true shadow would run off the beach', () => {
    const s = canopyShadowSpots([parasol], 0, [1, -0.01, 0]);
    expect(s[0]).toBeCloseTo(MAX_SHADOW_OFFSET, 2);
    expect(s[1]).toBeCloseTo(0, 6);
  });

  it('shifts with the beach’s world offset (a neighbour beach)', () => {
    const s = canopyShadowSpots([parasol], 32, sun);
    expect(s[0]).toBeCloseTo(canopyShadowSpots([parasol], 0, sun)[0] + 32, 6);
  });
});
