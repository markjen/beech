// Pet Builder appearance model (docs/PET_BUILDER.md): option tables,
// presets, validation fallbacks, and the 108-combination count.
import { describe, expect, it } from 'vitest';

import { PETS } from '../src/world/pets';
import {
  allAppearances,
  APPEARANCE_OPTIONS,
  appearanceKey,
  classicAppearance,
  parseAppearance,
  peachyAppearance,
  PET_PALETTES,
  sameAppearance,
  sanitizeAppearance,
} from '../src/world/petAppearance';

describe('pet appearance option tables', () => {
  it('covers all six species with 3 bodies × 3 faces × 3 details', () => {
    expect(Object.keys(APPEARANCE_OPTIONS).sort()).toEqual(PETS.map((p) => p.species).sort());
    for (const species of PETS.map((p) => p.species)) {
      const o = APPEARANCE_OPTIONS[species];
      expect(o.bodies, species).toHaveLength(3);
      expect(o.faces, species).toHaveLength(3);
      expect(o.details, species).toHaveLength(3);
      // option ids are unique within a species and every one has a label
      const all = [...o.bodies, ...o.faces, ...o.details];
      expect(new Set(all).size, species).toBe(all.length);
      for (const id of all) expect(o.labels[id], `${species}:${id}`).toBeTruthy();
    }
  });

  it('has exactly the four warm palette families — no lavender', () => {
    expect([...PET_PALETTES]).toEqual(['coral', 'peach', 'apricot', 'dune']);
    expect(PET_PALETTES).not.toContain('lavender');
  });

  it('enumerates 108 combinations per species', () => {
    for (const species of PETS.map((p) => p.species)) {
      const all = allAppearances(species);
      expect(all, species).toHaveLength(108);
      expect(new Set(all.map((a) => appearanceKey(species, a))).size, species).toBe(108);
    }
  });

  it('Classic is A (first options, Coral) and Peachy is C (second options, Peach)', () => {
    const classic = classicAppearance('octopus');
    expect(classic).toEqual({ v: 1, body: 'tall-dome', face: 'classic-round', detail: 'curled-tuck', palette: 'coral' });
    const peachy = peachyAppearance('octopus');
    expect(peachy).toEqual({ v: 1, body: 'round-voxel', face: 'lash-freckle', detail: 'curled-tips', palette: 'peach' });
    // every species' presets are valid options
    for (const species of PETS.map((p) => p.species)) {
      const o = APPEARANCE_OPTIONS[species];
      const c = classicAppearance(species);
      const p = peachyAppearance(species);
      expect(o.bodies).toContain(c.body);
      expect(o.faces).toContain(c.face);
      expect(o.details).toContain(c.detail);
      expect(o.bodies).toContain(p.body);
      expect(o.faces).toContain(p.face);
      expect(o.details).toContain(p.detail);
      expect(c.palette).toBe('coral');
      expect(p.palette).toBe('peach');
    }
  });
});

describe('sanitizeAppearance', () => {
  it('passes a valid appearance through unchanged', () => {
    const raw = { v: 1, body: 'soft-round', face: 'sleepy-happy', detail: 'little-curls', palette: 'apricot' };
    expect(sanitizeAppearance('octopus', raw)).toEqual(raw);
  });

  it('falls back per-field to Classic for unknown values, never losing the pet', () => {
    expect(
      sanitizeAppearance('octopus', { v: 1, body: 'lavender-blob', face: 'classic-round', detail: 'nope', palette: 'purple' }),
    ).toEqual({ v: 1, body: 'tall-dome', face: 'classic-round', detail: 'curled-tuck', palette: 'coral' });
    // unknown version / extra fields are dropped, known fields kept
    expect(sanitizeAppearance('crab', { v: 99, body: 'tall-dome', face: 'tall-stalks', detail: 'chunky-wave', palette: 'dune', hat: 'top' })).toEqual({
      v: 1,
      body: 'tall-dome',
      face: 'tall-stalks',
      detail: 'chunky-wave',
      palette: 'dune',
    });
  });

  it('returns Classic for null / missing / non-object input, null for an unknown species', () => {
    expect(sanitizeAppearance('octopus', null)).toEqual(classicAppearance('octopus'));
    expect(sanitizeAppearance('octopus', undefined)).toEqual(classicAppearance('octopus'));
    expect(sanitizeAppearance('octopus', 'tall-dome')).toEqual(classicAppearance('octopus'));
    expect(sanitizeAppearance('kraken', { v: 1 })).toBeNull();
  });

  it('parses stored JSON text, and garbage degrades to Classic', () => {
    expect(parseAppearance('octopus', '{"v":1,"body":"soft-round","face":"sleepy-happy","detail":"little-curls","palette":"apricot"}')).toEqual({
      v: 1,
      body: 'soft-round',
      face: 'sleepy-happy',
      detail: 'little-curls',
      palette: 'apricot',
    });
    expect(parseAppearance('octopus', null)).toEqual(classicAppearance('octopus'));
    expect(parseAppearance('octopus', '')).toEqual(classicAppearance('octopus'));
    expect(parseAppearance('octopus', '{not json')).toEqual(classicAppearance('octopus'));
  });

  it('appearanceKey is stable and sameAppearance treats null as Classic', () => {
    const a = classicAppearance('seal');
    expect(appearanceKey('seal', a)).toBe(appearanceKey('seal', null));
    expect(appearanceKey('seal', a)).toBe(appearanceKey('seal', undefined));
    expect(sameAppearance(null, a, 'seal')).toBe(true);
    expect(sameAppearance(a, peachyAppearance('seal'), 'seal')).toBe(false);
    expect(appearanceKey('seal', a)).not.toBe(appearanceKey('turtle', a));
  });
});
