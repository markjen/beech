// Renders wild beach visitors (and later, resident pets).
//
// Each species is built as a single merged low-poly mesh with per-vertex
// colours and GPU animation weights packed in UVs, so an active visitor costs
// exactly 1 draw call — and 0 draw calls when absent (setEnabled(false)),
// keeping the idle scene inside perf/budget.json.

import type { ShaderMaterial } from '@babylonjs/core/Materials/shaderMaterial';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import type { Scene } from '@babylonjs/core/scene';

import { Color3 } from '@babylonjs/core/Maths/math.color';

import { ANIMAL_COLORS, PET_PALETTES, type PetPaletteTriad, type RGB } from '../palette';
import type { AnimalSnapshot, AnimalSpecies } from '../world/animals';
import { appearanceKey, classicAppearance, sanitizeAppearance, type PetAppearance } from '../world/petAppearance';
import type { BeachRenderer } from './beachRenderer';

/** Fixed eye colours for every species (docs/PET_BUILDER.md face rule). */
const EYE = ANIMAL_COLORS.octopus.eyes;
const GLINT = ANIMAL_COLORS.octopus.eyeGlint;
/** Camo tint cap (docs/PET_BUILDER.md): a still octopus softens toward the sand, it never becomes the sand. */
export const CAMO_TINT_CAP = 0.35;

/** Resolve an untrusted appearance to a valid one for a species (Classic on garbage). */
function resolveAppearance(species: AnimalSpecies, appearance?: PetAppearance | null): PetAppearance {
  return sanitizeAppearance(species, appearance) ?? classicAppearance(species);
}

/** The palette triad for a resolved appearance. */
function paletteFor(species: AnimalSpecies, appearance: PetAppearance): PetPaletteTriad {
  return PET_PALETTES[species]?.[appearance.palette] ?? PET_PALETTES[species].coral;
}

interface EyeAnchor {
  x: number;
  y: number;
  z: number;
  /** eye box size (eyes are always at least 11% of head width) */
  size: number;
  /** tip up-forward, for eyes that must read from the top-down camera */
  rx?: number;
}

/**
 * The Face slot, shared by every species (docs/PET_BUILDER.md): two round
 * dark eyes with a pale glint each, at the species' eye anchors. Lashes are
 * three small boxes per eye; freckles are two accent-tone boxes per cheek.
 * Eyes, glints and freckles pass alpha 0 so the camo tint never washes them
 * out. `sleepy-happy` halves the eye height — a calm face, no mouth needed.
 */
function addFace(b: Builder, anchors: [EyeAnchor, EyeAnchor], face: string, accent: RGB): void {
  for (const a of anchors) {
    const rx = a.rx ?? 0;
    const eyeH = face === 'sleepy-happy' ? a.size * 0.45 : a.size;
    const eyeY = face === 'sleepy-happy' ? a.y - a.size * 0.2 : a.y;
    addBox(b, a.x, eyeY, a.z, a.size, eyeH, a.size, EYE, 0, 0, rx, 0, 0, 0);
    addBox(b, a.x, eyeY + a.size * 0.42, a.z + a.size * 0.1, a.size * 0.38, a.size * 0.18, a.size * 0.38, GLINT, 0, 0, rx, 0, 0, 0);
    if (face === 'lash-freckle') {
      for (const dx of [-0.45, 0, 0.45]) {
        addBox(b, a.x + dx * a.size, a.y + a.size * 0.72, a.z, a.size * 0.16, a.size * 0.3, a.size * 0.16, EYE, 0, 0, rx, 0, dx * 0.5, 0);
      }
      for (const dy of [0, 1]) {
        addBox(b, a.x + (a.x < 0 ? -1 : 1) * a.size * 0.9, a.y - a.size * (0.55 + dy * 0.35), a.z + a.size * 0.15, a.size * 0.18, a.size * 0.18, a.size * 0.18, accent, 0, 0, rx, 0, 0, 0);
      }
    }
  }
}

interface Builder {
  P: number[];
  C: number[];
  UV: number[];
  I: number[];
}

function makeBuilder(): Builder {
  return { P: [], C: [], UV: [], I: [] };
}

