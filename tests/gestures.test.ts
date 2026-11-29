import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyTwoFinger, Gestures, isEditableTarget, type GestureHandlers, type TwoFingers } from '../src/input/gestures';
import type { CameraController } from '../src/input/cameraController';

const at = (mx: number, my: number, dist = 200, angle = 0): TwoFingers => ({ mx, my, dist, angle });

// Stand-in for an EventTarget: the guard only reads tagName/isContentEditable.
const el = (tagName: string, isContentEditable = false) =>
  ({ tagName, isContentEditable }) as unknown as EventTarget;

describe('editable targets are left alone by the game key handler', () => {
  it('treats inputs, textareas and selects as editable', () => {
    expect(isEditableTarget(el('INPUT'))).toBe(true);
    expect(isEditableTarget(el('TEXTAREA'))).toBe(true);
    expect(isEditableTarget(el('SELECT'))).toBe(true);
  });
  it('treats contenteditable elements as editable', () => {
    expect(isEditableTarget(el('DIV', true))).toBe(true);
  });
  it('treats the canvas and other plain elements as game input', () => {
    expect(isEditableTarget(el('CANVAS'))).toBe(false);
    expect(isEditableTarget(el('DIV'))).toBe(false);
    expect(isEditableTarget(el('BUTTON'))).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({} as unknown as EventTarget)).toBe(false);
  });
});

describe('two-finger gestures', () => {
  it('waits until the gesture is clear', () => {
    expect(classifyTwoFinger(at(500, 500), at(503, 504))).toBeNull();
  });
  it('side-by-side fingers sliding up or down tilt', () => {
    expect(classifyTwoFinger(at(500, 500), at(502, 460))).toBe('tilt');
    expect(classifyTwoFinger(at(500, 500), at(498, 540))).toBe('tilt');
  });
  it('sideways drags, pinches and twists move the camera', () => {
    expect(classifyTwoFinger(at(500, 500), at(560, 505))).toBe('move');
    expect(classifyTwoFinger(at(500, 500), at(500, 500, 260))).toBe('move');
    expect(classifyTwoFinger(at(500, 500), at(500, 500, 200, 0.4))).toBe('move');
  });
  it('fingers one above the other dragging vertically is a pan, not a tilt', () => {
    expect(classifyTwoFinger(at(500, 500, 200, Math.PI / 2), at(500, 450, 200, Math.PI / 2))).toBe('move');
  });
});

// Tap-the-sand-to-close (docs/STATUS.md, Palm-first UI): a look-mode tap on
// the sand reports through tapSand, with whether it stopped a glide; the
// caller (main.ts) closes the rail only on a tap at rest. The Gestures
// class needs a canvas and a camera, so both are fakes here, following
// the FakeEl pattern in tests/petVacuum.test.ts.

