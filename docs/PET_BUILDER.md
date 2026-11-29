# Pet Builder: make it yours, never make it ugly

A small builder for every Beech pet. Pick a body, a face, a detail and a
palette — four taps, sixty seconds — and get a pet that is recognisably yours
and still unmistakably Beech.

**Status:** implemented in v1 for all six species (see Rollout). Octopus is the
reference build: it closes the 28 Nov 2026 "ugly octopus" report
(brown spider with goggles in dark rainy water under the pier).

## Decisions already made

- **Direction A — Chubby Coral is the lead preset.** Direction **C — Peachy
  Friend is also approved.** Direction **B — Lavender Blob is OUT**: its cool
  lavender hue, pale value and sparkle eyes do not match Beech's warm beach
  palette and fail in dark water. Every option here is built from A and C, and
  mixes of A-parts and C-parts must still look like A or C.
- **Goal is still Monument Valley style:** flat-shaded, geometric, warm,
  silhouette-first. See "Monument Valley rules" below.
- **Builder:** small, single modal sheet, 4 slots per pet — Body (3) × Face
  (3) × Detail (3) × Palette (4) = 108 combinations per species, all valid by
  construction. Free, reversible, no colour picker / sliders / hats in v1.
  Presets A and C first, then mix-your-own rows, live diorama preview with a
  Day / Night-Rain toggle, Randomise, name + save.
- **Palette families (warm only):** Coral, Peach, Apricot, Dune — same four
  per species, tuned per species (olive for turtle, warm-slate for dolphin).
- **No size changes.** Species size in `src/world/pets.ts` stays (crab 0.8 m
  to dolphin 2.2 m) so sea pets still break the water correctly.

## Monument Valley rules — the style is a constraint system

1. **Silhouette first.** If it does not read in solid black at beach zoom, it
   does not ship — no matter how cute the face is up close.
2. **Geometry, not texture.** No patterns painted on, no gradients, no fur or
   scales. Form is boxes and facets; detail is one extra geometric feature.
3. **Two to three tones per pet.** Body, accent and belly. That is it. A
   palette supplies all three together (see Palette triads).
4. **Round beats accurate.** Taller, rounder, shorter limbs than nature.
   Every body option is a proportion change, never a realism change.
5. **Warm, dusty palette.** Coral, peach, apricot, sand, olive, slate-teal
   water. No neon, no pastel purple, no pure black or white except eyes and
   glints.
6. **Calm faces.** Big round eyes, tiny or no mouth, no teeth, no angry
   brows. Expression comes from the eyes.

**Face rule for all species:** eyes are always round, always near-black
`#231e24` with a pale glint `#f7f3e8`, always at least 11% of head width.
Square eyes are a bug class, not an option. Lashes, when present, are three
small boxes per eye — geometry, not a texture.

## Why the octopus failed — and what the builder must never repeat

The #210 readability fix solved identification and broke appeal. From the
top-down play camera it read as a shape, but in dark rainy water it read as a
brown spider with goggles:

- **Camo washed it out.** When still, the shader blended the body 85% toward
  sandy camo `#c9b48c`. Coral `#d9603f` became muddy brown, especially at
  night. **Fix: camo tint capped at 0.35** (see Camo cap), eyes/glints/detail
  exempt.
- **Arms splayed flat.** Eight straight arms fanned out at the waterline in
  one plane — a star, not an octopus. **Fix: eight short curled/tucked
  tentacles; variants change curl, never splay.**
- **Square black eyes.** Boxy eyes tipped forward read as goggles from
  above. **Fix: round glossy eyes with glints.**
- **Flat mantle.** Two stacked boxes made a slab, not a dome. **Fix: tall,
  round crown, narrower than the base, top ≥ 0.55 at unit size.**

What the fix got right — keep it: eyes and mantle crown above the swim line,
tentacles tucked under the mantle below the swim line (visible through the
see-through shallow water) and never splayed flat at it, eyes/glints exempt from
camo tint (alpha = 0 in the builder), one merged flat-shaded mesh, one draw
call.

