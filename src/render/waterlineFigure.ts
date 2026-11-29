// The little figure strolling the waterline (docs/ANIMALS.md, "Waterline
// figure") and the fading footprints it leaves behind.
//
// The figure is one merged low-poly mesh in the same style as the beach
// animals (src/render/animals.ts): boxes with per-vertex colours, driven by
// the animal shader's leg-gait (uv.x = ±1) and arm-bob (uv.y = 1) weights,
// so it costs exactly 1 draw call. Its footprints are a second mesh: a pool
// of flat oval prints whose birth times ride in uv.x, fading in the shader
// over WATERLINE_FIGURE.fadeSeconds (src/render/shaders.ts, footprint*), so
// fading costs no per-frame CPU work. 2 draw calls while visible, 0 when the
// beach is not shown.

import type { ShaderMaterial } from '@babylonjs/core/Materials/shaderMaterial';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import type { Scene } from '@babylonjs/core/scene';

import { ANIMAL_COLORS } from '../palette';
import { WATERLINE_FIGURE } from '../config';
import { addBox, finishAnimal, makeBuilder } from './animals';
import type { BeachRenderer } from './beachRenderer';
import type { FigureSnapshot } from '../world/waterlineFigure';

const F = WATERLINE_FIGURE;
const C = ANIMAL_COLORS.figure;

/**
 * A small Monument Valley-ish person, ~0.95 m tall, facing +Z, feet at y = 0:
 * straw sun hat, terracotta shirt, blue shorts, bare legs. Legs (uv.x = ±1)
 * and shoes stride with the animal shader's gait; arms (uv.y = 1) bob with
 * its claw-wave weight.
 */
export function buildFigureMesh(scene: Scene): Mesh {
  const b = makeBuilder();
  // shoes stride with their leg (uv.x = ±1, like the legs)
  for (const side of [-1, 1]) {
    addBox(b, side * 0.055, 0.0225, 0.02, 0.1, 0.045, 0.17, C.shoes, side, 0);
  }
  // legs, alternating gait groups
  for (const side of [-1, 1]) {
    addBox(b, side * 0.055, 0.2, 0, 0.085, 0.315, 0.095, C.skin, side, 0);
  }
  // shorts and shirt
  addBox(b, 0, 0.395, 0, 0.23, 0.13, 0.16, C.shorts, 0, 0);
  addBox(b, 0, 0.59, 0, 0.3, 0.3, 0.18, C.shirt, 0, 0);
  // arms, bobbing with the walk (uv.y = 1)
  for (const side of [-1, 1]) {
    addBox(b, side * 0.185, 0.57, 0, 0.07, 0.26, 0.08, C.skin, 0, 1);
  }
  // head, eyes on the +Z face, straw sun hat
  addBox(b, 0, 0.83, 0, 0.19, 0.18, 0.18, C.skin, 0, 0);
  for (const side of [-1, 1]) {
    addBox(b, side * 0.045, 0.85, 0.095, 0.028, 0.028, 0.028, C.eyes, 0, 0);
  }
  addBox(b, 0, 0.9325, 0, 0.32, 0.025, 0.32, C.hat, 0, 0);
  addBox(b, 0, 0.965, 0, 0.15, 0.04, 0.15, C.hat, 0, 0);
  return finishAnimal(scene, b, 'waterlineFigure');
}

/** Vertices per print: a centre + a 10-segment ring, like the footprints item. */
const PRINT_SEG = 10;
const PRINT_VERTS = PRINT_SEG + 1;

/**
 * A fixed pool of flat oval prints on the sand, one mesh (1 draw call).
 * Only laying a print rewrites vertices; fading is done in the shader from
 * the birth time in uv.x. Unused slots are parked far below the beach.
 */
export class FootprintTrail {
  readonly mesh: Mesh;
  readonly mat: ShaderMaterial;
  private readonly pos: Float32Array;
  private readonly uvs: Float32Array;
  private shownSeq = -1;

