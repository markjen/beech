# Beech on Meta Quest — WebXR plan (shared codebase)

> **Status:** plan for approval (Nov 30, 2026). **Build target: Babylon.js
> WebXR in the Quest Browser, then the Horizon Store as an immersive WebXR
> PWA — one TypeScript codebase shared with web, iOS, and Android.**
>
> **Pivot history:** the WebXR plan was first written Nov 30 (PR #274,
> closed unmerged when Mark pivoted to a native Unity rebuild at 11:24 PT).
> Mark pivoted back at 17:25 PT the same day: WebXR with shared code is
> the v1 target; the Unity rebuild is deferred to a future version, parked
> in `docs/NATIVE_VR_PLAN_FUTURE.md` (not cancelled, not in scope for v1).
> This document supersedes the PR #274 plan: it keeps the three research
> reports, adds the shared-code architecture (§1) and the two-mode design
> (§3), and carries Mark's Nov 30 steers — free-fly 6DoF and Minority
> Report hand tracking primary.
>
> Work is tracked in GitHub issues #263 (tracking) and #264–#273 (VR-1…
> VR-10, label `webxr-vr`) in `markjen/beech`. The native Unity issues
> #275–#284 (NV-1…NV-10, label `native-vr`) are closed as not planned —
> future version. **No implementation swarm starts until this plan lands
> and Mark has seen it.**

## 0. The one-paragraph version

Beech in a Quest 3/3S headset, built from the same code that already
ships on the web: the same TypeScript sim in the same worker, the same
API client, the same backend, the same sand bytes, the same beach. The
only new code is the XR layer — session boot, rig, hand/controller
input, in-headset UI, sky dome, and perf tuning. Two modes, switchable:
chair on the beach at 1:1, and the beach as a ~1 m tabletop model. Free
fly bridges them. Hand tracking is primary (Minority Report style:
pinch to dig, two-hand scale/rotate, swipe panels); controllers are
fallback. Target 72 Hz sustained, 90 Hz stretch, gated by a Phase 0
viewer spike that must hold 72 Hz on device before anything else is
committed. v1 is play-only; the store build uses Meta IAP (30%), never
Stripe. Estimate: ~6–10 weeks to shippable + store buffer. The Unity
rebuild is the future version, not this one.

## 1. Shared-code architecture — one codebase, all clients

This is a first-class requirement (Mark, Nov 30): WebXR shares code
with the other clients. There is no second sim, no second renderer, no
second deploy. Web, iOS, Android, and VR ship from the same repo, the
same `dist/`, the same server.

```
  web (desktop/mobile) ─┐
  iOS / Android (Capacitor shells) ─┤
  Quest Browser / Horizon PWA (WebXR) ─┘
        │
        ▼  same TypeScript, same sim, same API client
  ┌─────────────────────────────────────────────────┐
  │  src/sim/* — beachSim, profile, waves,          │
  │    undoStack, sandCodec, objects (worker, 30 Hz)│
  │  src/net/* — API client (Bearer, /api/*)        │
  │  src/config.ts, src/palette.ts — tuning + color │
  │  src/world/items.ts + server/src/products.ts    │
  │  src/input/sandPicker.ts — pick(ray), camera-agnostic │
  │  src/render/* — sand/water/sky shaders + meshes │
  │  src/audio/* — procedural ocean/scrape/gulls    │
  └─────────────────────────────────────────────────┘
        │  XR-only layer (new, behind dynamic import())
        ▼
  src/input/xrInput.ts — controllers + hand tracking
  src/ui/xrUi.ts — Babylon GUI 3D (wrist belt, panels, bag)
  src/render/sky.ts — 3D sky dome (replaces screen Layer in XR)
  src/input/cameraController.ts — suspend flat camera, XR rig positioning
  src/platform/quality.ts — XR tier, render scale, foveation
```

### What is shared (unchanged)

- **Sim worker (`src/sim/*`) — untouched.** Plain TypeScript, no
  DOM/Babylon imports, 30 Hz fixed step with 2 substeps, grid tiers low
  192² / medium 256² / high 320², world 32×32 m. Brush, virtual-pipes
  water, erosion, slump, healing, seepage, undo — all sim-side, all
  unchanged. The worker survives XR session pause/resume.
- **API client + backend — unchanged.** The XR client talks to the
  existing server exactly as the web client does: POST
  `/api/auth/google`, POST `/api/auth/apple`, GET `/api/me`, GET/PUT
  `/api/beach` (compressed sand bytes + `X-Beach-Location` / `Nx` /
  `Ny` / `Version` / `Updated` / `Epoch`), DELETE `/api/account`,
  GET/PUT/DELETE `/api/neighbors` + requests, GET `/api/shore` +
  `/api/shore/more`, GET `/api/neighbors/:side/beach`, POST
  `/api/neighbors/code`, GET/POST `/api/pulls` (+ daily/vending pools),
  POST `/api/dig-finds`, GET `/api/beaches/:code`, GET/PUT/DELETE
  `/api/favorites`, GET `/api/store/products`, POST
  `/api/store/purchase`, GET `/api/leaderboard`, GET `/api/inventory`,
  GET/POST/PATCH/DELETE `/api/checkpoints` + restore/fit, POST
  `/api/gifts`, GET `/api/credit`, POST `/api/store/credit-purchase`.
  Same 60-day bearer sessions, same BCH1/BCH2 sand format — a beach
  built on web loads identically in VR and vice versa. No server
  rewrite. CORS needs no change: the XR client is the same web origin
  (`https://play.beech.games`), same fetch path as flat mode.
- **Palette / config / catalog as shared data.** `src/config.ts`
  (tuning), `src/palette.ts` (colors, sun direction, day cycle),
  `src/world/items.ts` + `server/src/products.ts` (item catalog) are
  data, not per-client forks. A tuning change lands once and reaches
  every client in the same deploy.
- **`SandPicker.pick(ray)` — camera-agnostic, unchanged.** The same
  picker drives digging from a mouse ray, a touch ray, a controller
  ray, and a hand ray. No picker rewrite for XR.
- **Shaders + audio graph — adapted, not rewritten.** Sand/water/sky
  shaders and the procedural audio layers (ocean bed, wash, backwash
  fizz, dig scrape, gulls) are reused; XR changes are confined to the
  sky (Layer → dome, §5) and the audio listener (head-locked pan →
  HRTF, VR-7).

### What is XR-only (new code, behind a dynamic import)

- **XR boot + session** (`src/main.ts` + `src/input/xrInput.ts`):
  `createDefaultXRExperienceAsync`, `local-floor`, engine created with
  `xrCompatible: true`, `preserveDrawingBuffer` off for XR sessions.
  All XR code lazy-loaded via dynamic `import()` — non-XR users pay no
  bundle cost. The flat bundle is 334 KB gzip as of Nov 29, already over
  the 330 KB budget; the XR chunk is budgeted separately (VR-5).
