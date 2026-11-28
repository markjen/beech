// Pet Builder (docs/PET_BUILDER.md): what a customised pet looks like.
//
// One small versioned object per pet, stored as JSON text in the `appearance`
// column of beach_pets / pet_bag (migration 50). NOT in `variant`: that is a
// SMALLINT and already means something else.
//
// Every species has the same four slots — Body, Face, Detail, Palette —
// with three options in the first three slots and four palette families.
// The option lists are the compatibility system: any combination of them is
// valid by construction (same bounding box / waterline, shared anchors,
// palette triads), so there is no "this might clash" state.
//
// The server keeps a mirror of the option ids in
// server/src/petAppearance.ts (validation only, no colours); the test in
// server/test/stateMachines/petAppearance.test.ts keeps the two in step.

import type { PetSpecies } from './pets';

export type PetPaletteId = 'coral' | 'peach' | 'apricot' | 'dune';

export const PET_PALETTES: readonly PetPaletteId[] = ['coral', 'peach', 'apricot', 'dune'];

/** A pet's built look. `v` lets a future builder change the shape safely. */
export interface PetAppearance {
  v: 1;
  body: string;
  face: string;
  detail: string;
  palette: PetPaletteId;
}

export interface SpeciesAppearanceOptions {
  bodies: readonly string[];
  faces: readonly string[];
  details: readonly string[];
  /** human label per option id, for the builder rows */
  labels: Record<string, string>;
}

/**
 * The option table, per species (docs/PET_BUILDER.md, "Same four slots").
 * First option in each slot is the Classic (A) preset's choice; second is
 * the Peachy (C) preset's choice. Option ids are stable API: the server
 * validates against them, so rename an id only with a migration of old
 * appearances (sanitize falls back per-field, so a rename degrades to
 * Classic for that slot, never loses the pet).
 */
