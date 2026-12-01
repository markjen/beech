import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { afterEach, describe, expect, it } from 'vitest';

import { WORLD_SIZE_X, WORLD_SIZE_Z } from '../src/config';
import { CameraController } from '../src/input/cameraController';
import type { Palette } from '../src/palette';
import {
  XR_SETTINGS,
  XrSkyDome,
  XrViewer,
  footWaterDepth,
  landingFromRay,
  stepWalk,
} from '../src/vr/viewer';
import type { XrViewerContext } from '../src/vr/viewer';

const engines: NullEngine[] = [];

function makeCam(waterDepth: (x: number, z: number) => number): CameraController {
  const engine = new NullEngine();
  engines.push(engine);
  const scene = new Scene(engine);
  const canvas = { clientWidth: 1280, clientHeight: 800 } as unknown as HTMLCanvasElement;
  const cam = new CameraController(scene, canvas, WORLD_SIZE_X / 192);
  cam.groundHeight = () => 0.5;
  cam.waterDepth = waterDepth;
  cam.setMode('chair', false);
  return cam;
}

function testPalette(): Palette {
  const rgb = (r: number, g: number, b: number): [number, number, number] => [r, g, b];
  return {
    name: 'test',
    skyTop: rgb(0.4, 0.6, 0.9),
    skyBottom: rgb(0.9, 0.8, 0.7),
    sun: rgb(1, 0.95, 0.8),
    sunDir: [0, -1, 0],
    ambient: rgb(0.7, 0.7, 0.7),
    shadow: rgb(0.3, 0.3, 0.3),
    sandDry: rgb(0.9, 0.8, 0.6),
    sandWet: rgb(0.7, 0.6, 0.5),
    sandDeep: rgb(0.5, 0.4, 0.3),
    strataA: rgb(0.8, 0.7, 0.5),
    strataB: rgb(0.6, 0.5, 0.4),
    rock: rgb(0.5, 0.5, 0.5),
    waterShallow: rgb(0.3, 0.6, 0.7),
    waterDeep: rgb(0.1, 0.3, 0.5),
    foam: rgb(1, 1, 1),
    farOcean: rgb(0.2, 0.4, 0.6),
    fog: rgb(0.8, 0.75, 0.7),
    ui: rgb(0.4, 0.3, 0.4),
  };
}

afterEach(() => {
  while (engines.length) engines.pop()!.dispose();
});

describe('XR_SETTINGS (perf gate)', () => {
  it('records the spec settings: low grid, 0.8 render scale, foveation 0.5, 72 Hz', () => {
    expect(XR_SETTINGS.gridTier).toBe('low');
    expect(XR_SETTINGS.renderScale).toBe(0.8);
    expect(XR_SETTINGS.foveation).toBe(0.5);
    expect(XR_SETTINGS.targetFrameRate).toBe(72);
  });
});

describe('landingFromRay', () => {
  const flat = () => 0.5;

  it('lands a straight-down ray on the sand', () => {
    expect(landingFromRay({ x: 0, y: 5, z: 0 }, { x: 0, y: -1, z: 0 }, flat)).toEqual({ x: 0, z: 0 });
  });

  it('returns null for a ray pointing up', () => {
    expect(landingFromRay({ x: 0, y: 5, z: 0 }, { x: 0, y: 1, z: 0 }, flat)).toBeNull();
  });

  it('returns null beyond maxDist', () => {
    expect(landingFromRay({ x: 0, y: 30, z: 0 }, { x: 0, y: -1, z: 0 }, flat)).toBeNull();
  });

  it('lands an angled ray forward of the origin', () => {
    const d = { x: 0.4472, y: -0.8944, z: 0 };
    const hit = landingFromRay({ x: 0, y: 5, z: 0 }, d, flat);
    expect(hit).not.toBeNull();
    expect(hit!.x).toBeCloseTo(2.25, 1);
    expect(hit!.z).toBeCloseTo(0, 3);
  });

  it('refines the landing on sloped sand', () => {
    // Ground rises 0.1 per metre of x: the first flat-plane hit is too far.
    const slope = (x: number) => 0.5 + 0.1 * x;
    const hit = landingFromRay({ x: 0, y: 5, z: 0 }, { x: 0.7071, y: -0.7071, z: 0 }, slope);
    expect(hit).not.toBeNull();
    // True landing: y = 5 - x = 0.5 + 0.1x  =>  x = 4.5 / 1.1 ≈ 4.09
    expect(hit!.x).toBeCloseTo(4.09, 1);
  });
});

describe('footWaterDepth', () => {
  it('takes the max of the five samples', () => {
    // Only the +x offset sample is wet.
    const water = (x: number) => (x > 0.3 ? 1 : 0);
    expect(footWaterDepth(0, 0, water)).toBe(1);
    expect(footWaterDepth(-1, 0, water)).toBe(0);
  });
});

