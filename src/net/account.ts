import type { PetSpecies } from '../world/pets';
import type { CastleDesign } from '../world/castleDesign';
import { isPackagedApp, usesHostedClient } from '../platform/runtime';
import { clientCountry } from './country';
import { nativeSignOut, SignInCancelled } from './nativeAuth';
import { MAX_OBJECTS } from '../sim/sandCodec';
import { APP_BUILD } from '../platform/version';

// Accounts are a build-time feature. The sandbox build (default
// `npm run build`) has no sign-in and saves nothing; the production build sets:
//   VITE_ACCOUNTS=1
//   VITE_API_URL=           (empty = same origin, e.g. https://beech.app/api)
//   VITE_GOOGLE_CLIENT_ID=  (OAuth web client ID; public, not a secret)
//   VITE_APPLE_CLIENT_ID=   (Sign in with Apple Services ID; public, not a secret)
//   VITE_DEV_AUTH=1         (local development only: a "dev sign in" button)
const env = import.meta.env;
export const ACCOUNTS_ENABLED = import.meta.env.VITE_ACCOUNTS === '1';
export const GOOGLE_CLIENT_ID: string = env.VITE_GOOGLE_CLIENT_ID ?? '';
export const APPLE_CLIENT_ID: string = env.VITE_APPLE_CLIENT_ID ?? '';
export const DEV_AUTH = env.VITE_DEV_AUTH === '1';
const API = String(env.VITE_API_URL ?? '').replace(/\/+$/, '');
const TOKEN_KEY = 'beech.session.v1';

export interface AccountUser {
  id: string;
  name: string;
}

/** A sign-in that can be attached to a Beech account. */
export type LinkedProvider = 'google' | 'apple' | 'steam';

export interface SavedBeach {
  location: string;
  nx: number;
  ny: number;
  bytes: Uint8Array;
  updatedAt: number;
  /** your own beaches: goes up each time a checkpoint is restored onto it */
  epoch?: number;
  /** the server's version of it (viewers fetch again when it moves on) */
  version?: number;
}

/** "While you were away": what the sea did since the owner last opened the beach (docs/LIVE_SIM.md). */
export interface AwaySummary {
  from: number;
  to: number;
  highTides: number;
  /** owned things the sea took (back in the bag) */
  lost: number;
  broughtIn: number;
  /** the "Before the tide" checkpoint, to put it back as it was */
  checkpoint: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What merging this account into the code-owner's account would do (server/src/accountMerge.ts). */
export interface MergePreview {
  survivor: { id: string; name: string };
  absorbed: { id: string; name: string };
  /** the absorbed account holds nothing to move: it links without confirming */
  empty: boolean;
  /** things that stop the merge; empty means it can go ahead */
  blocks: string[];
  beaches: { moved: number; survivorHas: number; allowanceAfter: number; overAllowance: boolean };
  inventory: { rowsMerged: number; rowsMoved: number; quantitySummed: number };
  /** beech-buck credit (cents) and creator-credit debt (cents) moving to the survivor */
  creditCents: number;
  debtCents: number;
  purchases: number;
  checkpoints: number;
  favorites: { moved: number; deduped: number; discarded: number };
  stars: { moved: number; deduped: number; discarded: number };
  ratings: { moved: number; discarded: number };
  neighbors: { linksRetired: number; requestsRetired: number };
  referrals: { moved: number; dropped: number; reranked: number };
  submissions: number;
  inbox: { moved: number; folded: number };
  sessionsInvalidated: number;
  /** human-readable lines, in the order the UI shows them */
  notes: string[];
}

/** The link needs confirming first: the server's 409 carries a fresh preview. */
export class MergeNeedsConfirmError extends ApiError {
  constructor(
    readonly preview: MergePreview,
    message: string,
  ) {
    super(409, message);
  }
}

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeToken(t: string | null): void {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage blocked: the session lasts for this visit only */
  }
}

type Listener = (user: AccountUser | null) => void;

