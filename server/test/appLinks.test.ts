import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { ANDROID_PACKAGE, ANDROID_SHA256_FINGERPRINTS, APPLE_TEAM_ID, appleAppSiteAssociation, assetLinks } from '../src/appLinks.js';
import { createRootApp } from '../src/rootApp.js';
import { type Db } from '../src/db.js';
import { openTestDb } from './testDb.js';

// Universal Links / App Links (server/src/appLinks.ts): the association
// files the phone apps verify against, served on the hosts the links use.

const SHA256 = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/;

describe('apple-app-site-association', () => {
  it('names the app by Team ID + bundle ID on both kinds of host', () => {
    for (const kind of ['game', 'shore'] as const) {
      const doc = JSON.parse(appleAppSiteAssociation(kind));
      expect(doc.applinks.details).toHaveLength(1);
      expect(doc.applinks.details[0].appIDs).toEqual([`${APPLE_TEAM_ID}.app.beech.beach`]);
    }
  });

  it('the game file claims only ?visit= / ?invite= links, not the front page', () => {
    const doc = JSON.parse(appleAppSiteAssociation('game'));
    const components = doc.applinks.details[0].components;
    expect(components).toEqual([
      { '/': '/', '?': { visit: '*' }, comment: expect.any(String) },
      { '/': '/', '?': { invite: '*' }, comment: expect.any(String) },
    ]);
  });

  it('the shore file claims /CODE beach pages and excludes the shore’s own six-letter pages', () => {
    const doc = JSON.parse(appleAppSiteAssociation('shore'));
    const components = doc.applinks.details[0].components;
    // excludes first: components are checked in order, first match wins
    expect(components.slice(0, 3)).toEqual([
      { '/': '/rising', exclude: true, comment: expect.any(String) },
      { '/': '/random', exclude: true, comment: expect.any(String) },
      { '/': '/submit', exclude: true, comment: expect.any(String) },
    ]);
    expect(components[3]).toEqual({ '/': '/??????', comment: expect.any(String) });
  });
});

describe('assetlinks.json', () => {
  it('lists the package with the Play app signing fingerprints', () => {
    const doc = JSON.parse(assetLinks());
    expect(doc).toHaveLength(1);
    expect(doc[0].relation).toEqual(['delegate_permission/common.handle_all_urls']);
    expect(doc[0].target.namespace).toBe('android_app');
    expect(doc[0].target.package_name).toBe(ANDROID_PACKAGE);
    expect(doc[0].target.package_name).toBe('app.beech.beach');
    expect(doc[0].target.sha256_cert_fingerprints).toHaveLength(3);
    for (const fp of doc[0].target.sha256_cert_fingerprints) expect(fp).toMatch(SHA256);
    expect(doc[0].target.sha256_cert_fingerprints).toEqual([...ANDROID_SHA256_FINGERPRINTS]);
    // the upload key never signs a Play-delivered APK, so it is not listed
    expect(doc[0].target.sha256_cert_fingerprints).not.toContain(
      '6B:DA:1C:FE:01:C7:8F:3C:00:0F:2B:11:AA:E1:8E:71:9A:B4:94:9E:0B:CD:99:81:C6:5C:EC:73:1B:E8:C9:B7',
    );
  });
});

describe('the root app serves the association files per host', () => {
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
    publicDir = fs.mkdtempSync(path.join(process.cwd(), 'test', '.tmp-applinks-'));
    fs.writeFileSync(
      path.join(publicDir, 'index.html'),
      '<!doctype html><html><head><title>beech</title></head><body>beech-spa-marker</body></html>',
    );
    root = createRootApp(db, api, publicDir);
  });

  afterAll(async () => {
    await db.close();
    fs.rmSync(publicDir, { recursive: true, force: true });
  });

  const on = (path: string, host: string) => root.request(path, { headers: { host } });

  it('a game host serves the game file as JSON, with no redirect', async () => {
    for (const host of ['play.beech.games', 'beech.markjen.com']) {
      const r = await on('/.well-known/apple-app-site-association', host);
      expect(r.status).toBe(200);
      expect(r.headers.get('Content-Type')).toContain('application/json');
      expect(await r.text()).toBe(appleAppSiteAssociation('game'));
      const links = await on('/.well-known/assetlinks.json', host);
      expect(links.status).toBe(200);
      expect(links.headers.get('Content-Type')).toContain('application/json');
      expect(await links.text()).toBe(assetLinks());
    }
  });

  it('a shore host serves the shore file as JSON, with no redirect — including www', async () => {
    for (const host of ['beechshore.com', 'www.beechshore.com']) {
      const r = await on('/.well-known/apple-app-site-association', host);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe(appleAppSiteAssociation('shore'));
      const links = await on('/.well-known/assetlinks.json', host);
      expect(links.status).toBe(200);
      expect(await links.text()).toBe(assetLinks());
    }
  });

  it('the landing and store hosts claim nothing: their own pages answer instead', async () => {
    const landing = await on('/.well-known/apple-app-site-association', 'beech.games');
    expect(landing.status).toBe(200);
    expect((await landing.text())).toContain('a quiet place by the sea');
    const store = await on('/.well-known/assetlinks.json', 'store.beech.games');
    // the store redirects unknown paths to its front page — either way, no
    // association file is served here
    expect(store.status).toBe(302);
    expect(store.headers.get('location')).toBe('/');
  });

  it('a host with no name still gets the game file (local dev, the run.app URL)', async () => {
    const r = await root.request('/.well-known/apple-app-site-association');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(appleAppSiteAssociation('game'));
  });
});
