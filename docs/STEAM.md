# Steam desktop release (Windows + Linux / Steam Deck + macOS)

Status: **S1–S4 engineering complete (runtime abstraction, `desktop/` shell, SteamPipe CI, Steam Auth + cross-platform linking, `ISteamMicroTxn` + refund sync, Achievements, Rich Presence, Gamepad API, privacy policy). Steamworks onboarding completed Dec 30, 2026 (identity + tax verified; $100 Steam Direct fee paid Nov 25, 2026) and the app exists: App ID `6041480`, free-to-play, depots `6041481` (Windows) / `6041482` (Linux), developer/publisher display name Jenerator Labs. Store page, content survey, achievements, Rich Presence, launch options (`beech.exe` / `beech-desktop`), EULA (no custom EULA) and VC++ redistributable are done and app data published; Coming Soon display is January 2027. Graphical assets/screenshots/trailer done Jan 1, 2027 (Store Presence checklist complete); Windows+Linux build `27848228` live on `default`; Publisher Web API key in Secret Manager, `STEAM_ENABLED=1` + `STEAM_SANDBOX=1` deployed to production. Remaining: sandbox test purchase + played-through-Steam 5 minutes, Valve store/build review, Coming Soon ≥ 2 weeks, then launch. macOS universal build added Jan 1, 2027 (CI artifact; Steamworks mac depot/store setup still to do — see Packaging). S5 (clean-machine Windows, Steam Deck & Mac beta testing) still to do.**

The Steam release bundles the Vite web build (`dist/`) in an **Electron + `steamworks.js`** shell under `desktop/`. It connects to the Cloud Run backend (`https://play.beech.games`), adds zero-friction Steam sign-in with cross-platform account linking, and routes in-game shop purchases through Steam Wallet (`ISteamMicroTxn`).

## Why Electron (over Tauri)

- **Identical WebGL2 + `RGBA32F` rendering across OSes:** Electron ships a pinned Chromium/ANGLE stack matching the browser where `beech` is developed and profiled (`scripts/perf.mjs`). Tauri relies on OS WebViews (WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux/SteamOS), where WebKitGTK has WebGL2 float-texture and Web Audio quirks and WebView2 + Steam Overlay / Proton is fragile.
- **Steam Overlay compatibility:** `steamworks.js` (`electronEnableSteamOverlay()`) hooks into Electron's continuous 60 fps Babylon.js render loop. A working Steam Overlay is mandatory for Steam Wallet microtransaction authorization.
- **Native SteamOS / Steam Deck support:** A native Linux x64 Electron depot runs directly on SteamOS without Proton overhead.
- **Toolchain:** Pure TypeScript/Node, matching the root app and `server/`.

## Architecture

### Desktop shell (`desktop/`)

- **`app://beech/` custom protocol:** Registers `app` as a privileged standard/secure scheme serving `dist/` instead of `file://`, so ES module Web Workers (`src/sim/sim.worker.ts`), relative `./` assets, `localStorage`, and `IndexedDB` behave identically to HTTPS. `app://beech` is included in `ALLOWED_ORIGINS` on the server (`server/src/server.ts`).
- **Steam initialization order:** `steamworks.init(APP_ID)` and `steamworks.electronEnableSteamOverlay()` run **before** `app.whenReady()` and before creating `BrowserWindow` (required on Windows 11 and Linux for overlay injection). Production builds call `steamworks.restartAppIfNecessary(APP_ID)` when `STEAM_APP_ID` is set.
- **Preload bridge (`window.beechSteam`):** Renderer runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. `desktop/src/preload.ts` exposes a narrow typed bridge (`BeechSteamBridge` in `src/platform/runtime.ts`):
  - `platform` (`win32` | `linux` | `darwin`) and `steamDeck` flag
  - `getAuthTicket()` → `steamworks.auth.getAuthTicketForWebApi('beech')`
  - `onMicroTxnResponse(cb)` → `MicroTxnAuthorizationResponse_t` callback
  - `unlockAchievement(id)` and `setRichPresence(key, value)`
  - `openExternal(url)` → opens `beech.games/guide`, Discord, and `beechshore.com` in the Steam Overlay browser (or OS browser) without navigating the game window away
  - `toggleFullscreen()`, `isFullscreen()`, `quit()`
  - `saveBeachFile(suggestedName, text)` → native OS Save dialog
  - `notify(title, body)` / `onNotifyClick(cb)` → inbox notifications as OS notifications while the game runs (Steam has no push service for games; docs/INBOX_NOTIFICATIONS.md)
