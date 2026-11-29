import { describe, expect, it } from 'vitest';
import {
  addCastleTower,
  blankCastleDesign,
  CASTLE_NUDGE_STEP,
  CASTLE_PRESETS,
  cycleCastleTowerSelection,
  emptyCastleDesign,
  findFreeTowerSpot,
  fortCastleDesign,
  isCastleDesign,
  keepCastleDesign,
  moatRingRadiusM,
  nudgeCastleTower,
  parseCastleDesign,
  removeCastleTower,
  sameCastleDesign,
  sanitizeCastleDesign,
  towerHeightM,
  towerRadiusM,
  validateCastleDesign,
  type CastleDesign,
} from '../src/world/castleDesign';
import { CASTLE_DESIGN } from '../src/config';

const valid: CastleDesign = keepCastleDesign();

describe('castle design validation', () => {
  it('accepts the presets and the empty design', () => {
    expect(validateCastleDesign(keepCastleDesign())).toEqual([]);
    expect(validateCastleDesign(fortCastleDesign())).toEqual([]);
    expect(validateCastleDesign(emptyCastleDesign())).toEqual([]);
    expect(isCastleDesign(valid)).toBe(true);
  });

  it('refuses a design with no towers', () => {
    expect(validateCastleDesign({ ...valid, towers: [] })).toContain('add a tower');
  });

  it('refuses more than the tower limit', () => {
    const towers = Array.from({ length: CASTLE_DESIGN.maxTowers + 1 }, (_, i) => ({
      x: 0.1 + i * 0.12,
      y: 0.5,
      shape: 'round' as const,
      size: 1 as const,
    }));
    expect(validateCastleDesign({ ...valid, towers })).toEqual(
      expect.arrayContaining([expect.stringContaining('at most')]),
    );
  });

  it('refuses a tower off the plot, a bad shape, and a bad size', () => {
    expect(validateCastleDesign({ ...valid, towers: [{ x: 1.2, y: 0.5, shape: 'round', size: 2 }] })).toEqual(
      expect.arrayContaining([expect.stringContaining('tower 1')]),
    );
    expect(
      validateCastleDesign({ ...valid, towers: [{ x: 0.5, y: 0.5, shape: 'triangle', size: 2 }] }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('tower 1')]));
    expect(validateCastleDesign({ ...valid, towers: [{ x: 0.5, y: 0.5, shape: 'round', size: 4 }] })).toEqual(
      expect.arrayContaining([expect.stringContaining('tower 1')]),
    );
  });

  it('refuses two towers on top of each other', () => {
    const towers = [
      { x: 0.5, y: 0.5, shape: 'round' as const, size: 2 as const },
      { x: 0.51, y: 0.5, shape: 'round' as const, size: 1 as const },
    ];
    expect(validateCastleDesign({ ...valid, towers })).toEqual(
      expect.arrayContaining([expect.stringContaining('on top of each other')]),
    );
  });

  it('refuses walls to missing towers, to a tower itself, and twice', () => {
    expect(validateCastleDesign({ ...valid, walls: [{ a: 0, b: 9 }] })).toEqual(
      expect.arrayContaining([expect.stringContaining('wall 1')]),
    );
    expect(validateCastleDesign({ ...valid, walls: [{ a: 1, b: 1 }] })).toEqual(
      expect.arrayContaining([expect.stringContaining('wall 1')]),
    );
    expect(validateCastleDesign({ ...valid, walls: [{ a: 1, b: 2 }, { a: 2, b: 1 }] })).toEqual(
      expect.arrayContaining([expect.stringContaining('built twice')]),
    );
  });

  it('refuses a flag on no tower', () => {
    expect(validateCastleDesign({ ...valid, flag: 9 })).toEqual(
      expect.arrayContaining([expect.stringContaining('flag')]),
    );
  });

  it('refuses a non-design and an unknown version', () => {
    expect(validateCastleDesign(null)).toEqual(['not a castle design']);
    expect(validateCastleDesign({ ...valid, v: 2 })).toEqual(expect.arrayContaining(['unknown version']));
  });
});

