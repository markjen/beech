import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { afterEach, describe, expect, it } from 'vitest';

import { WATERLINE_FIGURE, WORLD_SIZE_X, WORLD_SIZE_Z } from '../src/config';
import { BeachRenderer } from '../src/render/beachRenderer';
import { buildFigureMesh, FigureView, FootprintTrail } from '../src/render/waterlineFigure';
import { makeSwell } from '../src/sim/waves';
import type { AnimalEnv } from '../src/world/animals';
import { WaterlineFigureController, type FigureSnapshot } from '../src/world/waterlineFigure';

const engines: NullEngine[] = [];

afterEach(() => {
  while (engines.length) engines.pop()!.dispose();
});

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A flat beach with the shoreline at z = 1: water for z < 1, dry sand above. */
function flatBeach(waterlineZ = 1): AnimalEnv {
  return {
    heightAt: (_x, z) => 0.1 + Math.max(0, z) * 0.05,
    waterAt: (_x, z) => (z < waterlineZ ? (waterlineZ - z) * 0.2 : 0),
  };
}

function advance(ctrl: WaterlineFigureController, env: AnimalEnv, seconds: number, step = 0.05): void {
  const n = Math.ceil(seconds / step);
  for (let i = 0; i < n; i++) ctrl.update(step, env);
}

/** Distance between two consecutive prints in the snapshot (oldest first). */
function printGap(s: Readonly<FigureSnapshot>, i: number): number {
  const a = i * 5;
  const b = (i + 1) * 5;
  return Math.hypot(s.prints[b] - s.prints[a], s.prints[b + 2] - s.prints[a + 2]);
}

