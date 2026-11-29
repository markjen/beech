import { describe, expect, it, vi } from 'vitest';

import { LiveAnnouncer } from '../src/world/liveAnnounce';

const SWITCH_M = 10;
const ANNOUNCE_MS = 1000;

function makeAnnouncer(onAnnounce: (id: string) => boolean = () => true) {
  const announce = vi.fn(onAnnounce);
  return { announcer: new LiveAnnouncer(ANNOUNCE_MS, SWITCH_M, announce), announce };
}

describe('LiveAnnouncer', () => {
  it('the first live beach is the baseline, never announced', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(2000, 'home', { id: 'home', dist: 0 }, 0);
    expect(announce).not.toHaveBeenCalled();
  });

  it('announces a new live beach only once the view has rested on it', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    // the waves move onto the second beach (centre at x = 32)
    announcer.update(100, 'second', { id: 'second', dist: 0 }, 32);
    announcer.update(100 + ANNOUNCE_MS - 1, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).not.toHaveBeenCalled();
    announcer.update(100 + ANNOUNCE_MS, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('second');
    // and only once, however long the player stays
    announcer.update(5000, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it('a moving view restarts the settle timer', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(100, 'second', { id: 'second', dist: 0 }, 32);
    // still panning across: the centre drifts on
    announcer.update(600, 'second', { id: 'second', dist: 0 }, 32.5);
    announcer.update(600 + ANNOUNCE_MS - 1, 'second', { id: 'second', dist: 0 }, 32.5);
    expect(announce).not.toHaveBeenCalled();
    announcer.update(600 + ANNOUNCE_MS, 'second', { id: 'second', dist: 0 }, 32.5);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it('panning past a beach says nothing', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(100, 'second', { id: 'second', dist: 0 }, 32);
    // the view moves on before the second is up: the next beach is in front now
    announcer.update(500, 'second', { id: 'home', dist: 20 }, 10);
    announcer.update(5000, 'second', { id: 'home', dist: 20 }, 10);
    expect(announce).not.toHaveBeenCalled();
  });

  it('a beach farther than the switch distance does not count as being on it', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    // the waves moved (the live beach is off this shore) but the view is
    // still 20 m from its centre, looking at someone else's beach
    announcer.update(100, 'second', { id: 'second', dist: 20 }, 12);
    announcer.update(5000, 'second', { id: 'second', dist: 20 }, 12);
    expect(announce).not.toHaveBeenCalled();
  });

  it('walking back announces the way back too', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(100, 'second', { id: 'second', dist: 0 }, 32);
    announcer.update(100 + ANNOUNCE_MS, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).toHaveBeenCalledWith('second');
    announcer.update(2000, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(2000 + ANNOUNCE_MS, 'home', { id: 'home', dist: 0 }, 0);
    expect(announce).toHaveBeenCalledWith('home');
    expect(announce).toHaveBeenCalledTimes(2);
  });

  it('an announcement that cannot be made yet is held, not lost', () => {
    let named = false;
    const { announcer, announce } = makeAnnouncer(() => named);
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(100, 'second', { id: 'second', dist: 0 }, 32);
    announcer.update(100 + ANNOUNCE_MS, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveReturnedWith(false);
    // the name loads: the next frame says it
    named = true;
    announcer.update(100 + ANNOUNCE_MS + 16, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce).toHaveReturnedWith(true);
  });

  it('reset() makes the new beach the starting point', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.reset('second');
    announcer.update(5000, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).not.toHaveBeenCalled();
  });

  it('no live beach clears a pending announcement', () => {
    const { announcer, announce } = makeAnnouncer();
    announcer.update(0, 'home', { id: 'home', dist: 0 }, 0);
    announcer.update(100, 'second', { id: 'second', dist: 0 }, 32);
    announcer.update(200, null, null, 32);
    announcer.update(100 + ANNOUNCE_MS, 'second', { id: 'second', dist: 0 }, 32);
    expect(announce).not.toHaveBeenCalled();
  });
});
