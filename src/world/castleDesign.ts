// Sandcastle Builder (Dirt → Build a sandcastle): what a designed
// sandcastle is.
//
// One small versioned object, kept on the device (localStorage) so the
// player can stamp the same castle again — and, signed in, kept on the
// server under a name so it follows the player across devices
// (specs/tla/Sandcastles.tla, server/src/castleDesigns.ts). Stamping a
// castle is sand, saved by the existing beach save
// (docs/STATE_MACHINES.md, BeachEditing), so there is no TLA+ model for it;
// the named designs on the server are the modelled part.
//
// A design is a plot, 0..1 in both directions: towers (round or square,
// three sizes), walls joining two towers, a moat ring around the whole
// thing, and one flag on a tower. The stamp lays the plot out
// CASTLE_DESIGN.plotMeters wide on the beach (src/sim/beachSim.ts,
// moldCastleDesign). Size 2 is the round mold's tower (SANDCASTLE), without
// the spire the lone mold adds on top (src/sim/beachSim.ts, moldCastle).

import { CASTLE_DESIGN } from '../config';
import type { CastleShape } from '../sim/modes';

export type CastleTowerSize = 1 | 2 | 3;

/** one tower, placed on the plot (0..1, 0..1) */
export interface CastleTower {
  x: number;
  y: number;
  shape: CastleShape;
  size: CastleTowerSize;
}

/** a wall joining the towers at these indices */
export interface CastleWall {
  a: number;
  b: number;
}

/** A designed sandcastle. `v` lets a future builder change the shape safely. */
export interface CastleDesign {
  v: 1;
  towers: CastleTower[];
  walls: CastleWall[];
  moat: boolean;
  /** the tower carrying the flag, or null for no flag */
  flag: number | null;
}

const STORAGE_KEY = 'beech.castleDesign.v1';

// ------------------------------------------------------------------ geometry

/** a tower's radius on the beach, in metres */
export const towerRadiusM = (size: CastleTowerSize): number => CASTLE_DESIGN.towerRadius[size - 1];

/** a tower's height on the beach, in metres */
export const towerHeightM = (size: CastleTowerSize): number => CASTLE_DESIGN.towerHeight[size - 1];

/** a tower's centre in metres from the plot's centre (x alongshore, y cross-shore) */
export const towerCenterM = (t: CastleTower): { x: number; y: number } => ({
  x: (t.x - 0.5) * CASTLE_DESIGN.plotMeters,
  y: (t.y - 0.5) * CASTLE_DESIGN.plotMeters,
});

/** the moat ring's radius in metres from the plot's centre, or null without a moat */
export const moatRingRadiusM = (d: CastleDesign): number | null => {
  if (!d.moat || d.towers.length === 0) return null;
  let r = 0;
  for (const t of d.towers) {
    const c = towerCenterM(t);
    r = Math.max(r, Math.hypot(c.x, c.y) + towerRadiusM(t.size));
  }
  return r + CASTLE_DESIGN.moatGap;
};

/** the furthest any part of the design reaches from the plot's centre, in metres */
export const castleDesignRadiusM = (d: CastleDesign): number => {
  let r = 0;
  for (const t of d.towers) {
    const c = towerCenterM(t);
    r = Math.max(r, Math.hypot(c.x, c.y) + towerRadiusM(t.size));
  }
  const moat = moatRingRadiusM(d);
  if (moat !== null) r = Math.max(r, moat + CASTLE_DESIGN.moatWidth);
  return r;
};

// ------------------------------------------------------- keyboard editing
//
// The builder's plot is pointer-first, but a keyboard-only player must be
// able to build a castle too: Space adds a tower, the arrows nudge the
// selected one, Delete takes it away, [ and ] move the selection between
// towers. These are the pure halves of those keys — the builder
// (src/ui/castleBuilder.ts) owns focus and the canvas, these own the
// design. Each returns a new design; the input is untouched.

/** one arrow-key nudge, in plot units */
export const CASTLE_NUDGE_STEP = 0.02;

/** the nearest free spot for a tower near (x, y), or null when the plot holds no more towers */
export function findFreeTowerSpot(d: CastleDesign, x: number, y: number): { x: number; y: number } | null {
  if (d.towers.length >= CASTLE_DESIGN.maxTowers) return null;
  const clear = (px: number, py: number): boolean =>
    px >= 0 &&
    px <= 1 &&
    py >= 0 &&
    py <= 1 &&
    d.towers.every((t) => Math.hypot(t.x - px, t.y - py) >= CASTLE_DESIGN.minTowerGap);
  if (clear(x, y)) return { x, y };
  // spiral out from the requested point, a tower-gap at a time, until a
  // free spot shows up — so repeated Space presses keep adding towers
  // instead of all landing on the same taken middle
  for (let ring = 1; ring <= 8; ring++) {
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const px = x + Math.cos(a) * CASTLE_DESIGN.minTowerGap * ring;
      const py = y + Math.sin(a) * CASTLE_DESIGN.minTowerGap * ring;
      if (clear(px, py)) return { x: px, y: py };
    }
  }
  return null;
}