  constructor(scene: Scene, renderer: BeachRenderer) {
    this.mat = renderer.createFootprintMaterial(F.fadeSeconds);
    const max = F.maxPrints;
    const pos = new Float32Array(max * PRINT_VERTS * 3);
    const col = new Float32Array(max * PRINT_VERTS * 4);
    const uvs = new Float32Array(max * PRINT_VERTS * 2);
    const idx: number[] = [];
    for (let i = 0; i < max; i++) {
      const base = i * PRINT_VERTS;
      // a real fan at the origin first, so ComputeNormals sees up-facing
      // triangles; the vertices are parked below the beach right after
      pos[base * 3 + 1] = 0.02;
      for (let s = 0; s < PRINT_SEG; s++) {
        const a = (s / PRINT_SEG) * Math.PI * 2;
        pos[(base + 1 + s) * 3] = Math.cos(a) * (F.printWidth / 2);
        pos[(base + 1 + s) * 3 + 1] = 0.012;
        pos[(base + 1 + s) * 3 + 2] = Math.sin(a) * (F.printLength / 2);
      }
      for (let v = 0; v < PRINT_VERTS; v++) {
        col[(base + v) * 4] = C.print[0];
        col[(base + v) * 4 + 1] = C.print[1];
        col[(base + v) * 4 + 2] = C.print[2];
        col[(base + v) * 4 + 3] = 1;
        uvs[(base + v) * 2] = -1e9;
      }
      for (let s = 0; s < PRINT_SEG; s++) {
        idx.push(base, base + 1 + s, base + 1 + ((s + 1) % PRINT_SEG));
      }
    }
    const normals: number[] = [];
    VertexData.ComputeNormals(Array.from(pos), idx, normals);
    // park every print below the beach until it is laid (no flat-shading
    // conversion here: it would duplicate vertices and break the indexed
    // updates below; the prints are flat, so their normals stay up anyway)
    for (let v = 0; v < max * PRINT_VERTS; v++) pos[v * 3 + 1] = -1000;
    this.pos = pos;
    this.uvs = uvs;
    const vd = new VertexData();
    vd.positions = Array.from(pos);
    vd.indices = idx;
    vd.colors = Array.from(col);
    vd.uvs = Array.from(uvs);
    vd.normals = normals;
    const mesh = new Mesh('figureFootprints', scene);
    vd.applyToMesh(mesh, false);
    mesh.isPickable = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.setEnabled(false);
    mesh.markVerticesDataAsUpdatable('position', true);
    mesh.markVerticesDataAsUpdatable('uv', true);
    mesh.material = this.mat;
    this.mesh = mesh;
  }

  /** Re-bake the prints when the snapshot's prints changed; the clock always advances. */
  update(snap: Readonly<FigureSnapshot>): void {
    this.mat.setFloat('uTime', snap.time);
    if (snap.printSeq === this.shownSeq) return;
    this.shownSeq = snap.printSeq;
    const max = F.maxPrints;
    for (let i = 0; i < max; i++) {
      const base = i * PRINT_VERTS;
      if (i < snap.printCount) {
        const k = i * 5;
        const px = snap.prints[k];
        const py = snap.prints[k + 1];
        const pz = snap.prints[k + 2];
        const h = snap.prints[k + 3];
        const born = snap.prints[k + 4];
        const ch = Math.cos(h);
        const sh = Math.sin(h);
        // centre a hair above the sand, the rim on it (like the footprints item)
        this.pos[(base + 0) * 3] = px;
        this.pos[(base + 0) * 3 + 1] = py + 0.02;
        this.pos[(base + 0) * 3 + 2] = pz;
        for (let s = 0; s < PRINT_SEG; s++) {
          const a = (s / PRINT_SEG) * Math.PI * 2;
          const ex = Math.cos(a) * (F.printWidth / 2);
          const ez = Math.sin(a) * (F.printLength / 2);
          const v = base + 1 + s;
          this.pos[v * 3] = px + ex * ch + ez * sh;
          this.pos[v * 3 + 1] = py + 0.012;
          this.pos[v * 3 + 2] = pz - ex * sh + ez * ch;
        }
        for (let v = 0; v < PRINT_VERTS; v++) this.uvs[(base + v) * 2] = born;
      } else {
        for (let v = 0; v < PRINT_VERTS; v++) {
          this.pos[(base + v) * 3] = 0;
          this.pos[(base + v) * 3 + 1] = -1000;
          this.pos[(base + v) * 3 + 2] = 0;
          this.uvs[(base + v) * 2] = -1e9;
        }
      }
    }
    this.mesh.updateVerticesData('position', this.pos);
    this.mesh.updateVerticesData('uv', this.uvs);
    this.mesh.refreshBoundingInfo();
  }

  dispose(): void {
    this.mesh.dispose();
    this.mat.dispose();
  }
}

/**
 * Owns the figure mesh and its footprint trail, syncing them from
 * `WaterlineFigureController.snapshot()`. 2 draw calls while the figure is
 * out, 0 when the beach is not shown.
 */
export class FigureView {
  readonly mesh: Mesh;
  readonly mat: ShaderMaterial;
  readonly trail: FootprintTrail;
  /** the figure lives in its beach's own frame (centred on x = 0): this is where that beach sits along the shore */
  offsetX = 0;

  constructor(scene: Scene, renderer: BeachRenderer) {
    this.mesh = buildFigureMesh(scene);
    this.mat = renderer.createAnimalMaterial(0.15);
    this.mesh.material = this.mat;
    this.trail = new FootprintTrail(scene, renderer);
  }

  update(snap: Readonly<FigureSnapshot>, beachVisible: boolean): void {
    const show = snap.active && beachVisible;
    this.mesh.setEnabled(show);
    this.trail.mesh.setEnabled(show);
    if (!show) return;
    this.mesh.position.set(snap.x + this.offsetX, snap.y, snap.z);
    this.mesh.rotation.set(0, snap.facing, 0);
    this.mat.setFloat('scuttlePhase', snap.scuttlePhase);
    this.mat.setFloat('scuttleAmp', snap.speed > 0.05 ? 1 : 0);
    this.mat.setFloat('clawWave', snap.phase === 'strolling' ? 0.5 : 0);
    this.mat.setFloat('tint', 0);
    this.trail.update(snap);
  }

  dispose(): void {
    this.mesh.dispose();
    this.trail.dispose();
    this.mat.dispose();
  }
}
