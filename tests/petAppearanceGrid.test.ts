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

function minHeightOfColor(pos: ArrayLike<number>, col: ArrayLike<number>, target: RGB): number {
  let min = Infinity;
  for (let v = 0; v < pos.length / 3; v++) {
    if (Math.abs(col[v * 4] - target[0]) < 1e-4 && Math.abs(col[v * 4 + 1] - target[1]) < 1e-4 && Math.abs(col[v * 4 + 2] - target[2]) < 1e-4) {
      min = Math.min(min, pos[v * 3 + 1]);
    }
  }
  return min;
}

/** vertices of one colour, as {x, y, z} triples */
function vertsOfColor(pos: ArrayLike<number>, col: ArrayLike<number>, target: RGB): { x: number; y: number; z: number }[] {
  const out: { x: number; y: number; z: number }[] = [];
  for (let v = 0; v < pos.length / 3; v++) {
    if (Math.abs(col[v * 4] - target[0]) < 1e-4 && Math.abs(col[v * 4 + 1] - target[1]) < 1e-4 && Math.abs(col[v * 4 + 2] - target[2]) < 1e-4) {
      out.push({ x: pos[v * 3], y: pos[v * 3 + 1], z: pos[v * 3 + 2] });
    }
  }
  return out;
}

/** widest radius from the vertical axis, optionally only within a height band */
function radialExtent(vs: { x: number; y: number; z: number }[], yMin = -Infinity, yMax = Infinity): number {
  let max = 0;
  for (const v of vs) {
    if (v.y < yMin || v.y > yMax) continue;
    max = Math.max(max, Math.hypot(v.x, v.z));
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
            // octopus: every combo keeps eyes, glints and the mantle top
            // above the waterline. The tentacles are deliberately NOT up
            // here any more: they tuck under the mantle, below the
            // waterline, and show through the shallow water — fanning them
            // out at the waterline is what made the pet read as a spider.
            if (species === 'octopus') {
              const pal = PET_PALETTES.octopus[appearance.palette];
              expect(maxHeightOfColor(pos, col, EYE), `octopus eyes ${JSON.stringify(appearance)}`).toBeGreaterThan(OCTOPUS_WATERLINE);
              expect(maxHeightOfColor(pos, col, GLINT), `octopus glints ${JSON.stringify(appearance)}`).toBeGreaterThan(OCTOPUS_WATERLINE);
              expect(maxHeightOfColor(pos, col, pal.accent), `octopus tentacles stay below the waterline ${JSON.stringify(appearance)}`).toBeLessThan(OCTOPUS_WATERLINE);
              expect(minHeightOfColor(pos, col, pal.accent), `octopus tentacles exist ${JSON.stringify(appearance)}`).toBeLessThan(0.35);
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

  // The preview camera in src/ui/petBuilder.ts: 3/4 front view, face
  // turned toward the camera. The face-forward angle follows from the
  // camera azimuth the same way the preview computes it.
  const PREVIEW_ALPHA = -1.1;
  const PREVIEW_BETA = 1.15;
  const FACE_ANGLE = Math.atan2(Math.cos(PREVIEW_ALPHA), Math.sin(PREVIEW_ALPHA));

  it('octopus reads as a dome with a face, not a spider — every combination', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      // preview screen axes: camera offset dir, view dir, right, up
      const co = [
        Math.cos(PREVIEW_ALPHA) * Math.sin(PREVIEW_BETA),
        Math.cos(PREVIEW_BETA),
        Math.sin(PREVIEW_ALPHA) * Math.sin(PREVIEW_BETA),
      ];
      const view = [-co[0], -co[1], -co[2]];
      const cross = (a: number[], b: number[]): number[] => [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
      ];
      const norm = (a: number[]): number[] => {
        const l = Math.hypot(...a);
        return a.map((v) => v / l);
      };
      const right = norm(cross(view, [0, 1, 0]));
      const up = cross(right, view);
      const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      for (const appearance of allAppearances('octopus')) {
        const mesh = buildPetMesh(scene, 'octopus', appearance);
        try {
          const { pos, col } = vertices(mesh);
          const pal = PET_PALETTES.octopus[appearance.palette];
          const body = vertsOfColor(pos, col, pal.body);
          const accent = vertsOfColor(pos, col, pal.accent);
          const eyes = vertsOfColor(pos, col, EYE);
          const glints = vertsOfColor(pos, col, GLINT);
          const tag = JSON.stringify(appearance);
          // tentacles are short curls around the dome, never a star:
          // their widest radius is at most 1.35× the mantle's (the old
          // waterline fan was ~1.8× by this metric, the spider in the
          // screenshot)
          expect(radialExtent(accent) / radialExtent(body), `octopus tentacle footprint ${tag}`).toBeLessThanOrEqual(1.35);
          // the dome is a dome: the crown (above y 0.5) is narrower than
          // the base (below y 0.35), not a slab
          expect(radialExtent(body, 0.5), `octopus crown narrower than base ${tag}`).toBeLessThan(radialExtent(body, -Infinity, 0.35));
          // two eyes, clearly separated: in the eye band (y > 0.42) no
          // eye vertex sits on the centre line, and the eyes reach wide
          const eyeBand = eyes.filter((v) => v.y > 0.42);
          expect(eyeBand.length, `octopus eyes in band ${tag}`).toBeGreaterThan(0);
          expect(Math.min(...eyeBand.map((v) => Math.abs(v.x))), `octopus eye centre gap ${tag}`).toBeGreaterThanOrEqual(0.06);
          expect(Math.max(...eyeBand.map((v) => Math.abs(v.x))), `octopus eyes wide ${tag}`).toBeGreaterThanOrEqual(0.18);
          // eyes are round discs, not square boxes: the rim verts of each
          // eye — eye-coloured verts at radius 0.045–0.09 from the eye
          // centre (the disc's outer ring; the inner ring sits below
          // 0.045, lash boxes above 0.09) — spread over at least 6 of 8
          // octants. A square box eye puts its rim verts at 4 diagonal
          // corners only, so a regression to box eyes fails here even
          // though the separation checks above still pass
          for (const side of [-1, 1]) {
            const eyeCy = appearance.face === 'sleepy-happy' ? 0.48 : 0.46;
            const rim = eyes.filter((v) => {
              if (Math.abs(v.x - side * 0.16) >= 0.11 || v.y < 0.36 || v.y > 0.6) return false;
              const r = Math.hypot(v.x - side * 0.16, v.y - eyeCy);
              return r >= 0.045 && r <= 0.09;
            });
            const octants = new Set(
              rim.map((v) => Math.floor(((Math.atan2(v.y - eyeCy, v.x - side * 0.16) + Math.PI) / (Math.PI / 4)) % 8)),
            );
            expect(octants.size, `octopus eye roundness ${tag}`).toBeGreaterThanOrEqual(6);
          }
          // glints ride on the top of the eyes, so they read from above
          expect(Math.max(...glints.map((v) => v.y)), `octopus glint height ${tag}`).toBeGreaterThanOrEqual(
            Math.max(...eyes.map((v) => v.y)) - 0.03,
          );
          // 3/4 preview view (mesh turned face-forward, as the preview
          // does): the two eyes stay separated on screen, above the
          // mantle's middle, straddling its centre — they must not merge
          // into one blob, which is what the screenshot showed
          const rotY = (v: { x: number; y: number; z: number }): number[] => {
            const c = Math.cos(FACE_ANGLE);
            const s = Math.sin(FACE_ANGLE);
            return [v.x * c + v.z * s, v.y, -v.x * s + v.z * c];
          };
          const project = (v: { x: number; y: number; z: number }): [number, number] => {
            const p = rotY(v);
            return [dot(p, right), dot(p, up)];
          };
          const mean = (vs: { x: number; y: number; z: number }[]): { x: number; y: number; z: number } => {
            const m = { x: 0, y: 0, z: 0 };
            for (const v of vs) {
              m.x += v.x;
              m.y += v.y;
              m.z += v.z;
            }
            m.x /= vs.length;
            m.y /= vs.length;
            m.z /= vs.length;
            return m;
          };
          const leftEye = project(mean(eyeBand.filter((v) => v.x < 0)));
          const rightEye = project(mean(eyeBand.filter((v) => v.x > 0)));
          const mantle = project(mean(body));
          expect(Math.abs(leftEye[0] - rightEye[0]), `octopus eyes separated on screen ${tag}`).toBeGreaterThanOrEqual(0.12);
          // the eyes sit in the upper half of the pet's silhouette on
          // screen (the face tilts toward the camera, so they project
          // below the mantle's mean — compare against the silhouette,
          // not the mantle mean)
          const allScreenY = (() => {
            const ys: number[] = [];
            for (let v = 0; v < pos.length / 3; v++) {
              ys.push(project({ x: pos[v * 3], y: pos[v * 3 + 1], z: pos[v * 3 + 2] })[1]);
            }
            return ys;
          })();
          const midY = (Math.min(...allScreenY) + Math.max(...allScreenY)) / 2;
          expect(Math.min(leftEye[1], rightEye[1]), `octopus eyes in upper half on screen ${tag}`).toBeGreaterThan(midY);
          expect(mantle[0], `octopus eyes straddle the centre ${tag}`).toBeGreaterThan(Math.min(leftEye[0], rightEye[0]));
          expect(mantle[0], `octopus eyes straddle the centre ${tag}`).toBeLessThan(Math.max(leftEye[0], rightEye[0]));
        } finally {
          mesh.dispose();
        }
      }
    } finally {
      scene.dispose();
      engine.dispose();
    }
  }, 120000);

  it('the Classic preset matches the pre-builder colours for the octopus', () => {
    // the octopus rebuild must not silently recolour the default pet
    const triad = PET_PALETTES.octopus.coral;
    expect(triad.body).toEqual(ANIMAL_COLORS.octopus.body);
    expect(triad.accent).toEqual(ANIMAL_COLORS.octopus.arms);
  });
});