describe('stepWalk', () => {
  const bounds = { minX: -20, maxX: 20, minZ: -20, maxZ: 20 };
  const dry = () => 0;

  it('moves the full distance on dry sand', () => {
    expect(stepWalk(0, 5, 0, -3, dry, bounds)).toEqual({ x: 0, z: 2 });
  });

  it('stops at deep water, like the flat chair walk', () => {
    // Deep water for z <= 1.
    const water = (_x: number, z: number) => (z <= 1 ? 1 : 0);
    const next = stepWalk(0, 5, 0, -10, water, bounds);
    expect(next.z).toBeGreaterThan(1);
    expect(next.z).toBeLessThan(5);
  });

  it('slides along a wall blocked on one axis', () => {
    // Deep water for x <= -5 only: the x move is blocked, the z move is not.
    const water = (x: number) => (x <= -5 ? 1 : 0);
    const next = stepWalk(0, 0, -10, -2, water, bounds);
    expect(next.x).toBeGreaterThan(-5);
    expect(next.z).toBeCloseTo(-2, 3);
  });

  it('stays inside the bounds', () => {
    const next = stepWalk(19, 0, 10, 0, dry, bounds);
    expect(next.x).toBe(20);
  });
});

describe('CameraController XR suspend/resume', () => {
  it('freezes flat camera updates and mode switches while suspended', () => {
    const cam = makeCam(() => 0);
    const startX = cam.seatX;
    const startZ = cam.seatZ;
    cam.suspendXR();
    expect(cam.suspended).toBe(true);
    cam.held.add('w');
    for (let i = 0; i < 30; i++) cam.update(1 / 60, false);
    cam.held.delete('w');
    expect(cam.seatX).toBe(startX);
    expect(cam.seatZ).toBe(startZ);
    cam.setMode('diorama');
    expect(cam.mode).toBe('chair');
  });

  it('hands active to the scene camera while suspended and restores it on exit', () => {
    const cam = makeCam(() => 0);
    const scene = cam.camera.getScene();
    // The diorama camera stands in for the XR camera.
    cam.suspendXR();
    scene.activeCamera = cam.camera;
    expect(cam.active).toBe(cam.camera);
    cam.resumeXR();
    expect(cam.suspended).toBe(false);
    expect(cam.mode).toBe('chair');
    expect(cam.active).not.toBe(cam.camera); // active is the chair camera again
    expect(scene.activeCamera).toBe(cam.active);
  });

  it('snaps an in-flight transition to its destination on suspend', () => {
    const cam = makeCam(() => 0);
    cam.setMode('diorama', true);
    expect(cam.animating).toBe(true);
    cam.suspendXR();
    expect(cam.animating).toBe(false);
    expect(cam.mode).toBe('diorama');
    cam.resumeXR();
    expect(cam.mode).toBe('diorama');
  });
});

describe('XrSkyDome', () => {
  it('is disabled until a session starts, and updates without throwing', () => {
    const engine = new NullEngine();
    engines.push(engine);
    const scene = new Scene(engine);
    const dome = new XrSkyDome(scene);
    const mesh = scene.getMeshByName('xrSkyDome');
    expect(mesh).not.toBeNull();
    expect(mesh!.isEnabled()).toBe(false);
    dome.update(testPalette(), {
      sunDir: [0.2, 0.8, -0.5],
      sunAlpha: 1,
      moonDir: [-0.3, 0.4, 0.8],
      moonAlpha: 0.5,
      stars: 0.2,
    });
    dome.setEnabled(true);
    expect(mesh!.isEnabled()).toBe(true);
    dome.setEnabled(false);
    expect(mesh!.isEnabled()).toBe(false);
  });
});

describe('seat constants', () => {
  it('seats the viewer at WORLD_SIZE_Z/2 - 5.5', () => {
    const cam = makeCam(() => 0);
    expect(cam.seatZ).toBe(WORLD_SIZE_Z / 2 - 5.5);
  });
});

describe('alignFloor (spawn height)', () => {
  it('sets the camera position to ground level, not eye height', () => {
    const cam = makeCam(() => 0);
    // makeCam stubs groundHeight to 0.5 and seats the viewer in chair mode.
    const viewer = new XrViewer({ cam } as unknown as XrViewerContext);
    const position = { x: 0, y: 0, z: 0 };
    let target: { x: number; y: number; z: number } | null = null;
    const mockCamera = {
      // Even with a real head height available, it must NOT be added here:
      // Babylon's WebXRCamera adds the headset's head height to
      // position.y on the first frame, so eye height here would
      // double-count and spawn the user ~1.7 m above the sand.
      realWorldHeight: 1.7,
      position: {
        set: (x: number, y: number, z: number) => {
          position.x = x;
          position.y = y;
          position.z = z;
        },
      },
      setTarget: (v: { x: number; y: number; z: number }) => {
        target = { x: v.x, y: v.y, z: v.z };
      },
    };
    (viewer as unknown as { alignFloor(c: unknown): void }).alignFloor(mockCamera);
    expect(position.x).toBe(cam.seatX);
    expect(position.y).toBe(0.5);
    expect(position.z).toBe(cam.seatZ);
    expect(target).not.toBeNull();
    expect(target!.x).toBe(cam.seatX);
    expect(target!.y).toBe(0.5);
    expect(target!.z).toBe(cam.seatZ - 10);
  });
});
