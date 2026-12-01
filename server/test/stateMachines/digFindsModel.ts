// The reference model for buried finds: specs/tla/DigFinds.tla with
// Fixed = TRUE (docs/STATE_MACHINES.md). One player; each dig banks its
// dug metres, then claims one find per Threshold banked. The bank and the
// claim are separate steps, like the server's two statements, so a test can
// interleave them; the walk uses dig() for the two together.
//
// The bank is capped by real time, like the server (POST /dig-finds):
// at most the seconds since the last bank × the held dig rate. The first
// bank has no anchor yet and banks in full. The TLA+ spec doesn't model
// the cap — it only restricts the banked amount, which the spec already
// leaves as an arbitrary input — so the cap lives here, in the executable
// model the walk checks against.
import { DIG_RATE_HELD_M_S } from '../../src/digFinds.js';
import { pullDay } from '../../src/pulls.js';

export class DigFindsModel {
  meter = 0;
  /** ghost: all metres banked, ever */
  totalDug = 0;
  /** ghost: finds granted on each UTC day */
  granted = new Map<string, number>();
  /** ms of the last bank, or null before the first bank (no anchor yet) */
  lastBankAt: number | null = null;
  constructor(
    readonly threshold: number,
    readonly heldRateM_S = DIG_RATE_HELD_M_S,
  ) {}

  /** Bank `dug` metres at `now`: capped by the real seconds since the last
      bank × the held rate (a first bank, with no anchor, banks in full).
      The sums are rounded to the millimetre, like the server's
      ROUND(..., 3) in the bank statement, so 25 × 0.6 m reads 15, not
      14.999999999999995. */
  bank(dug: number, now: number) {
    const banked =
      this.lastBankAt === null ? dug : Math.min(dug, Math.max(0, (now - this.lastBankAt) / 1000) * this.heldRateM_S);
    this.meter = Math.round((this.meter + banked) * 1000) / 1000;
    this.totalDug = Math.round((this.totalDug + banked) * 1000) / 1000;
    this.lastBankAt = now;
  }

  /** Claim one find if the meter covers a threshold. */
  claim(now: number): boolean {
    if (this.meter < this.threshold) return false;
    this.meter -= this.threshold;
    const day = pullDay(now);
    this.granted.set(day, (this.granted.get(day) ?? 0) + 1);
    return true;
  }

  /** Bank and claim together (a sequential dig). */
  dig(now: number, dug: number): boolean {
    this.bank(dug, now);
    return this.claim(now);
  }

  /** the spec's invariants (metres are floats: compare within a hair) */
  check(): string[] {
    const bad: string[] = [];
    const total = [...this.granted.values()].reduce((s, n) => s + n, 0);
    if (total > Math.floor(this.totalDug / this.threshold)) bad.push(`GrantedBounded: ${total} > ${this.totalDug}/${this.threshold}`);
    if (Math.abs(this.meter - (this.totalDug - total * this.threshold)) > 1e-9) bad.push('MeterCounted');
    return bad;
  }
}
