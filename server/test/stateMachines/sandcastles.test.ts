// Sandcastle designs, against specs/tla/Sandcastles.tla (docs/STATE_MACHINES.md).
// Fast: the real server in-process, no rendering.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CASTLE_DESIGNS_MAX } from '../../src/castleDesigns.js';
import { SandcastlesModel } from './sandcastlesModel.js';
import { rng, startServer, type Server } from './harness.js';

/** one round tower in the middle: the builder's fresh plot */
const DESIGN = { v: 1, towers: [{ x: 0.5, y: 0.5, shape: 'round', size: 2 }], walls: [], moat: false, flag: null };
/** two square towers, walled, moated, flagged — a different design whole */
const DESIGN2 = {
  v: 1,
  towers: [
    { x: 0.3, y: 0.3, shape: 'square', size: 1 },
    { x: 0.7, y: 0.7, shape: 'round', size: 3 },
  ],
  walls: [{ a: 0, b: 1 }],
  moat: true,
  flag: 0,
};

let s: Server;
beforeAll(async () => {
  s = await startServer();
});
afterAll(() => s.close());

let n = 0;
async function player() {
  n++;
  return s.signIn(`Keeper ${n}`);
}
type Who = Awaited<ReturnType<typeof player>>;
const save = (w: Who, name: string, design: unknown = DESIGN) => s.post('/castle-designs', w.token, { name, design });
const list = (w: Who) => s.req('/castle-designs', {}, w.token);
const stored = async (w: Who) => {
  const rows = await s.db.query<{ name: string; design: string }>('SELECT name, design FROM castle_designs WHERE owner_id = $1', [w.id]);
  return new Map(rows.map((r) => [r.name, JSON.parse(r.design) as unknown]));
};
/** `first` paused before its write (the transaction it is in), `second` in the gap */
async function interleave(first: () => Promise<Response>, second: () => Promise<Response>) {
  const g = s.gate.pauseBefore(/INSERT INTO castle_designs/, { orTransaction: true });
  const a = first();
  await g.reached;
  const b = await second();
  g.release();
  return [(await a).status, b.status];
}

describe('castle designs: transitions', () => {
  it('save, list, load, overwrite and delete: a design follows its owner', async () => {
    const w = await player();
    const made = await save(w, 'keep');
    expect(made.status).toBe(201);
    const body = (await made.json()) as { design: { id: string; name: string; design: unknown }; created: boolean };
    expect(body.created).toBe(true);
    expect(body.design.name).toBe('keep');
    expect(body.design.design).toEqual(DESIGN);
    const id = body.design.id;

    const listed = (await (await list(w)).json()) as { limit: number; designs: { id: string; name: string }[] };
    expect(listed.limit).toBe(CASTLE_DESIGNS_MAX);
    expect(listed.designs.map((d) => d.name)).toEqual(['keep']);

    const got = await s.req(`/castle-designs/${id}`, {}, w.token);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { design: { design: unknown } }).design.design).toEqual(DESIGN);

    // saving the same name overwrites it: 200, and the stored design is the
    // new one whole, never a mix of the two
    const over = await save(w, 'keep', DESIGN2);
    expect(over.status).toBe(200);
    expect(((await over.json()) as { created: boolean }).created).toBe(false);
    expect(await stored(w)).toEqual(new Map([['keep', DESIGN2]]));

    expect((await s.req(`/castle-designs/${id}`, { method: 'DELETE' }, w.token)).status).toBe(204);
    expect((await stored(w)).size).toBe(0);
    expect((await s.req(`/castle-designs/${id}`, {}, w.token)).status).toBe(404);
  });

  it('refusals: no name, and designs that break the builder rules', async () => {
    const w = await player();
    expect((await save(w, '')).status).toBe(400);
    expect((await save(w, '   ')).status).toBe(400);
    const bad: unknown[] = [
      { ...DESIGN, v: 2 },
      { ...DESIGN, towers: [] },
      { ...DESIGN, towers: [{ x: 1.5, y: 0.5, shape: 'round', size: 2 }] },
      { ...DESIGN, towers: [{ x: 0.5, y: 0.5, shape: 'triangle', size: 2 }] },
      { ...DESIGN, towers: [{ x: 0.5, y: 0.5, shape: 'round', size: 4 }] },
      { ...DESIGN, walls: [{ a: 0, b: 5 }] },
      { ...DESIGN, moat: 'yes' },
      { ...DESIGN, flag: 3 },
      'keep',
      null,
    ];
    for (const design of bad) expect((await save(w, 'keep', design)).status, JSON.stringify(design)).toBe(400);
    expect((await stored(w)).size).toBe(0);
  });

  it('a name longer than the limit is kept under its first 40 characters', async () => {
    const w = await player();
    const long = 'a'.repeat(41);
    expect((await save(w, long)).status).toBe(201);
    expect([...(await stored(w)).keys()]).toEqual(['a'.repeat(40)]);
  });

  it('the limit: a 21st new name is refused, an overwrite is not, a delete frees a slot', async () => {
    const w = await player();
    for (let i = 0; i < CASTLE_DESIGNS_MAX; i++) expect((await save(w, `d${i}`)).status).toBe(201);
    expect((await save(w, 'one-too-many')).status).toBe(409);
    expect((await stored(w)).size).toBe(CASTLE_DESIGNS_MAX);
    // overwriting a kept name needs no room
    expect((await save(w, 'd0', DESIGN2)).status).toBe(200);
    expect((await stored(w)).size).toBe(CASTLE_DESIGNS_MAX);
    // deleting one frees its slot
    const id = ((await (await list(w)).json()) as { designs: { id: string; name: string }[] }).designs.find((d) => d.name === 'd1')!.id;
    expect((await s.req(`/castle-designs/${id}`, { method: 'DELETE' }, w.token)).status).toBe(204);
    expect((await save(w, 'one-too-many')).status).toBe(201);
  });

  it('another player cannot load or delete your design', async () => {
    const a = await player();
    const b = await player();
    const made = await save(a, 'keep');
    const id = ((await made.json()) as { design: { id: string } }).design.id;
    expect((await s.req(`/castle-designs/${id}`, {}, b.token)).status).toBe(404);
    expect((await s.req(`/castle-designs/${id}`, { method: 'DELETE' }, b.token)).status).toBe(404);
    expect((await s.req(`/castle-designs/${id}`, {}, a.token)).status).toBe(200);
    expect((await s.req('/castle-designs/not-a-uuid', {}, b.token)).status).toBe(404);
    expect((await s.req(`/castle-designs/${'-'.repeat(36)}`, {}, b.token)).status).toBe(404);
  });

  it('SaveCheck: two devices saving different new names with one slot free keep one (the Sandcastles.cfg NamedWithinLimit trace)', async () => {
    const w = await player();
    for (let i = 0; i < CASTLE_DESIGNS_MAX - 1; i++) expect((await save(w, `d${i}`)).status).toBe(201);
    expect(await interleave(() => save(w, 'first'), () => save(w, 'second'))).toEqual([409, 201]);
    expect((await stored(w)).size).toBe(CASTLE_DESIGNS_MAX);
  });

  it('two devices saving the same name at once leave one whole design behind', async () => {
    const w = await player();
    const [a, b] = await Promise.all([save(w, 'keep', DESIGN), save(w, 'keep', DESIGN2)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const kept = (await stored(w)).get('keep');
    // one of the two, whole: the upsert writes the entire validated design
    // in one statement, so the two saves can't mix
    expect([DESIGN, DESIGN2].some((d) => JSON.stringify(kept) === JSON.stringify(d))).toBe(true);
  });
});

