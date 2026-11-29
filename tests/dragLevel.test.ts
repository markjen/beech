import { describe, expect, it } from 'vitest';
import { BeachSim } from '../src/sim/beachSim';
import { GRID_TIERS } from '../src/config';

const grid = GRID_TIERS.low;
const DT = 1 / 30;
const quiet = { waves: false, erosion: false, healing: false, seep: false };

/** sand height at the cell under world point (x, y) */
function heightAt(sim: BeachSim, x: number, y: number): number {
  const k = Math.floor(y / sim.dx) * sim.nx + Math.floor(x / sim.dx);
  return sim.sand[k];
}

/** step the sim with the brush held in place */
function hold(sim: BeachSim, ticks: number): void {
  for (let s = 0; s < ticks; s++) sim.step(DT);
}

/** move the brush from x0 to x1 (along y) in even steps, stepping each time */
function drag(sim: BeachSim, x0: number, x1: number, y: number, r: number, steps: number): void {
  for (let s = 1; s <= steps; s++) {
    sim.moveStroke(x0 + ((x1 - x0) * s) / steps, y, r);
    sim.step(DT);
  }
}

describe('hold-and-drag levelling', () => {
  it('a held dig then a drag levels the path to the hold depth', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const h0 = heightAt(sim, 16, 20);
    sim.beginStroke(16, 20, 0.5);
    hold(sim, 12);
    const anchorDepth = h0 - heightAt(sim, 16, 20);
    expect(anchorDepth).toBeGreaterThan(0.1);
    // still working in place: no target yet
    expect(sim.levelTarget).toBeNull();
    drag(sim, 16, 19, 20, 0.5, 10);
    const target = sim.levelTarget;
    expect(target).not.toBeNull();
    // the dragged path sits at the (moving) target, well below the surface
    expect(target!).toBeLessThan(h0 - 0.15);
    for (const x of [16.8, 17.5, 18.2, 18.9]) {
      expect(Math.abs(heightAt(sim, x, 20) - target!)).toBeLessThan(0.08);
    }
    sim.endStroke();
  });

  it('holding longer while dragging lowers the whole stroke together', () => {
    const sim = new BeachSim(grid, 1, quiet);
    sim.beginStroke(16, 20, 0.5);
    hold(sim, 12);
    drag(sim, 16, 18.4, 20, 0.5, 8);
    const xs = [16.8, 17.4, 18.0];
    const before = xs.map((x) => heightAt(sim, x, 20));
    // keep holding at the far end: the target keeps moving down
    hold(sim, 10);
    const after = xs.map((x) => heightAt(sim, x, 20));
    const drops = after.map((h, i) => before[i] - h);
    // every point along the stroke dropped, by about the same amount
    for (const d of drops) expect(d).toBeGreaterThan(0.05);
    expect(Math.max(...drops) - Math.min(...drops)).toBeLessThan(0.06);
    // and the stroke is still level with itself
    expect(Math.max(...after) - Math.min(...after)).toBeLessThan(0.08);
    sim.endStroke();
  });

  it('a held build then a drag levels the path up to the hold height', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const h0 = heightAt(sim, 16, 20);
    sim.beginStroke(16, 20, 0.5, 'pile');
    hold(sim, 12);
    const anchorHeight = heightAt(sim, 16, 20) - h0;
    expect(anchorHeight).toBeGreaterThan(0.1);
    drag(sim, 16, 19, 20, 0.5, 10);
    const target = sim.levelTarget;
    expect(target).not.toBeNull();
    expect(target!).toBeGreaterThan(h0 + 0.15);
    for (const x of [16.8, 17.5, 18.2, 18.9]) {
      expect(Math.abs(heightAt(sim, x, 20) - target!)).toBeLessThan(0.08);
    }
    sim.endStroke();
  });

  it('holding longer while dragging raises the whole built stroke together', () => {
    const sim = new BeachSim(grid, 1, quiet);
    sim.beginStroke(16, 20, 0.5, 'pile');
    hold(sim, 12);
    drag(sim, 16, 18.4, 20, 0.5, 8);
    const xs = [16.8, 17.4, 18.0];
    const before = xs.map((x) => heightAt(sim, x, 20));
    hold(sim, 10);
    const after = xs.map((x) => heightAt(sim, x, 20));
    const rises = after.map((h, i) => h - before[i]);
    for (const r of rises) expect(r).toBeGreaterThan(0.05);
    expect(Math.max(...rises) - Math.min(...rises)).toBeLessThan(0.06);
    expect(Math.max(...after) - Math.min(...after)).toBeLessThan(0.08);
    sim.endStroke();
  });

  it('a quick tap, and a stroke that never moves, still work in place', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const h0 = heightAt(sim, 16, 20);
    // a tap: one tick, no movement
    sim.beginStroke(16, 20, 0.5);
    sim.step(DT);
    expect(sim.levelTarget).toBeNull();
    sim.endStroke();
    expect(h0 - heightAt(sim, 16, 20)).toBeGreaterThan(0.005);
    // holding still for a while digs deeper but never levels
    sim.beginStroke(18, 20, 0.5);
    hold(sim, 20);
    expect(sim.levelTarget).toBeNull();
    expect(h0 - heightAt(sim, 18, 20)).toBeGreaterThan(0.1);
    sim.endStroke();
  });

  it('a levelled stroke still undoes as one stroke', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const before = sim.sand.slice();
    sim.beginStroke(16, 20, 0.5);
    hold(sim, 12);
    drag(sim, 16, 19, 20, 0.5, 10);
    sim.endStroke();
    expect(sim.undo.undoCount).toBe(1);
    sim.undoStroke(false);
    let maxErr = 0;
    for (let k = 0; k < sim.n; k++) maxErr = Math.max(maxErr, Math.abs(sim.sand[k] - before[k]));
    expect(maxErr).toBeLessThan(0.02);
  });

  it('a levelling dig never fills a hollow, and a levelling build never shaves a bump', () => {
    for (const mode of ['dig', 'pile'] as const) {
      // the same beach, stepped the same way, with and without the stroke:
      // the sand slumps on its own, so compare against the untouched run
      const run = (stroke: boolean): BeachSim => {
        const sim = new BeachSim(grid, 1, quiet);
        // a wide, deep hollow (for the dig) or a wide, tall plateau (for the
        // build) across the far half of the path
        for (let j = Math.floor(18.5 / sim.dx); j <= Math.floor(21.5 / sim.dx); j++) {
          for (let i = Math.floor(17.6 / sim.dx); i <= Math.floor(20.5 / sim.dx); i++) sim.sand[j * sim.nx + i] += mode === 'dig' ? -0.6 : 0.6;
        }
        if (stroke) sim.beginStroke(16, 20, 0.5, mode);
        hold(sim, 12);
        if (stroke) drag(sim, 16, 19, 20, 0.5, 10);
        else hold(sim, 10);
        hold(sim, 5);
        if (stroke) sim.endStroke();
        return sim;
      };
      const control = run(false);
      const sim = run(true);
      const k = Math.floor(20 / sim.dx) * sim.nx + Math.floor(18.8 / sim.dx);
      for (let i = 0; i < sim.n; i++) {
        expect(Number.isFinite(sim.sand[i])).toBe(true);
        expect(sim.sand[i]).toBeGreaterThanOrEqual(sim.bottom[i] - 1e-9);
      }
      if (mode === 'dig') expect(sim.sand[k]).toBeLessThanOrEqual(control.sand[k] + 1e-6);
      else expect(sim.sand[k]).toBeGreaterThanOrEqual(control.sand[k] - 1e-6);
    }
  });
});
