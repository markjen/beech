// The little figure strolling the waterline — pure TypeScript steering (no DOM
// or Babylon imports, so it runs cleanly in Vitest and on the main thread).
//
// From the footprints line (Rose, Discord #feedback 2026-11-23): a small
// ambient figure strolling the waterline in chair view, leaving fading
// footprints behind it. It is ambient scenery, not a visitor: it is always
// out once the beach boots, it never leaves, and it has no gameplay effect,
// no server state and no persistence — so no TLA+ model is needed. Its
// footprints are its own fading trail (src/render/waterlineFigure.ts),
// separate from the player's footprints item.

import { PROFILE, WATERLINE_FIGURE, WORLD_SIZE_X, WORLD_SIZE_Z } from '../config';
import type { AnimalEnv } from './animals';

export type FigurePhase = 'strolling' | 'pausing';

/** Five floats per print: x, y, z, heading, bornAt (controller seconds). */
export const FIGURE_PRINT_FLOATS = 5;

export interface FigureSnapshot {
  active: boolean;
  phase: FigurePhase;
  /** world coordinates (beach frame, centred on x = 0) */
  x: number;
  y: number;
  z: number;
  /** body yaw (radians); front (+Z in mesh space) faces this heading */
  facing: number;
  /** current horizontal speed (m/s) */
  speed: number;
  /** accumulated leg-cycle phase (radians) */
  scuttlePhase: number;
  /** controller clock (s); print birth times are measured against it */
  time: number;
  /** live prints, oldest first, `printCount` of them */
  prints: Float32Array;
  printCount: number;
  /** increments whenever the prints change (the view's dirty check) */
  printSeq: number;
}

const HALF_X = WORLD_SIZE_X / 2;
const HALF_Z = WORLD_SIZE_Z / 2;
const SHORELINE_Z = -HALF_Z + PROFILE.shoreline;
const F = WATERLINE_FIGURE;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v < hi ? v : hi;
}

function wrapAngle(a: number): number {
  let r = (a + Math.PI) % (Math.PI * 2);
  if (r < 0) r += Math.PI * 2;
  return r - Math.PI;
}

function lerpAngle(cur: number, target: number, t: number): number {
  return cur + wrapAngle(target - cur) * clamp(t, 0, 1);
}

/** Always out, strolling the waterline and pausing to look at the sea. */
export class WaterlineFigureController {
  private readonly rand: () => number;
  private readonly snap: FigureSnapshot;
  /** +1 or -1: which way along the shore it is strolling */
  private dir = 1;
  private phaseTimer = 0;
  private strollTimer = 0;
  private resampleTimer = 0;
  private targetZ = 0;
  private turnAfterPause = false;
  private distSincePrint = 0;
  private printSide = 1;

  constructor(rand: () => number = Math.random) {
    this.rand = rand;
    const x = (rand() * 2 - 1) * HALF_X * 0.45;
    this.dir = rand() < 0.5 ? 1 : -1;
    this.snap = {
      active: true,
      phase: 'strolling',
      x,
      y: 0,
      z: SHORELINE_Z + 1,
      facing: this.dir > 0 ? Math.PI / 2 : -Math.PI / 2,
      speed: 0,
      scuttlePhase: 0,
      time: 0,
      prints: new Float32Array(F.maxPrints * FIGURE_PRINT_FLOATS),
      printCount: 0,
      printSeq: 0,
    };
    this.strollTimer = F.strollMin + rand() * (F.strollMax - F.strollMin);
    // the first frame's env pins it to the real waterline (see update)
    this.resampleTimer = 0;
    this.targetZ = this.snap.z;
  }

  /** Read-only view of the figure & its prints (reused object — zero allocations per frame). */
  snapshot(): Readonly<FigureSnapshot> {
    return this.snap;
  }

