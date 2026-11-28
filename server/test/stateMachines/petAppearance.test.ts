// Pet Builder appearance (docs/PET_BUILDER.md): the server option mirror
// stays in step with the client table, the appearance column (migration 50)
// round-trips through adopt / stow / place, and PATCH /pet/appearance
// validates per-field with a Classic fallback.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APPEARANCE_OPTIONS as SERVER_OPTIONS,
  classicAppearance as serverClassic,
  parseAppearance as serverParse,
  sanitizeAppearance as serverSanitize,
} from '../../src/petAppearance.js';
import { APPEARANCE_OPTIONS as CLIENT_OPTIONS, PET_PALETTES } from '../../../src/world/petAppearance';
import { PETS } from '../../src/petCatalog.js';
import { startServer, type Server } from './harness.js';

describe('server option mirror matches the client table', () => {
  it('has the same species, bodies, faces and details — change both files together', () => {
    expect(Object.keys(SERVER_OPTIONS).sort()).toEqual(Object.keys(CLIENT_OPTIONS).sort());
    for (const species of PETS.map((p) => p.species)) {
      expect(SERVER_OPTIONS[species], species).toEqual({
        bodies: [...CLIENT_OPTIONS[species].bodies],
        faces: [...CLIENT_OPTIONS[species].faces],
        details: [...CLIENT_OPTIONS[species].details],
      });
    }
    expect([...PET_PALETTES]).toEqual(['coral', 'peach', 'apricot', 'dune']);
  });

  it('sanitizes the same way: unknown values fall back per-field to Classic', () => {
    expect(serverSanitize('octopus', { v: 1, body: 'lavender-blob', face: 'classic-round', detail: 'nope', palette: 'purple' })).toEqual(
      serverClassic('octopus'),
    );
    expect(serverSanitize('octopus', null)).toEqual(serverClassic('octopus'));
    expect(serverSanitize('kraken', {})).toBeNull();
    expect(serverParse('crab', '{"v":1,"body":"tall-dome","face":"short-stalks","detail":"little-mitts","palette":"dune"}')).toEqual({
      v: 1,
      body: 'tall-dome',
      face: 'short-stalks',
      detail: 'little-mitts',
      palette: 'dune',
    });
    expect(serverParse('crab', '{broken')).toEqual(serverClassic('crab'));
  });
});

let s: Server;
beforeAll(async () => {
  s = await startServer();
  // booting the test server (full migrations) is slow under parallel load
}, 60000);
afterAll(() => s.close());

interface Owner {
  token: string;
  id: string;
  beaches: [string, string];
  edit: string;
}

let n = 0;
async function owner(): Promise<Owner> {
  n++;
  const u = await s.signIn(`Keeper ${n}`);
  await s.grant(u.token, 'beach');
  const edit = await s.claim(u.token);
  const r = await s.post('/beaches/mine', u.token, { name: 'Second' }, { 'X-Edit-Token': edit });
  expect(r.status).toBe(200);
  const second = ((await r.json()) as { beach: { id: string } }).beach.id;
  return { ...u, beaches: [u.id, second], edit };
}

const patch = (o: Owner, data: unknown) =>
  s.req('/pet/appearance', { method: 'PATCH', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }, o.token);
const adoptShop = (o: Owner, beachId: string, species: string, appearance?: unknown) =>
  s.post('/pet/adopt', o.token, { beachId, mode: 'shop', species, name: 'Pip', ...(appearance ? { appearance } : {}) });
const stow = (o: Owner, beachId: string) => s.post('/pet/stow', o.token, { beachId });
const place = (o: Owner, beachId: string, petId: number) => s.post('/pet/place', o.token, { beachId, petId });
const getPet = async (o: Owner, beachId: string) => ((await (await s.req(`/pet?beach=${beachId}`, {}, o.token)).json()) as { pet: { appearance: unknown } }).pet;

const PEACHY_OCTOPUS = { v: 1, body: 'round-voxel', face: 'lash-freckle', detail: 'curled-tips', palette: 'peach' };