/** The signed-in person (if any) and the calls that need them. */
export class Account {
  private token: string | null = readToken();
  user: AccountUser | null = null;
  /**
   * This instance's edit token (docs/EDIT_SESSIONS.md): claimed when it
   * opens your beach for editing, and what proves it is still the one
   * editor. In memory only — never localStorage, which two tabs share —
   * so each tab, device or app holds its own.
   */
  editToken: string | null = null;
  /**
   * This instance's save-lease holder (docs/LIVE_SIM.md): a random per-tab
   * id, sent as X-Lease-Holder on saves, the /here heartbeat and the lease
   * endpoints. In memory only — never localStorage, which two tabs share —
   * so each tab, device or app holds its own, and a reloaded tab takes the
   * lease again (or is told another device holds it).
   */
  leaseHolder: string = crypto.randomUUID();
  private listeners: Listener[] = [];

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.user);
  }

  /** Claim this instance as the one editor of your beaches (fences older instances). */
  async claimEditSession(): Promise<string> {
    const res = await this.call('/api/edit-session', { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'could not start editing');
    const { token } = (await res.json()) as { token: string };
    this.editToken = token;
    return token;
  }

  /** Is the token this instance holds still the current editor? (the heartbeat) */
  async editSessionActive(): Promise<boolean> {
    if (!this.editToken) return false;
    const res = await this.call('/api/edit-session', { headers: { 'X-Edit-Token': this.editToken } });
    if (!res.ok) return false;
    return ((await res.json()) as { active: boolean }).active;
  }

  /** The header beach edits carry, when this instance holds a token. */
  editHeaders(): Record<string, string> {
    return this.editToken ? { 'X-Edit-Token': this.editToken } : {};
  }

  /** The header beach saves and lease calls carry, when this instance has a holder. */
  leaseHeaders(): Record<string, string> {
    return { 'X-Lease-Holder': this.leaseHolder };
  }

  /**
   * Make sure this instance holds a current edit token before an action
   * the token still gates (a restore, the beach roster): claim a fresh one
   * when there is none, or when another instance took over since. Saves no
   * longer need this — they are gated by the lease, not the token.
   */
  async ensureEditToken(): Promise<void> {
    if (this.editToken && (await this.editSessionActive())) return;
    await this.claimEditSession();
  }

  /**
   * Take this beach's save lease (POST .../lease): true when it is held
   * now, false when another device holds it live (409). `force` steals a
   * live lease — the takeover button. A network failure is neither: it
   * throws, and the caller carries on without a lease (the next save
   * takes it if it is free).
   */
  async takeLease(id: string | null, force = false): Promise<boolean> {
    const res = await this.call(`${this.beachPath(id)}/lease`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.leaseHeaders() },
      body: JSON.stringify({ force }),
    });
    if (res.status === 409) return false;
    if (!res.ok) throw await errorOf(res, 'could not take the lease');
    return true;
  }

  /** Give this beach's save lease up (leaving the beach): best effort. */
  async giveUpLease(id: string | null): Promise<void> {
    await this.call(`${this.beachPath(id)}/lease`, { method: 'DELETE', headers: { ...this.leaseHeaders() } }).catch(() => {});
  }

  /** Authenticated request to the API (used by NeighborApi). */
  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return this.call(path, init);
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const sent = this.token;
    if (sent) headers.set('Authorization', `Bearer ${sent}`);
    const res = await fetch(`${API}${path}`, { ...init, headers });
    // (only if it's still the session we asked with: a slow answer to an old
    // session must not sign out whoever has signed in since)
    if (res.status === 401 && sent && this.token === sent) {
      // the session ended (expired, signed out elsewhere, account deleted)
      this.token = null;
      this.editToken = null;
      writeToken(null);
      this.user = null;
      this.emit();
    }
    return res;
  }

  private async session(res: Response): Promise<AccountUser> {
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'sign-in failed');
    const data = (await res.json()) as { token: string; user: AccountUser };
    this.token = data.token;
    writeToken(data.token);
    // a new sign-in hasn't claimed editing yet (the beach load does that)
    this.editToken = null;
    this.user = data.user;
    this.emit();
    return data.user;
  }

  /** On startup: pick up a saved session, if it is still valid. */
  async restore(): Promise<AccountUser | null> {
    if (!this.token) return null;
    try {
      const res = await this.call('/api/me');
      if (!res.ok) return null;
      this.user = ((await res.json()) as { user: AccountUser }).user;
      this.emit();
      return this.user;
    } catch {
      return null; // offline: stay signed out for now, keep the token for next time
    }
  }

  /** Choose a screen name (PATCH /api/me). */
  async updateName(name: string): Promise<AccountUser> {
    const res = await this.call('/api/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw await errorOf(res, 'could not save screen name');
    const { user } = (await res.json()) as { user: AccountUser };
    this.user = user;
    this.emit();
    return user;
  }

  signInWithGoogle(credential: string): Promise<AccountUser> {
    return this.call('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential }),
    }).then((r) => this.session(r));
  }

  /** Sign in with Apple (iOS app or web JS SDK). Apple only shares the name on the very first sign-in. */
  signInWithApple(
    identityToken: string,
    name: string,
    authorizationCode?: string,
    redirectUri?: string,
  ): Promise<AccountUser> {
    return this.call('/api/auth/apple', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identityToken,
        name,
        ...(authorizationCode ? { authorizationCode } : {}),
        ...(redirectUri ? { redirectUri } : {}),
      }),
    }).then((r) => this.session(r));
  }

  /** Sign in with a Steam Web API auth ticket (from window.beechSteam.getAuthTicket). */
  signInWithSteam(ticket: string, name: string): Promise<AccountUser> {
    return this.call('/api/auth/steam', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, name }),
    }).then((r) => this.session(r));
  }

  /** Generate a 10-minute one-time code to link a fresh Steam/other-device account to this one. */
  async createLinkCode(): Promise<{ code: string; expiresAt: number }> {
    const res = await this.call('/api/account/link-code', { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'could not create a link code');
    return (await res.json()) as { code: string; expiresAt: number };
  }

  /** What linking this account into the code-owner's account would do (POST /api/account/link/preview). */
  async previewLinkCode(code: string): Promise<MergePreview> {
    const res = await this.call('/api/account/link/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) throw await errorOf(res, 'could not preview that link');
    return ((await res.json()) as { preview: MergePreview }).preview;
  }

  /**
   * Link this account to an existing account using its 8-character code. The
   * code-owner's account survives; this one is merged into it and gone. A
   * non-empty account needs `confirmed` — without it the server answers 409
   * with a preview of what the merge would do (see previewLinkCode).
   */
  async redeemLinkCode(code: string, confirmed = false): Promise<AccountUser> {
    const res = await this.call('/api/account/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, confirmed }),
    });
    if (res.status === 409) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; preview?: MergePreview };
      if (data.preview) throw new MergeNeedsConfirmError(data.preview, data.error ?? 'confirm the merge first');
    }
    const user = await this.session(res);
    this.beaches = [];
    return user;
  }

  /** Which sign-ins are attached to this account (Google, Apple, Steam). */
  async identities(): Promise<LinkedProvider[]> {
    const res = await this.call('/api/account/identities');
    if (!res.ok) throw await errorOf(res, 'could not load your connected sign-ins');
    return ((await res.json()) as { identities: LinkedProvider[] }).identities;
  }

  /**
   * Attach another sign-in to this account, so the same beaches follow you
   * across providers. The identity is verified by the server before it is
   * attached; if it already belongs to another account the server refuses
   * with a 409 and this account is unchanged.
   */
  async attachIdentity(
    provider: LinkedProvider,
    credential: string,
    name = '',
    extra?: { authorizationCode?: string; redirectUri?: string },
  ): Promise<LinkedProvider[]> {
    const res = await this.call('/api/account/identities', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        credential,
        name,
        ...(extra?.authorizationCode ? { authorizationCode: extra.authorizationCode } : {}),
        ...(extra?.redirectUri ? { redirectUri: extra.redirectUri } : {}),
      }),
    });
    if (!res.ok) throw await errorOf(res, 'could not link that sign-in');
    return ((await res.json()) as { identities: LinkedProvider[] }).identities;
  }

  signInDev(name: string): Promise<AccountUser> {
    return this.call('/api/auth/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }).then((r) => this.session(r));
  }

  async signOut(): Promise<void> {
    try {
      await this.call('/api/auth/logout', { method: 'POST' });
    } catch {
      /* offline: forget the token locally anyway */
    }
    void nativeSignOut();
    this.token = null;
    this.editToken = null;
    writeToken(null);
    this.user = null;
    this.beaches = [];
    this.emit();
  }

  async deleteAccount(): Promise<void> {
    const res = await this.call('/api/account', { method: 'DELETE' });
    if (!res.ok && res.status !== 401) throw new ApiError(res.status, 'could not delete the account');
    void nativeSignOut();
    this.beaches = [];
    this.token = null;
    this.editToken = null;
    writeToken(null);
    this.user = null;
    this.emit();
  }

  /** Items you own beyond the free ones (bought, won, given). Empty for now. */
  async inventory(): Promise<OwnedItem[]> {
    const res = await this.call('/api/inventory');
    if (!res.ok) throw await errorOf(res, 'Could not load your bag');
    return ((await res.json()) as { items: OwnedItem[] }).items;
  }

  // ---------------------------------------------------------------- my beaches
  // There is no "current" beach here (docs/BEACH_STORE.md): everything that
  // reads or writes a beach names its id. Which beaches are in front of you
  // is the view's business; their sand is the BeachStore's.
  /** your beaches, as last loaded */
  beaches: MyBeach[] = [];
  allowance = 1;
  /** piers you own, and how many are on beaches (docs/PIERS.md) */
  piers = { owned: 0, placed: 0 };
  /** inland sections you own and have placed, per type (docs/INLAND_SECTIONS.md) */
  sections: SectionCounts = { owned: {}, placed: {} };
  private beachListeners: ((beaches: MyBeach[]) => void)[] = [];

  get extraBeachesInUse(): number {
    return this.beaches.filter((b) => !b.home).length;
  }

  /** Your beaches were (re)loaded: names, links, allowance. */
  onBeaches(fn: (beaches: MyBeach[]) => void): void {
    this.beachListeners.push(fn);
  }

  /** Your home beach (null until your beaches have loaded). */
  get home(): MyBeach | null {
    return this.beaches.find((b) => b.home) ?? this.beaches[0] ?? null;
  }

  /** One of yours, by id. */
  mine(id: string | null | undefined): MyBeach | undefined {
    return id ? this.beaches.find((b) => b.id === id) : undefined;
  }

  /** Load your beaches. */
  async loadBeaches(): Promise<MyBeach[]> {
    const who = this.user?.id;
    const res = await this.call('/api/beaches/mine');
    if (!res.ok) throw await errorOf(res, 'could not load your beaches');
    const data = (await res.json()) as { allowance: number; beaches: MyBeach[]; piers?: { owned: number; placed: number }; sections?: SectionCounts };
    // someone else signed in meanwhile: this list isn't theirs
    if (this.user?.id !== who) return this.beaches;
    this.beaches = data.beaches;
    this.allowance = data.allowance;
    this.piers = data.piers ?? { owned: 0, placed: 0 };
    this.sections = data.sections ?? { owned: {}, placed: {} };
    for (const fn of this.beachListeners) fn(this.beaches);
    return this.beaches;
  }

  async createBeach(name: string, location: string): Promise<MyBeach> {
    // the beach roster still goes through the edit token: claim a current
    // one first, as restores do
    await this.ensureEditToken();
    const res = await this.call('/api/beaches/mine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.editHeaders() },
      body: JSON.stringify({ name, location }),
    });
    if (!res.ok) throw await errorOf(res, 'could not make a beach');
    const b = ((await res.json()) as { beach: MyBeach }).beach;
    await this.loadBeaches();
    return b;
  }

  async updateBeach(id: string, patch: { name?: string; location?: string; home?: boolean }): Promise<void> {
    await this.ensureEditToken();
    const res = await this.call(`/api/beaches/mine/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...this.editHeaders() },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await errorOf(res, 'could not change that beach');
    await this.loadBeaches();
  }

  async removeBeach(id: string): Promise<void> {
    await this.ensureEditToken();
    const res = await this.call(`/api/beaches/mine/${id}`, { method: 'DELETE', headers: { ...this.editHeaders() } });
    if (!res.ok) throw await errorOf(res, 'could not remove that beach');
    await this.loadBeaches();
  }

  /** a pier from your bag onto this beach (the middle of three of yours, docs/PIERS.md) */
  async placePier(id: string): Promise<void> {
    const res = await this.call(`/api/beaches/mine/${id}/pier`, { method: 'PUT', headers: { ...this.editHeaders() } });
    if (!res.ok) throw await errorOf(res, 'could not place the pier');
    await this.loadBeaches();
  }

  /** this beach's pier back into your bag */
  async removePier(id: string): Promise<void> {
    const res = await this.call(`/api/beaches/mine/${id}/pier`, { method: 'DELETE', headers: { ...this.editHeaders() } });
    if (!res.ok && res.status !== 404) throw await errorOf(res, 'could not remove the pier');
    await this.loadBeaches();
  }

  /**
   * Replace the rows behind this beach (docs/INLAND_SECTIONS.md), made from
   * the layout at `rev`. A 409 means the beach changed meanwhile (or the bag
   * is short): reload and look again.
   */
  async setSections(id: string, rows: string[], rev: number): Promise<void> {
    const res = await this.call(`/api/beaches/mine/${id}/sections`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...this.editHeaders() },
      body: JSON.stringify({ rows, rev }),
    });
    if (!res.ok) {
      const err = await errorOf(res, 'could not change the sections');
      await this.loadBeaches().catch(() => {});
      throw err;
    }
    await this.loadBeaches();
  }

  /** a beach's own endpoints (null: your home, before your beaches have loaded) */
  private beachPath(id: string | null): string {
    return id ? `/api/beaches/mine/${id}` : '/api/beach';
  }

  private sandPath(id: string | null): string {
    return id ? `/api/beaches/mine/${id}/sand` : '/api/beach';
  }

  /**
   * This app has the beach open and is simulating it (docs/LIVE_SIM.md): the
   * server holds off its catch-up. Returns the beach's epoch now, whether
   * anyone else is watching, and — for this instance's lease holder —
   * whether it still holds the beach's save lease.
   */
  async here(id: string | null): Promise<{ epoch: number; watched?: boolean; leased?: boolean } | null> {
    const res = await this.call(`${this.beachPath(id)}/here`, { method: 'POST', headers: { ...this.leaseHeaders() } });
    if (!res.ok) return null;
    return (await res.json()) as { epoch: number; watched?: boolean; leased?: boolean };
  }

  /**
   * A viewer's poll (docs/LIVE_SIM.md): the beach's version now (fetch its
   * sand again when it changes) and whether its owner is on it right now.
   * BeachSync uses it for a beach of yours you are viewing because another
   * device holds its lease; NeighborApi delegates here.
   */
  async beachLive(code: string): Promise<{ version: number; live: boolean } | null> {
    const prefix = this.user ? '/api/beaches' : '/api/public/beaches';
    const res = await this.fetch(`${prefix}/${encodeURIComponent(code)}/live`);
    if (!res.ok) return null;
    return (await res.json()) as { version: number; live: boolean };
  }

  /** What the sea did to this beach since its owner last looked (docs/LIVE_SIM.md), or null. */
  async away(id: string | null): Promise<AwaySummary | null> {
    const res = await this.call(`${this.beachPath(id)}/away`);
    if (!res.ok) return null;
    return ((await res.json()) as { away: AwaySummary | null }).away;
  }

  /** The owner has seen it: don't show it again. */
  async awaySeen(id: string | null): Promise<void> {
    await this.call(`${this.beachPath(id)}/away/seen`, { method: 'POST' });
  }

  async loadBeach(beachId: string | null): Promise<SavedBeach | null> {
    const res = await this.call(this.sandPath(beachId));
    if (res.status === 404) return null;
    if (!res.ok) throw new ApiError(res.status, 'could not load your beach');
    return {
      location: res.headers.get('X-Beach-Location') ?? '',
      nx: Number(res.headers.get('X-Beach-Nx')),
      ny: Number(res.headers.get('X-Beach-Ny')),
      updatedAt: Number(res.headers.get('X-Beach-Updated')),
      epoch: Number(res.headers.get('X-Beach-Epoch') ?? 0) || 0,
      bytes: new Uint8Array(await res.arrayBuffer()),
    };
  }

  /**
   * `items`: how many of each non-free item are on this beach (counted across your beaches).
   * `largeEdit` says the save reshaped the beach (a tenth of the sand, fifty
   * things, a new grid); `largeEditCheckpoint` says the server kept the beach
   * as it was first in the auto checkpoint slot (docs/CHECKPOINTS.md). When
   * a large edit lands without that safety copy, the caller should say so:
   * the beach is saved, but there is nothing to go back to.
   */
  async saveBeach(
    /** which of your beaches to save (null: your home, before your beaches have loaded) */
    beachId: string | null,
    bytes: Uint8Array,
    location: string,
    nx: number,
    ny: number,
    keepalive = false,
    items: Record<string, number> = {},
    /** the epoch the sand was loaded at: a restore since then refuses the save (409) */
    epoch?: number,
  ): Promise<{ updatedAt: number; version?: number; epoch?: number; largeEdit?: boolean; largeEditCheckpoint?: boolean }> {
    const res = await this.call(this.sandPath(beachId), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Beach-Location': location,
        'X-Beach-Nx': String(nx),
        'X-Beach-Ny': String(ny),
        'X-Beach-Items': Object.entries(items)
          .map(([k, v]) => `${k}=${v}`)
          .join(','),
        ...(epoch === undefined ? {} : { 'X-Beach-Epoch': String(epoch) }),
        // the edit token: an old app's saves still go through it (the lease
        // below decides for this app); the lease holder: only the device
        // holding this beach's save lease may save it
        ...this.editHeaders(),
        ...this.leaseHeaders(),
        // how many things this app keeps (the server refuses saves from apps that keep fewer than a beach holds)
        'X-Beach-Max': String(MAX_OBJECTS),
        // this app keeps sand rows inland (a grid deeper than it is wide)
        'X-Beach-Deep': '1',
        'X-App-Build': APP_BUILD,
        // a hosted client (a web tab, or the Android shell loading the site)
        // can pick up a deploy by reloading: the server refuses its saves
        // from an older build (426) instead of letting old code write over a
        // newer server. Packaged apps only update through their store, so
        // they never send '1' and are never refused for their build.
        'X-App-Hosted': usesHostedClient() ? '1' : '0',
      },
      body: bytes as BodyInit,
      // keepalive lets a save finish while the page is closing (64 KB limit)
      keepalive: keepalive && bytes.byteLength < 60000,
    });
    if (!res.ok) {
      // a fenced save keeps its reason: BeachSync tells it apart from a
      // restore (409 'restored') and turns this instance view-only
      if (res.status === 409) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (data.error === 'fenced') throw new ApiError(409, 'fenced');
        // another device holds this beach's save lease now
        if (data.error === 'lease') throw new ApiError(409, 'lease');
        // more of something than the bag holds (BeachStore retries once after saving your other beaches)
        if (data.error === 'short') throw new ApiError(409, 'short');
      }
      throw new ApiError(res.status, 'could not save your beach');
    }
    return (await res.json()) as { updatedAt: number; version?: number; epoch?: number; largeEdit?: boolean; largeEditCheckpoint?: boolean };
  }
}

// ---------------------------------------------------------------- checkpoints
/** A saved copy of one of your beaches (docs/CHECKPOINTS.md). */
export interface Checkpoint {
  id: string;
  name: string;
  /** auto: the beach as it was before a restore replaced it */
  /** auto: kept before a restore or import; tide: kept before the sea's catch-up (docs/LIVE_SIM.md) */
  kind: 'named' | 'auto' | 'tide';
  source: 'beach' | 'import' | 'copy';
  fromBeach: { id: string; name: string } | null;
  /** Source beach ID, retained when the beach is removed. */
  originBeachId?: string | null;
  fromName: string;
  location: string | null;
  nx: number;
  ny: number;
  /** non-free things on it, counted by the server */
  items: Record<string, number>;
  objects: number;
  bytes: number;
  createdAt: number;
}

export interface CheckpointList {
  limit: number;
  named: number;
  bytesUsed: number;
  bytesLimit: number;
  checkpoints: Checkpoint[];
}

export interface Short {
  item: string;
  need: number;
  have: number;
}

/** A restore the bag can't cover (strict mode). */
export class ShortError extends ApiError {
  constructor(readonly short: Short[]) {
    super(409, 'short');
  }
}

export class CheckpointApi {
  constructor(private readonly account: Account) {}

  private async json<T>(path: string, init: RequestInit = {}, fallback = 'something went wrong'): Promise<T> {
    const res = await this.account.fetch(path, init);
    if (!res.ok) throw await errorOf(res, fallback);
    return (await res.json()) as T;
  }

  list(): Promise<CheckpointList> {
    return this.json('/api/checkpoints', {}, 'could not load your checkpoints');
  }

  /** a checkpoint of one of your beaches, as last saved (auto: its one automatic copy, e.g. "Before import") */
  async save(beachId: string, name: string, auto = false): Promise<Checkpoint> {
    const r = await this.json<{ checkpoint: Checkpoint }>(
      `/api/beaches/mine/${beachId}/checkpoints`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, auto }) },
      'could not save a checkpoint',
    );
    return r.checkpoint;
  }

  /** a beach made elsewhere (a beach file), encoded with encodeSand */
  async import(bytes: Uint8Array, name: string, location?: string): Promise<Checkpoint> {
    const r = await this.json<{ checkpoint: Checkpoint }>(
      '/api/checkpoints',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Checkpoint-Name': encodeURIComponent(name),
          ...(location ? { 'X-Beach-Location': location } : {}),
        },
        body: bytes as BodyInit,
      },
      'could not save the checkpoint',
    );
    return r.checkpoint;
  }

  async sand(id: string): Promise<{ bytes: Uint8Array; location: string }> {
    const res = await this.account.fetch(`/api/checkpoints/${id}/sand`);
    if (!res.ok) throw await errorOf(res, 'could not load that checkpoint');
    return { bytes: new Uint8Array(await res.arrayBuffer()), location: res.headers.get('X-Beach-Location') ?? '' };
  }

  async rename(id: string, name: string): Promise<void> {
    await this.json(`/api/checkpoints/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }, 'could not rename it');
  }

  async remove(id: string): Promise<void> {
    const res = await this.account.fetch(`/api/checkpoints/${id}`, { method: 'DELETE' });
    if (!res.ok) throw await errorOf(res, 'could not delete it');
  }

  /**
   * Put a checkpoint on one of your beaches. Strict mode throws ShortError
   * when the bag can't cover it; drop-missing leaves those things out.
   * Returns the id of the "before restoring" checkpoint (for undo).
   */
  async restore(beachId: string, checkpoint: string, mode: 'strict' | 'drop-missing' = 'strict'): Promise<{ undo: string | null; dropped: number; epoch: number }> {
    // restores still go through the edit token: claim a current one first,
    // so a restore from a device another instance fenced still works
    await this.account.ensureEditToken();
    const res = await this.account.fetch(`/api/beaches/mine/${beachId}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.account.editHeaders() },
      body: JSON.stringify({ checkpoint, mode }),
    });
    if (res.status === 409) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; short?: Short[] };
      if (data.error === 'fenced') throw new ApiError(409, 'Another tab or device is editing this beach — take over editing there first.');
      if (data.short) throw new ShortError(data.short);
      throw new ApiError(409, data.error ?? 'could not restore');
    }
    if (!res.ok) throw await errorOf(res, 'could not restore');
    return (await res.json()) as { undo: string | null; dropped: number; epoch: number };
  }
}

// ---------------------------------------------------------------- castle designs
/** A sandcastle design kept on the server (specs/tla/Sandcastles.tla). */
export interface CastleDesignDto {
  id: string;
  name: string;
  design: CastleDesign;
  createdAt: number;
  updatedAt: number;
}

export interface CastleDesignList {
  /** named designs one player may keep */
  limit: number;
  designs: CastleDesignDto[];
}

export class CastleDesignApi {
  constructor(private readonly account: Account) {}

  /** false while signed out: the builder then keeps the design on this device only */
  get signedIn(): boolean {
    return !!this.account.user;
  }

  private async json<T>(path: string, init: RequestInit = {}, fallback = 'something went wrong'): Promise<T> {
    const res = await this.account.fetch(path, init);
    if (!res.ok) throw await errorOf(res, fallback);
    return (await res.json()) as T;
  }

  list(): Promise<CastleDesignList> {
    return this.json('/api/castle-designs', {}, 'could not load your saved designs');
  }

  /** save the design under a name (a name already kept is overwritten, last write wins) */
  async save(name: string, design: CastleDesign): Promise<CastleDesignDto> {
    const r = await this.json<{ design: CastleDesignDto }>(
      '/api/castle-designs',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, design }) },
      'could not save the design',
    );
    return r.design;
  }

  async load(id: string): Promise<CastleDesignDto> {
    const r = await this.json<{ design: CastleDesignDto }>(`/api/castle-designs/${id}`, {}, 'could not load that design');
    return r.design;
  }

  async remove(id: string): Promise<void> {
    const res = await this.account.fetch(`/api/castle-designs/${id}`, { method: 'DELETE' });
    if (!res.ok) throw await errorOf(res, 'could not delete it');
  }
}

/** What copying a beach would take (GET /api/beaches/:code/copy-fit, docs/COPY_BEACH.md). */
export interface CopyFit {
  code: string;
  name: string;
  owner: string | null;
  yours: boolean;
  location: string | null;
  version: number;
  updatedAt: number | null;
  nx: number;
  ny: number;
  objects: number;
  need: Record<string, number>;
  owned: Record<string, number>;
  elsewhere: Record<string, number>;
  short: Short[];
  /** a new beach has room in your allowance (always true for one of yours) */
  room: boolean;
  allowance: number;
  beaches: number;
  basket: {
    lines: { product: string; quantity: number; item: string; bucks: number }[];
    bucks: number;
    notForSale: { item: string; missing: number }[];
  };
  /** your beech bucks (docs/BEECH_BUCKS.md) */
  bucks: number;
}

export interface CopyDone {
  beach: string;
  code: string;
  undo: string | null;
  dropped: number;
  epoch: number;
}

/** The source has a newer save than the one previewed (409 changed). */
export class CopyChangedError extends ApiError {
  constructor(readonly version: number) {
    super(409, 'This beach just changed');
  }
}

export class CopyApi {
  constructor(private readonly account: Account) {}

  async fit(code: string, target: string | 'new'): Promise<CopyFit> {
    const res = await this.account.fetch(`/api/beaches/${encodeURIComponent(code)}/copy-fit?target=${encodeURIComponent(target)}`);
    if (res.status === 404) throw new ApiError(404, 'This beach can’t be copied');
    if (!res.ok) throw await errorOf(res, 'could not look at that beach');
    return (await res.json()) as CopyFit;
  }

  /** Copy it onto one of your beaches (replacing it) or a new one. Strict mode throws ShortError when short. */
  async copy(p: { from: string; version: number; target: string | 'new'; mode: 'strict' | 'drop-missing'; location?: string }): Promise<CopyDone> {
    const res = await this.account.fetch('/api/beaches/mine/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.account.editHeaders() },
      body: JSON.stringify(p),
    });
    if (res.status === 409) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; short?: Short[]; version?: number };
      if (data.error === 'fenced') throw new ApiError(409, 'Another tab or device is editing your beaches — take over editing there first.');
      if (data.error === 'changed') throw new CopyChangedError(data.version ?? 0);
      if (data.error === 'room') throw new ApiError(409, 'No room for another beach');
      if (data.short) throw new ShortError(data.short);
      throw new ApiError(409, data.error ?? 'could not copy');
    }
    if (res.status === 404) throw new ApiError(404, 'This beach can’t be copied');
    if (!res.ok) throw await errorOf(res, 'could not copy');
    return (await res.json()) as CopyDone;
  }

  /** Keep it as a checkpoint (nothing placed, so no bag needed). */
  async keep(from: string, version: number): Promise<Checkpoint> {
    const res = await this.account.fetch('/api/checkpoints/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, version }),
    });
    if (res.status === 409) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; version?: number };
      if (data.error === 'changed') throw new CopyChangedError(data.version ?? 0);
    }
    if (!res.ok) throw await errorOf(res, 'could not keep it as a checkpoint');
    return ((await res.json()) as { checkpoint: Checkpoint }).checkpoint;
  }
}

export type Side = 'left' | 'right';

/** One of your beaches (GET /api/beaches/mine). */
export interface MyBeach {
  id: string;
  code: string;
  name: string;
  home: boolean;
  onShore: boolean;
  location: string | null;
  updatedAt: number | null;
  /** how many of each non-free item are on it, as of its last save */
  items: Record<string, number>;
  left: (Neighbor & { yours: boolean }) | null;
  right: (Neighbor & { yours: boolean }) | null;
  /** it sits between two of your beaches, so it can hold a pier (docs/PIERS.md) */
  pierSite?: boolean;
  /** its pier: showing, waiting for the site to come back, or none */
  pier?: 'active' | 'paused' | null;
  /** its inland sections, front row first, and the layout's revision (docs/INLAND_SECTIONS.md) */
  sections?: string[];
  sectionsRev?: number;
}

/** inland sections per type: how many you own, and how many are on your beaches */
export interface SectionCounts {
  owned: Record<string, number>;
  placed: Record<string, number>;
}

export interface Neighbor {
  code: string;
  name: string;
  /** their real beach id, or null if they haven't saved yet */
  location: string | null;
  updatedAt: number | null;
}

export interface Neighbors {
  /** your code, to share with people who want you next door */
  code: string;
  left: Neighbor | null;
  right: Neighbor | null;
  /** who you've asked to move in, per side of your beach (waiting for them to accept) */
  asked: { left: Neighbor | null; right: Neighbor | null };
  /** people asking to move in next to you; `side` is where they'd be on your beach */
  requests: (Neighbor & { side: Side })[];
  /** the inbox, carried on the 30 s poll (docs/INBOX_NOTIFICATIONS.md) */
  inbox?: InboxSummary;
}

export interface InboxSummary {
  unread: number;
  latest: { id: number; kind: InboxKind; name: string | null } | null;
}

export interface OwnedItem {
  /** catalog id (src/world/items.ts) */
  item: string;
  quantity: number;
  source: 'shop' | 'event' | 'pull' | 'gift' | 'reward';
  acquiredAt: number;
  /** null: yours for good */
  expiresAt: number | null;
  /** one of a kind: who found it first */
  foundBy?: string;
  foundAt?: number;
}

async function errorOf(res: Response, fallback: string): Promise<ApiError> {
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return new ApiError(res.status, data.error ?? fallback);
}

/** The beaches on either side of yours. */
export class NeighborApi {
  constructor(private readonly account: Account) {}

  /** `?beach=<id>` for one of your beaches (none: the server uses your home) */
  private q(sep = '?', beachId?: string | null): string {
    return beachId ? `${sep}beach=${encodeURIComponent(beachId)}` : '';
  }

  async get(beachId?: string): Promise<Neighbors> {
    if (!this.account.user) throw new ApiError(401, 'sign in first');
    const res = await this.account.fetch(`/api/neighbors${this.q('?', beachId)}`);
    if (!res.ok) throw await errorOf(res, 'could not load your neighbors');
    return (await res.json()) as Neighbors;
  }

  /** Ask someone to be on your `side`. 'linked' if they had already asked for the same. */
  async set(side: Side, code: string, beachId?: string): Promise<{ status: 'asked' | 'linked'; neighbor: Neighbor }> {
    const res = await this.account.fetch(`/api/neighbors/${side}${this.q('?', beachId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) throw await errorOf(res, 'could not ask them');
    return (await res.json()) as { status: 'asked' | 'linked'; neighbor: Neighbor };
  }

  /** Move away from your `side` neighbor (both ends), or take back your request for that side. */
  async remove(side: Side, beachId?: string): Promise<void> {
    const res = await this.account.fetch(`/api/neighbors/${side}${this.q('?', beachId)}`, { method: 'DELETE' });
    if (!res.ok) throw await errorOf(res, 'could not remove that neighbor');
  }

  async accept(code: string, beachId?: string): Promise<void> {
    const res = await this.account.fetch(`/api/neighbors/requests/${encodeURIComponent(code)}/accept${this.q('?', beachId)}`, { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'could not accept');
  }

  async decline(code: string, beachId?: string): Promise<void> {
    const res = await this.account.fetch(`/api/neighbors/requests/${encodeURIComponent(code)}${this.q('?', beachId)}`, { method: 'DELETE' });
    if (!res.ok) throw await errorOf(res, 'could not decline');
  }

  /** Keep walking the shore from `from` (infinite scroll), nearest first. */
  async shoreMore(from: string, dir: Side, count: number): Promise<ShoreBeach[]> {
    const q = new URLSearchParams({ from, dir, count: String(count) });
    const prefix = this.account.user ? '/api/shore/more' : '/api/public/shore/more';
    const res = await this.account.fetch(`${prefix}?${q}`);
    if (!res.ok) throw await errorOf(res, 'could not load more of the shore');
    return ((await res.json()) as { beaches: ShoreBeach[] }).beaches;
  }

  async beach(side: Side): Promise<SavedBeach | null> {
    const res = await this.account.fetch(`/api/neighbors/${side}/beach`);
    if (res.status === 404) return null;
    if (!res.ok) throw await errorOf(res, 'could not load their beach');
    return {
      location: res.headers.get('X-Beach-Location') ?? '',
      nx: Number(res.headers.get('X-Beach-Nx')),
      ny: Number(res.headers.get('X-Beach-Ny')),
      updatedAt: Number(res.headers.get('X-Beach-Updated')),
      version: Number(res.headers.get('X-Beach-Version')) || undefined,
      bytes: new Uint8Array(await res.arrayBuffer()),
    };
  }

  /**
   * A viewer's poll (docs/LIVE_SIM.md): the beach's version now (fetch its
   * sand again when it changes) and whether its owner is on it right now.
   */
  async beachLive(code: string): Promise<{ version: number; live: boolean } | null> {
    return this.account.beachLive(code);
  }

  async newCode(beachId?: string): Promise<string> {
    const res = await this.account.fetch(`/api/neighbors/code${this.q('?', beachId)}`, { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'could not make a new code');
    return ((await res.json()) as { code: string }).code;
  }

  /** A beach (yours, or anyone's by code) and the beaches down the shore each way, nearest first. */
  async shore(code: string | null, depth: number): Promise<Shore> {
    const q = new URLSearchParams({ depth: String(depth) });
    if (code) q.set('code', code);
    const prefix = this.account.user ? '/api/shore' : '/api/public/shore';
    const res = await this.account.fetch(`${prefix}?${q}`);
    if (!res.ok) throw await errorOf(res, 'could not find that beach');
    return (await res.json()) as Shore;
  }

  /** Anyone's saved beach, by their code (null if they haven't saved one). */
  async beachByCode(code: string): Promise<SavedBeach | null> {
    const prefix = this.account.user ? '/api/beaches' : '/api/public/beaches';
    const res = await this.account.fetch(`${prefix}/${encodeURIComponent(code)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await errorOf(res, 'could not load their beach');
    return {
      location: res.headers.get('X-Beach-Location') ?? '',
      nx: Number(res.headers.get('X-Beach-Nx')),
      ny: Number(res.headers.get('X-Beach-Ny')),
      updatedAt: Number(res.headers.get('X-Beach-Updated')),
      version: Number(res.headers.get('X-Beach-Version')) || undefined,
      bytes: new Uint8Array(await res.arrayBuffer()),
    };
  }

  async favorites(): Promise<ShoreBeach[]> {
    const res = await this.account.fetch('/api/favorites');
    if (!res.ok) throw await errorOf(res, 'could not load your favorites');
    return ((await res.json()) as { favorites: ShoreBeach[] }).favorites;
  }

  async favorite(code: string, on: boolean): Promise<void> {
    const res = await this.account.fetch(`/api/favorites/${encodeURIComponent(code)}`, { method: on ? 'PUT' : 'DELETE' });
    if (!res.ok) throw await errorOf(res, 'could not change your favorites');
  }

  /** The most-starred beaches: all time, or rising (star velocity). */
  async leaderboard(board: Board, limit = 50): Promise<BoardEntry[]> {
    const res = await this.account.fetch(`/api/leaderboard?board=${board}&limit=${limit}`);
    if (!res.ok) throw await errorOf(res, 'could not load the leaderboard');
    return ((await res.json()) as { entries: BoardEntry[] }).entries;
  }
}

export type Board = 'all' | 'rising';

/** A row of the leaderboard. */
export interface BoardEntry extends ShoreBeach {
  rank: number;
  /** stars it has now */
  stars: number;
  /** of those, made in the last week */
  recent: number;
  /** recent stars, each halved every 2 days of age (the rising board's order) */
  velocity: number;
  /** you've starred it */
  starred: boolean;
  /** it's one of your beaches */
  yours: boolean;
}

/** A beach somewhere along the shore (found by code or by walking). */
export interface ShoreBeach {
  /** the beach's id (what the client keeps its state by, docs/BEACH_STORE.md) */
  id: string;
  code: string;
  name: string;
  /** their real beach id, or null if they haven't saved yet */
  location: string | null;
  updatedAt: number | null;
  /** the beach's own name, if its owner gave it one */
  beachName?: string;
  /** a real (mutual) neighbor of the beach before it along the shore */
  linked?: boolean;
  /** it shows a pier (docs/PIERS.md) */
  pier?: boolean;
  /** its inland sections, front row first (docs/INLAND_SECTIONS.md) */
  sections?: string[];
  /** its average in shells and how many rated it, once it has a few ratings */
  rating?: { average: number; count: number };
}

export interface Shore {
  center: (ShoreBeach & { you: boolean }) | null;
  /** nearest first */
  left: ShoreBeach[];
  right: ShoreBeach[];
}

export interface PullPool {
  id: string;
  name: string;
  /** published chance of each rarity */
  odds: Record<'common' | 'uncommon' | 'rare' | 'legendary' | 'unique', number>;
  items: Record<'common' | 'uncommon' | 'rare' | 'legendary' | 'unique', string[]>;
  /** how often the claw holds on to a ball of each rarity (a miss spends the go); the claw only */
  grab?: Record<'common' | 'rare' | 'legendary', number>;
  /** a free go is ready now */
  free: boolean;
  /** one more try for beech bucks, when the free go is gone */
  paidTry?: { bucks: number };
  /** the longest the machine can rest after your next go (ms) */
  nextCooldown: number;
  /** the claw's rest is random in this range (ms): shorter after a miss, longer after a win */
  cooldown?: { min: number; max: number };
  /** when your next free go is ready (ms since epoch) */
  nextFree?: number;
  /** the fixed gifts of the first goes (shown before the odds) */
  starter?: { rare: string; paid: string; beach: string; beachAfterMs: number };
  /** the vending machine's current weekly set */
  set?: { week: number; name: string };
}

export interface GiftResult {
  item: string;
  to: { name: string; code: string };
}

/** Give one of your items to someone else, by their neighbor code. */
export class GiftApi {
  constructor(private readonly account: Account) {}

  async gift(code: string, item: string): Promise<GiftResult> {
    const res = await this.account.fetch('/api/gifts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, item }),
    });
    if (!res.ok) throw await errorOf(res, 'could not send that gift');
    return (await res.json()) as GiftResult;
  }
}

/** The claw machine and the vending machine: draws happen on the server. */
export class PullApi {
  constructor(private readonly account: Account) {}

  async status(): Promise<{ pools: PullPool[]; nextFree: number; bucks: number }> {
    // your country goes along so the server can withhold the paid try
    // where paid random items are restricted (docs/PRICING.md)
    const country = clientCountry();
    const res = await this.account.fetch(country ? `/api/pulls?country=${country}` : '/api/pulls');
    if (!res.ok) throw await errorOf(res, 'The claw machine is out of order');
    return res.json();
  }

  /** A go: `missed` when the claw dropped the ball — the go is spent, nothing
   *  is won, and `dropped` says what slipped out. */
  async pull(pool: string): Promise<{
    item: string | null;
    rarity: string | null;
    missed: boolean;
    dropped?: { item: string; rarity: string };
    nextFree: number;
  }> {
    const res = await this.account.fetch(`/api/pulls/${encodeURIComponent(pool)}`, { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'The claw machine is out of order');
    return res.json();
  }

  /** One more try for beech bucks: the same draw as a free go (the claw can
   *  still drop the ball), and `bucks` is your balance after paying. A 402
   *  means not enough beech bucks — nothing was deducted or granted. A 403
   *  means paid tries aren't sold in your country (docs/PRICING.md). */
  async pullPaid(pool: string): Promise<{
    item: string | null;
    rarity: string | null;
    missed: boolean;
    dropped?: { item: string; rarity: string };
    nextFree: number;
    bucks: number;
    paid: boolean;
  }> {
    // your country goes along: the server refuses the try where paid random
    // items are restricted, before charging anything
    const country = clientCountry();
    const res = await this.account.fetch(`/api/pulls/${encodeURIComponent(pool)}/paid`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(country ? { country } : {}),
    });
    if (!res.ok) throw await errorOf(res, 'The claw machine is out of order');
    return res.json();
  }
}

/** The beach guide (docs/INVITES_GUIDE.md): which steps are done, and finishing one. */
export interface GuideStepResult {
  step: string;
  /** false: it was already done (no gift the second time) */
  new: boolean;
  /** what finishing it gave (an item id), if anything */
  gift: string | null;
  /** the bonus for finishing the whole guide, if this was the last step */
  bonus: string | null;
}

export class GuideApi {
  constructor(private readonly account: Account) {}

  async done(): Promise<string[]> {
    const res = await this.account.fetch('/api/guide');
    if (!res.ok) throw await errorOf(res, 'could not load the guide');
    return ((await res.json()) as { done: { step: string }[] }).done.map((d) => d.step);
  }

  /** Mark a step done. A 409 means the server can't see it yet (a claw go, a star…). */
  async complete(step: string): Promise<GuideStepResult> {
    const res = await this.account.fetch(`/api/guide/${encodeURIComponent(step)}`, { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'not yet');
    return (await res.json()) as GuideStepResult;
  }
}

/** Invites (docs/INVITES_GUIDE.md). */
export interface Referrals {
  /** your invite code (your home beach's code) */
  code: string;
  joined: number;
  settled: number;
  /** reward: an old referral's ladder gift; bucks: the bb this friend earned you */
  friends: { name: string; joinedAt: number; settled: boolean; reward: string | null; bucks: number }[];
  /** bb earned from invites, and the bonus each side gets */
  earned: number;
  bonus: number;
  cap: number;
}

export class ReferralApi {
  constructor(private readonly account: Account) {}

  /** Who an invite is from (works signed out). null: no beach has that code. */
  async lookup(code: string): Promise<{ name: string; welcomeBucks: number } | null> {
    const res = await this.account.fetch(`/api/invites/${encodeURIComponent(code)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await errorOf(res, 'could not look up that invite');
    return res.json();
  }

  /** A new player claims the invite they came through: bb for them and the inviter. */
  async claim(code: string): Promise<{ inviter: { name: string; code: string }; bucks: number }> {
    const res = await this.account.fetch('/api/referrals/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) throw await errorOf(res, 'could not use that invite');
    return res.json();
  }

  async status(): Promise<Referrals> {
    const res = await this.account.fetch('/api/referrals');
    if (!res.ok) throw await errorOf(res, 'could not load your invites');
    return res.json();
  }
}

// ------------------------------------------------------------------ visitors and the inbox
// docs/INBOX_NOTIFICATIONS.md

export type InboxKind = 'visit' | 'gift' | 'neighbor_request' | 'neighbor_linked' | 'star' | 'rating' | 'invite_joined' | 'invite_settled' | 'system' | 'copied' | 'tide' | 'pet_fed';

export interface InboxEntry {
  id: number;
  kind: InboxKind;
  /** null: the sender deleted their account */
  from: { name: string; code: string | null } | null;
  beach: { code: string; name: string | null } | null;
  item: string | null;
  shells: number | null;
  note: { id: number; text?: string; removed?: boolean } | null;
  /** batched rows (stars, ratings): how many that day */
  count: number;
  rating?: { count: number; average: number | null };
  /** tide rows: what the sea did that day, and the "Before the tide" checkpoint; pet_fed rows: the pet's name */
  payload: { code?: string; side?: Side; beach?: string; tides?: number; lost?: number; brought?: number; checkpoint?: string | null; pet?: string };
  at: number;
  read: boolean;
}

/** What the visitor card needs for a beach. */
export interface VisitCard {
  count: number;
  /** null until the beach has a few ratings */
  average: number | null;
  mine: number | null;
  yours: boolean;
  quickNotes: string[];
  /** false: quick notes only (a brand-new account) */
  freeText: boolean;
}

export class InboxApi {
  constructor(private readonly account: Account) {}

  async list(before?: number): Promise<InboxSummary & { entries: InboxEntry[] }> {
    const res = await this.account.fetch(`/api/inbox${before ? `?before=${before}` : ''}`);
    if (!res.ok) throw await errorOf(res, 'could not load your inbox');
    return res.json();
  }

  async read(upTo: number): Promise<InboxSummary> {
    const res = await this.account.fetch('/api/inbox/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upTo }),
    });
    if (!res.ok) throw await errorOf(res, 'could not update your inbox');
    return res.json();
  }

  async report(noteId: number, reason = ''): Promise<void> {
    const res = await this.account.fetch(`/api/notes/${noteId}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) throw await errorOf(res, 'could not report that');
  }

  async blocks(): Promise<{ name: string; code: string | null }[]> {
    const res = await this.account.fetch('/api/blocks');
    if (!res.ok) throw await errorOf(res, 'could not load who you blocked');
    return ((await res.json()) as { blocked: { name: string; code: string | null }[] }).blocked;
  }

  async block(code: string, on: boolean): Promise<void> {
    const res = await this.account.fetch(`/api/blocks/${encodeURIComponent(code)}`, { method: on ? 'PUT' : 'DELETE' });
    if (!res.ok) throw await errorOf(res, on ? 'could not block them' : 'could not unblock them');
  }

  /** Accept a neighbor request from the inbox (on the beach it was for). */
  async accept(code: string, beach?: string): Promise<void> {
    const res = await this.account.fetch(`/api/neighbors/requests/${encodeURIComponent(code)}/accept${beach ? `?beach=${encodeURIComponent(beach)}` : ''}`, { method: 'POST' });
    if (!res.ok) throw await errorOf(res, 'could not accept');
  }

  async decline(code: string, beach?: string): Promise<void> {
    const res = await this.account.fetch(`/api/neighbors/requests/${encodeURIComponent(code)}${beach ? `?beach=${encodeURIComponent(beach)}` : ''}`, { method: 'DELETE' });
    if (!res.ok) throw await errorOf(res, 'could not decline');
  }

  async card(code: string): Promise<VisitCard> {
    const res = await this.account.fetch(`/api/beaches/${encodeURIComponent(code)}/rating`);
    if (!res.ok) throw await errorOf(res, 'could not load that beach');
    return res.json();
  }

  /** Leave something on someone's beach: any of a rating, a note, a gift. */
  async leave(code: string, what: { shells?: number; note?: string; quick?: boolean; item?: string }): Promise<{ rating: { count: number; average: number | null } }> {
    const res = await this.account.fetch(`/api/beaches/${encodeURIComponent(code)}/visit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(what),
    });
    if (!res.ok) throw await errorOf(res, 'that didn’t go through');
    return res.json();
  }
}

/** Digging finds: the server banks the metres a good dig dug and grants a find per threshold. */
export interface DigFindResult {
  found: boolean;
  item?: string;
  rarity?: string;
  findsToday?: number;
  /** metres banked towards the next find, after this stroke */
  meterM?: number;
  /** metres dug per find */
  meterPerFindM?: number;
}

export class DigFindApi {
  constructor(private readonly account: Account) {}

  /** false while signed out: a dig then never asks the server */
  get signedIn(): boolean {
    return !!this.account.user;
  }

  /** What you've dug up so far, newest first (the "found" collection). */
  async list(): Promise<{
    finds: { item: string; rarity: string; at: number }[];
    /** per-item totals, all time (no cap) */
    counts: { item: string; count: number }[];
    /** what this week's set can bury — the finds you haven't made yet */
    diggable: string[];
  }> {
    const res = await this.account.fetch('/api/dig-finds');
    if (!res.ok) throw await errorOf(res, 'could not load your finds');
    return (await res.json()) as {
      finds: { item: string; rarity: string; at: number }[];
      counts: { item: string; count: number }[];
      diggable: string[];
    };
  }

  /** One finished dig stroke: the server banks its dug metres and says whether the meter covered a find. */
  async find(pathM: number, durationMs: number, beachId?: string | null): Promise<DigFindResult> {
    const res = await this.account.fetch('/api/dig-finds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.account.editHeaders(), ...this.account.leaseHeaders() },
      body: JSON.stringify({ pathM, durationMs, ...(beachId ? { beachId } : {}) }),
    });
    if (!res.ok) throw await errorOf(res, 'nothing buried here');
    return (await res.json()) as DigFindResult;
  }
}

// ------------------------------------------------------------------ Google

interface GoogleId {
  accounts: {
    id: {
      initialize(o: Record<string, unknown>): void;
      renderButton(el: HTMLElement, o: Record<string, unknown>): void;
    };
  };
}

let gisLoading: Promise<GoogleId> | null = null;
function loadGis(): Promise<GoogleId> {
  if (!gisLoading) {
    gisLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve((window as unknown as { google: GoogleId }).google);
      s.onerror = () => reject(new Error('could not reach Google'));
      document.head.appendChild(s);
    });
  }
  return gisLoading;
}

/** Can this build/platform offer Google sign-in? (Google blocks it inside app WebViews; Steam uses Steamworks.) */
export function googleSignInAvailable(): boolean {
  return ACCOUNTS_ENABLED && !!GOOGLE_CLIENT_ID && !isPackagedApp();
}

/** Render Google's own sign-in button into `el`; calls back with an ID token. */
export async function renderGoogleButton(el: HTMLElement, onCredential: (credential: string) => void): Promise<void> {
  const google = await loadGis();
  google.accounts.id.initialize({
    client_id: GOOGLE_CLIENT_ID,
    callback: (r: { credential: string }) => onCredential(r.credential),
    ux_mode: 'popup',
    use_fedcm_for_button: true,
  });
  google.accounts.id.renderButton(el, { theme: 'outline', size: 'large', shape: 'pill', text: 'signin_with', width: 260 });
}

interface AppleIdResponse {
  authorization?: {
    code?: string;
    id_token?: string;
    state?: string;
  };
  user?: {
    email?: string;
    name?: { firstName?: string; lastName?: string };
  };
}

interface AppleIdSdk {
  auth: {
    init(cfg: {
      clientId: string;
      scope: string;
      redirectURI: string;
      state: string;
      usePopup: boolean;
    }): void;
    signIn(): Promise<AppleIdResponse>;
  };
}

export interface WebAppleIdentity {
  idToken: string;
  name: string;
  authorizationCode?: string;
  redirectUri: string;
}

let appleJsLoading: Promise<AppleIdSdk> | null = null;

function loadAppleJs(): Promise<AppleIdSdk> {
  const existing = (window as unknown as { AppleID?: AppleIdSdk }).AppleID;
  if (existing?.auth) return Promise.resolve(existing);
  if (!appleJsLoading) {
    appleJsLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js';
      s.async = true;
      s.onload = () => {
        const sdk = (window as unknown as { AppleID?: AppleIdSdk }).AppleID;
        if (sdk?.auth) resolve(sdk);
        else reject(new Error('Apple sign-in did not initialize'));
      };
      s.onerror = () => reject(new Error('could not reach Apple'));
      document.head.appendChild(s);
    });
    appleJsLoading.catch(() => (appleJsLoading = null));
  }
  return appleJsLoading;
}

