// The root app: the game API under /api plus the built web app, the user
// guide, the beech.games landing page (landingSite.ts) on its own hosts, and
// the beechshore.com public shore site (shoreSite.ts) on its own hosts.
//
// Extracted from server.ts (which still owns the process: opening the
// database, migrating, listening) so the routing can be tested without
// starting a server — importing server.ts opens the database and serves.

import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { getMimeType } from 'hono/utils/mime';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { guideHtml, releaseNotesHtml, uniqueFinders } from './guide.js';
import { storyHtml } from './story.js';
import { appleAppSiteAssociation, assetLinks } from './appLinks.js';
import { createRateLimiter, httpLogger, logEvent } from './observability.js';
import { createLiveBeaches, liveConfig, type LiveBeaches } from './liveBeach.js';
import { landingHtml, landingRobotsTxt, landingSitemapXml } from './landingSite.js';
import { createSharePageHandler } from './shareMeta.js';
import { createShoreSite } from './shoreSite.js';
import { createStoreSite } from './merchSite.js';
import type { Db } from './db.js';

export interface ShoreOptions {
  /** hosts that are the shore site itself (beechshore.com, www.beechshore.com) */
  hosts: string[];
  /** the shore's public origin, https://beechshore.com */
  url: string;
  /** the game, for the shore's "visit" and "build" links */
  gameUrl: string;
  /** uncached image draws per minute per client IP (default 60) */
  imageDrawsPerMinute?: number;
  /** Google web OAuth client ID (public) for the account page's sign-in button; unset hides it */
  googleClientId?: string;
  /** Sign in with Apple Services ID (public) for the account page's sign-in button; unset hides it */
  appleClientId?: string;
}

export const DEFAULT_SHORE: ShoreOptions = {
  hosts: ['beechshore.com', 'www.beechshore.com'],
  url: 'https://beechshore.com',
  gameUrl: 'https://play.beech.games',
};

export interface LandingOptions {
  /** hosts that are the landing site itself (beech.games, www.beech.games) */
  hosts: string[];
  /** the landing page's public origin, https://beech.games */
  url: string;
  /** the game, for the landing page's "Play" links */
  gameUrl: string;
}

export const DEFAULT_LANDING: LandingOptions = {
  hosts: ['beech.games', 'www.beech.games'],
  url: 'https://beech.games',
  gameUrl: 'https://play.beech.games',
};

export interface StoreOptions {
  /** hosts that are the merch store itself (store.beech.games) */
  hosts: string[];
  /** the store's public origin, https://store.beech.games */
  url: string;
  /** the game, for the store's "Play" link */
  gameUrl: string;
  googleClientId?: string;
  appleClientId?: string;
}

export const DEFAULT_STORE: StoreOptions = {
  hosts: ['store.beech.games'],
  url: 'https://store.beech.games',
  gameUrl: 'https://play.beech.games',
};

/** The sites' options; each defaults to its DEFAULT_* when omitted. */
export interface RootAppOptions {
  /** the sea's catch-up (docs/LIVE_SIM.md), shared with the game API when given; tests pass their own */
  live?: Pick<LiveBeaches, 'ensure'>;
  /** the server clock, shared with the game API (cfg.now); unset: wall clock */
  now?: () => number;
  shore?: ShoreOptions;
  landing?: LandingOptions;
  store?: StoreOptions;
}

/**
 * Build the root app. `api` is the game API (createApp), mounted under /api.
 * The public shore site (shoreSite.ts) answers every path on its own hosts,
 * and lives under /shore on every other host. The landing page
 * (landingSite.ts) answers every path on its own hosts, and lives under
 * /landing on every other host. The two host sets do not overlap, so each
 * middleware passes through for hosts it does not own.
 */
