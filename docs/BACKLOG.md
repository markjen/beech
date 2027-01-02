# Backlog

The single list of what's left to do, for the owner and for agents.

**How to use it**
- Add new items to the right section, as `- [ ] **Short title**: one or two
  lines of detail`. Add a date when it helps.
- When you start an item, move it to **In progress** and put your name (or
  "agent") on it.
- When it's finished, tick it and move it to **Done** with the date and commit
  or PR. Prune Done now and then; git keeps the history.
- Agents: read this before starting work. Update it in the same commit as the
  work. Never tick an owner task yourself.

## Owner: things only you can do

- [ ] **Open-Meteo plan for real weather** (2026-11-26): Open-Meteo's free
  API is for non-commercial use only, and beech sells things, so production
  needs a paid plan (the smallest is plenty: the server makes two requests
  every hour per instance). Put the key in Secret Manager as
  `beech-open-meteo-api-key` (readable by the game service's account), then
  set the Actions variable `OPEN_METEO_ENABLED=1`: the next deploy passes it
  as `OPEN_METEO_API_KEY` and the server uses the `customer-*` hosts. Until
  then it uses the free API.

- [ ] **Beech-buck packs in the stores** (docs/BEECH_BUCKS.md, "Owner tasks"):
  create the consumable products `bucks_10`, `bucks_30`, `bucks_50`,
  `bucks_100`, `bucks_200` ($0.99 / $2.99 / $4.99 / $9.99 / $19.99) in App
  Store Connect and the Play Console, the same SKUs in Xsolla's catalog, and
  Steam item ids 1101–1105. Update the store listings' in-app purchase
  wording. Once the new app is live, take the old item products off sale.
  (Server side done 2026-11-28: the server refuses new real-money purchases
  of the old item products. Still open: remove them from sale in App Store
  Connect, the Play Console, and Steam.)
- [ ] **Watch the trade-in economy**: free claw, vending and dig finds trade
  in at full value (your call, 2026-11-26). Check the `trade_ins` and
  `credit_ledger` totals after the first weeks.

- [ ] **Store products and payouts**: the Paid Apps agreement and banking on
  Apple, the payments profile on Google, then create the products and
  notification URLs. Step by step in MOBILE.md, "In-app purchases".

- [ ] **Xsolla account for web checkout**: Publisher Account, agreement,
  tax and payout; catalog SKUs = product ids; webhook URL; two secrets and
  the deploy-workflow lines. Step by step in
  [WEB_PAYMENTS.md](WEB_PAYMENTS.md), "Turning it on". Get the all-in fee
  in writing first. Then answer that doc's open questions.

- [ ] **Google Cloud project**: run the one-time `gcloud` setup in
  [GCP.md](GCP.md), create the OAuth web client ID, set the GitHub variables,
  then set `GCP_ENABLED=1`.
- [ ] **beechshore.com domain**: map it (and www) to the `beech` Cloud Run
  service and add the DNS records; the site already answers to it. Steps in
  [SHORE_SITE.md](SHORE_SITE.md), "Turning on the domain". Until then it is
  at `/shore` on https://play.beech.games, but shared links say
  beechshore.com. Store forms still need the shore-visibility wording; the
  privacy policy (https://beech.games/privacy.html) already covers it.
- [ ] **Apple Developer account**: team ID and an App Store Connect API key.
  Add them to the repo secrets listed in MOBILE.md.
- [ ] **Google Play listing**: the account, upload keystore, service account
  and first upload are done (AAB 1.0.0 build 1 on the internal track as a
  draft, via the release workflow — no manual upload was needed). Still
  manual in Play Console: listing text, content rating, data safety,
  target audience (13+), testers, promoting the draft. See MOBILE.md.
- [ ] **Steamworks Partner account & AppID**: register Jenerator Labs on
  Steamworks, complete tax/banking, pay the $100 Steam Direct fee for
  `STEAM_APP_ID` and Depot IDs, create a Publisher Web API Key (User Auth +
  Microtransaction permissions) in Secret Manager (`beech-steam-web-api-key`),
  and create a restricted Steam Build Account (`STEAM_BUILD_USERNAME`,
  `STEAM_BUILD_PASSWORD`, `STEAM_CONFIG_VDF`). See [STEAM.md](STEAM.md).
- [ ] **Create the Discord server**: the feedback channel for players.
  Server created 2026-11-23; its permanent invite
  (`https://discord.gg/y7EGw2yg2d`) is in PR #40 (draft) — tick this once
  that merges.

- [ ] **Open the merch store** (2026-11-27; docs/MERCH_STORE.md, "Turning
  it on"): Printful account + token, Stripe account + webhook, the four
  secrets in Secret Manager, `MERCH_ENABLED=1`, the `store.beech.games`
  domain mapping and DNS, the store origin on the Google OAuth client and
  the Apple Services ID. Test with `PRINTFUL_DRAFTS_ONLY=1` and Stripe test
  keys, then order one of each for real. Then a release note.
- [ ] **Sunglasses stock for the store** (2026-11-27; not a launch
  blocker): order logo sunglasses in bulk, send them to Printful
  Warehousing, set `MERCH_SUNGLASSES_VARIANT`. The sunglasses then come
  back as their own product; the set stays the five printed things.

- [ ] **Check the new merch lineup's placements with Printful drafts**
  (2026-11-28): with `PRINTFUL_DRAFTS_ONLY=1`, order one of each new
  product. In Printful's preview, check where the chest word, back square,
  side square, badge, the sweatpants' leg prints, the bucket hat's DTF mark
  and the wraps land, and the single-thread embroidery on the hat and
  beanie. Then add the live Stripe records for the new products.

## Owner decisions

- [ ] **Custom lots mockups** (2026-11-29): approve the mockup deck in
  [docs/ui-mockups/custom-lots/index.html](ui-mockups/custom-lots/index.html)
  (shop, placement, a finished lot, lot management, sand extension)
  before any development starts — the Custom lots item in "Up next" is
  blocked on this. Also decide what happens to non-sand inland rows
  players already own or placed, so the old system can be removed
  (trade-in value, refund, or auto-return to the bag).

- [ ] **Invite rewards** (2026-11-23): check the ladder (parasol,
  surfboard, extra beach at 3 friends, tiki torch, sandcastle, then
  starfish; 10 at most), "settled in = 3 guide steps", and the welcome
  parasol. All in `server/src/referrals.ts`. [INVITES_GUIDE.md](INVITES_GUIDE.md),
  "Decisions for the owner".

- [ ] **Inbox defaults** (2026-11-24): notes private, ratings off the
  leaderboard, gifts instant, push limits. Built with the defaults in
  [INBOX_NOTIFICATIONS.md](INBOX_NOTIFICATIONS.md), "Decisions for the
  owner"; also keep or drop the beach guide's coach card under the
  no-notes rule (it shows only the next step's name now).

- [ ] **Push notifications: keys and consoles** (updated 2026-11-26; the
  code is built and switches on per platform as each part is done): web
  (VAPID key in Secret Manager, two variables, the Cloud Scheduler tick),
  iOS (the APNs `.p8` in Secret Manager, two variables, the capability),
  Android (Firebase on `beech-prod`, the `GOOGLE_SERVICES_JSON` secret, the
  FCM role, a variable), then `NATIVE_PUSH=1` and a store release, and the
  Play Data safety form. The gcloud parts are one command each
  (`scripts/setup-push.sh web | ios | android`). Step by step in
  [INBOX_NOTIFICATIONS.md](INBOX_NOTIFICATIONS.md), "Turning on push:
  owner steps". Steam needs nothing.

## In progress

### VR (Meta Quest — WebXR, shared codebase)

- [ ] **Meta VR version of Beech (WebXR)**: plan in [VR_PLAN.md](VR_PLAN.md), tracking issue #263, work issues #264–#273 (VR-1…VR-10). Babylon.js WebXR in the Quest Browser first, then the Horizon Store as an immersive WebXR PWA — one TypeScript codebase shared with web/iOS/Android (same sim worker, same API client, same BCH1/BCH2 bytes). Two modes switchable: chair 1:1 on the beach + tabletop miniature ~1 m at ~1:32; free-fly 6DoF bridges them; hand tracking primary, controllers fallback. Target 72 Hz sustained, 90 Hz stretch, gated by the Phase 0 viewer spike (VR-1, 3–5 days, spec in [VR_PHASE0_SPIKE.md](VR_PHASE0_SPIKE.md) — in progress Nov 30, 2026, Mark's go-ahead 17:38 PT; on-device numbers still unmeasured). Unity rebuild is the future version, parked in [NATIVE_VR_PLAN_FUTURE.md](NATIVE_VR_PLAN_FUTURE.md) (issues #275–#284 closed as not planned).

### Firestore migration

- [ ] **Cloud SQL Postgres → Firestore migration**: plan of record in
  [FIRESTORE_MIGRATION.md](FIRESTORE_MIGRATION.md), tracking issue #330,
  execution approved by Mark 2027-01-01. Evidence gates (§12 of the plan)
  apply stage by stage; Stage 5 / D15 production cutover is its own
  decision. Stage 1 feasibility proof run 2027-01-01/02 on disposable
  staging database `fs-stage1-20270101` — report in
  [FIRESTORE_STAGE1.md](FIRESTORE_STAGE1.md); same-region latency/
  contention and sleepy staging-Postgres pricing still open.
- [x] **Migrator write path + partial-§8.3 verifier** (plan §8, PR #374;
  review blockers fixed in the follow-up PR): streaming keyset copy
  from a REPEATABLE READ snapshot to a target interface (in-memory fake
  in CI, BulkWriter for real Firestore), catalog/`--tables` validated
  before claim/wipe, run fencing via `_migration/meta` token hash,
  clean-target restart (`--wipe-first` / `--force-restart`; applier
  docs `shadowMeta/stream`, `shadowReceipts/*`, `meta/steamOrderSeq`
  exempt from sweep/wipe/verify-counts), derived counter/denorm pass
  (incl. `meta/steamOrderSeq` seeded past the largest migrated
  `steam_orders.order_id`), and the independent verifier (money
  component-wise, promo lifetime vs surviving uses, all 15 sentinel
  collections by owner, collection counts, counters, named
  runtime-shape fields, orphan-scan subset, blob count/bytes/sha256)
  with a redacted report artifact. CLI modes are explicit
  (`--dry-run` / `--write` / `--verify`); write/verify targets are
  allowlisted to `beech-staging` named databases — `beech-prod` and
  `(default)` refused structurally. Still open: the §8.3 verifier
  remainder (next item), GCS upload of non-sand BYTEA (docs carry
  content-addressed blob references), shadow, and cutover (D15).
- [ ] **§8.3 verifier remainder: per-doc hash rollup, per-doc blob
  attachment, full FK orphan scan** (PR #374 re-review): the verifier
  (`server/src/migrate/verify.ts`) has no canonical per-doc hash →
  per-collection rollup or target-side field comparison beyond its
  enumerated money/sentinel/counter/shape checks, so field corruption
  or a wrong field name elsewhere passes green; blob verification is a
  sha256:bytes multiset, so a blob reference attached to the wrong doc
  passes; the orphan scan is a named subset of FK-turned-references
  (header lists it), not every FK. Until this lands, a green verifier
  report must not be read as a §8.3 pass (plan §8.3,
  FIRESTORE_MIGRATION.md). Implement independently of the
  registry/transform (a mapper bug must not certify its own output),
  with seeded drift tests per check.
- [ ] **Staging rehearsal loop** (plan §8.3/§9): runbook + gated driver
  in [FIRESTORE_REHEARSAL.md](FIRESTORE_REHEARSAL.md) /
  `server/scripts/firestore-rehearsal.mjs` — local synthetic rehearsal
  (seed → dry-run → write → verify → idempotent re-run, timing JSON)
  runs with no cloud; cloud steps (fresh `fs-rehearsal-YYYYMMDD` DB in
  beech-staging, 25 composite indexes + 4 TTL policies from the
  `src/migrate/rehearsal.ts` manifest, migrator write+verify) are
  plan-only without `--execute-cloud` +
  `REHEARSAL_ALLOW_STAGING_MUTATION=<database>`. Still to do: execute
  3 cloud rehearsals incl. timed rollback/forward-recovery drills,
  DATA_BACKEND=firestore smoke on staging Cloud Run (serving wiring
  still pins Postgres), same-region latency/contention (D2), recorded
  max outage + abort deadline.
- [ ] **Terraform import: staging Firestore Stage 1 database + indexes**
  (2027-01-02): database `fs-stage1-20270101` and composite indexes
  `tradeIns` CICAgOjXh4EK / `creatorRoyalties` CICAgJiUpoMK were created
  via gcloud and are declared in `infra/staging/firestore.tf` (PITR
  disabled pinned to the live value; edition STANDARD is live but
  can't be declared on google provider ~> 5.0, which has no
  edition/database_edition argument) but not yet in
  Terraform state — no terraform binary on the agent VM. Run the three
  `terraform import` commands in that file, then **confirm a clean
  `terraform plan` before the next staging apply**; until then an apply
  would try to recreate the database/indexes.
- [x] **Remaining raw-SQL extraction waves 6–9 + merge extraction**
  (2027-01-01/02): audit in
  [FIRESTORE_REMAINING_SQL.md](FIRESTORE_REMAINING_SQL.md) — 230
  extractable / 82 saga-blocked / 1 offline sites at ratchet 313.
  Waves 6 pets (49 incl. leaderboard), 7 push+live+shore (38), 8
  admin remainder+ledger (47), 9a app gameplay part 1 (61, PR #369),
  and 9b final extractable remainder (35) extracted every extractable
  site; merge extraction + §5.1 freeze/job/session-generation
  hardening (migration 61) landed behind
  accounts.planMerge/executeMerge (PR #370; its app lock-loop site
  overlaps wave 9b's player-lock count by 1). Ratchet 313 → 5,
  then the §5.4 deletion/system-message sagas (migration 63:
  tombstone + deletion_jobs progress + cascade drain for
  accounts.deleteAccount/admin.deleteBeach, acceptance +
  ≤499-recipient fan-out batches for admin.sendSystemMessage,
  `store/pgDelete.ts`) extracted the last 4 saga sites and the
  migrations runner is now explicitly ratchet-excluded as offline
  schema tooling: **ratchet 0**. Firestore saga steps (merge +
  delete + fan-out) remain tracked gaps in stubs.ts.
- [x] **Firestore gaps wave: leaderboard/votes/link/allowance**
  (2027-01-02): inventory in [FIRESTORE_GAPS.md](FIRESTORE_GAPS.md) —
  53 Firestore gaps grouped by blocker; closed 8 bounded ones
  (leaderboard velocity writers + `expireRisingStars` expiry job,
  vote counter trio, link/unlink neighbor denorms, allowance lots;
  migrator derived pass + verifier cover the new counters).
  Remaining 45: saga mechanism (6), inventory-lot grant shape (17),
  GCS blob shape (10), search/counters/admin reads (12).
  Caveat: expiry caller wiring pending with shadow/cutover jobs —
  `expireRisingStars` has no tick caller yet, so recentStars does
  not self-maintain until that lands.
- [x] **Firestore blob wave: GCS refs + checkpoint/copy shapes**
  (2027-01-02): closed the 10 GCS-blob gaps (createSubmission/
  applyReview/submissionFile, merch createOrder/ownBeaches/
  printDesign, checkpoint/putCheckpoint/writeOnto/copyBeach) —
  content-addressed blob refs with generations
  (`server/src/store/blobStore.ts`, memory fake + GCS adapter),
  sand in `sand/current` subdocs, checkpoint counters +
  submission-rate window + meta legacy-id seqs maintained in-tx,
  migrator upload (`--blob-bucket=beech-staging-*`) and verifier
  per-doc attachment parity. Remaining 35: saga mechanism (6),
  inventory-lot grant shape (17), search/counters/admin reads (12).
  Caveats: no real GCS bucket yet (Terraform §11; adapter is
  fake-fetch tested, no staging upload run), orphan-object sweep
  still a cutover job, shadow blob/sand journaling still a gap.
- [ ] **Shadow stream enablement** (mechanism + bounded writer
  participation landed dark, migration 62, `server/src/store/shadow.ts`):
  `SHADOW_STREAM` defaults off; gift/trade-in/credit-shop buy/star/
  visit journal through `withShadowCommand` at their app.ts call
  sites only when the flag is explicitly on (snapshot pause answers
  503 retryable). Coverage inventory in
  `server/src/store/shadowCoverage.ts`: all 263 commands classified
  5 participating / 122 read-only / 136 gap writers with reasons
  (86 not-yet-wired, 12 external-effect, 10 saga, 9 secret-bearing,
  8 blob, 5 composition, 3 read-with-side-effect, 2 dev-only),
  asserted complete in `server/test/shadowWiring.test.ts`; dispatch
  table in `server/src/store/shadowDispatch.ts`. Synthetic contention:
  20 concurrent participating commands, contiguous seqs, ~68ms total
  (~3.4ms/command) on PGlite's single connection (floor; same test on
  real Postgres in CI). Enablement gate checklist — all required,
  none claimed: [ ] gap list empty (every writer participates,
  counter lock first; boundary fences only participants until then);
  [ ] Firestore dispatch forms for gift/trade/buy/visit (inventory
  lots; star landed) so replay doesn't stop at their first row;
  [ ] same-region staging contention/latency measurement (D2);
  [ ] shadow worker with no provider credentials + restricted IAM,
  separate shadow database in beech-prod (D13); [ ] snapshot
  boundary + backfill rehearsal; [ ] §7.4 soak gates (counts by
  command/outcome, zero unexplained money/privacy mismatches, zero
  missing commands, injected divergence detected). No production
  enablement until every box is checked.
- [ ] **Stage 2 gate remainder: unmodeled §6 saga invariants**
  (2027-01-02, PR #354 review): `AccountMergeSaga.tla` /
  `RefundSaga.tla` descope these explicitly in their headers and the
  STATE_MACHINES rows, so neither model alone discharges the Stage 2
  gate. Still to model (or otherwise evidence) before that gate:
  merge — MoneyConserved, IdentityResolves, HomeCodeResolves,
  NoRollbackAfterMoney, money-move atomicity, crash during a move
  step; refund — TombstoneWins atomicity, ValueConserved,
  fast-path-as-degenerate-schedule, crash during Apply.

## Up next (engineering)

- [x] **A dropped idle Postgres connection crashes the prod container** (2026-12-09, found by the repo-work GCP check): at 12:16:16 PST an idle pooled client lost its Cloud SQL connection ("Connection terminated unexpectedly", revision beech-00308-s9r), pg emitted 'error' on the pool, and with no listener Node exited the process (`Container called exit(1)` 12:16:18). Cloud Run restarted it within seconds — health 200 by 12:16:23, no 5xx recorded — but a busier moment would have dropped live requests. `createPgDb` (server/src/db.ts) never attached a `pool.on('error')` handler. **Resolved 2026-12-09 (PR #321): the pool absorbs idle-client errors, logs `db_pool_idle_error` at WARNING with only the pg error code/severity and pool counts, and pg-pool evicts the dead client so the next query reconnects; checked-out clients (withTransaction/withLock, whose idle listener pg-pool removes) get the same guard for the checkout and are released with the error so the dead client is destroyed. Regression tests in server/test/dbPoolError.test.ts drive the exported handlers with fake emitters (a mocked pg module does not survive the server suite's isolate:false). No TLA+ model change: no shared state or state machine is involved, only connection-pool error handling.**

- [x] **A fenced device never resumes editing on its own: `beachLive` 400s for your own beach** (2026-12-06, found while fixing PR #301): `BeachSync.pollViewer` (src/net/beachSync.ts:282) polls the holder's saves and takes the lease back when the holder goes quiet — but it calls `account.beachLive(st.code)`, and the signed-in `GET /api/beaches/:code/live` route (server/src/app.ts:4380) returns 400 `your own beach` when the code is the caller's own beach, so `beachLive` returns null and the poll returns early. The viewer test mocks the endpoint returning `{version: 1, live: false}` (tests/beachSync.test.ts:202), so it is green against a mock and broken against the real server — the same class of error as PR #301's first regression test. Consequence: once a save is refused 409 `lease` and the store fences, nothing un-fences automatically (no save succeeds while fenced, and `unfence()` only runs on bind / takeOver / claim / the viewer poll); the player is stuck in viewer mode until they take over manually or rebind. Fix: allow the own-beach live check (a route that runs `live.status` for the caller's own beach, or let `beachLive` use the public route for it) and add a server test that the endpoint answers for your own beach. **Resolved 2026-12-06: PR #320 — the signed-in live route now runs `live.status` for the caller's own beach too; the new server test drives the real server (live, then quiet past HERE_MS) and fails against the old 400.**

- [x] **Staging e2e smoke fails on every commit since staging-first went live** (2026-11-29): 9 consecutive failures of the Deploy staging workflow's e2e job ("E2E smoke against staging (anonymous play, no sign-in)") — eea0172, 058ab5d, 4d69e5b, ece7d56, e041801, 93042d0, f5d4370, 6ab7ede, 39a3978; no green staging run since the gate went live. The deploy job succeeds each time (staging is up); the smoke can't drive the game at all — dig doesn't change the sand, undo/redo do nothing, V/E/R chair controls dead, rock placement counts wrong — then the script crashes at scripts/smoke.mjs:339 because `window.__beech.info()` is undefined (two runs also had a TypeError reading 'tickMs', two a page.goto timeout). Identical across commits, so this is systematic (smoke vs. staging), not a feature regression. Consequence: the Deploy production gate blocks every prod deploy. Fix is a code/test change: find why the sim/debug hook doesn't answer the smoke's probes on staging. Evidence: Deploy staging runs 46285802100, 46286858731, 46287267383, 46288009757, 46288899639, 46289753119, 46290488109, 46291115446 all failed at the e2e step (plus eea0172); runs 46288636925 and 46287613193 were cancelled by rapid merges, not failures. Production is healthy on the previous build (health 200). 10th failure: Deploy staging run 46311736511 (d0832fe) — PR #251 fixed every gameplay probe (look, dig, undo/redo, build, bulldozer, chair dig/walk, tilt, rock place/undo/redo, phone settings all passed on staging) and the run failed only at the final page-errors check in scripts/smoke.mjs:334 on Google Sign-In noise: two `Failed to load resource … 403` lines plus `[GSI_LOGGER]: The given origin is not allowed for the given client ID` — the staging origin is not an Authorized JavaScript origin on the Google web OAuth client. This PR (smoke-gsi-tolerance) tolerates exactly that pair in the smoke, narrowly (a 403 is excused only when backed by an actual accounts.google.com 403 response). Google sign-in on staging itself is still broken until the owner adds the staging origin to the Google web OAuth client's Authorized JavaScript origins (owner portal step, not something the smoke can do). **Resolved 2026-11-29: Deploy staging run 46313817139 (0cd8493, PR #253) went fully green — first green staging run since the gate went live — and unblocked the Deploy production run 46314112611, which succeeded; prod health 200. The Google-sign-in-on-staging owner step above is still open.**

- [x] **Staging e2e smoke fails on a designed weather 503** (2026-11-30): Deploy staging run 46456285717 (95d0030, PR #260) failed only at the final page-errors check in scripts/smoke.mjs: every gameplay probe passed, but Open-Meteo was briefly unreachable so GET /api/weather returned 503 twice (16:01:35Z, 16:01:54Z, staging logs) and Chromium logged two "Failed to load resource ... 503" console errors. The 503 is by design (server/src/app.ts: the server answers 503 {error: "weather unavailable"} when the upstream is down; the client keeps the last report and the game plays on), but the smoke excused only Google Sign-In 403s, so the failure blocked the Deploy production gate for 95d0030. Fix (PR #261, branch smoke-weather-503): excuse a 503 resource-failure console error only when backed by an actual 503 response from our own origin's /api/weather, counted one-for-one, mirroring the GSI 403 tolerance. The 95d0030 staging e2e was re-run once weather was back up and went green; the prod deploy was re-run after that. Note the free Open-Meteo API is also the reason for the still-open owner item "Open-Meteo plan for real weather" above.

- [ ] **iOS release build fails: "Beech App Store" provisioning profile lacks Associated Domains** (2026-11-29): Release to stores run 46314399922 (0cd8493) failed at "Archive and upload to App Store Connect" with `Provisioning profile "Beech App Store" doesn't include the Associated Domains capability` / `doesn't include the com.apple.developer.associated-domains entitlement` (exit code 65, ** ARCHIVE FAILED **). The app has required the entitlement since PR #240 (058ab5d, 2026-11-29 08:45 PST) added `com.apple.developer.associated-domains` to `ios/App/App/App.entitlements` (applinks: play.beech.games, beech.markjen.com, beechshore.com) for Universal Links, but the stored App Store provisioning profile was never regenerated with that capability. Consequence: no new iOS build after the 2026-11-29 prod deploy, so no build newer than 50 exists for TestFlight. **Owner portal step: in the Apple Developer portal, enable Associated Domains on the Beech App ID, regenerate the "Beech App Store" provisioning profile, and update the stored profile used by the Release to stores workflow.** (Do not drop the entitlement to work around it — Universal Links for invite/visit links depend on it.)


- [x] **Thread the server clock through item-submission/shore tokens**
  (2026-12-31, found in PR #327 review): `server/src/itemSubmissions.ts`
  issues and verifies its 1-hour token on wall-clock `Date.now()`, but
  issuance gates on and caps by `sessions.expires_at`, which is stamped
  from `cfg.now`. In prod `cfg.now` is unset so the clocks agree; under a
  fixed test clock (e.g. liveBeach.test.ts at Nov 1, 2026) a shore/
  submission token cannot be minted once real time passes the fixed date
  + SESSION_DAYS, even though `requireUser`/`requireShoreAccount` now
  judge expiry on `cfg.now` (PR #327). Fix: pass the clock into
  `issueSubmissionSession`/`requireSubmissionSession` like merch's
  `MerchDeps.now`, and add a fixed-clock mint test. Test-clock only; no
  prod impact. **Resolved 2026-12-31: both take the clock from their
  callers (`cfg.now` in app.ts, shoreSite's `now`, threaded through
  `createRootApp` opts so the shore verify shares it); fixed-clock
  mint + shore/shore-account verify test in
  server/test/itemSubmissions.test.ts.**

- [x] **Apple sign-in on the web** (2026-11-26): added Apple JS SDK popup sign-in (`webAppleSignIn` in `src/net/account.ts`) to the web sign-in screen and Settings → connected sign-ins when `VITE_APPLE_CLIENT_ID` is set (`Dockerfile`, `deploy-gcp.yml`). Owner setup: create a Sign in with Apple Services ID for `play.beech.games` and set `vars.APPLE_CLIENT_ID` + include it in `vars.APPLE_CLIENT_IDS`.

- [x] **Sign in + link accounts on beechshore.com** (2026-11-27): the account page signs in with Google or Apple right there (`server/src/accountPage.ts`, `POST /account/auth/*` → game API `POST /shore-auth/*`, which verifies like `/auth/*` and mints a 1-hour shore token — the page never holds a game session), and links more sign-ins under the shore token (`POST /shore-account/identities`, same attach as the game). Owner setup before the buttons appear: add domain `beechshore.com` + Return URL `https://beechshore.com/` to the Services ID, add `https://beechshore.com` as a JavaScript origin on the Google web OAuth client, and set server env `GOOGLE_CLIENT_ID` / `APPLE_CLIENT_ID` (from `deploy-gcp.yml` vars).

Items marked **(model first)** change state the server keeps: they start
with their TLA+ spec ([STATE_MACHINES.md](STATE_MACHINES.md#model-first-workflow),
CLAUDE.md "Model first"). Gameplay ideas below get the same once they're
picked up.

- [ ] **Custom lots: placeable shops, boardwalks, playgrounds, sidewalks,
  roads** — **BLOCKED on Mark approving the mockups. Do not start
  development until the mockups are approved.** (2026-11-29, Mark: no
  static inland rows anymore, only beach sand extension.) The inland-row
  features become items you buy with beech bucks and place on the sand to
  build custom lots: a shop, boardwalk pieces, a playground, sidewalk
  pieces, a road — placed from the bag with a ghost preview, rotate and
  snap, and moved / removed / sold back afterwards. Sand extension stays
  the only way to grow a beach inland. Mockups first, in
  [docs/ui-mockups/custom-lots/index.html](ui-mockups/custom-lots/index.html);
  still to decide: pricing per piece vs per set, and whether lot items
  live in a new shop "Lots" tab or under "Beaches". See
  [INLAND_SECTIONS.md](INLAND_SECTIONS.md), now superseded.
- [ ] **Remove the static inland-row system** — follow-up to the custom-lots
  direction (2026-11-29): once custom lots ship, take out the old rows:
  inland-row rendering from beechshore.com's flat pictures (`drawRowsTop`
  in `server/src/beachImage.ts`, rows in the pictures' `?v=`), the rows
  editor (Manage → Beaches → inland sections), `SectionLayer` /
  `sectionShapes.ts` and the bundled `server/src/generated/sections.ts`,
  the server sections routes and `beach_sections`, and the catalog types
  other than sand. Keep the beach sand extension (leading sand rows make
  the beach's own grid deeper). **Do not start until Mark decides what
  happens to non-sand rows players already own or placed** (trade-in
  value, refund, or auto-return to the bag).
- [x] **Sandcastle builder: cycle tower selection from the keyboard** (2026-11-29, PR #252 merged as f413f10): Space
  adds a tower and selects it, but a keyboard-only player still cannot
  select an earlier tower — selection changes only by tapping, so the towers
  added first cannot be nudged or removed without a pointer. Add a key
  (e.g. [ and ]) to move the selection between towers.
- [x] **Little figure walking the waterline** (2026-11-29, PR #236): from the footprints
  line (Rose, Discord #feedback 2026-11-23). A small ambient figure
  strolling the waterline in chair view, leaving fading footprints
  behind it. A new render subsystem, not an item: pure-TS steering
  (`src/world/waterlineFigure.ts`), one merged low-poly mesh driven by
  the animal shader's gait weights plus a shader-faded print pool
  (`src/render/waterlineFigure.ts`), 2 draw calls, lazily imported.
- [ ] **Steam S6 (Storefront & launch)**: 2024+ Steam capsule & library
  assets, 1080p screenshots/trailer, Coming Soon page (≥14 days), and Valve
  Build Review (`public/privacy.html` already updated). See
  [STEAM.md](STEAM.md).
- [ ] **Release setup for native sign-in** (DevOps): Android and iOS OAuth
  clients, build env vars, the Info.plist URL scheme, the Apple capability,
  and server client IDs. Steps are in BACKEND.md, "Phone apps". Then test on
  real devices.
- [x] **Revoke Apple tokens on account delete** (2026-11-26): App Store
  guideline 5.1.1(v). Migration 41 stores the exchanged Apple refresh token
  and client ID on `user_identities`, and `DELETE /api/account` calls
  Apple's `/auth/revoke` (`server/src/auth.ts`, `server/src/app.ts`,
  `deploy-gcp.yml`). Owner setup: put the Sign in with Apple `.p8` key in
  Secret Manager as `beech-apple-auth-key` and set `vars.APPLE_AUTH_KEY_ID`
  and `vars.APPLE_AUTH_TEAM_ID`.
- [ ] **Store privacy forms** (DevOps): the wording is in MOBILE.md.
- [ ] **Promo codes on web card payments**: mirror codes into Xsolla and
  accept `order.promocodes` on `order_paid` (WEB_PAYMENTS.md, "Promo
  codes"). Only if Mark wants it (open question 2).
- [x] **Paid balls: country check** (2026-11-29; PR #241): paid claw and
  vending tries are refused in Belgium, where paid random items are banned
  (Gaming Commission 2018, Antwerp court Jan 2025), and the odds are now
  printed on the machines next to the price (Apple 3.1.1, Google Play
  Payments). The Netherlands is not blocked (Council of State 2022: loot
  boxes integrated in a skill-based game with non-transferable prizes are
  not standalone games of chance). The country is the client's locale
  region; the gaps (no server-verified geo-IP, no age signal for Brazil's
  under-18 ban) are in [PRICING.md](PRICING.md).
- [ ] **More prizes**: each pool item needs a catalog entry, a kind, a mesh
  and an icon; `tests/items.test.ts` keeps the pools and catalog in step.
- [ ] **TV**: test on a real Android TV (the D-pad navigation is built —
  arrows move focus, OK activates, Back goes back — but nobody has driven
  it with a real remote yet; leanback banner also untested). Add Chromecast
  / AirPlay casting for phones → TV
  (an in-app cast button needs a custom Cast receiver app — $5 console
  registration; tab casting from Chrome works today, see
  [CHROME_TV_CAST.md](CHROME_TV_CAST.md)).
- [x] **Push notifications (inbox V5, V6), and Steam** (2026-11-26):
  web push, APNs, FCM and Steam's own OS notifications, modelled in
  `specs/tla/Push.tla`; neighbor requests and accepts are pushed. Claims
  survive send rollbacks, expired sessions are skipped, and preference
  edits are serialized per player.
  [INBOX_NOTIFICATIONS.md](INBOX_NOTIFICATIONS.md), "Push: as built".
- [ ] **Push follow-ups**: try a real device on each platform once the
  owner setup is done (headless Chromium can't subscribe, so delivery is
  tested against a fake push service only).

## Ideas

- [ ] **Merch: a buyer's beach from the side** (2026-11-28): a side-view
  renderer (profile of their beach, items as line drawings on the ground
  line) for the side view tee, the bottle, the tumbler and the mug.
- [ ] **Merch: all-over panel items and Tapstitch** (2026-11-28): board
  shorts, swim trunks, the reversible bucket hat and fanny pack need art per
  panel template; Tapstitch's heavyweight line needs an order API (ask their
  Enterprise team) or hand-placed orders.
- [ ] **Store: Printful mockups, your beach on the towel, store links in
  the game and on beechshore** (docs/MERCH_STORE.md, "Not built").
- Model more state machines the same way: the app's BeachStore save
  pipeline (see STATE_MACHINES.md).

- Verify more with LemmaScript: item sizes need a different tool (they're
  floating point); see [VERIFICATION.md](VERIFICATION.md).
- [ ] Sand-castle bucket stamps as a fourth tool.
- [ ] Per-beach slope and sand-grain colour for the real beaches.
- [ ] More real beaches where a tide gauge is near enough. Reynisfjara,
  Lofoten, Navagio and Bora Bora were left out by the 70 km gauge rule:
  they need another tide source (e.g. FES2014 model constants).
- [ ] Weather, next: lightning flashes in a storm, wet-sand darkening after
  rain, and wind-blown sand or spray; the forecast's sunrise/sunset glow.
- [ ] A WebGPU compute path for the simulation on high-end devices.
- [ ] Seasonal sky (sun height already follows the date), and a meteor
  shower night.

## Done (recent)

- [x] **Get sim-worker stacks via worker-side reporting** (2026-12-02): follow-up to PR #293 — the worker `error` event fired at the Worker object carries `error: null` (WHATWG HTML spec, verified in headless Chromium), so no stack can ever arrive through the main-thread handler; the enriched report gives message + `filename:lineno:colno` + meta only. **Resolved 2026-12-02 (PR #294, diagnostics only):** an error listener in `src/sim/sim.worker.ts` now posts a `worker-error` message (`{message, stack, filename, lineno, colno}`) to the main thread, and `src/main.ts` reports it via a new pure helper `workerErrorMessageReport` in `src/net/telemetry.ts`, reusing `reportError` and the same `ua`/`beach`/`ready` meta — no server change needed. Reporting only: an uncaught error in the worker's `loop()` still halts the sim (no next `setTimeout` is scheduled) and nothing restarts it; the main-thread `error` event remains the fallback for errors the message can't reach (e.g. before `ready`), and both reports go through `reportError` with the same dedupe key, so the stack-less duplicate arriving second is normally dropped — a crash normally reports once, with the stack. The next `client_error` with `category: worker` and a `stack` field is diagnosable from the stack; triage the underlying failure from it.
- [x] **Diagnose the recurring "sim worker error" client_error** (2026-12-02): the client reports `client_error` with event "sim worker error" (source `sim.worker`, severity WARNING) about 1–2×/day — 3 occurrences in ~24h (Dec 1 09:57 PST on rev beech-00295-kmb; Dec 1 21:25 PST and Dec 2 09:39 PST on rev beech-00297-ljx) — but the payload carries no error message, stack trace, user agent, or beach/session id, so there is no repro and no file:line to fix. Enrich the sim-worker error report (actual error message/stack, user agent, beach/session id) so the next occurrence is diagnosable; then triage the underlying failure from the enriched reports. Evidence: beech-prod Cloud Logging, `jsonPayload.event="client_error"`, last ~24h; no 5xx and no `severity>=ERROR` lines in the same window, so this is client-side only. **Resolved 2026-12-02 (PR #293, diagnostics only):** the worker error handler now passes the event's message and `filename:lineno:colno` through, and attaches meta with the user agent, beach id, and whether the worker had ever sent ready — so the next occurrence says whether it died at load or mid-run. No stack arrives through this path: the worker error event carries `error: null` per the WHATWG HTML spec (verified in headless Chromium), so the Error pass-through is defensive only. Getting a real stack needs worker-side reporting — see the follow-up item in "Up next". No client session id exists yet, so none is attached. The underlying failure is still unknown; triage it from the enriched reports.
- [x] **Staging watchdog never ran its gh commands** (2026-12-02;
  PR #291): the watchdog (PR #290, Dec 1) has no `actions/checkout`
  step, so its first scheduled run (46932978115, Dec 2 09:21 PST) died
  at the `gh run list` EXISTING check with `failed to determine base
  repo: failed to run git: fatal: not a git repository` — the
  `gh api .../commits/main` call was fine (it names the repo), but the
  `gh run list` and `gh workflow run` calls did not. Fix: add
  `--repo ${{ github.repository }}` to both. Side note: only one
  scheduled watchdog run exists despite the `*/15` cron since Dec 1 —
  the schedule may only recently have become active.
- [x] **Sandcastle designs on the server (model first)** (2026-11-29;
  PR #255): a designed castle can be kept on the server under a name, so it
  follows the player across devices — the builder (signed in) has a Saved
  row to name and save the working design, tap a saved one to load it, × to
  delete it; the device copy still works offline. Model first:
  `specs/tla/Sandcastles.tla` (count check + upsert in one transaction under
  the player lock, upsert one statement so a stored design is always one
  saved whole), migration 53 (`castle_designs`, 20 a player, last write
  wins), `POST/GET/DELETE /api/castle-designs`, server-side design
  validation, reference model + transitions + limit-race replay + random
  walks. Named designs only: no sharing, no marketplace, no versioning
  beyond last-write-wins.
- [x] **Sandcastle builder: place towers from the keyboard** (2026-11-29;
  PR #249): Space adds a tower at the plot centre (or the nearest free spot
  to it) with the chosen shape and size, selected so the arrow keys can
  nudge it straight away; Delete removes it. The keyboard edits are pure
  functions in `src/world/castleDesign.ts` (`addCastleTower`,
  `nudgeCastleTower`, `removeCastleTower`, `findFreeTowerSpot`), tested in
  `tests/castleDesign.test.ts`. Also fixes the arrows never reaching the
  plot: the D-pad navigator (#219) swallowed them, so the canvas now
  carries `data-own-arrows` like the shop's tabs. Awaiting outside review.
- [x] **Sand 404 on /api/beaches/mine/<uuid>/sand** (2026-11-29; PR #248):
  not a stale/deleted/other-user ID — the beach was owned all along, it
  just had never been saved: a beach row is created with sand NULL
  (sign-in makes the home beach, POST /beaches/mine an extra one) and
  the first load 404s in sendBeach ("no saved beach yet"). The log
  proves it: two of the 404ing beaches got their first PUT /sand 200s
  minutes later. Fix is client-side: the backend skips the fetch when
  the ref says updatedAt is null on a first load (every sand write sets
  updated_at, so null means no sand yet); reloads still fetch. The
  server 404 stays: still correct for a genuinely unknown beach.
  Awaiting outside review.
- [x] **Walk across to your own beach** (2026-11-29; agent): when the
  view settles on one of your other connected beaches for about a second
  it becomes the live one, with a "Now on …" toast (`LiveAnnouncer` in
  `src/world/liveAnnounce.ts`, `BEACH_STORE.liveAnnounceMs`). The waves
  already followed the view; this announces the switch. Signing in is
  the starting point, not a walk. MULTI_BEACH.md phase 3. PR #246,
  awaiting outside review.
- [x] **Sandcastle mini-game: customize detailed sandcastles** (2026-11-29;
  PR #235): Dirt → Build a sandcastle opens a builder (towers, walls, moat,
  flag; Keep/Fort presets) and Place stamps the designed castle into the
  sand in one undo step. The design is kept on this device; the shop
  sandcastle (20 beech bucks, legendary) stays as is. No TLA+ model: no new
  server state — the stamp is the existing sand save. Follow-ups stay open:
  designs on the server (model first), towers from the keyboard.
- [x] **Invites: open in the apps** (2026-11-29; agent): Universal Links /
  App Links so `?invite=` and `?visit=` links open the phone apps — the
  server serves `apple-app-site-association` and `assetlinks.json` on the
  game hosts (`?visit=` / `?invite=`) and beechshore.com (`/CODE`); iOS
  claims the hosts in `App.entitlements`, Android has an `autoVerify`
  intent filter, and the Capacitor App plugin hands the URL to the web
  code, which reads the same codes (invite kept in `localStorage`, claimed
  after sign-in like a web link's). PR #240, awaiting outside review.
- [x] **More free items** (2026-11-29; agent; PR #237): the bucket (a Week
  2 vending prize) now stamps a round sandcastle where you tap and stays
  in your hand — it can no longer be placed as a pail. A beach umbrella
  is free in your bag: plain cream canopy, and it shades the sand under
  it with a shadow decal in the sand shader (`src/render/shadowSpots.ts`,
  at most 8 discs, offset away from the sun; parasols shade too).
- [x] **Pet Builder: make it yours, never make it ugly** (2026-11-28; agent):
  a small builder for every pet — Body × Face × Detail × Palette, 108
  combinations per species, all valid by construction, Monument Valley style
  (direction A Chubby Coral leads, C Peachy Friend approved, B Lavender Blob
  out). Octopus rebuilt as the reference (tall dome, curled tentacles, camo
  capped at 0.35). New nullable `appearance` TEXT column (migration 50), not
  the `variant` field. [PET_BUILDER.md](PET_BUILDER.md). All six species in
  v1 — PR #214 merged 2026-11-28.
- [x] **Live beaches, next: the save lease** (2026-11-29; PR #234): one
  saving device per beach — a per-beach lease (`sim_lease`, migration
  52), 60 s TTL renewed by the `/here` heartbeat and by saves, explicit
  takeover, 409 `lease` for a non-holder's save; the edit token no longer
  gates saves (restores still go through it, old apps still save through
  it). Model first: `specs/tla/BeachEditing.tla` gains the lease and
  `OnlyLeaseHolderWrites` (TLC: no error, 22,012,713 distinct states).
  SSE was not built: the 5 s viewer polls are 217 requests in the last
  24 h on play.beech.games — no cost evidence. See [LIVE_SIM.md](LIVE_SIM.md).
- [x] **Merch lineup, round 2** (2026-11-28; Mark): straight-on beach
  designs, the line mark, at-cost pricing per size from Printful's catalog,
  27 products. MERCH_STORE.md.
- [x] **More state machines and proofs** (2026-11-28; agent): TLA+ models
  of the claw and vending machines, buried finds, shop orders and refunds
  (app stores, Xsolla, Steam) and checkpoints, each with transition tests,
  replays and random walks (STATE_MACHINES.md). They found and fixed four
  bugs: same-millisecond pulls (migration 47), a refunded app-store purchase
  granted (`store_refunds`, migration 48), a Steam purchase charged but not
  granted after a cancel, and checkpoints over the limit. LemmaScript proofs
  of the referral ladder, the beach and checkpoint limits (`limits.ts`), what
  a save keeps (`objectsToSave`) and the app's restore check
  (VERIFICATION.md).
- [x] **Merch store** (2026-11-27; Mark): store.beech.games with the six
  beech things, the set, and your-beach tees and hoodies; Stripe Checkout +
  Printful, `specs/tla/MerchOrders.tla`. MERCH_STORE.md.
- [x] **Inland sections: just sand for now, and coin prices** (2026-11-27;
  Mark): only the sand extension is sold, at 50 beech bucks, in the shop's
  Beaches tab; the other types are hidden unless already in your bag. Prices
  (shop, rows editor, pier, copy sheet) show the gold coin instead of "bb".
  INLAND_SECTIONS.md.
- [x] **Inland rows on beechshore.com's pictures** (2026-11-27; Mark: "make
  pictures taller"): the thumbnail and the beach page's flat view are taller
  by the rows, drawn from the app's own shapes; the link-preview card stays
  1200×630. The rows are in the pictures' `?v=`. INLAND_SECTIONS.md.
- [x] **Copy: one order for the whole basket** (2026-11-27): already true
  since beech bucks. "Buy what's missing" is one `POST /store/buy { basket }`
  in bb, and real money only buys a pack, so there is no multi-product card
  order to build. COPY_BEACH.md's table marked as history.
- [x] **Admin system messages** (2026-11-27): one message to every inbox,
  pushed to those with "news" on, at most one a day, a retry never sends
  twice (`specs/tla/SystemMessages.tla`). Admin console → News.
- [x] **beechshore.com shows beaches caught up** (2026-11-27): a beach's
  page and pictures run the sea's catch-up first, like the game's read;
  picture URLs carry the sand's `version`. LIVE_SIM.md.
- [x] **Flaky e2e tests** (2026-11-27): the cause was SwiftShader drawing
  every frame on a CPU-only machine (a second device's sign-in: ~27 s, vs
  ~0.6 s without draws). The scripts skip draws unless asked for
  screenshots. Three stale tests fixed on the way: `live` (restore needs the
  page's edit token), `invites` (the invite's visit re-applied after
  sign-in), `copy` (the welcome toast's action, and Ben's first save).
- [x] **Pier deck vs storms and big tides** (2026-11-27): measured in the
  sim (a day's worst set, surf, the highest tide): 1.33 m of water under the
  seaward end, over the old 1.35 m deck. Raised to 1.65 m (ramp foot to
  22 m); `tests/pier.test.ts` keeps it clear.
- [x] **Inland sections: replace a row in place** (2026-11-27): **replace**
  on a row, then **→ type**. INLAND_SECTIONS.md.
- [x] **Copy sheet: a place for a new beach** (2026-11-27): the place picker
  shows for "+ a new beach", starting at the original's place; the copy
  sends `location`. COPY_BEACH.md.
- [x] **Stars and finds-today chips** (2026-11-27): the expanded status
  pane shows ★ (stars on the beach in view) and "finds n/3" (GET /pane).
- [x] **Push alerts** (2026-11-27): `beech: push tick failing` and `beech:
  many push sends failing` in `infra/monitoring.tf` (apply with
  `terraform apply`). OBSERVABILITY.md.
- [x] **Trade in several at once** (2026-11-27): select in the bag,
  `POST /bag/trade-in { lines }`, all or nothing (`TradeMany` in
  `specs/tla/SandBucks.tla`). BEECH_BUCKS.md.
- [x] **Promo codes give bonus beech bucks** (2026-11-27): `bucks` codes
  redeem on their own or with a web pack; `percent` codes give a bonus on a
  web pack; never a discount. Replaces account-loaded promos (#148).
  `specs/tla/PromoBucks.tla`, migration 43, GIFT_CARDS_PROMOS.md.
- [x] **Mystery boxes** (2026-11-27): Mark: "Mystery box is the same as
  vending machine." The vending machine's paid balls are the paid pull; no
  separate mystery box. The country check is its own item above.
- [x] **The palm fades after idle** (2026-11-27; Mark: "fade after 5
  seconds"): outside ambient mode, with the rail closed, the palm fades
  after 5 s quiet and stays tappable (`IDLE_FADE` in `src/config.ts`).
- [x] **Admin: suspend a sender's notes** (2026-11-27): 1/7/30/365 days,
  optionally hiding their shown notes, from the Reports tab; visits with a
  note are refused while it lasts. `specs/tla/NoteSuspension.tla`.
- [x] **Long-press to pick up and drag items** (2026-11-27): already built
  (`thingAt`/`dragging` in `src/main.ts`, `Gestures.grabAt` in look mode);
  `npm run e2e:sandbox` now checks it in look mode and with a tool picked,
  and the guide says how.
- [x] **Admin: trade-ins and debts** (2026-11-27): a Beech bucks tab in the
  admin console. BEECH_BUCKS.md, "Admin: the Beech bucks tab".
- [x] **Pier preview looks like a ghost** (2026-11-27): see-through
  (screen-door) and paler until placed. PIERS.md.
- [x] **Ratings on name tags** (2026-11-27): the shore walk's JSON carries
  each beach's average (from 3 ratings), shown with a shell in the shore
  bar while you look at someone's beach. INBOX_NOTIFICATIONS.md.
- [x] **Admin: referrals view** (2026-11-27): a Referrals tab in the admin
  console: totals, top inviters (with 24-hour and settled counts) and who
  invited whom, searchable. INVITES_GUIDE.md, "Admin: the Referrals tab".
- [x] **More guide steps** (2026-11-27): clear some sand, calm the waves
  (app-checked), try the vending machine and save a checkpoint
  (server-checked). 13 steps; the starfish bonus now needs all twelve
  but `invite`. INVITES_GUIDE.md.
- [x] **Inland beach sections** (2026-11-26): up to four rows behind each
  beach, eight types (sand, boardwalk, path, playground, road, storefronts,
  dune garden, picnic grove), 15 beech bucks each; an editor with a live
  preview; joins with linked neighbors; everyone sees them. Scenery only
  for now. `specs/tla/InlandSections.tla`, INLAND_SECTIONS.md.

- [x] **Your account on beechshore, S$, bag trade-ins, invite bonuses**
  (2026-11-26): `beechshore.com/account` with balance, history (the
  credit ledger), card top-ups, gift cards and gifting (both moved there)
  and invites (moved there); the shop shows "N sand dollars (S$)" and S$
  prices; long press in the bag to trade in (pick how many) or gift; the
  place bar lost its trade/gift buttons; invites give S$ 50 to both sides.
  BEECH_BUCKS.md, INVITES_GUIDE.md, `specs/tla/Invites.tla`.

- [x] **More real beaches, a place picker, and real weather** (2026-11-26):
  21 new beaches (34 in all), a searchable place picker with a map and
  regions, and live weather per place from Open-Meteo through
  `GET /api/weather` (sky, light, cloud, fog, rain or snow, and the swell).
  See STATUS.md, "Real weather".

- [x] **Pets: six species, movable** (2026-11-26): sand crab, sandpiper,
  octopus, harbor seal, sea turtle, dolphin; befriend for a quarter of the
  price in snacks; sold for sand bucks only (no store items); snacks float in the water; pets carried, put in the bag
  and placed on any of your beaches. [PETS.md](PETS.md), `specs/tla/Pets.tla`.
- [x] **Copy a beach** onto one of your own (2026-11-26): shore bar,
  beechshore.com and duplicate; buy what's missing or copy without them;
  copy counts and owner notifications. [COPY_BEACH.md](COPY_BEACH.md),
  `specs/tla/BeachCopy.tla`.
- [x] **Viewers' sand eases to each new save** (2026-11-26): someone
  else's beach in front of you blends from the drawn snapshot to the new
  save over 1 s instead of swapping, and things moved on a snapshot beach
  glide there (they used to stay put until the beach was rebuilt).

- [x] **Beach store, next** (2026-11-25): other people's beaches kept on
  the device (IndexedDB, by id, checked against the shore's save time) so
  reloads and re-anchors don't refetch them; the waves ease onto a beach
  from its snapshot's water instead of a one-frame swap
  ([BEACH_STORE.md](BEACH_STORE.md)). Also fixed `e2e:sandbox`, which read
  the sand before the hide-save and the first worker frame had landed.

- [x] **Game state machines in TLA+** (2026-11-25): snacks and pets,
  editing beaches and neighbor links modelled and checked with TLC, mapped
  to the routes, and tested without a browser (transition tests, replayed
  counterexamples, random walks against a model). Five races found and
  fixed ([STATE_MACHINES.md](STATE_MACHINES.md)).

- [x] **Free shop items** (2026-11-25): an approved creator item priced
  $0 is free (a Free button on every platform, granted by the server);
  "not for sale" is a separate admin checkbox (migration 28).

- [x] **Formal verification** (2026-11-25): LemmaScript skills vendored
  into `.claude/skills/`, Dafny + `lsc` installed at session start and in
  CI. Proved: the server's save and restore "within the bag" checks and
  the promo discount rules ([VERIFICATION.md](VERIFICATION.md)).

- [x] **Agent token savings** (2026-11-25): cloud sessions install a
  pinned rtk and the npm dependencies at start (`.claude/hooks/`), a Bash
  hook routes commands through rtk, and
  [AGENT_TOKENS.md](AGENT_TOKENS.md) sets the house style for small output.

- [x] **Saves within the bag** (2026-11-25): a save can't raise a thing's
  count on a beach past what you own less your other beaches (409
  `short`); what a beach already holds stays (given away, refunded,
  expired). The app saves its other beaches and retries once (a move
  across a seam), then reloads the saved beach.
- [x] **Flaky digFinds test** (2026-11-25): "three finds a day" starts at
  noon UTC, so it no longer crosses midnight.

- [x] **Server permissions audit** (2026-11-25): only a beach's owner can
  change it (`server/test/permissions.test.ts` tries every such call as
  someone else); catch-up is server-only (no app code imports it). Saves
  are now read by the server: non-beach bytes are refused, items are
  counted from the objects (not `X-Beach-Items`). Fixed the off-shore pet
  read and blocked people feeding a pet. Details in STATUS.md.

- [x] **Client beach state by id** (2026-11-25): no more active beach. A
  `BeachStore` keeps every beach's state in memory by id with LRU
  eviction; the waves follow the view onto whichever beach of yours is in
  front of you, handing sand and undo history over through the store; one
  save pipeline for all beaches. [BEACH_STORE.md](BEACH_STORE.md).

- [x] **Palm-first UI** (2026-11-25): only a palm at rest; one rail
  (Inbox, Hand, Dirt flyout, Bag, Store, View, Manage, Undo, ×); a
  top-left status pane (default / expanded with beaches in view / closed
  to an *i*); the Inbox hub (Inbox, Leaderboard, Starred, Visit by
  code); the Bag as a modal; Manage tabs Beaches, Checkpoints, Settings,
  Help; four-step wave strength; reverse isometric view. See STATUS.md.
- [x] **Palm-first UI, follow-ups** (2026-11-29, PR #233): stars and
  finds-today chips done 2026-11-27; no credit/sand-bucks chip (Mark,
  2026-11-26, the balance is only useful in the shop). Tap-the-sand-to-close
  done: a tap on the sand closes the rail like the × — unless that tap
  stopped a glide, in which case it only stops the glide (the next tap,
  at rest, closes). A drag pans, a tap with a tool in hand digs or places.
  See STATUS.md, "Tap the sand to close".
- [x] **Live beaches L1–L5** (2026-11-24): the sea keeps working while
  you're away. Owned things the sea carries out go back in the bag; the
  server catches a beach up on read (half tide cycles at its real place,
  14-day cap via `CATCHUP_MAX_GAP_DAYS`), keeps "Before the tide" first,
  and the owner sees "while you were away" with "Put it back as it was".
  Visitors see the owner's beach live (polling). [LIVE_SIM.md](LIVE_SIM.md).
- [x] **HUD and mobile menus** (#48, #49): grouped right-side controls,
  a help panel, separate beach settings, and scrollable bag and shop.
- [x] **Sandcastle molds** (#50): round and square towers shaped from the
  beach terrain, with existing sand and placement tools for customization.
- [x] **Adjacent beach editing** (#68): edit across linked beaches you own
  from one view.

- [x] **Free item: footprints** (2026-11-24, PR #81): a trail of
  footprints pressed into the sand — free and unlimited, kind
  `footprints`, behaviour `fixed`, 0.5–2.0 m, 3 variants, darker
  than dry sand so the trail reads as dips, with a matching trail
  in the shore pictures. The little figure walking the waterline
  from the same line did not ship with it (needs a character mesh,
  walk animation and fading footprints — a new render subsystem,
  not an item) and stays a to-do above.
- [x] **Footprints: drag to leave a trail** (2026-11-25): Kt22chute75
  asked on Discord #feedback to place footprints along a drag path
  instead of one tap at a time. Dragging with footprints in hand now
  lays one trail per stride along the path, each running in the
  direction of travel with its prints alternating across the joins
  (up to 100 trails per drag), and undo takes the whole drag back
  as one step (`src/world/footprints.ts`, grouped `placeObject`).
  A render of a dragged trail is in `docs/items/renders/footprints-drag.png`.
- [x] **Guide: full item catalog** (2026-11-24, PR #86): the user guide
  (beech.games/guide#catalog) lists everything you can place, grouped
  by how you get it — free, washed ashore, claw, vending (this week's
  set and past sets), shop with prices, extras — with rarity and a line
  on how each thing behaves. Groups are built at runtime from the claw
  pool, vending sets, shop products and free items; names, rarities and
  kinds the server can't derive live mirrored in
  `server/src/prizeNames.ts`, kept in step by `tests/items.test.ts`.
  Footprints (PR #81) is in the free list.
- [x] **Beechshore item submissions** (2026-11-24): signed-in uploads with
  versioned terms, an admin review queue, and 30% non-cashable credit on
  linked item sales. [Asset spec and publishing workflow](ITEM_SUBMISSIONS.md).
- [x] **Shop centrepieces: palm tree, lifeguard tower, bonfire,
  hammock, towel** (2026-11-24, PR #66): five new shop items — a palm
  tree (legendary, $2.99, the tallest of the five), a lifeguard tower
  (legendary, $2.99, with a cabin and a ramp), a bonfire (rare, $1.49,
  its flame glows like the tiki torch's), a hammock (rare, $1.49) and
  a beach towel (rare, $0.99) — five new kinds (`palmtree`,
  `lifeguardtower`, `bonfire`, `hammock`, `towel`), each the only item
  of its kind.
- [x] **Claw prizes: coral and coconut** (2026-11-24, PR #65): two new
  claw-machine prizes — a branching coral fragment (rare, tumbles like
  a shell) and a coconut (common, floats like a bottle, riding high).
  Each is the only item of its kind, so the kind palette is its look.
  Daily pool: common [conch, sanddollar, coconut], rare [starfish,
  coral]; odds and grab chances unchanged.
- [x] **Vending Week 2 "Beach day": beach ball, sandals, bucket**
  (2026-11-24, PR #62): Week 2 of the vending machine, from Mon
  2026-11-30 — a beach ball (common, floats), sandals (uncommon,
  tumble) and a bucket (rare, stands upright), three new kinds
  (`beachball`, `sandals`, `bucket`). A mixed set: three new items
  can't fill all four tiers, so Week 1 items fill the gaps (blue sea
  glass, pebble, spiral conch, green bottle, nautilus) and keep the
  3/2/2/1 shape; sunset starfish sits the week out.
- [x] **Wash-ashore finds: trash, seaweed, cowrie** (2026-11-24, PR #60):
  the sea now brings in a crumpled bright bottle or can (`trash`), a
  strand of seaweed (`seaweed`), and a spotted cowrie (`cowrie`, kind
  `shell`, rare) alongside shells, sea glass and driftwood — new kinds
  `trash` and `seaweed`, both tumble in the swash; trash is rarer than
  shells (8% of wash-ins) so the beach doesn't fill with it; at most 6
  wild things at a time, as before. All three are free and unlimited;
  pick one up and put it down and it's yours, listed in the bag's
  "Found" section through the generic found mechanism.
- [x] **beechshore follow-ups** (2026-11-24): read-only 3D visits for
  signed-out visitors (opening `?visit=CODE` for any public beach loads it and
  the public shore in 3D via `/api/public/shore`, `/api/public/shore/more` and
  `/api/public/beaches/:code`, strictly `isPublic`; off-shore beaches still
  require sign-in), migration 17 partial indexes (`beach_public_updated`,
  `beach_public_location`) for the lists and counts at scale, and per-IP rate
  limiting on uncached image draws (`60/min`, 429 with `Retry-After`, cache
  hits free). [SHORE_SITE.md](SHORE_SITE.md).
- [x] **Buried rocks keep their cover on reload** (2026-11-24): sand piled
  over rocks is now saved as a separate `cover` layer (`BeachObjects.rockCover`,
  `BeachSim.sandCover`, binary save format **BCH3** when any rock is buried —
  unburied beaches still write BCH1/BCH2 — and optional `cover` + rock `base`
  in `.beach.json`, docs/BEACH_FILE.md). `sanitizeObjects` also now preserves
  rock `base`. On load (`loadDelta`, `importBeach` + undo/redo), `cover` is
  subtracted to recover `under` before embedding rocks and added back on top,
  so buried rocks stay buried (and removing them afterward restores `under +
  deposit` cleanly), across grid tiers, checkpoints (`server/src/checkpoints.ts`),
  neighbor views (`applyRockCover`), and server thumbnails (`server/src/beachImage.ts`).
- [x] **Checkpoints C6, and the sandbox keeps its beach** (2026-11-24):
  each checkpoint has a small top-down thumbnail drawn on the device from
  its sand. The sandbox build (no accounts) now keeps the beach between
  visits (IndexedDB: saved a few seconds after a change and when the tab
  goes to the back) and has checkpoints on the device: save, restore (one
  undo step), rename, delete, export and import beach files
  (`src/net/localStore.ts`, `src/ui/localCheckpoints.ts`,
  `npm run e2e:sandbox`).
- [x] **A "found" collection** (2026-11-24): pick up something the sea
  brought in (hold on it) and put it down, and it's yours: no longer wild,
  marked `found`, saved, never taken back. The bag's "Found" section lists
  what you've kept from the sea and what you've dug up (`GET
  /api/dig-finds`), with how many were rare or better. Extended 2026-11-29
  (PR #238): the section is now a collection — one tile per findable item
  (washed in, in this week's set, or already dug up) with how many kept,
  rare finds first with their own line; dug-up counts come from the server
  with no cap. Design in [FOUND_COLLECTION.md](FOUND_COLLECTION.md).
- [x] **Ask from the shore** (2026-11-24): a beach at the end of a stretch
  (the walk shows a free side) whose matching side of yours is free has
  "ask to be neighbors" on its name tag; it sends the usual request
  (`NeighborView.askSide`, checked in `npm run e2e:shore`).
- [x] **Long-press to pick up and drag** (2026-11-24): hold still on a thing
  for 0.42 s (any tool, the look tool included) to pick it up, drag it, let
  go to put it down: one undo step (`BeachSim.moveObject`; rocks lift out
  of the floor and settle where they land). Moving first, or a quick tap,
  digs as before.
- [x] **Reload stale tabs** (2026-11-24): the build writes `version.json`
  and the app knows its own build; a web tab checks every 10 minutes and
  when it comes back to the front, and offers "a new version is ready ·
  Reload". A save refused as out of date (426) offers the same (in the
  phone apps: "update from the store"). Saves send `X-App-Build`, and the
  server logs which build was refused (`stale_app_save`). Server half
  (2026-11-29, PR #227): the server knows its own build (`BEECH_BUILD`, the short
  commit SHA, on `GET /api/version`) and refuses saves from a hosted client
  on an older build (426 `stale build`, `X-App-Hosted: 1`); packaged apps
  are never refused for their build. The deploy workflow stamps the same
  SHA into the web bundle (`BUILD_ID`) and the server, and the smoke test
  checks the two agree. Extended 2026-11-29 (PR #256): a refused save is
  kept on the device (`src/net/outdatedSaves.ts`) and the next load restores
  it and saves it again under the new build, and the Reload button saves
  first — so the reload no longer loses unsaved edits. A kept save is
  dropped when the server moved on since (another save, or a restore).
- [x] **One active editor** (2026-11-24): after an older instance overwrote
  Riley's beach over a restore, only one tab/device/app edits at a time.
  A per-user edit token (`edit_sessions`, migration 25), claimed when a
  beach is opened for editing; a new claim fences the older instances
  (their saves, restores, dig rolls and beach-roster edits are 409
  `fenced`; no token at all is 426). The fenced instance stops autosaving,
  turns view-only with a "Take over editing" banner, and learns it is
  fenced from a 30 s heartbeat or its next save. Design in
  docs/EDIT_SESSIONS.md; the no-epoch-header hole is closed by the token.
- [x] **Daily auto-save checkpoint** (2026-11-24): before a save overwrites
  a beach, if more than 24 h have passed since that beach's last auto
  checkpoint, the beach as it is now is kept — reusing the one auto slot
  (never a named slot, never a second auto slot), named `Auto-save
  YYYY-MM-DD`. A restore's "before restoring" copy is safe for a day after
  the restore, then the daily save may take the slot. A failed snapshot
  never blocks the save. Shown in settings → checkpoints as "auto-saved
  daily".
- [x] **Large-edit checkpoint** (2026-11-24): before a big edit lands for a
  beach, the beach as it is now is kept in the same one auto slot, named
  `Before big edit YYYY-MM-DD`. Large is a save reshaping ≥ 10% of the
  sand cells by ≥ 50 mm, moving ≥ 50 things, or changing the grid
  (thresholds in `server/src/checkpoints.ts`); the server diffs every save,
  and picking up a clearing tool (bulldozer, flatten, vacuum) snapshots
  first on the client, once per save. It fires even within a day of a daily
  auto-save and counts as the day's auto checkpoint. A failed snapshot
  never blocks the edit — it is logged and the app tells the player.
- [x] **API rate limiting** (2026-11-24): per client IP, 300 requests a
  minute on the API and 20 sign-ins; the stores' webhooks are exempt. 429
  with `Retry-After`.
- [x] **Unique items** (2026-11-24, finished 2026-11-29, PR #239): one owner
  in the whole game (`unique_items`, migration 16). A draw of one that's
  taken gives a rare instead; a gift moves the owner; an owner who deletes
  their account frees it. The bag shows "one of a kind · found by …", and
  the guide catalog names the first finder (or "never found yet"). A partial
  unique index on `inventory` (migration 51) is the backstop: at most one
  live row per unique item.
- [x] **Already built, tidied from the queue** (2026-11-24): more than one
  beach (MULTI_BEACH.md), the shop with App Store / Play billing and web
  checkout (PRICING.md, WEB_PAYMENTS.md), and keeping a beach off the shore
  (the on/off-shore switch on each beach).
- [x] **Spire spike on Riley's beach** (2026-11-23): a wall of overlapping
  rocks stacked its sand lifts without bound (each new rock's base was
  sampled from sand already lifted by earlier rocks) and taking the rocks
  off left the floor raised, so the leftover column — about 3.6 m on
  Riley's beach (GJPUDD) — was permanent and survived save/load. Fixed in
  `src/sim/objects.ts` (rock bases and `under` now come from the terrain
  with lifts stripped; removal rebuilds the floor from the untouched floor
  plus the rocks still there; `withoutRocks` peels exactly) and
  `src/sim/beachSim.ts` (loading an old save that holds stacked rocks — a
  rock whose centre sits at the height of another rock's dome — re-bases
  just those rocks and replaces the stacked lift in that cluster with the
  terrain estimate, so Riley's spire heals the next time her beach is
  opened; beaches without stacking, including rocks on piles and buried
  rocks, load exactly as saved). Regression tests in `tests/spike.test.ts`.

- [x] **Visitors and the inbox, V1–V4** (2026-11-24): signed-out visits
  to public beaches; the visitor card (shells, notes, gifts); the inbox
  with thanks, report and block; the note filter and limits; the admin
  Reports tab; visit-link sign-ups count as invites. Migration 24,
  `npm run e2e:inbox`. [INBOX_NOTIFICATIONS.md](INBOX_NOTIFICATIONS.md).

- [x] **Discord links** (2026-11-23, PR #40 draft): the Discord server is
  the feedback channel — "Talk to us" section + footer link on the
  landing page, footer link on the shore site, "Join our Discord" at the
  bottom of the in-game account panel. All three read the invite from one
  constant, `DISCORD_INVITE_URL` in `server/src/community.ts`. The URL
  there is now the server's permanent invite
  (`https://discord.gg/y7EGw2yg2d`); the PR stays a draft until the invite
  is confirmed.
- [x] **Production domains** (2026-11-23): game at https://play.beech.games,
  home page + guide + privacy at https://beech.games (landing), shore at
  https://beechshore.com (mapping + DNS still to do), admin at
  https://admin.beech.games. `beech.markjen.com` keeps working as a legacy
  host; `beechgame.com`/`beechgames.com` redirect to https://beech.games.
  See GCP.md.
- [x] **Privacy policy URL** (2026-11-23): https://beech.games/privacy.html
  (`public/privacy.html`, linked from the landing footer). Still to enter
  by hand: the Play store listing and Google's OAuth consent screen.
- [x] **Final app ID** (2026-11-23): `app.beech.beach` — the app is created
  in Play Console with it and AAB 1.0.0 build 1 is uploaded to the
  internal track as a draft; it can't change now.
- [x] **Default branch to `main`** (2026-11-23): already the default; the
  `github-pages` environment step is moot — Pages publishing was removed.
- [x] **beechshore.com, the public shore** (2026-11-23): server-rendered
  pages for every beach on the shore, drawn pictures for link previews,
  share buttons, cross links with the game. [SHORE_SITE.md](SHORE_SITE.md).

- [x] **Invites and the beach guide** (2026-11-23): a nine-step guide that
  teaches each mechanic (coach card, checklist, a common for each step, a
  starfish for all eight); invite links (`?invite=CODE`) with a welcome
  parasol for the friend, a one-tap neighbor ask, and a reward ladder for
  the inviter once the friend has done 3 guide steps (an extra beach at
  three friends). Items, not credit, so it works in the apps. Migration 23,
  `npm run e2e:invites`. [INVITES_GUIDE.md](INVITES_GUIDE.md).

- [x] **Performance checks in CI** (2026-11-23): `npm run perf` and the
  Performance workflow (main, pull requests, weekly) with budgets in
  `perf/budget.json`. [PERFORMANCE.md](PERFORMANCE.md).
- [x] **Checkpoints C1–C5 and beach files E1–E5** (2026-11-23): save named
  copies of any of your beaches and restore them onto any of them (strict, or
  without what the bag can't cover; undo; a restore elsewhere reloads other
  devices). Export and import of `.beach.json` files on the web and in the
  apps, the offline tool, and the two joined: export a checkpoint, import a
  file as a checkpoint, "Before import" kept automatically.
  [CHECKPOINTS.md](CHECKPOINTS.md), [BEACH_FILE.md](BEACH_FILE.md).
- [x] **2000 things a beach** (2026-11-23): profiled
  (`scripts/perf.mjs`), things drawn as GPU thin instances, the
  worker sends positions as a packed buffer and the roster only on change,
  resting things skipped; then the limit went from 400 to 2000, with old
  apps refused (426) rather than allowed to drop things. STATUS.md, "How much
  a beach holds".
- [x] **Say so when a beach is full** (2026-11-23): 400 things at most;
  placing a 401st is refused with a message, and a save that can't hold
  everything (or is too big for the server) says so.
- [x] **Web checkout through Xsolla** (2026-11-23): reviewed the PR 21 plan
  and built it — `POST /api/store/web-checkout`, the signed webhook
  (`order_paid` grants once, `order_canceled`/`refund` revoke, sandbox
  refused on live), `GET /api/store/web-orders/:id`, migration 15
  (`web_orders`, `purchases.store` allows `xsolla`), the web shop's card
  button and the return-from-checkout toast. Off until the Xsolla settings
  exist. `server/test/webCheckout.test.ts`.

- [x] **Admin console is its own app, and manages beaches** (2026-11-23):
  `/admin` and `/api/admin/*` are gone from the game server. The console
  is a separate Cloud Run service, `beech-admin` (`server/src/adminServer.ts`,
  `adminApp.ts`, `adminPage.ts`; Dockerfile target `admin`), on the same
  database. Nothing loads until a Google sign-in by an `ADMIN_EMAILS`
  account: an HttpOnly session cookie (`admin_sessions`, migration 14), the
  allowlist re-checked on every request, a CSRF header, and a nonce CSP.
  New Beaches tab: counts, search, a beach's details, and rename, hide from
  the shore, new code, part neighbors, clear the sand (undoable via a
  checkpoint) and delete a non-home beach. All actions are audited, and
  there's a new Audit log tab. The CLI gained `beach …` and `audit` and now
  takes `BEECH_ADMIN_URL`. Design in
  [GIFT_CARDS_PROMOS.md](GIFT_CARDS_PROMOS.md#admin-console). **Owner:**
  add the `beech-admin` URL (printed by the deploy's smoke test) to the web
  OAuth client's Authorized JavaScript origins.

- [x] **QA pass of main** (2026-11-23): neighbor name tags kept on screen
  and off the place card and tool column (`src/ui/tagPlace.ts`, tested);
  account panel rows no longer squeeze (visit box cut off, a beach's name
  forced into 3.2em, button labels on two or three lines); the settings
  actions wrap instead of squeezing; one × in the place bar while gifting;
  credit purchases are `shop` items, not `gift`.
- [x] **Gift cards, promos and credit on the web only** (2026-11-23): the
  iOS and Android apps no longer show the redeem box, the promo field, the
  credit line or "Buy with credit" (App Store 3.1.1 / Play payments
  policy); `codesAllowed()` in `src/net/shop.ts`.
- [x] **Bulldozer and vacuum can clear rocks** (2026-11-23): the dozer
  blade and the vacuum used to skip placed rocks (`sweepAt` had an explicit
  `kind === 'rock'` exclusion, "they're terrain") — now a rock in the path
  is swept back into the bag like any other placed item, on tap and on
  drag, and the dozer flattens the sand the rock was sitting on. Undo,
  redo and second-finger cancel put the rock back exactly: the rock's
  placed height is now stored on the object (`base`), the sand a swept
  rock lifts back is kept out of the stroke's undo delta, and cancel
  re-embeds swept objects before restoring the sand. The terrain rock —
  the non-erodible floor you can't dig below — is untouched.
- [x] **Gift cards and promo codes** (2026-11-23): gift cards are prepaid
  credit (16-char bearer codes, HMAC-SHA-256 under a pepper, shown once at
  issue, never stored); promo codes discount a server-side credit purchase
  (percent/fixed, per-product, usage caps, expiry, claimed atomically with
  the purchase). Admin console (then at `/admin`; now its own service) (Google sign-in + allowlist:
  markjen@gmail.com only) and CLI `scripts/beech-admin.mjs` (admin API
  token from the environment, hashed server-side). Design and setup in
  [GIFT_CARDS_PROMOS.md](GIFT_CARDS_PROMOS.md). **Before merging: create
  Secret Manager secrets `beech-admin-token` and `beech-gift-code-pepper`
  and set the `ADMIN_EMAILS` Actions variable, or the deploy fails.**

- [x] **Digging finds** (2026-11-23, 18ef11a): digging can turn up a buried item from
  this week's vending set at the vending odds (60/25/12/3) — server-side roll
  at the end of a real dig stroke (2 m travelled, or 1 s in place), 1 in 10
  good digs, at most 3 finds a day and one roll every 30 s, granted atomically
  to the bag and shown in a "You dug something up!" dialog (Keep it / Put it
  on the beach). Design in DIGGING_FINDS.md.
  Retuned 2026-12-01 (Discord #bugs, Rose: digging a lot and almost never
  finding anything): the chance roll, the 30 s cooldown and the 3-a-day cap
  are gone — digging fills a meter, one find per 15 m dug, remainder
  carried; the meter uses the sim's dig rates, so a ramp retune retunes it
  (root test keeps the server rates in step with BRUSH). No daily cap: that
  is Mark's call. See docs/DIGGING_FINDS.md.

- [x] **Bulldozer drag-flattens, dig/build/flatten faster**
  (2026-11-22, 3ad5ed4): one pass of the blade now flattens at any drag speed
  (flattenRate 120 → 300); dig/build rates up (rateStart 0.16 → 0.5,
  rateHeld 0.6 → 1.0, holdRamp 1.2 → 0.6 s) — 0.4 m dug in 0.67 s
  holding still (was 1.40 s), a 1 m/s drag digs 0.085 m (was 0.027 m).
  Retuned 2026-12-01 (Discord #bugs, Rose: a brief hold plunged too deep):
  rateStart 0.5 → 0.35, rateHeld 1.0 → 0.6, holdRamp 0.6 → 2.0 s — a
  half-second hold now digs 0.16 m (was 0.31 m), one second 0.32 m (was
  0.46 m), three seconds 0.49 m (was 0.61 m); a 1 m/s drag still digs a
  real trench at 0.062 m (was 0.088 m). See tests/digRamp.test.ts.
  Returning scooped-up items to the bag is the clearing tool's dozer mode
  (PR #17), which carries the sweep mechanism — this PR keeps only the
  rate tuning. New `tests/bulldozer.test.ts` (5 tests: one-pass flatten,
  faster dig/build timings, tuned-rate assertions).
- [x] **Shop**: store items (glow and sparkle on the beach), more than one
  beach (live on different devices at once), purchases checked with Apple
  and Google, a pricing plan (PRICING.md) (2026-11-23).

- [x] **Settings beach map: your beaches on a world map, west to east**
  (2026-11-23, 6b4f36d): `src/ui/beachMap.ts` plots each beach at its real lon/lat
  on a self-contained stylized SVG world map (no tiles); the settings list
  and favorites are ordered west to east; dots are tappable to open a beach.

- [x] **Clearing tool: dozer, flatten, and vacuum in one top-level tool**
  (2026-11-23, d07a043): the item tool only places now (its tap-to-pick-up is gone);
  a vacuum cleaner tool picks items up on a tap and vacuums the drag path on
  hold-and-drag; dozer, flatten, and vacuum live under one "Clearing" tool
  with a mode strip. Dozer and vacuum sweep through the same worker-side
  mechanism as the bulldozer PR (#16): objects are removed from the beach and
  the bag counts owned minus placed, so the return is automatic; rocks stay,
  wild strays are swept away but never credited; strokes are undoable.
- [x] **Claw machine can miss** (2026-11-22): the server rolls a grab after
  the draw — the claw keeps a common ball 80% of the time, a rare one 65%,
  a legendary one 40% (about 1 go in 4 comes up empty). Starter gifts always
  hold. A miss spends the go, wins nothing, and the claw lifts empty with an
  "It slipped out of the claw!" reveal naming what dropped. Grab chances are
  published (GET /pulls) and shown under the odds.
- [x] **Vending machine: one free ball a day from a weekly set**
  (2026-11-23, a6b20d1): server-side draws, common 60 / uncommon 25 /
  rare 12 / unique 3, one ball a day (UTC midnight). Week 1 "First light":
  Pink shell, Blue sea glass, Pebble / Spiral conch, Golden sand dollar /
  Sunset starfish, Green bottle / Nautilus (new kind). Sets are data in
  `server/src/vending.ts`; design and the weekly process in
  `docs/VENDING_MACHINE.md`.
- [x] **Special items look different from free ones** (2026-11-23): prizes
  sharing a kind with a free item used to render identically — only the
  name and rarity ring set them apart. Now each has its own colours and
  finish in `ITEM_LOOKS` (`src/palette.ts`): pink shell hot pink (pink is
  reserved for it — free shells are warm cream/tan/peach with no pink),
  golden sand dollar metallic gold with a gold glow and sparkles (free sand
  dollars stay pale cream), plus blue sea glass, polished pebble, spiral
  conch, sunset starfish, green bottle and a pearly nautilus. Same colours
  on the shore pictures and tinted icons in the bag; `tests/specialItems.test.ts`
  guards the palettes and the rendered pixels. No ids, rarities, odds,
  pools, prices or behaviour changed.
- [x] **Objects floating off Rose's beach** (2026-11-23): server refuses
  saves from the old 32 × 24 app; `fitWorld` repairs objects it shifted.
- [x] **Leaderboard of the most-starred beaches** (2026-11-23): a trophy
  button opens "All time" (stars now) and "Rising" (star velocity: this
  week's stars, halved every 2 days of age). Visit or star from each row.
  `GET /api/leaderboard`, migration 10 (`star_first`), `npm run e2e:leaderboard`.

- [x] **Chrome fullscreen + TV casting** (2026-11-22): the PWA manifest
  named `.webp` icons that were never shipped, so Chrome never offered to
  install — now the real 192/512/maskable PNGs, with `tests/pwa.test.ts`
  guarding them; one-tap "watch on TV" in settings (ambient + chair view
  + fullscreen). Packaged Chrome Apps are deprecated/removed, so the path
  is install the PWA, fullscreen, cast the tab — see
  [CHROME_TV_CAST.md](CHROME_TV_CAST.md).
- [x] **Observability** (2026-11-22): structured JSON request logs +
  log-based metrics, client error/perf reporting, a Monitoring dashboard,
  uptime checks and 5 alerts to markjen@gmail.com (branch
  `feat/observability`, commit f98ff9d, pushed; Terraform applied,
  all 17 resources live — see docs/OBSERVABILITY.md).
- [x] **Share your beach by link, and gift items** (2026-11-22):
  `?visit=CODE` opens that beach once signed in; copy-link button next
  to your code; Open Graph previews for shared links; `POST /api/gifts`
  moves one owned item to the owner of the beach with that code — instant,
  atomic, 20 an hour. Design and decisions in
  [SHARING_GIFTING.md](SHARING_GIFTING.md). Commit `6d05a46`.
- [x] **No notes in the game; a user guide, help and release notes on the
  website** (2026-11-23): `/guide` and `/guide/releases` on the production
  server (beech.games), with live odds; settings → "guide & help".
- [x] **beech.games landing page** (2026-11-23): the full home page at
  `beech.games` (server-rendered, `server/src/landingSite.ts`, Host-header
  routing in `rootApp.ts`; www 301s to the apex; no game API on the landing
  hosts; `/guide` still works there), previewable under `/landing` on every
  other host. Hero, what you do (numbers from the server constants), what's
  new (from the release notes), free in the browser now, phone apps coming —
  no store claims, no screenshots. Design and the DNS cutover in
  [LANDING_PAGE.md](LANDING_PAGE.md). The apex mapping exists manually; the
  DNS cutover in Squarespace is still to do.
- [x] **Claw rest is random, 5 min to 3 h** (shorter after a miss, longer
  after a win), replacing the doubling-to-a-day wait (2026-11-23).
- [x] **Claw starter gifts** (rare, shop item, extra beach after a day),
  the Deckchair, and the multi-beach design (2026-11-23).

- [x] **Phone fixes (#4, #5, #6); claw cooldown 5 min doubling to a day;
  bigger shells** (2026-11-22).

- [x] **Mutual neighbors on one global beachfront, with infinite scroll**
  (2026-11-22).

- [x] **Bulldozer; the sea 8 m further out; varied waves (sets, big
  sets, swell at an angle)** (2026-11-22).

- [x] **Look tool; walk the whole shore; home button; visit by code;
  favorites** (2026-11-22).

- [x] **Zoom in closer; choose item sizes** (2026-11-22).

- [x] **Free daily claw machine** (2026-11-22): server-side draws with
  published odds, one go a day, prizes (conch, sand dollar, starfish,
  message in a bottle) in the bag with counts.

- [x] **Chair view: walk along the beach, surf on the shore either side**
  (2026-11-22). Hold ‹ › (or Q/E) to walk the chair across your beach and
  your neighbors'. The static shore has a wet band and a foam edge driven by
  the same swell.

- [x] **Live neighbor sand** (2026-11-22): every 30 s the app checks
  `/api/neighbors` for newer saves next door and repaints in place. Paused
  in the background. Push (SSE) is possible later if 30 s feels slow.

- [x] **Shells, sea glass and flags; the sea washes things in** (2026-11-22).

- [x] **Native sign-in in the apps** (2026-11-22): Google (Android + iOS) and
  Sign in with Apple (iOS) through `@capgo/capacitor-social-login`. Facebook
  and Twitter SDKs are excluded. The Android debug build passes; device
  testing waits on the release setup above.

- [x] **Inventory: rocks and driftwood** (2026-11-22). Bag tray, place and
  pick up (undoable), rocks shape the flow and erosion, driftwood floats and
  strands, saved with the beach (BCH2), shown on neighbors' beaches. Item
  catalog and server `inventory` table ready for paid, limited and pulled
  items.
- [x] **Local weather along the shore** (2026-11-25): the sky and light
  follow the place of the beach in the middle of the view, blending between
  beaches; a settings switch pins one light instead. See STATUS.md.
- [x] **Animated diorama ↔ chair transition** (2026-11-22).

- [x] **Tilt and chair view, landscape and TV** (2026-11-22). Tilt the
  diorama (two fingers sliding up/down, right-drag, or R/F). The chair view
  (button or V) sits you on the sand facing an open sea to the horizon,
  shore continuing either side, real sun and moon. Ambient/TV mode (`?tv=1`
  or settings) hides idle controls and keeps the screen awake, with a full
  screen button. Android TV launcher support.
- [x] **Neighbors and Google Cloud backend** (2026-11-22): see BACKEND.md and
  GCP.md.
- [x] **Accounts and saved beaches** (2026-11-22).
- [x] **Real beaches, sun, moon and tides** (2026-11-22).
- [x] **Milestones M0-M7** (2026-11-22): see STATUS.md.
