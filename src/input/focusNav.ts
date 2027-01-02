import './focusNav.css';

import { isEditableTarget } from './gestures';

/**
 * D-pad / keyboard navigation for the game's DOM UI (Android TV remote,
 * Steam controller, keyboard).
 *
 * The game renders its UI as real DOM controls (buttons, tabs, checkboxes)
 * inside modal layers — the toolbar, the shop, the bag, the inbox, the
 * settings sheet and the rest. This module moves focus between those
 * controls spatially (arrows), activates the focused one (Enter / OK),
 * and goes back (Escape / Back), so the whole UI works without a pointer.
 *
 * Layers register themselves at construction, in paint order (the last
 * registered open layer is on top). The navigator always works inside the
 * topmost open layer; when nothing is open — or only the toolbar is, and
 * focus isn't in it yet — the arrow keys keep doing what they do today
 * (panning the camera / walking in chair view) and Enter opens the toolbar
 * and focuses it.
 *
 * The geometry (`pickNext`) is pure and unit-tested; the rest is thin DOM
 * glue (collect visible controls, focus one, scroll it into view).
 */

export type NavDir = 'up' | 'down' | 'left' | 'right';

export interface FocusRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A modal layer of the UI: the toolbar counts too (its root is the stack). */
export interface NavLayer {
  el: HTMLElement;
  label: string;
  isOpen(): boolean;
  close(): void;
  /** open the layer (only the toolbar needs this: Enter engages it) */
  open?(): void;
}

/** Layers register themselves at construction, in paint order (last = top). */
export const navLayers: NavLayer[] = [];

export function registerNavLayer(layer: NavLayer): void {
  if (!navLayers.includes(layer)) navLayers.push(layer);
}

function rectOf(el: Element): FocusRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

function center(r: FocusRect): { x: number; y: number } {
  return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
}

/**
 * Which candidate to move to when going `dir` from `from`: the nearest
 * control in that direction, preferring one on the same row/column. The
 * score is the gap along the direction plus 1.5× the sideways offset of
 * the centres, so a slightly-above neighbour right next to you beats a
 * far one straight ahead, but a same-row neighbour always beats one a row
 * away. Returns the candidate's index, or -1 at the edge.
 */
export function pickNext(from: FocusRect, dir: NavDir, rects: readonly FocusRect[]): number {
  const f = center(from);
  let best = -1;
  let bestScore = Infinity;
  let bestSide = Infinity;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (r.left === from.left && r.top === from.top && r.right === from.right && r.bottom === from.bottom) continue;
    if (r.right <= r.left || r.bottom <= r.top) continue;
    const c = center(r);
    let along: number;
    let side: number;
    if (dir === 'right') {
      if (c.x <= f.x) continue;
      along = Math.max(0, r.left - from.right);
      side = Math.abs(c.y - f.y);
    } else if (dir === 'left') {
      if (c.x >= f.x) continue;
      along = Math.max(0, from.left - r.right);
      side = Math.abs(c.y - f.y);
    } else if (dir === 'down') {
      if (c.y <= f.y) continue;
      along = Math.max(0, r.top - from.bottom);
      side = Math.abs(c.x - f.x);
    } else {
      if (c.y >= f.y) continue;
      along = Math.max(0, from.top - r.bottom);
      side = Math.abs(c.x - f.x);
    }
    const score = along + side * 1.5;
    if (score < bestScore || (score === bestScore && side < bestSide)) {
      best = i;
      bestScore = score;
      bestSide = side;
    }
  }
  return best;
}

/** Controls the navigator can land on. Roving tabs stay reachable (tabindex -1). */
const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [role="radio"], [role="tab"]';

/** A control inside a panel that handles its own arrow keys (the shop's tabs). */
const OWN_ARROWS = '[data-own-arrows]';

export class FocusNavigator {
  /** false while the start screen is up (Enter there dismisses it, not the nav) */
  enabled = true;
  private readonly layers: NavLayer[];
  private readonly lastFocused = new Map<NavLayer, HTMLElement>();
  private focusedLayer: NavLayer | null = null;
  private ringed: HTMLElement | null = null;

  constructor(layers: NavLayer[] = navLayers) {
    this.layers = layers;
    // a pointer takes over: the ring is a D-pad/keyboard thing, not a mouse one
    // (and the toolbar lets go of the arrows again: they pan the camera)
    window.addEventListener(
      'pointerdown',
      () => {
        this.clearRing();
        this.focusedLayer = null;
      },
      true,
    );
  }

  /** The topmost open layer, or null when the beach itself is showing. */
  topLayer(): NavLayer | null {
    for (let i = this.layers.length - 1; i >= 0; i--) {
      if (this.layers[i].isOpen()) return this.layers[i];
    }
    return null;
  }

  get engaged(): boolean {
    return this.topLayer() !== null;
  }

  /**
   * Whether the D-pad / arrows belong to the UI right now: a panel is open,
   * or focus is in the toolbar. The toolbar alone, open while you play,
   * leaves them (and a gamepad's A) to the beach until Enter brings focus in.
   */
  get capturing(): boolean {
    const top = this.topLayer();
    return top !== null && (top.label !== 'toolbar' || this.focusedLayer === top);
  }

  /** The control the navigator would act on in the top layer, if any. */
  current(): HTMLElement | null {
    const top = this.topLayer();
    if (!top) return null;
    const remembered = this.lastFocused.get(top);
    if (remembered && remembered.isConnected && this.isFocusable(remembered)) return remembered;
    return null;
  }

