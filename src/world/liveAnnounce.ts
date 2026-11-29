// When the view settles on another beach of yours, that beach becomes the
// live one — and the player is told so (docs/MULTI_BEACH.md phase 3).
//
// The waves already follow the view (chooseLive in src/main.ts, picked each
// frame with hysteresis); this only decides when to *announce* the switch:
// once the view has rested on the new live beach for about a second. A pan
// past a beach, or a glide that hasn't landed yet, says nothing, and the
// beach the app puts you on when you sign in is the starting point, not a
// walk (call reset() there).

export interface LiveAnnounceNear {
  /** id of the beach of yours nearest the centre of the view */
  id: string;
  /** how far the view centre is from that beach's centre (m) */
  dist: number;
}

/** The view counts as settled while its centre stays within this far (m) of where the timer started. */
const SETTLE_X_M = 0.05;

export class LiveAnnouncer {
  /** the live beach already announced (null: none yet — the first one is the baseline, never announced) */
  private announcedId: string | null = null;
  /** the beach the settle timer is running for, and when the view first rested on it */
  private candidateId: string | null = null;
  private candidateSince = 0;
  /** where along the shore the view was when the timer started */
  private anchorX = 0;

  /**
   * @param announceMs how long the view must rest on the new live beach before it is announced
   * @param switchM how close to a beach's centre the view must be for it to count as being on it (BEACH_STORE.liveSwitchM)
   * @param announce called with the new live beach's id when it is time to say so; return false to hold the announcement (e.g. the name isn't loaded yet) and be asked again next frame
   */
  constructor(
    private readonly announceMs: number,
    private readonly switchM: number,
    private readonly announce: (id: string) => boolean,
  ) {}

  /**
   * The beach the app put the player on (signing in, signing out): the
   * starting point, not a walk. Pass null to forget the baseline, so the
   * next live beach becomes it.
   */
  reset(id: string | null): void {
    this.announcedId = id;
    this.candidateId = null;
  }

  /** Call once per frame. `now` is performance.now(). */
  update(now: number, liveId: string | null, near: LiveAnnounceNear | null, focusX: number): void {
    if (liveId === null || liveId === this.announcedId) {
      // nothing live, or still on the announced beach: no announcement pending
      this.candidateId = null;
      return;
    }
    if (this.announcedId === null) {
      // the first live beach is where the player starts: the baseline, not news
      this.announcedId = liveId;
      this.candidateId = null;
      return;
    }
    // the switch only counts once the view is actually on the new beach
    if (!near || near.id !== liveId || near.dist > this.switchM) {
      this.candidateId = null;
      return;
    }
    if (this.candidateId !== liveId || Math.abs(focusX - this.anchorX) > SETTLE_X_M) {
      // first sight of this beach, or the view moved on: restart the settle timer
      this.candidateId = liveId;
      this.candidateSince = now;
      this.anchorX = focusX;
      return;
    }
    if (now - this.candidateSince >= this.announceMs && this.announce(liveId)) {
      this.announcedId = liveId;
      this.candidateId = null;
    }
  }
}
