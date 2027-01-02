import { describe, expect, it } from 'vitest';
import { BONUS_STEPS, GUIDE_BONUS as SERVER_BONUS, GUIDE_STEPS, WELCOME_GIFT, ladder, ladderReward, REWARD_CAP } from '../server/src/referrals';
import { GUIDE, GUIDE_BONUS, guideSteps, nextStep, progress } from '../src/world/guide';
import { extraById, itemById } from '../src/world/items';

const known = (id: string) => !!itemById(id) || !!extraById(id);

describe('the beach guide', () => {
  it('has the same steps, in the same order, with the same gifts as the server', () => {
    expect(GUIDE.map((s) => s.id)).toEqual(GUIDE_STEPS.map((s) => s.id));
    for (const s of GUIDE) {
      const g = GUIDE_STEPS.find((x) => x.id === s.id)!;
      expect(s.gift, s.id).toBe(g.gift);
      // the web guide explains each step under the name the game shows
      expect(s.title, s.id).toBe(g.title);
      expect(g.how.length, s.id).toBeGreaterThan(10);
    }
    expect(GUIDE_BONUS).toBe(SERVER_BONUS);
  });

  it('tells the player where each step lives in the UI', () => {
    for (const s of GUIDE) expect(s.hint.length, s.id).toBeGreaterThan(10);
    // the two steps Mark's playtest couldn't find (#346)
    expect(GUIDE.find((s) => s.id === 'chair')!.hint).toContain('View');
    expect(GUIDE.find((s) => s.id === 'calm')!.hint).toContain('Manage → Settings');
    expect(GUIDE.find((s) => s.id === 'claw')!.hint).toContain('Bag → Claw machine');
    expect(GUIDE.find((s) => s.id === 'vending')!.hint).toContain('Bag → Item capsule');
    expect(GUIDE.find((s) => s.id === 'checkpoint')!.hint).toContain('Manage → Checkpoints');
  });

  it('only gives catalog items that are owned, not free', () => {
    for (const s of GUIDE_STEPS) if (s.gift) expect(itemById(s.gift)?.unlimited, s.id).toBe(false);
    expect(itemById(GUIDE_BONUS)?.unlimited).toBe(false);
    expect(itemById(WELCOME_GIFT)?.unlimited).toBe(false);
    for (const r of ladder()) expect(known(r.item), `rung ${r.rank}: ${r.item}`).toBe(true);
  });

  it('needs an account exactly for the steps the server checks, plus visiting', () => {
    for (const s of GUIDE_STEPS) if (s.serverChecked) expect(GUIDE.find((g) => g.id === s.id)!.needsAccount).toBe(true);
    expect(guideSteps(false).map((s) => s.id)).toEqual(['dig', 'pile', 'undo', 'place', 'chair', 'clear', 'calm', 'discord']);
    expect(guideSteps(true)).toHaveLength(15);
  });

  it('counts only the game steps toward the Starfish bonus, not the social ones', () => {
    expect(BONUS_STEPS).toHaveLength(12);
    expect(BONUS_STEPS).not.toContain('invite');
    expect(BONUS_STEPS).not.toContain('notify');
    expect(BONUS_STEPS).not.toContain('discord');
  });

  it('offers notifications between the invite and the Discord, last', () => {
    const ids = GUIDE.map((s) => s.id);
    expect(ids.indexOf('notify')).toBe(ids.indexOf('invite') + 1);
    expect(ids[ids.length - 1]).toBe('discord');
    expect(GUIDE.find((s) => s.id === 'notify')!.needsAccount).toBe(true);
  });

  it('points at the first step not done, and counts progress', () => {
    expect(nextStep(new Set(), true)?.id).toBe('dig');
    expect(nextStep(new Set(['dig', 'undo']), true)?.id).toBe('pile');
    const local = new Set(['dig', 'pile', 'undo', 'place', 'chair']);
    expect(nextStep(local, false)?.id).toBe('clear');
    local.add('clear').add('calm');
    expect(nextStep(local, false)?.id).toBe('discord');
    local.add('discord');
    expect(nextStep(local, false)).toBeNull();
    expect(nextStep(local, true)?.id).toBe('claw');
    expect(progress(local, true)).toEqual({ done: 8, total: 15 });
    expect(progress(new Set(['claw', 'nonsense']), false)).toEqual({ done: 0, total: 8 });
  });
});

describe('the invite ladder', () => {
  it('climbs to an extra beach at three and stops at the cap', () => {
    expect(ladderReward(1)).toBe('parasol');
    expect(ladderReward(3)).toBe('beach');
    expect(ladderReward(REWARD_CAP)).toBe('starfish');
    expect(ladderReward(REWARD_CAP + 1)).toBeNull();
    expect(ladderReward(0)).toBeNull();
    expect(ladder()).toHaveLength(REWARD_CAP);
  });
});