## Builder flow

Single modal sheet (`src/ui/petBuilder.ts`), not a wizard. The pet sits on a
small sand diorama in the centre, face toward you, swaying gently (±0.5 rad
around the face-forward angle) — it never spins away, so the face is always
visible. Every tap rebuilds it instantly from the real mesh. There is nothing
to unlock and nothing to get wrong. The card grows with the viewport (up to
600px) so each row's options fit on one line; rows wrap only on phones, where
the card is genuinely too narrow.

1. **Enter.** Three entry points, same sheet:
   - (a) immediately after adopting or buying a pet — "Make it yours?"
     (befriended pets too, yes);
   - (b) Bag > pet > Customise;
   - (c) long-press a placed pet > Customise.
   Skipping is always allowed; the pet arrives as its Classic preset.
2. **Start from a preset.** Two large cards first: the A preset and the C
   preset for that species (octopus: Chubby Coral and Peachy Friend). Most
   players tap one and are done in five seconds. That is a success, not a
   shortcut.
3. **Or mix your own.** Four rows below the presets: Body, Face, Detail,
   Colour. Three or four big tappable options per row. The live preview is
   the real mesh, so what you tap is what you get. Per-option mesh
   thumbnails were considered and **deferred**: the live preview is the
   thumbnail — it rebuilds on every tap, so each option is seen full-size
   the moment it is picked.
4. **Check it in the dark.** A Day / Night-Rain toggle above the preview
   re-lights the diorama to the rainy-night scene from the bug screenshot.
   If a combination only works in daylight, the player sees it before saving.
5. **Name and save.** Name field (prefilled), Save button, Randomise button
   (dice) that picks a random valid combination — which is any combination,
   because all combinations are valid by construction. Saving is free,
   instant and reversible: re-open the builder at any time, as often as you
   like. No cost, no cooldown, no confirmation dialog.

## Same four slots for every pet, different options inside them

Players learn the builder once. Every species uses Body / Face / Detail /
Colour, with the same positions, sizes and behaviour. Only the options
change, and each Detail is the one feature that species is known for.

| Pet | Body — 3 shapes | Face — 3 sets | Detail — 3 variants (species signature) |
| --- | --- | --- | --- |
| Octopus (sea, 40 bucks) | `tall-dome` (A) · `round-voxel` (C) · `soft-round` | `classic-round` · `lash-freckle` (C) · `sleepy-happy` | Tentacles: `curled-tuck` (A) · `curled-tips` (C) · `little-curls` — all short, curled and tucked under the mantle; never straight, never splayed |
| Sand crab (land, 20 bucks) | `classic-wide` · `chubby-round` · `tall-dome` | `tall-stalks` · `short-stalks` · `sleepy-happy` | Claws: `chunky-wave` · `round-pincers` · `little-mitts` — always oversized and friendly, no points |
| Sandpiper (land, 28 bucks) | `classic` · `chubby-round` · `sleek` | `classic-round` · `lash-freckle` · `sleepy-happy` | Wings + beak: `folded-wings` · `tucked-wings` · `short-beak` — beak length varies, never sharp-thin |
| Harbor seal (both, 48 bucks) | `classic` · `chubby-round` · `long-sleek` | `classic-round` · `whisker-full` · `sleepy-happy` | Spots: `no-spots` · `light-spots` · `freckle-spots` — geometric dots only, in the accent tone |
| Sea turtle (both, 60 bucks) | `classic-dome` · `high-dome` · `flat-dome` | `classic-round` · `lash-freckle` · `sleepy-happy` | Shell: `classic-scutes` · `big-scutes` · `plain-dome` — scutes are raised boxes, not a painted pattern |
| Dolphin (sea, 80 bucks) | `classic` · `chubby` · `sleek` | `classic-round` · `lash-freckle` · `sleepy-happy` | Fin: `classic-fin` · `tall-fin` · `round-fin` — dorsal fin shape only; flukes unchanged |

