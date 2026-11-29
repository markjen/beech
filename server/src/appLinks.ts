// Universal Links (iOS) / App Links (Android): the association files that
// let an invite or visit link open the phone apps instead of the browser
// (docs/INVITES_GUIDE.md, "Follow-ups"; docs/SHARING_GIFTING.md).
//
// The files are served by the root app (rootApp.ts) on the hosts the links
// use, with no redirect and `Content-Type: application/json` — both stores
// require that. The game hosts (play.beech.games, beech.markjen.com, and
// any other host serving the game) claim `?visit=` / `?invite=` links;
// beechshore.com claims its `/CODE` beach pages. The landing page
// (beech.games) and the merch store (store.beech.games) claim nothing.
//
// Values, and where they come from:
// - Apple Team ID EP7RMU38ZM: App Store Connect → Membership, verified
//   Nov 26, 2026 (also the APPLE_TEAM_ID GitHub secret). A Team ID is
//   public — it is on the App Store listing — so it lives in code.
// - Bundle ID / Android package app.beech.beach: capacitor.config.ts.
// - Android SHA-256 fingerprints: the Play **app signing** certificates
//   (Play Console → App integrity), verified Nov 25-26, 2026 by
//   fingerprinting the certificates downloaded from the Console with
//   openssl. Three certs: the deployment certificate (what pre-Android-17
//   devices verify with) and the hybrid classical + post-quantum
//   certificates of the current quantum-ready signing key. The upload key
//   is deliberately NOT listed: it never signs an APK delivered by Play,
//   so it can never verify an installed app.
// If Play ever rotates the app signing key, update the list here (and
// re-register the new SHA-1s as Android OAuth clients, BACKEND.md).

/** Apple Developer Team ID (App Store Connect → Membership). */
export const APPLE_TEAM_ID = 'EP7RMU38ZM';

/** iOS bundle ID / Android package name. */
export const APP_BUNDLE_ID = 'app.beech.beach';
export const ANDROID_PACKAGE = APP_BUNDLE_ID;

/** SHA-256 fingerprints of the Play app signing certificates (see above). */
export const ANDROID_SHA256_FINGERPRINTS = [
  // deployment certificate (Google-generated, Nov 23, 2026)
  'F9:56:40:D9:51:7D:E8:50:EE:26:61:F0:DA:67:E4:86:02:39:8A:E7:DE:75:BE:9A:E1:3D:7B:EE:E3:80:94:57',
  // hybrid classical certificate of the quantum-ready signing key
  '91:53:C7:9D:B3:B5:83:26:48:74:AC:D4:C8:8A:E4:50:4A:FE:21:4E:39:70:2D:8C:90:3C:6D:52:AF:0F:60:87',
  // hybrid post-quantum certificate of the quantum-ready signing key
  '0F:5F:FA:84:14:CE:14:0D:CA:0C:6E:56:96:B5:EF:88:6E:B9:B7:93:4E:50:44:9F:5E:AD:01:93:08:6A:F0:E8',
] as const;

const appId = `${APPLE_TEAM_ID}.${APP_BUNDLE_ID}`;

/**
 * `apple-app-site-association` for one kind of host.
 *
 * - `'game'`: a link is a share/invite link only when it carries
 *   `?visit=` or `?invite=` — a plain link to the game (the front page,
 *   the guide) stays in the browser.
 * - `'shore'`: a beach page is `/:code` — exactly six letters and
 *   numbers. The shore's own six-letter pages (`/rising`, `/random`,
 *   `/submit`) are excluded first, so they keep opening in the browser;
 *   components are checked in order, first match wins.
 */
export function appleAppSiteAssociation(kind: 'game' | 'shore'): string {
  const components =
    kind === 'game'
      ? [
          { '/': '/', '?': { visit: '*' }, comment: 'Share link: ?visit=CODE opens that beach' },
          { '/': '/', '?': { invite: '*' }, comment: 'Invite link: ?invite=CODE opens the inviter’s beach' },
        ]
      : [
          { '/': '/rising', exclude: true, comment: 'Shore list, not a beach' },
          { '/': '/random', exclude: true, comment: 'Shore page, not a beach' },
          { '/': '/submit', exclude: true, comment: 'Shore page, not a beach' },
          { '/': '/??????', comment: 'Beach page: /CODE' },
        ];
  return JSON.stringify({ applinks: { details: [{ appIDs: [appId], components }] } }, null, 2);
}

/**
 * `assetlinks.json`: the same file on every host — the package and the
 * signing certificates don't vary by host.
 */
export function assetLinks(): string {
  return JSON.stringify(
    [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: ANDROID_PACKAGE,
          sha256_cert_fingerprints: [...ANDROID_SHA256_FINGERPRINTS],
        },
      },
    ],
    null,
    2,
  );
}
