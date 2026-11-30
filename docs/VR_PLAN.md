# Beech on Meta Quest — VR plan

> **Status:** plan for approval (Nov 30, 2026). Synthesized from three
> research reports: the Babylon.js WebXR technical audit, the Meta Quest
> distribution report, and the VR UX design brief
> (`~/workspace/beech-vr-design.md` — read it for the full interaction spec).
> **No implementation that commits a design direction starts until Mark
> decides open decision D1 below.** Work is tracked in GitHub issues
> #263–#273 (VR only — Beech normally tracks work in `docs/BACKLOG.md`).

## 0. The one-paragraph version

Beech in VR is the same beach, the same account, the same sim — played in
a Quest 3/3S headset through WebXR in the Quest Browser first, then as the
same site packaged as an immersive PWA in the Horizon Store. The sim worker
needs no changes. What gets rebuilt is the camera/input/UI layer: a
first-person on-the-beach view (the chair view, now true VR), controller-ray
digging through the existing `SandPicker`, and Babylon GUI 3D panels
replacing the DOM HUD. The first milestone is a viewer-only spike that
proves 72 Hz on device; if it cannot hold 72 Hz, the program stops there.
v1 is play-only: no purchases in VR. The store version must use Meta IAP
(30%) — Stripe/Xsolla web checkout is prohibited inside a store app.

## 1. Open decisions for Mark (decide before building)

### D1 — First-person on the beach vs miniature diorama (THE decision)
The UX brief recommends **diorama-on-table as primary** (the 32×32 m beach
as a ~1 m tabletop model). The technical audit says that is **not a reuse**:
orthographic cameras have no XR equivalent — the XR camera is always
perspective. A tabletop diorama in VR would be a faked scaled-down
perspective miniature in front of the user: new rig/scale work, not the
existing `ArcRotateCamera`. Chair view is the only lineage that reuses
existing work.

- **Option A (audit's recommendation, plan's recommendation): first-person
  on the beach as v1.** Reuses the chair camera, horizon, and static shore.
  The miniature diorama becomes a later mode (M-VR2+) if wanted.
- **Option B: miniature-diorama VR as v1.** Keeps the diorama identity and
  zero-locomotion comfort, but costs a new perspective-miniature rig,
  model-scale interaction, and its own playtesting — roughly a second
  presence mode built from scratch, before any perf proof exists.

Cost of the other path: whichever is not picked costs a full second
presence mode (rig + scale + input + UI placement) if added later. Do not
silently pick one — this plan ships nothing direction-sensitive until Mark
calls it. **Default if Mark does not call it: Option A**, because it is the
only path the Phase 0 spike can prove.

### D2 — Chair view in v1, or diorama/miniature first?
Follows D1. Recommendation: the mode picked in D1 ships first; the other
mode is M-VR2+. Shipping both in v1 roughly doubles input/UI work and
risks a nauseating chair mode shipping untested.

### D3 — Passthrough or virtual void?
Recommendation: virtual void by default (sky-gradient fade, like the 2D
backdrop); passthrough as an opt-in on Quest 3. Passthrough by default
breaks the Monument Valley mood and Quest 2 has no color passthrough.