- **XR rig** (`cameraController.ts`): the flat `CameraController` is
  suspended in XR — no `cam.update()` rewrites, no diorama↔chair dolly
  anim, no `scene.activeCamera` reassignment while in XR. On session
  start the rig is positioned so feet land on sand at the chair seat
  (seatX, CHAIR.seatZ, eye 1.15 m seated reference); on exit the
  pre-XR camera/mode is restored exactly.
- **In-headset UI** (`src/ui/xrUi.ts`, `@babylonjs/gui`): wrist tool
  belt, floating panel, bag tray, settings panel. The DOM HUD (~19
  files in `src/ui/`) cannot render in immersive-vr and is read-only
  reference for XR — no DOM changes except where XR UI reads the same
  state.
- **Sky dome** (`src/render/sky.ts`): the screen-space sky `Layer`
  (sun/moon placed by screen fractions) has no meaning in stereo and
  becomes a 3D dome + gradient shader, sun/moon positioned by world
  direction from `palette` sunDir. Day/night palette logic unchanged.
- **XR perf tier** (`src/platform/quality.ts`, `src/config.ts`): low
  grid default in XR, XR render scale + fixed foveated rendering
  (§8). `tierFromBench` (sim-ms benchmark) must NOT choose the XR tier.

### Rules that keep the sharing honest

- **No XR branches in `gestures.ts`.** PointerEvent / wheel /
  keyboard stays flat-only. XR input lives in `src/input/xrInput.ts`.
- **No DOM in XR.** Nothing in the XR layer reads `document` layout
  or renders DOM. State is shared; presentation is per-client.
- **No second sim, ever, in v1.** A behaviour change lands in
  `src/sim/*` once and reaches web + VR together. Any proposal to
  fork sim logic for VR is a plan deviation, flagged in review.
- **Flat must not regress.** Every VR PR runs the flat web smoke +
  Capacitor iOS/Android smoke (VR-10). A VR change that breaks flat
  digging, the HUD, or sharing is a revert, not a follow-up.

### What the future Unity client reuses (contract, not code)

The future native rebuild (`docs/NATIVE_VR_PLAN_FUTURE.md`) does not
share TypeScript code — it shares the **contract** defined here:

- API endpoints + bearer sessions + BCH1/BCH2 bytes (this section).
- Palette / config / catalog values as data.
- Sim determinism: same seed + inputs → same field hashes. The
  checks defined now (VR-1 round-trip, VR-10 regression) are what the
  future native client will run against — a beach saved on web must
  load identically in Unity, and vice versa. The Lean reference
  (§14) is the third implementation in that cross-check when the
  native port lands.

## 2. Skew prevention — one sim, one deploy, one release

Mark's concern (Nov 30): a native Unity client would skew away from
the web client — two sims, two renderers, two release cadences, every
feature and bug fix paid for twice. WebXR avoids that skew by
construction, and this plan protects the property:

- **One sim.** `src/sim/*` is the only sim. Web and VR dig, erode,
  slump, and heal through the same code. There is nothing to keep in
  sync because there is only one copy.
- **One deploy.** WebXR ships in the same Cloud Run deploy as the web
  game (staging-first, same SHA pinned — §12). VR is not a separate
  release train; it is the same `dist/` with an XR session entry.
  The Horizon Store PWA wraps the same site (VR-9); a store update is
  a web deploy + a Bubblewrap rebuild of the same manifest, not a
  second codebase.
- **One release.** A feature, a tuning change, or a bug fix lands once
  and reaches web + VR together. Release notes carry one line per
  player-visible change, whether it was seen on a phone or in a
  headset.
- **The skew risk returns with Unity — and that is the point of the
  contract in §1.** When the future native version starts, it starts
  from the API + BCH + palette/config contract and the determinism
  checks defined here. The contract tests are written now, in the
  WebXR program, so the future port has something to prove itself
  against instead of drifting silently. Nothing in v1 forks logic in
  anticipation of Unity; the fork, when it comes, is a new program
  with its own plan.

## 3. Two modes — chair on the beach + tabletop miniature

The web game already has two modes on one world
(`src/input/cameraController.ts`, verified Nov 30): the same sim, the
same sand fields, the same meshes, the same objects — two cameras, one
active. Diorama is an orthographic `ArcRotateCamera` (floating-island
view); chair is a perspective `FreeCamera` at 1.15 m seated eye height,
seat at `WORLD_SIZE_Z / 2 - 5.5`, looking out to sea. Scenery swaps
mid-transition: diorama shows the stepped rock base, apron, and
cut-away water skirt; chair hides apron + water skirt and shows the
`Horizon` open sea instead. Switching on web is a 1.7 s animated
dolly-zoom (`setMode`); scenery swaps at t >= 0.5.

In VR the *idea* is identical and the *projection* is not: XR cameras
are always perspective, stereo, head-tracked — there is no
orthographic mode. So the diorama becomes a miniature, not an ortho
view. Chair carries over almost directly.

### Mode A — Chair: standing on the beach (1:1)

- You are on the sand at 1.15 m virtual eye height, sea ahead, static
  shore left/right, sun/moon and horizon haze. Same as the web chair
  view, now true first person with 6DoF head look.
- Locomotion: free-fly 6DoF is core (§6) — orbit above, dive to the
  waterline, fly the shore to neighbors, pull back to the full view.
  Teleport + walk (1.8 m/s, existing chair-walk rule) are the
  comfort/accessibility options, not the locomotion model.
- Digging: pinch (or trigger) to dig, ray up to ~8 m so you can dig
  the waterline without walking into the sea. Hold-to-deepen
  unchanged (sim-side: 0.15→0.6 m/s over ~1.2 s, rim, slump, 1.2 m
  depth limit). Brush ring follows the ray hit; brush radius is
  distance-based, as it already is in the web chair view.
- Scenery: Horizon open sea ON; rock base / apron / water skirt OFF.
- UI: wrist belt travels with you; undo + waves + "back to model" on
  a small chest-height panel summoned palm-up, hidden on look-away.
  Bag as a waist-height shelf. Shore signs at the waterline when off
  your own beach (favorite ☆, glide home ⌂).

### Mode B — Tabletop diorama: the beach as a model (~1 m)

- The 32×32 m beach as a tabletop model ~1.2 m in front of you,
  ~0.9–1 m across at arm's reach, tilted 34° toward you (range
  12–80°). Default scale ~1:32, zoomable 0.5–2× around the point
  under hand/gaze. This is the UX brief §1 recommendation, and the
  comfort-safe default: you never move, guardian is your arms, not
  your feet.