  /** Focus a layer's remembered control, or its first one. */
  focusLayer(layer: NavLayer): boolean {
    const cands = this.collect(layer);
    if (!cands.length) return false;
    const remembered = this.lastFocused.get(layer);
    const el = remembered && cands.includes(remembered) ? remembered : cands[0];
    this.applyFocus(layer, el);
    return true;
  }

  /** Move focus one step in `dir` inside the top layer. False when nothing is open. */
  move(dir: NavDir): boolean {
    const top = this.topLayer();
    if (!top) return false;
    const cur = this.current();
    if (!cur) return this.focusLayer(top);
    const cands = this.collect(top);
    const i = cands.indexOf(cur);
    if (i < 0) return this.focusLayer(top);
    const next = pickNext(rectOf(cur), dir, cands.map(rectOf));
    if (next < 0) return true; // at the edge: swallow the key, don't pan the camera
    this.applyFocus(top, cands[next]);
    return true;
  }

  /** Activate the focused control (a gamepad's A / OK button). */
  activate(): boolean {
    const top = this.topLayer();
    if (!top) return false;
    const cur = this.current();
    if (!cur) return this.focusLayer(top);
    this.press(cur);
    return true;
  }

  /** Back: close the top layer, focusing the layer below it. False when nothing is open. */
  back(): boolean {
    const top = this.topLayer();
    if (!top) return false;
    top.close();
    this.focusedLayer = null;
    const below = this.topLayer();
    if (below) this.focusLayer(below);
    else this.clearRing();
    return true;
  }

  /** Open the toolbar and focus it (Enter / OK with nothing open). */
  engage(): boolean {
    if (!this.enabled) return false;
    const top = this.topLayer();
    if (top) return this.focusLayer(top);
    const toolbar = this.layers.find((l) => l.label === 'toolbar');
    if (!toolbar?.open) return false;
    toolbar.open();
    return this.focusLayer(toolbar);
  }

  /**
   * Handle a keydown. True when the navigator took the key (the caller
   * should preventDefault + stopPropagation); false to let it through to
   * the camera, the panels' own handlers, and the browser.
   */
  handleKey(e: KeyboardEvent): boolean {
    if (!this.enabled || !e.isTrusted) return false;
    const k = e.key;
    const isArrow = k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight';
    if (!isArrow && k !== 'Enter' && k !== 'Escape') return false;
    const target = e.target as Element | null;
    // typing in a field: arrows and Enter belong to the field; Escape leaves it
    if (isEditableTarget(e.target)) {
      if (k === 'Escape') {
        // a field inside the top modal layer (the name dialog): Escape
        // closes that layer, it doesn't just blur and orphan the modal
        const top = this.topLayer();
        if (top && target && top.el.contains(target)) return this.back();
        (e.target as HTMLElement).blur();
        return true;
      }
      return false;
    }
    // a control that moves between its own items with arrows (the shop's tabs)
    if (isArrow && target?.closest?.(OWN_ARROWS)) return false;

    const top = this.topLayer();
    // adopt wherever native focus (Tab) already is inside the top layer
    if (top && document.activeElement instanceof HTMLElement && top.el.contains(document.activeElement)) {
      this.applyFocus(top, document.activeElement);
    }

    if (k === 'Escape') {
      if (top) return this.back();
      return false; // nothing open: Escape restores the collapsed toolbars (gestures)
    }
    if (!top) {
      // nothing open: arrows keep panning the camera; Enter opens the toolbar
      if (k === 'Enter' && !e.repeat) return this.engage();
      return false;
    }
    // a layer is open but focus hasn't landed in it yet (it opened under a
    // pointer, or under the previous key): the key only brings focus in.
    // The toolbar is the exception for the arrows: it stays open while you
    // play, so until Enter (or Tab) brings focus into it they keep panning
    // the camera, as they do with nothing open.
    if (this.focusedLayer !== top) {
      if (isArrow && top.label === 'toolbar') return false;
      this.focusLayer(top);
      return true;
    }
    if (k === 'Enter') {
      if (e.repeat) return true;
      const cur = this.current();
      if (!cur) return this.focusLayer(top);
      // a button fires its own click on Enter: let the browser do it
      if (cur instanceof HTMLButtonElement) return false;
      cur.click();
      return true;
    }
    const dir: NavDir = k === 'ArrowUp' ? 'up' : k === 'ArrowDown' ? 'down' : k === 'ArrowLeft' ? 'left' : 'right';
    return this.move(dir);
  }

  private collect(layer: NavLayer): HTMLElement[] {
    const els: HTMLElement[] = [];
    for (const el of layer.el.querySelectorAll<HTMLElement>(FOCUSABLE)) {
      if (this.isFocusable(el)) els.push(el);
    }
    return els;
  }

  private isFocusable(el: HTMLElement): boolean {
    if (el.closest('[hidden]')) return false;
    if ((el as HTMLButtonElement | HTMLInputElement).disabled) return false;
    if (el.closest('[inert]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  private applyFocus(layer: NavLayer, el: HTMLElement): void {
    this.clearRing();
    this.lastFocused.set(layer, el);
    this.focusedLayer = layer;
    this.ringed = el;
    el.classList.add('dpad-focus');
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  private clearRing(): void {
    if (this.ringed) {
      this.ringed.classList.remove('dpad-focus');
      this.ringed = null;
    }
  }

  /** Press a control the way a keyboard would: click, plus the Enter keydown some buttons act on. */
  private press(el: HTMLElement): void {
    el.click();
    if (el instanceof HTMLButtonElement) {
      // e.g. Undo acts on Enter keydown (hold for redo), not on click
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
  }
}
