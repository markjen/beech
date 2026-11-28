// Pet Builder (docs/PET_BUILDER.md): server-side mirror of the option
// lists in src/world/petAppearance.ts — validation only, no colours.
//
// The two tables MUST stay in step: server/test/stateMachines/
// petAppearance.test.ts imports both and compares them. If you add, remove
// or rename an option id, change both files in the same commit.
//
// Storage: appearance is versioned JSON text in the nullable `appearance`
// column of beach_pets / pet_bag (migration 50). It is NOT stored in
// `variant` (SMALLINT, already means something else).

import type { PetSpecies } from './petCatalog.js';

export type PetPaletteId = 'coral' | 'peach' | 'apricot' | 'dune';

export const PET_PALETTES: readonly PetPaletteId[] = ['coral', 'peach', 'apricot', 'dune'];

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
}

export const APPEARANCE_OPTIONS: Record<PetSpecies, SpeciesAppearanceOptions> = {
  octopus: {
    bodies: ['tall-dome', 'round-voxel', 'soft-round'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['curled-tuck', 'curled-tips', 'little-curls'],
  },
  crab: {
    bodies: ['classic-wide', 'chubby-round', 'tall-dome'],
    faces: ['tall-stalks', 'short-stalks', 'sleepy-happy'],
    details: ['chunky-wave', 'round-pincers', 'little-mitts'],
  },
  sandpiper: {
    bodies: ['classic', 'chubby-round', 'sleek'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['folded-wings', 'tucked-wings', 'short-beak'],
  },
  seal: {
    bodies: ['classic', 'chubby-round', 'long-sleek'],
    faces: ['classic-round', 'whisker-full', 'sleepy-happy'],
    details: ['no-spots', 'light-spots', 'freckle-spots'],
  },
  turtle: {
    bodies: ['classic-dome', 'high-dome', 'flat-dome'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['classic-scutes', 'big-scutes', 'plain-dome'],
  },
  dolphin: {
    bodies: ['classic', 'chubby', 'sleek'],
    faces: ['classic-round', 'lash-freckle', 'sleepy-happy'],
    details: ['classic-fin', 'tall-fin', 'round-fin'],
  },
};

/** The Classic (A / Chubby Coral) preset: first option in each slot, Coral. */
export function classicAppearance(species: PetSpecies): PetAppearance {
  const o = APPEARANCE_OPTIONS[species];
  return { v: 1, body: o.bodies[0], face: o.faces[0], detail: o.details[0], palette: 'coral' };
}

/**
 * Validate an untrusted appearance against a species' option lists.
 * Unknown fields fall back to the Classic preset's value for that slot —
 * never error the pet away. Returns null only when the species itself is
 * unknown.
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

/** Canonical JSON text for storage. */
export function stringifyAppearance(appearance: PetAppearance): string {
  return JSON.stringify(appearance);
}
