// End-to-end smoke test in headless Chromium.
//   node scripts/smoke.mjs                 -> builds nothing; serves dist/ via `vite preview`
//   SMOKE_URL=http://localhost:5173/ node scripts/smoke.mjs   -> test a running dev server
// Checks: app boots, frames flow, a mouse dig changes the sand, undo restores it,
// redo re-applies it, and a quick second finger cancels a touch dig.
//
// How it runs (the staging failures of Nov 29, 2026, PR #251):
// - ?norender&fast&quality=low, like the other *-e2e scripts
//   (scripts/lib/e2e.mjs): the smoke only reads game state through
//   window.__beech, never a pixel, so the SwiftShader WebGL draws are
//   pure overhead — and on a CPU-only runner they starve the page: each
//   rendered frame takes ~a second, the sim worker ticks on at 30 Hz, but
//   the picker copy the probes read is only synced inside tickFrame, so a
//   fixed 700 ms settle after a dig usually reads pre-dig sand. With
//   ?norender the frame loop runs on a 33 ms interval without drawing, and
//   the probes wait on rendered frames instead of wall-clock sleeps.
// - waits are frame/condition waits, not fixed sleeps: dt is clamped to
//   0.1 s per rendered frame, so at 2 fps a 600 ms key hold is only ~0.1 s
//   of game time. Every probe polls its own condition (30 s cap).
// - the view key V cycles chair -> iso -> reverse -> chair (the View
//   button does the same), so the smoke presses V until the chair is
//   actually showing instead of assuming one press lands there. D walks
//   the chair (E/Q turn the head); R tilts in either view.
// - a dig stroke levels once it travels half a brush radius
//   (src/sim/beachSim.ts, BRUSH.levelDrag) and only deepens again after
//   the pointer sits still for BRUSH.levelPause, so the dig drags pause
//   along the way — a fast continuous drag over flat sand changes nothing
//   by design, and a test that drags that way can never pass. The pauses
//   are frame-based (dwell, below), not wall-clock: still-time accrues in
//   game time (dt clamped to 0.1 s/frame), so at 2 fps a 300 ms pause is
//   ~0.1 s of game time and the stroke never resumes deepening.
// - a tap with the place tool armed sets another item down — it does not
//   pick the first one up (pick-up is long-press drag or the vacuum), so
//   the bag test asserts place / undo / redo on the count, not a tap pickup.
// - gotos use domcontentloaded, not load: load waits for the Google sign-in
//   script and every subresource, which times out on a slow/cold deploy.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = await import('playwright'));
}

