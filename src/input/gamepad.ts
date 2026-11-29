// Lightweight Gamepad API adapter for Steam Deck and desktop controllers.
// Standard mapping (Xbox / Steam Deck / DualSense):
//   Left stick:   pan camera (diorama) / look around (chair)
//   Right stick:  move virtual brush cursor across the beach
//   RT / A:       dig or place item at the virtual cursor
//   D-pad Up/Dn:  zoom in / out
//   LB / RB:      cycle tools (look / dig / build / smooth / clearing)
//   Y:            toggle Chair / Diorama view
//   B:            undo
//   Start / Menu: toggle settings
//
// When a UI layer is open (or focus is engaged), the D-pad, A and B drive
// the focus navigator instead (src/input/focusNav.ts): D-pad moves focus,
// A activates, B goes back. With nothing open, D-pad Left/Right (unused
// until now) and X open the toolbar and engage focus, so a controller can
// reach the UI without a pointer.

import type { CameraController } from './cameraController';
import type { NavDir } from './focusNav';

export interface GamepadHandlers {
  digStart(sx: number, sy: number): void;
  digMove(sx: number, sy: number): void;
  digEnd(): void;
  hover(sx: number, sy: number): void;
  undo(): void;
  cycleTool(delta: -1 | 1): void;
  toggleView(): void;
  toggleSettings(): void;
  interacted(): void;
  /** UI focus navigation (all optional; absent = no focus system wired) */
  navEngaged?(): boolean;
  navMove?(dir: NavDir): void;
  navActivate?(): void;
  navBack?(): void;
  /** open the toolbar and engage focus navigation; true when it engaged */
  navEngage?(): boolean;
}

const DEADZONE = 0.18;
/** D-pad repeat while held: first repeat after this long, then this often. */
const NAV_REPEAT_DELAY_MS = 380;
const NAV_REPEAT_MS = 140;

/** Apply radial/axial deadzone and rescale smoothly to [-1, 1]. */
export function applyDeadzone(v: number, deadzone = DEADZONE): number {
  const a = Math.abs(v);
  if (a <= deadzone) return 0;
  return Math.sign(v) * ((a - deadzone) / (1 - deadzone));
}

export class GamepadController {
  private cx = 0;
  private cy = 0;
  private cursorInit = false;
  private digging = false;
  private prevButtons: boolean[] = [];
  /** held D-pad direction -> when it may next repeat a focus move */
  private navRepeat: { dir: NavDir; nextAt: number } | null = null;
  enabled = true;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly cam: CameraController,
    private readonly h: GamepadHandlers,
  ) {}

  poll(dt: number): void {
    if (!this.enabled || typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    const pads = navigator.getGamepads();
    let pad: Gamepad | null = null;
    for (let i = 0; i < pads.length; i++) {
      if (pads[i]?.connected) {
        pad = pads[i];
        break;
      }
    }
    if (!pad) {
      if (this.digging) {
        this.digging = false;
        this.h.digEnd();
      }
      return;
    }

    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    if (!this.cursorInit) {
      this.cx = w * 0.5;
      this.cy = h * 0.5;
      this.cursorInit = true;
    }

    const step = Math.min(dt, 0.05);
    const lx = applyDeadzone(pad.axes[0] ?? 0);
    const ly = applyDeadzone(pad.axes[1] ?? 0);
    const rx = applyDeadzone(pad.axes[2] ?? 0);
    const ry = applyDeadzone(pad.axes[3] ?? 0);

    // Left stick: pan / look
    if (lx !== 0 || ly !== 0) {
      this.h.interacted();
      const speed = 420 * step;
      this.cam.panScreen(-lx * speed, -ly * speed, w * 0.5, h * 0.5);
    }

    // Right stick: virtual brush cursor
    if (rx !== 0 || ry !== 0) {
      this.h.interacted();
      const cursorSpeed = 540 * step;
      this.cx = Math.max(16, Math.min(w - 16, this.cx + rx * cursorSpeed));
      this.cy = Math.max(16, Math.min(h - 16, this.cy + ry * cursorSpeed));
      if (this.digging) this.h.digMove(this.cx, this.cy);
      else this.h.hover(this.cx, this.cy);
    }

    const pressed = (idx: number) => Boolean(pad!.buttons[idx]?.pressed || (pad!.buttons[idx]?.value ?? 0) > 0.35);
    const justPressed = (idx: number) => pressed(idx) && !this.prevButtons[idx];
    const navMode = this.h.navEngaged?.() ?? false;

    // UI focus navigation: with a panel open (or focus in the toolbar), the
    // D-pad, A and B belong to the focused control, not the beach.
    if (navMode) {
      const now = performance.now();
      const dirs: [number, NavDir][] = [
        [12, 'up'],
        [13, 'down'],
        [14, 'left'],
        [15, 'right'],
      ];
      let held: NavDir | null = null;
      for (const [idx, dir] of dirs) {
        if (!pressed(idx)) continue;
        held = dir;
        if (justPressed(idx)) {
          this.h.interacted();
          this.h.navMove?.(dir);
          this.navRepeat = { dir, nextAt: now + NAV_REPEAT_DELAY_MS };
        } else if (this.navRepeat?.dir === dir && now >= this.navRepeat.nextAt) {
          this.h.navMove?.(dir);
          this.navRepeat.nextAt = now + NAV_REPEAT_MS;
        }
        break; // one direction at a time
      }
      if (!held) this.navRepeat = null;
      if (justPressed(0)) {
        this.h.interacted();
        this.h.navActivate?.();
      }
      if (justPressed(1)) {
        this.h.interacted();
        this.h.navBack?.();
      }
    } else if (justPressed(14) || justPressed(15) || justPressed(2)) {
      // with nothing open (or only the toolbar, unfocused), D-pad Left/Right
      // and X open the toolbar and bring focus into it
      this.h.interacted();
      this.h.navEngage?.();
    }

    // Dig / place: A (0) or RT (7) — not while navigating the UI
    const wantDig = !navMode && (pressed(0) || pressed(7));
    if (wantDig && !this.digging) {
      this.h.interacted();
      this.digging = true;
      this.h.digStart(this.cx, this.cy);
    } else if (wantDig && this.digging) {
      this.h.digMove(this.cx, this.cy);
    } else if (!wantDig && this.digging) {
      this.digging = false;
      this.h.digEnd();
    }

    // D-pad Up (12) / Down (13) or LT (6): zoom — not while navigating
    if (!navMode && pressed(12)) {
      this.h.interacted();
      this.cam.zoomAt(Math.pow(0.45, step), w * 0.5, h * 0.5);
    } else if (!navMode && (pressed(13) || pressed(6))) {
      this.h.interacted();
      this.cam.zoomAt(Math.pow(2.2, step), w * 0.5, h * 0.5);
    }

    // Edge-triggered actions (not while navigating: the panel owns the buttons)
    if (!navMode) {
      if (justPressed(4)) {
        this.h.interacted();
        this.h.cycleTool(-1);
      }
      if (justPressed(5)) {
        this.h.interacted();
        this.h.cycleTool(1);
      }
      if (justPressed(3)) {
        this.h.interacted();
        this.h.toggleView();
      }
      if (justPressed(1)) {
        this.h.interacted();
        this.h.undo();
      }
    }
    // Start always works: it opens settings, and closes the panel when one is open
    if (justPressed(9)) {
      this.h.interacted();
      this.h.toggleSettings();
    }

    for (let i = 0; i < pad.buttons.length; i++) this.prevButtons[i] = pressed(i);
  }
}