  /** Advance the stroll by `dt` seconds. */
  update(dt: number, env: AnimalEnv): void {
    if (dt <= 0) return;
    const step = Math.min(dt, 0.1);
    const s = this.snap;
    s.time += step;

    // Drop prints older than the fade: the shader fades them to nothing over
    // fadeSeconds, and the controller stops counting them at the same time.
    while (s.printCount > 0 && s.time - s.prints[FIGURE_PRINT_FLOATS - 1] > F.fadeSeconds) {
      s.prints.copyWithin(0, FIGURE_PRINT_FLOATS);
      s.printCount--;
      s.printSeq++;
    }

    // Re-find the waterline often enough to follow the tide and the swash.
    this.resampleTimer -= step;
    if (this.resampleTimer <= 0) {
      this.resampleTimer = F.resampleSeconds;
      const z = this.findWaterline(s.x, env);
      if (z !== null) this.targetZ = z;
    }

    // A wave reaching its feet: step back onto dry sand at once (like the
    // chair's nudge), instead of waiting for the next waterline re-sample.
    const wash = env.waterAt(s.x, s.z);
    if (wash > F.waterlineDepth) {
      s.z = clamp(s.z + 0.4, -HALF_Z + F.edgeMargin, HALF_Z - F.edgeMargin);
      const h = env.heightAt(s.x, s.z);
      if (Number.isFinite(h)) s.y = h;
    }

    if (s.phase === 'pausing') {
      this.phaseTimer -= step;
      s.speed = 0;
      // turn to look out at the sea while it stands there
      s.facing = lerpAngle(s.facing, Math.PI, step * 2);
      if (this.phaseTimer <= 0) {
        if (this.turnAfterPause || this.rand() < F.turnChance) this.dir = -this.dir;
        this.turnAfterPause = false;
        s.phase = 'strolling';
        this.strollTimer = F.strollMin + this.rand() * (F.strollMax - F.strollMin);
      }
      return;
    }

    // Strolling: walk along the shore, easing landward/seaward with the waterline.
    this.strollTimer -= step;
    if (this.strollTimer <= 0) {
      this.enterPause(F.pauseMin + this.rand() * (F.pauseMax - F.pauseMin));
      return;
    }
    const nx = clamp(s.x + this.dir * F.walkSpeed * step, -HALF_X + F.edgeMargin, HALF_X - F.edgeMargin);
    if (nx !== s.x + this.dir * F.walkSpeed * step) {
      // reached the end of its stroll: pause, then turn round
      this.enterPause(F.pauseMin + this.rand() * (F.pauseMax - F.pauseMin));
      this.turnAfterPause = true;
      return;
    }
    let nz = s.z + clamp(this.targetZ - s.z, -step * 0.8, step * 0.8);
    // Sidestep inland around a rock at the waterline instead of through it.
    if (env.obstacles) {
      for (let i = 0; i < env.obstacles.length; i++) {
        const o = env.obstacles[i];
        const minD = o.radius + 0.25;
        if (Math.hypot(nx - o.x, nz - o.z) < minD) nz = o.z + o.radius + 0.35;
      }
    }
    nz = clamp(nz, -HALF_Z + F.edgeMargin, HALF_Z - F.edgeMargin);
    const h = env.heightAt(nx, nz);
    if (!Number.isFinite(h)) {
      this.enterPause(0.8);
      return;
    }
    const moved = Math.hypot(nx - s.x, nz - s.z);
    s.x = nx;
    s.z = nz;
    s.y = h;
    s.speed = moved > 0 ? moved / step : 0;
    s.scuttlePhase += (s.speed * step * 26 * 0.32) / Math.max(0.1, F.height);
    s.facing = lerpAngle(s.facing, this.dir > 0 ? Math.PI / 2 : -Math.PI / 2, step * 8);

    this.distSincePrint += moved;
    if (this.distSincePrint >= F.strideLength) {
      this.distSincePrint -= F.strideLength;
      this.layPrint(env);
    }
  }

  private enterPause(duration: number): void {
    this.snap.phase = 'pausing';
    this.snap.speed = 0;
    this.phaseTimer = duration;
  }

  /**
   * The damp sand just above the swash at this x: walk up from the sea to
   * the first dry cell (like the sandpiper's pickSwashTarget), then a step
   * inland so its feet stay out of the wash.
   */
  private findWaterline(x: number, env: AnimalEnv): number | null {
    for (let z = SHORELINE_Z - 1.5; z < HALF_Z - F.edgeMargin; z += 0.25) {
      if (!Number.isFinite(env.heightAt(x, z))) continue;
      if (env.waterAt(x, z) < F.waterlineDepth) return z + 0.15;
    }
    return null;
  }

  /** One print at its feet, alternating left and right of the path. */
  private layPrint(env: AnimalEnv): void {
    const s = this.snap;
    this.printSide = -this.printSide;
    // perpendicular to the heading: (cos f, -sin f) in (x, z)
    const px = s.x + Math.cos(s.facing) * this.printSide * F.stepAside;
    const pz = s.z - Math.sin(s.facing) * this.printSide * F.stepAside;
    const py = env.heightAt(px, pz);
    if (!Number.isFinite(py)) return;
    if (s.printCount >= F.maxPrints) {
      s.prints.copyWithin(0, FIGURE_PRINT_FLOATS);
      s.printCount = F.maxPrints - 1;
    }
    const k = s.printCount * FIGURE_PRINT_FLOATS;
    s.prints[k] = px;
    s.prints[k + 1] = py;
    s.prints[k + 2] = pz;
    s.prints[k + 3] = s.facing;
    s.prints[k + 4] = s.time;
    s.printCount++;
    s.printSeq++;
  }
}
