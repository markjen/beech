// Castle designs on the server (specs/tla/Sandcastles.tla): the client
// half — the API the builder talks to, and the sync it does with it.
import { describe, expect, it, vi } from 'vitest';
import { Account, ApiError, CastleDesignApi } from '../src/net/account';
import { keepCastleDesign, type CastleDesign } from '../src/world/castleDesign';

const DESIGN: CastleDesign = keepCastleDesign();
const ROW = { id: 'd-1', name: 'keep', design: DESIGN, createdAt: 100, updatedAt: 100 };

function api() {
  const account = new Account();
  const fetch = vi.spyOn(account, 'fetch');
  return { api: new CastleDesignApi(account), account, fetch };
}

describe('CastleDesignApi', () => {
  it('signedIn follows the account', () => {
    const { api: designs, account } = api();
    expect(designs.signedIn).toBe(false);
    account.user = { id: 'u-1', name: 'Keeper' } as never;
    expect(designs.signedIn).toBe(true);
  });

  it('list loads the saved designs', async () => {
    const { api: designs, fetch } = api();
    fetch.mockResolvedValue(Response.json({ limit: 20, designs: [ROW] }));
    expect(await designs.list()).toEqual({ limit: 20, designs: [ROW] });
    expect(fetch).toHaveBeenCalledWith('/api/castle-designs', {});
  });

  it('save posts the name and the design, and returns what the server kept', async () => {
    const { api: designs, fetch } = api();
    fetch.mockResolvedValue(Response.json({ design: ROW, created: true }, { status: 201 }));
    expect(await designs.save('keep', DESIGN)).toEqual(ROW);
    expect(fetch).toHaveBeenCalledWith('/api/castle-designs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'keep', design: DESIGN }),
    });
  });

  it('load fetches one design by id', async () => {
    const { api: designs, fetch } = api();
    fetch.mockResolvedValue(Response.json({ design: ROW }));
    expect(await designs.load('d-1')).toEqual(ROW);
    expect(fetch).toHaveBeenCalledWith('/api/castle-designs/d-1', {});
  });

  it('remove deletes by id', async () => {
    const { api: designs, fetch } = api();
    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    await designs.remove('d-1');
    expect(fetch).toHaveBeenCalledWith('/api/castle-designs/d-1', { method: 'DELETE' });
  });

  it('a refused save throws the server answer (409 at the limit)', async () => {
    const { api: designs, fetch } = api();
    fetch.mockResolvedValue(Response.json({ error: 'you have 20 saved designs, the most you can keep: delete one first' }, { status: 409 }));
    const err = await designs.save('one-too-many', DESIGN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
  });
});