### Presets

- **Classic (A / Chubby Coral):** first body, first face, first detail,
  Coral palette. The default for every pet, including existing pets on
  upgrade. For the octopus: Tall Dome + Classic Round + Curled Tuck + Coral.
- **Peachy (C / Peachy Friend):** second body, second face, second detail,
  Peach palette. For the octopus: Round Voxel + Lash + Freckle + Curled Tips
  + Peach.

### What is deliberately not a slot

- **Size.** No slider. Body shapes change proportions within ±10% of the
  species footprint.
- **Accessories.** No hats, bows or sunglasses in v1. They break silhouette,
  need their own anchor and clipping rules, and are exactly how a curated
  system turns into a dress-up toy. Revisit only after v1's combination
  tests are green.
- **Free colour.** No wheel or hex entry. Four tested palettes per species
  give more real variety than a picker, because every palette was checked in
  day and night-rain light.

## Palette triads

A palette is a tested set of three — body, accent, belly — plus the fixed
eye (`#231e24`) and glint (`#f7f3e8`). Players pick the set; they can never
pair a body colour with an unrelated accent. The families share one value
structure — mid-tone body, slightly deeper or warmer accent, pale belly — so
a crab and a turtle in the same family read as one set.

| Family | Character | Octopus (body / accent / belly) |
| --- | --- | --- |
| Coral (A) | Lead family, today's hues warmed | `#d9603f` / `#e2775a` / `#f2c9a8` |
| Peach (C) | Softer, pinker, lighter value | `#ef9a8a` / `#d9603f` / `#fbe3d3` |
| Apricot | Golden-orange, sunniest | `#e08a3c` / `#c95a3a` / `#f6d9a8` |
| Dune | Muted sand-olive, calmest | `#c9a06a` / `#e2775a` / `#eadfc2` |

Per-species tunings (full table in `src/palette.ts` `PET_PALETTES` and
`src/world/petAppearance.ts`):

- **Crab:** Coral `#e05b40` / `#f26e4a` / `#f2cbb0`; Peach `#ef9a8a` /
  `#e05b40` / `#fbe3d3`; Apricot `#e08a3c` / `#c95a3a` / `#f6d9a8`; Dune
  `#c9a06a` / `#e05b40` / `#eadfc2`.
- **Sandpiper:** Coral `#b0704a` / `#d9603f` / `#f4efe4`; Peach `#d9a184` /
  `#b0704a` / `#fbeede`; Apricot `#d99a55` / `#b0704a` / `#f6e3c2`; Dune
  `#a89b6a` / `#d99a55` / `#efe6c8`.
- **Seal:** Coral `#c98a6a` / `#a86a52` / `#e8d5bd`; Peach `#e0a893` /
  `#c98a6a` / `#f6e2cf`; Apricot `#d9a05e` / `#b0704a` / `#f2dcb8`; Dune
  `#a89a80` / `#c98a6a` / `#ddd2b8`.
- **Turtle:** Coral `#7f8f4d` / `#e2775a` / `#e3d7a5`; Peach `#93a05c` /
  `#ef9a8a` / `#f0e6c2`; Apricot `#a89a52` / `#e08a3c` / `#f2e2b0`; Dune
  `#6f7f43` / `#a89b6a` / `#dcd2a0`.
- **Dolphin (warm-slate):** Coral `#5d84a6` / `#4a6e8f` / `#d2e2ed`; Peach
  `#7d9db5` / `#e08a7a` / `#e4eef2`; Apricot `#8aa5b8` / `#d99a55` /
  `#e8eef0`; Dune `#7a8b98` / `#a89b6a` / `#d8dee2`.

**Excluded — why B stays out:** no lavender, lilac, cool pink or
pastel-purple family. (1) It clashes with Beech's sand, teak and teal scene
palette; (2) its pale value drops below contrast in dark rainy water — the
exact failure in the bug screenshot; (3) it breaks the "pets look like a
set" test when placed beside a coral crab. If a cool family is wanted later,
it must pass the same night-rain contrast floor as the warm families first.