/** Append an oriented box with a solid vertex colour and UV animation weights. */
function addBox(
  b: Builder,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  col: RGB,
  uvx: number,
  uvy: number,
  rx = 0,
  ry = 0,
  rz = 0,
  alpha = 1,
): void {
  const base = b.P.length / 3;
  const cxR = Math.cos(rx), sxR = Math.sin(rx);
  const cyR = Math.cos(ry), syR = Math.sin(ry);
  const czR = Math.cos(rz), szR = Math.sin(rz);
  for (const [x, y, z] of [
    [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
    [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
  ]) {
    let lx = (x * sx) * 0.5;
    let ly = (y * sy) * 0.5;
    let lz = (z * sz) * 0.5;
    // rotate X, then Z, then Y
    let ty = ly * cxR - lz * sxR;
    let tz = ly * sxR + lz * cxR;
    ly = ty; lz = tz;
    const tx = lx * czR - ly * szR;
    ty = lx * szR + ly * czR;
    lx = tx; ly = ty;
    const fx = lx * cyR + lz * syR;
    const fz = -lx * syR + lz * cyR;
    b.P.push(cx + fx, cy + ly, cz + fz);
    b.C.push(col[0], col[1], col[2], alpha);
    b.UV.push(uvx, uvy);
  }
  for (const f of [
    [0, 1, 2, 0, 2, 3],
    [4, 6, 5, 4, 7, 6],
    [0, 4, 5, 0, 5, 1],
    [3, 2, 6, 3, 6, 7],
    [0, 3, 7, 0, 7, 4],
    [1, 5, 6, 1, 6, 2],
  ]) {
    for (const k of f) b.I.push(base + k);
  }
}

/**
 * Low-poly sand crab, unit carapace width = 1.0 along X, facing +Z, resting
 * its feet at y = 0. Pet Builder (docs/PET_BUILDER.md): Body scales the
 * carapace dome, Face picks the eyestalk height, Detail swaps the claws;
 * Palette supplies shell / claws / belly. Legs keep the species' warm leg
 * tone; eyes are the fixed near-black + glint.
 */
export function buildCrabMesh(scene: Scene, appearance?: PetAppearance | null): Mesh {
  const b = makeBuilder();
  const a = resolveAppearance('crab', appearance);
  const pal = paletteFor('crab', a);
  const c = ANIMAL_COLORS.crab;

  // Carapace: wide hexagonal-ish faceted dome (upper shell + tapered lower belly)
  const seg = 8;
  const dome =
    a.body === 'chubby-round'
      ? { rx: 0.46, rz: 0.38, yMid: 0.25, yTop: 0.44 }
      : a.body === 'tall-dome'
        ? { rx: 0.44, rz: 0.35, yMid: 0.26, yTop: 0.45 }
        : { rx: 0.5, rz: 0.36, yMid: 0.24, yTop: 0.41 };
  const { rx, rz, yMid, yTop } = dome;
  const yBot = 0.14;

  const midRing = b.P.length / 3;
  for (let s = 0; s < seg; s++) {
    const a = (s / seg) * Math.PI * 2;
    // slightly broader in front than back, like a real beach crab
    const frontWiden = Math.sin(a) > 0 ? 1.06 : 0.92;
    b.P.push(Math.cos(a) * rx * frontWiden, yMid, Math.sin(a) * rz);
    b.C.push(pal.body[0], pal.body[1], pal.body[2], 1);
    b.UV.push(0, 0);
  }
  const topRing = b.P.length / 3;
  for (let s = 0; s < seg; s++) {
    const a = (s / seg) * Math.PI * 2;
    b.P.push(Math.cos(a) * rx * 0.62, yTop, Math.sin(a) * rz * 0.62);
    b.C.push(pal.body[0], pal.body[1], pal.body[2], 1);
    b.UV.push(0, 0);
  }
  const topCenter = b.P.length / 3;
  b.P.push(0, yTop + 0.04, 0);
  b.C.push(pal.body[0], pal.body[1], pal.body[2], 1);
  b.UV.push(0, 0);

  const botCenter = b.P.length / 3;
  b.P.push(0, yBot, 0);
  b.C.push(pal.belly[0], pal.belly[1], pal.belly[2], 1);
  b.UV.push(0, 0);

  for (let s = 0; s < seg; s++) {
    const n = (s + 1) % seg;
    // upper bevel
    b.I.push(midRing + s, topRing + s, midRing + n, midRing + n, topRing + s, topRing + n);
    // flat crown
    b.I.push(topRing + s, topCenter, topRing + n);
    // underside
    b.I.push(midRing + n, botCenter, midRing + s);
  }

  // Face: two cute eyestalks & dark bead eyes on the front (+Z). Tall
  // stalks are the Classic look; short stalks sit lower; sleepy-happy
  // halves the eye height (see addFace).
  const stalkH = a.face === 'short-stalks' || a.face === 'sleepy-happy' ? 0.08 : 0.13;
  const eyeSize = a.face === 'sleepy-happy' ? 0.045 : 0.085;
  for (const side of [-1, 1]) {
    addBox(b, side * 0.16, yTop + 0.03, rz * 0.72, 0.055, stalkH, 0.055, c.legs, 0, 0, 0.2, 0, -side * 0.18);
    addBox(b, side * 0.18, yTop + stalkH * 0.55, rz * 0.76, eyeSize, eyeSize, eyeSize, EYE, 0, 0, 0, 0, 0, 0);
    addBox(b, side * 0.18, yTop + stalkH * 0.55 + eyeSize * 0.42, rz * 0.76 + 0.01, eyeSize * 0.38, eyeSize * 0.18, eyeSize * 0.38, GLINT, 0, 0, 0, 0, 0, 0);
  }

  // Detail: two front claws (chelipeds), tagged with uv.y = 1 for waving.
  // Chunky Wave is the Classic look; Round Pincers are shorter and wider;
  // Little Mitts are small and round. Always oversized and friendly, no points.
  const claw =
    a.detail === 'round-pincers'
      ? { arm: [0.24, 0.12, 0.14] as const, main: [0.22, 0.18, 0.22] as const, thumb: [0.12, 0.09, 0.1] as const }
      : a.detail === 'little-mitts'
        ? { arm: [0.2, 0.1, 0.11] as const, main: [0.18, 0.14, 0.15] as const, thumb: [0.1, 0.07, 0.08] as const }
        : { arm: [0.26, 0.11, 0.13] as const, main: [0.28, 0.16, 0.18] as const, thumb: [0.14, 0.08, 0.09] as const };
  for (const side of [-1, 1]) {
    // arm reaching forward-outward
    addBox(b, side * 0.42, yMid - 0.02, rz * 0.88, claw.arm[0], claw.arm[1], claw.arm[2], pal.accent, 0, 0.6, 0, -side * 0.65, 0);
    // main pincer claw curving inward
    addBox(b, side * 0.44, yMid + 0.03, rz * 1.32, claw.main[0], claw.main[1], claw.main[2], pal.accent, 0, 1.0, 0, side * 0.45, -side * 0.12);
    // small inner thumb
    addBox(b, side * 0.30, yMid - 0.01, rz * 1.44, claw.thumb[0], claw.thumb[1], claw.thumb[2], pal.accent, 0, 1.0, 0, side * 0.25, 0);
  }

  // 8 walking legs (4 per side): alternating uv.x = +1 / -1 for tripod crab scuttle
  const legZ = [0.16, 0.04, -0.09, -0.21];
  const legYaw = [0.28, 0.08, -0.14, -0.36];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 4; i++) {
      const group = (i + (side > 0 ? 0 : 1)) % 2 === 0 ? 1 : -1;
      const z0 = legZ[i];
      const yaw = side * legYaw[i];
      // upper segment going out and slightly up
      addBox(b, side * 0.58, yMid - 0.02, z0, 0.30, 0.075, 0.075, c.legs, group, 0, 0, yaw, side * 0.28);
      // lower segment going out and down to the sand (y ≈ 0.03)
      addBox(b, side * 0.78, 0.11, z0 - Math.sin(yaw) * 0.10, 0.07, 0.24, 0.07, c.legs, group, 0, 0, yaw, side * 0.42);
    }
  }

  const vd = new VertexData();
  vd.positions = b.P;
  vd.indices = b.I;
  vd.colors = b.C;
  vd.uvs = b.UV;
  const normals: number[] = [];
  VertexData.ComputeNormals(b.P, b.I, normals);
  vd.normals = normals;

  const mesh = new Mesh('wildCrab', scene);
  vd.applyToMesh(mesh, false);
  mesh.convertToFlatShadedMesh();
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.setEnabled(false);
  return mesh;
}

/** A small pile of golden crumbs, shrimp bits, and kelp on the sand (1 draw call, hidden when absent). */
function buildTreatMesh(scene: Scene): Mesh {
  const b = makeBuilder();
  const c = ANIMAL_COLORS.treat;
  addBox(b, -0.05, 0.03, 0.02, 0.08, 0.06, 0.07, c.crumb, 0, 0, 0.1, 0.4, 0.1, 0);
  addBox(b, 0.05, 0.035, -0.03, 0.09, 0.07, 0.08, c.shrimp, 0, 0, -0.1, 1.1, 0.15, 0);
  addBox(b, 0.0, 0.025, 0.05, 0.07, 0.05, 0.06, c.crumb, 0, 0, 0.2, 0.8, 0, 0);
  addBox(b, 0.02, 0.015, -0.01, 0.16, 0.025, 0.05, c.kelp, 0, 0, 0, 0.5, 0, 0);

  const vd = new VertexData();
  vd.positions = b.P;
  vd.indices = b.I;
  vd.colors = b.C;
  vd.uvs = b.UV;
  const normals: number[] = [];
  VertexData.ComputeNormals(b.P, b.I, normals);
  vd.normals = normals;

  const mesh = new Mesh('animalTreat', scene);
  vd.applyToMesh(mesh, false);
  mesh.convertToFlatShadedMesh();
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.setEnabled(false);
  return mesh;
}

