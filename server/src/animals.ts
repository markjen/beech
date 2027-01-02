// Animal food, wild-feeding bond progress, and resident pets
// (docs/ANIMALS.md, Phases 2 & 3): the pure rules and constants.
// The database flows live behind BeechStore (plan §3, #330 wave 6):
// store/pgPets.ts (Postgres SQL verbatim from here) and
// store/firestorePets.ts; DTO shapes are in store/store.ts.

import { petSpec, PETS, type PetSpecies } from './petCatalog.js';
import { sanitizeAppearance, stringifyAppearance, type PetAppearance } from './petAppearance.js';
import type { PetMood } from './store/store.js';

export type { BagPetDto, BondDto, PetDto, PetFeederDto, PetMood } from './store/store.js';

export const TREAT_ITEM_ID = 'crab-treat';
export const PET_CRAB_ITEM_ID = 'pet-crab';
/** Chance to receive a bonus free beach snack alongside a digging find. */
export const FREE_TREAT_CHANCE = 0.25;
/** How many times feeding wild crabs on a beach unlocks befriending one (each species: its `feeds`, a quarter of its price). */
export const BEFRIEND_FEED_THRESHOLD = PETS[0].feeds;
/** Snacks it takes to befriend a wild one of this species (docs/PETS.md: a quarter of its shop price). */
export const befriendThreshold = (species: string): number => petSpec(species)?.feeds ?? BEFRIEND_FEED_THRESHOLD;
/** A known species, or undefined (default: crab). */
export function speciesOf(raw: unknown): PetSpecies | undefined {
  if (raw === undefined || raw === null || raw === '') return 'crab';
  return petSpec(raw)?.species;
}
export const PET_NAME_MAX = 24;
/** How long a tossed snack stays on the sand (matches the client's ANIMALS.foodDuration). */
export const SNACK_OUT_MS = 900 * 1000;

const HOUR_MS = 3600 * 1000;

/**
 * Cozy mood computed purely from elapsed time since `lastFedAt` (no cron jobs).
 * Pets never die or permanently leave — after 48h they simply tuck into a sand
 * burrow and snooze until fed.
 */
export function petMood(lastFedAt: number, now: number): PetMood {
  const age = Math.max(0, now - lastFedAt);
  if (age < 12 * HOUR_MS) return 'happy';
  if (age < 24 * HOUR_MS) return 'peckish';
  if (age < 48 * HOUR_MS) return 'hungry';
  return 'sleepy';
}

/**
 * Canonical stored form of an appearance: validated JSON, or NULL for
 * Classic (null input stays null, so existing pets keep a NULL column and
 * read back as Classic via parseAppearance).
 */
export function appearanceText(species: string, appearance: PetAppearance | null | undefined): string | null {
  if (appearance === null || appearance === undefined) return null;
  const clean = sanitizeAppearance(species, appearance);
  if (!clean) return null;
  return stringifyAppearance(clean);
}

export function cleanPetName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, PET_NAME_MAX);
}

/** Start of the current UTC day in milliseconds. */
export function utcDayStart(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Half the slab (32 m) less a margin: a pet's spot stays on its beach. */
const HOME_LIMIT = 14.5;

export function cleanHome(raw: unknown): { x: number; z: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { x, z } = raw as { x?: unknown; z?: unknown };
  if (typeof x !== 'number' || typeof z !== 'number' || !Number.isFinite(x) || !Number.isFinite(z)) return null;
  const c = (v: number) => Math.max(-HOME_LIMIT, Math.min(HOME_LIMIT, v));
  return { x: Math.round(c(x) * 100) / 100, z: Math.round(c(z) * 100) / 100 };
}
