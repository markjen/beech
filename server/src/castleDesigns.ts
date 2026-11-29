// Named sandcastle designs kept on the server, so a designed castle
// follows the player across devices (specs/tla/Sandcastles.tla).
//
// A design is the v1 builder shape (src/world/castleDesign.ts): towers,
// walls, a moat and a flag, stored as versioned JSON in castle_designs
// (migration 53). The server validates it itself, never trusting the
// client: the bounds below mirror CASTLE_DESIGN in src/config.ts
// (maxTowers 6, maxWalls 8, minTowerGap 0.06) and the rules in
// validateCastleDesign — if either side changes, change both.

/** named designs one player may keep */
export const CASTLE_DESIGNS_MAX = 20;
/** a design's name, like a checkpoint's */
export const CASTLE_DESIGN_NAME_MAX = 40;

const MAX_TOWERS = 6;
const MAX_WALLS = 8;
const MIN_TOWER_GAP = 0.06;

export interface CastleDesignRow {
  id: string;
  name: string;
  /** the validated design, as stored JSON */
  design: string;
  created_at: number;
  updated_at: number;
}

export const castleDesignJson = (r: CastleDesignRow) => ({
  id: r.id,
  name: r.name,
  design: JSON.parse(r.design) as unknown,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

/** a design's name, trimmed to the limit; null when there is none to save under */
export function castleDesignName(raw: unknown): string | null {
  const name = String(raw ?? '').trim().slice(0, CASTLE_DESIGN_NAME_MAX);
  return name ? name : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * A clean copy of a valid design, as canonical JSON, or null: never trusts
 * extra or missing fields. The rules are validateCastleDesign's
 * (src/world/castleDesign.ts), in the server's words.
 */
export function sanitizeCastleDesign(raw: unknown): string | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (!Array.isArray(raw.towers)) return null;
  const towers = raw.towers;
  if (towers.length < 1 || towers.length > MAX_TOWERS) return null;
  for (const t of towers) {
    if (!isRecord(t)) return null;
    if (typeof t.x !== 'number' || !Number.isFinite(t.x) || t.x < 0 || t.x > 1) return null;
    if (typeof t.y !== 'number' || !Number.isFinite(t.y) || t.y < 0 || t.y > 1) return null;
    if (t.shape !== 'round' && t.shape !== 'square') return null;
    if (t.size !== 1 && t.size !== 2 && t.size !== 3) return null;
  }
  for (let i = 0; i < towers.length; i++) {
    for (let j = i + 1; j < towers.length; j++) {
      const a = towers[i] as { x: number; y: number };
      const b = towers[j] as { x: number; y: number };
      if (Math.hypot(a.x - b.x, a.y - b.y) < MIN_TOWER_GAP) return null;
    }
  }
  if (!Array.isArray(raw.walls)) return null;
  const walls = raw.walls;
  if (walls.length > MAX_WALLS) return null;
  const seen = new Set<string>();
  for (const w of walls) {
    if (!isRecord(w) || !Number.isInteger(w.a) || !Number.isInteger(w.b)) return null;
    const a = w.a as number;
    const b = w.b as number;
    if (a < 0 || a >= towers.length || b < 0 || b >= towers.length || a === b) return null;
    const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
    if (seen.has(key)) return null;
    seen.add(key);
  }
  if (typeof raw.moat !== 'boolean') return null;
  if (raw.flag !== null && (!Number.isInteger(raw.flag) || (raw.flag as number) < 0 || (raw.flag as number) >= towers.length)) return null;
  return JSON.stringify({
    v: 1,
    towers: towers.map((t) => {
      const r = t as { x: number; y: number; shape: string; size: number };
      return { x: r.x, y: r.y, shape: r.shape, size: r.size };
    }),
    walls: walls.map((w) => {
      const r = w as { a: number; b: number };
      return { a: r.a, b: r.b };
    }),
    moat: raw.moat,
    flag: raw.flag,
  });
}