function finishAnimal(scene: Scene, b: Builder, name: string): Mesh {
  const vd = new VertexData();
  vd.positions = b.P;
  vd.indices = b.I;
  vd.colors = b.C;
  vd.uvs = b.UV;
  const normals: number[] = [];
  VertexData.ComputeNormals(b.P, b.I, normals);
  vd.normals = normals;
  const mesh = new Mesh(name, scene);
  vd.applyToMesh(mesh, false);
  mesh.convertToFlatShadedMesh();
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.setEnabled(false);
  return mesh;
}

/** Sandpiper: unit height ≈ 0.9, facing +Z, feet at y = 0. Wings (uv.y = 1) flap; legs (uv.x = ±1) step.
 * Pet Builder (docs/PET_BUILDER.md): Body scales the torso, Face places the
 * round eyes on the head, Detail swaps wings + beak; Palette supplies back /
 * belly. The beak and legs keep the species' dark tones. */
export function buildSandpiperMesh(scene: Scene, appearance?: PetAppearance | null): Mesh {
  const b = makeBuilder();
  const a = resolveAppearance('sandpiper', appearance);
  const pal = paletteFor('sandpiper', a);
  const c = ANIMAL_COLORS.sandpiper;
  // Body: round torso, brown back, white breast
  const torso =
    a.body === 'chubby-round'
      ? { w: 0.36, h: 0.24, l: 0.46 }
      : a.body === 'sleek'
        ? { w: 0.25, h: 0.2, l: 0.52 }
        : { w: 0.3, h: 0.22, l: 0.46 };
  addBox(b, 0, 0.5, 0, torso.w, torso.h, torso.l, pal.body, 0, 0, -0.12, 0, 0);
  addBox(b, 0, 0.44, 0.06, torso.w * 0.87, 0.16, torso.l * 0.78, pal.belly, 0, 0, -0.12, 0, 0);
  // head and beak (length varies by Detail, never sharp-thin)
  addBox(b, 0, 0.7, 0.24, 0.17, 0.16, 0.17, pal.body, 0, 0);
  // Short Beak is 0.20 vs 0.26: visibly shorter, but the tip still keeps the
  // silhouette inside the ±10% proportion lock (a 0.16 beak shrank it 10.4%).
  const beakLen = a.detail === 'short-beak' ? 0.2 : 0.26;
  addBox(b, 0, 0.67, 0.32 + beakLen / 2, 0.045, 0.045, beakLen, c.beak, 0, 0, 0.12, 0, 0, 0);
  // Face: round eyes on the head
  addFace(
    b,
    [
      { x: -0.09, y: 0.72, z: 0.3, size: 0.035 },
      { x: 0.09, y: 0.72, z: 0.3, size: 0.035 },
    ],
    a.face,
    pal.accent,
  );
  // Detail: folded wings that lift when it flies (tucked = flatter, shorter)
  const wing = a.detail === 'tucked-wings' ? { w: 0.05, h: 0.1, l: 0.32, tilt: 0.05 } : { w: 0.06, h: 0.12, l: 0.4, tilt: 0.2 };
  for (const side of [-1, 1]) {
    addBox(b, side * 0.075, 0.73, 0.3, 0.03, 0.03, 0.03, c.beak, 0, 0, 0, 0, 0, 0);
    addBox(b, side * 0.17, 0.55, -0.04, wing.w, wing.h, wing.l, pal.accent, 0, 1, -0.1, 0, side * wing.tilt);
    // thin legs, alternating
    addBox(b, side * 0.07, 0.18, 0.02, 0.035, 0.36, 0.035, c.legs, side, 0, 0, 0, 0, 0);
    addBox(b, side * 0.07, 0.01, 0.06, 0.07, 0.02, 0.12, c.legs, side, 0, 0, 0, 0, 0);
  }
  // tail
  addBox(b, 0, 0.53, -0.3, 0.14, 0.05, 0.16, pal.accent, 0, 0, 0.25, 0, 0);
  return finishAnimal(scene, b, 'petSandpiper');
}

/**
 * Octopus (Pet Builder reference build, docs/PET_BUILDER.md): mantle up to
 * y ≈ 0.55 at unit size, eight short curled tentacles tucked under the
 * mantle (uv.x = ±1: they ripple).
 *
 * Readability from the default top-down play camera: the swimmer sits so
 * only local y ≈ 0.50 and up breaks the water surface (see `swimY`), so the
 * features that have to read as an octopus live at the top of the mesh. The
 * eyes sit on the front of the mantle crown, tipped up-forward, with a pale
 * glint on each, and the tentacles curl at the waterline (tops at y ≈ 0.52)
 * instead of trailing along the seabed — from above the animal reads as a
 * domed mantle, two dark eyes, and eight curled arms, at any facing.
 *
 * Non-negotiables (docs/PET_BUILDER.md): mantle top ≥ 0.55, crown narrower
 * than the base, eight two-segment tentacles with a curl at the tip, tips
 * pointing in or up, never splayed. The three Detail variants change curl,
 * never spread: they share the same segment radii and maximum splay, so the
 * footprint stays within ±10% across bodies. Eyes, glints and tentacle
 * accents pass alpha 0 so the camo tint (capped at 0.35 in AnimalView)
 * never washes them out.
 *
 * Exported for tests/octopusReadability.test.ts, which pins the
 * above-the-waterline geometry.
 */
/**
 * A round eye: a small faceted disc facing +Z, tipped up-forward, with a
 * pale glint disc on its upper half. Box eyes read as squares from the
 * front (the screenshot's goggles) and merge into one black blob from
 * above; a disc reads round from the front AND from the top-down camera,
 * where only its top edge and glint show. `hScale` squashes the disc for
 * sleepy-happy (a calm half-closed eye). Lashes, freckles, blush and the
 * tiny smile are geometry, not texture — small boxes at the cheek anchors,
 * in the accent tone (blush/freckles) or the eye tone (lashes/smile).
 * Eyes, glints and all face detail pass alpha 0 so the camo tint never
 * washes them out.
 */
