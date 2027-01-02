// The beach guide (docs/INVITES_GUIDE.md): a checklist that teaches the game
// one mechanic at a time. The server (server/src/referrals.ts) holds the
// same step ids and the gifts; tests/guide.test.ts keeps the two in step.
// Pure, so it can be tested without a DOM.

import type { IconName } from '../ui/hud';

export type GuideStepId = 'dig' | 'pile' | 'undo' | 'place' | 'chair' | 'clear' | 'calm' | 'claw' | 'vending' | 'visit' | 'star' | 'checkpoint' | 'invite' | 'notify' | 'discord';

export interface GuideStep {
  id: GuideStepId;
  icon: IconName;
  /** what to do, as a short imperative ("Dig in the sand") */
  title: string;
  /** where it lives in the UI, so the step can be found (#346) */
  hint: string;
  /** needs an account (and the server) to do at all */
  needsAccount: boolean;
  /** what the server gives for it (server/src/referrals.ts), shown in the list */
  gift: string | null;
}

export const GUIDE: GuideStep[] = [
  { id: 'dig', icon: 'dig', title: 'Dig in the sand', hint: 'Palm → Dirt → Dig, then drag on the sand', needsAccount: false, gift: 'conch' },
  { id: 'pile', icon: 'build', title: 'Build a mound', hint: 'Palm → Dirt → Build up, then drag on the sand', needsAccount: false, gift: 'sanddollar' },
  { id: 'undo', icon: 'undo', title: 'Take it back', hint: 'Palm → Undo', needsAccount: false, gift: 'conch' },
  { id: 'place', icon: 'bag', title: 'Put something on the sand', hint: 'Palm → Bag, pick something, tap the sand', needsAccount: false, gift: 'sanddollar' },
  { id: 'chair', icon: 'chair', title: 'Sit on the beach', hint: 'Palm → View, tap until it says Chair', needsAccount: false, gift: 'conch' },
  { id: 'clear', icon: 'dozer', title: 'Clear some sand away', hint: 'Palm → Dirt → Bulldozer, then drag on the sand', needsAccount: false, gift: 'sanddollar' },
  { id: 'calm', icon: 'calm', title: 'Calm the waves', hint: 'Palm → Manage → Settings → waves: calm', needsAccount: false, gift: 'conch' },
  { id: 'claw', icon: 'claw', title: 'Play the claw machine', hint: 'Palm → Bag → Claw machine', needsAccount: true, gift: null },
  { id: 'vending', icon: 'vending', title: 'Try the vending machine', hint: 'Palm → Bag → Item capsule', needsAccount: true, gift: null },
  { id: 'visit', icon: 'trophy', title: 'Visit someone’s beach', hint: 'Drag along the shore past your neighbors', needsAccount: true, gift: 'sanddollar' },
  { id: 'star', icon: 'starfish', title: 'Star a beach you like', hint: 'On someone’s beach, tap ☆ at the top', needsAccount: true, gift: 'conch' },
  { id: 'checkpoint', icon: 'flag', title: 'Save a checkpoint', hint: 'Palm → Manage → Checkpoints → save a checkpoint', needsAccount: true, gift: 'sanddollar' },
  { id: 'invite', icon: 'gift', title: 'Invite a friend', hint: 'Tap invite to share your link', needsAccount: true, gift: null },
  // notifications: not a mechanic either — offered, with a skip, after the
  // invite; it doesn't count toward the Starfish bonus (server/src/referrals.ts)
  { id: 'notify', icon: 'bell', title: 'Turn on notifications', hint: 'In the guide, tap turn on — or Manage → Settings', needsAccount: true, gift: 'conch' },
  // last: the community, not a mechanic — joining needs no account, and it
  // doesn't count toward the Starfish bonus (server/src/referrals.ts)
  { id: 'discord', icon: 'mail', title: 'Join the Discord', hint: 'Tap join in the guide to open the Discord', needsAccount: false, gift: 'conch' },
];

/** finishing every step but `invite`, `notify` and `discord` also gives this */
export const GUIDE_BONUS = 'starfish';

export const guideStepById = (id: string): GuideStep | undefined => GUIDE.find((s) => s.id === id);

/** The steps this build can show: all of them with accounts, the local ones in the sandbox. */
export function guideSteps(accounts: boolean): GuideStep[] {
  return accounts ? GUIDE : GUIDE.filter((s) => !s.needsAccount);
}

/** The first step not done yet (in order), or null when the guide is finished. */
export function nextStep(done: ReadonlySet<string>, accounts: boolean): GuideStep | null {
  return guideSteps(accounts).find((s) => !done.has(s.id)) ?? null;
}

/** "3/9": steps done out of the steps there are. */
export function progress(done: ReadonlySet<string>, accounts: boolean): { done: number; total: number } {
  const steps = guideSteps(accounts);
  return { done: steps.filter((s) => done.has(s.id)).length, total: steps.length };
}
