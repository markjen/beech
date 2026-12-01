# Digging finds

While digging, you can turn up something buried — an item from this week's
vending set, at the vending odds. It goes straight into your bag.

## How it works

- **The trigger.** A dig stroke ends (finger lifts) and the app measures it:
  how far the brush travelled, in metres, and how long the stroke lasted.
  A stroke banks when the brush travelled at least 2 m, or dug in one
  place for at least 1 s — a tap, or a wiggle, doesn't. Only the dig tool
  counts (not pile, smooth, or flatten), and only on your own beach.
- **The meter.** The app asks the server (`POST /api/dig-finds`, with the
  stroke's metres and milliseconds), and the server banks the metres the
  stroke dug — the sim's own dig rate, from the stroke's travel and
  duration: a stroke sweeping fast digs at the starting rate (0.35 m/s),
  one holding still ramps to the held rate (0.6 m/s), so time × rate is the
  amount dug, whether the stroke sweeps a trench or holds one hole deep
  (`server/src/digFinds.ts`, `dugMeters`). The meter is per player, stored
  server-side, so it survives reconnects and carries across days.
- **The find.** Every 15 m dug turns up one find, drawn from the current
  vending set (`server/src/vending.ts`, `drawVending`) at the vending odds
  — common 60%, uncommon 25%, rare 12%, unique 3%. The app never draws:
  like the claw and the vending machine, the draw is server-side
  (`server/src/digFinds.ts`, `drawDigFind`). The remainder stays banked
  towards the next find, so nothing you dug is wasted.
- **The reveal.** On a find the server has already put the item in your
  bag, and the app shows "You dug something up!" with the item and its
  rarity, and how many more metres to the next find. "Put it on the beach"
  picks it up in hand; "Keep it" leaves it in the bag. Between finds
  nothing pops up — you just keep digging, and the pane shows how far
  along the meter is (`dug X/15 m`).

## Anti-farming

Digging is a treat, not a faucet — three server-side limits, all in
`server/src/digFinds.ts` and `POST /api/dig-finds`:

| Limit | Value | Why |
|---|---|---|
| Stroke must bank | 2 m travelled, or 1 s in place | taps and wiggles don't bank |
| Per stroke | 10 m max | one (lying) stroke can't bank a find on its own |
| Per bank | real seconds since your last bank × 0.6 m/s | a scripted client firing requests as fast as it likes banks almost nothing — the stroke's reported duration is its own claim and can't be trusted |

There is no chance roll, no cooldown, and no daily cap: the meter still
fills at full speed while you actually dig, because real digging takes at
least as long as the metres it banks. Two strokes at once still grant
only what the meter covers — the threshold claim is one atomic statement
that re-checks the meter as it stands (`server/src/app.ts`,
`specs/tla/DigFinds.tla`), so a racing second stroke finds the meter
short. The last-bank time is stored in `dig_state.last_bank_at`
(migration 54); a first bank has no anchor yet and banks in full.

The numbers are deliberately close to the other free draws: the vending
machine gives 1 ball a day, the claw rests minutes between goes, and
digging turns up a find per 15 m dug — with the same pool, so a unique
stays rare (about 1 in 33 finds).

## Where it lives

- `server/src/digFinds.ts` — the meter, the threshold, the per-stroke cap, the draw.
- `server/src/app.ts` — `POST /api/dig-finds`. Finds are logged in `pulls`
  (pool `'dig'`) and granted in `inventory` (source `'pull'`, like any other
  random draw). `GET /api/dig-finds` returns the finds (newest 200), the
  per-item `counts` with no cap, and `diggable` — what this week's set can
  bury — for the bag's "found" collection (docs/FOUND_COLLECTION.md).
  `GET /api/pane` returns the finds today and the meter (`meterM`,
  `meterPerFindM`).
- `server/src/migrations.ts` — migration 11, `dig_state` (finds today);
  migration 54, `dig_state.meter_m` (banked metres, carries across days)
  and `dig_state.last_bank_at` (the wall-clock throttle: ms of the last
  bank).
- `specs/tla/DigFinds.tla` — the meter model: bank, then claim one
  threshold; at most one find per threshold banked, however many devices
  dig. `server/test/stateMachines/digFindsModel.ts` is the model in
  TypeScript.
- `src/sim/digFinds.ts` — the client-side copy of the stroke thresholds
  (a root test keeps the two copies in step).
- `src/net/account.ts` — `DigFindApi`.
- `src/ui/digFind.ts` — the reveal dialog.
- `src/main.ts` — measures the stroke (brush travel + duration) and asks
  at the end of a dig stroke; shows the meter in the pane chips.

## Tuning

Change the numbers in `server/src/digFinds.ts` (`DIG_METER_PER_FIND_M`,
`DIG_METER_MAX_PER_STROKE_M`) and the thresholds (`DIG_FIND_MIN_PATH_M`,
`DIG_FIND_MIN_TIME_MS`) in both the server and the client module — the test
fails if they drift apart. The dig rates (`DIG_RATE_START_M_S`,
`DIG_RATE_HELD_M_S`, `DIG_MOVE_SPEED_M_S`) must stay in step with
`BRUSH` in `src/config.ts` — the root test checks — because the meter
credits dug metres at the brush's rate: retuning the ramp retunes the
meter with it. A find rate that feels too generous or too stingy on a real
phone is a one-line change to the threshold; the per-stroke cap and the
wall-clock throttle together are what keep it from becoming a faucet.

## Calibration

15 m per find, chosen Dec 1, 2026 (Rose: digging a lot and almost never
finding anything under the old 1-in-10 roll). A 1 s hold in place is
credited about 0.6 m, so ~25 holds — about 25 seconds of holding — turns
up a find, against ~5 minutes of digging per find under the old roll (one
roll per 30 s at 10%). A minute of steady digging is ~2 finds. (The
credit is the server's mean-speed approximation: the sim itself ramps
over 2 s, so a 1 s hold digs ~0.40 m in the sim — the server credits the
held rate from the start, deliberately, and the per-stroke cap and the
wall-clock throttle bound the difference.) The daily cap is gone with
the roll: that is a decision for Mark — say the word and a cap comes back.