**Contrast floor:** in the Night-Rain preview lighting, the body tone must
differ from dark water by a clearly visible step and the eyes must remain
the darkest element on the pet. Coral, Peach, Apricot and Dune were chosen
to clear that floor; lavender did not. The floor is pinned by a test
(`tests/petAppearanceGrid.test.ts`): every palette body colour must keep a
luminance contrast ratio ≥ 1.8 against dark night water (`#1c2b45`), and the
eye colour must be darker than every body colour.

## How every combination stays good — compatibility by construction

There is no moderation, no warning and no "this might clash" state, because
clashing is made impossible in the data. Five mechanisms do the work:

1. **Proportion lock.** All bodies for a species share the same bounding
   box, waterline / ground line and footprint within ±10%. Animation,
   swimming height (`top` in `pets.ts`) and placement code never need to know
   which body was picked.
2. **Shared anchors.** Each species defines named anchors once — positions
   on a unit head/body (`eyeL`, `eyeR`, `cheekL`, `cheekR`, `detail`). Every
   Face and Detail option is authored against those anchors, so a C face
   fits an A body exactly, on every species.
3. **Palette triads, not colours.** See above.
4. **One detail at a time.** Detail is a single-choice slot, so details
   never stack, intersect or compete. Freckles live in the Face slot for the
   same reason.
5. **Snapshot test over the full grid.** All 108 combinations per species
   are rendered automatically (see Acceptance tests). A new option ships
   only if every combination it participates in passes.

## Octopus is the reference build: A and C, decomposed

Build the octopus first and get it approved. Every other species then
follows its pattern. A and C are not two skins — they are two presets
assembled from the same interchangeable parts, which is why mixing them
works.

### Preset A — Chubby Coral (lead)

Body: Tall Dome, smooth low-poly facets. Face: Classic Round, big glossy
eyes. Detail: Curled Tuck tentacles. Colour: Coral — body `#d9603f`, arms
`#e2775a`, belly blush peach. Closest to today's palette, so it is the safe
default and the Classic preset for existing octopus owners.

### Preset C — Peachy Friend (approved)

Body: Round Voxel, slightly squarer. Face: Lash + Freckle, lashes + cheek
freckles. Detail: Curled Tips tentacles, tips curl up. Colour: Peach — body
peachy-pink, accent coral. More voxel, more character detail. Freckles are
small accent-tone boxes on the cheek anchor, not a texture.

### Non-negotiables for the rebuilt `buildOctopusMesh`

- Mantle height at least 0.55 at unit size, crown narrower than base, top
  above the swim line at all times.
- Eight tentacles, each in two segments with a curl at the tip, tucked so
  the tips point in or up — the whole tentacle stays below the swim line
  (shallow water is see-through, so they still read in the water). Maximum
  splay angle and segment lengths are constants in the builder, shared by
  all three Detail variants — variants change curl, not spread.
- Eyes on the front of the crown, tipped up-forward for the play camera,
  round in silhouette. Glint on every eye.
- Camo cap (applies to every sea pet): tint blend capped at **0.35**, down
  from 0.85, and never applied to eyes, glints or the Detail accent. A still
  octopus softens toward the sand; it never becomes the sand.

## Data model and rendering — small change, existing seams

### ⚠️ Correction to the draft spec: do NOT store appearance in `variant`

The draft spec suggested storing appearance JSON in the `variant` field.
That is wrong and was corrected before building:

- `variant` is `SMALLINT NOT NULL DEFAULT 0` in both `beach_pets` and
  `pet_bag` (`server/src/migrations.ts:569,918`). It cannot hold JSON, and
  it already has a meaning (object/placement variant seed, always 0 for
  pets).
- **Instead, migration 50 adds a new nullable `appearance` TEXT column to
  both tables** (versioned JSON, e.g.
  `{"v":1,"body":"tall-dome","face":"classic-round","detail":"curled-tuck","palette":"coral"}`).
  `variant` stays 0 for backward compatibility.
