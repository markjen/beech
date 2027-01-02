# Agent guide for this repo

This repo is set up so that an agent can pick up any task without other context.
Read these first:

1. [PLAN.md](PLAN.md): the design (look, simulation, input, milestones).
2. [docs/STATUS.md](docs/STATUS.md): what is done, what isn't, and decisions
   that differ from the plan. **Update it whenever you finish or change
   something.**
3. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): module map and data flow.
4. [docs/BACKLOG.md](docs/BACKLOG.md): the to-do list (owner tasks,
   engineering queue, ideas). Take work from here, and update it in the same
   commit as the work.
5. Feature designs not built yet, e.g. [docs/MULTI_BEACH.md](docs/MULTI_BEACH.md),
   [docs/INBOX_NOTIFICATIONS.md](docs/INBOX_NOTIFICATIONS.md) (push not built yet),
   [docs/LIVE_SIM.md](docs/LIVE_SIM.md) (the sea works while you're away,
   live viewers), and
   [docs/BEACH_FILE.md](docs/BEACH_FILE.md) (export/import file spec).
   The public shore site (beechshore.com) is in [docs/SHORE_SITE.md](docs/SHORE_SITE.md).
   Copying a beach onto one of yours is in [docs/COPY_BEACH.md](docs/COPY_BEACH.md);
   sand bucks, the shop's currency, and trade-ins in [docs/SAND_BUCKS.md](docs/SAND_BUCKS.md).
   The merch store (store.beech.games: Stripe + Printful, your-beach prints)
   is in [docs/MERCH_STORE.md](docs/MERCH_STORE.md).
