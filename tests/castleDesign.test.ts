import { describe, expect, it } from 'vitest';
import {
  CASTLE_PRESETS,
  emptyCastleDesign,
  fortCastleDesign,
  isCastleDesign,
  keepCastleDesign,
  moatRingRadiusM,
  parseCastleDesign,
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