function addRoundEye(
  b: Builder,
  cx: number,
  cy: number,
  cz: number,
  size: number,
  rx: number,
  hScale: number,
  face: string,
  accent: RGB,
): void {
  // the disc: outer ring, inner ring a touch proud, centre — all EYE
  const seg = 8;
  const rOut = size * 0.55;
  const rIn = size * 0.36;
  const depth = size * 0.2;
  const rot = (dx: number, dy: number, dz: number): [number, number, number] => {
    const c = Math.cos(rx);
    const s = Math.sin(rx);
    return [cx + dx, cy + dy * c - dz * s, cz + dy * s + dz * c];
  };
  const pushDisc = (r: number, z: number, col: RGB, yScale: number, ox = 0, oy = 0): number => {
    const base = b.P.length / 3;
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const [x, y, zz] = rot(ox + Math.cos(a) * r, oy + Math.sin(a) * r * yScale, z);
      b.P.push(x, y, zz);
      b.C.push(col[0], col[1], col[2], 0);
      b.UV.push(0, 0);
    }
    return base;
  };
  const outer = pushDisc(rOut, 0, EYE, hScale);
  const inner = pushDisc(rIn, depth, EYE, hScale);
  const centre = b.P.length / 3;
  {
    const [x, y, z] = rot(0, 0, depth);
    b.P.push(x, y, z);
    b.C.push(EYE[0], EYE[1], EYE[2], 0);
    b.UV.push(0, 0);
  }
  for (let s = 0; s < seg; s++) {
    const n = (s + 1) % seg;
    b.I.push(outer + s, inner + s, outer + n, outer + n, inner + s, inner + n);
    b.I.push(inner + s, centre, inner + n);
  }
  // glint: a small pale disc on the upper half of the eye, proud of the
  // eye face so it reads from above as well as from the front. Offset up
  // and toward the middle of the face (sided by the eye's centre, so it
  // is inward for both eyes)
  const glintOx = -Math.sign(cx) * size * 0.08;
  const glintOy = size * 0.3 * hScale;
  const gOut = pushDisc(size * 0.22, depth + size * 0.12, GLINT, hScale, glintOx, glintOy);
  const gIn = pushDisc(size * 0.12, depth + size * 0.16, GLINT, hScale, glintOx, glintOy);
  const gCentre = b.P.length / 3;
  {
    // glint centre sits up and slightly toward the middle of the face
    const [x, y, z] = rot(glintOx, glintOy, depth + size * 0.16);
    b.P.push(x, y, z);
    b.C.push(GLINT[0], GLINT[1], GLINT[2], 0);
    b.UV.push(0, 0);
  }
  for (let s = 0; s < seg; s++) {
    const n = (s + 1) % seg;
    b.I.push(gOut + s, gIn + s, gOut + n, gOut + n, gIn + s, gIn + n);
    b.I.push(gIn + s, gCentre, gIn + n);
  }
  const side = cx < 0 ? -1 : 1;
  if (face === 'lash-freckle') {
    // lashes sit on the top edge of the eye, not above the dome
    for (const dx of [-0.45, 0, 0.45]) {
      addBox(b, cx + dx * size, cy + size * 0.5, cz + size * 0.15, size * 0.16, size * 0.3, size * 0.16, EYE, 0, 0, rx, 0, dx * 0.5, 0);
    }
    // freckles: two accent dots on the cheek below the eye, on the dome
    for (const dy of [0, 1]) {
      addBox(b, cx + side * size * 0.15, cy - size * (0.55 + dy * 0.35), cz + size * 0.05, size * 0.18, size * 0.18, size * 0.18, accent, 0, 0, rx, 0, 0, 0);
    }
  }
  if (face === 'classic-round') {
    // blush: one soft accent patch on the cheek below the eye
    addBox(b, cx + side * size * 0.15, cy - size * 0.62, cz + size * 0.05, size * 0.4, size * 0.3, size * 0.2, accent, 0, 0, rx, 0, 0, 0);
  }
}

/**
 * Octopus: a faceted dome mantle (rings, like the crab's carapace — never
 * stacked slabs), eight short tentacles tucked under the mantle with their
 * tips curled up in the vertical plane, and two big round disc eyes with
 * glints on the front of the crown. Mockup A (docs/PET_BUILDER.md): the
 * dome and the eyes are what read from above — the tentacles are short
 * curls peeking out around the base, never straight splayed star legs.
 * Mantle top ≥ 0.55 at unit size, so it breaks the swim line (see swimY);
 * the eyes sit on the crown front, tipped up-forward, with their glints
 * on top so they read from the top-down camera too. The tentacles live
 * under the mantle, below the waterline, and show through the shallow
 * water (the water shader keeps shallows see-through) — the old design
 * fanned them out at the waterline, which is exactly what made the pet
 * read as a spider from above. Still a single merged low-poly mesh
 * (1 draw call); eyes/glints/detail pass alpha 0 so the camo tint
 * (capped at 0.35) never washes them out.
 */
