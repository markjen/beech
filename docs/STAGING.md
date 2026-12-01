# beech — staging environment

Staging is a live copy of production in its own GCP project, for testing
end to end in a real environment before anything goes to production.
Every push to `main` deploys here first and runs e2e against it; only
then does production deploy the same commit (see "Promotion: staging
first, then prod" below). A pull-request branch can be deployed here by
hand to test before merging.

## URLs

| Service | URL |
|---|---|
| Game (staging) | https://staging.beech.games |
| Admin console (staging) | https://beech-admin-staging-kmjteyvcwa-uc.a.run.app |

(The game also answers directly at its `run.app` URL,
`https://beech-staging-kmjteyvcwa-uc.a.run.app`, and the admin
console at
`https://beech-admin-staging-887603268109.us-central1.run.app`.
The staging e2e smoke runs against the custom domain
`staging.beech.games`, not the `run.app` URL — the domain is an
authorized Google OAuth origin, so the Google Sign-In script loads
without the origin errors the `run.app` URL trips in the smoke's
page-error gate. See `.github/workflows/deploy-staging.yml`.)

## Promotion: staging first, then prod

The pipeline is: push → staging → e2e → prod. Production never
deploys a commit that staging e2e has not verified, and never a
different commit than the one e2e verified.

```
push to main
  └─▶ Deploy staging (deploy-staging.yml)
        ├─▶ deploy job: tests, build, deploy beech-staging +
        │   beech-admin-staging (SHA = the push)
        └─▶ e2e job (needs deploy): curl smoke + Playwright smoke
            against the live staging URL
              ├─▶ green ─▶ Deploy production (deploy-gcp.yml)
              │              gate job: staging conclusion == success
              │              on main, then deploys the SAME SHA
              │              (workflow_run.head_sha, pinned and verified
              │              against the checkout) to beech-prod
              └─▶ red ───▶ prod does not deploy; the gate job fails,
                           so the failure is visible as a failed check
                           on the prod workflow run (and the staging
                           run itself is red on the commit)
```

- **Same SHA.** The prod workflow is triggered by `workflow_run`
  from the staging workflow, so it receives the staging run's
  `head_sha`. It checks out exactly that SHA and tags the images
  with it, then verifies `git rev-parse HEAD` equals it before
  building. A push that lands on `main` while a staging run is in
  flight cannot leak a newer commit into the prod deploy.
- **Staging e2e is the gate.** The e2e job is separate from the
  deploy job, so its failure shows as its own failed check, and the
  staging workflow run's conclusion is `failure` — the prod gate
  job then fails and the deploy job never starts.
- **Flakes are retried in place, not re-run by hand (Dec 1, 2026).**
  The smoke step retries up to 3 times, 30 s apart: a real regression
  fails all three attempts and still blocks prod, but a transient
  failure (a cold runner, a slow frame, a one-off page error) no
  longer blocks prod for an hour — PR #289's head failed the smoke
  twice and passed on the third attempt with no code change. A flake
  that survives the retries, or recurs, is still a real signal:
  investigate the test or the code (see `scripts/smoke.mjs`, `dwell`,
  and the page-error stacks it prints on failure). The curl smoke
  polls until both endpoints report the revision just deployed, so
  the e2e never tests the previous revision during a traffic shift.
- **Watchdog for a lost push trigger (Dec 1, 2026).** The push that
  merged PR #288 produced no Deploy staging run at all (GitHub lost
  or delayed the push event) and staging had to be dispatched by
  hand. `.github/workflows/staging-watchdog.yml` runs every 15
  minutes and dispatches Deploy staging when the main head has no
  staging run at all. It never redispatches a failed run — a failure
  is a signal, not a trigger gap.
- **Branch dispatches never reach prod.** The prod workflow's
  `workflow_run` trigger is filtered to `branches: [main]`, so a
  `workflow_dispatch` of the staging workflow for a PR branch does
  not trigger production at all.
- **Manual escape hatch.** `deploy-gcp.yml` still has
  `workflow_dispatch`: it deploys the dispatched branch's HEAD.
  Use it only to (a) redeploy a SHA that staging e2e already
  verified (e.g. a failed prod deploy needs a retry after an
  infrastructure hiccup, with no code change), or (b) a production
  emergency where staging is unavailable and waiting would cause
  more harm than deploying unverified (say so in the run, and get
  the change through staging e2e right after). It does not bypass
  the `production` GitHub environment protection — the environment
  still applies, and the run is visible in Actions.