/** Can this build/platform offer Sign in with Apple on the web? (Needs a Services ID in VITE_APPLE_CLIENT_ID; iOS uses native AuthenticationServices.) */
export function appleSignInAvailable(): boolean {
  return ACCOUNTS_ENABLED && !!APPLE_CLIENT_ID && !isPackagedApp();
}

const isApplePopupCancelled = (e: unknown): boolean => {
  const err = typeof e === 'object' && e !== null && 'error' in e ? String((e as { error?: unknown }).error ?? '') : String((e as Error)?.message ?? e);
  return /popup_closed_by_user|user_cancelled_authorize|cancel/i.test(err);
};

/** Run Apple's popup sign-in flow on the web; throws SignInCancelled if the user closes the popup. */
export async function webAppleSignIn(clientId = APPLE_CLIENT_ID): Promise<WebAppleIdentity> {
  if (!clientId) throw new Error('Apple sign-in is not configured');
  const apple = await loadAppleJs();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const state = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const redirectUri = `${window.location.origin}/`;
  apple.auth.init({
    clientId,
    scope: 'name email',
    redirectURI: redirectUri,
    state,
    usePopup: true,
  });
  let res: AppleIdResponse;
  try {
    res = await apple.auth.signIn();
  } catch (e) {
    if (isApplePopupCancelled(e)) throw new SignInCancelled();
    const detail = typeof e === 'object' && e !== null && 'error' in e ? String((e as { error?: unknown }).error ?? '') : '';
    throw new Error(detail ? `Apple sign-in failed: ${detail}` : (e as Error)?.message || 'Apple sign-in failed');
  }
  const idToken = res.authorization?.id_token ?? '';
  if (!idToken) throw new Error('Apple did not return an ID token');
  const authorizationCode = res.authorization?.code || undefined;
  const name = res.user?.name?.firstName ?? '';
  return {
    idToken,
    name,
    ...(authorizationCode ? { authorizationCode } : {}),
    redirectUri,
  };
}