export function buildOctopusMesh(scene: Scene, appearance?: PetAppearance | null): Mesh {
  const b = makeBuilder();
  const a = resolveAppearance('octopus', appearance);
  const pal = paletteFor('octopus', a);
  // Body: faceted dome. Every body keeps the crown top at or above 0.55
  // and the same footprint within the proportion lock — bodies differ in
  // roundness, never in size.
  const dome =
    a.body === 'round-voxel'
      ? { seg: 6, rx: 0.25, rz: 0.25, yMid: 0.28, yTop: 0.51, yBot: 0.1 }
      : a.body === 'soft-round'
        ? { seg: 8, rx: 0.24, rz: 0.23, yMid: 0.32, yTop: 0.53, yBot: 0.12 }
        : { seg: 8, rx: 0.23, rz: 0.24, yMid: 0.3, yTop: 0.56, yBot: 0.1 };
  const { seg, rx, rz, yMid, yTop, yBot } = dome;
  const midRing = b.P.length / 3;
  for (let s = 0; s < seg; s++) {
    const ang = (s / seg) * Math.PI * 2;
    // slightly broader in front than back, like a real octopus mantle
    const frontWiden = Math.sin(ang) > 0 ? 1.05 : 0.92;
    b.P.push(Math.cos(ang) * rx * frontWiden, yMid, Math.sin(ang) * rz);
    b.C.push(pal.body[0], pal.body[1], pal.body[2], 1);
    b.UV.push(0, 0);
  }
  const topRing = b.P.length / 3;
  for (let s = 0; s < seg; s++) {
    const ang = (s / seg) * Math.PI * 2;
    b.P.push(Math.cos(ang) * rx * 0.62, yTop, Math.sin(ang) * rz * 0.62);
    b.C.push(pal.body[0], pal.body[1], pal.body[2], 1);
    b.UV.push(0, 0);
  }
  const topCenter = b.P.length / 3;
  b.P.push(0, yTop + 0.04, 0);
  b.C.push(pal.body[0], pal.body[1], pal.body[2], 1);
  b.UV.push(0, 0);
  const botCenter = b.P.length / 3;
  b.P.push(0, yBot, 0);
  b.C.push(pal.belly[0], pal.belly[1], pal.belly[2], 1);
  b.UV.push(0, 0);
  for (let s = 0; s < seg; s++) {
    const n = (s + 1) % seg;
    // upper bevel
    b.I.push(midRing + s, topRing + s, midRing + n, midRing + n, topRing + s, topRing + n);
    // flat crown
    b.I.push(topRing + s, topCenter, topRing + n);
    // underside
    b.I.push(midRing + n, botCenter, midRing + s);
  }
  // Face: two big round eyes on the front of the crown, tipped up-forward
  // so they read from above as well as from the front. Clearly separated:
  // the gap between the inner edges (0.155) is nearly as wide as either
  // eye (0.165), so the two eyes never read as one blob. They sit low
  // enough on the crown that dome shows above them (mockup A) — eyes at
  // the very top read as ears, not a face.
  const eyeSize = 0.15;
  const eyeY = 0.46;
  const eyeZ = 0.135;
  // sleepy-happy: a calm half-closed eye — squashed to 0.6 and lifted 0.02,
  // so even the squashed eye's top stays above the 0.50 swim line (at 0.45
  // squash the eye submerged). The lift keeps the whole face together.
  const sleepy = a.face === 'sleepy-happy';
  for (const side of [-1, 1]) {
    addRoundEye(b, side * 0.16, eyeY + (sleepy ? 0.02 : 0), eyeZ, eyeSize, -0.35, sleepy ? 0.6 : 1, a.face, pal.accent);
  }
  if (a.face === 'classic-round') {
    // tiny smile between and below the eyes (mockup A): three small dark
    // boxes, a shallow "w" — geometry, not texture
    addBox(b, 0, 0.38, 0.21, 0.028, 0.02, 0.025, EYE, 0, 0, 0, 0, 0, 0);
    addBox(b, -0.032, 0.39, 0.205, 0.022, 0.02, 0.025, EYE, 0, 0, 0, 0, 0.3, 0);
    addBox(b, 0.032, 0.39, 0.205, 0.022, 0.02, 0.025, EYE, 0, 0, 0, 0, -0.3, 0);
  }
  // Detail: eight tentacles in two segments, tucked under the mantle with
  // their tips curled up in the vertical plane (rz, applied before the
  // yaw, lifts the tip — a yaw-only curl reads as straight legs from
  // above). Shared radii for every variant (proportion lock); only the
  // curl changes, never the spread: the footprint stays ~1.3× the mantle.
  const tent =
    a.detail === 'curled-tips'
      ? { r1: 0.17, y1: 0.14, len1: 0.18, rz1: -0.2, r2: 0.22, y2: 0.19, len2: 0.13, curl: 0.75 }
      : a.detail === 'little-curls'
        ? { r1: 0.15, y1: 0.13, len1: 0.14, rz1: -0.35, r2: 0.25, y2: 0.21, len2: 0.1, curl: 1.45 }
        : { r1: 0.16, y1: 0.13, len1: 0.17, rz1: -0.35, r2: 0.23, y2: 0.2, len2: 0.13, curl: 1.15 };
  for (let i = 0; i < 8; i++) {
    const ang = (i / 8) * Math.PI * 2 + Math.PI / 8;
    const g = i % 2 === 0 ? 1 : -1;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    addBox(b, ca * tent.r1, tent.y1, sa * tent.r1 + 0.02, tent.len1, 0.09, 0.1, pal.accent, g, 0, 0, -ang, tent.rz1, 0);
    addBox(b, ca * tent.r2, tent.y2, sa * tent.r2 + 0.02, tent.len2, 0.075, 0.09, pal.accent, g, 0, 0, -ang, tent.curl, 0);
  }
  return finishAnimal(scene, b, 'petOctopus');
}

/** A puff of ink: a few dark lumps (scaled by how fresh it is). */
function buildInkMesh(scene: Scene): Mesh {
  const b = makeBuilder();
  const c = ANIMAL_COLORS.octopus.ink;
  addBox(b, 0, 0.1, 0, 0.5, 0.2, 0.5, c, 0, 0, 0, 0.3, 0, 0);
  addBox(b, 0.25, 0.08, 0.2, 0.36, 0.16, 0.36, c, 0, 0, 0, 0.9, 0, 0);
  addBox(b, -0.22, 0.07, 0.18, 0.32, 0.14, 0.3, c, 0, 0, 0, 1.4, 0, 0);
  addBox(b, 0.05, 0.06, -0.28, 0.34, 0.12, 0.32, c, 0, 0, 0, 0.6, 0, 0);
  return finishAnimal(scene, b, 'octopusInk');
}

/** Harbor seal: unit length along +Z, top of the back at y ≈ 0.32; flippers (uv.x) paddle.
 * Pet Builder (docs/PET_BUILDER.md): Body scales the torso, Face places the
 * eyes (and whiskers), Detail is the spot pattern — geometric dots only, in
 * the accent tone. */
export function buildSealMesh(scene: Scene, appearance?: PetAppearance | null): Mesh {
  const b = makeBuilder();
  const a = resolveAppearance('seal', appearance);
  const pal = paletteFor('seal', a);
  const torso =
    a.body === 'chubby-round'
      ? { w: 0.36, h: 0.34, l: 0.52 }
      : a.body === 'long-sleek'
        ? { w: 0.25, h: 0.26, l: 0.66 }
        : { w: 0.3, h: 0.3, l: 0.56 };
  addBox(b, 0, 0.16, 0.02, torso.w, torso.h, torso.l, pal.body, 0, 0);
  addBox(b, 0, 0.09, 0.04, torso.w * 0.87, 0.14, torso.l * 0.89, pal.belly, 0, 0);
  // tapering to the tail
  addBox(b, 0, 0.12, -0.32, 0.2, 0.18, 0.2, pal.body, 0, 0, -0.1, 0, 0);
  // round head with whiskered snout
  addBox(b, 0, 0.22, 0.36, 0.22, 0.2, 0.2, pal.body, 0, 0, 0, 0, 0);
  addBox(b, 0, 0.18, 0.48, 0.12, 0.1, 0.08, pal.belly, 0, 0);
  // Face: round eyes on the snout; Whisker Full adds three whisker boxes per side
  addFace(
    b,
    [
      { x: -0.07, y: 0.27, z: 0.45, size: 0.04 },
      { x: 0.07, y: 0.27, z: 0.45, size: 0.04 },
    ],
    a.face,
    pal.accent,
  );
  for (const side of [-1, 1]) {
    if (a.face === 'whisker-full') {
      for (const dy of [-0.02, 0, 0.02]) {
        addBox(b, side * 0.14, 0.2 + dy, 0.5, 0.07, 0.012, 0.012, pal.belly, 0, 0, 0, side * 0.5, 0, 0);
      }
    }
    // Detail: spots are geometric dots in the accent tone (none / light / freckle)
    if (a.detail !== 'no-spots') {
      addBox(b, side * 0.1, 0.2, 0.15, 0.04, 0.03, 0.04, pal.accent, 0, 0);
      addBox(b, side * 0.08, 0.27, -0.08, 0.04, 0.03, 0.05, pal.accent, 0, 0);
      if (a.detail === 'freckle-spots') {
        addBox(b, side * 0.12, 0.24, -0.2, 0.03, 0.02, 0.03, pal.accent, 0, 0);
        addBox(b, side * 0.06, 0.3, 0.3, 0.025, 0.02, 0.025, pal.accent, 0, 0);
      }
    }
    // fore flippers and the hind pair
    addBox(b, side * 0.18, 0.04, 0.18, 0.12, 0.03, 0.12, pal.body, side, 0, 0, side * 0.4, 0);
    addBox(b, side * 0.07, 0.08, -0.5, 0.1, 0.03, 0.16, pal.accent, -side, 0, 0, side * 0.3, 0);
  }
  return finishAnimal(scene, b, 'petSeal');
}