- **Windowing:** Launches borderless fullscreen on Steam Deck (`SteamDeck=1` or `isSteamRunningOnSteamDeck()`). `F11` / `Alt+Enter` toggles fullscreen; Settings gains a **Quit** button on Steam. (Window size/position is not persisted yet.)

### Client runtime abstraction (`src/platform/runtime.ts`)

Replaces direct `Capacitor.isNativePlatform()` checks with `getRuntime()` (`'web' | 'ios' | 'android' | 'steam'`), `isSteam()`, `isMobileApp()`, and `isPackagedApp()`:

- **Service worker & update banner:** Disabled on Steam (SteamPipe delivers updates). A 426 stale-save response tells the player to update on Steam.
- **Shop (`src/net/shop.ts`, `src/ui/shop.ts`):** Adds `'steam'` mode. `codesAllowed()` is `false` on Steam (no gift card, promo code, or credit UI; no App Store / Play Store / Xsolla links).
- **Files & sharing:** Export uses `window.beechSteam.saveBeachFile()`; share copies the link to clipboard (with optional external open on `beechshore.com`).
- **Quality tier (`src/platform/quality.ts`):** Steam Deck exposes a touchscreen (`touch = true`); on Steam, quality tier follows the worker benchmark rather than locking out `high` for touchscreens.

## Authentication & cross-platform linking (S2)

- **Zero-friction Steam sign-in:** On boot, the Steam client requests a Web API auth ticket (`getAuthTicketForWebApi('beech')`) and sends `POST /api/auth/steam { ticket, name }` to Cloud Run. The server verifies it via `GET https://partner.steam-api.com/ISteamUserAuth/AuthenticateUserTicket/v1/` (checking `result === 'OK'`, `!vacbanned`, `!publisherbanned`), upserts the user, and returns a standard 60-day hashed bearer session. Because sign-in is automatic, the Steam store page does **not** need a "Requires 3rd-Party Account" warning.
- **Offline startup:** If Steam is offline or `play.beech.games` is unreachable, the client falls back cleanly to local IndexedDB storage (`src/net/localStore.ts`) instead of blocking launch.
- **Cross-platform account linking (`user_identities`, migration 18):** Moves `(provider, provider_sub)` lookup into a `user_identities` table so one `users.id` can hold Google, Apple, and Steam identities. Players who already play on web/iOS/Android generate a 10-minute 8-character link code in Settings (`POST /api/account/link-code`) and enter it on Steam (`POST /api/account/link { code }`) to share their beaches, inventory, purchases, neighbors, and checkpoints. If that account already has saved data it merges into the link-code owner's account instead of refusing — see "Merging accounts" below.
- **Attach a sign-in while signed in (`GET`/`POST /api/account/identities`):** Settings ("connected sign-ins") and the beechshore account page show the linked providers. While signed in, "link Apple" / "link Google" (native sheets on iOS/Android, Google's web button on the web; Steam's ticket on desktop) attaches that identity to the current account — verified by the server first, 409 if it already belongs to another account, idempotent if already attached. This is the flow that prevents split accounts: the second identity never creates its own account, so there is nothing to merge. The beechshore page is read-only for this (its short-lived token may call `GET /shore-account/identities` but not attach — attaching needs the provider's own sign-in sheet, which lives in the game). Attaching Apple on the web is not offered: the web has no Apple JS SDK / Services ID, so Apple attaches on iOS only.

### Merging accounts

Linking used to refuse any account that already had saved data (409). It now merges the two accounts instead (`server/src/accountMerge.ts`): `POST /api/account/link/preview { code }` shows what would happen first, and `POST /api/account/link { code, confirmed: true }` runs it. Settings shows the preview and asks before merging; an account with nothing saved still links straight away, no confirmation needed.

- **Survivor model:** the link-code owner's account survives; the account redeeming the code is absorbed and its user row deleted. The merge is one database transaction: everything moves or nothing does.
- **Moves:** beaches (the absorbed home beach is re-identified under a fresh id — a home beach's id *is* its owner's user id — and every beach-keyed reference follows it), inventory, purchases, checkpoints, guide steps, item submissions, creator royalties, gifts, gift cards, promo codes, unique items, bagged pets, blocks, dig state (only when the survivor has none), and the absorbed sign-ins (its `user_identities` rows move onto the survivor, so signing in with the absorbed provider lands on the survivor; its sessions are invalidated, and its push subscriptions end with them — devices re-subscribe on next sign-in).
- **Sums:** beech-buck credit and creator-credit debt add up; the credit move is written to `credit_ledger` as kind `'merge'` (migration 39), ref `merge:<absorbed id>`. Identical inventory rows fold and their quantities sum; batched inbox rows fold their counts into the survivor's matching rows.
- **Dedupes (survivor wins):** duplicate favorites and stars; a rating the survivor already left; referral invites where the survivor was already invited. A favorite/star naming the survivor's own home beach is discarded (you can't favorite your own beach).
- **Retires:** the absorbed `neighbor_code`; neighbor links/requests between the two accounts' beaches (you can't be your own neighbor); self-referrals (a row where the survivor invited the absorbed account, or vice versa). Referral rows the absorbed account invited are re-ranked sequentially above the survivor's own ranks.
- **Fills, never overwrites:** the survivor's blank name and missing email take the absorbed account's (a Google verified email only).
- **Refuses (409, naming the blocker, code not consumed):** a shared store transaction id or a shared credit-shop order id across the two accounts. In practice the schema's `UNIQUE` constraints make these unreachable; they are defense in depth. A merged account may end up over the 8-beach allowance — it is grandfathered, nothing is deleted.