describe('WaterlineFigureController', () => {
  it('starts out strolling at the waterline, on damp sand just above the swash', () => {
    const ctrl = new WaterlineFigureController(seeded(3));
    const env = flatBeach();
    // the first frame pins it to the real waterline and sand height
    ctrl.update(0.05, env);
    const s = ctrl.snapshot();
    expect(s.active).toBe(true);
    expect(s.phase).toBe('strolling');
    expect(Math.abs(s.x)).toBeLessThanOrEqual(WORLD_SIZE_X / 2 - WATERLINE_FIGURE.edgeMargin);
    expect(env.waterAt(s.x, s.z)).toBeLessThanOrEqual(WATERLINE_FIGURE.waterlineDepth + 0.01);
    expect(s.y).toBeCloseTo(env.heightAt(s.x, s.z), 4);
  });

  it('walks along the shore and stays at the waterline as the tide moves it', () => {
    const ctrl = new WaterlineFigureController(seeded(11));
    let waterlineZ = 1;
    const env = flatBeach(waterlineZ);
    // the tide comes in: the waterline moves 2 m inland over 40 s
    const startX = ctrl.snapshot().x;
    for (let t = 0; t < 40; t += 0.05) {
      waterlineZ = 1 + (t / 40) * 2;
      env.waterAt = (_x, z) => (z < waterlineZ ? (waterlineZ - z) * 0.2 : 0);
      ctrl.update(0.05, env);
      const s = ctrl.snapshot();
      expect(Math.abs(s.x)).toBeLessThanOrEqual(WORLD_SIZE_X / 2 - WATERLINE_FIGURE.edgeMargin + 1e-6);
      expect(env.waterAt(s.x, s.z)).toBeLessThanOrEqual(0.06);
    }
    // it got somewhere along the beach, and its feet stayed near the moved waterline
    const s = ctrl.snapshot();
    expect(Math.abs(s.x - startX)).toBeGreaterThan(2);
    expect(s.z).toBeGreaterThanOrEqual(waterlineZ - 0.5);
  });

  it('turns around at the ends of the beach instead of walking off the slab', () => {
    const ctrl = new WaterlineFigureController(() => 0.99);
    const env = flatBeach();
    let sawLeft = false;
    let sawRight = false;
    let lastX = ctrl.snapshot().x;
    let dir = 0;
    for (let i = 0; i < 60 * 40; i++) {
      ctrl.update(0.05, env);
      const s = ctrl.snapshot();
      const d = s.x - lastX;
      if (Math.abs(d) > 1e-6) dir = Math.sign(d);
      lastX = s.x;
      if (s.x < -WORLD_SIZE_X / 2 + WATERLINE_FIGURE.edgeMargin + 0.5) sawLeft = true;
      if (s.x > WORLD_SIZE_X / 2 - WATERLINE_FIGURE.edgeMargin - 0.5) sawRight = true;
      expect(Math.abs(s.x)).toBeLessThanOrEqual(WORLD_SIZE_X / 2 - WATERLINE_FIGURE.edgeMargin + 1e-6);
      expect(s.z).toBeGreaterThanOrEqual(-WORLD_SIZE_Z / 2);
      expect(s.z).toBeLessThanOrEqual(WORLD_SIZE_Z / 2);
      if (sawLeft && sawRight) break;
    }
    expect(sawLeft).toBe(true);
    expect(sawRight).toBe(true);
    expect(dir).not.toBe(0);
  });

  it('pauses to look at the sea, standing still and facing the water', () => {
    const ctrl = new WaterlineFigureController(seeded(23));
    const env = flatBeach();
    const phases = new Set<string>();
    let pausedFacingSea = false;
    for (let i = 0; i < 60 * 240; i++) {
      ctrl.update(0.05, env);
      const s = ctrl.snapshot();
      phases.add(s.phase);
      if (s.phase === 'pausing') {
        expect(s.speed).toBe(0);
        // facing the sea (-Z) means rotation.y near PI
        const sea = Math.abs(Math.abs(s.facing) - Math.PI) < 0.35;
        if (sea) pausedFacingSea = true;
      }
      if (phases.has('pausing') && pausedFacingSea) break;
    }
    expect(phases.has('pausing')).toBe(true);
    expect(pausedFacingSea).toBe(true);
  });

  it('lays footprints a stride apart, alternating left and right of its path', () => {
    const ctrl = new WaterlineFigureController(seeded(5));
    const env = flatBeach();
    advance(ctrl, env, 30);
    const s = ctrl.snapshot();
    expect(s.printCount).toBeGreaterThan(10);
    // consecutive prints are about a stride apart, along the path
    for (let i = 0; i < Math.min(s.printCount - 1, 20); i++) {
      const gap = printGap(s, i);
      expect(gap).toBeGreaterThan(WATERLINE_FIGURE.strideLength * 0.7);
      expect(gap).toBeLessThan(WATERLINE_FIGURE.strideLength * 1.4);
    }
    // prints alternate sides: the step from one print to the next zigzags
    // across the path — its lateral component flips sign each step
    const laterals: number[] = [];
    for (let i = 0; i < Math.min(s.printCount - 1, 12); i++) {
      const dx = s.prints[(i + 1) * 5] - s.prints[i * 5];
      const dz = s.prints[(i + 1) * 5 + 2] - s.prints[i * 5 + 2];
      const h = s.prints[i * 5 + 3];
      laterals.push(dx * Math.cos(h) - dz * Math.sin(h));
    }
    for (let i = 0; i < laterals.length; i++) {
      expect(Math.abs(laterals[i])).toBeGreaterThan(WATERLINE_FIGURE.stepAside);
      expect(Math.abs(laterals[i])).toBeLessThan(WATERLINE_FIGURE.stepAside * 3);
      if (i > 0) expect(Math.sign(laterals[i])).toBe(-Math.sign(laterals[i - 1]));
    }
    // every print sits on the sand at the height it was laid
    for (let i = 0; i < s.printCount; i++) {
      expect(s.prints[i * 5 + 1]).toBeCloseTo(env.heightAt(s.prints[i * 5], s.prints[i * 5 + 2]), 3);
    }
    // birth times are non-decreasing, oldest first
    for (let i = 1; i < s.printCount; i++) {
      expect(s.prints[i * 5 + 4]).toBeGreaterThanOrEqual(s.prints[(i - 1) * 5 + 4]);
    }
  });

  it('never keeps more than maxPrints, and old prints fade out after fadeSeconds', () => {
    const ctrl = new WaterlineFigureController(seeded(9));
    const env = flatBeach();
    advance(ctrl, env, 600);
    const s = ctrl.snapshot();
    expect(s.printCount).toBeLessThanOrEqual(WATERLINE_FIGURE.maxPrints);
    // the oldest print still kept is younger than the fade time
    expect(s.time - s.prints[4]).toBeLessThanOrEqual(WATERLINE_FIGURE.fadeSeconds + 1);
    // walking far lays far more prints than the ring holds, so the ring wrapped
    expect(s.printSeq).toBeGreaterThan(WATERLINE_FIGURE.maxPrints);
  });

  it('advances the walk cycle while strolling and holds it while pausing', () => {
    const ctrl = new WaterlineFigureController(seeded(17));
    const env = flatBeach();
    const before = ctrl.snapshot().scuttlePhase;
    advance(ctrl, env, 2);
    const walking = ctrl.snapshot();
    expect(walking.scuttlePhase).toBeGreaterThan(before);
    expect(walking.speed).toBeGreaterThan(0);
    // wait for a pause, then check the cycle holds still
    let pausedPhase = -1;
    for (let i = 0; i < 60 * 240; i++) {
      ctrl.update(0.05, env);
      if (ctrl.snapshot().phase === 'pausing') {
        pausedPhase = ctrl.snapshot().scuttlePhase;
        break;
      }
    }
    expect(pausedPhase).toBeGreaterThanOrEqual(0);
    advance(ctrl, env, 0.5);
    const still = ctrl.snapshot();
    if (still.phase === 'pausing') expect(still.scuttlePhase).toBeCloseTo(pausedPhase, 6);
  });

  it('never walks into deep water, even when the swash surges', () => {
    const ctrl = new WaterlineFigureController(seeded(31));
    // a surging swash: the waterline oscillates 1.5 m twice a minute
    const env: AnimalEnv = {
      heightAt: (_x, z) => 0.1 + Math.max(0, z) * 0.05,
      waterAt: (_x, z) => {
        const wl = 1 + Math.sin(ctrl.snapshot().time * 0.21) * 1.5;
        return z < wl ? (wl - z) * 0.2 : 0;
      },
    };
    for (let i = 0; i < 60 * 180; i++) {
      ctrl.update(0.05, env);
      const s = ctrl.snapshot();
      expect(env.waterAt(s.x, s.z)).toBeLessThanOrEqual(0.06);
    }
  });

  it('steps inland around a rock at the waterline instead of through it', () => {
    const ctrl = new WaterlineFigureController(seeded(41));
    const env: AnimalEnv = {
      heightAt: (_x, z) => 0.1 + Math.max(0, z) * 0.05,
      waterAt: (_x, z) => (z < 1 ? (1 - z) * 0.2 : 0),
      obstacles: [{ x: 0, z: 1.2, radius: 1.0 }],
    };
    for (let i = 0; i < 60 * 120; i++) {
      ctrl.update(0.05, env);
      const s = ctrl.snapshot();
      const d = Math.hypot(s.x - 0, s.z - 1.2);
      expect(d).toBeGreaterThanOrEqual(1.0 - 0.05);
    }
  });
});