export interface PetDto {
  beachId: string;
  species: PetSpecies;
  name: string;
  variant: number;
  /** Pet Builder look (docs/PET_BUILDER.md); null = Classic preset */
  appearance: import('../world/petAppearance').PetAppearance | null;
  source: 'befriended' | 'shop';
  lastFedAt: number;
  fedCount: number;
  mood: 'happy' | 'peckish' | 'hungry' | 'sleepy';
  /** its spot on the beach (null: the default) */
  home?: { x: number; z: number } | null;
}

/** A pet put away in your bag (docs/PETS.md). */
export interface BagPetDto {
  id: number;
  species: PetSpecies;
  name: string;
  variant: number;
  /** Pet Builder look (docs/PET_BUILDER.md); null = Classic preset */
  appearance: import('../world/petAppearance').PetAppearance | null;
  source: 'befriended' | 'shop';
  fedCount: number;
}

export interface BondDto {
  species: string;
  feedCount: number;
  threshold: number;
  ready: boolean;
}

export interface PetFeederDto {
  name: string;
  at: number;
}

/** Animal food & resident pet API (POST /api/animals/feed, /api/pet*, /api/beaches/:code/pet*). */
export class AnimalsApi {
  constructor(private readonly account: Account) {}

  get signedIn(): boolean {
    return this.account.user !== null;
  }