/** a design with a tower added near (x, y), or null when there is no room for one */
export function addCastleTower(
  d: CastleDesign,
  x: number,
  y: number,
  shape: CastleShape,
  size: CastleTowerSize,
): CastleDesign | null {
  const spot = findFreeTowerSpot(d, x, y);
  if (spot === null) return null;
  return { ...d, towers: [...d.towers, { ...spot, shape, size }] };
}

export type CastleNudgeDir = 'left' | 'right' | 'up' | 'down';

/** a design with tower `i` nudged one step in `dir`, clamped to the plot; an unknown tower leaves the design as it is */
export function nudgeCastleTower(d: CastleDesign, i: number, dir: CastleNudgeDir): CastleDesign {
  const t = d.towers[i];
  if (!t) return d;
  const step = CASTLE_NUDGE_STEP;
  const moved: CastleTower = {
    ...t,
    x: dir === 'left' ? Math.max(0, t.x - step) : dir === 'right' ? Math.min(1, t.x + step) : t.x,
    y: dir === 'up' ? Math.max(0, t.y - step) : dir === 'down' ? Math.min(1, t.y + step) : t.y,
  };
  return { ...d, towers: d.towers.map((tower, j) => (j === i ? moved : tower)) };
}

/** a design with tower `i` taken away — its walls go with it, the other walls renumber, and the flag moves with its tower; an unknown tower leaves the design as it is */
export function removeCastleTower(d: CastleDesign, i: number): CastleDesign {
  if (i < 0 || i >= d.towers.length) return d;
  const gone = i;
  return {
    ...d,
    towers: d.towers.filter((_, j) => j !== gone),
    walls: d.walls
      .filter((w) => w.a !== gone && w.b !== gone)
      .map((w) => ({ a: w.a > gone ? w.a - 1 : w.a, b: w.b > gone ? w.b - 1 : w.b })),
    flag: d.flag === gone ? null : d.flag !== null && d.flag > gone ? d.flag - 1 : d.flag,
  };
}

export type CastleCycleDir = 'prev' | 'next';

/** the tower selected after one `[` (prev) or `]` (next) press: steps round the plot and wraps at either end, so a keyboard-only player can reach the towers added first. No towers, no selection, or an unknown tower leaves the selection as it is */
export function cycleCastleTowerSelection(
  count: number,
  current: number | null,
  dir: CastleCycleDir,
): number | null {
  if (count <= 0 || current === null || current < 0 || current >= count) return current;
  return dir === 'next' ? (current + 1) % count : (current - 1 + count) % count;
}

// ------------------------------------------------------------------ validation

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const isSize = (v: unknown): v is CastleTowerSize => v === 1 || v === 2 || v === 3;

const isTower = (v: unknown): v is CastleTower => {
  if (!isRecord(v)) return false;
  return (
    typeof v.x === 'number' &&
    Number.isFinite(v.x) &&
    v.x >= 0 &&
    v.x <= 1 &&
    typeof v.y === 'number' &&
    Number.isFinite(v.y) &&
    v.y >= 0 &&
    v.y <= 1 &&
    (v.shape === 'round' || v.shape === 'square') &&
    isSize(v.size)
  );
};

/** every rule a design must hold, in the builder's words; empty means valid */
export function validateCastleDesign(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ['not a castle design'];
  if (raw.v !== 1) errors.push('unknown version');
  if (!Array.isArray(raw.towers)) {
    errors.push('no towers');
    return errors;
  }
  const towers = raw.towers;
  if (towers.length < 1) errors.push('add a tower');
  if (towers.length > CASTLE_DESIGN.maxTowers) errors.push(`at most ${CASTLE_DESIGN.maxTowers} towers`);
  towers.forEach((t, i) => {
    if (!isTower(t)) errors.push(`tower ${i + 1} is off the plot or misshapen`);
  });
  for (let i = 0; i < towers.length; i++) {
    for (let j = i + 1; j < towers.length; j++) {
      const a = towers[i] as CastleTower;
      const b = towers[j] as CastleTower;
      if (isTower(a) && isTower(b) && Math.hypot(a.x - b.x, a.y - b.y) < CASTLE_DESIGN.minTowerGap) {
        errors.push(`towers ${i + 1} and ${j + 1} sit on top of each other`);
      }
    }
  }
  if (!Array.isArray(raw.walls)) {
    errors.push('no walls');
  } else {
    const walls = raw.walls;
    if (walls.length > CASTLE_DESIGN.maxWalls) errors.push(`at most ${CASTLE_DESIGN.maxWalls} walls`);
    const seen = new Set<string>();
    walls.forEach((w, i) => {
      if (!isRecord(w) || !Number.isInteger(w.a) || !Number.isInteger(w.b)) {
        errors.push(`wall ${i + 1} joins no towers`);
        return;
      }
      const { a, b } = w as { a: number; b: number };
      if (a < 0 || a >= towers.length || b < 0 || b >= towers.length || a === b) {
        errors.push(`wall ${i + 1} joins no towers`);
        return;
      }
      const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
      if (seen.has(key)) errors.push(`wall ${i + 1} is built twice`);
      seen.add(key);
    });
  }
  if (typeof raw.moat !== 'boolean') errors.push('moat is neither on nor off');
  if (raw.flag !== null && (!Number.isInteger(raw.flag) || (raw.flag as number) < 0 || (raw.flag as number) >= towers.length)) {
    errors.push('the flag flies from no tower');
  }
  return errors;
}

