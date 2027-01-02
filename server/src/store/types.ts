// Shared types for the BeechStore boundary (Firestore migration plan §3,
// tracking issue #330). No SQL, document paths, or snapshot types cross this
// boundary: ids are strings, money is integer cents, cursors are opaque.

export type UserId = string;
export type BeachId = string;

/** Every command receives its decisions from the caller: `now`, generated
    ids/codes, random draw outcomes, and pricing are decided before the call
    so the command body stays pure and re-runnable (Firestore transaction
    callbacks may retry; see store.ts unit-of-work contract). */
export interface CommandContext {
  now: number;
  /** Clock sampled by the implementation AFTER it takes the command's
      serializing lock / read-set, for timestamps whose ordering must
      reflect lock acquisition rather than call time (comms.block
      created_at, which listBlocks orders by — Postgres sampled clock()
      inside the push lock). The one sanctioned exception to "decisions
      arrive as arguments": the value is ordering-only, and a Firestore
      transaction retry simply re-samples it for the attempt that
      commits. Defaults to `now` when absent. */
  nowAfterLock?: () => number;
  /** Client-persisted idempotency key where the flow has one; bound by the
      implementation to actor + operation + payload digest (plan §3.1).
      Optional in the skeleton; extraction of gift/trade/buy commands must
      make it mandatory for those flows (noted on their signatures). */
  requestId?: string;
  /** Who is acting, when it can differ from the command's subject user
      (admin grant, gift sender, webhook). Receipt binding includes it
      (plan §3.1: actor + operation + payload digest); commands whose
      actor can differ from the subject must set it before extraction. */
  actorId?: string;
}

export interface Page {
  cursor?: string;
  limit: number;
}
export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
  /** Set on read models whose backend may lag (plan §3.3 leak 4). */
  asOf?: number;
}

/** Side effects are returned, never executed inside a command (plan §2.5).
    The caller/worker executes them after commit via the outbox; shadow mode
    compares effects without executing them. */
export type Effect =
  | { kind: 'push.send'; userId: UserId; claimId: string }
  | { kind: 'merch.send'; orderId: string }
  | { kind: 'apple.revoke'; refreshToken: string; clientId: string };

/** A command result plus the effects to run after it commits. */
export interface WithEffects<T> {
  result: T;
  effects: Effect[];
}

/** Typed domain errors. Domain conflicts that are expected outcomes are
    encoded in result unions ('granted' | 'already' | ...), never thrown;
    these cover the rest. Never a SQLSTATE, never a Firestore error code:
    contention exhaustion maps to `retryable`, not a domain conflict. */
export type StoreErrorKind = 'conflict' | 'not-found' | 'insufficient-funds' | 'retryable' | 'not-implemented';

export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  constructor(kind: StoreErrorKind, message: string) {
    super(message);
    this.name = 'StoreError';
    this.kind = kind;
  }
}

export class NotImplementedError extends StoreError {
  readonly command: string;
  constructor(command: string) {
    super('not-implemented', `BeechStore command not implemented yet: ${command} (Firestore migration #330)`);
    this.name = 'NotImplementedError';
    this.command = command;
  }
}