## Monetization: Steam Microtransactions (S3)

- **Model:** Free-to-Play on Steam with the 5 beech-bucks pack products
  (`bucks_10` … `bucks_200`, `$0.99`–`$19.99`) from `server/src/products.ts`
  sold via Steam Wallet (`ISteamMicroTxn`). All prices clear Valve's ~$0.49
  minimum transaction threshold. Valve takes 30%. The old item products
  are off sale for real money and must never be sold on Steam.
- **Claw & vending machines:** Remain 100% free (no paid random draws).
- **Flow:**
  1. `POST /api/store/steam/init { productId }` creates a `steam_orders` row (`BIGSERIAL` numeric `order_id`, migration 19) and calls `ISteamMicroTxn/InitTxn/v3` (or `ISteamMicroTxnSandbox/InitTxn/v3` when `STEAM_SANDBOX=1`).
  2. Steam opens the Overlay for Wallet authorization and fires `MicroTxnAuthorizationResponse_t`.
  3. On approval, the client calls `POST /api/store/steam/finalize { orderId }`; the server calls `ISteamMicroTxn/FinalizeTxn/v2` and atomically writes `purchases` (`store = 'steam'`, `transaction_id = transid`) + `inventory`. On cancel, `POST /api/store/steam/cancel` marks the order canceled.
  4. Pending order IDs are stored in `localStorage` (`beech.pendingSteamOrders.v1`) and retried on next boot or shop open via `QueryTxn/v3` / `FinalizeTxn/v2`.
- **Refunds & chargebacks:** Steam does not push refund webhooks. A scheduled hourly job calls `ISteamMicroTxn/GetReport/v5` (`type=CHARGEBACK` / `GAMESALES`) and calls the existing `refund('steam', transid)` revocation helper for any refunded or charged-back transaction.

## Steamworks features & Steam Deck (S4)