  async feed(beachId?: string, species?: PetSpecies): Promise<{ ok: boolean; remaining: number; pet?: PetDto | null; bond?: BondDto }> {
    const res = await this.account.fetch('/api/animals/feed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(beachId ? { beachId } : {}), ...(species ? { species } : {}) }),
    });
    if (!res.ok) throw await errorOf(res, 'no beach snacks left');
    return (await res.json()) as { ok: boolean; remaining: number; pet?: PetDto | null; bond?: BondDto };
  }

  /** Pick the snack that's out on your beach back up: it goes back in the bag. */
  async returnSnack(beachId?: string): Promise<{ ok: boolean; remaining: number; pet: PetDto | null; bond: BondDto }> {
    const res = await this.account.fetch('/api/animals/feed/return', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(beachId ? { beachId } : {}),
    });
    if (!res.ok) throw await errorOf(res, 'no snack to pick up');
    return (await res.json()) as { ok: boolean; remaining: number; pet: PetDto | null; bond: BondDto };
  }

  async getPet(beachId?: string): Promise<{ pet: PetDto | null; bond: BondDto; recentFeeders: PetFeederDto[] }> {
    const q = beachId ? `?beach=${encodeURIComponent(beachId)}` : '';
    const res = await this.account.fetch(`/api/pet${q}`);
    if (!res.ok) throw await errorOf(res, 'could not load pet');
    return (await res.json()) as { pet: PetDto | null; bond: BondDto; recentFeeders: PetFeederDto[] };
  }

  async getBeachPet(code: string): Promise<{ pet: PetDto | null; recentFeeders: PetFeederDto[]; canFreeFeed?: boolean }> {
    const res = await this.account.fetch(`/api/beaches/${encodeURIComponent(code)}/pet`);
    if (!res.ok) throw await errorOf(res, 'could not load beach pet');
    return (await res.json()) as { pet: PetDto | null; recentFeeders: PetFeederDto[]; canFreeFeed?: boolean };
  }

  async feedVisitorPet(
    code: string,
    useFood = false,
  ): Promise<{ pet: PetDto; usedFood: boolean; remaining?: number; freeUsedToday: boolean }> {
    const res = await this.account.fetch(`/api/beaches/${encodeURIComponent(code)}/pet/feed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(useFood ? { useFood: true } : {}),
    });
    if (!res.ok) throw await errorOf(res, 'could not feed pet');
    return (await res.json()) as { pet: PetDto; usedFood: boolean; remaining?: number; freeUsedToday: boolean };
  }

  async adoptPet(opts: {
    mode: 'befriend' | 'shop';
    name?: string;
    beachId?: string;
    species?: PetSpecies;
    home?: { x: number; z: number };
    appearance?: import('../world/petAppearance').PetAppearance | null;
  }): Promise<PetDto> {
    const res = await this.account.fetch('/api/pet/adopt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
    if (!res.ok) throw await errorOf(res, 'could not adopt pet');
    const data = (await res.json()) as { pet: PetDto };
    return data.pet;
  }

  /** Your pets in the bag. */
  async bagPets(): Promise<BagPetDto[]> {
    const res = await this.account.fetch('/api/pet/bag');
    if (!res.ok) throw await errorOf(res, 'could not load your pets');
    return ((await res.json()) as { pets: BagPetDto[] }).pets;
  }

  /** Put the beach's pet in your bag. */
  async stowPet(beachId: string): Promise<{ pet: BagPetDto; bag: BagPetDto[] }> {
    const res = await this.account.fetch('/api/pet/stow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ beachId }),
    });
    if (!res.ok) throw await errorOf(res, 'could not put the pet away');
    return (await res.json()) as { pet: BagPetDto; bag: BagPetDto[] };
  }

  /** Put a pet from your bag on one of your beaches, at a spot. */
  async placePet(petId: number, beachId: string, home?: { x: number; z: number }): Promise<PetDto> {
    const res = await this.account.fetch('/api/pet/place', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ petId, beachId, ...(home ? { home } : {}) }),
    });
    if (!res.ok) throw await errorOf(res, 'could not place the pet');
    return ((await res.json()) as { pet: PetDto }).pet;
  }

  /** Move the pet to a new spot on its beach. */
  async movePet(beachId: string, home: { x: number; z: number }): Promise<PetDto> {
    const res = await this.account.fetch('/api/pet', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ beachId, home }),
    });
    if (!res.ok) throw await errorOf(res, 'could not move the pet');
    return ((await res.json()) as { pet: PetDto }).pet;
  }

  async renamePet(name: string, beachId?: string): Promise<PetDto> {
    const res = await this.account.fetch('/api/pet', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ...(beachId ? { beachId } : {}) }),
    });
    if (!res.ok) throw await errorOf(res, 'could not rename pet');
    const data = (await res.json()) as { pet: PetDto };
    return data.pet;
  }

  /** Rename a pet in the bag (Pet Builder name field). */
  async renameBagPet(petId: number, name: string): Promise<BagPetDto> {
    const res = await this.account.fetch('/api/pet', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ petId, name }),
    });
    if (!res.ok) throw await errorOf(res, 'could not rename pet');
    const data = (await res.json()) as { pet: BagPetDto };
    return data.pet;
  }

  /** Customise a pet's look (Pet Builder, docs/PET_BUILDER.md). Pass a beachId for the placed pet, or a petId for a pet in the bag. */
  async updatePetAppearance(
    appearance: import('../world/petAppearance').PetAppearance,
    opts: { beachId?: string; petId?: number } = {},
  ): Promise<PetDto | BagPetDto> {
    const res = await this.account.fetch('/api/pet/appearance', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appearance, ...opts }),
    });
    if (!res.ok) throw await errorOf(res, 'could not customise pet');
    const data = (await res.json()) as { pet: PetDto | BagPetDto };
    return data.pet;
  }
}

