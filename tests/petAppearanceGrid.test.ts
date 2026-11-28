// Pet Builder full-grid snapshot test (docs/PET_BUILDER.md, acceptance
// tests 1–3): all 108 combinations per species (648 total) build a valid
// mesh in a NullEngine scene — no NaNs, footprint and height within ±10% of
// the Classic preset (proportion lock), eyes + glints present, and every
// palette body colour clears the night-rain contrast floor (the test B
// failed). Geometry assertions, not image diffs: no image-diff infra exists
// in this repo yet; the human set test still reviews the renders.
import { describe, expect, it } from 'vitest';
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Scene } from '@babylonjs/core/scene';

import { ANIMAL_COLORS, PET_PALETTES, type RGB } from '../src/palette';
import { buildPetMesh } from '../src/render/animals';
import { petKind, type PetSpecies } from '../src/world/pets';
import { allAppearances, classicAppearance } from '../src/world/petAppearance';

/** Local y at which the swimming octopus breaks the water surface. */
const OCTOPUS_WATERLINE = 0.5;
/** Dark night-rain water, from the bug screenshot scene. */
const NIGHT_WATER: RGB = [0x1c / 255, 0x2b / 255, 0x45 / 255];
/** Minimum body-vs-water contrast in night-rain light (docs/PET_BUILDER.md). */
const NIGHT_CONTRAST_FLOOR = 1.8;

const EYE = ANIMAL_COLORS.octopus.eyes;
const GLINT = ANIMAL_COLORS.octopus.eyeGlint;

function vertices(mesh: Mesh): { pos: ArrayLike<number>; col: ArrayLike<number> } {
  return {
    pos: mesh.getVerticesData(VertexBuffer.PositionKind) ?? [],
    col: mesh.getVerticesData(VertexBuffer.ColorKind) ?? [],
  };
}

function hasColor(col: ArrayLike<number>, target: RGB): boolean {
  for (let v = 0; v < col.length / 4; v++) {
    if (Math.abs(col[v * 4] - target[0]) < 1e-4 && Math.abs(col[v * 4 + 1] - target[1]) < 1e-4 && Math.abs(col[v * 4 + 2] - target[2]) < 1e-4) {
      return true;
    }
  }
  return false;
}

function maxHeightOfColor(pos: ArrayLike<number>, col: ArrayLike<number>, target: RGB): number {
  let max = -Infinity;
  for (let v = 0; v < pos.length / 3; v++) {
    if (Math.abs(col[v * 4] - target[0]) < 1e-4 && Math.abs(col[v * 4 + 1] - target[1]) < 1e-4 && Math.abs(col[v * 4 + 2] - target[2]) < 1e-4) {
      max = Math.max(max, pos[v * 3 + 1]);
    }
  }
  return max;
}

function bounds(pos: ArrayLike<number>): { x: number; y: number; z: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let v = 0; v < pos.length / 3; v++) {
    const x = pos[v * 3];
    const y = pos[v * 3 + 1];
    const z = pos[v * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error('non-finite vertex');
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z);
  }
  return { x: x1 - x0, y: y1, z: z1 - z0 };
}

function luminance(c: RGB): number {
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const SPECIES = ['crab', 'sandpiper', 'octopus', 'seal', 'turtle', 'dolphin'] as const satisfies readonly PetSpecies[];

describe('pet appearance full grid (108 combos × 6 species)', () => {
  it('every combination builds a valid mesh within the proportion lock, with eyes and glints', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      for (const species of SPECIES) {
        const classic = buildPetMesh(scene, species, classicAppearance(species));
        const cb = bounds(vertices(classic).pos);
        classic.dispose();
        for (const appearance of allAppearances(species)) {
          const mesh = buildPetMesh(scene, species, appearance);
          try {
            const { pos, col } = vertices(mesh);
            expect(pos.length, `${species} ${JSON.stringify(appearance)} has vertices`).toBeGreaterThan(0);
            const b = bounds(pos);
            // proportion lock: footprint and height within ±10% of Classic
            for (const [dim, got, want] of [
              ['x', b.x, cb.x],
              ['z', b.z, cb.z],
              ['top', b.y, cb.y],
            ] as const) {
              expect(Math.abs(got - want) / want, `${species} ${appearance.body}/${appearance.face}/${appearance.detail}/${appearance.palette} ${dim}`).toBeLessThanOrEqual(0.1);
            }
            // eyes and glints are always present (face rule)
            expect(hasColor(col, EYE), `${species} ${JSON.stringify(appearance)} eyes`).toBe(true);
            expect(hasColor(col, GLINT), `${species} ${JSON.stringify(appearance)} glints`).toBe(true);
            // octopus: every combo keeps eyes, glints and tentacle tops above the waterline
            if (species === 'octopus') {
              const pal = PET_PALETTES.octopus[appearance.palette];
              expect(maxHeightOfColor(pos, col, EYE), `octopus eyes ${JSON.stringify(appearance)}`).toBeGreaterThan(OCTOPUS_WATERLINE);
              expect(maxHeightOfColor(pos, col, GLINT), `octopus glints ${JSON.stringify(appearance)}`).toBeGreaterThan(OCTOPUS_WATERLINE);
              expect(maxHeightOfColor(pos, col, pal.accent), `octopus tentacles ${JSON.stringify(appearance)}`).toBeGreaterThan(OCTOPUS_WATERLINE);
              expect(b.y, `octopus mantle ${JSON.stringify(appearance)}`).toBeGreaterThanOrEqual(0.55);
            }
            // sea pets keep their tops above the water (pets.ts `top`)
            if (species === 'octopus' || species === 'dolphin') {
              expect(b.y, `${species} top ${JSON.stringify(appearance)}`).toBeGreaterThanOrEqual(petKind(species).top * 0.9);
            }
          } finally {
            mesh.dispose();
          }
        }
      }
    } finally {
      scene.dispose();
      engine.dispose();
    }
  }, 120000);

  it('every palette body colour clears the night-rain contrast floor, and eyes stay darkest', () => {
    for (const species of SPECIES) {
      for (const [family, triad] of Object.entries(PET_PALETTES[species])) {
        const c = contrast(triad.body, NIGHT_WATER);
        expect(c, `${species} ${family} body vs night water`).toBeGreaterThanOrEqual(NIGHT_CONTRAST_FLOOR);
        expect(luminance(EYE), `${species} ${family} eyes darker than body`).toBeLessThan(luminance(triad.body));
        expect(luminance(EYE), `${species} ${family} eyes darker than accent`).toBeLessThan(luminance(triad.accent));
      }
    }
  });

  it('the Classic preset matches the pre-builder colours for the octopus', () => {
    // the octopus rebuild must not silently recolour the default pet
    const triad = PET_PALETTES.octopus.coral;
    expect(triad.body).toEqual(ANIMAL_COLORS.octopus.body);
    expect(triad.accent).toEqual(ANIMAL_COLORS.octopus.arms);
  });
});
