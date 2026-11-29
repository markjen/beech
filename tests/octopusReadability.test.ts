// The octopus must read as an octopus from the default top-down play
// camera — and from the builder preview's 3/4 view. The swimmer sits so
// only local y ≈ 0.50 and up breaks the water surface (`swimY` in
// src/world/animals.ts places the origin at surface − kind.top × size +
// 0.05; octopus top 0.55, size 0.9, so local y 0.50 is ~0.005 above the
// surface). The features that have to sit above the waterline are the
// domed mantle and the eyes + glints on its crown.
//
// This test used to pin the tentacles fanning out at the waterline too —
// that was the design that made the pet read as a spider in Mark's
// screenshot (long straight arms in one plane, square eyes merging into
// one black blob). The tentacles now tuck under the mantle, below the
// waterline, and show through the shallow water (the water shader keeps
// shallows see-through); what reads from above is the dome and the face.
// So this test pins the dome and the face, and pins the tentacles
// *below* the waterline, tucked tight around the mantle.
import { describe, expect, it } from 'vitest';
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Scene } from '@babylonjs/core/scene';

import { ANIMAL_COLORS, PET_PALETTES, type RGB } from '../src/palette';
import { buildOctopusMesh } from '../src/render/animals';

/** Local y at which the swimming octopus breaks the water surface. */
const WATERLINE = 0.5;

function heightsOf(mesh: Mesh, color: RGB): number[] {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind) ?? [];
  const colors = mesh.getVerticesData(VertexBuffer.ColorKind) ?? [];
  const heights: number[] = [];
  for (let v = 0; v < positions.length / 3; v++) {
    const r = colors[v * 4];
    const g = colors[v * 4 + 1];
    const b = colors[v * 4 + 2];
    if (Math.abs(r - color[0]) < 1e-4 && Math.abs(g - color[1]) < 1e-4 && Math.abs(b - color[2]) < 1e-4) {
      heights.push(positions[v * 3 + 1]);
    }
  }
  return heights;
}

function positionsOf(mesh: Mesh, color: RGB): { x: number; y: number; z: number }[] {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind) ?? [];
  const colors = mesh.getVerticesData(VertexBuffer.ColorKind) ?? [];
  const out: { x: number; y: number; z: number }[] = [];
  for (let v = 0; v < positions.length / 3; v++) {
    const r = colors[v * 4];
    const g = colors[v * 4 + 1];
    const b = colors[v * 4 + 2];
    if (Math.abs(r - color[0]) < 1e-4 && Math.abs(g - color[1]) < 1e-4 && Math.abs(b - color[2]) < 1e-4) {
      out.push({ x: positions[v * 3], y: positions[v * 3 + 1], z: positions[v * 3 + 2] });
    }
  }
  return out;
}

describe('octopus readability from the top-down camera', () => {
  it('keeps the dome, eyes and eye glints above the waterline, with the tentacles tucked below it', () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const mesh = buildOctopusMesh(scene);
      const c = ANIMAL_COLORS.octopus;
      const pal = PET_PALETTES.octopus.coral;

      const eyes = heightsOf(mesh, c.eyes);
      expect(eyes.length).toBeGreaterThan(0);
      expect(Math.max(...eyes)).toBeGreaterThan(WATERLINE); // peak ≈ 0.54

      const glints = heightsOf(mesh, c.eyeGlint);
      expect(glints.length).toBeGreaterThan(0);
      expect(Math.max(...glints)).toBeGreaterThan(WATERLINE); // top ≈ 0.55
      // glints ride on the top of the eyes, so they read from above
      expect(Math.max(...glints)).toBeGreaterThanOrEqual(Math.max(...eyes) - 0.03);

      // The domed mantle the eyes sit on breaks the surface too — otherwise
      // the eyes would float on nothing.
      const body = heightsOf(mesh, pal.body);
      expect(body.length).toBeGreaterThan(0);
      expect(Math.max(...body)).toBeGreaterThan(WATERLINE); // crown ≈ 0.60

      // Tentacles tuck under the mantle, below the waterline: their tops
      // must NOT fan out at the surface (the old spider silhouette), and
      // they must exist (short curls around the base, y 0.05–0.35).
      const tentacles = heightsOf(mesh, pal.accent);
      expect(tentacles.length).toBeGreaterThan(0);
      expect(Math.max(...tentacles)).toBeLessThan(WATERLINE);
      expect(Math.min(...tentacles)).toBeGreaterThan(0.05);

      // Two eyes, clearly separated in the eye band — no single black
      // blob on the centre line, which is what the screenshot showed.
      const eyeBand = positionsOf(mesh, c.eyes).filter((v) => v.y > 0.42);
      expect(eyeBand.length).toBeGreaterThan(0);
      expect(Math.min(...eyeBand.map((v) => Math.abs(v.x)))).toBeGreaterThanOrEqual(0.06);
      expect(Math.max(...eyeBand.map((v) => Math.abs(v.x)))).toBeGreaterThanOrEqual(0.18);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});
