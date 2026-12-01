# Beech WebXR Phase 0 — Viewer spike spec

> **Status:** started Nov 30, 2026 — Mark gave the go-ahead at 17:38 PT
> (superseding the 17:29 PT hold). Plan PR #285 landed; spike PR
> (issue #264) in progress. Implementation: `src/vr/viewer.ts` (XR
> entry + rig + sky dome), `src/main.ts` (`xrCompatible`, lazy XR
> chunk, XR frame guards), `src/input/cameraController.ts`
> (suspend/resume), `src/render/sky.ts` (`setEnabled`), tests
> `tests/xrViewer.test.ts`.
> **Not yet measured (needs a Quest 3/3S on device):** sustained fps
> at 0 / 400 / 2,000 things with `?quality=low`, from the spike's
> frame log + OVR Metrics Tool. No on-device numbers exist yet —
> the GO/NO-GO gate is still open.
> **Purpose:** settle the two questions Mark asked Nov 30, 17:17 PT, with
> measured numbers instead of audit estimates — (1) what performance
> can WebXR actually hold on Quest 3/3S, and (2) does WebXR really
> avoid the client-skew cost of a native Unity rebuild?
>
> **Go / no-go gate:** this spike is the whole decision. Do not commit
> to later WebXR phases, and do not commit to the 5–8 month native
> rebuild, until it reports.
>
> **Estimate:** 3–5 dev-days, one agent, one worktree, one PR.
> Same standing rules: PR only, separate review, fix nits, land once
> reviewed + CI green. Docs-only + spike code, no behaviour change
> on web.

## 0. The one-paragraph version

Put the existing beach in a Quest 3 headset via Babylon.js WebXR,
chair view only, viewer only — no digging, no UI rebuild, no shop.
Stand on the sand at 1.15 m, look around, walk/teleport a few metres.
Measure sustained frame rate on Quest 3/3S at 0, 400, and 2,000
things, with the audit's settings (low grid 192², render scale
0.7–0.8, foveation level 2). If it holds 72 Hz sustained, WebXR is
viable as v1 with zero client skew — same sim, same renderer, same
deploy as web. If it does not, native Unity is required and the
skew cost is justified by numbers, not by argument.

## 1. Why this spike, why now

Mark's Nov 30 questions, in his words: "with webxr what performance
can we expect" and "I'm afraid of skew between clients if we do
native unity."

Both are fair, and both are unmeasured right now:

- The audit's numbers are estimates: ~9.1M px/frame stereo,
  ~163 draw calls flat → ~326 stereo at 2,000 things, 11.1 ms
  budget at 90 Hz / 13.9 ms at 72 Hz, vertex texture fetch
  ~18 fetches/vertex as the top GPU risk. No one has run the
  beach on a Quest 3 yet.
- The native plan's skew mitigations — same backend API, same
  BCH1/BCH2 bytes, determinism cross-check, contract tests —
  keep *beaches* identical. They do not keep *clients* identical.
  Every sim change, every feature, every bug fix would ship
  twice, with web shipping instantly and Unity shipping via
  store review. WebXR avoids that by construction: one codebase,
  one sim, one renderer, one deploy.

The spike measures the first and proves the second, in under
a week, before either path is committed to.

## 2. Scope — viewer only, on purpose

**In:**
- Enter an immersive WebXR session from Quest Browser
  (`WebXRDefaultExperience`, `immersive-vr`, `local-floor`).
- Chair view only: eye at 1.15 m on the sand, sea ahead, Horizon
  open sea, static shore left/right. Head look free (6DoF).
- Teleport a few metres along the shore, plus thumbstick walk
  at the existing 1.8 m/s chair-walk rule. No fly, no diorama
  miniature in this spike.
- Load your own beach from staging, plus a 400-thing and a
  2,000-thing test beach. Same BCH bytes as web.
- Frame-rate measurement on device, recorded per scene.

**Out (explicitly not in this spike):**
- No digging, no brush, no tools, no bag, no shop/claw/vending.
- No DOM HUD rebuild — the HUD stays invisible in-headset;
  a single "Exit VR" affordance is enough for a viewer.
- No diorama miniature, no hand tracking, no spatial-audio
  rework, no Meta IAP, no store submission.
- No change to the sim, the sand format, or the backend API.

If the spike grows beyond viewer-only, it stops being a
3–5 day gate and becomes Phase 1. Cut it back.

## 3. What changes in code

Grounded in the current code (`src/main.ts`, `src/input/cameraController.ts`,
`src/render/beachRenderer.ts`, `src/render/horizon.ts`):

1. **Engine creation (`src/main.ts:102`):** add `xrCompatible: true`
   at creation — it must be set up front — and remove
   `preserveDrawingBuffer: true` (it must go for XR).
   Keep the existing dynamic render-scale logic; drive it
   from measured XR frame time in this spike.
2. **XR entry:** create the default XR experience once, lazily
   on the "Enter VR" button. Do not auto-enter. Session end
   returns to the flat chair view, same beach, same seat.
3. **Suspend `CameraController` in XR:** it rewrites the
   camera every frame and fights the XR camera. In XR the
   headset owns the camera; the rig is positioned so feet
   land on the sand at the seat (`seatX`, `seatZ =
   WORLD_SIZE_Z / 2 - 5.5`, ground height lookup as today).
   `scene.activeCamera` stays the XR camera for the session.
4. **Sky:** the screen-space `Layer` has no meaning in stereo.
   Replace it for the XR session with a sky dome + world-direction
   sun/moon. No re-art-direction — match the flat look at the
   same time-of-day, side by side in the PR.
