import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createRootApp } from '../src/rootApp.js';
import { type Db } from '../src/db.js';
import { openTestDb } from './testDb.js';

// The root app (game API under /api + the web app) used to serve the SPA's
// index.html for ANY unmatched GET, including unknown /api paths — so the
// deploy smoke test's `GET /api/admin/me` got 200 instead of 404.

let db: Db;
let root: ReturnType<typeof createRootApp>;
let publicDir: string;

beforeAll(async () => {
  db = await openTestDb();
  const api = createApp(db, {
    googleClientIds: ['web'],
    appleClientIds: [],
    allowedOrigins: ['capacitor://localhost'],
    devAuth: true,
  });
  publicDir = fs.mkdtempSync(path.join(process.cwd(), 'test', '.tmp-root-'));
  fs.writeFileSync(
    path.join(publicDir, 'index.html'),
    '<!doctype html><html><head><title>beech</title></head><body>beech-spa-marker</body></html>',
  );
  fs.writeFileSync(
    path.join(publicDir, 'privacy.html'),
    '<!doctype html><html><head><title>Privacy Policy — beech</title></head><body>privacy-policy-marker</body></html>',
  );
  fs.writeFileSync(path.join(publicDir, 'hero-beach.jpg'), 'hero-beach-marker');
  fs.mkdirSync(path.join(publicDir, 'landing-assets'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'landing-assets', 'hero-day.webp'), 'landing-asset-marker');
  fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'assets', 'app-abc123.js'), 'bundle-marker');
  fs.writeFileSync(path.join(publicDir, 'empty.txt'), '');
  root = createRootApp(db, api, publicDir);
});

afterAll(async () => {
  await db.close();
  fs.rmSync(publicDir, { recursive: true, force: true });
});

describe('root app: unknown /api paths are JSON 404s, the SPA still serves', () => {
  it('the smoke-test case: GET /api/admin/me is a JSON 404, not the SPA', async () => {
    const r = await root.request('/api/admin/me');
    expect(r.status).toBe(404);
    expect(r.headers.get('Content-Type')).toContain('application/json');
    expect(await r.json()).toEqual({ error: 'not found' });
  });

  it('other unknown /api paths are JSON 404s too (any method)', async () => {
    for (const [path, init] of [
      ['/api/nope', {}],
      ['/api', {}],
      ['/api/nope', { method: 'POST' }],
    ] as const) {
      const r = await root.request(path, init);
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'not found' });
    }
  });

  it('real /api routes still work', async () => {
    expect((await root.request('/api/health')).status).toBe(200);
    expect((await (await root.request('/api/health')).json()) as unknown).toEqual({ ok: true });
    // a real route behind auth still enforces auth, not the 404 guard
    expect((await root.request('/api/me')).status).toBe(401);
  });

  it('the connected-sign-ins routes are reachable at their public paths (no doubled /api)', async () => {
    // Regression: these two routes were registered in the API sub-app with
    // the /api prefix already on them, so once the root app mounted the
    // sub-app under /api they only answered at /api/api/account/identities
    // and every client call to /api/account/identities got a JSON 404.
    expect((await root.request('/api/account/identities')).status).toBe(401);
    const signIn = await root.request('/api/auth/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root' }),
    });
    expect(signIn.status).toBe(200);
    const { token } = (await signIn.json()) as { token: string };
    const r = await root.request('/api/account/identities', { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ identities: [] });
  });

  it('the SPA still serves for / and for non-/api paths', async () => {
    for (const path of ['/', '/some/deep/route']) {
      const r = await root.request(path);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain('beech-spa-marker');
    }
    expect((await root.request('/healthz')).status).toBe(200);
  });
});