- **Achievements:** Lightweight milestones (`FIRST_DIG`, `FIRST_NEIGHBOR`, `WALK_SHORE`, `CHAIR_VIEW`, `NIGHT_BEACH`, `CLAW_WIN`, `VENDING_PULL`, `BURIED_FIND`, `FIVE_BEACHES`, `CHECKPOINT_SAVED`).
- **Rich Presence:** Shows current beach ("Digging at Bondi", "Watching the waves at Waikīkī").
- **Steam Deck Verified target:** Add a lightweight Gamepad API adapter (`src/input/gamepad.ts`) + official Steam Input controller profile, verify UI legibility at `1280×800`, and ship a native Linux x64 depot.

## Packaging & SteamPipe CI (S5)

- `electron-builder` builds **unpacked directories** (`target: "dir"`) for **Windows x64**, **Linux x64 (SteamOS)** and **macOS universal** (`pack:mac`; Intel + Apple Silicon in one `beech.app`). SteamPipe handles compression and delta patching.
- **macOS signing:** no Developer ID signing or notarization — ad-hoc signing only (`identity: "-"`; `null` would skip signing and the universal merge would leave the app unsealed, which arm64 macOS refuses to launch). Steam downloads carry no quarantine attribute, so Gatekeeper does not block Steam-delivered builds. Notarization would only be needed for distribution outside Steam. The CI artifact is a tarball (`steam-depot-mac.tar.gz`) because upload-artifact strips executable bits/symlinks and would mangle `beech.app`; extract, then zip for manual depot upload. Verify the downloaded artifact launches on a clean Apple Silicon Mac (S5) before advertising macOS support.
- `scripts/set-version.mjs` also updates `desktop/package.json`.
- `.github/workflows/release-steam.yml` (manual `workflow_dispatch`) builds all three platforms as depot artifacts. Its SteamPipe upload job is gated on GitHub var `STEAM_PIPE_ENABLED=1` — deliberately separate from `STEAM_ENABLED` (server IAP config, already set) so enabling IAP never triggers a broken upload. Set `STEAM_PIPE_ENABLED=1` only once the restricted Steam Build Account secrets (`STEAM_BUILD_USERNAME`, `STEAM_BUILD_PASSWORD`, `STEAM_CONFIG_VDF`) exist **and** a macOS depot exists in Steamworks (depot order win/linux/mac must match `depot1/2/3Path`). Uploads go to the `staging` Steam branch; never auto-promotes to `default`. Until then, upload depot zips manually via Steamworks Web Uploads (as done for build `27848228`).
- **macOS Steamworks steps still to do:** create a macOS depot and add it to the store/devcomp packages → add mac launch option (`beech.app`) → enable macOS on the store page with system requirements (macOS 11+ universal; same CPU/RAM/GPU/storage as Windows) → upload the `steam-depot-mac` artifact zip to the mac depot → commit a new build containing all three depots and set it live → publish app data. Do this before submitting the build for Valve review if macOS is to be part of the reviewed build.
- Cloud Run config in `.github/workflows/deploy-gcp.yml` is gated on GitHub var `STEAM_ENABLED=1` (**set Jan 1, 2027**, with `STEAM_SANDBOX=1` for sandbox testing; remove/`0` for live purchases). The deploy adds env `STEAM_APP_ID` (`6041480`), `STEAM_SANDBOX` (only if non-empty), and secret `STEAM_WEB_API_KEY` from Secret Manager `beech-steam-web-api-key`. The gate existed so a deploy never named a secret that didn't exist yet. Staging deliberately has no Steam config (the desktop build points at production; the secret lives in the production project).

## Store assets & release timeline (S6)

Required 2024+ Steam graphical asset sizes (older dimensions are rejected):

| Asset | Dimensions (px) |
|---|---|
| Header Capsule | `920 × 430` |
| Small Capsule | `462 × 174` |
| Main Capsule | `1232 × 706` |
| Vertical Capsule | `748 × 896` |
| Library Capsule | `600 × 900` |
| Library Header | `920 × 430` |
| Library Hero (no text) | `3840 × 1240` |
| Library Logo (transparent PNG) | `1280 × 720` |
| Screenshots | ≥ 5 at `1920 × 1080` |
| App Icon | `184 × 184` JPG + `.ico` / `.png` |