/** Sea turtle: unit shell length along +Z, top of the shell at y ≈ 0.3; flippers (uv.x) row.
 * Pet Builder (docs/PET_BUILDER.md): Body picks the dome height, Face the
 * eyes, Detail the scutes — raised boxes, not a painted pattern. */
export function buildTurtleMesh(scene: Scene, appearance?: PetAppearance | null): Mesh {
  const b = makeBuilder();
  const a = resolveAppearance('turtle', appearance);
  const pal = paletteFor('turtle', a);
  const c = ANIMAL_COLORS.turtle;
  // domed shell: base plate, middle and top, with lighter scutes
  // Dome heights keep the shell top within ±10% of Classic (0.285): the
  // mid box is the upper shell, topY is where the scutes sit.
  const dome =
    a.body === 'high-dome'
      ? { mid: 0.26, topY: 0.31 }
      : a.body === 'flat-dome'
        ? { mid: 0.22, topY: 0.27 }
        : { mid: 0.24, topY: 0.29 };
  addBox(b, 0, 0.08, 0, 0.62, 0.08, 0.74, pal.belly, 0, 0);
  addBox(b, 0, 0.16, 0, 0.6, 0.1, 0.7, pal.body, 0, 0);
  addBox(b, 0, dome.mid, -0.02, 0.4, 0.08, 0.5, pal.body, 0, 0);
  // Detail: scutes are raised accent boxes (big = larger, plain = none)
  if (a.detail !== 'plain-dome') {
    const sc = a.detail === 'big-scutes' ? 0.16 : 0.12;
    const sy = dome.topY - 0.02;
    addBox(b, 0, sy, -0.02, sc, 0.03, 0.18, pal.accent, 0, 0);
    addBox(b, 0.13, sy - 0.02, 0.1, sc, 0.03, 0.14, pal.accent, 0, 0, 0, 0.3, 0);
    addBox(b, -0.13, sy - 0.02, 0.1, sc, 0.03, 0.14, pal.accent, 0, 0, 0, -0.3, 0);
    addBox(b, 0.13, sy - 0.02, -0.16, sc, 0.03, 0.14, pal.accent, 0, 0, 0, -0.3, 0);
    addBox(b, -0.13, sy - 0.02, -0.16, sc, 0.03, 0.14, pal.accent, 0, 0, 0, 0.3, 0);
  }
  // head and neck
  addBox(b, 0, 0.13, 0.44, 0.14, 0.1, 0.18, c.skin, 0, 0);
  addBox(b, 0, 0.15, 0.54, 0.16, 0.12, 0.12, c.skin, 0, 0);
  // Face: round eyes on the head
  addFace(
    b,
    [
      { x: -0.06, y: 0.18, z: 0.58, size: 0.03 },
      { x: 0.06, y: 0.18, z: 0.58, size: 0.03 },
    ],
    a.face,
    pal.accent,
  );
  for (const side of [-1, 1]) {
    // long front flippers, short back ones, rowing in turn
    addBox(b, side * 0.42, 0.07, 0.2, 0.36, 0.03, 0.14, c.skin, side, 0, 0, side * -0.5, 0);
    addBox(b, side * 0.28, 0.06, -0.38, 0.18, 0.03, 0.1, c.skin, -side, 0, 0, side * 0.5, 0);
  }
  addBox(b, 0, 0.08, -0.42, 0.06, 0.04, 0.1, c.skin, 0, 0);
  return finishAnimal(scene, b, 'petTurtle');
}

/** Flipper tracks behind a turtle: a flat print per mark, moved as prints are laid (1 draw call). */
class TrackMarks {
  readonly mesh: Mesh;
  /** where every print's vertices start (all parked out of sight at y = -1000) */
  private readonly template: Float32Array;
  private readonly pos: Float32Array;
  private shown = -1;

  constructor(scene: Scene, private readonly max: number) {
    const b = makeBuilder();
    const col = ANIMAL_COLORS.turtle.track;
    for (let i = 0; i < max; i++) addBox(b, 0, -1000, 0, 0.22, 0.01, 0.12, col, 0, 0, 0, 0, 0, 0);
    this.mesh = finishAnimal(scene, b, 'turtleTracks');
    this.template = new Float32Array(this.mesh.getVerticesData('position') ?? []);
    this.pos = new Float32Array(this.template);
    this.mesh.markVerticesDataAsUpdatable('position', true);
  }

  update(tracks: Float32Array, count: number, heightAt: (x: number, z: number) => number, offsetX: number): void {
    if (count === this.shown) return;
    this.shown = count;
    const per = this.template.length / this.max;
    for (let i = 0; i < this.max; i++) {
      const on = i < count;
      const x = on ? tracks[i * 2] : 0;
      const z = on ? tracks[i * 2 + 1] : 0;
      const h = on ? heightAt(x, z) : NaN;
      const dy = on && Number.isFinite(h) ? h + 0.012 + 1000 : 0;
      for (let v = 0; v < per; v += 3) {
        const k = i * per + v;
        this.pos[k] = this.template[k] + (dy ? x + offsetX : 0);
        this.pos[k + 1] = this.template[k + 1] + dy;
        this.pos[k + 2] = this.template[k + 2] + (dy ? z : 0);
      }
    }
    this.mesh.updateVerticesData('position', this.pos);
    this.mesh.refreshBoundingInfo();
  }
}

/** Low-poly offshore dolphin, unit length = 1.0 along +Z, dorsal fin along +Y (1 draw call).
 * Pet Builder (docs/PET_BUILDER.md): Body scales the torso, Face the eyes,
 * Detail the dorsal fin shape only; flukes unchanged. */
