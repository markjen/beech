// The reference model for buried finds: specs/tla/DigFinds.tla with
// Fixed = TRUE (docs/STATE_MACHINES.md). One player; each dig banks its
// dug metres, then claims one find per Threshold banked. The bank and the
// claim are separate steps, like the server's two statements, so a test can
// interleave them; the walk uses dig() for the two together.
import { pullDay } from '../../src/pulls.js';

export class DigFindsModel {
  meter = 0;
  /** ghost: all metres banked, ever */
  totalDug = 0;
  /** ghost: finds granted on each UTC day */
  granted = new Map<string, number>();
  constructor(readonly threshold: number) {}

  /** Bank `dug` metres. */
  bank(dug: number) {
    this.meter += dug;
    this.totalDug += dug;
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
    this.bank(dug);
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