- You stay put; the world comes to you. Rotate by grab-and-turn or
  thumbstick, snapping to 45° on release (existing snap rule). Pan by
  grabbing empty space and dragging; the model slides under your hand,
  clamped so it never leaves reach.
- Digging: reach in and touch the sand. Ray within ~15 cm switches to
  touch mode — brush follows fingertip directly. Pinch-hold digs,
  same hold-to-deepen rule. Brush is world-size anchored to model
  scale: default ~0.5 m of beach (about a fist on the model). Resize
  two ways: pinch-zoom the model (same hand covers less sand), or
  two-hand pull-apart to grow/shrink the ring directly. Range 0.25 m
  (2-cell minimum) to ~2 m.
- Two-hand scale/rotate the model: both hands pinch and pull apart to
  scale, twist to rotate (45° snap on release).
- Scenery: rock base / apron / water skirt ON (the floating-island
  look reads correctly at small scale in perspective); Horizon OFF.
- UI: wrist belt on the non-dominant forearm (5 tools); floating panel
  at the model's right edge (undo big and round, redo on long-press,
  waves calm/pause, "step onto the beach"); bag as a tray above the
  table with 3D thumbnails; name/status tag above the model.
- Audio: slightly quieter, "heard from above"; chair is full presence.

### Switching between modes

Reuse the web transition, adapted for XR — you move the rig / scale
the world root, you do not swap cameras (the headset owns the camera).

- Trigger: "step onto the beach" button on the floating panel, or
  "back to model" on the palm-up panel / B button. Wrist-belt
  accessible in both modes.
- Chair → tabletop: slow eased 2.5 s glide up and back with a soft
  fade at the midpoint (the existing scenery-swap point), scale the
  beach group down to table size, hide Horizon, show rock base/apron.
  Interruptible — any button press cancels back.
- Tabletop → chair: reverse — scale back up to 1:1, hide rock
  base/apron, show Horizon, place feet back on the sand at the seat
  position (seatX follows where the tabletop was centred, as on web).
- Comfort: no acceleration curves, vignette during the glide, stable
  horizon throughout. Fast scripted camera moves are the #1 nausea
  trigger, so keep it gentle.
- Fly-around sits between the two: fly up from the chair to ~40 m and
  you get an overview at true scale — diorama-like without shrinking
  the world. It does not replace the tabletop; it is the third way to
  see the whole beach.

## 4. WebXR boot + Phase 0 gate (VR-1) — first work after this plan lands

> **Started Nov 30, 2026 (Mark's go-ahead 17:38 PT).** The plan landed
> as PR #285, lifting the 17:29 PT hold. The spec is
> `docs/VR_PHASE0_SPIKE.md` (viewer-only, chair only, 72 Hz GO gate,
> 3–5 days) and VR-1 is in progress under issue #264, run exactly to
> that spec. On-device numbers are still unmeasured — the gate is open
> until a Quest 3/3S run reports.

VR-1 is the perf go/no-go gate. Stand on the beach in a Quest 3/3S
headset via WebXR in the Quest Browser: look around, waves + day cycle
live, exit cleanly, steady 72 Hz. No interaction, no UI. Do not commit
to VR-2…VR-10 until it holds 72 Hz on device.

- `navigator.xr?.isSessionSupported('immersive-vr')` gates an "Enter
  VR" button (DOM, flat mode only); unsupported browsers see nothing new.
- `scene.createDefaultXRExperienceAsync({ uiOptions: { sessionMode:
  'immersive-vr', referenceSpaceType: 'local-floor' } })`,
  `requiredFeatures: ['local-floor']`. Hand tracking is NOT a required
  feature (it is the input model in VR-3, not a session requirement).
- Engine created XR-compatible: `new Engine(canvas, true, {
  xrCompatible: true })`. `preserveDrawingBuffer` off for XR sessions
  (rework share-screenshot to render-then-capture; flat-mode sharing
  must keep working).
- XR code lazy-loaded via dynamic `import()` so non-XR users pay no
  bundle cost.
- CameraController suspended in XR (see §1). On exit, pre-XR
  camera/mode restored.
- Sky Layer replaced in XR with a 3D sky: sky dome/gradient shader +
  sun/moon positioned by world direction (reuse `palette` sunDir — do
  not project to screen fractions). Day/night palette logic unchanged.
- Chair-view scenery is the XR default: horizon + open sea visible;
  floating-diorama rock base / slab skirts hidden in XR (they look
  wrong from inside at eye level).
- Floor alignment: on `onInitialXRPoseSetObservable`, rig positioned
  so the user's feet land on sand at the chair seat (seatX, CHAIR.seatZ,
  eye 1.15 m seated reference). User does not spawn under the sand.
- Frame pacing: battery-saver frame-skip disabled in XR;
  `setHardwareScalingLevel` dynamic resolution replaced in XR by XR
  render scale (start 0.7–0.8) + fixed foveated rendering level 2.
- XR tier: force low grid (192²) initially.
- Session pause/resume: sim worker survives backgrounding; session
  resumes cleanly.
- **Gate (measured on device, not from the audit):** 72 Hz sustained
  (no sustained dip below 72, no half-rate reprojection judder) on
  Quest 3/3S at 400 things with the settings above, and at 2,000
  things with at most one documented cut (e.g. render scale 0.7, or
  neighbour-slab cap). Head-tracked graphics within 4 s. 90 Hz is the
  stretch — record it, do not gate on it. If 72 Hz does not hold at
  400 things, report NO-GO with numbers and the cut that failed — do
  not proceed silently. The spike spec's §6 states the consequence:
  NO-GO means the native Unity plan proceeds, with the spike's numbers
  cited as the justification for accepting the skew cost.

## 5. Presence — XR rig, chair + tabletop (VR-2)

VR-2 makes presence correct in both modes. (The original VR-2 body
said the miniature was out of scope pending a decision; that decision
is now made — both modes ship in v1, §3 — and the body is superseded
by this section.)

- **Chair rig:** on session start, position the rig so feet land on
  sand at the chair seat; eye height 1.15 m as the seated reference;
  standing users get real height from `local-floor`. Sand height
  under the rig comes from the heightfield (not a flat floor): rig Y
  follows sand height at the player's XZ. On session end, pre-XR
  camera/mode (diorama or chair) restored exactly; no stuck camera,
  no mode flip.
- **Tabletop rig:** the beach group scales to ~1 m at ~1.2 m in front
  of the player, tilted 34° toward them. The rig does not move; the
  world root scales and positions the model. The player never moves.
  Guardian is arms, not feet.