- **Prod's existing gates are unchanged.** The prod workflow still
  runs the web tests and the server tests (`npm run typecheck`,
  `npm test`) and its curl smoke test after deploying, and still
  deploys through the `production` environment. Staging e2e is an
  additional gate in front of it, not a replacement.

## How to deploy

- **Separate GCP project `beech-staging`** (number 887603268109),
  region `us-central1`, billing on "My Billing Account" — the same
  billing account as production, a separate project so nothing is
  shared.
- **Its own Cloud SQL** instance `beech-db` (`db-f1-micro`, 10 GB,
  daily backups), database `beech`, user `beech`, with a generated
  password in Secret Manager (`beech-db-password`). A beach created
  on staging never appears in production, and vice versa.
- **Its own secrets**: `beech-gift-code-pepper` and
  `beech-admin-token` are new random staging-only values, generated
  by Terraform — never the production values. (Rotating the pepper
  orphans unredeemed gift cards, and the admin token is the CLI's
  only credential, so staging must not share either with production.)
- **Its own identities**: runtime service account `beech-run`,
  deployer `beech-deploy`, and a Workload Identity pool/provider
  scoped by attribute condition to `markjen/beech` only. GitHub
  Actions deploys with short-lived OIDC tokens — no keys anywhere.
- **Same images, same shape**: the staging workflow builds the same
  Dockerfile targets as production (`beech` and `beech-admin`) and
  deploys services `beech-staging` / `beech-admin-staging` with the
  same env shape (`DB_SOCKET`/`DB_USER`/`DB_PASSWORD`/`DB_NAME`,
  `GOOGLE_CLIENT_IDS`, `ADMIN_EMAILS=markjen@gmail.com`).
- **Same code path**: the server runs migrations at startup under a
  Postgres advisory lock, exactly like production.

## What staging is NOT

- **Stripe is off.** Staging has no Stripe keys (test or live) and
  the game runs with web checkout disabled. Never copy the live
  Stripe keys from `beech-prod` Secret Manager into staging.
  See "Enabling Stripe test mode" below for the proper path.
- **No merch.** `MERCH_ENABLED` is unset; there are no Printful or
  merch-Stripe secrets in staging, and no merch orders can be placed.
- **No push.** No VAPID/APNs/FCM configuration, and no
  `PUSH_TICK_SERVICE_ACCOUNT` — web/iOS/Android push is not wired
  up in staging.
- **No scheduler ticks.** No Cloud Scheduler jobs: the push tick and
  the merch sweep do not run in staging, so nothing ticks, notifies
  or sweeps twice.
