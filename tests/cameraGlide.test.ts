// Tap-the-sand-to-close (docs/STATUS.md, Palm-first UI): a tap stops a
// glide, so the camera reports whether it is gliding — a programmatic
// glide (goTo / goToZ) or the inertia after a flicked pan — and stopGlide
// cancels both, on pointerdown, every time. (Before this, a tap cancelled
// a programmatic glide only when a frame happened to run while the
// pointer was down, via update's panning flag.)
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { afterEach, describe, expect, it } from 'vitest';

import { WORLD_SIZE_X } from '../src/config';
import { CameraController } from '../src/input/cameraController';

const engines: NullEngine[] = [];

function makeCam(): CameraController {
  const engine = new NullEngine();
  engines.push(engine);
  const scene = new Scene(engine);
  const canvas = { clientWidth: 1280, clientHeight: 800 } as unknown as HTMLCanvasElement;
  const cam = new CameraController(scene, canvas, WORLD_SIZE_X / 192);
  cam.groundHeight = () => 0.5;
  cam.waterDepth = () => 0;
  return cam;
}

afterEach(() => {
  while (engines.length) engines.pop()!.dispose();
});

describe('gliding', () => {
  it('is false at rest', () => {
    expect(makeCam().gliding).toBe(false);
  });

  it('a goTo glide reports gliding until stopGlide', () => {
    const cam = makeCam();
    const startX = cam.camera.target.x;
    cam.goTo(startX + 20);
    expect(cam.gliding).toBe(true);
    // the glide moves the view while it runs
    for (let i = 0; i < 10; i++) cam.update(1 / 60, false);
    expect(cam.camera.target.x).toBeGreaterThan(startX);
    // stopping it parks the view where it is
    cam.stopGlide();
    expect(cam.gliding).toBe(false);
    const parkedX = cam.camera.target.x;
    for (let i = 0; i < 10; i++) cam.update(1 / 60, false);
    expect(cam.camera.target.x).toBe(parkedX);
  });

  it('a goToZ glide reports gliding until stopGlide', () => {
    const cam = makeCam();
    cam.goToZ(10);
    expect(cam.gliding).toBe(true);
    cam.stopGlide();
    expect(cam.gliding).toBe(false);
  });

  it('a flicked pan leaves inertia that reports gliding until stopGlide', () => {
    const cam = makeCam();
    // two quick pans: the second sets the flick velocity (the first
    // primes lastPanAt, so the gap is the clamped 8 ms, not process age)
    cam.panScreen(100, 100, 100, 100);
    cam.panScreen(100, 100, 300, 300);
    expect(cam.gliding).toBe(true);
    cam.stopGlide();
    expect(cam.gliding).toBe(false);
  });
});