- **Mode switch (VR-2 owns the rig side, VR-6 owns the glide):**
  2.5 s eased glide with a soft fade at the midpoint, scenery swaps
  at the midpoint, interruptible by any button press. Chair → tabletop
  scales the beach group down; tabletop → chair scales back up to 1:1
  and places feet back on the sand at the seat position.
- `forward()` works with the XR camera active; `ray(sx, sy)` /
  screen→ray helpers are unused in XR (hand/controller ray replaces
  them) and must not fight the XR camera.
- Near plane: props at the user's feet must not clip (chairCam minZ
  0.05 is the reference; XR near plane is runtime-controlled — verify
  on device).
- Neighbour slabs: cap visible neighbours in XR (shore window can show
  several slabs; each multiplies draw calls in stereo).

## 6. Input — hands-primary Minority Report + free-fly bridge (VR-3 + VR-6)

Mark's Nov 30 steer supersedes the UX brief's controllers-default
recommendation: **hand tracking is primary, controllers are fallback,
every interaction doable hands-only.** (The original VR-3 body said
controllers-only at launch with hand tracking deferred to v1.1; that
is reversed by this section.)

### VR-3 — Digging, tools, brush

- New module `src/input/xrInput.ts` (do not rewrite `gestures.ts` —
  PointerEvent/wheel/keyboard stays for flat mode). `Gestures` gets no
  XR branches.
- **Pinch to dig:** thumb+index pinch over sand = dig; hold-to-deepen
  rule unchanged (sim-side: 0.15→0.6 m/s over ~1.2 s, rim, slump,
  1.2 m depth limit). Pinch point drives the brush via the existing
  `SandPicker.pick(ray)` — no picker change (camera-agnostic). Ray
  within ~15 cm of the sand switches to touch mode: brush follows the
  fingertip directly. Ray up to ~8 m in chair mode.
- **Brush resize:** two-hand pinch + pull apart/together, 0.25 m
  (2-cell min) to ~2 m; ring shows size live. In tabletop mode,
  pinch-zooming the model also changes the effective brush (same hand
  covers less sand), mirroring the flat zoom rule.
- **Two-hand scale/rotate the model (tabletop):** both hands pinch
  and pull apart to scale 0.5–2×, twist to rotate (45° snap on release
  — the existing rule).
- **Finger scrub / grab:** open-hand drag in the air pans/rotates the
  view context; grab-and-throw for objects (thrown with velocity, sim
  settles them).
- **Swipe panels:** swipe through floating panels in the air (bag tray
  pages, leaderboard tabs); finger-point to select — pick one
  confirmation (dwell or pinch-confirm) in VR-3, document it, be
  consistent everywhere.
- **Controllers as fallback:** trigger = pinch, squeeze = grab, Y
  cycles tools, A = undo (hold A = redo, mirroring flat mode).
  Controllers take over automatically on pickup.
- **No haptics in hand mode — replace with confirmation:** visual ring
  pulse + soft sound tick on every successful action (dig start, place,
  select, undo). Controllers keep haptics (pulse on dig/undo, light
  ticks while digging, stronger pulse when the hold-to-deepen ramp
  engages). Say in settings that hand mode has no haptics — don't fake
  it.
- **Robustness:** open palm facing the beach = stop (no accidental
  digs while gesturing); low-confidence hand tracking shows a faded
  hand, not a frozen one.
- **Calm feel preserved:** no score popups, no particle bursts. The
  wave wash-away is the reward.
- Sim-side rules unchanged. `BRUSH.screenRadiusPx` (24 px) is
  meaningless in XR — world-radius brush, default ~0.3 m at
  controller distance in chair mode, ~0.5 m of beach in tabletop mode.

### VR-6 — Locomotion, comfort, fly

- **Free-fly 6DoF is core** (Mark, Nov 30) and is the bridge between
  modes: orbit above the beach (up to ~40 m, whole 32 m diorama in
  view), dive to the waterline (min height ~0.3 m above sand/water —
  never under the sand), fly along the shore to neighbors (shore window
  loads ahead, same 6-each-way paging as web). Hand-directed flight
  primary (point with the open hand / pinch-and-hold to fly toward the
  hand direction; release to stop); thumbstick fallback (left
  thumbstick flies forward/back + strafe; right thumbstick turns,
  snap-turn 30° default, smooth turn opt-in). Speed 0.5–8 m/s, cruise
  ~3 m/s, grab-and-slide speed handle, speed shown as a small label.
  Every flight action must also be doable hands-only.
- **Teleport is the comfort default, not the locomotion model:**
  non-dominant-hand point + trigger (or open-palm point + pinch),
  arc + landing ring, release to move; facing preserved. Targeting
  through `SandPicker.heightAt()` on the ray's XZ (do NOT make beach
  meshes pickable — `isPickable=false` stays). Targets are along-shore
  (including neighbour beaches via the shore window); walking into the
  sea / off the beach is not a valid target.
- **Smooth walk (opt-in setting, default off):** left thumbstick,
  1.8 m/s along the shore axis, ease-in only, 4× on sustained hold
  (mirrors chair walk); dynamic vignette while moving + fixed horizon
  reference. If the headset reports a stationary (seated) guardian,
  smooth walk disables itself with a status line saying so.
- **Comfort preset is the default:** teleport + snap-turn + vignette
  strong. "Reduced comfort" (smooth walk/turn, vignette light) is
  opt-in behind a settings toggle. No acceleration curves on walking;
  horizon never bobs.
- **Stop/return:** a "home" gesture/button glides back to the player's
  own beach (eased, vignette, interruptible).

## 7. In-world UI — Babylon GUI 3D (VR-4)

The DOM HUD cannot render in a headset. Everything becomes Babylon
GUI 3D (`GUI3DManager`, holographic buttons / plane panels), in the
same pastel palette, labels + status only (no-notes rule holds — the
guide stays on the website).

- **Wrist tool belt (non-dominant forearm), both modes:** 5 tools
  (look/dig/build/smooth/bulldozer) as round icon buttons. Raise the
  wrist to glance; tap with the other hand (or finger-point + pinch)
  to switch. Always available, never occludes the beach.
- **Floating panel (tabletop):** big round undo (curved-arrow icon),
  redo on long-press, waves calm/pause toggle, "step onto the beach".
  World-locked to the table's right edge; fades after 5 s idle,
  returns on wrist-flick / Menu press.
- **Palm-up panel (chair):** undo + waves + "back to model" on a small
  panel floating at chest height, 0.6 m ahead, only while the
  non-dominant palm faces you. Hides on look-away.