- Missing / null `appearance` = Classic preset for that species (Coral
  family, first option in each slot). Existing pets look unchanged on
  upgrade — except the octopus, whose Classic is the new A build, which is
  the point of the fix.

### Store one small object per pet

```json
{"v": 1, "body": "tall-dome", "face": "classic-round", "detail": "curled-tuck", "palette": "coral"}
```

- **Validation:** the server validates each field against the species'
  option lists (shared table: `src/world/petAppearance.ts` on the client,
  mirrored in `server/src/petAppearance.ts`, kept in step by
  `server/test/stateMachines/petAppearance.test.ts`). Unknown values fall
  back to Classic, never error the pet away. Unknown species or a missing
  body is rejected (400).
- **Route:** one new route, following the existing pattern. No bucks cost,
  no inventory item:
  - `PATCH /pet/appearance` with `{ beachId?, petId?, appearance }` —
    `beachId` customises the placed pet on that beach, `petId` customises a
    pet in the bag. Owner-only. Returns the updated pet.
  - `PATCH /pet` with `{ petId, name }` renames a pet in the bag
    (owner-only) — the builder's name field works for bag pets too, not
    just placed ones. (Client: `AnimalsApi.renameBagPet`.)
  - `POST /pet/adopt` also accepts an optional `appearance` so a pet can be
    adopted already customised.
- **Travels with the pet:** appearance is copied through stow / place
  exactly as name, fed count and hunger already travel. It is part of
  `PetDto` and `BagPetDto`.
- **Visitors see it:** appearance is part of the beach's pet snapshot, so a
  visitor's client renders your pet as you built it. That is the social
  payoff — do not make it local-only. Wild visitors always render Classic.

### Parameterise the builders, keep the budget

Each `buildXMesh(scene)` in `src/render/animals.ts` becomes
`buildXMesh(scene, appearance)`. Body selects the box layout, Face places
eye / lash / freckle boxes at the shared anchors, Detail swaps the
signature feature, Palette supplies the three vertex colours from
`PET_PALETTES` in `src/palette.ts`. Still **one merged mesh, one draw call
per placed pet**, flat-shaded, per-vertex colour, GPU animation weights in
UVs as today. The builder adds no textures, no materials and no extra
meshes. Ink, tracks and treat meshes are untouched.

- **Cache key:** `AnimalView` previously cached one mesh per species.
  The key is now species + appearance hash, so two beaches with different
  octopuses in one session each render correctly; dispose as today.
- **Animation safety:** Face and Detail boxes carry the same UV animation
  weights as the part they attach to (tentacle curls ripple with `uv.x`,
  crab claws wave with `uv.y`), tested so no option freezes or detaches in
  motion.
- **Camo fix ships with it:** cap tint at 0.35 in `AnimalView.update()`
  for the octopus (currently `snap.tint * 0.85`) and exempt accent-tone
  Detail boxes by passing alpha = 0, the existing eye/glint mechanism.
- **Plumbing:** `PetDto` / `BagPetDto` carry `appearance`;
  `AnimalController.setPet` takes it into `ResidentPet` and the
  `AnimalSnapshot`; `AnimalView` renders from the snapshot. Wild animals
  have no appearance and render Classic.

### Files touched

`src/world/petAppearance.ts` (option tables + types + presets + sanitize) •
`server/src/petAppearance.ts` (mirror + validation) •
`src/palette.ts` (`PET_PALETTES`) • `src/render/animals.ts` (parameterised
builders + camo cap + cache key) • `src/world/animals.ts` (appearance in
snapshot) • `src/net/account.ts` (DTOs + `updatePetAppearance`) •
`src/ui/petBuilder.ts` (builder sheet + live preview) • `src/ui/inventory.ts`
(entry points) • `src/main.ts` (open after adopt, apply appearance) •
`server/src/animals.ts` (appearance plumbing, stow/place/adopt) •
`server/src/app.ts` (`PATCH /pet/appearance`) •
`server/src/migrations.ts` (migration 50) • `docs/PETS.md` (appearance
section) • tests (see below).