export const APPEARANCE_OPTIONS: Record<PetSpecies, SpeciesAppearanceOptions> = {
  octopus: {
    bodies: ['tall-dome', 'round-voxel', 'soft-round'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['curled-tuck', 'curled-tips', 'little-curls'],
    labels: {
      'tall-dome': 'Tall Dome',
      'round-voxel': 'Round Voxel',
      'soft-round': 'Soft Round',
      'classic-round': 'Classic Round',
      'lash-freckle': 'Lash + Freckle',
      'sleepy-happy': 'Sleepy Happy',
      'curled-tuck': 'Curled Tuck',
      'curled-tips': 'Curled Tips',
      'little-curls': 'Little Curls',
    },
  },
  crab: {
    bodies: ['classic-wide', 'chubby-round', 'tall-dome'],
    faces: ['tall-stalks', 'short-stalks', 'sleepy-happy'],
    details: ['chunky-wave', 'round-pincers', 'little-mitts'],
    labels: {
      'classic-wide': 'Classic Wide',
      'chubby-round': 'Chubby Round',
      'tall-dome': 'Tall Dome',
      'tall-stalks': 'Tall Stalks',
      'short-stalks': 'Short Stalks',
      'sleepy-happy': 'Sleepy Happy',
      'chunky-wave': 'Chunky Wave',
      'round-pincers': 'Round Pincers',
      'little-mitts': 'Little Mitts',
    },
  },
  sandpiper: {
    bodies: ['classic', 'chubby-round', 'sleek'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['folded-wings', 'tucked-wings', 'short-beak'],
    labels: {
      classic: 'Classic',
      'chubby-round': 'Chubby Round',
      sleek: 'Sleek',
      'classic-round': 'Classic Round',
      'lash-freckle': 'Lash + Freckle',
      'sleepy-happy': 'Sleepy Happy',
      'folded-wings': 'Folded Wings',
      'tucked-wings': 'Tucked Wings',
      'short-beak': 'Short Beak',
    },
  },
  seal: {
    bodies: ['classic', 'chubby-round', 'long-sleek'],
    faces: ['classic-round', 'whisker-full', 'sleepy-happy'],
    details: ['no-spots', 'light-spots', 'freckle-spots'],
    labels: {
      classic: 'Classic',
      'chubby-round': 'Chubby Round',
      'long-sleek': 'Long Sleek',
      'classic-round': 'Classic Round',
      'whisker-full': 'Whisker Full',
      'sleepy-happy': 'Sleepy Happy',
      'no-spots': 'No Spots',
      'light-spots': 'Light Spots',
      'freckle-spots': 'Freckle Spots',
    },
  },
  turtle: {
    bodies: ['classic-dome', 'high-dome', 'flat-dome'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['classic-scutes', 'big-scutes', 'plain-dome'],
    labels: {
      'classic-dome': 'Classic Dome',
      'high-dome': 'High Dome',
      'flat-dome': 'Flat Dome',
      'classic-round': 'Classic Round',
      'lash-freckle': 'Lash + Freckle',
      'sleepy-happy': 'Sleepy Happy',
      'classic-scutes': 'Classic Scutes',
      'big-scutes': 'Big Scutes',
      'plain-dome': 'Plain Dome',
    },
  },
  dolphin: {
    bodies: ['classic', 'chubby', 'sleek'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['classic-fin', 'tall-fin', 'round-fin'],
    labels: {
      classic: 'Classic',
      chubby: 'Chubby',
      sleek: 'Sleek',
      'classic-round': 'Classic Round',
      'lash-freckle': 'Lash + Freckle',
      'sleepy-happy': 'Sleepy Happy',
      'classic-fin': 'Classic Fin',
      'tall-fin': 'Tall Fin',
      'round-fin': 'Round Fin',
    },
  },
};

/** The Classic (A / Chubby Coral) preset: first option in each slot, Coral. */
export function classicAppearance(species: PetSpecies): PetAppearance {
  const o = APPEARANCE_OPTIONS[species];
  return { v: 1, body: o.bodies[0], face: o.faces[0], detail: o.details[0], palette: 'coral' };
}

/** The Peachy (C / Peachy Friend) preset: second option in each slot, Peach. */
export function peachyAppearance(species: PetSpecies): PetAppearance {
  const o = APPEARANCE_OPTIONS[species];
  return { v: 1, body: o.bodies[1], face: o.faces[1], detail: o.details[1], palette: 'peach' };
}

/** Every valid combination for a species: 3 bodies × 3 faces × 3 details × 4 palettes = 108. */
export function allAppearances(species: PetSpecies): PetAppearance[] {
  const o = APPEARANCE_OPTIONS[species];
  const out: PetAppearance[] = [];
  for (const body of o.bodies)
    for (const face of o.faces)
      for (const detail of o.details)
        for (const palette of PET_PALETTES) out.push({ v: 1, body, face, detail, palette });
  return out;
}

/**
 * Validate an untrusted appearance (from the wire, storage, or a builder
 * draft) against a species' option lists. Unknown fields fall back to the
 * Classic preset's value for that slot — never error the pet away. Returns
 * null only when the species itself is unknown.
 */
export function sanitizeAppearance(species: string, raw: unknown): PetAppearance | null {
  const o = (APPEARANCE_OPTIONS as Record<string, SpeciesAppearanceOptions | undefined>)[species];
  if (!o) return null;
  const classic = classicAppearance(species as PetSpecies);
  if (!raw || typeof raw !== 'object') return classic;
  const r = raw as Partial<PetAppearance>;
  const pick = (value: unknown, list: readonly string[], fallback: string): string =>
    typeof value === 'string' && list.includes(value) ? value : fallback;
  return {
    v: 1,
    body: pick(r.body, o.bodies, classic.body),
    face: pick(r.face, o.faces, classic.face),
    detail: pick(r.detail, o.details, classic.detail),
    palette: pick(r.palette, PET_PALETTES, classic.palette) as PetPaletteId,
  };
}

/** Parse stored JSON text (the `appearance` column); null/blank/garbage → Classic. */
export function parseAppearance(species: string, raw: string | null | undefined): PetAppearance | null {
  if (!raw) return sanitizeAppearance(species, null);
  try {
    return sanitizeAppearance(species, JSON.parse(raw) as unknown);
  } catch {
    return sanitizeAppearance(species, null);
  }
}

/** Stable cache key for a rendered mesh: species + appearance. */
export function appearanceKey(species: PetSpecies, appearance: PetAppearance | null | undefined): string {
  const a = appearance ?? classicAppearance(species);
  return `${species}:${a.body}|${a.face}|${a.detail}|${a.palette}`;
}

/** Two appearances that render the same mesh. */
export function sameAppearance(a: PetAppearance | null | undefined, b: PetAppearance | null | undefined, species: PetSpecies): boolean {
  return appearanceKey(species, a) === appearanceKey(species, b);
}
