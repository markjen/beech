// A dynamic import that retries a failed chunk fetch before giving up.
//
// One failed panel chunk used to fail the whole boot: main.ts loads the nine
// panel chunks in a single Promise.all, so a single dropped fetch — the shop
// chunk, 00:41 UTC Nov 29 — showed the "couldn't start the beach" page and
// reported a boot client error. Retrying here means a transient failure
// (flaky network, CDN hiccup) recovers before boot ever notices. A chunk
// that stays down still fails boot, reported once by boot's catch, exactly
// as before — this only buys time for the transient case, it never swallows
// a real failure.
//
// Current browsers re-fetch a module whose fetch failed (the HTML spec no
// longer caches fetch failures in the module map), so each retry is a fresh
// attempt at the same URL. An older engine that does cache the failure just
// fails the same way three times, which is no worse than before.

/** Waits between chunk-load attempts (ms): 1s, then 3s — two retries. */
export const CHUNK_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

/**
 * Load a chunk, retrying after each failed attempt. `load` is called fresh
 * on every attempt (usually `() => import('./ui/shop')`). Throws the last
 * error once the retries are spent. `delaysMs` is injectable so tests can
 * run without waiting out the real backoff.
 */
export async function loadChunk<T>(load: () => Promise<T>, delaysMs: readonly number[] = CHUNK_RETRY_DELAYS_MS): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await load();
    } catch (e) {
      if (attempt >= delaysMs.length) throw e;
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
      attempt += 1;
    }
  }
}