describe('waterline figure rendering (NullEngine)', () => {
  function makeScene() {
    const engine = new NullEngine();
    engines.push(engine);
    const scene = new Scene(engine);
    const renderer = new BeachRenderer(scene, { nx: 4, ny: 4, dx: 8 }, new Float32Array(16), makeSwell(1));
    return { scene, renderer };
  }

  it('builds a small standing figure about figure-height tall, facing +Z', () => {
    const { scene } = makeScene();
    const mesh = buildFigureMesh(scene);
    expect(mesh.getTotalVertices()).toBeGreaterThan(0);
    expect(mesh.getTotalIndices()).toBeGreaterThan(0);
    const bb = mesh.getBoundingInfo().boundingBox;
    const height = bb.maximumWorld.y - bb.minimumWorld.y;
    expect(height).toBeCloseTo(WATERLINE_FIGURE.height, 1);
    expect(bb.minimumWorld.y).toBeCloseTo(0, 2);
    // feet at the bottom, hat at the top
    expect(bb.maximumWorld.y).toBeGreaterThan(0.8);
    mesh.dispose();
  });

  it('FootprintTrail parks unused prints out of sight and stamps laid prints at their spots', () => {
    const { scene, renderer } = makeScene();
    const trail = new FootprintTrail(scene, renderer);
    const snap: FigureSnapshot = {
      active: true,
      phase: 'strolling',
      x: 0,
      y: 0.15,
      z: 1,
      facing: Math.PI / 2,
      speed: 0.55,
      scuttlePhase: 1,
      time: 10,
      prints: new Float32Array(WATERLINE_FIGURE.maxPrints * 5),
      printCount: 2,
      printSeq: 1,
    };
    // two prints, one step apart along +X
    snap.prints.set([0, 0.162, 1, Math.PI / 2, 9.5, 0.42, 0.162, 1, Math.PI / 2, 10]);
    trail.update(snap);
    const pos = trail.mesh.getVerticesData('position')!;
    // first print's centre vertex sits at its spot, just above the sand
    expect(pos[1]).toBeCloseTo(0.182, 3);
    // second print's centre vertex is one stride along +X
    const per = pos.length / WATERLINE_FIGURE.maxPrints;
    expect(pos[per + 0]).toBeCloseTo(0.42, 3);
    expect(pos[per + 1]).toBeCloseTo(0.182, 3);
    // an unused slot is parked far below the beach
    expect(pos[2 * per + 1]).toBeLessThan(-100);
    // birth times ride in uv.x, so the shader can fade each print
    const uvs = trail.mesh.getVerticesData('uv')!;
    expect(uvs[0]).toBeCloseTo(9.5, 6);
    expect(uvs[per / 3 * 2]).toBeCloseTo(10, 6);
    trail.dispose();
  });

  it('FigureView puts the figure mesh where the snapshot says, and hides it when the beach is not shown', () => {
    const { scene, renderer } = makeScene();
    const view = new FigureView(scene, renderer);
    const snap: FigureSnapshot = {
      active: true,
      phase: 'strolling',
      x: 2,
      y: 0.2,
      z: 1,
      facing: 1.2,
      speed: 0.55,
      scuttlePhase: 2,
      time: 5,
      prints: new Float32Array(WATERLINE_FIGURE.maxPrints * 5),
      printCount: 0,
      printSeq: 0,
    };
    view.offsetX = 10;
    view.update(snap, true);
    expect(view.mesh.isEnabled()).toBe(true);
    expect(view.mesh.position.x).toBeCloseTo(12, 6);
    expect(view.mesh.position.y).toBeCloseTo(0.2, 6);
    expect(view.mesh.position.z).toBeCloseTo(1, 6);
    expect(view.mesh.rotation.y).toBeCloseTo(1.2, 6);
    view.update(snap, false);
    expect(view.mesh.isEnabled()).toBe(false);
    view.dispose();
  });
});