export function buildDolphinMesh(scene: Scene, appearance?: PetAppearance | null): Mesh {
  const b = makeBuilder();
  const a = resolveAppearance('dolphin', appearance);
  const pal = paletteFor('dolphin', a);
  // Torso segments (tapered sleek body, slate back + pale belly)
  const torso =
    a.body === 'chubby'
      ? { w: 0.27, h: 0.19, l: 0.44 }
      : a.body === 'sleek'
        ? { w: 0.18, h: 0.14, l: 0.5 }
        : { w: 0.22, h: 0.16, l: 0.44 };
  addBox(b, 0, 0.05, 0.04, torso.w, torso.h, torso.l, pal.body, 0, 0);
  addBox(b, 0, -0.04, 0.04, torso.w * 0.82, 0.10, torso.l * 0.91, pal.belly, 0, 0);
  // Head & rostrum (snout pointing +Z)
  addBox(b, 0, 0.03, 0.30, 0.16, 0.13, 0.18, pal.body, 0, 0, 0.12, 0, 0);
  addBox(b, 0, -0.01, 0.44, 0.08, 0.06, 0.16, pal.body, 0, 0, 0.05, 0, 0);
  // Face: round eyes on the head
  addFace(
    b,
    [
      { x: -0.085, y: 0.03, z: 0.3, size: 0.025 },
      { x: 0.085, y: 0.03, z: 0.3, size: 0.025 },
    ],
    a.face,
    pal.accent,
  );
  // Detail: dorsal fin shape only (classic curve / tall / round). Heights
  // keep the fin top within ±10% of Classic (0.28): the fin is the
  // dolphin's tallest point, so a much shorter fin would shrink the whole
  // silhouette — Round reads through width and a gentler tilt, not height.
  const fin =
    a.detail === 'tall-fin'
      ? { w: 0.04, h: 0.2, l: 0.12, tilt: -0.3 }
      : a.detail === 'round-fin'
        ? { w: 0.07, h: 0.16, l: 0.16, tilt: -0.15 }
        : { w: 0.04, h: 0.18, l: 0.14, tilt: -0.35 };
  addBox(b, 0, 0.1 + fin.h / 2, -0.02, fin.w, fin.h, fin.l, pal.accent, 0, 0, fin.tilt, 0, 0);
  // Pectoral fins
  for (const side of [-1, 1]) {
    addBox(b, side * 0.16, -0.03, 0.10, 0.18, 0.035, 0.10, pal.accent, 0, 0, 0, -side * 0.45, -side * 0.32);
  }
  // Tail peduncle & horizontal flukes
  addBox(b, 0, 0.01, -0.28, 0.12, 0.10, 0.24, pal.body, 0, 0, -0.06, 0, 0);
  addBox(b, 0, 0.0, -0.45, 0.34, 0.035, 0.12, pal.accent, 0, 0);

  const vd = new VertexData();
  vd.positions = b.P;
  vd.indices = b.I;
  vd.colors = b.C;
  vd.uvs = b.UV;
  const normals: number[] = [];
  VertexData.ComputeNormals(b.P, b.I, normals);
  vd.normals = normals;

  const mesh = new Mesh('wildDolphin', scene);
  vd.applyToMesh(mesh, false);
  mesh.convertToFlatShadedMesh();
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.setEnabled(false);
  return mesh;
}

/** Build one pet mesh for a species + appearance (Pet Builder). */
export function buildPetMesh(scene: Scene, species: AnimalSpecies, appearance?: PetAppearance | null): Mesh {
  return species === 'dolphin'
    ? buildDolphinMesh(scene, appearance)
    : species === 'sandpiper'
      ? buildSandpiperMesh(scene, appearance)
      : species === 'octopus'
        ? buildOctopusMesh(scene, appearance)
        : species === 'seal'
          ? buildSealMesh(scene, appearance)
          : species === 'turtle'
            ? buildTurtleMesh(scene, appearance)
            : buildCrabMesh(scene, appearance);
}

/**
 * Owns one single-draw-call mesh per species + appearance (built the first
 * time it's needed), the dropped treat, the octopus's ink and the turtle's
 * tracks, syncing them from `AnimalController.snapshot()`. Only the animal
 * that's out is enabled, so an empty beach costs 0 draw calls. The cache
 * key is species + appearance hash (docs/PET_BUILDER.md), so two beaches
 * with different octopuses in one session each render correctly.
 */
export class AnimalView {
  readonly mat: ShaderMaterial;
  readonly treatMesh: Mesh;
  private readonly scene: Scene;
  private readonly meshes = new Map<string, Mesh>();
  private shownKey: string | null = null;
  private treatVisible = false;
  private ink: Mesh | null = null;
  private tracks: TrackMarks | null = null;
  private readonly camo = new Color3(0, 0, 0);
  /** animals live in their beach's own frame (centred on x = 0): this is where that beach sits along the shore */
  offsetX = 0;
  /** sand height in the beach's frame (for the turtle's tracks) */
  heightAt: (x: number, z: number) => number = () => 0;

  constructor(scene: Scene, renderer: BeachRenderer) {
    this.scene = scene;
    this.mat = renderer.createAnimalMaterial(0.25);
    const camo = ANIMAL_COLORS.octopus.camo;
    this.camo.set(camo[0], camo[1], camo[2]);
    this.treatMesh = buildTreatMesh(scene);
    this.treatMesh.material = this.mat;
  }

  /** The crab's mesh (kept for callers that used it directly). */
  get mesh(): Mesh {
    return this.meshFor('crab');
  }

  private meshFor(species: AnimalSpecies, appearance?: PetAppearance | null): Mesh {
    const key = appearanceKey(species, resolveAppearance(species, appearance));
    let m = this.meshes.get(key);
    if (!m) {
      m = buildPetMesh(this.scene, species, appearance);
      m.material = this.mat;
      this.meshes.set(key, m);
    }
    return m;
  }