describe('PATCH /pet/appearance', () => {
  it('adopts with an appearance, customises the placed pet, and the look survives stow → place', async () => {
    const o = await owner();
    await s.grant(o.token, 'pet-octopus');
    const adopted = await adoptShop(o, o.beaches[0], 'octopus', PEACHY_OCTOPUS);
    expect(adopted.status).toBe(200);
    expect(((await adopted.json()) as { pet: { appearance: unknown } }).pet.appearance).toEqual(PEACHY_OCTOPUS);

    // customise the placed pet: Apricot + Soft Round, other slots kept
    const changed = await patch(o, {
      beachId: o.beaches[0],
      appearance: { v: 1, body: 'soft-round', face: 'sleepy-happy', detail: 'little-curls', palette: 'apricot' },
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { pet: { appearance: unknown } }).pet.appearance).toEqual({
      v: 1,
      body: 'soft-round',
      face: 'sleepy-happy',
      detail: 'little-curls',
      palette: 'apricot',
    });
    // the owner read sees the same look (the beach pet snapshot visitors get)
    expect((await getPet(o, o.beaches[0])).appearance).toEqual({
      v: 1,
      body: 'soft-round',
      face: 'sleepy-happy',
      detail: 'little-curls',
      palette: 'apricot',
    });

    // stow → bag → place on the other beach: the look travels with the pet
    const stowed = (await (await stow(o, o.beaches[0])).json()) as { pet: { id: number; appearance: unknown } };
    expect(stowed.pet.appearance).toEqual({ v: 1, body: 'soft-round', face: 'sleepy-happy', detail: 'little-curls', palette: 'apricot' });
    const placed = await place(o, o.beaches[1], stowed.pet.id);
    expect(placed.status).toBe(200);
    expect(((await placed.json()) as { pet: { appearance: unknown } }).pet.appearance).toEqual({
      v: 1,
      body: 'soft-round',
      face: 'sleepy-happy',
      detail: 'little-curls',
      palette: 'apricot',
    });
  });

  it('customises a bagged pet by petId, and the look is there when placed', async () => {
    const o = await owner();
    await s.grant(o.token, 'pet-crab');
    expect((await adoptShop(o, o.beaches[0], 'crab')).status).toBe(200);
    const stowed = (await (await stow(o, o.beaches[0])).json()) as { pet: { id: number; appearance: unknown } };
    // a pet adopted with no appearance reads back as Classic
    expect(stowed.pet.appearance).toEqual({ v: 1, body: 'classic-wide', face: 'tall-stalks', detail: 'chunky-wave', palette: 'coral' });

    const changed = await patch(o, {
      petId: stowed.pet.id,
      appearance: { v: 1, body: 'tall-dome', face: 'short-stalks', detail: 'little-mitts', palette: 'dune' },
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { pet: { appearance: unknown } }).pet.appearance).toEqual({
      v: 1,
      body: 'tall-dome',
      face: 'short-stalks',
      detail: 'little-mitts',
      palette: 'dune',
    });
    const placed = await place(o, o.beaches[1], stowed.pet.id);
    expect(((await placed.json()) as { pet: { appearance: unknown } }).pet.appearance).toEqual({
      v: 1,
      body: 'tall-dome',
      face: 'short-stalks',
      detail: 'little-mitts',
      palette: 'dune',
    });
  });

  it('renames a bagged pet by petId (Pet Builder name field), and refuses another player’s', async () => {
    const rename = (o: Owner, data: unknown) =>
      s.req('/pet', { method: 'PATCH', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }, o.token);
    const o = await owner();
    await s.grant(o.token, 'pet-crab');
    expect((await adoptShop(o, o.beaches[0], 'crab')).status).toBe(200);
    const stowed = (await (await stow(o, o.beaches[0])).json()) as { pet: { id: number; name: string } };
    expect(stowed.pet.name).toBe('Pip');
    const renamed = await rename(o, { petId: stowed.pet.id, name: '  Barnaby   Jones  ' });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { pet: { name: string } }).pet.name).toBe('Barnaby Jones');
    expect((await rename(o, { petId: 123456, name: 'Nope' })).status).toBe(404);

    const other = await owner();
    expect((await rename(other, { petId: stowed.pet.id, name: 'Theft' })).status).toBe(404);
    const bag = (await (await s.req('/pet/bag', {}, o.token)).json()) as { pets: { id: number; name: string }[] };
    expect(bag.pets.find((p) => p.id === stowed.pet.id)?.name).toBe('Barnaby Jones');
  });

  it('falls back per-field to Classic for unknown values instead of erroring the pet away', async () => {
    const o = await owner();
    await s.grant(o.token, 'pet-octopus');
    expect((await adoptShop(o, o.beaches[0], 'octopus')).status).toBe(200);
    const changed = await patch(o, {
      beachId: o.beaches[0],
      appearance: { v: 1, body: 'lavender-blob', face: 'classic-round', detail: 'curled-tuck', palette: 'purple' },
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { pet: { appearance: unknown } }).pet.appearance).toEqual({
      v: 1,
      body: 'tall-dome',
      face: 'classic-round',
      detail: 'curled-tuck',
      palette: 'coral',
    });
    // the raw column holds the validated JSON, not the junk that was sent
    const rows = await s.db.query<{ appearance: string | null }>('SELECT appearance FROM beach_pets WHERE beach_id = $1', [o.beaches[0]]);
    expect(JSON.parse(rows[0].appearance ?? '')).toEqual({ v: 1, body: 'tall-dome', face: 'classic-round', detail: 'curled-tuck', palette: 'coral' });
  });

  it('404s with no pet, and refuses another player’s bag pet', async () => {
    const o = await owner();
    expect((await patch(o, { beachId: o.beaches[0], appearance: PEACHY_OCTOPUS })).status).toBe(404);
    expect((await patch(o, { petId: 123456, appearance: PEACHY_OCTOPUS })).status).toBe(404);
    expect((await patch(o, { beachId: o.beaches[0] })).status).toBe(400);

    const other = await owner();
    await s.grant(other.token, 'pet-crab');
    expect((await adoptShop(other, other.beaches[0], 'crab')).status).toBe(200);
    const stowed = (await (await stow(other, other.beaches[0])).json()) as { pet: { id: number } };
    expect((await patch(o, { petId: stowed.pet.id, appearance: PEACHY_OCTOPUS })).status).toBe(404);
  });
});
