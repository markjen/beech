import { describe, expect, it } from 'vitest';

import { pickNext, type FocusRect } from '../src/input/focusNav';

/** A cell in a grid: `w`×`h` boxes with a 10px gap. */
function cell(col: number, row: number, w = 100, h = 40, gap = 10): FocusRect {
  const left = col * (w + gap);
  const top = row * (h + gap);
  return { left, top, right: left + w, bottom: top + h };
}

function grid(cols: number, rows: number): FocusRect[] {
  const rects: FocusRect[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) rects.push(cell(c, r));
  return rects;
}

describe('pickNext', () => {
  it('moves around a 3x3 grid', () => {
    const g = grid(3, 3);
    const at = (c: number, r: number) => r * 3 + c;
    expect(pickNext(g[at(1, 1)], 'right', g)).toBe(at(2, 1));
    expect(pickNext(g[at(1, 1)], 'left', g)).toBe(at(0, 1));
    expect(pickNext(g[at(1, 1)], 'down', g)).toBe(at(1, 2));
    expect(pickNext(g[at(1, 1)], 'up', g)).toBe(at(1, 0));
    expect(pickNext(g[at(0, 0)], 'right', g)).toBe(at(1, 0));
    expect(pickNext(g[at(0, 0)], 'down', g)).toBe(at(0, 1));
  });

  it('returns -1 at the edge', () => {
    const g = grid(3, 3);
    expect(pickNext(g[2], 'right', g)).toBe(-1);
    expect(pickNext(g[0], 'left', g)).toBe(-1);
    expect(pickNext(g[0], 'up', g)).toBe(-1);
    expect(pickNext(g[8], 'down', g)).toBe(-1);
  });

  it('prefers the same-row neighbour over one a row away', () => {
    const rects = [
      cell(0, 0), // from
      cell(1, 0), // right, same row
      cell(0, 1), // below
      cell(1, 1), // below-right
    ];
    expect(pickNext(rects[0], 'right', rects)).toBe(1);
    expect(pickNext(rects[0], 'down', rects)).toBe(2);
  });

  it('prefers the closest column when moving down from a wide element', () => {
    const from: FocusRect = { left: 0, top: 0, right: 300, bottom: 40 };
    const below: FocusRect[] = [
      { left: 0, top: 50, right: 100, bottom: 90 }, // centre x 50
      { left: 100, top: 50, right: 200, bottom: 90 }, // centre x 150: straight below
      { left: 200, top: 50, right: 300, bottom: 90 }, // centre x 250
    ];
    expect(pickNext(from, 'down', below)).toBe(1);
    expect(pickNext(from, 'up', below)).toBe(-1);
  });

  it('ignores candidates behind it and zero-area rects', () => {
    const from = cell(1, 1);
    const rects = [
      cell(1, 1), // itself
      { left: 0, top: 0, right: 0, bottom: 40 }, // zero width
      cell(0, 1), // left
      cell(2, 1), // right
    ];
    expect(pickNext(from, 'right', rects)).toBe(3);
    expect(pickNext(from, 'left', rects)).toBe(2);
  });

  it('breaks ties in list order', () => {
    const from: FocusRect = { left: 100, top: 100, right: 200, bottom: 140 };
    const up: FocusRect[] = [
      { left: 0, top: 0, right: 100, bottom: 40 },
      { left: 200, top: 0, right: 300, bottom: 40 },
    ];
    // both are equally far sideways from the centre, so the first wins
    expect(pickNext(from, 'up', up)).toBe(0);
  });

  it('reaches a staggered next row instead of stopping', () => {
    const from = cell(2, 0);
    const rects = [
      cell(2, 0),
      cell(0, 1),
      cell(1, 1),
    ];
    // the row below is offset left: the nearest column still wins
    expect(pickNext(from, 'down', rects)).toBe(2);
  });
});