### D4 — Sell things in VR?
Recommendation (and VR-8's scope): **v1 is play-only.** Owned items work;
shop/claw/vending show owned items + "buy on web or phone". Real VR
checkout is a separate project (Meta IAP, §8). Do not ship a half-working
store.

### D5 — Hand tracking at launch?
Recommendation: controllers-only at launch; hand tracking as v1.1.
Pinch digging is imprecise over a 20-minute calm session and loses
haptics, the main dig feedback. Controllers take over automatically when
picked up.

### D6 — Target hardware
Recommendation: **Quest 3/3S only from the start.** Quest 2/Pro new-app
submissions end Dec 2027 (Horizon OS v2.13 is their final feature release;
security patches end Dec 2027). Targeting 3/3S only avoids the deadline
and the weakest GPU. Quest 3S 128 GB $349.99 / Quest 3 512 GB $599.99
(Nov 2026 prices) — owner purchase if no headset is on hand.

### D7 — Other players visible?
Recommendation: no avatars, ever, in v1 scope. Neighbors are beaches, not
people. If presence is ever wanted, a small drifting lantern on a
neighbor's shore — not a body. Preserves PLAN.md's "no characters"
non-goal and avoids the avatar/identity/moderation surface.

### D8 — Shop economy in the store build (the IAP fork)
See §8. Mark must decide the economy before the store version is built:
Meta IAP (30%) with server-side entitlement mapping, or the store build
stays play-only permanently. Do not build IAP in v1 either way.

## 2. Distribution path

| Phase | What | Cost / review |
|---|---|---|
| **Phase 0 — WebXR in Quest Browser** | Open `https://play.beech.games` in Quest Browser → Enter VR. Chromium-based, widest WebXR support (immersive-vr, hand tracking, controllers, anchors). Since Horizon OS v74 (Feb 2025), "Add this page to your library" gives a library shortcut with no store. | $0, no review, no fee. Limits: no store discoverability/payments; HTML UI disappears in immersive mode; palm-pinch (left hand) is system-reserved; no offline unless service worker + cached assets. |
| **Phase 1 — Immersive PWA in the Horizon Store** | Same site packaged with Meta's Bubblewrap fork (`@meta-quest/bubblewrap-cli`): `bubblewrap init --manifest=https://play.beech.games/manifest.webmanifest --metaquest` → keystore → `bubblewrap build` → `adb install` to test → upload to Developer Dashboard. Meta docs: "Package it as a PWA for the Horizon Store, or add immersive VR and MR with WebXR using Three.js, A-Frame, or Babylon.js. No engine or native code required." App Lab no longer exists (merged into the main Horizon Store Aug 5, 2024). | $0 submission fee. Two-stage review (technical VRC, then content/polish); submit ≥2 weeks before launch. Site updates deploy instantly, no resubmission; only package changes need a new signed build with the same package ID + key. Release channels Alpha/Beta/RC (200 users/channel default, up to 2500 on request). |

**Pick once at packaging:** the store accepts 2D (windowed panel) and
immersive WebXR (launches straight into VR) — no hybrid. Immersive must
auto-enter VR on launch (icon tap counts as the gesture).

**Critical:** `assetlinks.json` must be published at
`https://play.beech.games/.well-known/assetlinks.json` with the key's
SHA-256. If Digital Asset Links fails, 2D opens with a URL bar; **immersive
does NOT launch at all.** Verify on device before submitting.

**Not recommended:** Capacitor APK reuse — Horizon OS is Android and
sideload works for 2D, but WebXR is NOT supported in Android WebView
(`navigator.xr` absent), so no immersive session. Capacitor issue #7256
reports Quest sideloads stalling at splash. Unity/Unreal port: full
rewrite, 4–9 months for a small team to reach parity vs 4–8 weeks for the
WebXR-PWA path; only if native-only perf/subscriptions were needed — they
are not.

**Meta developer requirements:** free account, no submission fee.
Organization verification is mandatory before publishing (Admin: govt photo
ID + possible live selfie, typically <2 min / ~48 h review; or Business:
incorporation docs). Submission: create app → app ID → upload signed APK
to a test channel → VRC self-test on a real headset → metadata/age/assets/
price → Data Use Checkup if Platform SDK features are used (recertify
annually or the app is removed) → copy to Production → submit.

**VRCs (Virtual Reality Checks):** APK <1 GB, 64-bit only, APK Signature
Scheme v2, target SDK ≥32 (34 for apps created since Mar 1, 2026 / PWA
guide), `com.oculus.intent.category.VR` intent. Performance.1: ≥60 fps
sustained, 72 Hz minimum (90 Hz recommended on Quest 3); reviewers play
45 min or the content length. Performance.3: head-tracked graphics or a VR
loading indicator within 4 s of launch. Load to interactive <15 s; no
thermal throttling in the first 5 min. Functional: no crashes,
single-player pauses on system request, reset-forward-direction control, on
focus loss keep rendering, hide hands/controllers, ignore input.
Privacy.1: live privacy-policy URL. Only the permissions needed; no precise
location/telephone (auto-reject).

**Age/content:** IARC questionnaire + age group Teens/Adults 13+, Mixed
Ages, or Children 10–12. No use under 10. Beech is low-risk (casual, no
violence). Comfort rating is self-certified: target **Comfortable**
(stationary/teleport, no camera/player motion). A mismatching rating is a
common rejection.

**Store assets:** Hero 3000×900; Cover landscape 2560×1440; square
1440×1440; portrait 1008×1440; Icon 512×512 square corners, solid fill, no
transparency; Screenshots 2560×1440 16:9, exactly 5, real in-headset
gameplay, no duplicates/mockups/logos; Trailer MP4 H.264+AAC 1080p–2K,
30 s–2 min; Trailer cover 2560×1440; Logo transparent up to 9000×1440
optional. Title on art must match the app name exactly, safe area inner
80%, no badges/taglines/quotes/prices, no other platforms' headsets or
controllers. Short description ≤500 chars, long ≤1500.

## 3. Presence model (per D1 — Option A is the plan's working assumption)

**v1: first-person on the beach.** The user stands/sits ON the beach at
true scale (world is already 1 unit = 1 m; the beach is 32 m). This is the
chair-view lineage: 1.15 m eye height as the seated reference, horizon at
~900 m, static shore either side, sun/moon discs in the sky. The XR camera
is always perspective; there is no ortho diorama in XR.

**What the miniature would be (if D1 goes Option B, or as a later mode):**
a scaled-down perspective miniature (~1 m wide, ~1:32) floating at chest
height, tilted toward the player — a faked diorama, not the existing
`ArcRotateCamera`. New rig, new scale interaction, new UI placement. Not
in v1 scope unless Mark picks Option B.

**Transition (if both modes ever exist):** reuse the existing animated
dolly-zoom, slowed to a 2.5 s eased glide with a soft fade at the midpoint,
interruptible by any button press. Fast camera moves are the #1 nausea
trigger.

**Scene in VR:** the player is at the center of a soft, dark, empty void
(a gentle gradient, like the 2D sky fade — no fake living room). In
first-person mode: sand underfoot, sea ahead, static shore left/right. UI
only on demand (palm-up panel, wrist belt, shore signs).

## 4. Input — Quest controller map (controllers default, hand tracking v1.1)

Two lucky breaks from the audit: the sim already runs off-main-thread at
30 Hz with `frameMix` interpolation (a 72/90 Hz XR loop needs no faster
sim), and `SandPicker.pick(ray)` is camera-agnostic — it takes a Ray, so a
controller ray can drive digging with no picker rewrite.

| Action | Quest controller (default) | Hand tracking (v1.1) | Notes |
|---|---|---|---|
| Dig / build / smooth / bulldozer stroke | Right trigger hold (ray, up to ~8 m) | Pinch hold | Hold-to-deepen unchanged: 0.15→0.6 m/s over ~1.2 s; rim, slump, 1.2 m depth limit, water table all sim-side, unchanged |
| Brush resize | Thumbstick up/down, or both grips + pull apart | Both pinches + pull apart | World radius, default ~0.3 m at controller distance; range 0.25 m (2-cell min) to ~2 m; ring shows size live (existing sand-shader ring, driven by world-space hit) |
| Look | Head turn | Head turn | Head is the look in first-person mode |
| Rotate model / turn | Right thumbstick ←/→, snap-turn 30° steps | Turn body/head | Snap-turn default; smooth turn opt-in |
| Teleport (chair/beach) | Left trigger: point, arc + landing ring, release | Point with open palm, pinch to confirm | Facing preserved; targeting via `SandPicker.heightAt()` on the ray's XZ — do NOT make beach meshes pickable (`isPickable=false` stays) |
| Walk along shore (opt-in) | Left thumbstick ↑/↓, 1.8 m/s, 4× on hold | Teleport only | Vignette while moving; locked to shoreline axis |
| Undo / redo | A button (hold A = redo) or floating undo button | Tap floating undo | Mirrors flat hold-to-redo |
| Switch tool | Tap wrist tool belt / Y cycles tools | Tap wrist belt | Belt on non-dominant forearm |
| Open bag | Pouch icon on wrist belt | Tap pouch icon | Tray panel; tap sand to place, tap placed item to pick up |
| Item size | Drag slider handle on tray | Drag slider handle | Logarithmic, same ranges as flat |
| Calm / pause waves | Floating panel toggle | Tap panel toggle | |
| Back to diorama / exit VR | Palm-up panel / B button | Palm-up panel | B never quits the app |
| Home (glide to my beach) | Shore sign "⌂" / panel button | Tap sign | Existing glide, eased + vignette |
| Favorite a beach | ☆ on shore sign / name tag | Tap ☆ | |
| Settings / checkpoints / beaches | "…" on floating panel | Tap "…" | One panel at a time, B dismisses |
| Menu / Oculus buttons | System-reserved | — | Do not remap |
| Both grips squeeze | Reserved (future reset view) | — | Unbound in v1 |

**What breaks if we just call `createDefaultXRExperienceAsync()`** (audit):
`Gestures` is entirely PointerEvent/wheel/keyboard — no pointer events in
a headset, so digging needs the new `src/input/xrInput.ts` module.
`CameraController.update()` rewrites the chair camera every frame and
`setMode()` reassigns `scene.activeCamera` — all suspended in XR.
Teleport's default needs `floorMeshes` and the beach meshes are unpickable.
`forward()` works once the XR camera is active; `ray(sx, sy)` /
`groundPoint()` (screen→ray) have no XR meaning.

**Controller meshes:** Babylon loads real controller glTF from the WebXR
Input Profiles registry at runtime — verify the fetch base URL and offline
behaviour in 8.56.2 before relying on it; the PWA offline path may show no
controller meshes (laser + logic still work).

## 5. In-world UI (replaces the DOM HUD)

The DOM HUD (~19 files: `hud`, `overlays`, `inventory`, `shop`,
`clawMachine`, `vendingMachine`, `leaderboard`, `accountPanel`,
`checkpoints`, `beachFileDialog`, toasts) cannot render in immersive-vr.
Do not rely on `dom-overlay` — it is AR-oriented, a flat 2D panel. The
replacement is `@babylonjs/gui` (`GUI3DManager`, `HolographicButton`, or
`AdvancedDynamicTexture` on world-space planes) — a new dependency, behind
the XR dynamic import so flat users pay nothing.

- **Tool belt on the non-dominant wrist:** the five tools
  (look/dig/build/smooth/bulldozer) as small round icon buttons on a curved
  strip. Raise the wrist to glance; tap with the other hand to switch.
- **Floating panel:** big round undo, redo on long-press, waves calm/pause
  toggle, exit VR. World-locked near the player; fades after 5 s idle,
  returns on wrist-flick / Menu press.
- **Bag:** pouch icon on the wrist strip → tray panel with owned items as
  3D thumbnails; tap to hold, tap sand to place, tap placed item to pick up.
  Size slider becomes a grab-and-slide handle (logarithmic, same ranges).
- **Settings / account / checkpoints / beaches:** one "…" button → a single
  modal panel, ≤6 controls, B dismisses. One panel at a time.
- **Status line:** place label / "whose beach" / errors as a small floating
  tag above the player or on the panel. Labels and status only — the
  no-notes rule holds; the guide stays on the website.
- **Chair/beach mode:** same wrist belt; undo + waves + "back" move to a
  small chest-height panel summoned by turning the non-dominant palm toward
  the face; it hides on look-away. The shore bar becomes a small wooden sign
  planted at the waterline (☆ favorite, ⌂ glide home).
- **Readability:** type ≥28 px at 1 m, icon + label on every button, color
  never the only signal.
- **2D-only through Phase 2:** shop, claw, vending, account sign-in,
  leaderboards, checkpoints UI, beach-file import/export — usable after
  exiting VR. The start screen / audio unlock needs an XR equivalent:
  entering XR is itself a user gesture, so audio unlock rides on session
  start.

## 6. Locomotion & comfort

- **Default: teleport** (point, arc + landing ring, release; facing
  preserved). The beach is only 32 m long; teleport is the comfort-safe
  choice for a calm game.
- **Smooth walk is opt-in** (setting): 1.8 m/s along the shore, ease-in
  only, 4× on sustained hold, dynamic vignette (tunnel vision while
  moving), fixed horizon reference (the sea horizon never bobs). Locked to
  the shoreline axis. If the headset reports a stationary (seated)
  guardian, smooth walk disables itself with a status line.
- **Snap turn 30° default** (right thumbstick); smooth turn opt-in.
- **Seated play is first-class:** eye height is virtual (1.15 m), not the
  headset's physical height. No standing required anywhere. Teleport works
  in a chair inside a small guardian.
- **Comfort preset is the default** (teleport + snap + vignette strong);
  "reduced comfort" (smooth walk/turn, vignette light) is opt-in behind a
  settings toggle.
- **One-hand mode (setting):** all digging and tools on the dominant hand;
  wrist menu becomes a Menu-summoned floating panel.
- **No timers, no break nudges.** The existing idle-hide of controls
  applies.

## 7. Audio & haptics

- **Spatial audio is nearly free** — the existing procedural layers (ocean
  bed, wash driven by run-up rate, backwash fizz, granular dig scrape, rare
  gulls, optional pad) attach to world positions: waves at the waterline,
  scrape at the brush point, gulls overhead. In first-person mode the sea
  is to your left/right as you turn your head — the single biggest presence
  win, costing nothing new.
- **What must change:** `StereoPannerNode` (seaPan from the camera's right
  vector) is head-locked stereo — wrong in VR. Replace with HRTF
  `PannerNode`s and drive `AudioContext.listener` position/orientation from
  the XR camera pose every frame (or use Babylon spatial Sound).
- **Haptics (controllers only):** light ticks while digging (rate follows
  dig intensity), stronger pulse when the hold-to-deepen ramp engages, soft
  bump on undo, gentle double-tap when a wave washes over a fresh dig (tied
  to the sim's wetting event), tick when the brush ring snaps to a valid
  placement. No haptics in hand-tracking mode (hardware limitation — say so
  in settings, don't fake it). No haptics or audio for UI hover; buttons
  give a single soft tick on activation only.
- **Haptics backend:** `XRInputSource.gamepad.hapticActuators[0].pulse()`.
  Capacitor Haptics + `navigator.vibrate` don't exist in the Quest Browser.
  Keep the existing `src/platform/haptics.ts` interface; add an XR backend.

## 8. Accounts, shop & payments — the IAP fork (do not bury this)

This is the biggest business change in the program, alongside D1.

- **In a store-distributed app, Stripe/Xsolla/web checkout is PROHIBITED**
  (Meta App Policies §1.1.1, updated Nov 25, 2026: store apps must use
  Platform IAP). Exceptions exist only for bulk B2B licences and for
  physical goods/services — the latter needs Meta's express written
  agreement plus non-Platform payment. Merch (physical) is the carve-out,
  but it still needs that written agreement.
- **Meta IAP (Digital Goods API):** one-time items only, no subscriptions
  (Oct 2026); only when installed from the store (alpha/beta count;
  sideload needs a debug flag). Requires a Data Use Checkup + requesting
  the IAP feature.
- **Money:** Meta takes 30% of app and IAP sales, collects tax/VAT, pays
  monthly in USD. Payouts need bank + tax details (W-8/W-9); the
  bank-account name must match the developer account name — the most common
  payout-rejection cause.
- **Consequence:** beech-bucks inside the Quest store build must go through
  Meta IAP (30%) with server-side entitlement mapping to the existing
  account/bucks. Stripe stays only on the web (non-store) version. The
  Quest Browser build is not a store app, so its web shop behaviour is
  unchanged.
- **v1 decision (recommended, D4/D8): play-only.** Owned items work; the
  shop/claw/vending show owned items and a "buy on web or phone" status
  line. Real VR checkout is a separate follow-up project. Decide the
  economy before building the store version — do not ship Stripe checkout
  inside a store app.

## 9. Shore, neighbors & leaderboard in VR

- Same mechanics as flat. Panning/teleporting past the beach's edge moves
  to the neighbor's beach (existing shore loading: 6 each way, paged).
  Neighbor name tags float above their stretch; in first-person mode each
  neighbor's stretch gets a small sign at the waterline (☆ favorites,
  "⌂ my beach" glides home).
- You cannot dig a neighbor's beach — the brush ring turns grey and the
  controller gives a dull "denied" buzz, the same as the existing rule.
- Leaderboard: the trophy button becomes a wrist-strip icon; the board
  opens as a panel with the same two tabs (All time / Rising); visiting
  from the board loads that beach (or teleports you there).
- No avatars in v1 (D7).

## 10. Performance budget — 72 Hz first, 90 Hz stretch

Frame budgets (Meta WebXR perf workflow): 72 Hz = 13.9 ms, 90 Hz =
11.1 ms, 120 Hz = 8.3 ms total CPU+GPU per frame. A miss = half-rate
reprojection (ASW) judder. **Target 72 Hz first.**

- **Fragment load:** Quest 3 is 2064×2208/eye ≈ 4.56M px/eye, 9.1M
  px/frame at scale 1.0 — ~7× current mobile backing-store pixels.
  Water/ocean/skirt alpha blending adds overdraw on sand. Mitigation: XR
  render scale 0.7–0.8 + fixed foveated rendering level 2 (Meta cites
  ~20–40% fragment savings). Non-negotiable.
- **Vertex cost:** medium grid sand 65,536 verts + water 65,536 verts, each
  ~18 float-texture fetches (sand vertex shader does ~9 `fieldAt()` calls,
  each a mix of two `texture2D` fetches on RGBA-float) → ~131k verts × 2
  eyes × 90 Hz ≈ 23.6M vertex invocations/s before ocean/props. Vertex
  texture fetch on Adreno is the single scariest unknown. Mitigation: XR
  tier = low grid 192² (36,864 verts, −44%); reduce `fieldAt()` taps or
  precompute normals in the sim frame; measure with OVR Metrics Tool.
- **Draw calls:** ~163 at 2000 things → ~326/frame stereo (scene traversed
  per eye; OCULUS_multiview/OVR_multiview2 single-pass support exists in
  typings — **do not assume it is active**; verify on device whether the
  Quest path is one or two passes). At 90 Hz ≈ 29k calls/s. Mitigation:
  re-enable frustum culling in XR (`skipFrustumClipping=true` +
  `alwaysSelectAsActiveMesh=true` defeats it today); cap neighbour slabs;
  keep thin instancing; consider merging skirt/rock meshes.
- **Main thread:** sim frame upload `RawTexture.update()` pushes
  256×256×4 float = 1 MB at 30 Hz (~30 MB/s) + `picker.updateFromFrame()`
  JS-copies the whole buffer, inside XR frames. Acceptable in principle —
  profile; consider half-float textures if precision allows.
- **Sim:** tick ~6 ms medium — but on the worker thread, so it doesn't
  consume the 11.1 ms XR budget. `frameMix` already smooths 30 Hz → 90 Hz.
  No sim change needed. Biggest XR asset.
- **Frame pacing:** battery saver skips every other frame and
  `adaptResolution()` uses `setHardwareScalingLevel` — neither applies in
  XR. The XR runtime demands every frame at headset rate; a skipped frame
  is a dropped frame.
- **Sky:** the `Sky` Layer (screen-space fullscreen quad + 2D canvas
  texture) plus sun/moon placed by screen fractions has no meaning in
  stereo — replaced by a 3D sky dome in VR-1.
- **Shaders:** `ShaderMaterial`s should render in XR without rewrites (only
  world + viewProjection uniforms; GLSL ES 1.0 style Babylon converts for
  WebGL2). Caveat: `cameraDir` is set once per frame from `cam.forward()` —
  two eyes = two view directions, so specular will be subtly wrong for one
  eye. Fix by deriving view direction in-shader from world position +
  per-eye camera position, or accept the artifact in Phase 0.
- **Bundle:** the main bundle is 327 KB gzip of its 330 KB budget, and
  all JS is 440 KB gzip, exactly at its 440 KB budget (`perf/budget.json`,
  measured on the sandbox build CI checks, 2026-11-30) — so there is no
  headroom for XR code in the total. XR features + `@babylonjs/gui` add
  more. Dynamic
  `import()` the XR/GUI code only when XR is supported/entered; raise the
  budget for the XR chunk explicitly, in the same commit, saying why.
  Babylon XR code is 2.3 MB uncompressed in
  `node_modules/@babylonjs/core/XR` — the tree-shaken subset is still
  material.
- **GC/allocations:** `renderer.update()` allocates several new `Vector3`
  per frame; the `main.ts` loop allocates per frame. A GC pause inside
  11.1 ms = a dropped frame. Audit hot-loop allocations before Phase 1.
- **Engine:** WebGL2 required. `new Engine(canvas, true,
  { xrCompatible: true })` is a creation-time flag — it cannot be retrofitted
  at session start. `preserveDrawingBuffer: true` (currently set for
  share-screenshot) forces a per-frame copy — turn it off for XR and rework
  share to render-then-capture.
- **Babylon on Quest:** Meta docs list Babylon.js (min v4.1.0) alongside
  A-Frame/three.js as supported; the WebXR Hands page documents Babylon's
  hand-tracking API. Pattern:
  `scene.createDefaultXRExperienceAsync({ uiOptions: { sessionMode:
  'immersive-vr' } })`. Caveat: no well-known commercial Babylon.js game
  shipped in the Horizon Store was found as a precedent — expect to prove
  the Babylon path ourselves, using Meta's three.js samples as reference
  for store behaviours (auto-enter, Digital Goods API).

## 11. Phases & issue map

| Milestone | Scope | Issues |
|---|---|---|
| **M-VR0 — spike** (~3–5 dev-days) | WebXR session in Quest Browser, first-person rig, 3D sky, XR render scale 0.7 + foveation L2, low grid, suspend CameraController. No interaction, no UI. **Go/no-go on 72 Hz — do not commit to later phases until it holds.** | #264 (VR-1) |
| **M-VR1 — dig & move** (~1–2 wks) | Controller-ray digging, XR haptics, world-space brush ring, minimal GUI 3D palette (5 tools + undo/redo + calm + exit), teleport + snap-turn, spatial audio. Hand tracking deferred. | #265 (VR-2), #266 (VR-3), #267 (VR-4), #269 (VR-6), #270 (VR-7), #268 (VR-5) throughout |
| **M-VR2 — full in-headset game** (~2–4 wks) | Bag + placement, toasts, settings, shore signs, leaderboard panel, visit-by-code, favorites. Shop/claw/vending/account stay 2D-only (exit VR to use). Miniature diorama mode only if D1 picks it or as a follow-up. | #267 (VR-4) GUI layer + #269 (VR-6) shore signs/teleport |
| **M-VR3 — polish + distribution** (~1–2 wks dev + 2–4 wks store) | 72→90 Hz perf pass, Bubblewrap PWA packaging, assetlinks, VRC self-test, store assets, submission. | #268 (VR-5) cont., #271 (VR-8), #272 (VR-9), #273 (VR-10) |

Total rough estimate: **~6–10 weeks for a shippable VR Beech**
(viewer → full game), plus store/assets/review buffer. The UX brief's
estimate (4–8 weeks from standing start) and the audit's (6–10 weeks) agree
within that band; the Phase 0 perf gate is the first decision point.

**Issue list (all in `markjen/beech`, VR only):** #263 tracking;
#264 VR-1 WebXR viewer spike; #265 VR-2 XR rig/presence; #266 VR-3
controller input; #267 VR-4 in-world UI; #268 VR-5 perf 72 Hz stereo;
#269 VR-6 locomotion/comfort; #270 VR-7 spatial audio + haptics; #271 VR-8
accounts/shop/payments (play-only + IAP design); #272 VR-9 distribution;
#273 VR-10 E2E QA + device testing + guide/release notes. Dependency order:
VR-1 first → VR-2/VR-3 → VR-4/VR-6/VR-7 → VR-5 throughout → VR-8 → VR-9
→ VR-10 continuous. One PR per issue, one agent per issue, one worktree
per agent. Reviews: separate Muse instance per PR, verdict first line
LAND / LAND WITH NITS / CHANGES REQUESTED via `gh pr review --comment`.

**What survives untouched:** sim worker + protocol, `SandPicker`,
`ShaderMaterial` basic rendering, thin-instanced props, palette/day-cycle
logic, all server APIs and saves (same beach, same account).

**What gets rebuilt:** camera/input/UI layer (`cameraController.ts`,
`gestures.ts` → new `xrInput.ts`, all 19 DOM UI files → Babylon GUI 3D),
sky presentation, audio panning, haptics backend, quality-tier selection.

## 12. Ship checklist (owner-only steps marked ★)

- [ ] D1–D8 decided by Mark (D1 gates all implementation)
- [ ] M-VR0 spike holds 72 Hz sustained on Quest 3/3S (OVR Metrics Tool)
- [ ] M-VR1: dig / tools / undo / teleport / snap-turn / spatial audio on device
- [ ] M-VR2: bag, settings, shore signs, leaderboard in-headset; shop/claw/vending gated 2D-only
- [ ] ★ Meta developer account + organization verification (govt ID / incorporation docs)
- [ ] ★ Privacy policy URL (live)
- [ ] ★ Bank + tax details (W-8/W-9); bank name matches developer account name
- [ ] ★ Quest 3/3S headset for testing (3S 128 GB $349.99 / Quest 3 512 GB $599.99)
- [ ] Bubblewrap build installs via `adb`, launches straight into VR, assetlinks verified
- [ ] VRC self-test passed on a real headset; comfort rating Comfortable
- [ ] Store assets + trailer (exact sizes in §2); IARC questionnaire done
- [ ] Data Use Checkup if Platform SDK features are used
- [ ] Submit ≥2 weeks before launch; Alpha/Beta channel first
- [ ] Guide updated (`server/src/guide.ts` — VR section); release notes line per player-visible change
- [ ] Staging-first deploy verified after each landing (main → staging → e2e → prod)

## 13. Risks, ranked

1. **Stereo perf on the Quest GPU** — vertex texture fetches + 9M px/frame
   + ~326 draw calls vs the 11.1 ms budget. Only mitigated by render
   scale, foveation, low grid, and on-device measurement. The only risk
   that can kill the project outright.
2. **DOM UI replacement scope** — ~3,500 lines of DOM/CSS UI re-expressed
   in Babylon GUI 3D; commerce dialogs are the long tail. Biggest work
   item, not the hardest technical risk.
3. **Camera/rig + scale/height** — ortho diorama has no XR equivalent;
   floor alignment, teleport targeting on a heightfield, and the
   floating-island base seen from inside all need new code + on-device
   iteration. (This is D1's cost, stated up front.)
4. **Sky Layer + per-eye shader uniforms** — must-replace, bounded.
5. **Runtime CDN dependency** — controller models fetched from the WebXR
   Input Profiles CDN; verify URL/offline behaviour in 8.56.2 before
   promising PWA-offline VR.
6. **Comfort** — teleport + snap-turn from day one; smooth locomotion is a
   motion-sickness risk in a game about staring at the ground while
   digging.

## 14. Non-goals for v1

- Hand tracking at launch (v1.1); avatars / live presence (never in v1);
  smooth locomotion as default; in-VR purchases (separate project);
  miniature diorama mode unless D1 picks it; native Unity/Unreal port;
  Quest 2 support (3/3S only); WebXR inside Capacitor apps (impossible —
  WebViews have no WebXR, browser only).
