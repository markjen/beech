// The reference model for editing beaches: specs/tla/BeachEditing.tla with
// Fixed = TRUE, one action at a time, for one bag item (docs/STATE_MACHINES.md).
// Each method returns what the server should answer: a status and, for a
// 409, which refusal ('fenced' | 'restored' | 'short' | 'lease').
// Saves are gated by the per-beach lease, not the edit token: the token
// still gates restores. A save takes the lease when it is free (or renews
// the holder's), so a device whose lease lapsed resumes by saving.
import { LEASE_TTL_MS } from '../../src/liveBeach.js';

export type Device = 'd1' | 'd2';
export type Answer = { status: number; why?: 'fenced' | 'restored' | 'short' | 'lease' };

export class EditingModel {
  tok: Device | null = null;
  epoch: Record<string, number> = {};
  stored: Record<string, number> = {};
  seen: Record<Device, Record<string, number>> = { d1: {}, d2: {} };
  owned = 0;
  /** the save-lease holder per beach (null: no lease) */
  lease: Record<string, Device | null> = {};
  /** when each beach's lease lapses (model ms, same clock as the server's) */
  leaseExp: Record<string, number> = {};
  /** the clock: the test moves it, as it moves the server's */
  now = 0;
  badWrite = false;

  constructor(readonly beaches: string[]) {
    for (const b of beaches) {
      this.epoch[b] = 0;
      this.stored[b] = 0;
      this.seen.d1[b] = 0;
      this.seen.d2[b] = 0;
      this.lease[b] = null;
      this.leaseExp[b] = 0;
    }
  }

  elsewhere(b: string): number {
    return this.beaches.filter((x) => x !== b).reduce((n, x) => n + this.stored[x], 0);
  }

  /** a live lease held by another device */
  heldByOther(d: Device, b: string): boolean {
    return this.lease[b] !== null && this.lease[b] !== d && this.leaseExp[b] > this.now;
  }

  /** Claim: POST /edit-session */
  claim(d: Device) {
    this.tok = d;
  }

  /** Load: GET /beaches/mine/:id/sand (the device learns the epoch) */
  load(d: Device, b: string) {
    this.seen[d][b] = this.epoch[b];
  }

  /** Take: POST /beaches/mine/:id/lease { force } */
  take(d: Device, b: string, force: boolean): Answer {
    if (this.heldByOther(d, b) && !force) return { status: 409, why: 'lease' };
    this.lease[b] = d;
    this.leaseExp[b] = this.now + LEASE_TTL_MS;
    return { status: 200 };
  }

  /** Renew: the /here heartbeat renews the lease its holder holds, or takes it when free */
  here(d: Device, b: string): boolean {
    if (this.heldByOther(d, b)) return false;
    this.lease[b] = d;
    this.leaseExp[b] = this.now + LEASE_TTL_MS;
    return true;
  }

  /** Give up: DELETE /beaches/mine/:id/lease */
  giveUp(d: Device, b: string): Answer {
    if (this.lease[b] === d) this.lease[b] = null;
    return { status: 204 };
  }

  /** SaveStart .. SaveAtomic: PUT /beaches/mine/:id/sand */
  save(d: Device, b: string, n: number): Answer {
    if (this.heldByOther(d, b)) return { status: 409, why: 'lease' };
    if (this.epoch[b] > this.seen[d][b]) return { status: 409, why: 'restored' };
    if (n > this.stored[b] && n > this.owned - this.elsewhere(b)) return { status: 409, why: 'short' };
    this.stored[b] = n;
    this.lease[b] = d;
    this.leaseExp[b] = this.now + LEASE_TTL_MS;
    return { status: 200 };
  }

  /** RestoreStart .. RestoreAtomic: POST /beaches/mine/:id/restore (strict) */
  restore(d: Device, b: string, n: number): Answer {
    if (this.tok !== d) return { status: 409, why: 'fenced' };
    if (n > this.owned - this.elsewhere(b)) return { status: 409, why: 'short' };
    this.stored[b] = n;
    this.epoch[b]++;
    this.seen[d][b] = this.epoch[b]; // the reply carries the new epoch
    return { status: 200 };
  }

  invariants(): string[] {
    const bad: string[] = [];
    if (this.beaches.reduce((n, b) => n + this.stored[b], 0) > this.owned) bad.push('WithinBag');
    if (this.badWrite) bad.push('OnlyEditorWrites');
    return bad;
  }
}
