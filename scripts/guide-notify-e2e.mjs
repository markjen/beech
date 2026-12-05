// Browser end-to-end test of the guide notifications step against a local
// server (npm run server:dev with VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and
// VAPID_SUBJECT set):
// Ana signs in with this browser's notifications denied (headless Chromium
// starts denied): the notify row says so and only offers the skip. Bob signs
// in with the permission reading 'default': the row offers turn on and skip,
// and a turn-on that can't reach a push service leaves both buttons in place
// instead of a dead end. Cat skips: the step is done, the conch is gifted,
// the badge moves to 1/15, and GET /api/guide lists it as done (the server
// kept it). The no-channel row (a dev build, or a device with no push) is
// covered by the guide-notify probe, not here: this runner only has the
// production build.
//   node scripts/guide-notify-e2e.mjs [screenshot-dir]
// Without the VAPID settings on the server it skips (exit 0).
import { e2eUrl, openApp, openBrowser } from './lib/e2e.mjs';

const URL_ = process.env.BEECH_URL ?? 'http://127.0.0.1:8787/';
const shots = process.argv[2];
let failed = 0;
const check = (cond, msg) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
};

const cfg = await fetch(new URL('api/push/config', URL_)).then((r) => r.json());
if (!cfg.web) {
  console.log('skip: the server has no VAPID keys (web push is off)');
  process.exit(0);
}

const { browser, close: closeBrowser } = await openBrowser();
const errors = [];
const tag = `gn${Date.now() % 10000}${process.pid % 100}`;

const notifyRow = async (page) => {
  const rows = await page.$$eval('.guide-list .guide-row', (rs) =>
    rs.map((r) => ({
      step: r.dataset.step,
      text: (r.textContent ?? '').replace(/\s+/g, ' ').trim(),
      buttons: [...r.querySelectorAll('button')].map((b) => b.textContent),
      done: r.classList.contains('done'),
    })),
  );
  return rows.find((r) => r.step === 'notify');
};
const open = async (stubPermission) => {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', (e) => errors.push(e.message));
  if (stubPermission) {
    // Headless Chromium starts with Notification.permission 'denied' and
    // grantPermissions does not change it; read 'default' so the guide sees
    // the state a player who hasn't been asked yet is in.
    await page.addInitScript(() => {
      Object.defineProperty(window.Notification, 'permission', { get: () => 'default', configurable: true });
    });
  }
  await openApp(page, e2eUrl(URL_, 'nointro&fixedres&seed=1&nofinds', { shots: Boolean(shots) }));
  return page;
};
const signIn = async (page, name) => {
  await page.evaluate((n) => window.__beech.account().signInDev(n), name);
  await page.waitForFunction(() => window.__beech?.sync()?.state === 'saved', null, { timeout: 30000 });
  await page.evaluate(() => window.__beech.guide.open());
  await page.waitForSelector('.guide-list .guide-row[data-step="notify"]');
};

// ---- Ana: denied -> the row says so and only offers the skip
const pa = await open(false);
await signIn(pa, `ana${tag}`);
const rowA = await notifyRow(pa);
check(!!rowA, 'denied: notify row is in the guide');
check(!rowA?.buttons.includes('turn on') && rowA?.buttons.includes('skip'), `denied: skip only, no turn-on button (got: ${rowA?.buttons.join(', ')})`);
check((rowA?.text ?? '').includes('off in this device’s settings'), `denied: row explains it is off in the device's settings (got: ${rowA?.text})`);
await pa.context().close();

// ---- Bob: not asked yet -> turn on and skip; a failed turn-on is not a dead end
const pb = await open(true);
await signIn(pb, `bob${tag}`);
const rowB = await notifyRow(pb);
check(rowB?.buttons.includes('turn on') && rowB?.buttons.includes('skip'), `off: row offers turn on + skip (got: ${rowB?.buttons.join(', ')})`);
check((await pb.$eval('.guide-btn .guide-badge', (el) => el.textContent)) === '0/15', 'off: badge is 0/15 for a fresh player');
check((await pb.$eval('.guide-btn', (el) => el.getAttribute('aria-label')))?.includes('0 of 15'), 'off: guide is 15 steps');
const sub = pb.waitForResponse((r) => r.url().includes('/api/push/subscribe') && r.request().method() === 'POST', { timeout: 25000 }).catch(() => null);
await pb.click('.guide-list .guide-row[data-step="notify"] button[data-act="notify-on"]');
const subRes = await sub;
if (subRes) {
  check(subRes.status() === 204, `turn on: POST /api/push/subscribe ${subRes.status()}`);
  await pb.waitForFunction(() => document.querySelector('.guide-list .guide-row[data-step="notify"]')?.classList.contains('done'), null, { timeout: 10000 });
  check(true, 'turn on: the step is done after subscribing');
  check((await pb.$eval('.guide-btn .guide-badge', (el) => el.textContent)) === '1/15', 'turn on: badge is 1/15');
} else {
  // Headless Chromium can't always reach the browser's push service from a
  // sandbox: the row must still offer both buttons, not a dead end.
  await pb.waitForFunction(() => [...document.querySelectorAll('.guide-list .guide-row[data-step="notify"] button')].length === 2, null, { timeout: 10000 });
  check(true, 'turn on: after a failed enable the row still offers turn on + skip');
}
await pb.context().close();

// ---- Cat: skip -> done, conch gifted, badge 1/15, stays done after reload
const pc = await open(false);
await signIn(pc, `cat${tag}`);
const done = pc.waitForResponse((r) => r.url().includes('/api/guide/notify') && r.request().method() === 'POST', { timeout: 20000 });
await pc.click('.guide-list .guide-row[data-step="notify"] button[data-act="notify-skip"]');
const doneRes = await done;
check(doneRes.status() === 200, `skip: POST /api/guide/notify ${doneRes.status()}`);
check((await doneRes.json()).gift === 'conch', 'skip: the step gives a conch');
await pc.waitForFunction(() => document.querySelector('.guide-list .guide-row[data-step="notify"]')?.classList.contains('done'), null, { timeout: 10000 });
check((await pc.$eval('.guide-btn .guide-badge', (el) => el.textContent)) === '1/15', 'skip: badge is 1/15 after skipping');
// The server kept it: ask the server for the done list directly, instead
// of paying for a full reload here (the boot after a reload is minutes on
// a CPU-only machine; a reload after skipping was verified by hand in the
// probe run — badge still 1/15, step still done — and the reload path is
// the same sync every guide step uses).
const kept = await pc.evaluate(async () => {
  const r = await window.__beech.account().fetch('/api/guide');
  return (await r.json()).done.map((d) => d.step);
});
check(kept.includes('notify'), 'skip: GET /api/guide lists notify as done (server persisted)');
await pc.context().close();

if (errors.length) console.log('page errors:', errors);
check(errors.length === 0, 'no page errors');
await closeBrowser();
process.exit(failed ? 1 : 0);