5. **Scenery:** chair mode as today — Horizon ON, apron / water
   skirt OFF (`beachRenderer.setChairView(true)`); the stepped rock
   base stays as in flat chair (under the slab, not visible from
   the beach — it is not disabled by `setChairView`). No new
   scenery in this spike.
6. **Settings for the gate:** low grid tier 192², render scale
   start 0.8, fixed foveated rendering level 2. Record the exact
   settings with every measurement. Do not silently lower
   settings to pass.
7. **No new dependencies except what XR needs:** `@babylonjs/gui`
   is NOT installed and is NOT needed for a viewer. Do not add
   it in this spike.

Files touched (expected): `src/main.ts`, a new
`src/vr/viewer.ts` (XR entry + rig + sky dome, owned by this
spike), `src/input/cameraController.ts` (suspend/resume only),
`package.json` only if a Babylon XR package is actually
required. No `src/sim/`, no `server/`, no `src/ui/` changes.

## 4. How to measure — the gate

Run on a real Quest 3 and Quest 3S (not the emulator, not a
desktop browser). Use the headset's performance HUD / OVR
Metrics Tool, plus Babylon's frame-time logging. Record for
each scene (0, 400, 2,000 things), each headset:

- Sustained fps over a 60-second look-around + short walk.
- CPU ms and GPU ms per frame, dropped frames, reprojection
  rate.
- Render scale, foveation level, grid tier, draw calls.
- Time from "Enter VR" tap to first head-tracked frame
  (VRC: head-tracked graphics within 4 s, load to
  interactive < 15 s).

**GO — WebXR is viable as v1 if:**
- 72 Hz sustained (no sustained dip below 72, no half-rate
  reprojection judder) on Quest 3/3S at 400 things, with the
  §3 settings, and 72 Hz sustained at 2,000 things with at
  most one documented cut (e.g. render scale 0.7, or
  neighbour-slab cap). Head-tracked graphics within 4 s.

**NO-GO — native is required if:**
- 72 Hz does not hold at 400 things with the §3 settings,
  or 2,000 things needs cuts that visibly change the look
  (e.g. render scale below 0.7, or dropping the water/sky
  pass). Report the numbers and the cut that failed — do
  not proceed silently.

**Stretch (record, do not gate on):** 90 Hz sustained.
If 90 Hz holds, note it. If it does not, that alone is
not a NO-GO — 72 Hz is the VRC minimum and the gate.

Current flat baselines for comparison (Nov 23, `perf/budget.json`):
0 things 10 draws; 400 things 132 draws; 2,000 things 163
draws after instancing (was 315 before). Sim tick in Node:
low 3.2 ms, medium 6.1 ms, high 9.6 ms. Bundle 334 KB gzip
(vs 330 KB budget — already over, note it, do not fix it
in this spike).

## 5. What this proves about skew

- Same sim (worker, 30 Hz, same seed), same sand fields,
  same `BeachRenderer` meshes, same BCH bytes, same backend
  API, same deploy (Cloud Run staging). A beach saved on web
  loads in the viewer byte-identical, and vice versa.
- No second sim to port, no second renderer to match, no
  second release train. A bug fix or a feature lands for web
  and VR at the same time, because it is the same client.
- The spike PR must show the proof: a beach edited on web,
  loaded in VR, and a screenshot pair (flat vs in-headset)
  at the same time-of-day. If the bytes differ, the spike
  fails — that is the point of the gate.

This is the zero-skew case. Native Unity, by contrast, has
to *earn* byte-identity with a determinism cross-check
(TS vs C# same seed → same field hashes) on every sim
change, forever. The spike does not prove native is wrong —
it proves what WebXR saves you if the perf gate passes.

## 6. What happens after

- **GO:** the WebXR plan (`docs/VR_PLAN.md`, issues #264–#273,
  tracking #263) is the v1 path — reopened Nov 30, 2026, after the
  native pivot, and landed as the plan PR #285. Phase 1 is
  controller digging, Phase 2 is the full GUI 3D UI, Phase 3
  is polish + PWA store. Total ~6–10 weeks from the audit,
  refined by the spike's numbers. The native Unity plan
  stays as the documented future version
  (`docs/NATIVE_VR_PLAN_FUTURE.md`) if WebXR hits a wall
  later.
- **NO-GO:** the native Unity plan (`docs/NATIVE_VR_PLAN_FUTURE.md`,
  issues #275–#284, closed as not planned) is re-opened, with the
  spike's numbers cited as the justification for accepting the
  skew cost. The viewer code is kept as a debug tool, not shipped.

Either way, the decision is made from measured Quest 3
frame times, not from the audit alone.

## 7. Open questions for Mark (decide with the go-ahead, not after)

- Q1 — Start the spike now, before the native plan PR lands?
  Recommendation: yes. It is 3–5 days, it does not commit
  to either path, and it answers the question Mark just
  asked. It can run in parallel with the plan-PR review.
  **Update Nov 30, 17:29 PT — SUPERSEDED: Mark said to hold Phase 0
  until the rebuilt plan lands. Do not start before then.**
  **Update Nov 30, 17:38 PT — SUPERSEDED AGAIN: Mark gave the
  go-ahead ("Let's go ahead and build the spike"). The plan had
  landed as PR #285, so the hold was lifted. Spike in progress
  under issue #264.**
- Q2 — Quest 3 only for the gate, or also Quest 2? Recommendation:
  Quest 3/3S only. Quest 2 is the weaker GPU and is not the
  v1 target in either plan.
- Q3 — If GO, is WebXR v1 and native later, or native still
  the target with WebXR as the prototype? Mark decides after
  the numbers land — do not decide it in the spike PR.