- **No monitoring.** No uptime checks or alert policies in staging
  v1 (production's `infra/monitoring.tf` was not copied).
- **No Firebase.** The Firebase project link / Android app / FCM
  pieces from production are not in staging.
- **`DEV_AUTH` is never set.** The server refuses to start with
  `DEV_AUTH=1` when `NODE_ENV=production` (and the Docker images
  set `NODE_ENV=production`), so there is no dev backdoor in staging.
  The `*-e2e.mjs` scripts that sign in with `signInDev` therefore
  cannot run against staging — see "E2E testing".

## How to deploy

### Automatic (on merge to main)

Push to `main` → `.github/workflows/deploy-staging.yml` runs the
`deploy` job (tests — web + server — builds both images, pushes them
to Artifact Registry in `beech-staging`, deploys both services), then
the `e2e` job (curl smoke + the anonymous Playwright smoke,
`scripts/smoke.mjs`, against the live staging URL). If both jobs are
green, `.github/workflows/deploy-gcp.yml` deploys the SAME commit to
production — see "Promotion: staging first, then prod" above. If
either job fails, production does not deploy.

### Manual (a PR branch, before merging)

Actions → "Deploy staging (Google Cloud Run)" → Run workflow →
pick the branch. That deploys the branch's code to staging so it can
be tested end to end before the PR merges. The workflow is gated by
the `GCP_STAGING_ENABLED=1` repo variable and runs in the `staging`
GitHub environment.

### By hand (what the workflow does)

```bash
# from the repo root, authenticated to GCP as an owner of beech-staging
export PROJECT=beech-staging REGION=us-central1 SHA=$(git rev-parse HEAD)
# Build (Cloud Build — no local Docker needed). The build config is a
# one-off for manual deploys (the GitHub workflow builds on the runner):
cat > /tmp/cloudbuild-staging.yaml <<'EOF'
steps:
  # DOCKER_BUILDKIT=1: the Dockerfile uses RUN --mount=type=secret, which
  # needs BuildKit (the classic builder fails on it).
  - name: 'gcr.io/cloud-builders/docker'
    env: ['DOCKER_BUILDKIT=1']
    args: ['build', '-t', 'us-central1-docker.pkg.dev/beech-staging/beech/beech:$_SHA', '--build-arg', 'VITE_GOOGLE_CLIENT_ID=$_GOOGLE_CLIENT_ID', '--build-arg', 'VITE_APPLE_CLIENT_ID=$_APPLE_CLIENT_ID', '.']
  - name: 'gcr.io/cloud-builders/docker'
    env: ['DOCKER_BUILDKIT=1']
    args: ['build', '--target', 'admin', '-t', 'us-central1-docker.pkg.dev/beech-staging/beech/beech-admin:$_SHA', '.']
images:
  - 'us-central1-docker.pkg.dev/beech-staging/beech/beech:$_SHA'
  - 'us-central1-docker.pkg.dev/beech-staging/beech/beech-admin:$_SHA'
EOF
tar --exclude=.git --exclude=node_modules --exclude=server/node_modules \
    --exclude=server/build --exclude=dist --exclude=android --exclude=ios \
    -czf /tmp/beech-staging-src.tgz .
gcloud builds submit /tmp/beech-staging-src.tgz --project=$PROJECT \
  --config=/tmp/cloudbuild-staging.yaml \
  --substitutions=_SHA=$SHA,_GOOGLE_CLIENT_ID=$GOOGLE_CLIENT_ID,_APPLE_CLIENT_ID=app.beech.beach.web
# (With Docker installed, `docker build` / `docker push` to
# $REGION-docker.pkg.dev/$PROJECT/beech/beech:$SHA works the same way.)
gcloud run deploy beech-staging --image "$REGION-docker.pkg.dev/$PROJECT/beech/beech:$SHA" \
  --region "$REGION" --allow-unauthenticated \
  --service-account "beech-run@$PROJECT.iam.gserviceaccount.com" \
  --add-cloudsql-instances "$PROJECT:$REGION:beech-db" \
  --set-env-vars "^;^DB_SOCKET=/cloudsql/$PROJECT:$REGION:beech-db;DB_NAME=beech;DB_USER=beech;GOOGLE_CLIENT_IDS=$GOOGLE_CLIENT_IDS;GOOGLE_CLIENT_ID=$GOOGLE_CLIENT_ID;APPLE_CLIENT_IDS=$APPLE_CLIENT_IDS;APPLE_CLIENT_ID=$APPLE_CLIENT_ID;ALLOWED_ORIGINS=capacitor://localhost,https://localhost,app://beech" \
  --set-secrets "DB_PASSWORD=beech-db-password:latest,GIFT_CODE_PEPPER=beech-gift-code-pepper:latest" \
  --cpu 1 --memory 512Mi --concurrency 80 --min-instances 0 --max-instances 10
# Point the game's own links at staging (the defaults point at production):
URL=$(gcloud run services describe beech-staging --region "$REGION" --format 'value(status.url)')
gcloud run services update beech-staging --region "$REGION" \
  --update-env-vars "GAME_URL=$URL,SHORE_URL=$URL/shore,LANDING_URL=$URL/landing"
# then beech-admin-staging the same way (see deploy-staging.yml),
# with BEECH_APP_URL set to the beech-staging URL.
```

## E2E testing against staging

What actually runs against staging, and what cannot:

| Check | How | Status |
|---|---|---|
| `GET /api/health`, `GET /`, `/landing` contains "a quiet place by the sea", `/shore` works, admin `/health` 200, signed-out `/api/me` 401 | the workflow's `e2e` job (curl), or by hand | runs on every deploy |
| Anonymous play: app boots, frames flow, a mouse dig changes the sand, undo/redo | `SMOKE_URL=<staging URL>/ node scripts/smoke.mjs` (headless Chromium) — the workflow's `e2e` job | runs on every deploy (see the caveat below) |
| Signed-in flows (`scripts/*-e2e.mjs`: accounts, beaches, neighbors, invites, …) | they sign in with `signInDev`, which needs `DEV_AUTH` — refused in staging. They run locally (`npm run e2e` against `npm run server:dev`) | **cannot run against staging** |
| Google sign-in on staging | the `https://staging.beech.games` origin was added to the web OAuth client's Authorized JavaScript origins Nov 29, 2026 (see "Remaining manual steps" below) | origin added — verify by hand |

So the honest staging e2e story is: curl smoke + anonymous Playwright
play on every deploy, signed-in flows locally, and real Google sign-in
by hand (the OAuth origin is added — it still needs a by-hand check).
Do not enable `DEV_AUTH` or
any test backdoor to make the e2e scripts pass — that would defeat the
point of a production-like staging.

### What the first staging verification actually showed (Nov 29, 2026)

- **Curl smoke: 8/8 pass** against the live staging services
  (`/api/health` → `{"ok":true}`, `/` 200, `/landing` contains "a
  quiet place by the sea", `/api/admin/me` 404, `/shore` contains
  "Every beach on the shore", admin `/health` → `ok`, admin `/`
  contains "beech admin sign-in", admin `/api/me` 401). Server logs
  show `database_ready` with schema 50 on both revisions and no
  ERROR entries.
- **Playwright smoke: partial, with a known environment caveat.**
  The full `scripts/smoke.mjs` does not pass reliably in this VM —
  but it fails the same way against a local `vite preview` build of
  the same code, so the failures are the VM's, not staging's: under
  SwiftShader software rendering on 1.5 shared CPUs, the
  drag/animation-timing checks flake (one-finger touch dig, mouse
  dig, undo/redo, chair-view V/E all failed locally too, while the
  build tool, bulldozer, look tool and second-finger cancel passed).
  Against staging specifically: the app boots (`body[data-ready]`),
  audio starts, the look tool moves the view without touching the
  sand, and a targeted build-tool check raised the sand 0.00 →
  16.64. One staging run also hit a 30 s timeout clicking the Dirt
  tool button (element never "stable" under the slow renderer) —
  the same timing class as the local failures. The authoritative
  `smoke.mjs` run is therefore the one in GitHub Actions
  (ubuntu-latest, no egress proxy, hardware-ish rendering), which is
  the run that gates production. If it flakes there, that is a real
  signal — the workflow now retries the smoke in place (see "Flakes
  are retried in place" above), and a flake that survives the retries
  or recurs gets investigated in the test or the code, not re-run
  by hand.
  (Local note: this VM reaches staging only through its egress
  proxy, which MITMs TLS; Chromium there needed a local CONNECT
  forward proxy plus `--ignore-certificate-errors`. None of that is
  in the repo or the workflow — it was a local verification crutch.)
- **Isolation:** staging is a separate Cloud SQL instance
  (`beech-staging:us-central1:beech-db`); the staging server's logs
  show it connected there and migrated it (schema 50). Production's
  instance was never connected to during staging work and is
  untouched. A beach created on staging cannot appear in production
  — structural, not a hope. (No signed-in beach was created on
  staging during verification, because that needs Google sign-in,
  blocked on the OAuth step above.)

Isolation check (run after the first deploy): create a beach on staging
and confirm it does not appear in production. The staging database is
a different Cloud SQL instance, so this is structural, not a hope —
but verify it once by listing beaches on staging only (never write to
production to test this).

## How to promote to production

Staging is the pre-prod check, not a deployment source — and since
the promotion flow (see above), it is also the gate. The flow is:

1. Open the PR, deploy its branch to staging (workflow_dispatch),
   test it there.
2. Merge the PR to `main` — the staging workflow deploys `main` and
   runs e2e against it; only if that run is green does the
   production workflow deploy the same commit to `beech-prod`.
3. If staging fails after a merge, fix it on a branch and repeat —
   production is never deployed from staging, only from `main`, and
   only a commit staging e2e verified. (The one exception is the
   manual prod `workflow_dispatch` escape hatch, documented under
   "Promotion" above.)

There is no database promotion: staging data stays in staging.
Migrations run at startup on both, so schema moves with the code.

## Costs

Staging is small and mostly scale-to-zero:

- Cloud SQL `db-f1-micro`, 10 GB: ~$10/month (the only always-on cost).
- Cloud Run: scales to zero, ~$0 at staging traffic (same 1 CPU /
  512 Mi game, 256 Mi admin as production).
- Artifact Registry: a few GB of images, ~$0.10/GB/month.
- Secret Manager: 3 secrets, ~$0.

Expect roughly **$10–12/month** total.

## Infrastructure (Terraform)

`infra/staging/` is a separate Terraform root modeled on `infra/`
(production). It has its own backend bucket
(`beech-staging-tfstate`) and state — it never touches `infra/` state
or any `beech-prod` resource. What it creates: the APIs, the
Artifact Registry repo, the Cloud SQL instance + database + user,
the three secrets (db password, gift pepper, admin token), the two
service accounts, and the WIF pool/provider. The Cloud Run services
are created by the deploy workflow, not Terraform — same as
production.

```bash
cd infra/staging
# no application-default credentials on this VM (Dekki precedent):
export GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token)
terraform init -backend-config="access_token=$GOOGLE_OAUTH_ACCESS_TOKEN"
terraform plan
terraform apply
terraform output   # values for the GitHub variables below
```

The GitHub Actions variables for staging (all public identifiers, no
secrets) — set with `gh api repos/markjen/beech/actions/variables -f
name=... -f value=...`, or in Settings → Secrets and variables →
Actions → Variables:

| Variable | Value (from `terraform output` unless noted) |
|---|---|
| `GCP_STAGING_ENABLED` | `1` |
| `GCP_STAGING_PROJECT_ID` | `beech-staging` |
| `GCP_STAGING_REGION` | `us-central1` |
| `GCP_STAGING_WIF_PROVIDER` | `wif_provider` output |
| `GCP_STAGING_DEPLOY_SA` | `deploy_service_account` output |
| `GCP_STAGING_RUNTIME_SA` | `runtime_service_account` output |
| `GCP_STAGING_SQL_INSTANCE` | `sql_connection_name` output (`beech-staging:us-central1:beech-db`) |
| `GOOGLE_CLIENT_ID` | shared with production (the OAuth web client ID) |
| `GOOGLE_CLIENT_IDS` | shared with production (web + iOS client IDs) |
| `APPLE_CLIENT_ID` / `APPLE_CLIENT_IDS` | shared with production |
| `ADMIN_EMAILS` | `markjen@gmail.com` |

## Remaining manual steps

These need Mark (or a browser session with the right logins). The
custom domain (§1) is done; §2 and §3 below are still open:

### 1. Custom domain: `staging.beech.games` — done Nov 29, 2026

The domain is live: the Terraform domain mapping was created, the
Squarespace CNAME `staging → ghs.googlehosted.com` was added, and
`https://staging.beech.games` was added to the web OAuth client's
Authorized JavaScript origins (Google Cloud Console → APIs &
Services → Credentials → the web client
`650382817342-69g4u7agreiik2l1fqpvdqlkibsv3es4`), next to
`https://beech.games` and `https://play.beech.games`. The staging
e2e smoke runs against this domain. The game still answers directly
at its `run.app` URL too, but that origin is not an OAuth origin,
so Google sign-in there fails at the origin check.

The admin console gets the same treatment when wanted:
`terraform apply -var admin_custom_domain=admin-staging.beech.games`,
then the DNS records, then add that origin to the OAuth client too.

### 2. Stripe test keys (optional, later)

Staging Stripe stays off until real test-mode keys exist. To enable
it, in the Stripe Dashboard (test mode) create a restricted key (or
use the account's test secret key) and a test webhook endpoint for
the staging URL (`https://<staging>/api/store/stripe/webhook`), then:

```bash
gcloud secrets create beech-stripe-game-secret-key --project beech-staging \
  --data-file=- <<<"<test secret key>"
gcloud secrets create beech-stripe-webhook-secret --project beech-staging \
  --data-file=- <<<"<test webhook signing secret>"
gcloud secrets add-iam-policy-binding beech-stripe-game-secret-key \
  --member="serviceAccount:beech-run@beech-staging.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor" --project beech-staging
# same binding for beech-stripe-webhook-secret
```

Then add both to the `--set-secrets` of the `beech-staging` deploy in
`.github/workflows/deploy-staging.yml` (next to `GIFT_CODE_PEPPER`).
Use **test-mode** keys only — the production webhook secret and live
key must never be copied into staging. Verify a $0.99 test purchase
grants and a refund revokes before calling it done.

### 3. Push / scheduler / monitoring (optional, later)

- Push (VAPID/APNs/FCM): same shape as production
  (`docs/INBOX_NOTIFICATIONS.md`), but with staging values and a
  staging FCM project if Android push is ever wanted.
- Scheduler ticks: add `infra/staging/scheduler.tf` (modeled on
  `infra/scheduler.tf`) only if a tick is needed in staging — the
  push and merch ticks are off by design in v1.
- Monitoring: copy `infra/monitoring.tf` with staging hosts if
  uptime checks are wanted; the alert email stays `markjen@gmail.com`.

## Destroying staging

```bash
cd infra/staging
terraform destroy   # refuses while db_deletion_protection is true:
terraform destroy -var db_deletion_protection=false
# then, by hand: delete the Cloud Run services, and the state bucket
# gs://beech-staging-tfstate (empty it first — it holds the old state,
# including the old database password).
```

Never run `terraform destroy` in `infra/` (production) from this
directory — the two roots have separate backends and states, but
double-check the directory before any destroy.
