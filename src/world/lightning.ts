import { LIGHTNING } from '../config';

/** a small integer hash to 0..1, so each time slot decides its own strike */
function hash01(n: number): number {
  let x = (n | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

/** one pulse: a near-instant rise and a quick fade, `0` outside 0..len */
function pulse(t: number, len: number): number {
  if (t < 0 || t > len) return 0;
  const rise = 0.02;
  return t < rise ? t / rise : Math.exp((-(t - rise) / len) * 4);
}

/**
 * How bright a storm's lightning is at time `tSec` (seconds), 0..1.
 * Time is cut into slots; a slot holds a strike with a chance that grows with
 * `storm` (0..1), unless the slot before it had one, at a place in the slot
 * and with a strength of its own. A
 * strike is a first flash and, most of the time, a weaker flicker after it.
 * Pure: the same time gives the same light, so it needs no state.
 */
export function lightningFlash(tSec: number, storm: number): number {
  if (!(storm > 0.05) || !Number.isFinite(tSec)) return 0;
  const S = LIGHTNING.slotSeconds;
  const slot = Math.floor(tSec / S);
  let out = 0;
  // a strike late in the previous slot can still be fading
  const raw = (s: number) => hash01(s * 3) < LIGHTNING.chance * storm;
  for (const s of [slot - 1, slot]) {
    // a slot right after a strike stays quiet, so strikes never bunch up
    if (!raw(s) || raw(s - 1)) continue;
    const at = s * S + hash01(s * 3 + 1) * (S - LIGHTNING.strikeSeconds);
    const strength = 0.5 + 0.5 * hash01(s * 3 + 2);
    const t = tSec - at;
    let v = pulse(t, LIGHTNING.flashSeconds);
    if (strength > 0.6) v = Math.max(v, 0.6 * pulse(t - LIGHTNING.flickerAfter, LIGHTNING.flashSeconds * 1.6));
    out = Math.max(out, v * strength);
  }
  return Math.min(1, out * storm);
}
