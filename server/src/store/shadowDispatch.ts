// Shadow dispatch table (plan §7.1, #330): replay of journaled
// participating commands against the Firestore target store, inside
// the applier's ambient transaction (mutation + receipt + progress
// commit together, shadow.ts). Worker-side only — the serving path
// never imports this module, so a Postgres boot never loads the
// Firestore stack through it (same rule as factory.ts).
//
// Coverage is the bounded first set (shadowCoverage.ts): gift /
// trade-in / credit-shop buy / star / visit. Their Firestore forms
// mostly still wait on the inventory-lot shape (stubs.ts
// FIRESTORE_NOT_IMPLEMENTED_COMMANDS: giftItem, tradeIn,
// claimCreditPurchase, visitBeach; star is implemented), so replay
// of those rows currently fails as a failed predecessor and stops —
// honest, and exactly the enablement gate: the shadow cannot soak
// until the Firestore forms land. Dispatching an unlisted command
// throws ShadowDispatchGapError rather than guessing.

import type { Firestore, Transaction } from '@google-cloud/firestore';
import { createFirestoreStore } from './firestore.js';
import type { ShadowJournalRow } from './shadow.js';
import {
  SHADOW_PARTICIPATING_COMMANDS, shadowEffectsOf, shadowResultOf,
  type ShadowParticipatingCommand,
} from './shadowCoverage.js';
import { FIRESTORE_NOT_IMPLEMENTED_COMMANDS } from './stubs.js';
import type { BeechStore, CommandContext } from './store.js';

export class ShadowDispatchGapError extends Error {
  constructor(readonly command: string) {
    super(`shadow dispatch: no dispatch entry for ${command} (not a participating command)`);
    this.name = 'ShadowDispatchGapError';
  }
}

type DispatchFn = (
  store: BeechStore,
  ctx: CommandContext,
  args: never,
) => Promise<unknown>;

/** One entry per participating command; the type makes a missing or
    extra entry a compile error. Args are the journaled command args
    (buy: the priced claim args), ctx is rebuilt from the journal row
    so replay runs at the original now/requestId/actor. */
export const SHADOW_DISPATCH: Record<ShadowParticipatingCommand, DispatchFn> = {
  'economy.giftItem': (store, ctx, args) => store.economy.giftItem(ctx, args),
  'economy.tradeIn': (store, ctx, args) => store.economy.tradeIn(ctx, args),
  'money.claimCreditPurchase': (store, ctx, args) => store.money.claimCreditPurchase(ctx, args),
  'beaches.star': (store, ctx, args) => store.beaches.star(ctx, args),
  'comms.visitBeach': (store, ctx, args) => store.comms.visitBeach(ctx, args),
};

/** Participating commands whose Firestore form does not exist yet —
    replay stops at their first row until the shape lands. */
export const SHADOW_DISPATCH_FIRESTORE_GAPS: readonly string[] =
  SHADOW_PARTICIPATING_COMMANDS.filter((c) => FIRESTORE_NOT_IMPLEMENTED_COMMANDS.includes(c));

export async function dispatchShadowCommand(
  store: BeechStore,
  row: ShadowJournalRow,
): Promise<{ result: unknown; effects: unknown }> {
  const fn = SHADOW_DISPATCH[row.command as ShadowParticipatingCommand];
  if (!fn) throw new ShadowDispatchGapError(row.command);
  const ctx: CommandContext = {
    now: row.ctx.now,
    requestId: row.ctx.requestId,
    actorId: row.ctx.actorId,
  };
  const raw = await fn(store, ctx, row.args as never);
  const result = shadowResultOf(row.command, raw);
  return { result, effects: shadowEffectsOf(row.command, row.args, result) };
}

/** Bind dispatch to a Firestore database for createFirestoreShadowTarget:
    the command's store joins the applier's ambient transaction. */
export function shadowDispatchForFirestore(firestore: Firestore) {
  return (tx: Transaction, row: ShadowJournalRow) =>
    dispatchShadowCommand(createFirestoreStore(firestore, tx), row);
}