describe('castle design sanitize and parse', () => {
  it('round-trips through JSON and drops extra fields', () => {
    const raw = JSON.stringify({ ...valid, extra: 'nope', towers: valid.towers.map((t) => ({ ...t, extra: 1 })) });
    const parsed = parseCastleDesign(raw);
    expect(parsed).toEqual(valid);
    expect(parsed).not.toBe(valid);
  });

  it('returns null for bad JSON and invalid designs', () => {
    expect(parseCastleDesign('{nope')).toBeNull();
    expect(parseCastleDesign(JSON.stringify({ ...valid, towers: [] }))).toBeNull();
    expect(parseCastleDesign(null)).toBeNull();
  });

  it('sanitize returns null for an invalid design', () => {
    expect(sanitizeCastleDesign({ ...valid, moat: 'yes' })).toBeNull();
  });

  it('sameCastleDesign compares by value', () => {
    expect(sameCastleDesign(keepCastleDesign(), keepCastleDesign())).toBe(true);
    expect(sameCastleDesign(keepCastleDesign(), fortCastleDesign())).toBe(false);
    expect(sameCastleDesign(null, null)).toBe(true);
    expect(sameCastleDesign(null, valid)).toBe(false);
  });
});

describe('castle design geometry', () => {
  it('size 2 matches the round mold', () => {
    expect(towerRadiusM(2)).toBe(0.9);
    expect(towerHeightM(2)).toBe(0.48);
  });

  it('the moat ring clears the outermost tower', () => {
    const ring = moatRingRadiusM(valid);
    expect(ring).not.toBeNull();
    // the Keep's corner towers sit ~2.38 m out with a 0.6 m radius
    expect(ring!).toBeGreaterThan(2.9);
    expect(ring!).toBeLessThan(3.6);
    expect(moatRingRadiusM({ ...valid, moat: false })).toBeNull();
    expect(moatRingRadiusM(emptyCastleDesign())).toBeNull();
  });

  it('every preset is valid and distinct', () => {
    expect(CASTLE_PRESETS.length).toBeGreaterThanOrEqual(2);
    for (const p of CASTLE_PRESETS) {
      expect(validateCastleDesign(p.design())).toEqual([]);
    }
    expect(sameCastleDesign(CASTLE_PRESETS[0].design(), CASTLE_PRESETS[1].design())).toBe(false);
  });
});

