import { describe, expect, it } from 'vitest';
import { BeachSim } from '../src/sim/beachSim';
import { GRID_TIERS, PROFILE } from '../src/config';

/**
 * Dig-ramp softening (Discord #bugs, Rose 2026-12-01): holding the brush
 * still dug 0.31 m in half a second and 0.46 m in one second — a brief
 * touch plunged to a deep hole. The ramp now reaches its held rate slowly
 * enough that a short hold stays shallow, while dragging still digs a
 * real trench.
 */
const grid = GRID_TIERS.low;
const DT = 1 / 30;
const y = PROFILE.shoreline + 10; // dry beach
const FLAGS = { waves: false, erosion: false, healing: false, seep: false };

function centre(sim: BeachSim, x: number): number {
  return sim.sand[Math.floor(y / sim.dx) * sim.nx + Math.floor(x / sim.dx)];
}

/** Hold the brush still at x for `seconds` and return the centre depth dug. */
function holdDepth(seconds: number): number {
  const sim = new BeachSim(grid, 1, FLAGS);
  const start = centre(sim, 12);
  sim.beginStroke(12, y, 0.5, 'dig');
  for (let s = 0; s < Math.round(seconds / DT); s++) sim.step(DT);
  sim.endStroke();
  return start - centre(sim, 12);
}

describe('dig ramp: a brief hold stays shallow', () => {
  it('holding still digs less than 0.2 m in half a second (was 0.31 m)', () => {
    expect(holdDepth(0.5)).toBeLessThan(0.2);
  });

  it('holding still digs less than 0.35 m in one second (was 0.46 m)', () => {
    expect(holdDepth(1)).toBeLessThan(0.35);
  });

  it('holding still digs less than 0.55 m in three seconds (was 0.61 m)', () => {
    expect(holdDepth(3)).toBeLessThan(0.55);
  });

  it('dragging still digs a real trench: one 1 m/s pass takes 0.04 m off the centre', () => {
    const sim = new BeachSim(grid, 1, FLAGS);
    const start = centre(sim, 12);
    sim.beginStroke(8, y, 0.5, 'dig');
    const ticks = Math.ceil(8 / 1 / DT);
    for (let s = 0; s <= ticks; s++) {
      sim.moveStroke(8 + Math.min(8, s * 1 * DT), y, 0.5);
      sim.step(DT);
    }
    sim.endStroke();
    expect(start - centre(sim, 12)).toBeGreaterThan(0.04);
  });
});