describe('the guide and release notes', () => {
  it('serves the guide with the live odds, the claw rest and this week’s set', async () => {
    const r = await root.request('/guide');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-cache');
    const html = await r.text();
    expect(html).not.toContain('beech-spa-marker');
    for (const id of ['controls', 'claw', 'vending', 'checkpoints', 'shop', 'settings']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('between 5 minutes and 3 hours');
    expect(html).toMatch(/Common<\/td><td>70%<\/td><td>80%/);
    expect(html).toContain('Message in a bottle');
    expect(html).toContain('/guide/releases');
  });

  it('never gives away the starter gifts', async () => {
    const html = (await (await root.request('/guide')).text()).toLowerCase();
    expect(html).not.toMatch(/starter|first go|first goes/);
  });

  it('serves the release notes, newest first', async () => {
    const r = await root.request('/guide/releases');
    expect(r.status).toBe(200);
    const html = await r.text();
    const dates = [...html.matchAll(/<time datetime="([\d-]+)"/g)].map((m) => m[1]);
    expect(dates.length).toBeGreaterThan(0);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it('/help and /releases point at the guide', async () => {
    expect((await root.request('/help')).headers.get('location')).toBe('/guide');
    expect((await root.request('/releases')).headers.get('location')).toBe('/guide/releases');
  });
});

describe('the landing page and host routing', () => {
  // Hono's test client sends no Host by default; pass one per request.
  const on = (path: string, host: string) => root.request(path, { headers: { host } });
  const hero = 'a quiet place by the sea';

  it('the landing host serves the landing page at / (and any path), not the game', async () => {
    for (const path of ['/', '/anything', '/guide/releases']) {
      const r = await on(path, 'beech.games');
      expect(r.status).toBe(200);
      const html = await r.text();
      if (path === '/guide/releases') {
        expect(html).toContain('release notes');
      } else {
        expect(html).toContain(hero);
        expect(html).toContain('Play now on web');
        expect(html).toContain('https://play.beech.games');
        expect(html).toContain('/guide');
      }
      expect(html).not.toContain('beech-spa-marker');
    }
  });

  it('www.beech.games 301s to the apex, keeping the path', async () => {
    const r = await on('/guide', 'www.beech.games');
    expect(r.status).toBe(301);
    expect(r.headers.get('location')).toBe('https://beech.games/guide');
    expect((await on('/', 'www.beech.games')).headers.get('location')).toBe('https://beech.games/');
  });

  it('the game API is not served on a landing host', async () => {
    const r = await on('/api/health', 'beech.games');
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain(hero);
    expect(text).not.toContain('"ok":true');
  });

  it('/healthz still works on a landing host', async () => {
    expect((await on('/healthz', 'beech.games')).status).toBe(200);
  });

  it('/guide still works on a landing host', async () => {
    const r = await on('/guide', 'beech.games');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('id="claw"');
    // the guide footer links the @playbeechgames profiles (server/src/community.ts)
    expect(html).toContain('href="https://x.com/playbeechgames" target="_blank" rel="noopener">X</a>');
    expect(html).toContain('href="https://www.instagram.com/playbeechgames/" target="_blank" rel="noopener">Instagram</a>');
  });

  it('/story (how beech was built) answers on a landing host, linked from the landing footer', async () => {
    const r = await on('/story', 'beech.games');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('How beech was built');
    for (const agent of ['Claude', 'Antigravity', 'Muse', 'Codex']) expect(html).toContain(agent);
    expect(await (await on('/', 'beech.games')).text()).toContain('href="/story"');
  });

  it('landing artwork under /landing-assets/ answers on a landing host', async () => {
    const r = await on('/landing-assets/hero-day.webp', 'beech.games');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('landing-asset-marker');
  });

  it('the hero splash answers on a landing host, and the landing page shows it', async () => {
    const r = await on('/hero-beach.jpg', 'beech.games');
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toContain('image/jpeg');
    expect(await r.text()).toBe('hero-beach-marker');
    // and on the game host too — it is a static file, not a landing-only route
    expect((await root.request('/hero-beach.jpg')).status).toBe(200);
    const html = await (await on('/', 'beech.games')).text();
    expect(html).toContain('<img src="/hero-beach.jpg"');
    expect(html).toContain('https://beech.games/hero-beach.jpg');
    // the hero splash is full-bleed, not boxed in the centred column:
    // the img comes before the centred hero-inner, the hero has no side
    // padding, and the splash scales with the viewport via cover over a
    // viewport-relative height (zooming in/out with screen size)
    expect(html.indexOf('<img src="/hero-beach.jpg"')).toBeLessThan(html.indexOf('<div class="hero-inner">'));
    expect(html).toContain('padding: 0 0 104px;');
    expect(html).toContain('height: clamp(240px, 42vw, 640px);');
    expect(html).toContain('object-fit: cover;');
    expect(html).not.toContain('max-width: 1180px;\n  margin: 0 auto 40px;');
    // the time-of-day diorama is still there, lower on the page: after
    // What's new, before Where to play
    expect(html).toContain('id="diorama"');
    expect(html).toContain('data-set-mood');
    expect(html).toContain('hero-day.webp');
    expect(html).toContain('A beach that follows the day.');
    const updatesAt = html.indexOf('id="updates-heading"');
    const dioramaAt = html.indexOf('id="diorama"');
    const playAt = html.indexOf('id="play-heading"');
    expect(updatesAt).toBeGreaterThan(-1);
    expect(dioramaAt).toBeGreaterThan(updatesAt);
    expect(playAt).toBeGreaterThan(dioramaAt);
  });

  it('the privacy policy answers on a landing host, and /privacy redirects to it', async () => {
    const r = await on('/privacy.html', 'beech.games');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('privacy-policy-marker');
    expect(html).not.toContain(hero);
    expect((await on('/privacy', 'beech.games')).headers.get('location')).toBe('/privacy.html');
    // and on the game host too — it is a static file, not a landing-only route
    expect(await (await root.request('/privacy.html')).text()).toContain('privacy-policy-marker');
    // the landing page links it in the footer
    expect(await (await root.request('/landing')).text()).toContain('href="/privacy.html"');
  });

  it('serves a real robots.txt and sitemap.xml on the landing host, not the landing page', async () => {
    // Regression (Search Console "Page with redirect", Nov 29): beech.games
    // answered /robots.txt and /sitemap.xml with the landing HTML (200,
    // text/html), so Google had no robots rules and no sitemap for this
    // host — and the pages it found by crawling instead were the redirect
    // aliases. The sitemap lists only canonical URLs that answer 200 here.
    const robots = await on('/robots.txt', 'beech.games');
    expect(robots.status).toBe(200);
    expect(robots.headers.get('Content-Type')).toContain('text/plain');
    const robotsText = await robots.text();
    expect(robotsText).toContain('Sitemap: https://beech.games/sitemap.xml');
    expect(robotsText).not.toContain(hero);
    const map = await on('/sitemap.xml', 'beech.games');
    expect(map.status).toBe(200);
    expect(map.headers.get('Content-Type')).toContain('application/xml');
    const xml = await map.text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([
      'https://beech.games/',
      'https://beech.games/guide',
      'https://beech.games/guide/releases',
      'https://beech.games/privacy.html',
      'https://beech.games/story',
    ]);
    for (const loc of locs) {
      const r = await on(new URL(loc).pathname, 'beech.games');
      expect(r.status).toBe(200);
      expect(r.headers.get('location')).toBeNull();
    }
  });

  it('the landing page is previewable under /landing on the game host', async () => {
    const r = await root.request('/landing');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain(hero);
    expect(html).toContain('What’s new');
    expect(html).toContain('/guide/releases');
    // the community section and the footer both link the Discord invite
    // (server/src/community.ts — the server's permanent invite)
    expect(html).toContain('Join our Discord');
    expect(html).toContain('href="https://discord.gg/y7EGw2yg2d"');
    // the footer also links the @playbeechgames profiles on X and Instagram
    expect(html).toContain('href="https://x.com/playbeechgames" target="_blank" rel="noopener">X</a>');
    expect(html).toContain('href="https://www.instagram.com/playbeechgames/" target="_blank" rel="noopener">Instagram</a>');
    expect(html).not.toContain('beech-spa-marker');
    expect((await root.request('/landing/')).headers.get('location')).toBe('/landing');
  });

  it('the game host still serves the game at /', async () => {
    const r = await on('/', 'play.beech.games');
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('beech-spa-marker');
  });

  it('links Play now on web and Google Play, marks iOS coming soon, and never gives away starter gifts', async () => {
    const html = await (await root.request('/landing')).text();
    const lower = html.toLowerCase();
    expect(lower).not.toMatch(/starter|first go|first goes/);
    expect(html).toContain('Play now on web');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=app.beech.beach"');
    expect(html).toContain('Google Play');
    expect(lower).toContain('ios coming soon');
    expect(lower).not.toContain('apps.apple.com');
  });
});

describe('static file Range requests', () => {
  // hero-beach.jpg holds 'hero-beach-marker' (17 bytes). A crawler sent
  // Range requests starting exactly at EOF on Dec 31, 2026; serve-static
  // handed createReadStream start > end, threw ERR_OUT_OF_RANGE, and the
  // 500s tripped the server-errors alert. Unsatisfiable ranges are 416.
  const ranged = (range: string, p = '/hero-beach.jpg') =>
    root.request(p, { headers: { Range: range } });

  it('a range starting at or past EOF is 416, not a 500', async () => {
    for (const range of ['bytes=17-', 'bytes=100-200', 'bytes=10-5']) {
      const r = await ranged(range);
      expect(r.status).toBe(416);
      expect(r.headers.get('content-range')).toBe('bytes */17');
    }
  });

  it('a satisfiable range serves just those bytes', async () => {
    const r = await ranged('bytes=0-4');
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 0-4/17');
    expect(r.headers.get('content-length')).toBe('5');
    expect(r.headers.get('content-type')).toContain('image/jpeg');
    expect(r.headers.get('cache-control')).toBe('no-cache');
    expect(await r.text()).toBe('hero-');
  });

  it('an end past EOF clamps to the last byte', async () => {
    const r = await ranged('bytes=14-999');
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 14-16/17');
    expect(r.headers.get('content-length')).toBe('3');
    expect(await r.text()).toBe('ker');
  });

  it('a suffix range serves the tail', async () => {
    const r = await ranged('bytes=-6');
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 11-16/17');
    expect(await r.text()).toBe('marker');
  });

  it('multi-range and malformed ranges ignore the Range and serve the full file, never a 500', async () => {
    for (const range of ['bytes=100-200,0-1', 'bytes=100-,0-1', 'bytes=+100-', 'bytes=100-xyz', 'bytes= 100-']) {
      const r = await ranged(range);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-length')).toBe('17');
      expect(await r.text()).toBe('hero-beach-marker');
    }
  });

  it('a non-GET range past EOF is answered, not handed to serveStatic', async () => {
    const r = await root.request('/hero-beach.jpg', { method: 'POST', headers: { Range: 'bytes=17-' } });
    expect(r.status).toBe(416);
    expect(r.headers.get('content-range')).toBe('bytes */17');
  });

  it('HEAD with a range mirrors the GET headers with no body', async () => {
    const r = await root.request('/hero-beach.jpg', { method: 'HEAD', headers: { Range: 'bytes=0-4' } });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 0-4/17');
    expect(r.headers.get('content-length')).toBe('5');
    expect(await r.text()).toBe('');
    const past = await root.request('/hero-beach.jpg', { method: 'HEAD', headers: { Range: 'bytes=17-' } });
    expect(past.status).toBe(416);
  });

  it('the range unit is case-insensitive', async () => {
    const r = await ranged('BYTES=17-');
    expect(r.status).toBe(416);
  });

  it('open-ended, oversized-suffix, and zero-suffix ranges', async () => {
    const open = await ranged('bytes=14-');
    expect(open.status).toBe(206);
    expect(open.headers.get('content-range')).toBe('bytes 14-16/17');
    expect(await open.text()).toBe('ker');
    const bigSuffix = await ranged('bytes=-999');
    expect(bigSuffix.status).toBe(206);
    expect(bigSuffix.headers.get('content-range')).toBe('bytes 0-16/17');
    expect(await bigSuffix.text()).toBe('hero-beach-marker');
    expect((await ranged('bytes=-0')).status).toBe(416);
  });

  it('If-Range ignores the Range (no validators are emitted to match)', async () => {
    const r = await root.request('/hero-beach.jpg', {
      headers: { Range: 'bytes=0-4', 'If-Range': '"stale-etag"' },
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('hero-beach-marker');
  });

  it('OPTIONS with a range gets serveStatic\'s plain 200, and plain 200s advertise ranges', async () => {
    const r = await root.request('/hero-beach.jpg', { method: 'OPTIONS', headers: { Range: 'bytes=17-' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-length')).toBe('17');
    const plain = await root.request('/hero-beach.jpg');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('accept-ranges')).toBe('bytes');
  });

  it('cache rules hold on ranged responses: bundles immutable, landing art a day', async () => {
    const bundle = await ranged('bytes=0-5', '/assets/app-abc123.js');
    expect(bundle.status).toBe(206);
    expect(bundle.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await bundle.text()).toBe('bundle');
    const art = await ranged('bytes=0-6', '/landing-assets/hero-day.webp');
    expect(art.status).toBe(206);
    expect(art.headers.get('cache-control')).toBe('public, max-age=86400');
  });

  it('a range on an empty file is 416', async () => {
    const r = await ranged('bytes=0-', '/empty.txt');
    expect(r.status).toBe(416);
    expect(r.headers.get('content-range')).toBe('bytes */0');
  });

  it('HEAD 416 mirrors the GET headers', async () => {
    const r = await root.request('/hero-beach.jpg', { method: 'HEAD', headers: { Range: 'bytes=17-' } });
    expect(r.status).toBe(416);
    expect(r.headers.get('content-type')).toContain('text/plain');
    expect(r.headers.get('content-length')).toBe(String('Range Not Satisfiable'.length));
    expect(await r.text()).toBe('');
  });

  it('a range on a landing-host allowlisted asset is answered there too', async () => {
    const r = await root.request('/hero-beach.jpg', { headers: { host: 'beech.games', Range: 'bytes=17-' } });
    expect(r.status).toBe(416);
    const ok = await root.request('/landing-assets/hero-day.webp', {
      headers: { host: 'beech.games', Range: 'bytes=0-6' },
    });
    expect(ok.status).toBe(206);
    expect(await ok.text()).toBe('landing');
  });

  it('a range on a missing file still falls through to the SPA', async () => {
    const r = await ranged('bytes=0-4', '/no-such-file.png');
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('beech-spa-marker');
  });
});