class FakeCanvas {
  private listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
  addEventListener(type: string, fn: (e: Record<string, unknown>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  getBoundingClientRect(): { left: number; top: number } {
    return { left: 0, top: 0 };
  }
  setPointerCapture(): void {}
  dispatch(e: Record<string, unknown>): void {
    for (const fn of this.listeners.get(e.type as string) ?? []) fn(e);
  }
}

function pointer(type: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type,
    pointerId: 1,
    pointerType: 'touch',
    button: 0,
    clientX: 100,
    clientY: 100,
    preventDefault: () => {},
    ...over,
  };
}

describe('tap-the-sand-to-close', () => {
  let timers: (() => void)[] = [];

  beforeEach(() => {
    timers = [];
    vi.stubGlobal('document', { addEventListener: () => {} });
    vi.stubGlobal('window', {
      addEventListener: () => {},
      setTimeout: (cb: () => void) => {
        timers.push(cb);
        return timers.length;
      },
      clearTimeout: () => {},
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setup(over: Partial<GestureHandlers> = {}, gliding = false) {
    const canvas = new FakeCanvas();
    let isGliding = gliding;
    const cam = {
      gliding: isGliding,
      stopGlide: vi.fn(() => {
        isGliding = false;
        (cam as { gliding: boolean }).gliding = false;
      }),
      releasePan: vi.fn(),
      panScreen: vi.fn(),
      snapRotation: vi.fn(),
      rotate: vi.fn(),
      tilt: vi.fn(),
      zoomAt: vi.fn(),
      held: new Set<string>(),
    };
    const h: GestureHandlers = {
      digStart: vi.fn(),
      digMove: vi.fn(),
      digEnd: vi.fn(),
      digCancel: vi.fn(),
      tap: vi.fn(),
      tapSand: vi.fn(),
      hover: vi.fn(),
      hoverEnd: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      interacted: vi.fn(),
      ...over,
    };
    const g = new Gestures(canvas as unknown as HTMLCanvasElement, cam as unknown as CameraController, h);
    return { canvas, cam, h, g };
  }

  it('a touch tap at rest reports tapSand(false)', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown'));
    canvas.dispatch(pointer('pointerup'));
    expect(h.tapSand).toHaveBeenCalledTimes(1);
    expect(h.tapSand).toHaveBeenCalledWith(false);
  });

  it('a touch tap that stops a glide reports tapSand(true)', () => {
    const { canvas, cam, h, g } = setup({}, true);
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown'));
    expect(cam.stopGlide).toHaveBeenCalled();
    canvas.dispatch(pointer('pointerup'));
    expect(h.tapSand).toHaveBeenCalledTimes(1);
    expect(h.tapSand).toHaveBeenCalledWith(true);
  });

  it('a mouse click at rest reports tapSand(false)', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown', { pointerType: 'mouse' }));
    canvas.dispatch(pointer('pointerup', { pointerType: 'mouse' }));
    expect(h.tapSand).toHaveBeenCalledTimes(1);
    expect(h.tapSand).toHaveBeenCalledWith(false);
  });

  it('a drag past the tap slop does not report a tap', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown'));
    canvas.dispatch(pointer('pointermove', { clientX: 130, clientY: 100 }));
    canvas.dispatch(pointer('pointerup', { clientX: 130, clientY: 100 }));
    expect(h.tapSand).not.toHaveBeenCalled();
  });

  it('a mouse drag does not report a tap', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown', { pointerType: 'mouse' }));
    canvas.dispatch(pointer('pointermove', { pointerType: 'mouse', clientX: 100, clientY: 140 }));
    canvas.dispatch(pointer('pointerup', { pointerType: 'mouse', clientX: 100, clientY: 140 }));
    expect(h.tapSand).not.toHaveBeenCalled();
  });

  it('a second finger cancels the tap', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown'));
    canvas.dispatch(pointer('pointerdown', { pointerId: 2, clientX: 200, clientY: 100 }));
    canvas.dispatch(pointer('pointerup'));
    canvas.dispatch(pointer('pointerup', { pointerId: 2, clientX: 200, clientY: 100 }));
    expect(h.tapSand).not.toHaveBeenCalled();
  });

  it('a tap that places an item does not report tapSand', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = false; // placing implies not-look-only (main.ts syncLookOnly)
    g.tapToPlace = true;
    canvas.dispatch(pointer('pointerdown'));
    canvas.dispatch(pointer('pointerup'));
    expect(h.tap).toHaveBeenCalledTimes(1);
    expect(h.tapSand).not.toHaveBeenCalled();
  });

  it('a tap with a dirt tool digs instead of reporting tapSand', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = false;
    canvas.dispatch(pointer('pointerdown'));
    canvas.dispatch(pointer('pointerup'));
    expect(h.digStart).toHaveBeenCalledTimes(1);
    expect(h.tapSand).not.toHaveBeenCalled();
  });

  it('a long-press that picks something up does not report tapSand', () => {
    const { canvas, h, g } = setup({ grabAt: vi.fn(() => true) });
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown'));
    expect(timers).toHaveLength(1);
    timers[0]!(); // the 420 ms hold elapses: the thing is picked up
    canvas.dispatch(pointer('pointerup'));
    expect(h.digEnd).toHaveBeenCalledTimes(1);
    expect(h.tapSand).not.toHaveBeenCalled();
  });

  it('a cancelled pointer does not report tapSand', () => {
    const { canvas, h, g } = setup();
    g.lookOnly = true;
    canvas.dispatch(pointer('pointerdown'));
    canvas.dispatch(pointer('pointercancel'));
    expect(h.tapSand).not.toHaveBeenCalled();
  });
});