export const isCastleDesign = (raw: unknown): raw is CastleDesign => validateCastleDesign(raw).length === 0;

/** a clean copy of a valid design, or null: never trusts extra or missing fields */
export function sanitizeCastleDesign(raw: unknown): CastleDesign | null {
  if (!isCastleDesign(raw)) return null;
  return {
    v: 1,
    towers: raw.towers.map((t) => ({ x: t.x, y: t.y, shape: t.shape, size: t.size })),
    walls: raw.walls.map((w) => ({ a: w.a, b: w.b })),
    moat: raw.moat,
    flag: raw.flag,
  };
}

/** parse a stored design (JSON text); null for anything unparseable or invalid */
export function parseCastleDesign(raw: string | null | undefined): CastleDesign | null {
  if (!raw) return null;
  try {
    return sanitizeCastleDesign(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function sameCastleDesign(a: CastleDesign | null | undefined, b: CastleDesign | null | undefined): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

// ------------------------------------------------------------------ presets

/** a fresh plot: one round tower in the middle, ready to grow */
export function emptyCastleDesign(): CastleDesign {
  return { v: 1, towers: [{ x: 0.5, y: 0.5, shape: 'round', size: 2 }], walls: [], moat: false, flag: null };
}

/** a blank plot: nothing on it yet — the builder's New. Not placeable until a tower is added. */
export function blankCastleDesign(): CastleDesign {
  return { v: 1, towers: [], walls: [], moat: false, flag: null };
}

/** a keep in the middle, four corner towers, walls round the square, a moat and a flag */
export function keepCastleDesign(): CastleDesign {
  return {
    v: 1,
    towers: [
      { x: 0.5, y: 0.5, shape: 'round', size: 3 },
      { x: 0.22, y: 0.22, shape: 'round', size: 1 },
      { x: 0.78, y: 0.22, shape: 'round', size: 1 },
      { x: 0.22, y: 0.78, shape: 'round', size: 1 },
      { x: 0.78, y: 0.78, shape: 'round', size: 1 },
    ],
    walls: [
      { a: 1, b: 2 },
      { a: 2, b: 4 },
      { a: 4, b: 3 },
      { a: 3, b: 1 },
    ],
    moat: true,
    flag: 0,
  };
}

/** two rows of square towers, walled along and across, a moat and a flag */
export function fortCastleDesign(): CastleDesign {
  return {
    v: 1,
    towers: [
      { x: 0.22, y: 0.3, shape: 'square', size: 2 },
      { x: 0.5, y: 0.3, shape: 'square', size: 2 },
      { x: 0.78, y: 0.3, shape: 'square', size: 2 },
      { x: 0.22, y: 0.7, shape: 'square', size: 2 },
      { x: 0.5, y: 0.7, shape: 'square', size: 2 },
      { x: 0.78, y: 0.7, shape: 'square', size: 2 },
    ],
    walls: [
      { a: 0, b: 1 },
      { a: 1, b: 2 },
      { a: 3, b: 4 },
      { a: 4, b: 5 },
      { a: 0, b: 3 },
      { a: 2, b: 5 },
    ],
    moat: true,
    flag: 1,
  };
}

export const CASTLE_PRESETS: { id: string; label: string; design: () => CastleDesign }[] = [
  { id: 'keep', label: 'Keep', design: keepCastleDesign },
  { id: 'fort', label: 'Fort', design: fortCastleDesign },
];

// ------------------------------------------------------------------ on this device

/** the design kept on this device, or null when there is none (or it is invalid) */
export function loadCastleDesign(): CastleDesign | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return parseCastleDesign(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/** keep a design on this device; a bad write (private mode, full storage) is silent */
export function saveCastleDesign(d: CastleDesign): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(d));
  } catch {
    // the design still works for this visit; it just won't be kept
  }
}