describe('castle designs: random walks, server vs model', () => {
  for (const seed of [91, 92, 93, 94, 95, 96]) {
    it(`seed ${seed}: saves, overwrites and deletes (some at once) agree with the model`, async () => {
      const r = rng(seed);
      const w = await player();
      const m = new SandcastlesModel(CASTLE_DESIGNS_MAX);
      const names = Array.from({ length: 24 }, (_, i) => `d${i}`);
      const designs = [DESIGN, DESIGN2];
      const trace: string[] = [];
      // 40 steps, saves mostly one at a time: a walk that saved twice a
      // step would trip the route's 60-an-hour limiter (a test artifact,
      // not the server), so concurrent saves stay occasional
      for (let step = 0; step < 40; step++) {
        const x = r.next();
        if (x < 0.2 && m.designs.size) {
          const name = r.pick([...m.designs.keys()]);
          expect((await s.req(`/castle-designs/${(await idOf(w, name))!}`, { method: 'DELETE' }, w.token)).status).toBe(204);
          m.delete(name);
          trace.push(`delete ${name}`);
        } else {
          // one or two saves at once: a new name or an overwrite, either design
          const count = r.next() < 0.3 ? 2 : 1;
          const picks = Array.from({ length: count }, () => ({ name: r.pick(names), design: r.pick(designs) }));
          const got = await Promise.all(picks.map((p) => save(w, p.name, p.design)));
          const statuses = got.map((res) => res.status);
          trace.push(picks.map((p, i) => `save ${p.name}=${statuses[i]}`).join(' '));
          // requests at once may land in either order: the answers and stored
          // designs must match the model run in one of them
          const pairs = picks.map((p, i) => ({ ...p, status: statuses[i] }));
          const orders = pairs.length === 2 ? [pairs, [pairs[1], pairs[0]]] : [pairs];
          const actual = await stored(w);
          const candidates = orders
            .map((order) => {
              const t = Object.assign(new SandcastlesModel(m.limit), m);
              t.designs = new Map(m.designs);
              const ok = order.every((p) => p.status === t.save(p.name, p.design));
              return ok ? t : null;
            })
            .filter((t): t is SandcastlesModel => t !== null);
          expect(candidates.length > 0 ? statuses : 'no order fits', trace.join(' | ')).toEqual(statuses);
          const fits =
            candidates.find(
              (t) =>
                actual.size === t.designs.size &&
                [...actual.entries()].every(([k, v]) => t.designs.has(k) && JSON.stringify(t.designs.get(k)) === JSON.stringify(v)),
            ) ?? candidates[0];
          m.designs = fits.designs;
        }
        expect(m.check()).toEqual([]);
        expect(await stored(w), trace.join(' | ')).toEqual(m.designs);
      }
    });
  }
});

/** the server id of a design the player keeps under `name` */
async function idOf(w: Who, name: string): Promise<string | undefined> {
  const rows = await s.db.query<{ id: string }>('SELECT id FROM castle_designs WHERE owner_id = $1 AND name = $2', [w.id, name]);
  return rows[0]?.id;
}
