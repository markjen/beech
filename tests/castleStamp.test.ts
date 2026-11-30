import { describe, expect, it } from 'vitest';
import { BeachSim } from '../src/sim/beachSim';
import { GRID_TIERS } from '../src/config';
import { fortCastleDesign, keepCastleDesign, type CastleDesign } from '../src/world/castleDesign';

const grid = GRID_TIERS.low;
const quiet = { waves: false, erosion: false, healing: false, seep: false };
/** dry beach, clear of the shoreline (16.5 m) and the back edge */
const CX = 16;
const CY = 21;

const sandAt = (sim: BeachSim, x: number, y: number): number =>
  sim.sand[Math.floor(y / sim.dx) * sim.nx + Math.floor(x / sim.dx)];
const restAt = (sim: BeachSim, x: number, y: number): number =>
  sim.rest[Math.floor(y / sim.dx) * sim.nx + Math.floor(x / sim.dx)];

describe('stamping a designed sandcastle', () => {
  it('a one-tower design stamps the plain tower; the round mold adds a spire on top', () => {
    const one: CastleDesign = {
      v: 1,
      towers: [{ x: 0.5, y: 0.5, shape: 'round', size: 2 }],
      walls: [],
      moat: false,
      flag: null,
    };
    const a = new BeachSim(grid, 1, quiet);
    const b = new BeachSim(grid, 1, quiet);
    a.moldCastleDesign(CX, CY, one);
    b.moldCastle(CX, CY, 'round');
    expect(a.undo.undoCount).toBe(1);
    expect(b.undo.undoCount).toBe(1);
    // off the spire the two agree: the same round tower
    for (let k = 0; k < a.n; k++) {
      const dx = (k % a.nx) - Math.floor(CX / a.dx);
      const dy = Math.floor(k / a.nx) - Math.floor(CY / a.dx);
      if (Math.hypot(dx, dy) * a.dx < 0.3) continue;
      expect(a.sand[k]).toBeCloseTo(b.sand[k], 6);
    }
    // at the centre the mold stands a spire taller, so it reads as a castle
    // tower instead of a sand pile (the stamp falls between cells, so the
    // sampled peak is short of the spire's full 0.42 m)
    const centre = Math.floor(CY / b.dx) * b.nx + Math.floor(CX / b.dx);
    const extra = b.sand[centre] - a.sand[centre];
    expect(extra).toBeGreaterThan(0.25);
    expect(extra).toBeLessThanOrEqual(0.42);
  });

  it('the Keep raises towers, joins them with walls, digs a moat and flies a flag', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const design = keepCastleDesign();
    sim.moldCastleDesign(CX, CY, design);
    // the flagged keep in the middle stands tallest
    expect(sandAt(sim, CX, CY) - restAt(sim, CX, CY)).toBeGreaterThan(1.0);
    // a corner tower is up, but lower than the keep
    const corner = sandAt(sim, CX - 1.68, CY - 1.68) - restAt(sim, CX - 1.68, CY - 1.68);
    expect(corner).toBeGreaterThan(0.3);
    expect(corner).toBeLessThan(sandAt(sim, CX, CY) - restAt(sim, CX, CY));
    // the wall between the two top corner towers runs along y = CY - 1.68
    const wall = sandAt(sim, CX, CY - 1.68) - restAt(sim, CX, CY - 1.68);
    expect(wall).toBeGreaterThan(0.15);
    expect(wall).toBeLessThan(corner);
    // the moat ring is dug below the untouched beach (ring radius ≈ 3.4 m)
    const moat = sandAt(sim, CX + 2.42, CY + 2.42) - restAt(sim, CX + 2.42, CY + 2.42);
    expect(moat).toBeLessThan(-0.15);
    // and the ground just outside the moat is untouched
    expect(sandAt(sim, CX + 4.5, CY) - restAt(sim, CX + 4.5, CY)).toBeCloseTo(0, 5);
  });

  it('square towers keep their corners where round towers fall away', () => {
    const sim = new BeachSim(grid, 1, quiet);
    sim.moldCastleDesign(CX, CY, fortCastleDesign());
    // a point near the corner of the middle top tower: on a square tower's
    // flat top, so nearly full height; clear of walls and the moat
    const diagSquare = sandAt(sim, CX + 0.55, CY - 0.65) - restAt(sim, CX + 0.55, CY - 0.65);
    expect(diagSquare).toBeGreaterThan(0.4);
    const round: CastleDesign = {
      v: 1,
      towers: [{ x: 0.5, y: 0.3, shape: 'round', size: 2 }],
      walls: [],
      moat: false,
      flag: null,
    };
    const sim2 = new BeachSim(grid, 1, quiet);
    sim2.moldCastleDesign(CX, CY, round);
    const diagRound = sandAt(sim2, CX + 0.55, CY - 0.65) - restAt(sim2, CX + 0.55, CY - 0.65);
    expect(diagRound).toBeLessThan(0.15);
  });

  it('a whole castle is one undo step, and the moat never digs below the floor', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const before = sim.sand.slice();
    const undoCount = sim.undo.undoCount;
    sim.moldCastleDesign(CX, CY, keepCastleDesign());
    expect(sim.undo.undoCount).toBe(undoCount + 1);
    for (let k = 0; k < sim.n; k++) expect(sim.sand[k]).toBeGreaterThanOrEqual(sim.bottom[k] - 1e-6);
    expect(sim.undoStroke(false)).toBe(true);
    for (let k = 0; k < sim.n; k++) expect(sim.sand[k]).toBeCloseTo(before[k], 6);
  });

  it('an empty design stamps nothing and leaves no undo step', () => {
    const sim = new BeachSim(grid, 1, quiet);
    const before = sim.sand.slice();
    sim.moldCastleDesign(CX, CY, { v: 1, towers: [], walls: [], moat: false, flag: null });
    expect(sim.undo.undoCount).toBe(0);
    for (let k = 0; k < sim.n; k++) expect(sim.sand[k]).toBe(before[k]);
  });

  it('stamping at the edge stays in bounds', () => {
    const sim = new BeachSim(grid, 1, quiet);
    expect(() => sim.moldCastleDesign(0.5, 20, keepCastleDesign())).not.toThrow();
    expect(() => sim.moldCastleDesign(31.5, 20, keepCastleDesign())).not.toThrow();
    for (let k = 0; k < sim.n; k++) expect(Number.isFinite(sim.sand[k])).toBe(true);
  });
});