- **Bag:** pouch icon on the wrist belt → tray panel above the table
  (tabletop) or waist-height shelf (chair) with owned items as 3D
  thumbnails; pinch-hold an item, release over sand to place; pinch a
  placed item to pick it back up (same rules as web). Size =
  grab-and-slide handle (logarithmic, same ranges).
- **Settings / account / checkpoints / beaches:** one "…" button →
  single modal panel, ≤6 controls, dismiss by tapping outside /
  palm-down. One panel at a time. Includes the sign-in flow design
  (see §11 / open decision D5).
- **Status line:** place label / "whose beach" / errors as a small
  floating tag. No paragraphs, no hints.
- **Readability:** type ≥28 px at 1 m, icon + label on every button,
  color never the only signal. UI costs no frames while hidden
  (disable renderers, don't just fade alpha).
- **Out of scope (2D-only through Phase 2):** shop, claw machine,
  vending machine, account sign-in, leaderboards, checkpoints UI,
  beach-file import/export — usable after exiting VR. Shop shows owned
  items only in v1 (see §11); no purchase UI in this issue.
- Add `@babylonjs/gui` (new dependency) behind the XR dynamic import
  from VR-1 — flat bundle must not grow for non-XR users.

## 8. Perf — 72 Hz target, 90 Hz stretch (VR-5)

The risk that can kill the project outright — measure on device, do
not guess. Audit numbers are the bar (not measured results): WebXR
stereo at Quest 3 native res is ~9.1M px/frame, ~163 draw calls flat
→ ~326 stereo, vertex texture fetch ~18 fetches/vertex is the top GPU
risk. Frame budgets: 72 Hz = 13.9 ms, 90 Hz = 11.1 ms total CPU+GPU
per frame. A miss = half-rate reprojection judder.

- **Target 72 Hz sustained on Quest 3/3S; 90 Hz is the stretch.**
  VR-1's Phase 0 gate decides viability; VR-5 runs alongside Phase 1
  and owns the sustained numbers.
- XR render scale auto-tune: start 0.7, step up/down on measured frame
  time (XR equivalent of flat dynamic resolution;
  `setHardwareScalingLevel` does not apply in XR — use XR framebuffer
  scale factor).
- Fixed foveated rendering level 2 on by default; level exposed in
  settings.
- XR quality tier: low grid (192²) default in XR; `tierFromBench`
  (sim-ms benchmark) must NOT choose the XR tier — XR tier comes from
  headset capability + measured frame time.
- Frustum culling re-enabled in XR: `scene.skipFrustumClipping=true`
  + `alwaysSelectAsActiveMesh=true` on every beach mesh defeats
  culling and doubles wasted work in stereo — scope the fix to XR
  (flat behaviour unchanged unless the fix is provably safe everywhere).
- Neighbour-slab cap in XR (see VR-2) enforced and measured.
- Vertex cost: profile the sand/water vertex shader (~18
  float-texture fetches/vertex, 65,536 verts/mesh at medium grid). If
  over budget, reduce `fieldAt()` taps (e.g. sample ±1 only) or
  precompute normals in the sim frame — implement the cheapest
  effective reduction and measure before/after.
- Texture upload: profile `RawTexture.update()` (1 MB/sim frame at
  256²) + `picker.updateFromFrame()` JS copy inside XR frames; switch
  to half-float textures only if precision allows and measurement
  justifies it.
- Hot-loop allocations: audit `renderer.update()` + `main.ts` loop for
  per-frame `new Vector3` etc.; reuse temp vectors. GC pause inside
  13.9 ms = dropped frame at the 72 Hz target (11.1 ms at the 90 Hz stretch).
- Verify on-device whether the Quest path is multiview single-pass or
  two-pass (do not assume from typings); record the finding in the PR
  and in this plan.
- Bundle: XR + GUI code stays behind dynamic `import()`; raise the
  `perf/budget.json` bundle number only for the XR chunk, in the same
  commit, saying why.
- Worst cases measured: 2000-thing beach, fast flight along the shore
  (paging), big wave sets. OVR Metrics Tool: sustained fps, CPU + GPU
  ms, dropped frames. **If 72 Hz does not hold, report NO-GO with
  numbers and the proposed fix — do not proceed silently.**

## 9. Audio + haptics (VR-7)

- Audio: replace head-locked `StereoPannerNode` (seaPan from camera
  right vector — wrong in VR) with HRTF `PannerNode`s; drive
  `AudioContext.listener` position/orientation from the XR camera pose
  every frame (or use Babylon spatial Sound — pick whichever fits the
  existing procedural graph with less churn, and say why in the PR).
- Procedural graph reused: ocean bed, wash driven by run-up rate,
  backwash fizz, granular dig scrape, rare gulls, optional pad. Attach
  layers to world positions: waves at the waterline, scrape at the
  brush point, gulls overhead.
- Volume follows mode: quieter "heard from above" in tabletop mode;
  full presence at beach level.
- Haptics (controllers only): light ticks while digging, stronger pulse
  when the hold-to-deepen ramp engages, soft bump on undo, gentle
  double-tap when a wave washes over a fresh dig (tied to the sim's
  wetting event), tick when the brush ring snaps to a valid placement.
  No haptics or audio for UI hover — single soft tick on button
  activation only. No haptics in hand-tracking mode (hardware
  limitation — say so in settings, don't fake it).
- Entering XR is itself a user gesture: audio unlock rides on session
  start (no separate start-screen tap in VR).

## 10. Shore, neighbors & leaderboard

Same mechanics as web, better in VR. Visiting works the same: in
tabletop mode, panning past your beach's edge slides the model to the
neighbor's beach (existing shore loading: 6 each way, paged); the
neighbor's name tag floats above their model. You cannot dig their
beach — the brush ring turns grey + a dull visual/audio denied cue
(controller: dull "denied" buzz). In chair mode, fly/teleport along
the shore; each neighbor's stretch has its name tag and a small wooden
sign at the waterline (☆ favorite, "⌂ my beach" glides home).
Leaderboard: trophy icon on the wrist belt → panel, same two tabs (All
time / Rising), rows with rank, name, stars, "visit" (fly there, or
jump-cut with a fade + vignette). Visit by code from a panel (Meta
system keyboard or a code pad — the implementing issue picks one and
documents it). Favorites from signs/tags, list in settings with visit
buttons. **No avatars, ever, in v1** — neighbors are beaches, not
people; if presence is ever wanted, a small drifting lantern, not a
body. (Implementation: leaderboard panel in VR-4's GUI layer; shore
signs + glide in VR-6; no separate issue.)

## 11. Commerce — Meta IAP fork + v1 play-only (VR-8)

The IAP fork from the distribution report still applies, unchanged —
and is flagged here, not buried.

- **Stripe / Xsolla / web checkout is PROHIBITED inside a Horizon
  Store-distributed app** (Meta App Policies §1.1.1, updated Nov 25,
  2026). The store build must never present web checkout. Stripe stays
  only on the web version — and on the Quest Browser build, which is
  not a store app, so the existing web shop behaviour (Stripe web
  checkout) is allowed there.
- **Meta IAP (Digital Goods API):** one-time items only, no
  subscriptions (Oct 2026); only when installed from the store
  (alpha/beta count; sideload needs a debug flag). Requires a Data Use
  Checkup + requesting the IAP feature. Meta takes 30% of app and IAP
  sales, collects tax/VAT, pays monthly in USD. Payouts need bank +
  tax details (W-8/W-9); bank-account name must match the developer
  account name (most common payout-rejection cause).
- **Server branch (designed in VR-8, built as a follow-up):** Meta
  Quest IAP receipt verification as a new platform branch on `POST
  /api/store/purchase`, which currently handles Apple/Google only
  (`server/src/store.ts`: `store: 'apple' | 'google' | 'dev'`). Same
  grant-once / refund-revokes semantics as Apple/Google.
- **v1 decision (recommended, needs Mark's sign-off): play-only.**
  Owned items work; shop / claw / vending show owned items + a "buy
  on web or phone" status line. No purchase UI in VR in v1. Real VR
  checkout is a separate follow-up project. Decide the economy before
  building the store version — do not ship Stripe checkout inside a
  store app.
- **Sign-in from a headset:** Google/Apple ID-token sign-in has no
  browser redirect inside VR. VR-8 (with VR-4) designs the flow (e.g.
  headset shows a code, user completes sign-in on phone/web, client
  polls; or Meta account linking) and implements the minimal working
  version, or documents it as blocked with the exact blocker. Open
  decision D5.

## 12. Distribution — Quest Browser first, Bubblewrap PWA second (VR-9)

Ship two ways, in order. Target Quest 3/3S only.

- **Phase 0 (browser, first):** `https://play.beech.games` opens in
  Quest Browser → "Enter VR" works (HTTPS already qualifies). Since
  Horizon OS v74 the "Add this page to your library" shortcut is the
  no-store install path — verify and record the steps. PWA offline
  path verified: service worker + cached assets keep the game working;
  record the controller-model CDN behaviour (VR-3's open question) —
  if runtime-fetched controller meshes fail offline, cache them or
  accept laser-only offline. No store discoverability / payments in
  Phase 0 — that is expected, not a bug.
- **Phase 1 (store PWA):** package with
  `@meta-quest/bubblewrap-cli`: `bubblewrap init
  --manifest=https://play.beech.games/manifest.webmanifest
  --metaquest` → keystore → `bubblewrap build` → `adb install` to
  test on device. `assetlinks.json` published at
  `https://play.beech.games/.well-known/assetlinks.json` with the key's
  SHA-256. **Critical: if Digital Asset Links fails, immersive does
  NOT launch at all** (2D falls back to a URL bar; immersive fails
  silently). Verify the association on device before submitting.
  Target SDK 34; package is immersive WebXR (launches straight into
  VR on icon tap — icon tap counts as the user gesture; the app must
  auto-enter VR on launch). No hybrid 2D/immersive — the choice is
  made once at packaging.
- **Signing key custody:** same package ID + key for every update;
  losing the keystore = cannot update the app. Record where the key
  lives (owner-held, never in git).
- **Release channels:** Alpha/Beta/RC (default 200 users/channel, up
  to 2500 on request) for staged rollout.
- **VRC self-test** on a real headset before submission: APK <1 GB,
  64-bit only, Signature Scheme v2, ≥60 fps sustained is the VRC floor
  (this project targets 72 Hz minimum, 90 Hz recommended), head-tracked graphics or VR loading indicator
  within 4 s, load-to-interactive <15 s, no thermal throttling in
  first 5 min, no crashes, single-player pauses on system request,
  reset-forward-direction control, focus-loss behaviour (keep
  rendering, hide hands/controllers, ignore input), live
  privacy-policy URL, only necessary permissions (no precise
  location/telephone — auto-reject).
- **Store assets:** hero 3000×900, cover 2560×1440, square 1440×1440,
  portrait 1008×1440, icon 512×512, exactly 5 screenshots 2560×1440
  (real in-headset gameplay, no duplicates/mockups/logos), trailer
  MP4 H.264+AAC 1080p–2K 30 s–2 min + cover. Title on art matches app
  name exactly; safe area inner 80%; no badges/taglines/prices/other
  platforms' headsets.
- **Age/content:** IARC questionnaire; Beech is low-risk casual,
  target comfort rating Comfortable (stationary/teleport, no camera
  motion). Mismatched rating is a common rejection — do not overclaim.
- **Submission timeline:** submit ≥2 weeks before launch; two-stage
  review (technical VRC, then content/polish).
- **Capacitor APK is NOT a VR path:** WebXR is unsupported in Android
  WebView, so no immersive session. Do not build it.
- **Owner-only steps (Mark — agents cannot do these):** Meta developer
  account + organization verification (govt photo ID, possible live
  selfie; Business path needs incorporation docs). Bank + tax details
  (W-8/W-9); bank-account name must match developer account name.
  Privacy policy URL (live). Data Use Checkup if Platform SDK features
  are used (recertify annually or the app is removed).

## 13. QA — WebXR smoke, device pass, guide (VR-10)

Runs continuously from VR-1; final sign-off blocked on VR-1…VR-9
landing. Nothing ships on "it worked in the emulator."

- WebXR smoke test (headless where possible, scripted where not):
  session support detection, Enter VR button presence/absence by
  capability, session start → render → exit without errors, sim keeps
  running across session pause/resume. Extend `scripts/smoke.mjs` or
  add `scripts/xr-smoke.mjs` — document which parts cannot run headless
  and why.
- Device test pass on Quest 3 and Quest 3S: Phase 0 viewer (VR-1),
  digging (VR-3), UI (VR-4), teleport/comfort/fly (VR-6), audio
  (VR-7), 5-min 72 Hz sustained run (VR-5 numbers recorded).
  Checklist with pass/fail per item, pasted into the PR. Device pass
  needs a physical Quest 3/3S (owner).
- No regressions: flat web + Capacitor iOS/Android smoke (existing
  `npm run smoke`, account/neighbour/shore/beaches/leaderboard/
  checkpoint e2e where touched) still green. Green PR checks are NOT
  proof the Android app compiles — note that for any native-adjacent
  change.
- Guide: update `server/src/guide.ts` with a VR section (how to enter
  VR, controllers, comfort, what is 2D-only in v1). The game UI itself
  carries no notes (labels/status only).
- Release notes: every player-visible VR change gets a plain-words
  line in `server/src/releaseNotes.ts` (newest first). Never mention
  the claw's starter gifts.
- `docs/STATUS.md` updated with the VR milestone table (M-VR0…M-VR4
  status) in each phase PR; VR-10 owns the final state.

## 14. Playbook + Lean — all techniques, TypeScript adaptation

Mark asked (Nov 30) that all techniques in the AI agent playbook
(`markjen.com/playbook/`, 17 sections) be used in this work. They map
to the WebXR program as follows. (The playbook draft §4 still says
"never review your own PRs" — that is **stale**: Mark reversed it
Nov 30, and self-review by a separate Muse instance now counts as
reviewed, outside review welcome but not required. The corrected rule
is what this program follows; the playbook draft needs the same fix.)

- **Applies as written (§1–§5, §8–§13, §15–§17):** principles (human
  as director, proof over claims, one source of truth per thing, fix
  it don't offer to fix it); repo setup (branch protection day one,
  no direct main, CI as gate); parallel agents (one worktree per
  agent, HTTPS pushes via gh, no stash); review discipline (separate
  Muse instance reviews, verdict first line LAND / LAND WITH NITS /
  CHANGES REQUESTED via `gh pr review --comment`, never
  `--approve`/`--request-changes`; nits fixed without re-review;
  land once reviewed + CI green without re-asking); PR merge checks
  (required = only checks that run on every PR); planning discipline
  (plan + mockups approved before code on big changes); Terraform/WIF
  IaC; staging-first + same-SHA promotion (the WebXR build ships in
  the same staging → e2e → prod flow as the web game); e2e gating
  promotion; secrets in Secret Manager; structured logs + alerts +
  client-error feed; domains/DNS/SSL; human-only list; RSI loops
  (triage, one ready item per run, file gaps with evidence, report
  only on change).
- **Specs before code (§7) — unchanged:** TLA+ models before code for
  anything with rules or durable state (sim rules, checkout/grant/
  revoke, shore paging). The Beech prod-issue rule already applies:
  any prod issue updates the TLA+ model first (where shared state is
  involved) and adds a regression test that fails before / passes
  after. Say in the PR when no model is needed, and why. Mockups
  before UI: the VR UI (wrist belt, panels, bag tray) is mocked up
  before it is built; the UX brief (§§4, 9) is the starting mockup
  deck, not a substitute for one.
- **Formal verification (§6/§7) — TypeScript adaptation:**
  - Verus is Rust-only — does not apply to this TypeScript codebase.
  - **Lean 4 as the playbook intends it:** write a Lean 4 model of
    the pure functions (sim conservation, pricing/payout math,
    validation), prove properties there, differential-test Lean vs
    TypeScript. That is the executable-reference pattern, and it is
    the right home for a future sim determinism proof (same seed +
    inputs → same field hashes across implementations) when the
    native port lands.
  - **LemmaScript for TypeScript:** the same discipline, in the
    language the app is written in. LemmaScript (Midspiral, tech
    preview 0.6.6, Nov 2026) proves TypeScript itself: ordinary
    TypeScript with `//@ requires`, `//@ ensures`, and loop
    `//@ invariant` comments; `lsc gen` translates to Dafny
    (default) or Lean 4, `lsc check` regenerates and runs the
    verifier. Apply it to the same pure functions as elsewhere —
    pricing, payout/settlement math, validation — and evaluate it on
    one pure module first; adopt repo-wide only if that module's
    proof stays green and cheap. Know its limits: tech preview from
    mostly one developer, no published benchmark; the proof is about
    the translation (with `number` treated as an unbounded integer,
    not a float); the proof stops at the boundary — guard it with
    runtime checks (`lsc guard`), branded types, Zod, and fast-check
    property tests at the edges. Never hand-edit a generated file.
  - **Static analysis is the cheap layer, and it runs on every PR:**
    TypeScript typecheck, unit tests, headless-browser smoke test,
    perf budgets (`npm run perf` against `perf/budget.json`). These
    are required CI jobs; a new check that isn't required is a
    suggestion agents will learn to ignore.
  - Verification has the same review discipline as code: a proof
    change goes up as a PR, gets a separate-instance review, and
    lands only when the verification job is green. A model or proof
    that no longer matches the code is worse than no model at all —
    spec, model, proof, and implementation change in the same PR.

## 15. Phases, issues & timeline

| Milestone | Scope | Issues | Estimate |
|---|---|---|---|
| **M-VR0 — spike** | Phase 0 viewer, chair only, 72 Hz GO gate (spec: `docs/VR_PHASE0_SPIKE.md`, first work after this plan lands) | #264 (VR-1) | 3–5 dev-days |
| **M-VR1 — dig & move** | Controller + hand input, rig, teleport/fly, UI skeleton | #265 (VR-2), #266 (VR-3), #269 (VR-6) | 1–2 wks |
| **M-VR2 — full game** | GUI 3D UI, bag, shore/leaderboard, audio, perf pass | #267 (VR-4), #268 (VR-5), #270 (VR-7) | 2–4 wks |
| **M-VR3 — polish + distribution** | Commerce gating, PWA packaging, store submission, QA | #271 (VR-8), #272 (VR-9), #273 (VR-10) | 1–2 wks dev + 2–4 wks store buffer |

**Total: ~6–10 weeks to shippable + store buffer.** The long pole is
perf (VR-5): if Phase 0 does not hold 72 Hz, the program stops there
and the native plan proceeds on the spike's numbers (§4).

**Issue list (all in `markjen/beech`, label `webxr-vr`):** #263
tracking; #264 VR-1 Phase 0 viewer; #265 VR-2 presence/rig; #266 VR-3
input (hands-primary); #267 VR-4 GUI 3D UI; #268 VR-5 perf 72 Hz;
#269 VR-6 locomotion/fly/comfort; #270 VR-7 audio/haptics; #271 VR-8
commerce; #272 VR-9 distribution; #273 VR-10 QA. Dependency order:
VR-1 first (perf gate) → VR-2/VR-3 → VR-4/VR-6/VR-7 → VR-5 throughout
→ VR-8 → VR-9 → VR-10 continuous. One PR per issue, one agent per
issue, one worktree per agent. Reviews: separate Muse instance per PR,
verdict first line LAND / LAND WITH NITS / CHANGES REQUESTED via `gh
pr review --comment` (never --approve/--request-changes). Nits fixed
without re-review; CHANGES REQUESTED needs a re-review on the new
head. Land in dependency order; verify each merge + staging/deploy
health before reporting it done. **No implementation swarm until this
plan lands and Mark has seen it.**

**What survives untouched:** the server, all API endpoints, BCH1/BCH2
format, sessions, shore/neighbor/leaderboard logic, palette/config
values, the sim's algorithms, the look, the DOM HUD (flat mode).

**What is new:** the XR layer only — session boot, rig, hand/controller
input, GUI 3D UI, sky dome, XR perf tier, Bubblewrap packaging.

## 16. Ship checklist (owner-only steps marked ★)

- [ ] Open decisions D2–D7 decided by Mark (§17) — D1 (WebXR) is settled
- [ ] M-VR0: Phase 0 viewer holds 72 Hz sustained on Quest 3/3S (VR-1 numbers)
- [ ] M-VR1: full session hands-only (dig, fly, bag, UI) with no controller on the table
- [ ] M-VR2: look-parity screenshots approved, 72 Hz sustained (VR-5 numbers), shore visit + leaderboard on device
- [ ] M-VR3: store PWA installs, auto-enters VR, assetlinks verified on device
- [ ] ★ Meta developer account + organization verification (govt ID / incorporation docs)
- [ ] ★ Privacy policy URL (live)
- [ ] ★ Bank + tax details (W-8/W-9); bank name matches developer account name
- [ ] ★ Quest 3/3S headset for testing (3S 128 GB $349.99 / Quest 3 512 GB $599.99, Nov 2026)
- [ ] ★ Signing key / keystore custody (owner-held, never in git); same package ID + key for every update
- [ ] VRC self-test passed on a real headset; comfort rating Comfortable
- [ ] Store assets + trailer (exact sizes in §12); IARC questionnaire done
- [ ] Data Use Checkup if Platform SDK features are used (recertify annually or the app is removed)
- [ ] Submit ≥2 weeks before launch; Alpha/Beta channel first
- [ ] Guide updated (`server/src/guide.ts` — VR section: enter VR, hands, fly, comfort, what is 2D-only in v1); release notes line per player-visible change
- [ ] Web regression: beach edited in VR loads byte-identical on web (same BCH bytes — must hold by construction, verified in VR-10)

## 17. Open decisions for Mark

- **D1 — Engine: WebXR? SETTLED (Mark, Nov 30, 17:25 PT).** Babylon.js
  WebXR with shared code is the v1 target. Unity is the future version
  (§20), not this one.
- **D2 — Tabletop default scale:** ~1 m (≈1:32), zoomable 0.5–2×?
  (UX brief recommendation; carried from addendum E8.)
- **D3 — Fly defaults:** cruise ~3 m/s, hand-directed flight primary,
  thumbstick fallback, snap-turn 30°? Teleport alongside flight as an
  accessibility option? (Carried from E10.)
- **D4 — Hands-primary bar:** hands-primary with controller fallback,
  everything doable hands-only — is that the bar, or must controllers
  be a first-class equal path? (Carried from E4.)
- **D5 — Sign-in from the headset:** code-on-phone flow vs Meta
  account linking vs defer sign-in to first launch on web/phone (beach
  plays signed-out until then)? (Carried from E5.)
- **D6 — Quest 2 support:** recommendation is Quest 3/3S only (Quest
  2/Pro new-app submissions end Dec 2027; weakest GPU). Support Quest 2
  only if it costs nothing — confirm that's acceptable. (Carried from
  E6.)
- **D7 — Shop economy in the store build:** v1 play-only (recommended)
  vs building Meta IAP in v1. Either way, no Stripe in the store build.
  (Carried from E7.)
- **D8 — Both modes in v1, or tabletop-first then chair?**
  Recommendation: both in v1, since fly already bridges them — but it
  costs the chair-mode teleport/vignette/sign work up front. (Carried
  from E9.)

## 18. Risks, ranked

1. **72 Hz on the Quest GPU in WebXR** — the reason for the Phase 0
   gate. The browser + WebGL2 overhead is the tax for zero skew. If
   Phase 0 does not hold, the program stops and native proceeds on
   measured numbers (§4). Mitigated by the gate itself: the decision
   is made in 3–5 days, before any Phase 1 work.
2. **Hand-tracking feel** — pinch reliability over a 20-minute calm
   session is unproven for Beech's hold-to-deepen digging. Mitigated
   by controllers as fallback and by VR-3's measured pinch-reliability
   report; if pinch proves frustrating, the fallback is controller-first
   with hands as an option (a Mark decision, not a silent change).
3. **Babylon GUI 3D maturity** — `GUI3DManager` + holographic buttons
   are the intended path, but panel readability at arm's length and
   text rendering quality need a prototype check before committing the
   whole HUD to it. Mitigated by VR-4's on-device readability report.
4. **Comfort of free flight** — flight is a motion-sickness risk in a
   game about staring at the ground while digging. Mitigated by
   vignette, stable horizon, ease-in-only motion, seated support,
   teleport as the comfort default, and VR-6's comfort testing.
5. **Sign-in from a headset** — no clean pattern exists yet; could
   block accounts in VR. Mitigated by designing it in VR-8 before
   building anything that depends on auth.
6. **Controller-model CDN offline** — controller glTF loads from the
   WebXR Input Profiles registry; if it fails offline, the PWA must
   still show lasers + logic. Mitigated by VR-3's offline check and
   VR-9's PWA verification.
7. **Scope: the XR layer is small, the temptation to fork is large.**
   Every "just this once, fork the sim for VR" proposal reintroduces
   the skew this plan exists to avoid. Mitigated by §1's rules and by
   flagging deviations in review.

## 19. Non-goals for v1

- A second sim or a forked renderer (see §1); avatars / live presence
  (never in v1); in-VR purchases (separate project); Quest 2 support
  (3/3S only); a Capacitor APK for VR (WebXR is unsupported in
  WebView); a Unity port (future version, §20); re-art-direction of
  the look; hand tracking as the ONLY input (controllers are fallback,
  always).

## 20. Future version — native Unity rebuild (parked, not cancelled)

The Unity rebuild (Unity 6.3 LTS, Meta XR All-in-One SDK v209, XR
Interaction Toolkit 3.7, URP forward, single-pass instanced stereo,
proposed repo `markjen/beech-quest`, same backend API, same BCH1/BCH2
bytes, free-fly 6DoF, Minority Report hand tracking primary, 90 Hz
target, 5–8 months to shippable parity) is **deferred to a future
version** (Mark, Nov 30, 17:25 PT). It is not cancelled. The full plan
is preserved, unchanged in substance, in
`docs/NATIVE_VR_PLAN_FUTURE.md`, and its issues #275–#284 are closed
as not planned with a pointer to that doc. When the future version
starts, it starts from the contract in §1 and the determinism checks
defined in §14 — and from the Phase 0 spike's numbers if WebXR hits a
wall later. Nothing in this plan forks logic in anticipation of Unity.