## State machine

`specs/tla/Pets.tla` (docs/STATE_MACHINES.md, "Moving and customizing
pets"). A look travels with its pet's row: Stow copies it into the bag,
Place copies it back. `LookFits` says a pet only wears a look made for it
(checked against its species); `LookKept` says the saved look survives
moves. Saving a placed pet's look is one transaction under the beach lock;
in two statements, TLC found a stow and place in between could put one
pet's look on another. Tests: `server/test/stateMachines/pets.test.ts`
(the replay) and `petAppearance.test.ts` (transitions).

## Acceptance tests

A combination ships only if all five pass. The first three are automated;
the last two are a short human review of the automated renders — the same
family test that caught B.

1. **Silhouette ID test.** Every Body rendered in solid black at normal
   beach zoom is identified as its species by reviewers, 5 of 5. Octopus
   must never read as spider, crab or star. (Automated part: bounding-box
   and top-height invariants in `tests/petAppearanceGrid.test.ts`.)
2. **Night-Rain test.** Every palette rendered in the rainy-night diorama
   (the bug screenshot scene): pet is immediately findable, body is not
   brown-grey, eyes are visible. Automated contrast check plus human pass.
3. **Full-grid snapshot test.** All 108 combinations per species (648
   total) rendered head-on and from the play camera, day and night-rain. No
   intersecting boxes, no floating details, no missing glints. Diffed in CI
   when any option or palette changes. Implemented as a geometry harness
   (`tests/petAppearanceGrid.test.ts`, NullEngine): every combo must build
   a valid mesh, keep its footprint within ±10% of Classic, keep the sea
   pets' tops above the waterline, keep the octopus's tentacles below the
   waterline with a footprint ≤ 1.35× the mantle, and keep eyes + glints
   present and separated from a 3/4 view as well as from above.
4. **Set test.** One pet from each species, all in mixed palettes and
   bodies, placed together: they read as one family. This is the test B
   failed and A / C pass.
5. **Visitor test.** A customised pet on another player's beach renders
   identically for the visitor, in both lights, with no extra load hitch
   (mesh cache working).

## Rollout

- **Step 1 — Octopus rebuild.** New parameterised octopus with A as
  Classic, C as second preset, camo cap. Ships as the bug fix even before
  the builder UI — it closes the original report.
- **Step 2 — Builder for octopus + crab.** Two species prove the flow,
  anchors and snapshot grid. Crab is the cheapest second species and the
  most owned.
- **Step 3 — Remaining four species.** Sandpiper, seal, turtle, dolphin
  follow the same tables. No UI changes needed. (All six landed in v1.)
- **Existing pets:** keep name, fed count, hunger and home spot.
  Appearance defaults to Classic. A one-time inbox note ("Your pet can be
  customised — tap Customise in the bag") was planned for owners but is
  **deferred** — it is not in v1; the Bag > Customise entry point is the
  discovery path for existing pets.

## Non-goals for v1

- No accessories, hats or held items.
- No size, speed or animation choices.
- No trading or sharing appearances.
- No per-beach variants — one appearance per pet.
- No paid options — every option is free for every owner.

## Open questions (resolved during build)

- **Appearance storage:** new nullable `appearance` TEXT column (migration
  50), not the `variant` field — see the correction above.
- **Dune family for dolphin:** warm-slate tuning (`#7a8b98` body) — needs a
  visual check before lock; the grid test covers contrast, a human pass
  covers the look.
- **Befriended pets open the builder immediately, same as bought?** Yes.

**Done looks like:** a player adopts an octopus, taps Peachy Friend, swaps
in Classic Round eyes, picks Apricot, checks Night-Rain, saves — and their
family can tell at a glance, in the rain, in the dark, that it is an
octopus, that it is cute, and that it is theirs.
