// A one-of-a-kind item in the bag names who found it first (the server's
// /inventory "found by …", unique_items.found_by): the Nautilus tile says
// "found by Una", and one with no known finder just says "found".
import { describe, expect, it, vi } from 'vitest';
import { ITEMS } from '../src/world/items';

/** A stand-in for the DOM bits the bag tray touches (after tests/petVacuum.test.ts). */
class FakeEl {
  className = '';
  textContent = '';
  hidden = false;
  inert = false;
  type = '';
  disabled = false;
  dataset: Record<string, string> = {};
  children: FakeEl[] = [];
  // setting innerHTML replaces the children, as in a real DOM (render()
  // clears the tray this way)
  private _innerHTML = '';
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = v;
    this.children = [];
  }
  private classes = new Set<string>();
  private listeners = new Map<string, ((e: unknown) => void)[]>();
  classList = {
    add: (c: string) => void this.classes.add(c),
    remove: (c: string) => void this.classes.delete(c),
    toggle: (c: string, force?: boolean) => void (force === undefined ? (this.classes.has(c) ? this.classes.delete(c) : this.classes.add(c)) : force ? this.classes.add(c) : this.classes.delete(c)),
    contains: (c: string) => this.classes.has(c),
  };
  setAttribute(): void {}
  append(...els: FakeEl[]): void {
    this.children.push(...els);
  }
  appendChild(el: FakeEl): FakeEl {
    this.children.push(el);
    return el;
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  querySelector(): FakeEl {
    return new FakeEl();
  }
  focus(): void {}
  click(): void {
    for (const fn of this.listeners.get('click') ?? []) fn({ target: this, stopPropagation: () => {}, preventDefault: () => {} });
  }
}

function allEls(el: FakeEl): FakeEl[] {
  return [el, ...el.children.flatMap(allEls)];
}

async function loadTray() {
  vi.stubGlobal('document', { createElement: () => new FakeEl() });
  vi.stubGlobal('window', { addEventListener: () => {}, setTimeout: () => 0, clearTimeout: () => {} });
  const { InventoryTray } = await import('../src/ui/inventory');
  const parent = new FakeEl();
  const tray = new InventoryTray(
    () => new FakeEl() as unknown as HTMLButtonElement,
    parent as unknown as HTMLElement,
    ITEMS,
    () => {},
  );
  const foundNote = () => allEls(parent).find((el) => el.className === 'inv-found');
  const tile = () => allEls(parent).find((el) => el.innerHTML.includes('Nautilus'));
  return { tray, parent, foundNote, tile };
}

describe('found by in the bag', () => {
  it('names the first finder on a one-of-a-kind tile', async () => {
    const { tray, foundNote, tile } = await loadTray();
    expect(foundNote()).toBeUndefined();
    tray.setOwned(new Map([['nautilus', 1]]), new Map([['nautilus', 'Una']]));
    expect(tile()?.innerHTML).toContain('one of a kind');
    const note = foundNote();
    expect(note).toBeDefined();
    expect(note!.textContent).toBe('found by Una');
  });

  it('a one-of-a-kind item with no known finder just says found', async () => {
    const { tray, foundNote } = await loadTray();
    tray.setOwned(new Map([['nautilus', 1]]), new Map([['nautilus', '']]));
    expect(foundNote()?.textContent).toBe('found');
  });

  it('an ordinary item gets no found-by note', async () => {
    const { tray, foundNote } = await loadTray();
    tray.setOwned(new Map([['conch', 2]]));
    expect(foundNote()).toBeUndefined();
  });
});