export function createRootApp(db: Db, api: Hono<any, any, any>, publicDir: string, opts: RootAppOptions = {}): Hono {
  const shore = opts.shore ?? DEFAULT_SHORE;
  const landing = opts.landing ?? DEFAULT_LANDING;
  const root = new Hono();
  // One structured log line per request, including static files and /healthz.
  root.use('*', httpLogger);
  root.get('/healthz', (c) => c.text('ok'));
  const shoreHosts = new Set(shore.hosts.map((h) => h.toLowerCase()));
  const apex = new URL(shore.url).host.toLowerCase();
  const imageLimiter = createRateLimiter(shore.imageDrawsPerMinute ?? 60);
  // the shore's pictures and pages show a beach the way the game would: caught
  // up with the sea since its last save (docs/LIVE_SIM.md)
  const live = opts.live ?? createLiveBeaches(db, Date.now, liveConfig(), (e) => logEvent(String(e.event), e));
  const catchUp = (id: string) => live.ensure(id);
  const shoreHere = createShoreSite(db, { base: '', gameUrl: shore.gameUrl, publicUrl: shore.url, imageLimiter, publicDir, api, googleClientId: shore.googleClientId, appleClientId: shore.appleClientId, catchUp, now: opts.now });
  const shoreUnder = createShoreSite(db, {
    base: '/shore', gameUrl: shore.gameUrl, imageLimiter, canonicalOrigin: new URL(shore.url).origin, publicDir, api, googleClientId: shore.googleClientId, appleClientId: shore.appleClientId, catchUp, now: opts.now,
  });
  // Universal Links / App Links (server/src/appLinks.ts): the association
  // files live on the hosts the links use, with no redirect — so these
  // routes run before the shore middleware below, which would otherwise
  // swallow them (and redirect www). The game hosts claim ?visit= /
  // ?invite=; beechshore.com claims its /CODE beach pages. The landing
  // page and the merch store claim nothing, so their requests fall
  // through to their own handlers below.
  const noAppLinkHosts = new Set([
    ...(opts.landing ?? DEFAULT_LANDING).hosts,
    ...(opts.store ?? DEFAULT_STORE).hosts,
  ].map((h) => h.toLowerCase()));
  const wellKnown = (file: 'apple' | 'assetlinks') => async (c: Context, next: () => Promise<void>) => {
    const host = (c.req.header('host') ?? '').toLowerCase().replace(/:\d+$/, '');
    if (noAppLinkHosts.has(host)) return next();
    const body = file === 'apple' ? appleAppSiteAssociation(shoreHosts.has(host) ? 'shore' : 'game') : assetLinks();
    c.header('Content-Type', 'application/json');
    c.header('Cache-Control', 'no-cache');
    return c.body(body);
  };
  root.get('/.well-known/apple-app-site-association', wellKnown('apple'));
  root.get('/.well-known/assetlinks.json', wellKnown('assetlinks'));
  root.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').toLowerCase().replace(/:\d+$/, '');
    if (!shoreHosts.has(host)) return next();
    // www (and any other alias) → the one canonical host, so shared links agree
    if (host !== apex.replace(/:\d+$/, '')) {
      const u = new URL(c.req.url);
      return c.redirect(`${shore.url.replace(/\/$/, '')}${u.pathname}${u.search}`, 301);
    }
    return shoreHere.fetch(c.req.raw);
  });
  // the shore under /shore on the game's own host (and in development)
  root.use('*', async (c, next) => {
    const p = c.req.path;
    if (p === '/shore/') return c.redirect('/shore', 301);
    if (p === '/shore' || p.startsWith('/shore/')) return shoreUnder.fetch(c.req.raw);
    return next();
  });
  // the merch store (docs/MERCH_STORE.md): every path on its own host, and
  // under /merch-store on every other host (development, before the domain)
  const storeOpts = opts.store ?? DEFAULT_STORE;
  const storeHosts = new Set(storeOpts.hosts.map((h) => h.toLowerCase()));
  const storeSite = { gameUrl: storeOpts.gameUrl, publicDir, api, googleClientId: storeOpts.googleClientId, appleClientId: storeOpts.appleClientId };
  const storeHere = createStoreSite({ ...storeSite, base: '' });
  const storeUnder = createStoreSite({ ...storeSite, base: '/merch-store' });
  root.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').toLowerCase().replace(/:\d+$/, '');
    if (storeHosts.has(host)) return storeHere.fetch(c.req.raw);
    const p = c.req.path;
    if (p === '/merch-store' || p.startsWith('/merch-store/')) return storeUnder.fetch(c.req.raw);
    return next();
  });
  const landingHosts = new Set(landing.hosts.map((h) => h.toLowerCase()));
  const landingApex = new URL(landing.url).host.toLowerCase();
  const landingPage = (c: Context) => {
    c.header('Cache-Control', 'no-cache');
    return c.html(landingHtml(landing.gameUrl));
  };
  root.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').toLowerCase().replace(/:\d+$/, '');
    if (!landingHosts.has(host)) return next();
    // www (and any other alias) → the one canonical host, so shared links agree
    if (host !== landingApex) {
      const u = new URL(c.req.url);
      return c.redirect(`${landing.url.replace(/\/$/, '')}${u.pathname}${u.search}`, 301);
    }
    // the guide, the privacy policy, and the landing page's own icons,
    // artwork, and hero image still answer on this host; everything else
    // here is the landing page (including /api — the game API is not
    // served on the landing hosts)
    const p = c.req.path;
    if (
      p === '/guide' || p === '/guide/' || p.startsWith('/guide/') ||
      p === '/help' || p === '/releases' ||
      p === '/privacy.html' || p === '/privacy' || p === '/story' ||
      p.startsWith('/icons/') || p.startsWith('/landing-assets/') ||
      p === '/hero-beach.jpg' ||
      p === '/favicon-32.png' || p === '/apple-touch-icon.png'
    ) return next();
    // the crawler files are real here, not the landing page: beech.games
    // used to answer /robots.txt and /sitemap.xml with the landing HTML
    // (200, text/html), so Google had no robots rules and no sitemap for
    // this host — and the pages it found by crawling instead were the
    // redirect aliases (Search Console "Page with redirect", Nov 29).
    if (p === '/robots.txt') {
      c.header('Content-Type', 'text/plain; charset=utf-8');
      c.header('Cache-Control', 'public, max-age=3600');
      return c.text(landingRobotsTxt(landing.url));
    }
    if (p === '/sitemap.xml') {
      c.header('Content-Type', 'application/xml; charset=utf-8');
      c.header('Cache-Control', 'public, max-age=3600');
      return c.body(landingSitemapXml(landing.url));
    }
    return landingPage(c);
  });
  // the landing page under /landing on the game's own host (and in
  // development) — this works before the domain does
  root.get('/landing', landingPage);
  root.get('/landing/', (c) => c.redirect('/landing', 301));
  root.route('/api', api);
  // the user guide, help and release notes (the game itself shows no notes);
  // rendered per request so this week's vending set and the odds are current
  // (and the guide's one-of-a-kind items name who found them first)
  const guide = (html: () => string | Promise<string>) => async (c: Context) => {
    c.header('Cache-Control', 'no-cache');
    return c.html(await html());
  };
  root.get('/guide', guide(async () => guideHtml(Date.now(), await uniqueFinders(db))));
  root.get('/guide/', guide(async () => guideHtml(Date.now(), await uniqueFinders(db))));
  root.get('/guide/releases', guide(releaseNotesHtml));
  root.get('/story', guide(storyHtml));
  root.get('/help', (c) => c.redirect('/guide', 301));
  root.get('/releases', (c) => c.redirect('/guide/releases', 301));
  root.get('/privacy', (c) => c.redirect('/privacy.html', 301));
  // a shared beach link (?visit=CODE) gets Open Graph tags for that beach, so
  // the link shows a preview where it's pasted; everything else passes through
  const indexHtml = path.join(publicDir, 'index.html');
  root.get('/', createSharePageHandler(db, indexHtml));
  // hashed bundles never change; landing artwork caches for a day; the page and service worker must revalidate
  const staticCacheControl = (p: string) =>
    p.includes('/assets/')
      ? 'public, max-age=31536000, immutable'
      : p.includes('/landing-assets/')
        ? 'public, max-age=86400'
        : 'no-cache';
  // Range requests on static files are answered here, never by
  // serveStatic: its range handling throws ERR_OUT_OF_RANGE (a 500, and a
  // server-errors alert on Dec 31, 2026) when the range starts at or past
  // EOF, serves the head of the file for a suffix range, and can promise
  // a Content-Length longer than the body when the end overshoots EOF.
  // So when a Range header targets an existing file, this middleware
  // always answers: a single well-formed byte range gets 206/416, and
  // anything else (multi-range, malformed, If-Range — we emit no
  // validators it could match) ignores the Range and serves the full
  // file, which RFC 9110 allows. Only a missing file falls through to
  // serveStatic / the SPA below.
  root.use('/*', async (c, next) => {
    const range = c.req.header('range');
    if (!range && c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS') return next();
    // decode the way serveStatic does (partial decode on malformed
    // escapes), so a file it would find is a file we answer for
    let filename: string;
    try {
      filename = decodeURI(c.req.path);
    } catch {
      filename = c.req.path.replace(/(?:%[0-9A-Fa-f]{2})+/g, (match) => {
        try {
          return decodeURI(match);
        } catch {
          return match;
        }
      });
    }
    if (/(?:^|[/\\])\.{1,2}(?:$|[/\\])|[/\\]{2,}|\\/.test(filename)) return next();
    let filePath = path.join(publicDir, filename);
    let stats: fs.Stats | undefined;
    try {
      stats = fs.statSync(filePath);
      if (stats.isDirectory()) {
        filePath = path.join(filePath, 'index.html');
        stats = fs.statSync(filePath);
      }
    } catch {
      return next();
    }
    // exists but is not a regular file (a directory index that is itself
    // a directory, a FIFO, ...): serveStatic would still range over it
    if (!stats.isFile()) {
      return range && c.req.method !== 'OPTIONS' ? c.text('404 Not Found', 404) : next();
    }
    // advertise ranges and set the cache rule up front: serveStatic's
    // onFound runs after it builds the response, so headers set there
    // are not reliably merged into it
    c.header('Accept-Ranges', 'bytes');
    c.header('Cache-Control', staticCacheControl('/' + path.relative(publicDir, filePath)));
    if (!range || c.req.method === 'OPTIONS') return next();
    const size = stats.size;
    const headOnly = c.req.method === 'HEAD';
    const serveFull = () => {
      c.header('Content-Type', getMimeType(filePath) || 'application/octet-stream');
      c.header('Accept-Ranges', 'bytes');
      c.header('Content-Length', String(size));
      c.header('Cache-Control', staticCacheControl('/' + path.relative(publicDir, filePath)));
      if (headOnly) return c.body(null, 200);
      return c.body(Readable.toWeb(fs.createReadStream(filePath)) as ReadableStream, 200);
    };
    if (c.req.header('if-range')) return serveFull();
    const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) return serveFull();
    const notSatisfiable = () => {
      c.header('Content-Range', `bytes */${size}`);
      c.header('Accept-Ranges', 'bytes');
      c.header('Content-Type', 'text/plain; charset=utf-8');
      c.header('Content-Length', String('Range Not Satisfiable'.length));
      return headOnly ? c.body(null, 416) : c.text('Range Not Satisfiable', 416);
    };
    let start: number;
    let end: number;
    if (m[1] === '') {
      // suffix range: the last N bytes
      const suffix = parseInt(m[2], 10);
      if (suffix === 0 || size === 0) return notSatisfiable();
      start = Math.max(size - suffix, 0);
      end = size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
      if (start >= size || end < start) return notSatisfiable();
    }
    c.header('Content-Type', getMimeType(filePath) || 'application/octet-stream');
    c.header('Accept-Ranges', 'bytes');
    c.header('Content-Range', `bytes ${start}-${end}/${size}`);
    c.header('Content-Length', String(end - start + 1));
    c.header('Cache-Control', staticCacheControl('/' + path.relative(publicDir, filePath)));
    if (headOnly) return c.body(null, 206);
    return c.body(Readable.toWeb(fs.createReadStream(filePath, { start, end })) as ReadableStream, 206);
  });
  root.use(
    '/*',
    serveStatic({
      root: path.relative(process.cwd(), publicDir) || '.',
      onFound: (p, c) => {
        c.header('Cache-Control', staticCacheControl(p));
        c.header('Accept-Ranges', 'bytes');
      },
    }),
  );
  // single-page app: anything else gets the page — except unknown /api
  // paths, which are JSON 404s. The API sub-app's own notFound never fires
  // for GETs, because this catch-all matches first and serves index.html.
  root.get('*', (c: Context) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return c.json({ error: 'not found' }, 404);
    if (!fs.existsSync(indexHtml)) return c.text('web app not built (npm run build in the repo root)', 404);
    c.header('Cache-Control', 'no-cache');
    return c.html(fs.readFileSync(indexHtml, 'utf8'));
  });
  // non-GETs never reach the catch-all above: unknown /api paths get the
  // same JSON 404 (the sub-app's notFound doesn't fire once mounted here),
  // everything else keeps Hono's default plain-text 404.
  root.notFound((c) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return c.json({ error: 'not found' }, 404);
    return c.text('404 Not Found', 404);
  });
  return root;
}