6. [docs/AGENT_TOKENS.md](docs/AGENT_TOKENS.md): how to keep tool output
   small. Cloud sessions install [rtk](https://github.com/rtk-ai/rtk), and a
   Bash hook in `.claude/settings.json` routes commands through it; treat its
   condensed output as complete, and use `rtk bypass <cmd>` only when a
   result is unusable. Read big docs (STATUS.md, BACKLOG.md) by heading, not
   whole.
7. [docs/VERIFICATION.md](docs/VERIFICATION.md): formal verification of
   TypeScript with LemmaScript + Dafny. Skills are in
   `.claude/skills/lemmascript*` (load `lemmascript` first); cloud sessions
   install `lsc` and `dafny`. If `LemmaScript-files.txt` exists,
   `lsc check --backend=dafny` must pass before every commit.
8. [docs/STATE_MACHINES.md](docs/STATE_MACHINES.md): TLA+ models of the
   game's state machines (snacks and pets, editing beaches, neighbor links)
   in `specs/tla/`, mapped to the routes, with fast server tests in
   `server/test/stateMachines/` (`npm run test:state`, no browser). Its
   **model-first workflow** is how gameplay and features get built (see the
   ground rule below, and the `model-first` skill).

## Ground rules

- **Model first.** New gameplay, a new feature, or a change to how one
  works starts with its state machine, before any code: write or extend
  the TLA+ spec in `specs/tla/` (the state, one action per request with a
  step for each separate statement, and the game's rules as invariants),
  run `specs/tla/check.sh` until the design holds, and let the model decide
  the code (which steps must be one transaction, under which lock) and the
  tests (transition tests, replays of what TLC found, a random walk against
  a TypeScript port of the spec). Add the action-to-route mapping to
  [docs/STATE_MACHINES.md](docs/STATE_MACHINES.md) in the same change. The
  steps, and when a model isn't needed (rendering, copy, tuning, anything
  with no shared state), are in its "Model-first workflow" section and the
  `model-first` skill. A feature design doc gets a "State machine" section
  naming its spec.
- **Production issues: model first, then a regression test.** Whenever
  an issue is found in production — a bug, an incident, a client-error
  spike, or a staging e2e failure that reflects prod behavior — the
  fix must: (a) first update or extend the TLA+ model in `specs/tla/`
  where the issue touches shared state or a state machine, and run
  `specs/tla/check.sh` until the design holds, following the
  model-first workflow above (the model decides which steps must be
  one transaction, under which lock); (b) add regression test(s) that
  fail before the fix and pass after — transition tests in
  `server/test/stateMachines/` for state-machine issues, plus the
  appropriate unit or e2e test; (c) update the action-to-route mapping
  in [docs/STATE_MACHINES.md](docs/STATE_MACHINES.md) if an action or
  route changed, and [docs/STATUS.md](docs/STATUS.md) per the existing
  rule (update it whenever you finish or change something). If no
  state machine is involved (rendering, copy, tuning), the regression
  test is still required; the TLA+ step is skipped only then, and the
  PR must say why no model change was needed. **No prod fix lands
  without its regression test.**
- **Plan first.** When a work item is large enough to need a plan —
  multi-part, cross-cutting, or touching shared state / public behavior
  — write the plan before writing code: what, why, steps, risks,
  verification. Get the plan reviewed (same route as code: an outside
  agent, never yourself) before implementing it. For really big
  changes, propose mockups + the plan for Mark's review first and do
  not implement anything until he approves them. The live example is
  custom lots (Nov 29): no static inland rows anymore, only beach sand
  extension; shops, boardwalks, playgrounds, sidewalks and roads become
  purchasable items players place on the sand to build custom lots. It
  is going mockups-first — plan + mockups in a PR (#244), no
  development until Mark approves the mockups. The earlier attempt to
  reintroduce static inland rows in the 3D views (#231) was closed
  Nov 29 for exactly this reason: it built the old direction before
  the new one was agreed.
- **Review and land a PR:** Use the shared [review-pr skill](.agents/skills/review-pr/SKILL.md). Invoke it as `$review-pr 123` in Codex or `/review-pr 123` in Claude Code. Follow it through the verified merge unless the request narrows the scope.
- **Git & PR workflow:** All changes land via pull request — no direct
  commits to `main`, no exceptions for small or high-confidence
  changes. Push a feature branch and open a PR; it needs review by an
  outside agent (a different harness/model, run by Mark elsewhere)
  before landing — never review your own PR, and land it once it is
  reviewed and clean (CI green, mergeable, feedback addressed).
- `npm test` and `npm run build` must pass before every commit. CI runs both.
- The simulation (`src/sim/`) is plain TypeScript with no DOM or Babylon
  imports, so it runs in a Web Worker and in Vitest. Keep it that way.
- All tuning constants live in `src/config.ts`; all colours live in `src/palette.ts`.
- Physics changes need a test in `tests/sim.test.ts`, covering at least
  conservation and stability.
- Visual changes: check with the screenshot helper before committing:
  `npx vite --port 5173 &` then
  `node scripts/shot.mjs http://localhost:5173/ out.png 1280 800 3000`
  (use 390x844 for a phone).
- The app must stay playable after every commit (a milestone rule).
- Sandbox build changes (no accounts): `npx vite --port 5173 &` then
  `npm run e2e:sandbox` (the beach kept on the device, local checkpoints).
- Performance: changes to rendering, the simulation or the worker messages
  must stay within [perf/budget.json](perf/budget.json): `npm run build &&
  npm run perf`. CI checks it on main and on pull requests; see
  [docs/PERFORMANCE.md](docs/PERFORMANCE.md). Raise a budget only on
  purpose, in the same commit, and say why.
- **No notes in the game UI.** No tips, rules, explanations, odds or small
  print in the game: only labels, status (timers, loading, errors) and
  confirmations. One exception (#346): beach-guide steps carry a short
  where-it-lives hint ("Palm → View, tap until it says Chair"). All of
  that lives in the user guide at
  https://beech.games/guide (`server/src/guide.ts`, linked from settings →
  "guide & help"). When a feature changes how the game works, update the
  guide in the same commit.
- **Release notes:** every change a player can notice adds a plain-words line
  to `server/src/releaseNotes.ts` (newest first; same day, same entry), shown
  at https://beech.games/guide/releases. Never mention the claw's starter
  gifts there or in the guide (they're a surprise, #9).
- Never put secrets in the repo. Store-signing material for the native apps
  stays outside git (see docs/MOBILE.md).
- After web changes that should ship in the apps, run `npx cap sync`. Don't
  hand-edit `android/app/src/main/assets/public` or `ios/App/App/public`; they
  are generated and git-ignored.
- Two builds: the sandbox (default `npm run build`; no accounts — no longer
  published anywhere since GitHub Pages was removed) and production (`VITE_ACCOUNTS=1 …`, served by the Node server in
  `server/`, which runs on Cloud Run, see docs/GCP.md). Keep anything that needs the network behind `ACCOUNTS_ENABLED`.
- Server changes: `cd server && npm run typecheck && npm test` (PGlite; set
  `TEST_DATABASE_URL` to also run against real Postgres), then
  `npm run server:dev` with `npm run e2e` (runs all 14 server E2E scripts in
  parallel; individual scripts are `e2e:accounts`, `e2e:neighbors`, `e2e:shore`,
  `e2e:beaches`, `e2e:leaderboard`, `e2e:checkpoints`, `e2e:invites`,
  `e2e:inbox`, `e2e:live`, `e2e:copy`, `e2e:push`, `e2e:piers`, `e2e:sections`, `e2e:sandrows`).
  Schema changes are new entries appended to `server/src/migrations.ts`, never
  edits to applied ones. Never enable `DEV_AUTH` outside local development.
- Android builds here need an SDK: install the command-line tools to a scratch
  dir, set `ANDROID_HOME`, then `cd android && ./gradlew assembleDebug`. iOS
  builds need macOS; rely on the `mobile.yml` CI job.
