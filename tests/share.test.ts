import { describe, expect, it } from 'vitest';
import { SHORE_URL, appLinkCodes, beachShareText, copyRequested, inviteCodeFromUrl, inviteText, inviteUrl, shareUrl, shoreBeachUrl, visitCodeFromUrl, withoutInviteParam, withoutVisitParam } from '../src/net/share';

describe('share links', () => {
  it('builds a link with the beach code on any host and path', () => {
    expect(shareUrl('https://beech.markjen.com', '/', 'K7F2QX')).toBe('https://beech.markjen.com/?visit=K7F2QX');
    expect(shareUrl('https://markjen.com', '/beech/', 'K7F2QX')).toBe('https://markjen.com/beech/?visit=K7F2QX');
    expect(shareUrl('https://markjen.com', '/beech', 'K7F2QX')).toBe('https://markjen.com/beech/?visit=K7F2QX');
  });

  it('reads the ?visit= code, forgiving about case, spaces and dashes', () => {
    expect(visitCodeFromUrl('?visit=K7F2QX')).toBe('K7F2QX');
    expect(visitCodeFromUrl('?visit=k7f-2qx')).toBe('K7F2QX');
    expect(visitCodeFromUrl('?visit=K7F 2QX&seed=1')).toBe('K7F2QX');
    expect(visitCodeFromUrl('?seed=1')).toBeNull();
    expect(visitCodeFromUrl('?visit=short')).toBeNull();
    expect(visitCodeFromUrl('?visit=TOOLONGCODE')).toBeNull();
    expect(visitCodeFromUrl('')).toBeNull();
  });

  it('strips the visit parameter and keeps the rest', () => {
    expect(withoutVisitParam('?visit=K7F2QX')).toBe('');
    expect(withoutVisitParam('?visit=K7F2QX&seed=1')).toBe('?seed=1');
    expect(withoutVisitParam('?seed=1')).toBe('?seed=1');
    expect(withoutVisitParam('')).toBe('');
    // beechshore.com's "Copy to my beach"
    expect(withoutVisitParam('?visit=K7F2QX&copy=1&seed=1')).toBe('?seed=1');
    expect(copyRequested('?visit=K7F2QX&copy=1')).toBe(true);
    expect(copyRequested('?visit=K7F2QX')).toBe(false);
    expect(copyRequested('?copy=1')).toBe(false);
  });

  it('builds and reads invite links', () => {
    expect(inviteUrl('https://beech.markjen.com', '/', 'K7F2QX')).toBe('https://beech.markjen.com/?invite=K7F2QX');
    expect(inviteUrl('https://markjen.com', '/beech', 'K7F2QX')).toBe('https://markjen.com/beech/?invite=K7F2QX');
    expect(inviteCodeFromUrl('?invite=k7f-2qx')).toBe('K7F2QX');
    expect(inviteCodeFromUrl('?visit=K7F2QX')).toBeNull();
    expect(inviteCodeFromUrl('?invite=nope')).toBeNull();
    expect(withoutInviteParam('?invite=K7F2QX&seed=1')).toBe('?seed=1');
    expect(withoutInviteParam('?invite=K7F2QX')).toBe('');
    expect(inviteText('Ana')).toContain('Ana invited you');
    expect(inviteText('')).toContain('welcome gift');
  });

  it('reads the codes from a link that opened the phone app', () => {
    // an invite acts as a visit too: it lands you on the inviter's beach
    expect(appLinkCodes('https://play.beech.games/?invite=K7F2QX')).toEqual({ visit: 'K7F2QX', invite: 'K7F2QX' });
    expect(appLinkCodes('https://beech.markjen.com/?invite=k7f-2qx')).toEqual({ visit: 'K7F2QX', invite: 'K7F2QX' });
    expect(appLinkCodes('https://play.beech.games/?visit=K7F2QX')).toEqual({ visit: 'K7F2QX', invite: null });
    expect(appLinkCodes('https://play.beech.games/?visit=K7F2QX&copy=1')).toEqual({ visit: 'K7F2QX', invite: null });
    // a beechshore.com/CODE share link carries its code in the path
    expect(appLinkCodes('https://beechshore.com/K7F2QX')).toEqual({ visit: 'K7F2QX', invite: null });
    expect(appLinkCodes('https://beechshore.com/k7f2qx/')).toEqual({ visit: 'K7F2QX', invite: null });
    expect(appLinkCodes('https://www.beechshore.com/K7F2QX')).toEqual({ visit: 'K7F2QX', invite: null });
  });

  it('ignores app-open URLs that carry no beach', () => {
    expect(appLinkCodes('https://play.beech.games/')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('https://play.beech.games/guide')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('https://beech.markjen.com/?visit=short')).toEqual({ visit: null, invite: null });
    // the shore's own six-letter pages are not beaches
    expect(appLinkCodes('https://beechshore.com/rising')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('https://beechshore.com/random')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('https://beechshore.com/submit')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('https://beechshore.com/top')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('https://beechshore.com/img/K7F2QX.png')).toEqual({ visit: null, invite: null });
    // a bare code on any other host is not a share link
    expect(appLinkCodes('https://play.beech.games/K7F2QX')).toEqual({ visit: null, invite: null });
    expect(appLinkCodes('not a url')).toEqual({ visit: null, invite: null });
  });
});

describe('beechshore links', () => {
  it('are short enough to text', () => {
    expect(SHORE_URL).toBe('https://beechshore.com');
    expect(shoreBeachUrl('K7F2QX')).toBe('https://beechshore.com/K7F2QX');
    expect(shoreBeachUrl('K7F2QX', 'http://localhost:8787/shore/')).toBe('http://localhost:8787/shore/K7F2QX');
  });

  it('come with a line of text', () => {
    expect(beachShareText('Ana')).toBe('Look at Ana’s beach on the shore 🏖️');
    expect(beachShareText('Ana', 'Moat Town')).toContain('“Moat Town”, Ana’s beach');
    expect(beachShareText('', undefined)).toContain('Someone’s beach');
    expect(beachShareText('Ana', undefined, true)).toBe('Come and see my beach on the shore 🏖️');
    expect(beachShareText('Ana', 'Moat Town', true)).toContain('“Moat Town”, my beach');
  });
});