describe('castle design keyboard editing', () => {
  it('adds a tower at the requested spot, then the nearest free spot when it is taken', () => {
    const blank = blankCastleDesign();
    const one = addCastleTower(blank, 0.5, 0.5, 'round', 2);
    expect(one).not.toBeNull();
    expect(one!.towers).toEqual([{ x: 0.5, y: 0.5, shape: 'round', size: 2 }]);
    expect(blank.towers).toEqual([]); // the input is untouched
    const two = addCastleTower(one!, 0.5, 0.5, 'square', 1);
    expect(two!.towers).toHaveLength(2);
    expect(two!.towers[1].shape).toBe('square');
    expect(two!.towers[1].size).toBe(1);
    // the second tower sits a tower-gap away from the first, not on it
    expect(Math.hypot(two!.towers[1].x - 0.5, two!.towers[1].y - 0.5)).toBeGreaterThanOrEqual(
      CASTLE_DESIGN.minTowerGap,
    );
    expect(validateCastleDesign(two!)).toEqual([]);
  });

  it('six Space presses fill a blank plot with a valid castle, then refuse a seventh', () => {
    let d: CastleDesign | null = blankCastleDesign();
    for (let i = 0; i < CASTLE_DESIGN.maxTowers; i++) {
      d = addCastleTower(d!, 0.5, 0.5, 'round', 2);
      expect(d).not.toBeNull();
    }
    expect(d!.towers).toHaveLength(CASTLE_DESIGN.maxTowers);
    expect(validateCastleDesign(d!)).toEqual([]);
    expect(addCastleTower(d!, 0.5, 0.5, 'round', 2)).toBeNull();
  });

  it('finds a free spot near the request, or null when the plot is full', () => {
    expect(findFreeTowerSpot(blankCastleDesign(), 0.5, 0.5)).toEqual({ x: 0.5, y: 0.5 });
    const one = addCastleTower(blankCastleDesign(), 0.5, 0.5, 'round', 2)!;
    const spot = findFreeTowerSpot(one, 0.5, 0.5)!;
    expect(spot).not.toEqual({ x: 0.5, y: 0.5 });
    expect(Math.hypot(spot.x - 0.5, spot.y - 0.5)).toBeGreaterThanOrEqual(CASTLE_DESIGN.minTowerGap);
    const full = fortCastleDesign(); // six towers: the limit
    expect(full.towers).toHaveLength(CASTLE_DESIGN.maxTowers);
    expect(findFreeTowerSpot(full, 0.5, 0.5)).toBeNull();
  });

  it('nudges a tower one step in each direction and clamps it to the plot', () => {
    const d = emptyCastleDesign(); // one tower in the middle
    expect(nudgeCastleTower(d, 0, 'left').towers[0].x).toBeCloseTo(0.5 - CASTLE_NUDGE_STEP);
    expect(nudgeCastleTower(d, 0, 'right').towers[0].x).toBeCloseTo(0.5 + CASTLE_NUDGE_STEP);
    expect(nudgeCastleTower(d, 0, 'up').towers[0].y).toBeCloseTo(0.5 - CASTLE_NUDGE_STEP);
    expect(nudgeCastleTower(d, 0, 'down').towers[0].y).toBeCloseTo(0.5 + CASTLE_NUDGE_STEP);
    const edge = { ...d, towers: [{ x: 0, y: 1, shape: 'round' as const, size: 2 as const }] };
    expect(nudgeCastleTower(edge, 0, 'left').towers[0].x).toBe(0);
    expect(nudgeCastleTower(edge, 0, 'down').towers[0].y).toBe(1);
    expect(nudgeCastleTower(d, 9, 'left')).toBe(d); // unknown tower: untouched
    expect(d.towers[0]).toEqual({ x: 0.5, y: 0.5, shape: 'round', size: 2 }); // input untouched
  });

  it('removes a tower, drops its walls, renumbers the rest, and moves the flag', () => {
    const keep = keepCastleDesign(); // five towers, walls round the square, flag on tower 1
    const gone = removeCastleTower(keep, 1);
    expect(gone.towers).toHaveLength(4);
    expect(gone.walls).toEqual([
      { a: 1, b: 3 },
      { a: 3, b: 2 },
    ]);
    expect(gone.flag).toBe(0);
    const flagged = removeCastleTower(keep, 0);
    expect(flagged.flag).toBeNull();
    expect(flagged.walls).toEqual([
      { a: 0, b: 1 },
      { a: 1, b: 3 },
      { a: 3, b: 2 },
      { a: 2, b: 0 },
    ]);
    expect(removeCastleTower(keep, 9)).toBe(keep); // unknown tower: untouched
    expect(keep.towers).toHaveLength(5); // input untouched
  });

  it('cycles the selection between towers and wraps at either end', () => {
    const keep = keepCastleDesign(); // five towers
    expect(cycleCastleTowerSelection(5, 0, 'next')).toBe(1);
    expect(cycleCastleTowerSelection(5, 4, 'next')).toBe(0); // wraps forward
    expect(cycleCastleTowerSelection(5, 0, 'prev')).toBe(4); // wraps back
    expect(cycleCastleTowerSelection(5, 2, 'prev')).toBe(1);
    expect(cycleCastleTowerSelection(1, 0, 'next')).toBe(0); // one tower: stays put
    expect(cycleCastleTowerSelection(1, 0, 'prev')).toBe(0);
    expect(cycleCastleTowerSelection(0, null, 'next')).toBeNull(); // no towers: nothing to select
    expect(cycleCastleTowerSelection(5, null, 'prev')).toBeNull();
    expect(cycleCastleTowerSelection(5, 9, 'next')).toBe(9); // unknown tower: untouched
    expect(keep.towers).toHaveLength(5); // input untouched
  });
});
