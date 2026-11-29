// Paid tries and the country check (docs/PRICING.md): the client declares
// its locale region, the server withholds the offer and refuses the charge
// where paid random items are restricted.
import { describe, expect, it, vi } from 'vitest';
import { Account, PullApi } from '../src/net/account';
import { clientCountry } from '../src/net/country';
import { formatPaidOdds } from '../src/ui/pullOdds';

describe('client country', () => {
  it.each([
    ['nl-BE', 'BE'],
    ['fr-BE', 'BE'],
    ['en-US-u-hc-h12', 'US'],
    ['zh-Hant-TW', 'TW'],
    ['en', undefined],
    ['es-419', undefined],
  ])('reads the region from %s', (language, country) => {
    expect(clientCountry(language)).toBe(country);
  });

  it('reads navigator.language when no locale is passed', () => {
    vi.stubGlobal('navigator', { language: 'nl-BE' });
    try {
      expect(clientCountry()).toBe('BE');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('paid pulls declare the country', () => {
  async function api(language: string) {
    vi.stubGlobal('navigator', { language });
    const account = new Account();
    const fetch = vi.spyOn(account, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          pools: [{ id: 'daily', odds: {}, items: {}, free: false, paidTry: { bucks: 10 } }],
          nextFree: 0,
          bucks: 20,
        }),
      ),
    );
    return { api: new PullApi(account), fetch };
  }

  it('status asks for the pools with the country, so the server can withhold the paid try', async () => {
    const { api: pull, fetch } = await api('nl-BE');
    try {
      await pull.status();
      expect(fetch).toHaveBeenCalledWith('/api/pulls?country=BE');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a paid try sends the country in the body', async () => {
    const { api: pull, fetch } = await api('nl-BE');
    try {
      await pull.pullPaid('daily');
      expect(fetch).toHaveBeenCalledWith(
        '/api/pulls/daily/paid',
        expect.objectContaining({ body: JSON.stringify({ country: 'BE' }) }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('without a region the requests carry no country', async () => {
    const { api: pull, fetch } = await api('en');
    try {
      await pull.status();
      expect(fetch).toHaveBeenCalledWith('/api/pulls');
      await pull.pullPaid('vending');
      expect(fetch).toHaveBeenCalledWith('/api/pulls/vending/paid', expect.objectContaining({ body: JSON.stringify({}) }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('paid odds, on the machine', () => {
  it('the claw shows the draw odds and the hold-on chance', () => {
    expect(formatPaidOdds({ common: 0.7, rare: 0.25, legendary: 0.05 }, { common: 0.8, rare: 0.65, legendary: 0.4 })).toBe(
      'Odds: Common 70% · Rare 25% · Legendary 5%. The claw holds on to 80% of common, 65% of rare, 40% of legendary balls.',
    );
  });

  it('the vending machine shows the ball odds, with no hold-on chance', () => {
    expect(formatPaidOdds({ common: 0.6, uncommon: 0.25, rare: 0.12, unique: 0.03 })).toBe(
      'Odds: Common 60% · Uncommon 25% · Rare 12% · One of a kind 3%.',
    );
  });

  it('zero odds are left out', () => {
    expect(formatPaidOdds({ common: 0.7, uncommon: 0, rare: 0.25, legendary: 0.05, unique: 0 })).toBe('Odds: Common 70% · Rare 25% · Legendary 5%.');
  });
});