  update(snap: Readonly<AnimalSnapshot>, beachVisible: boolean): void {
    const showTreat = snap.food.active && beachVisible;
    if (showTreat !== this.treatVisible) {
      this.treatVisible = showTreat;
      this.treatMesh.setEnabled(showTreat);
    }
    if (showTreat) {
      this.treatMesh.position.set(snap.food.x + this.offsetX, snap.food.y, snap.food.z);
    }

    const want = snap.active && beachVisible ? snap.species : null;
    const wantKey = want ? appearanceKey(want, resolveAppearance(want, snap.appearance)) : null;
    if (wantKey !== this.shownKey) {
      if (this.shownKey) this.meshes.get(this.shownKey)?.setEnabled(false);
      if (want) this.meshFor(want, snap.appearance).setEnabled(true);
      this.shownKey = wantKey;
    }
    this.updateExtras(snap, want);
    if (!want) return;
    const mesh = this.meshFor(want, snap.appearance);
    const s = snap.size;
    const happy = snap.happyTimer > 0;
    this.mat.setFloat('tint', 0);
    this.mat.setColor3('tintCol', this.camo);
    mesh.scaling.set(s, s, s);
    mesh.rotation.y = snap.facing;
    mesh.rotation.x = 0;
    mesh.rotation.z = 0;

    if (snap.carried) {
      // held up, legs dangling
      mesh.position.set(snap.x + this.offsetX, snap.y, snap.z);
      mesh.rotation.z = Math.sin(snap.scuttlePhase) * 0.12;
      this.mat.setFloat('scuttlePhase', snap.scuttlePhase * 2);
      this.mat.setFloat('scuttleAmp', 0.6);
      this.mat.setFloat('clawWave', want === 'sandpiper' ? 1 : 0);
      return;
    }

    if (want === 'dolphin') {
      mesh.position.set(snap.x + this.offsetX, snap.y, snap.z);
      mesh.rotation.x = snap.pitch;
      // a fed dolphin spins in the air
      mesh.rotation.z = happy ? snap.happyTimer * Math.PI * 2 : Math.sin(snap.scuttlePhase * 0.5) * 0.08;
      this.mat.setFloat('scuttlePhase', 0);
      this.mat.setFloat('scuttleAmp', 0);
      this.mat.setFloat('clawWave', 0);
      return;
    }

    if (want === 'octopus') {
      const e = Math.max(0.05, snap.emerge);
      mesh.scaling.set(s * e, s * e, s * e);
      mesh.position.set(snap.x + this.offsetX, snap.y + (happy ? Math.abs(Math.sin(snap.happyTimer * 6)) * 0.15 : 0), snap.z);
      // Camo cap (docs/PET_BUILDER.md): a still octopus softens toward the
      // sand; it never becomes the sand. Eyes, glints and tentacle accents
      // pass alpha 0, so they are exempt from the tint entirely.
      this.mat.setFloat('tint', snap.tint * CAMO_TINT_CAP);
      this.mat.setFloat('scuttlePhase', snap.scuttlePhase);
      this.mat.setFloat('scuttleAmp', 0.35 + Math.min(1, snap.speed));
      this.mat.setFloat('clawWave', 0);
      return;
    }

    if (want === 'seal' || want === 'turtle') {
      mesh.position.set(snap.x + this.offsetX, snap.y, snap.z);
      mesh.rotation.x = snap.pitch;
      const moving = snap.speed > 0.05;
      // a seal on the sand rolls onto its side to sunbathe now and then
      if (want === 'seal' && !snap.inWater && snap.phase === 'pausing') mesh.rotation.z = Math.max(0, Math.sin(snap.scuttlePhase * 0.05)) * 0.9;
      else if (snap.inWater) mesh.rotation.z = Math.sin(snap.scuttlePhase * 0.7) * 0.06;
      this.mat.setFloat('scuttlePhase', snap.inWater ? snap.scuttlePhase * 1.4 : snap.scuttlePhase);
      this.mat.setFloat('scuttleAmp', moving || snap.inWater ? 0.9 : 0);
      this.mat.setFloat('clawWave', 0);
      return;
    }

    if (want === 'sandpiper') {
      // flies in and out: up off the sand while flapping
      const alt = snap.flap * 2.2;
      const hop = happy ? Math.abs(Math.sin(snap.happyTimer * 10)) * s * 0.2 : 0;
      mesh.position.set(snap.x + this.offsetX, snap.y + alt + hop, snap.z);
      const moving = snap.speed > 0.05;
      // quick little legs when it runs; pecking when it stops
      mesh.rotation.x = !moving && snap.phase === 'pausing' ? Math.max(0, Math.sin(snap.scuttlePhase * 3 + snap.x)) * 0.5 : 0;
      this.mat.setFloat('scuttlePhase', snap.flap > 0 ? snap.scuttlePhase * 4 : snap.scuttlePhase);
      this.mat.setFloat('scuttleAmp', moving ? Math.min(1.2, snap.speed * 0.6) : 0);
      this.mat.setFloat('clawWave', snap.flap > 0.02 ? 1 : 0);
      return;
    }

    // crab
    const sink = (1 - snap.emerge) * s * 0.55;
    const hop = happy ? Math.abs(Math.sin(snap.happyTimer * 8)) * s * 0.25 : 0;
    mesh.position.set(snap.x + this.offsetX, snap.y - sink + hop, snap.z);

    // Subtle body rock while scuttling or burrowing
    const moving = snap.speed > 0.05;
    const burrowing = snap.phase === 'emerging' || snap.phase === 'burrowing';
    mesh.rotation.z = moving ? Math.sin(snap.scuttlePhase) * 0.06 : burrowing ? Math.sin(snap.scuttlePhase * 1.3) * 0.14 : 0;
    mesh.rotation.x = burrowing ? (1 - snap.emerge) * 0.25 : 0;

    this.mat.setFloat('scuttlePhase', snap.scuttlePhase);
    this.mat.setFloat('scuttleAmp', moving ? Math.min(1.2, snap.speed) : burrowing ? 0.85 : 0);
    this.mat.setFloat('clawWave', happy ? 1 : snap.clawWave);
  }

  /** The octopus's ink and the turtle's tracks (each 1 draw call, only while there's something to show). */
  private updateExtras(snap: Readonly<AnimalSnapshot>, shown: AnimalSpecies | null): void {
    const inking = shown === 'octopus' && snap.ink > 0;
    if (inking && !this.ink) {
      this.ink = buildInkMesh(this.scene);
      this.ink.material = this.mat;
    }
    if (this.ink) {
      this.ink.setEnabled(inking);
      if (inking) {
        const k = snap.ink / 1.6;
        const r = (1.6 - k * 0.8) * snap.size;
        this.ink.scaling.set(r, r * 0.6, r);
        const back = 0.6 * snap.size;
        this.ink.position.set(snap.x + this.offsetX - Math.sin(snap.facing) * back, snap.y + snap.size * 0.35, snap.z - Math.cos(snap.facing) * back);
      }
    }
    const tracked = shown === 'turtle' && snap.trackCount > 0;
    if (tracked && !this.tracks) {
      this.tracks = new TrackMarks(this.scene, snap.tracks.length / 2);
      this.tracks.mesh.material = this.mat;
    }
    if (this.tracks) {
      this.tracks.mesh.setEnabled(tracked);
      if (tracked) this.tracks.update(snap.tracks, snap.trackCount, this.heightAt, this.offsetX);
    }
  }

  dispose(): void {
    for (const m of this.meshes.values()) m.dispose();
    this.treatMesh.dispose();
    this.ink?.dispose();
    this.tracks?.mesh.dispose();
    this.mat.dispose();
  }
}