**Compliance & lead times:**
- `$100` Steam Direct fee paid Nov 25, 2026; identity + tax verified Dec 30, 2026 (the 21-days-since-app-credit gate is already satisfied).
- Store page review (Valve estimates 2–3 business days), then publish "Coming Soon" — it must be visible ≥ 14 days before launch. Build review can take up to 14 business days.
- `public/privacy.html` already mentions SteamID and Steam persona name.
- UGC (beaches, first names, and beach names on the global shore and leaderboard; no chat; moderated via `beech-admin`) and in-app purchases are disclosed on the store page (content survey rated ESRB Everyone / PEGI 3 with In-Game Purchases and Users Interact descriptors; generative-AI disclosure answered Yes for pre-generated art/marketing, no live AI). Keep Apple/Google/Xsolla links out of the Steam listing and client.
- Before launch: disable `STEAM_SANDBOX` and release the reviewed build already set live on `default` for review (price stays Free).

**Steamworks state (Dec 30, 2026):**
- Done: app `6041480` (free-to-play), depots `6041481`/`6041482`, store page (Jenerator Labs, January 2027 Coming Soon display), content survey, the 10 achievements with icons (`FIRST_DIG`, `BURIED_FIND`, `CHAIR_VIEW`, `NIGHT_BEACH`, `WALK_SHORE`, `FIRST_NEIGHBOR`, `CLAW_WIN`, `VENDING_PULL`, `CHECKPOINT_SAVED`, `FIVE_BEACHES`), Rich Presence localization, launch options, icons, EULA/redistributable settings, app data published.
- **No `ISteamMicroTxn` item definitions to create:** Steamworks has no UI for pre-defining microtransaction items — item ID, description, amount and currency are supplied by the server in each `InitTxn` call. The packs are defined server-side in `server/src/products.ts` only:

  | `steamItemId` | Product | Price (USD) |
  |---:|---|---:|
  | 1101 | 10 beech bucks | 0.99 |
  | 1102 | 33 beech bucks | 2.99 |
  | 1103 | 60 beech bucks | 4.99 |
  | 1104 | 130 beech bucks | 9.99 |
  | 1105 | 280 beech bucks | 19.99 |

  The old item IDs 1001–1018 are retired — never sell them for real money.
- Done Jan 1, 2027: graphical assets/screenshots/trailer (dragged in manually; Steamworks graphical assets are drag-and-drop only), Windows/Linux depots uploaded and build `27848228` set live on `default`, Publisher Web API key (Microtransactions + General API permissions) stored in Secret Manager as `beech-steam-web-api-key`, GitHub vars `STEAM_ENABLED=1` + `STEAM_SANDBOX=1` set and production deployed with Steam env. Store Presence checklist complete; Game Build checklist down to played-through-Steam 5 minutes + in-game purchase completed.
- Remaining, in order: sandbox test purchase end to end (plus played-through-Steam 5 minutes) → macOS Steamworks depot/store setup + three-depot build (see Packaging) → submit store page and build for Valve review → publish Coming Soon after approval and wait ≥ 2 weeks → remove `STEAM_SANDBOX` for live purchases → launch.

## Milestones

- **S1:** Runtime abstraction (`src/platform/runtime.ts`), Electron + `steamworks.js` shell (`desktop/`), `app://beech` CORS origin, version script update.
- **S2:** `POST /api/auth/steam`, offline fallback, `user_identities` (migration 18) + 8-char cross-platform account linking.
- **S3:** `ISteamMicroTxn` server + client shop `'steam'` mode (migration 19) + `GetReport/v5` refund sync job.
- **S4:** Steam Achievements, Rich Presence, Gamepad API + Steam Deck `1280×800` verification.
- **S5:** Clean-machine Windows & Steam Deck beta testing. (The `.github/workflows/release-steam.yml` SteamPipe workflow itself was built in S1.)
- **S6:** Storefront capsules/screenshots/trailer, Coming Soon page, Valve review, and launch.
