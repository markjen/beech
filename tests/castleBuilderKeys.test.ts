import { describe, expect, it, vi } from 'vitest';

import { CastleBuilder } from '../src/ui/castleBuilder';
import { blankCastleDesign, fortCastleDesign, type CastleDesign } from '../src/world/castleDesign';

// The plot's key handler is DOM glue, and the test env has no DOM — so the
// handler is driven directly on a bare instance (prototype chain intact,
// so the isOpen getter works) with a fake event. What is pinned here is
// the regression behind the bug report: a key the plot handles must stop
// at the plot (stopPropagation), never bubbling to the window-level camera
// handler that pans the beach behind the builder; and a closed builder
// must not eat keys at all, since the plot keeps focus when the builder
// closes under Escape (it only fades out).

const onPlotKey = (CastleBuilder.prototype as unknown as { onPlotKey(e: KeyboardEvent): void }).onPlotKey;

/** A CastleBuilder with just enough state for onPlotKey: no DOM, no canvas. */
function fakePlot(over: { open: boolean; selected?: number | null; working?: CastleDesign }): CastleBuilder {
  const fake = Object.create(CastleBuilder.prototype) as CastleBuilder;
  Object.assign(fake, {
    root: { classList: { contains: (c: string) => over.open && c === 'open' } },
    selected: over.selected ?? null,
    working: over.working ?? blankCastleDesign(),
    nextShape: 'round',
    nextSize: 2,
    hintEl: { textContent: '' },
  });
  return fake;
}

function press(plot: CastleBuilder, key: string, repeat = false) {
  const e = { key, repeat, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  onPlotKey.call(plot, e as unknown as KeyboardEvent);
  return e;
}

describe('castle builder plot keys', () => {
  it('arrows on the open plot stop there, even with no tower to nudge', () => {
    const plot = fakePlot({ open: true });
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      const e = press(plot, key);
      expect(e.preventDefault).toHaveBeenCalled();
      expect(e.stopPropagation).toHaveBeenCalled();
    }
  });

  it('a closed builder lets the arrows through to the camera', () => {
    const plot = fakePlot({ open: false });
    const e = press(plot, 'ArrowLeft');
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(e.stopPropagation).not.toHaveBeenCalled();
  });

  it('Space on a full plot is swallowed and adds no tower', () => {
    const working = fortCastleDesign();
    const plot = fakePlot({ open: true, working });
    const e = press(plot, ' ');
    expect(e.stopPropagation).toHaveBeenCalled();
    expect(working.towers).toHaveLength(6);
  });

  it('[ and ] and Delete are swallowed by the open plot', () => {
    const plot = fakePlot({ open: true });
    for (const key of ['[', ']', 'Delete', 'Backspace']) {
      expect(press(plot, key).stopPropagation).toHaveBeenCalled();
    }
  });

  it('a repeated Space is swallowed without adding a tower', () => {
    const working = blankCastleDesign();
    const plot = fakePlot({ open: true, working });
    const e = press(plot, ' ', true);
    expect(e.stopPropagation).toHaveBeenCalled();
    expect(working.towers).toHaveLength(0);
  });

  it('keys the plot does not own pass through to the game', () => {
    const plot = fakePlot({ open: true });
    for (const key of ['a', 'w', 'Enter', '1']) {
      const e = press(plot, key);
      expect(e.preventDefault).not.toHaveBeenCalled();
      expect(e.stopPropagation).not.toHaveBeenCalled();
    }
  });
});
