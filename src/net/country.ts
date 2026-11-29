/**
 * This device's country, from its locale: the region of
 * `navigator.language` (e.g. 'BE' for nl-BE) — undefined when the locale
 * carries no region, or there is no navigator (tests, SSR). The server
 * treats it as a declaration, not proof: it is the same signal the web
 * checkout already sends to Xsolla, and the paid-pull endpoints use it for
 * the country check (docs/PRICING.md, "Paid random items: the country
 * check"). `locale` is only for tests; callers pass nothing.
 */
export function clientCountry(locale?: string): string | undefined {
  const language = locale ?? (typeof navigator !== 'undefined' ? navigator.language : undefined);
  if (!language) return undefined;
  try {
    const region = new Intl.Locale(language).region;
    return region && /^[A-Z]{2}$/.test(region) ? region : undefined;
  } catch {
    return undefined;
  }
}