let server;
let url = process.env.SMOKE_URL;
if (!url) {
  server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--port', '4173', '--strictPort'], { stdio: 'pipe' });
  url = 'http://localhost:4173/';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('preview server did not start')), 20000);
    server.stdout.on('data', (d) => {
      if (String(d).includes('4173')) {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

const fail = (msg) => {
  console.error('SMOKE FAIL:', msg);
  process.exitCode = 1;
};

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errors = [];
  // Stacks, parallel to `errors`: a page error's message alone (e.g. a
  // minified "Cannot read properties of undefined (reading 'P')") names no
  // call site, so keep the stack to print when the smoke fails.
  const errorStacks = [];
  page.on('pageerror', (e) => { errors.push(e.message); errorStacks.push(e.stack || e.message); });
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); errorStacks.push(m.text()); } });
  // A renderer that gives up under sustained load takes the game with it
  // (the tab shows "Aw, snap" and window.__beech is gone) without a
  // pageerror — record the crash so the failure names it.
  page.on('crash', () => { errors.push('page crashed'); errorStacks.push('page crashed'); });
  // Failed subresource responses, so the final page-error check can tell a
  // known-benign Google Sign-In 403 from a real one (see the GSI note at
  // the final check below).
  const failedResponses = [];
  page.on('response', (r) => {
    if (r.status() >= 400) failedResponses.push({ url: r.url(), status: r.status() });
  });
  // waitForFunction defaults to polling on requestAnimationFrame, which
  // stalls when the app's frame loop is slow (scripts/lib/e2e.mjs): poll
  // on an interval instead, unless the caller asked for a mode.
  const origWaitForFunction = page.waitForFunction.bind(page);
  page.waitForFunction = (fn, arg, options) => origWaitForFunction(fn, arg, { polling: 100, ...(options ?? {}) });

  // Poll a live-game condition until it holds (30 s cap). The check runs
  // in Node so it can read probe values; describe() is called only on
  // failure, so the message carries the latest numbers.
  const waitFor = async (check, describe, timeout = 30000) => {
    const start = Date.now();
    for (;;) {
      if (await check()) return true;
      if (Date.now() - start >= timeout) {
        fail(typeof describe === 'function' ? await describe() : describe);
        return false;
      }
      await page.waitForTimeout(100);
    }
  };

  // Wait until the render loop has run n more frames. The picker copy the
  // probes read is synced inside tickFrame, so this — not a wall-clock
  // sleep — is what proves the sim's latest work is visible. Falls back
  // to the old 700 ms sleep on a build without the hook (stale deploy).
  const settle = async (n = 2) => {
    const r0 = await page.evaluate(() => window.__beech.renderedFrames?.() ?? -1);
    if (r0 < 0) {
      await page.waitForTimeout(700);
      return;
    }
    await page.waitForFunction(([base, count]) => window.__beech.renderedFrames() >= base + count, [r0, n], { timeout: 30000 });
  };

  // Pause with the pointer still, long enough for a levelling stroke to
  // resume deepening (BRUSH.levelPause, 0.2 s of *game* time): st.still
  // accumulates dt, clamped to 0.1 s per rendered frame, so a wall-clock
  // pause is meaningless at low fps — at 2 fps a 300 ms pause is ~0.1 s
  // of game time and the stroke never resumes (Dec 1, 2026, staging runs
  // on PR #289's head: the chair dig added nothing twice, then passed on
  // the third attempt). Wait for both 300 ms of wall clock and 4 rendered
  // frames, so the dwell is >= 0.2 s of game time at any frame rate
  // (4 frames x 0.1 s at low fps; 300 ms at high fps, where dt tracks
  // wall clock).
  const dwell = async () => {
    const r0 = await page.evaluate(() => window.__beech.renderedFrames?.() ?? -1);
    if (r0 < 0) {
      // Fallback, unreachable in practice (main.ts always exposes
      // renderedFrames): 1200 ms is >= 0.2 s of game time at ~2 fps.
      await page.waitForTimeout(1200);
      return;
    }
    await Promise.all([
      page.waitForTimeout(300),
      page.waitForFunction(([base, count]) => window.__beech.renderedFrames() >= base + count, [r0, 4], { timeout: 30000 }),
    ]);
  };

  // Hold a key until a live-game condition holds (or the 30 s cap), then
  // release it. A fixed hold is meaningless when dt is clamped: at 2 fps
  // a 600 ms hold is ~0.1 s of game time.
  const holdUntil = async (key, check, describe, timeout = 30000) => {
    await page.keyboard.down(key);
    try {
      return await waitFor(check, describe, timeout);
    } finally {
      await page.keyboard.up(key);
    }
  };

  await page.goto(url + '?seed=1&smoke=1&norender&fast&quality=low', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('body[data-ready="1"]', { timeout: 60000 });
  // dismiss the start screen if present
  await page.mouse.click(5, 5);
  await page.waitForTimeout(800);

  const audioOk = await page.evaluate(() => window.__beech.audio.started);
  if (!audioOk) fail('audio did not start after the first click');
  else console.log('audio started');
  const frames = await page.evaluate(() => window.__beech.frames());
  if (frames < 5) fail(`only ${frames} sim frames arrived`);

  // total |sand - rest| over the dry backshore (waves never reach it, so only
  // the player's strokes change it)
  const diff = () =>
    page.evaluate(() => {
      const b = window.__beech;
      const s = b.picker.sand;
      const r = b.rest;
      let d = 0;
      for (let k = 0; k < s.length; k++) if (r[k] > 0.5) d += Math.abs(s[k] - r[k]);
      return d;
    });

  // the look tool is the default: a drag moves the view and leaves the sand alone
  {
    const d0 = await diff();
    // the pan moves the camera target in x AND z (src/input/cameraController.ts,
    // panScreen): restoring only x leaves z shifted ~7 m seaward, after which
    // the dig/bulldozer drag starts below all miss the sand (pickAt null, no
    // stroke ever begins) and every later probe fails with Δ exactly 0.
    // Save the whole target and put it back.
    const target0 = await page.evaluate(() => { const t = window.__beech.cam.camera.target; return { x: t.x, z: t.z }; });
    const t0 = target0.x;
    await page.mouse.move(400, 450);
    await page.mouse.down();
    for (let i = 0; i < 10; i++) await page.mouse.move(400 + i * 15, 450);
    await page.mouse.up();
    await settle();
    const d1 = await diff();
    const t1 = await page.evaluate(() => window.__beech.cam.camera.target.x);
    if (Math.abs(d1 - d0) > 0.05 || Math.abs(t1 - t0) < 0.3) fail(`look tool: sand Δ ${(d1 - d0).toFixed(3)}, view moved ${(t1 - t0).toFixed(2)}`);
    else console.log(`look tool ok (view moved ${(t1 - t0).toFixed(2)} m, sand untouched)`);
    await page.evaluate(([x, z]) => { const c = window.__beech.cam; c.camera.target.x = x; c.camera.target.z = z; c.stopGlide(); }, [target0.x, target0.z]);
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.__beech.setRail(true));
    await page.click('[data-act="dirt"]');
  }

  // touch: one finger down, a second finger 60 ms later -> the dig is cancelled
  const beforeTouch = await diff();
  const strokesBefore = await page.evaluate(() => window.__beech.info().undoCount);
  await page.evaluate(async () => {
    const c = document.getElementById('scene');
    const ev = (type, id, x, y) =>
      c.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: id === 11, button: 0, buttons: 1 }));
    // (both downs back to back: headless rendering makes timers too slow to
    // reliably land inside the cancel window)
    ev('pointerdown', 11, 300, 480);
    ev('pointermove', 11, 304, 482);
    ev('pointerdown', 12, 700, 420);
    await new Promise((r) => setTimeout(r, 50));
    ev('pointermove', 12, 720, 430);
    ev('pointerup', 12, 720, 430);
    ev('pointerup', 11, 300, 480);
  });
  await settle();
  const afterTouch = await diff();
  const strokesAfter = await page.evaluate(() => window.__beech.info().undoCount);
  if (Math.abs(afterTouch - beforeTouch) > 0.05 || strokesAfter !== strokesBefore)
    fail(`second finger did not cancel the dig (Δ ${(afterTouch - beforeTouch).toFixed(3)}, strokes ${strokesBefore}->${strokesAfter})`);
  else console.log('second-finger cancel ok');

  // touch: a single finger tap-and-drag digs. A dig stroke levels once it
  // travels half a brush radius (src/sim/beachSim.ts, BRUSH.levelDrag):
  // dragging only paints the path level with the hold point, and the
  // target only moves down again after the pointer sits still for
  // BRUSH.levelPause (0.2 s) — so a fast continuous drag over flat sand
  // changes nothing by design. Pause along the way to deepen the trench.
  await page.evaluate(async () => {
    const c = document.getElementById('scene');
    const ev = (type, x, y) =>
      c.dispatchEvent(new PointerEvent(type, { pointerId: 21, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: true, button: 0, buttons: 1 }));
    ev('pointerdown', 250, 520);
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 40));
      ev('pointermove', 250 + i * 8, 520);
      if (i % 3 === 2) await new Promise((r) => setTimeout(r, 300));
    }
    ev('pointerup', 330, 520);
  });
  await settle();
  let touchDug = await diff();
  const touchOk = await waitFor(async () => { touchDug = await diff(); return touchDug > afterTouch + 0.3; }, () => `one-finger touch did not dig (Δ ${(touchDug - afterTouch).toFixed(3)})`);
  if (touchOk) console.log('touch dig ok');
  await page.keyboard.press('Control+z');
  // same relative bar as the mouse-dig undo below: undo restores ~97% of a
  // stroke but leaves a small stable residual (~1.6 dry here, no idle drift),
  // so an absolute 0.3 bar can never pass.
  await waitFor(async () => (await diff()) < afterTouch + (touchDug - afterTouch) * 0.15, async () => `touch dig undo did not restore (after undo ${(await diff()).toFixed(2)}, expected near ${afterTouch.toFixed(2)})`);

  const base = await diff();
  await page.mouse.move(300, 560);
  await page.mouse.down();
  // pause along the drag: a continuous drag only levels (see the touch
  // dig above), so the trench deepens while the pointer sits still.
  for (let i = 0; i < 20; i++) {
    await page.mouse.move(300 + i * 6, 560 + i * 2);
    await page.waitForTimeout(30);
    if (i % 5 === 4) await dwell();
  }
  await page.mouse.up();
  await settle();
  let dug = await diff();
  if (await waitFor(async () => { dug = await diff(); return dug > base + 0.5; }, () => `dig did not change the sand (base ${base.toFixed(2)}, after ${dug.toFixed(2)})`))
    console.log(`dig ok (Σ|Δ| ${base.toFixed(2)} -> ${dug.toFixed(2)})`);

  await page.keyboard.press('Control+z');
  await settle();
  let undone = await diff();
  if (await waitFor(async () => { undone = await diff(); return undone < base + (dug - base) * 0.15; }, () => `undo did not restore (after undo ${undone.toFixed(2)})`))
    console.log(`undo ok (${undone.toFixed(2)})`);

  await page.keyboard.press('Control+Shift+z');
  await settle();
  let redone = await diff();
  if (await waitFor(async () => { redone = await diff(); return redone > base + (dug - base) * 0.7; }, () => `redo did not re-apply (${redone.toFixed(2)})`))
    console.log(`redo ok (${redone.toFixed(2)})`);

  // build tool raises sand (sum of positive changes goes up)
  const raised = () =>
    page.evaluate(() => {
      const b = window.__beech;
      let d = 0;
      for (let k = 0; k < b.rest.length; k++) if (b.rest[k] > 0.5) d += Math.max(0, b.picker.sand[k] - b.rest[k]);
      return d;
    });
  const r0 = await raised();
  await page.keyboard.press('3');
  const hitOk = await page.evaluate(() => {
    const b = window.__beech;
    return !!b.picker.pick(b.cam.ray(330, 470));
  });
  if (!hitOk) fail('build test point is not on the sand');
  await page.mouse.move(330, 470);
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  await page.keyboard.press('2');
  await settle();
  let r1 = await raised();
  if (await waitFor(async () => { r1 = await raised(); return r1 > r0 + 0.3; }, () => `build tool did not raise sand (${r0.toFixed(2)} -> ${r1.toFixed(2)})`))
    console.log(`build tool ok (${r0.toFixed(2)} -> ${r1.toFixed(2)})`);

  // bulldozer (key 5): drag over the strokes above and the sand goes back to the untouched beach
  {
    const before = await diff();
    await page.keyboard.press('5');
    for (const y of [470, 520, 560]) {
      await page.mouse.move(220, y);
      await page.mouse.down();
      for (let i = 0; i < 24; i++) {
        await page.mouse.move(220 + i * 14, y);
        await page.waitForTimeout(30);
      }
      await page.mouse.up();
    }
    await page.keyboard.press('2');
    await settle();
    let after = await diff();
    if (await waitFor(async () => { after = await diff(); return after < before * 0.6; }, () => `bulldozer did not flatten (${before.toFixed(2)} -> ${after.toFixed(2)})`))
      console.log(`bulldozer ok (${before.toFixed(2)} -> ${after.toFixed(2)})`);
  }

  // chair view (V cycles chair -> iso -> reverse -> chair, so press until
  // the chair is actually showing): sitting on the sand you can still dig
  // in front of you
  const toChair = async () => {
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('v');
      await page.waitForFunction(() => !window.__beech.cam.animating, null, { timeout: 30000 });
      if ((await page.evaluate(() => window.__beech.cam.mode)) === 'chair') return true;
    }
    return false;
  };
  if (!(await toChair())) {
    const mode = await page.evaluate(() => `${window.__beech.cam.mode} (reversed ${window.__beech.cam.reversed})`);
    fail(`V did not switch to the chair view (mode ${mode})`);
  }
  const c0 = await diff();
  // dig at y=560, not 620: the chair's walk buttons sit centred at the
  // bottom of the screen (src/ui/hud.css, .hud-walk) and cover y≈590-684,
  // so a drag starting at (500,620) presses the walk "up" button and the
  // canvas never sees a pointerdown — no stroke is ever recorded. y=560 is
  // on the canvas (elementFromPoint) and still on dry sand (rest 0.55).
  await page.mouse.move(500, 560);
  await page.mouse.down();
  for (let i = 0; i < 12; i++) {
    await page.mouse.move(470 + i * 6, 560);
    await page.waitForTimeout(40);
    if (i % 4 === 3) await dwell();
  }
  await page.mouse.up();
  await settle();
  let c1 = await diff();
  if (await waitFor(async () => { c1 = await diff(); return c1 > c0 + 0.2; }, () => `digging in the chair view did nothing (${c0.toFixed(2)} -> ${c1.toFixed(2)})`))
    console.log(`chair view dig ok (${c0.toFixed(2)} -> ${c1.toFixed(2)})`);
  // walk the chair along the beach (D held: to your right, world -X)
  const sx0 = await page.evaluate(() => window.__beech.cam.seatX);
  let sx1 = sx0;
  if (await holdUntil('d', async () => { sx1 = await page.evaluate(() => window.__beech.cam.seatX); return sx1 < sx0 - 0.5; }, () => `D did not walk the chair (${sx0.toFixed(2)} -> ${sx1.toFixed(2)})`))
    console.log(`chair walk ok (${sx0.toFixed(2)} -> ${sx1.toFixed(2)})`);
  // back to the diorama (one V from the chair), then tilt it
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('v');
    await page.waitForFunction(() => !window.__beech.cam.animating, null, { timeout: 30000 });
    if ((await page.evaluate(() => window.__beech.cam.mode)) !== 'chair') break;
  }
  if ((await page.evaluate(() => window.__beech.cam.mode)) === 'chair') fail('V did not leave the chair view');

  // tilt (R held) lowers the diorama toward the horizon
  const e0 = await page.evaluate(() => window.__beech.cam.elevationDeg);
  let e1 = e0;
  if (await holdUntil('r', async () => { e1 = await page.evaluate(() => window.__beech.cam.elevationDeg); return e1 < e0 - 3; }, () => `R did not tilt the view (${e0.toFixed(1)} -> ${e1.toFixed(1)})`))
    console.log(`tilt ok (${e0.toFixed(1)}° -> ${e1.toFixed(1)}°)`);

  // the bag: pick a rock, tap the sand to set it down; undo takes it back,
  // redo puts it down again. (A tap with the place tool armed sets another
  // item down — it does not pick the first one up; pick-up is long-press
  // drag or the vacuum.)
  {
    const count = () => page.evaluate(() => window.__beech.info().objects.length);
    const n0 = await count();
    await page.evaluate(() => window.__beech.setRail(true));
    await page.click('button[data-tool="place"]');
    await page.click('.inv-item.rarity-common >> nth=0');
    await page.mouse.click(420, 430);
    let n1 = await count();
    if (await waitFor(async () => { n1 = await count(); return n1 === n0 + 1; }, () => `placing a rock: ${n0} -> ${n1} (expected ${n0 + 1})`, 10000))
      console.log(`place rock ok (${n0} -> ${n1})`);
    await page.keyboard.press('Control+z');
    let n2 = await count();
    if (await waitFor(async () => { n2 = await count(); return n2 === n0; }, () => `undo did not take the rock back: ${n1} -> ${n2} (expected ${n0})`, 10000))
      console.log(`undo rock ok (${n1} -> ${n2})`);
    await page.keyboard.press('Control+Shift+z');
    let n3 = await count();
    if (await waitFor(async () => { n3 = await count(); return n3 === n0 + 1; }, () => `redo did not put the rock back: ${n2} -> ${n3} (expected ${n0 + 1})`, 10000))
      console.log(`redo rock ok (${n2} -> ${n3})`);
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.__beech.setRail(true));
    await page.click('[data-act="dirt"]');
  }

  // phone (GitHub issues #4, #5, #6): the settings sheet scrolls by touch and
  // has a close button, and the size slider follows a finger
  {
    const { devices } = require('playwright');
    const ctx = await browser.newContext({ ...devices['iPhone 13'] });
    const ph = await ctx.newPage();
    ph.on('pageerror', (e) => { errors.push(`phone: ${e.message}`); errorStacks.push(`phone: ${e.stack || e.message}`); });
    ph.on('crash', () => { errors.push('phone: page crashed'); errorStacks.push('phone: page crashed'); });
    const origPhWait = ph.waitForFunction.bind(ph);
    ph.waitForFunction = (fn, arg, options) => origPhWait(fn, arg, { polling: 100, ...(options ?? {}) });
    await ph.goto(url + '?seed=1&smoke=1&nointro&norender&fast&quality=low', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await ph.waitForSelector('body[data-ready="1"]', { timeout: 60000 });
    const cdp = await ctx.newCDPSession(ph);
    const drag = async (x0, y0, x1, y1) => {
      const pt = (x, y) => [{ x, y }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(x0, y0) });
      for (let i = 1; i <= 10; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(x0 + ((x1 - x0) * i) / 10, y0 + ((y1 - y0) * i) / 10) });
        await ph.waitForTimeout(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await ph.evaluate(() => window.__beech.sheet.show('beach'));
    // wait for the sheet to finish sliding up
    await ph.waitForFunction(() => {
      const r = document.querySelector('.sheet-wrap.open .sheet').getBoundingClientRect();
      return r.bottom <= innerHeight + 1;
    }, null, { timeout: 10000 });
    await ph.waitForTimeout(200);
    const box = await ph.locator('.sheet-wrap.open .sheet').boundingBox();
    const scrollable = await ph.evaluate(() => { const s = document.querySelector('.sheet-wrap.open .sheet'); return s.scrollHeight > s.clientHeight; });
    await drag(box.x + box.width / 2, box.y + box.height - 40, box.x + box.width / 2, box.y + 60);
    await ph.waitForTimeout(400);
    const top = await ph.evaluate(() => document.querySelector('.sheet-wrap.open .sheet').scrollTop);
    if (scrollable && !(top > 20)) fail(`settings sheet does not scroll by touch (scrollTop ${top})`);
    else console.log(`phone: settings scrolls by touch (scrollTop ${top}${scrollable ? '' : ', fits without scrolling'})`);
    await ph.locator('.sheet-wrap.open .sheet-close').tap();
    await ph.waitForTimeout(500);
    if (await ph.evaluate(() => document.querySelector('.sheet-wrap.open'))) fail('settings close button did not close it');
    else console.log('phone: settings close button ok');
    // the size slider: pick a rock, drag the slider
    await ph.locator('[data-act="palm"]').tap();
    await ph.locator('button[data-tool="place"]').tap();
    await ph.locator('.inv-item.rarity-common >> nth=0').tap();
    await ph.waitForTimeout(300);
    const sb = await ph.locator('.place-bar input[type=range]').boundingBox();
    const v0 = Number(await ph.locator('.place-bar input[type=range]').inputValue());
    await drag(sb.x + sb.width * 0.15, sb.y + sb.height / 2, sb.x + sb.width * 0.9, sb.y + sb.height / 2);
    await ph.waitForTimeout(200);
    const v1 = Number(await ph.locator('.place-bar input[type=range]').inputValue());
    if (!(v1 > 0.8 && v1 !== v0)) fail(`size slider does not follow a finger (${v0} -> ${v1})`);
    else console.log(`phone: size slider drags (${v0} -> ${v1})`);
    // and the beach still gets its gestures: a touch drag on the canvas is not scrolled by the page
    const blocked = await ph.evaluate(() => {
      const ev = new Event('touchmove', { bubbles: true, cancelable: true });
      document.getElementById('scene').dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    if (!blocked) fail('touchmove on the beach is no longer held back from the browser');
    await ctx.close();
  }

  if (!process.env.SMOKE_URL) {
    // production build: the service worker should let the app start offline
    await page.evaluate(() => navigator.serviceWorker?.ready);
    await page.reload();
    await page.waitForSelector('body[data-ready="1"]', { timeout: 60000 });
    await page.context().setOffline(true);
    await page.reload();
    try {
      await page.waitForSelector('body[data-ready="1"]', { timeout: 60000 });
      console.log('offline start ok');
    } catch {
      fail('app did not start offline');
    }
    await page.context().setOffline(false);
  }

  // The game instance can be lost late in a long run (a renderer that gave
  // up under sustained load): report that plainly instead of crashing on
  // info.tickMs with no context.
  // pull only the scalars: info() now carries worker-frame fields (roster,
  // stats, objPos, ...) that Playwright cannot serialise, so returning the
  // whole object across the boundary comes back undefined — which is the
  // staging TypeError reading 'tickMs' at the old line 339.
  const info = await page.evaluate(() => {
    const i = window.__beech?.info?.();
    return i ? { tickMs: i.tickMs, undoCount: i.undoCount, redoCount: i.redoCount } : undefined;
  });
  if (!info) {
    // name what the page looks like now: a reload/navigation leaves a live
    // page with no __beech, a crash leaves page errors behind.
    const state = await page.evaluate(() => `${location.href} readyState=${document.readyState} data-ready=${document.body.dataset.ready} __beech=${'__beech' in window}`);
    fail(`game instance lost before the final read (${state})` + (errors.length ? `; page errors: ${errors.join(' | ')}` : ''));
  }
  else console.log(`sim tick ${info.tickMs.toFixed(1)} ms, undo ${info.undoCount}, redo ${info.redoCount}`);
  // Google Sign-In loads its library on the page (src/net/account.ts,
  // loadGis) and checks the page origin against the Google web OAuth
  // client's Authorized JavaScript origins. The smoke runs against
  // staging.beech.games, which IS a registered origin, so the GSI
  // origin error should not appear. It can still appear if the smoke
  // ever runs against an unregistered origin — a per-deploy run.app
  // URL cannot be pre-registered — in which case GSI logs
  // "[GSI_LOGGER]: The given origin is not allowed for the given
  // client ID." and its accounts.google.com requests come back 403,
  // which Chromium also reports as "Failed to load resource" console
  // errors. Tolerate ONLY that pair: a GSI_LOGGER origin message,
  // and a 403 resource failure backed by an actual 403 response from
  // accounts.google.com, counted one-for-one so an extra unexplained
  // 403 still fails. Any other page error — and any 403 from our own
  // origin or another host — still fails the smoke. The
  // staging.beech.games origin is registered, so real Google sign-in
  // on staging should work (verify by hand); the run.app URL is
  // still not an origin.
  const gsi403s = failedResponses.filter(
    (r) => r.status === 403 && r.url.startsWith('https://accounts.google.com/'),
  ).length;
  let excused403s = 0;
  // /api/weather returns 503 by design when Open-Meteo is unreachable
  // (server/src/app.ts, server/src/weather.ts): the client keeps the last
  // report (or clear skies) and the game plays on — the smoke's own probes
  // all passed through two of them on Deploy staging run 46456285717
  // (2026-11-30), which failed only on the two "Failed to load resource …
  // 503" console lines Chromium logs for the failed fetches, blocking the
  // Deploy production gate. Tolerate ONLY that pair: a 503 resource
  // failure backed by an actual 503 response from our own origin's
  // /api/weather, counted one-for-one so an extra unexplained 503 still
  // fails.
  const weather503s = failedResponses.filter(
    (r) => r.status === 503 && r.url === `${new URL(url).origin}/api/weather`,
  ).length;
  let excused503s = 0;
  const realIdx = [];
  const realErrors = errors.filter((msg, i) => {
    if (/\[GSI_LOGGER\]: The given origin is not allowed for the given client ID/.test(msg)) return false;
    if (/Failed to load resource: the server responded with a status of 403/.test(msg) && excused403s < gsi403s) {
      excused403s += 1;
      return false;
    }
    if (/Failed to load resource: the server responded with a status of 503/.test(msg) && excused503s < weather503s) {
      excused503s += 1;
      return false;
    }
    realIdx.push(i);
    return true;
  });
  if (errors.length > realErrors.length)
    console.log(`ignored ${errors.length - realErrors.length} known-benign error(s) on staging (Google Sign-In origin / weather unavailable)`);
  if (realErrors.length) {
    // The message alone rarely names the call site (minified code) — print
    // the stacks so the next failure of this kind is diagnosable from the
    // log instead of needing a repro.
    for (const i of realIdx) console.error('page error stack:\n' + errorStacks[i]);
    fail('page errors: ' + realErrors.join(' | '));
  }
} finally {
  await browser.close();
  server?.kill();
}
if (!process.exitCode) console.log('SMOKE PASS');
process.exit(process.exitCode ?? 0);
