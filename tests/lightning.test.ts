import { describe, expect, it } from 'vitest';
import { LIGHTNING } from '../src/config';
import { lightningFlash } from '../src/world/lightning';

/** the flash sampled every 10 ms over `secs` seconds */
function sample(storm: number, secs: number, from = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < secs * 100; i++) out.push(lightningFlash(from + i / 100, storm));
  return out;
}

/** separate flashes: rises from (near) dark to above half */
function strikes(v: number[]): number {
  let n = 0;
  let dark = true;
  for (const x of v) {
    if (dark && x > 0.3) {
      n++;
      dark = false;
    } else if (x < 0.05) dark = true;
  }
  return n;
}

describe('lightning', () => {
  it('stays dark without a storm', () => {
    expect(sample(0, 600).every((v) => v === 0)).toBe(true);
    expect(lightningFlash(NaN, 1)).toBe(0);
  });

  it('flashes now and then in a storm, within 0..1', () => {
    const v = sample(1, 3600, 1.7e9);
    expect(v.every((x) => x >= 0 && x <= 1)).toBe(true);
    // about c × (1 − c) strikes per slot (a strike quiets the next slot), flickers included
    const n = strikes(v);
    const expected = (3600 / LIGHTNING.slotSeconds) * LIGHTNING.chance * (1 - LIGHTNING.chance);
    expect(n).toBeGreaterThan(expected * 0.6);
    expect(n).toBeLessThan(expected * 2.2);
    // mostly dark: lit less than 5 % of the time
    expect(v.filter((x) => x > 0.05).length / v.length).toBeLessThan(0.05);
  });

  it('never strobes: at most 3 flashes in any 5 s', () => {
    const v = sample(1, 3600, 12345);
    const win = 500;
    for (let i = 0; i + win <= v.length; i += 50) expect(strikes(v.slice(i, i + win))).toBeLessThanOrEqual(3);
  });

  it('is the same light for the same time, and fewer strikes in a weaker storm', () => {
    expect(lightningFlash(1000.05, 1)).toBe(lightningFlash(1000.05, 1));
    expect(strikes(sample(0.3, 3600))).toBeLessThan(strikes(sample(1, 3600)));
  });
});
