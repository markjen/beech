# Beech Native VR — plan (FUTURE version, deferred)

> **Status: FUTURE — deferred Nov 30, 2026 (Mark, 17:25 PT). Not in
> scope for v1. Do not build from this document until Mark re-opens it
> as the current target.**
>
> **History:** this plan was the current target for one afternoon (Nov
> 30, 11:24 PT, when Mark pivoted from WebXR to a native Unity rebuild)
> and was superseded the same day at 17:25 PT, when Mark pivoted back:
> WebXR with shared code is the v1 target (`docs/VR_PLAN.md`, tracking
> #263, issues #264–#273). The Unity rebuild is parked here, unchanged
> in substance, so the work is not lost and the future version starts
> from a written plan instead of from memory.
>
> **When it is re-opened:** it starts from the contract in
> `docs/VR_PLAN.md` §1 (API endpoints, BCH1/BCH2 bytes, palette/config
> values as data, sim determinism) and the determinism checks defined
> there — and from the Phase 0 WebXR spike's numbers if WebXR hits a
> wall later. Its issues #275–#284 (NV-1…NV-10, label `native-vr`)
> were closed as not planned on Nov 30, 2026; re-opening this plan
> means re-opening them (or opening fresh ones that link here).
>
> **What follows is the Nov 30 native plan, verbatim except for this
> header.** Engine, repo, timeline, and open decisions are as written
> that day; version numbers (Unity 6.3 LTS, Meta XR SDK v209) must be
> re-verified at re-open time — Meta ships monthly.

## 0. The one-paragraph version

Beech rebuilt natively for Quest 3/3S in Unity: the same beach, the same
account, the same backend API, the same sand bytes — but a real 3D place
you fly around and manipulate with your hands. The TypeScript sim is
ported to C# with determinism as a hard requirement, so web and VR beaches
stay byte-compatible. Rendering is URP with rewritten shaders matched to
the existing look (not re-art-directed). Hand tracking is primary
(Minority Report style: pinch to dig, two-hand scale/rotate, swipe panels
in the air); controllers are fallback. Target: 90 Hz sustained, 120 Hz
stretch, via the Meta XR SDK's foveated rendering and direct GPU access —
the quality ceiling WebXR cannot reach. v1 is play-only; the store build
uses Meta IAP (30%), never Stripe. Estimate: ~5–8 months to shippable
parity (inside the 4–9 month Unity-parity band).

## 1. Engine recommendation: Unity

**Recommendation: Unity — unless Mark overrules it, Unity is the engine.**

| | Unity | Unreal | Godot / native OpenXR C++ |
|---|---|---|---|
| Version (Nov 2026) | **Unity 6.3 LTS** (6000.0.66f2 or later) | Unreal 5.8 (5.9 in preview) | Godot 4.7 / hand-rolled C++ |
| Meta SDK | **Meta XR All-in-One SDK v209** (Nov 9, 2026; min Unity 6000.0.66f2), incl. hand tracking, passthrough, spatial audio | Meta integration v209, requires UE 5.8 | Vendors plugin v5.2 (Godot project); C++ = raw OpenXR + Meta SDK, no editor tooling |
| VR toolkit | **XR Interaction Toolkit 3.7** (Oct 2026, needs Unity 6.0+) + Meta's Building Blocks, Project Setup Tool, Simulator, Runtime Optimizer | UE VR template + Meta integration | Smallest Quest ecosystem, thinnest docs |
| Quest share | ~60% of Quest titles; Meta maintains the Unity SDK first | Strong on PC/console; smaller Quest share | Niche on Quest |
| Rendering on Quest | **URP forward, single-pass instanced stereo** — built for mobile GPUs | Nanite/Lumen do NOT run on the Quest mobile GPU — the visual ceiling that justifies Unreal disappears on standalone; heavier, slower iteration | Full control, but every system (stereo, foveation, hand tracking) is hand-built |
| Language / hiring | C# — largest Quest hiring pool, fastest onboarding | C++ — deeper engine expertise needed, slower iteration | C++ / GDScript — smallest hiring pool |
| Iteration | Fast (editor play mode, Meta Simulator without a headset) | Slower (longer builds, heavier editor) | Fast editor (Godot) / slowest (raw C++) |

**Why Unity, in one line:** it is the safe pick for standalone Quest in
2026 (independent comparison, Nov 2026: "For standalone VR on Meta Quest,
Unity is the safe pick… it has the largest ready-made VR toolkit, and Meta
maintains an SDK for it"), it is the only option where Meta's hand
tracking, foveation, and spatial audio arrive as maintained packages, and
it is the fastest path to parity for a small team.

**Cost of switching later:** very high — the sim port, shaders, and
interaction layer are all engine-specific. Switching engines after M-N2
means re-porting the sim, rewriting every shader, and rebuilding hand
interaction. That is why the engine decision is made here, before any
implementation, and why it needs Mark's word (open decision E1).

**Hiring/tooling implication:** Unity + C# is the hireable stack for Quest
contract work. Unreal would narrow the pool and raise the rate; raw C++
would require engine-level hires for work Unity gives us as packages.

**Pinned stack for NV-1:** Unity 6.3 LTS (6000.0.66f2+), URP, packages
`com.unity.xr.openxr`, Meta XR All-in-One SDK v209
(`com.meta.xr.sdk.all`), XR Interaction Toolkit 3.7. Re-verify the
versions at scaffold time — Meta ships monthly; pin what NV-1 builds
against and record it in the native repo.

**Render pipeline: URP, forward, single-pass instanced stereo.** Why URP:
HDRP has no mobile/Quest support; Built-in is deprecated with no
single-pass instanced stereo path worth building on. Forward (not
deferred) because deferred is unaffordable on the Quest mobile GPU and
URP forward is the path foveated rendering is built for. Single-pass
instanced stereo halves the draw-call traversal vs multi-pass — the direct
answer to the WebXR audit's ~326 draw calls/frame stereo problem.

## 2. Architecture: native client ↔ same backend API (no server rewrite)

```
 Quest 3/3S (Unity, C#)                        Cloud Run (unchanged)
 ──────────────────────                          ─────────────────────
 Hand tracking / controllers ──► ported sim (C#)   Node 22 + Hono
 Fly navigation ──► camera rig                     + Postgres
 URP render (sand/water/sky) ──► fields/textures   same endpoints,
 API client ── Bearer ──► /api/* ───────────────►  same BCH1/BCH2,
                                                   same 60-day sessions
```

**The native client talks to the existing server unchanged.** Verified
endpoints in `server/src/app.ts` (Nov 30, 2026): POST /api/auth/google,
POST /api/auth/apple, GET /api/me, GET/PUT /api/beach (compressed sand
bytes + `X-Beach-Location` / `Nx` / `Ny` / `Version` / `Updated` / `Epoch`
headers) and /api/beaches/mine/:id/sand, DELETE /api/account, GET/PUT/
DELETE /api/neighbors + requests, GET /api/shore + /api/shore/more, GET
/api/neighbors/:side/beach, POST /api/neighbors/code, GET/POST /api/pulls
(+ daily/vending pools), POST /api/dig-finds, GET /api/beaches/:code,
GET/PUT/DELETE /api/favorites, GET /api/store/products, POST
/api/store/purchase, GET /api/leaderboard, GET /api/inventory, GET/POST/
PATCH/DELETE /api/checkpoints + restore/fit, POST /api/gifts, GET
/api/credit, POST /api/store/credit-purchase. Same 60-day bearer sessions
(SHA-256 stored), same BCH1/BCH2 sand format, same sand bytes — a beach
built on web loads identically in VR and vice versa, same shore, same
neighbors, same leaderboard.

**CORS — verified, no server change expected:** `server/src/app.ts`
CORS middleware never rejects for a missing/foreign `Origin` — it only
omits the CORS headers (OPTIONS returns 204 regardless); auth is bearer
(`requireUser`), not cookie-based. Unity's `UnityWebRequest` sends no
`Origin`, so requests should pass through. NV-1 verifies this with a real
call against staging (plus a `curl` without `Origin`) and records the
result. If it fails, the fix is server-side and lands as a web-repo PR.

**Native-only additions flagged (do not build silently):**
- **Meta IAP purchase verification** — `POST /api/store/purchase`
  currently handles Apple/Google only (`server/src/store.ts`:
  `store: 'apple' | 'google' | 'dev'`). Meta Quest IAP receipt
  verification will be a **new platform branch on the same endpoint**,
  server-side, in the web repo — designed in NV-8, built as a follow-up.
  Same grant-once / refund-revokes semantics as Apple/Google.
- **Sign-in from a headset** — Google/Apple ID-token sign-in has no
  browser redirect inside VR. NV-6 designs the flow (e.g. headset shows a
  code, user completes sign-in on phone/web, client polls; or Meta account
  linking) and implements the minimal working version, or documents it as
  blocked with the exact blocker. This is an open decision (E5).

## 3. Repo plan

**New repo: `markjen/beech-quest` (proposed — Mark confirms the name).**
Do not put a Unity project inside the web repo. The web repo
(`markjen/beech`) stays the source of truth for the backend API, the sand
format, and the design; the native repo consumes the API contract.

**Shared-contract docs to keep in sync** (in the web repo, referenced from
the native repo): API endpoints (`docs/BACKEND.md` + `server/src/app.ts`
route table), BCH format (`docs/BEACH_FILE.md` + `src/sim/sandCodec.ts`),
palette/config values (`src/config.ts`, `src/palette.ts` — ported as data),
item catalog (`src/world/items.ts` + `server/src/products.ts`).

**How the two stay compatible:** contract tests in the native repo (NV-1)
that run the same API calls the web client makes against staging and fail
on drift; the sim determinism cross-check (NV-2: same seed + inputs →
same field hashes in TS and C#); BCH round-trip tests both directions.
Any web change to the API, the sand format, or the catalog must keep the
contract tests green — treat a red contract test like a red CI check on
main.

## 4. Sim port + determinism (NV-2)

The sim is plain TypeScript, no DOM/Babylon, running in a worker
(`src/sim/beachSim.ts`: brush, virtual-pipes water, erosion, slump,
healing, seepage, undo; plus `profile.ts`, `waves.ts`, `undoStack.ts`,
`sandCodec.ts`, `objects.ts`). Port it to C# with determinism as a hard
requirement.

- **Port exactly, don't re-derive:** same constants, same iteration order,
  same float behavior. `src/config.ts` / `src/palette.ts` port as data,
  not re-tuned. Same grid tiers (low 192² / medium 256² / high 320²),
  same world (32×32 m), same 30 Hz fixed step with 2 substeps.
- **Determinism is a hard requirement:** same seed + same inputs must give
  the same field hashes as the TS sim. Port `tests/sim.test.ts`
  (conservation, stability, determinism) to the C# suite and make them
  pass. Any float divergence (e.g. `Math.Sqrt` vs `Math.sqrt` edge cases,
  iteration-order differences) is investigated and fixed, not tolerated —
  byte-compatibility is the point: web and native beaches stay
  interchangeable.
- **Threading:** sim runs off the render thread (Unity Job System /
  background thread — NV-2 picks and justifies), mirroring the web worker.
- **Round-trip proof:** a beach saved on web loads in Unity with identical
  sand + objects; a beach saved in Unity loads on web unchanged. Both
  directions verified against staging in NV-2 and re-run end to end in
  NV-10.

## 5. Rendering + performance: 90 Hz target, 120 Hz stretch (NV-3, NV-9)

**The WebXR audit's numbers are the bar to beat.** WebXR stereo at Quest 3
native res is ~9.1M px/frame, ~163 draw calls flat → ~326 stereo, with
vertex texture fetches the top GPU risk. Native must beat that, with
measured Quest 3 frame times as proof — that is the whole point of the
pivot.

- **Frame budgets:** 90 Hz = 11.1 ms, 120 Hz = 8.3 ms total CPU+GPU per
  frame. A miss = half-rate reprojection judder. **Target 90 Hz sustained
  on Quest 3/3S; 120 Hz is the stretch.**
- **Levers (native-only):** URP single-pass instanced stereo (one scene
  traversal, not two); Meta XR fixed foveated rendering on by default
  (level set with measured justification — eye-tracked foveation is NOT
  available, there is no eye tracking on Quest 3/3S, do not claim it);
  dynamic render scale driven by measured frame time (start ~0.8, never
  below the UI readability floor); low grid tier default in VR; frustum
  culling on; neighbour-slab cap; GPU-instanced props (mirror the web
  thin-instance prop bank: one source mesh per look, not one draw call per
  thing); 2000-thing scene in budget.
- **Shaders rewritten, look matched (NV-3):** sand (vertex displacement
  from sim fields, faceted normals via derivatives, 3-step toon ramp,
  wetness darkening + sheen, cavity darkening in holes), water (depth
  color turquoise→teal, foam lace from drifting noise, edge fade), far
  ocean (Gerstner-style ripples matched to the same swell phase), sky
  (gradient dome + sun/moon discs + stars, day-cycle blend
  dawn→day→golden→dusk→night), slab skirts / rock base. **Do not
  re-art-direct.** Reference the web look (screenshots at matching
  time-of-day) side by side in the PR; visible differences listed and
  justified or fixed.
- **Fields to GPU:** sim fields uploaded as packed float textures the same
  way the web renderer does; NV-3 documents the format choice (full float
  vs half float) with a precision note.
- **Worst cases measured (NV-9):** 2000-thing beach, fast flight along the
  shore (paging), big wave sets. OVR Metrics Tool / Meta VR CLI
  performance tracing: sustained fps, CPU + GPU ms, dropped frames. A
  documented draw-call / tri budget in the native repo, from measured
  numbers; CI fails on regression where measurable. **If 90 Hz does not
  hold, report NO-GO with numbers and the proposed fix — do not proceed
  silently.**

## 6. Fly around the beach: free-fly 6DoF (NV-4) — a core requirement

The beach is a real 3D place you fly around — not a flat ortho diorama and
not a locked chair. The earlier diorama-vs-chair conflict is reframed and
dissolved: you orbit above the beach, dive to the waterline, fly along the
shore to neighbors, and pull back to see the whole diorama in 3D.

- **Hand-directed flight (primary):** point with the open hand /
  pinch-and-hold to fly toward the hand direction; release to stop. Speed
  follows hand distance / pinch strength, capped and eased (ease-in only,
  no acceleration curves).
- **Thumbstick fallback:** left thumbstick flies forward/back + strafe;
  right thumbstick turns (snap-turn 30° default, smooth turn opt-in).
  Every flight action must also be doable hands-only.
- **Speed control:** a grab-and-slide speed handle (or pinch-slider) from
  crawl (0.5 m/s, close inspection) to cruise (~8 m/s along the shore);
  default cruise ~3 m/s. Speed shown as a small label.
- **Range:** orbit above the beach (up to ~40 m, whole 32 m diorama in
  view), dive to the waterline (min height ~0.3 m above sand/water — never
  under the sand), fly along the shore to neighbors (shore window loads
  ahead, same 6-each-way paging as web), pull back to the full-diorama
  view. Flying into the sea is blocked at the waterline; flying under the
  beach is impossible.
- **Comfort:** dynamic vignette while flying, stable horizon (the sea
  horizon never bobs), snap-turn option, seated support (flight is
  head-directed, not body-directed — works seated).
- **Stop/return:** a "home" gesture/button glides back to the player's own
  beach (eased, vignette, interruptible). Teleport is not the locomotion
  model here — flight is; a short teleport may be offered as an
  accessibility option, decided in NV-4, not assumed.

## 7. Minority Report hand manipulation (NV-5) — hand tracking PRIMARY

Think Tom Cruise in Minority Report: direct hand manipulation of the beach
and floating panels, no controller rays as the main path. Hand tracking
(25 joints/hand, Meta XR SDK) is PRIMARY; controllers are fallback
(trigger = pinch, etc.). **Every interaction must be doable hands-only.**

- **Pinch to dig:** thumb+index pinch over sand = dig; hold-to-deepen rule
  unchanged (sim-side: 0.15→0.6 m/s over ~1.2 s, rim, slump, 1.2 m depth
  limit). Pinch point drives the brush via the ported picker (ray from
  hand, or direct fingertip when within ~15 cm of the sand). Brush ring
  follows the pinch point.
- **Brush resize:** two-hand pinch + pull apart/together, 0.25 m (2-cell
  min) to ~2 m; ring shows size live.
- **Finger scrub / grab:** open-hand drag in the air pans/rotates the view
  context; grab-and-throw for objects (driftwood/shells — thrown with
  velocity, sim settles them).
- **Two-hand scale/rotate the beach:** both hands pinch the beach (or the
  air around it) and pull apart to scale the diorama view 0.5–2×, twist to
  rotate (45° snap on release — the existing rule).
- **Swipe panels:** swipe through floating panels in the air (bag tray
  pages, leaderboard tabs); finger-point to select (dwell or
  pinch-confirm — pick one in NV-5, document it, be consistent everywhere).
- **No haptics in hand mode — replace with confirmation:** visual ring
  pulse + soft sound tick on every successful action (dig start, place,
  select, undo). Controllers keep haptics (pulse on dig/undo). Say in
  settings that hand mode has no haptics — don't fake it.
- **Calm feel preserved:** no score popups, no particle bursts. The wave
  wash-away is the reward.
- **Robustness:** open palm facing the beach = stop (no accidental digs
  while gesturing); low-confidence hand tracking shows a faded hand, not a
  frozen one; controllers taking over is automatic on pickup.

## 8. In-world UI, hand-first (NV-6)

No DOM. All UI is hand-first in-world panels in the same pastel palette,
labels + status only (no-notes rule holds — the guide stays on the
website).

- **Wrist tool belt (non-dominant forearm):** 5 tools
  (look/dig/build/smooth/bulldozer) as round icon buttons. Raise the wrist
  to glance; tap with the other hand (or finger-point + pinch) to switch.
- **Floating panel:** big round undo (curved-arrow icon), redo on
  long-press, waves calm/pause toggle, fly-home, exit-to-menu. Fades after
  5 s idle, returns on wrist-flick / Menu press.
- **Bag:** pouch icon on the wrist belt → tray panel above the beach with
  owned items as 3D thumbnails; pinch-hold an item, release over sand to
  place; pinch a placed item to pick it back up (same rules as web). Size =
  grab-and-slide handle (logarithmic, same ranges).
- **Settings / account / checkpoints / beaches:** one "…" button → single
  modal panel, ≤6 controls, dismiss by tapping outside / palm-down. One
  panel at a time. Includes the sign-in flow design (see §2 / E5).
- **Status line:** place label / "whose beach" / errors as a small
  floating tag. No paragraphs, no hints.
- **Readability:** type ≥28 px at 1 m, icon + label on every button, color
  never the only signal. UI costs no frames while hidden (disable
  renderers, don't just fade alpha).
- **Spatial audio (covers old VR-7):** Meta XR Audio / HRTF — the existing
  procedural layers (ocean bed, wash driven by run-up rate, backwash fizz,
  granular dig scrape, rare gulls, optional pad) attach to world positions
  (waves at the waterline, scrape at the pinch point, gulls overhead).
  Full presence at beach level; slightly quieter "heard from above" in the
  pulled-back diorama view. Nothing gameplay-critical is audio-only.

## 9. Shore, neighbors & leaderboard (NV-7)

Same mechanics as web, better in VR: fly along the shore; each neighbor's
stretch has its name tag and a small wooden sign at the waterline (☆
favorite, "⌂ my beach" glides home). You cannot dig a neighbor's beach —
brush ring turns grey + a dull visual/audio denied cue (no haptics in hand
mode). Leaderboard: trophy icon on the wrist belt → panel, same two tabs
(All time / Rising), rows with rank, name, stars, "visit" (fly there, or
jump-cut with a fade + vignette). Visit by code from a panel (Meta system
keyboard or a code pad — NV-7 picks one and documents it). Favorites from
signs/tags, list in settings with visit buttons. **No avatars, ever, in
v1** — neighbors are beaches, not people; if presence is ever wanted, a
small drifting lantern, not a body.

## 10. Commerce: Meta IAP mapping + v1 play-only (NV-8)

The IAP fork from the distribution report still applies, unchanged, to a
native store app — and is flagged here, not buried.

- **Stripe / Xsolla / web checkout is PROHIBITED inside a Horizon
  Store-distributed app** (Meta App Policies §1.1.1, updated Nov 25,
  2026). The native build must never present web checkout. Stripe stays
  only on the web version. (Physical merch is the carve-out, but it needs
  Meta's express written agreement.)
- **Meta IAP (Digital Goods API):** one-time items only, no subscriptions
  (Oct 2026); requires a Data Use Checkup + requesting the IAP feature.
  Meta takes 30% of app and IAP sales, collects tax/VAT, pays monthly in
  USD. Payouts need bank + tax details (W-8/W-9); bank-account name must
  match the developer account name (most common payout-rejection cause).
- **Server branch (designed in NV-8, built as a follow-up):** Meta Quest
  IAP receipt verification as a new platform branch on
  `POST /api/store/purchase` (§2). Same grant-once / refund-revokes
  semantics as Apple/Google.
- **v1 decision (recommended, needs Mark's sign-off): play-only.** Owned
  items work; shop / claw / vending show owned items + a "buy on web or
  phone" status line. No purchase UI in VR in v1. Real VR checkout is a
  separate follow-up project. Decide the economy before building the store
  version — do not ship Stripe checkout inside a store app.

## 11. Phases, issues & timeline

| Milestone | Scope | Issues | Estimate |
|---|---|---|---|
| **M-N0 — scaffold + API** | New repo, Unity project building a Quest APK, C# API client, contract tests, CORS verification | #275 (NV-1) | 2–3 wks |
| **M-N1 — sim port** | C# sim, ported tests, determinism cross-check, BCH round-trip both directions | #276 (NV-2) | 3–4 wks |
| **M-N2 — rendering** | URP, rewritten shaders, look parity, props instancing, first on-device frame times | #277 (NV-3), #283 (NV-9) begins | 4–6 wks |
| **M-N3 — hands + fly + UI** | Hand-first interaction, free-fly, wrist belt / panels / bag, spatial audio | #278 (NV-4), #279 (NV-5), #280 (NV-6) | 6–8 wks |
| **M-N4 — social + commerce + ship** | Shore/leaderboard, IAP design + play-only gating, 90 Hz perf pass, store submission | #281 (NV-7), #282 (NV-8), #283 (NV-9) cont., #284 (NV-10) | 6–8 wks + 2–4 wks review buffer |

**Total: ~5–8 months to shippable parity**, inside the 4–9 month Unity
parity band from the distribution report (that band was the starting
point; this table is the refinement). The long poles are the sim port's
determinism proof and the hand-interaction feel — both need on-device
iteration, which is why the phases are ordered proof-first (scaffold →
sim → rendering → hands) rather than UI-first.

**Issue list (all in `markjen/beech`, label `native-vr`, until
`markjen/beech-quest` exists):** #263 tracking (retitled); #275 NV-1
repo/scaffold/API; #276 NV-2 sim port; #277 NV-3 rendering; #278 NV-4
fly; #279 NV-5 hand manipulation; #280 NV-6 UI; #281 NV-7 social; #282
NV-8 commerce; #283 NV-9 perf; #284 NV-10 distribution + QA. Dependency
order: NV-1 first → NV-2 → NV-3 → NV-4/NV-5/NV-6 → NV-7/NV-8 → NV-9
throughout → NV-10. One PR per issue, one agent per issue, one
worktree/clone per agent. Reviews: separate Muse instance per PR, verdict
first line LAND / LAND WITH NITS / CHANGES REQUESTED via
`gh pr review --comment` (never --approve/--request-changes). Nits fixed
without re-review; CHANGES REQUESTED needs a re-review on the new head.
Land in dependency order; verify each merge + staging/deploy health before
reporting it done. **No implementation swarm until this plan lands and
Mark has seen the engine recommendation.**

**What survives untouched:** the server, all API endpoints, BCH1/BCH2
format, sessions, shore/neighbor/leaderboard logic, palette/config values
(as data), the sim's algorithms (ported, not redesigned), the look
(matched, not re-art-directed).

**What gets rebuilt:** everything client-side — engine, renderer,
shaders, input, UI, audio, haptics/confirmation, navigation.

## 12. Ship checklist (owner-only steps marked ★)

- [ ] E1–E6 decided by Mark (§13) — engine + repo name gate NV-1
- [ ] M-N0: repo exists, APK installs via `adb`, API round-trip web↔native byte-identical
- [ ] M-N1: determinism cross-check green, BCH round-trip both directions
- [ ] M-N2: look-parity screenshots approved, first on-device frame times recorded
- [ ] M-N3: full session hands-only (dig, fly, bag, UI) with no controller on the table
- [ ] M-N4: 90 Hz sustained (NV-9 numbers), shore visit + leaderboard on device
- [ ] ★ Meta developer account + organization verification (govt ID / incorporation docs)
- [ ] ★ Privacy policy URL (live)
- [ ] ★ Bank + tax details (W-8/W-9); bank name matches developer account name
- [ ] ★ Quest 3/3S headset for testing (3S 128 GB $349.99 / Quest 3 512 GB $599.99, Nov 2026)
- [ ] ★ Signing key custody (owner-held, never in git); same package ID + key for every update
- [ ] Signed release APK: target SDK 34, <1 GB, 64-bit only, Signature Scheme v2, VR intent
- [ ] VRC self-test passed on a real headset; comfort rating Comfortable
- [ ] Store assets + trailer (exact sizes: Hero 3000×900; Cover 2560×1440; square 1440×1440; portrait 1008×1440; Icon 512×512; 5 screenshots 2560×1440 real in-headset gameplay; trailer MP4 H.264+AAC 1080p–2K, 30 s–2 min); IARC questionnaire done
- [ ] Data Use Checkup if Platform SDK features are used (recertify annually or the app is removed)
- [ ] Submit ≥2 weeks before launch; Alpha/Beta channel first
- [ ] Guide updated (`server/src/guide.ts` — VR section: fly controls, hand gestures, comfort, what is 2D-only in v1); release notes line per player-visible change
- [ ] Web regression: beach edited in VR loads byte-identical on web

## 13. Open decisions for Mark

- **E1 — Engine: Unity?** Recommendation is Unity (§1) with the
  comparison table. Overrule only with a reason — switching later costs a
  full re-port. Gates NV-1.
- **E2 — Repo name: `markjen/beech-quest`?** Proposed. Gates NV-1 (the
  agent creates the repo after confirmation).
- **E3 — Fly defaults:** cruise speed ~3 m/s, hand-directed flight
  primary, thumbstick fallback, snap-turn 30° default? Or teleport
  offered alongside flight as an accessibility option? (NV-4 decides the
  details; Mark sets the default feel.)
- **E4 — Hand-tracking-only vs controller fallback:** recommendation is
  hands-primary, controllers fallback, everything doable hands-only. Is
  that the bar, or must controllers be a first-class equal path?
- **E5 — Sign-in from the headset:** code-on-phone flow vs Meta account
  linking vs defer sign-in to first launch on web/phone (beach plays
  signed-out until then)? NV-6 designs it; Mark picks the shape.
- **E6 — Quest 2 support:** recommendation is Quest 3/3S only (Quest 2/Pro
  new-app submissions end Dec 2027; weakest GPU). Support Quest 2 only if
  it costs nothing — confirm that's acceptable.
- **E7 — Shop economy in the store build:** v1 play-only (recommended) vs
  building Meta IAP in v1. Either way, no Stripe in the store build.
  (Carried over from the WebXR plan's D4/D8.)

## 14. Risks, ranked

1. **Sim determinism across languages** — float behavior differences
   between C# and TypeScript could break byte-compatibility. Mitigated by
   porting the tests and the hash cross-check; if a divergence proves
   unfixable, the fallback is keeping the sim in a shared native library
   (or re-examining fixed-point math) — decided in NV-2 with numbers, not
   by weakening the requirement.
2. **Hand-tracking feel** — pinch reliability over a 20-minute calm
   session is unproven for Beech's hold-to-deepen digging. Mitigated by
   controllers as fallback and by NV-5's measured pinch-reliability
   report; if pinch proves frustrating, the fallback is controller-first
   with hands as an option (a Mark decision, not a silent change).
3. **90 Hz on the Quest GPU** — the reason for the pivot; native must
   prove it with frame times, not assert it. NV-9 is the gate.
4. **Scope: a full rebuild, not a port** — 5–8 months is a real program,
   not a feature. Mitigated by proof-first phasing (each milestone is a
   go/no-go point) and by the web game continuing to ship independently.
5. **Sign-in from a headset** — no clean pattern exists yet; could block
   accounts in VR. Mitigated by designing it in NV-6 before building
   anything that depends on auth.
6. **Comfort of free flight** — flight is a motion-sickness risk in a game
   about staring at the ground while digging. Mitigated by vignette,
   stable horizon, ease-in-only motion, seated support, and NV-4's
   comfort testing.

## 15. Non-goals for v1

- Hand tracking as the ONLY input (controllers are fallback, always);
  avatars / live presence (never in v1); in-VR purchases (separate
  project); Quest 2 support (3/3S only); WebXR inside Capacitor apps
  (moot — no Capacitor in the native build); a Unity port of the web
  game's DOM UI (UI is rebuilt hand-first); re-art-direction of the look.

## 16. What carries over from the WebXR research (do not redo it)

- **Distribution / IAP / VRC / store-asset rules** — all still apply to a
  native store app (30% Meta IAP, VRC perf 72 Hz min / 90 Hz recommended,
  Comfortable rating, owner-only Meta account / org verification / bank /
  tax / privacy / DUC steps). Source: the distribution report, archived
  in `docs/VR_PLAN.md`.
- **UX interaction ideas** — wrist belt, floating panels, bag tray, shore
  signs, leaderboard panel, no-avatars, no-notes-in-UI rule — adapted
  from controller-ray to hand-first in §§7–9.
- **Technical audit's perf numbers as the bar to beat** — 9.1M px/frame
  stereo, draw-call budget, vertex-texture-fetch risk (§5). Native must
  beat WebXR here, with measured Quest 3 frame times as proof.
- **The diorama-vs-chair conflict is reframed, not re-litigated** — the
  beach is a real 3D place you fly around (§6). If Mark still wants a
  miniature-tabletop mode, it is a follow-up mode, not v1 scope.
