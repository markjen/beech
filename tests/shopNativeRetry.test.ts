// The shop in the apps: a dropped plugin-chunk fetch must not poison the
// shop for the session — the next call retries the load instead of failing
// on the same cached rejection forever (same bug class as the sections
// chunk, PR #222). The mock stands in for a dropped fetch by failing the
// plugin load once: the load itself is what is retried, whatever made it
// fail.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Capacitor } from '@capacitor/core';
import type { Account } from '../src/net/account';

const calls: { method: string; args: unknown }[] = [];
const sequence: string[] = [];
let productPrices: Record<string, string> = { bucks_100: '€1,09' };
let purchaseResult: Record<string, unknown> = { transactionId: 'GPA.1', purchaseToken: 'tok-1', productIdentifier: 'bucks_100' };
let failConfigureOnce = false;

// like registerPlugin() on a native platform: any property is a native
// method. `configure` fails once when armed (a dropped chunk fetch), then
// answers — the retry is what the shop must survive.
const pluginProxy = new Proxy(
  {},
  {
    get: (_, prop) => {
      if (prop === 'configure')
        return (...args: unknown[]) => {
          if (failConfigureOnce) {
            failConfigureOnce = false;
            throw new Error('chunk failed');
          }
          calls.push({ method: 'configure', args });
          return Promise.resolve();
        };
      if (prop === 'getProducts')
        return async ({ productIdentifiers }: { productIdentifiers: string[] }) => {
          calls.push({ method: 'getProducts', args: productIdentifiers });
          return {
            products: productIdentifiers
              .filter((id) => productPrices[id])
              .map((id) => ({ identifier: id, priceString: productPrices[id] })),
          };
        };
      if (prop === 'purchaseProduct')
        return async (opts: unknown) => {
          calls.push({ method: 'purchaseProduct', args: opts });
          return purchaseResult;
        };
      if (prop === 'consumePurchase')
        return async (opts: unknown) => {
          calls.push({ method: 'consumePurchase', args: opts });
          sequence.push('consume');
        };
      if (prop === 'finishTransaction')
        return async (opts: unknown) => {
          calls.push({ method: 'finishTransaction', args: opts });
          sequence.push('finish');
        };
      if (prop === 'getUnfinishedTransactions')
        return async () => {
          calls.push({ method: 'getUnfinishedTransactions', args: undefined });
          return { transactions: [] };
        };
      return () => Promise.reject(new Error(`${String(prop)}() is not implemented on android`));
    },
  },
);
vi.mock('@capgo/native-purchases', () => ({ NativePurchases: pluginProxy }));
vi.mock('../src/platform/runtime', async (orig) => ({
  ...(await orig<typeof import('../src/platform/runtime')>()),
  isMobileApp: () => true,
  isSteam: () => false,
}));

const { ShopApi } = await import('../src/net/shop');

function testAccount(): Account {
  return {
    user: { id: 'u1' },
    fetch: (async (url: string) => {
      if (url === '/api/store/catalog')
        return new Response(
          JSON.stringify({
            packs: [{ id: 'bucks_100', name: '130 beech bucks', blurb: '', usd: 9.99, bucks: 130, featured: false }],
            offers: [],
          }),
        );
      if (url === '/api/store/purchase') {
        sequence.push('deliver');
        return new Response(JSON.stringify({ already: false }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as Account['fetch'],
  } as unknown as Account;
}

describe('the shop after a failed plugin load', () => {
  beforeEach(() => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    calls.length = 0;
    sequence.length = 0;
    productPrices = { bucks_100: '€1,09' };
    purchaseResult = { transactionId: 'GPA.1', purchaseToken: 'tok-1', productIdentifier: 'bucks_100' };
    failConfigureOnce = false;
  });

  it('the catalog falls back once, then shows the store prices on the retry', async () => {
    const api = new ShopApi(testAccount());
    failConfigureOnce = true;
    const first = await api.catalog();
    expect(first.packs.find((p) => p.id === 'bucks_100')?.price).toBeUndefined();
    const second = await api.catalog();
    expect(second.packs.find((p) => p.id === 'bucks_100')?.price).toBe('€1,09');
  });

  it('a buy throws once, then goes through on the retry', async () => {
    failConfigureOnce = true;
    vi.resetModules();
    const { Capacitor: FreshCapacitor } = await import('@capacitor/core');
    vi.spyOn(FreshCapacitor, 'getPlatform').mockReturnValue('android');
    const { ShopApi: FreshShopApi } = await import('../src/net/shop');
    const api = new FreshShopApi(testAccount());
    await expect(api.buy('bucks_100')).rejects.toThrow('chunk failed');
    expect(await api.buy('bucks_100')).toBe('bought');
    expect(sequence).toEqual(['deliver', 'consume']);
  });
});
