// Sandcastle Builder (Dirt → Build a sandcastle): one small modal sheet
// where a castle is designed — towers, walls, a moat and a flag — on a
// top-down plot, then stamped onto the beach in one tap.
//
// The preview is a 2D drawing of the plot, not the 3D beach: a castle is a
// heightfield, so the top-down view is the design. The stamp itself is
// BeachSim.moldCastleDesign; the preview draws the same geometry
// (src/world/castleDesign.ts) so what you see is what gets stamped.
//
// The design is kept on the device as you work (localStorage), so closing
// the builder never loses it; Place arms it as the castle tool and the next
// tap on the sand stamps it down. Free, reversible, skippable: closing
// without placing keeps the beach as it was. The shop's legendary
// sandcastle is a different thing and is untouched.
//
// Signed in, the builder also keeps named designs on the server
// (specs/tla/Sandcastles.tla), so they follow the player across devices:
// Save design under a name, tap a saved one to load it. The device copy
// still works offline; the server list just isn't there until you're back.

import { CASTLE_DESIGN } from '../config';
import { registerNavLayer } from '../input/focusNav';
import type { CastleShape } from '../sim/modes';
import {
  addCastleTower,
  blankCastleDesign,
  CASTLE_PRESETS,
  cycleCastleTowerSelection,
  keepCastleDesign,
  loadCastleDesign,
  moatRingRadiusM,
  nudgeCastleTower,
  removeCastleTower,
  saveCastleDesign,
  towerRadiusM,
  validateCastleDesign,
  type CastleDesign,
  type CastleNudgeDir,
  type CastleTowerSize,
} from '../world/castleDesign';

export interface CastleBuilderOpenOpts {
  /** called on Place; the caller arms the design as the castle tool */
  onPlace: (design: CastleDesign) => void;
  /**
   * the server designs (src/net/account.ts, CastleDesignApi), or null while
   * signed out: the builder then keeps the design on this device only
   */
  designs?: CastleDesignStore | null;
}

/** what the builder needs of the server designs (CastleDesignApi answers it) */
export interface CastleDesignStore {
  list(): Promise<{ designs: { id: string; name: string; design: CastleDesign }[] }>;
  save(name: string, design: CastleDesign): Promise<{ id: string; name: string; design: CastleDesign }>;
  remove(id: string): Promise<void>;
}

const CANVAS = 480;
/** the plot's margin inside the canvas, in pixels */
const MARGIN = 28;
const PLOT = CANVAS - MARGIN * 2;
/** the closest a tap may land to a tower's centre and still select it, in plot units */
const HIT_SLACK = 0.05;

const px = (x: number): number => MARGIN + x * PLOT;
const py = (y: number): number => MARGIN + y * PLOT;

export class CastleBuilder {
  private readonly root: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly hintEl: HTMLParagraphElement;
  private readonly placeBtn: HTMLButtonElement;
  private readonly modeTowerBtn: HTMLButtonElement;
  private readonly modeWallBtn: HTMLButtonElement;
  private readonly shapeRoundBtn: HTMLButtonElement;
  private readonly shapeSquareBtn: HTMLButtonElement;
  private readonly sizeBtns: HTMLButtonElement[];
  private readonly moatBtn: HTMLButtonElement;
  private readonly flagBtn: HTMLButtonElement;
  private readonly removeBtn: HTMLButtonElement;
  private readonly selectedEl: HTMLSpanElement;
  private readonly savedRow: HTMLDivElement;
  private readonly savedListEl: HTMLDivElement;
  private readonly nameInput: HTMLInputElement;
  private readonly saveDesignBtn: HTMLButtonElement;

  private working: CastleDesign = keepCastleDesign();
  private onPlace: ((design: CastleDesign) => void) | null = null;
  /** the server designs, or null while signed out (the device copy still works) */
  private designs: CastleDesignStore | null = null;
  /** the player's saved designs, newest first */
  private saved: { id: string; name: string; design: CastleDesign }[] = [];
  /** tower | wall: what a tap on the plot does */
  private mode: 'tower' | 'wall' = 'tower';
  /** the tower being edited, or null */
  private selected: number | null = null;
  /** wall mode: the first tower of the wall being drawn, or null */
  private wallFrom: number | null = null;
  /** the shape/size a new tower gets */
  private nextShape: CastleShape = 'round';
  private nextSize: CastleTowerSize = 2;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'castle-builder';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', 'Build a sandcastle');
    this.root.innerHTML = `
      <div class="castle-builder-card">
        <button type="button" class="castle-builder-close" aria-label="Close">×</button>
        <h2>Build a sandcastle</h2>
        <canvas width="${CANVAS}" height="${CANVAS}" tabindex="0" data-own-arrows role="img" aria-label="Top-down preview of your sandcastle. Press Space to add a tower, [ and ] to move between towers, arrow keys to move the selected tower."></canvas>
        <p class="castle-builder-hint" role="status"></p>
        <div class="castle-builder-row" role="group" aria-label="Build mode">
          <button type="button" class="castle-builder-opt" data-mode="tower">Tower</button>
          <button type="button" class="castle-builder-opt" data-mode="wall">Wall</button>
        </div>
        <div class="castle-builder-row" role="group" aria-label="Tower shape and size">
          <span class="castle-builder-row-label">Tower</span>
          <button type="button" class="castle-builder-opt" data-shape="round">Round</button>
          <button type="button" class="castle-builder-opt" data-shape="square">Square</button>
          <button type="button" class="castle-builder-opt" data-size="1">Small</button>
          <button type="button" class="castle-builder-opt" data-size="2">Medium</button>
          <button type="button" class="castle-builder-opt" data-size="3">Large</button>
        </div>
        <div class="castle-builder-row castle-builder-selected" role="group" aria-label="Selected tower">
          <span class="castle-builder-row-label"></span>
          <button type="button" class="castle-builder-opt" data-act="flag">Flag</button>
          <button type="button" class="castle-builder-opt" data-act="remove">Remove</button>
        </div>
        <div class="castle-builder-row" role="group" aria-label="Moat">
          <button type="button" class="castle-builder-opt" data-act="moat">Moat</button>
        </div>
        <div class="castle-builder-row" role="group" aria-label="Presets">
          <button type="button" class="castle-builder-opt" data-preset="keep">Keep</button>
          <button type="button" class="castle-builder-opt" data-preset="fort">Fort</button>
          <button type="button" class="castle-builder-opt" data-preset="new">New</button>
        </div>
        <div class="castle-builder-row castle-builder-saved" role="group" aria-label="Saved designs">
          <span class="castle-builder-row-label">Saved</span>
          <input type="text" class="castle-builder-name" placeholder="Name this design" maxlength="40" aria-label="Design name" />
          <button type="button" class="castle-builder-opt" data-act="save-design">Save design</button>
        </div>
        <div class="castle-builder-row castle-builder-saved-list" role="group" aria-label="Your saved designs"></div>
        <div class="castle-builder-actions">
          <button type="button" class="castle-builder-place">Place castle</button>
          <button type="button" class="castle-builder-cancel">Cancel</button>
        </div>
      </div>`;
    parent.appendChild(this.root);
    this.canvas = this.root.querySelector('canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    this.hintEl = this.root.querySelector('.castle-builder-hint')!;
    this.placeBtn = this.root.querySelector('.castle-builder-place')!;
    this.modeTowerBtn = this.root.querySelector('[data-mode="tower"]') as HTMLButtonElement;
    this.modeWallBtn = this.root.querySelector('[data-mode="wall"]') as HTMLButtonElement;
    this.shapeRoundBtn = this.root.querySelector('[data-shape="round"]') as HTMLButtonElement;
    this.shapeSquareBtn = this.root.querySelector('[data-shape="square"]') as HTMLButtonElement;
    this.sizeBtns = [...this.root.querySelectorAll<HTMLButtonElement>('[data-size]')];
    this.moatBtn = this.root.querySelector('[data-act="moat"]') as HTMLButtonElement;
    this.flagBtn = this.root.querySelector('[data-act="flag"]') as HTMLButtonElement;
    this.removeBtn = this.root.querySelector('[data-act="remove"]') as HTMLButtonElement;
    this.selectedEl = this.root.querySelector('.castle-builder-selected .castle-builder-row-label')!;
    this.savedRow = this.root.querySelector('.castle-builder-saved') as HTMLDivElement;
    this.savedListEl = this.root.querySelector('.castle-builder-saved-list') as HTMLDivElement;
    this.nameInput = this.root.querySelector('.castle-builder-name') as HTMLInputElement;
    this.saveDesignBtn = this.root.querySelector('[data-act="save-design"]') as HTMLButtonElement;

    this.root.querySelector('.castle-builder-close')!.addEventListener('click', () => this.close());
    this.root.querySelector('.castle-builder-cancel')!.addEventListener('click', () => this.close());
    this.root.addEventListener('click', (e) => {
      if (e.target === this.root) this.close();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen) this.close();
    });
    this.canvas.addEventListener('pointerdown', (e) => this.onPlotTap(e));
    this.canvas.addEventListener('keydown', (e) => this.onPlotKey(e));
    this.modeTowerBtn.addEventListener('click', () => this.setMode('tower'));
    this.modeWallBtn.addEventListener('click', () => this.setMode('wall'));
    this.shapeRoundBtn.addEventListener('click', () => this.setShape('round'));
    this.shapeSquareBtn.addEventListener('click', () => this.setShape('square'));
    for (const b of this.sizeBtns) {
      b.addEventListener('click', () => this.setSize(Number(b.dataset.size) as CastleTowerSize));
    }
    this.moatBtn.addEventListener('click', () => this.toggleMoat());
    this.flagBtn.addEventListener('click', () => this.toggleFlag());
    this.removeBtn.addEventListener('click', () => this.removeSelected());
    for (const b of this.root.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
      b.addEventListener('click', () => this.applyPreset(b.dataset.preset!));
    }
    this.saveDesignBtn.addEventListener('click', () => void this.saveDesign());
    this.placeBtn.addEventListener('click', () => this.place());
    registerNavLayer({ el: this.root, label: 'castle-builder', isOpen: () => this.isOpen, close: () => this.close() });
  }

  get isOpen(): boolean {
    return this.root.classList.contains('open');
  }

  open(opts: CastleBuilderOpenOpts): void {
    this.onPlace = opts.onPlace;
    this.designs = opts.designs ?? null;
    this.working = loadCastleDesign() ?? keepCastleDesign();
    this.mode = 'tower';
    this.selected = this.working.towers.length ? 0 : null;
    this.wallFrom = null;
    const first = this.working.towers[0];
    this.nextShape = first?.shape ?? 'round';
    this.nextSize = first?.size ?? 2;
    // the saved designs show only while signed in; a stale name from the
    // last visit would overwrite that design on the next save
    this.nameInput.value = '';
    this.savedRow.classList.toggle('hidden', this.designs === null);
    this.savedListEl.classList.toggle('hidden', true);
    if (this.designs) void this.refreshSaved();
    this.root.classList.add('open');
    this.sync();
    this.canvas.focus({ preventScroll: true });
  }

  close(): void {
    this.root.classList.remove('open');
    this.onPlace = null;
  }

  // ---------------------------------------------------------- saved designs

  /** the player's saved designs, newest first; a failure leaves the device copy working */
  private async refreshSaved(): Promise<void> {
    if (!this.designs) return;
    try {
      const { designs } = await this.designs.list();
      this.saved = designs;
      this.syncSavedList();
    } catch {
      this.hintEl.textContent = 'Saved designs unavailable — check your connection and try again.';
    }
  }

  private syncSavedList(): void {
    this.savedListEl.replaceChildren();
    for (const d of this.saved) {
      const load = document.createElement('button');
      load.type = 'button';
      load.className = 'castle-builder-opt';
      load.textContent = d.name;
      load.addEventListener('click', () => this.loadSaved(d.id));
      this.savedListEl.appendChild(load);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'castle-builder-opt';
      del.textContent = '×';
      del.setAttribute('aria-label', `Delete ${d.name}`);
      del.addEventListener('click', () => void this.deleteSaved(d.id));
      this.savedListEl.appendChild(del);
    }
    this.savedListEl.classList.toggle('hidden', this.saved.length === 0);
  }

  /** tap a saved design: it becomes the working plot (and the device copy, as ever) */
  private loadSaved(id: string): void {
    const found = this.saved.find((d) => d.id === id);
    if (!found) return;
    this.working = {
      ...found.design,
      towers: found.design.towers.map((t) => ({ ...t })),
      walls: found.design.walls.map((w) => ({ ...w })),
    };
    this.selected = this.working.towers.length ? 0 : null;
    this.wallFrom = null;
    this.nameInput.value = found.name;
    this.changed();
    this.hintEl.textContent = `Loaded “${found.name}”.`;
  }

  private async saveDesign(): Promise<void> {
    if (!this.designs) return;
    const name = this.nameInput.value.trim();
    if (!name) {
      this.hintEl.textContent = 'Give the design a name first.';
      this.nameInput.focus();
      return;
    }
    if (validateCastleDesign(this.working).length > 0) {
      this.hintEl.textContent = 'Add a tower before saving the design.';
      return;
    }
    try {
      // saving a name already kept overwrites it, last write wins
      await this.designs.save(name, this.working);
      await this.refreshSaved();
      this.hintEl.textContent = `Saved “${name}” — it'll be here on your other devices.`;
    } catch {
      this.hintEl.textContent = 'Could not save the design — check your connection and try again.';
    }
  }

  private async deleteSaved(id: string): Promise<void> {
    if (!this.designs) return;
    const name = this.saved.find((d) => d.id === id)?.name ?? 'that design';
    try {
      await this.designs.remove(id);
      await this.refreshSaved();
      this.hintEl.textContent = `Deleted “${name}”.`;
    } catch {
      this.hintEl.textContent = 'Could not delete it — check your connection and try again.';
    }
  }

  // ---------------------------------------------------------- editing

  private setMode(mode: 'tower' | 'wall'): void {
    this.mode = mode;
    this.wallFrom = null;
    this.sync();
  }

  private setShape(shape: CastleShape): void {
    this.nextShape = shape;
    if (this.selected !== null) this.working.towers[this.selected].shape = shape;
    this.changed();
  }

  private setSize(size: CastleTowerSize): void {
    this.nextSize = size;
    if (this.selected !== null) this.working.towers[this.selected].size = size;
    this.changed();
  }

  private toggleMoat(): void {
    this.working.moat = !this.working.moat;
    this.changed();
  }

  private toggleFlag(): void {
    if (this.selected === null) return;
    this.working.flag = this.working.flag === this.selected ? null : this.selected;
    this.changed();
  }

  private removeSelected(): void {
    if (this.selected === null) return;
    const gone = this.selected;
    this.working = removeCastleTower(this.working, gone);
    this.selected = this.working.towers.length ? Math.min(gone, this.working.towers.length - 1) : null;
    this.changed();
  }

  /** Space: a tower in the middle of the plot — or the nearest free spot to it — with the chosen shape and size, selected so the arrows can nudge it straight away */
  private addTowerAtCentre(): void {
    const next = addCastleTower(this.working, 0.5, 0.5, this.nextShape, this.nextSize);
    if (next === null) {
      this.hintEl.textContent =
        this.working.towers.length >= CASTLE_DESIGN.maxTowers
          ? `Six towers at most — remove one to add another.`
          : `No room for another tower — nudge one away first.`;
      return;
    }
    this.working = next;
    this.selected = this.working.towers.length - 1;
    this.changed();
  }

  private applyPreset(id: string): void {
    if (id === 'new') this.working = blankCastleDesign();
    else this.working = CASTLE_PRESETS.find((p) => p.id === id)?.design() ?? keepCastleDesign();
    this.selected = this.working.towers.length ? 0 : null;
    this.wallFrom = null;
    const first = this.working.towers[0];
    if (first) {
      this.nextShape = first.shape;
      this.nextSize = first.size;
    }
    this.changed();
  }

  private onPlotTap(e: PointerEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * CANVAS;
    const y = ((e.clientY - rect.top) / rect.height) * CANVAS;
    this.tapPlot((x - MARGIN) / PLOT, (y - MARGIN) / PLOT);
  }

  /** a tap in plot units (0..1, 0..1); off-plot taps do nothing */
  private tapPlot(x: number, y: number): void {
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    const hit = this.towerAt(x, y);
    if (this.mode === 'wall') {
      if (hit === null) {
        this.wallFrom = null;
      } else if (this.wallFrom === null) {
        this.wallFrom = hit;
        this.selected = hit;
      } else if (this.wallFrom === hit) {
        this.wallFrom = null;
      } else {
        const a = Math.min(this.wallFrom, hit);
        const b = Math.max(this.wallFrom, hit);
        const at = this.working.walls.findIndex((w) => w.a === a && w.b === b);
        if (at >= 0) this.working.walls.splice(at, 1);
        else if (this.working.walls.length < CASTLE_DESIGN.maxWalls) this.working.walls.push({ a, b });
        this.wallFrom = null;
      }
      this.changed();
      return;
    }
    if (hit !== null) {
      this.selected = hit;
      const t = this.working.towers[hit];
      this.nextShape = t.shape;
      this.nextSize = t.size;
      this.sync();
      return;
    }
    if (this.working.towers.length >= CASTLE_DESIGN.maxTowers) {
      this.hintEl.textContent = `Six towers at most — remove one to add another.`;
      return;
    }
    // too close to another tower reads as a tap on it, not a new one
    for (const t of this.working.towers) {
      if (Math.hypot(t.x - x, t.y - y) < CASTLE_DESIGN.minTowerGap) return;
    }
    this.working.towers.push({ x, y, shape: this.nextShape, size: this.nextSize });
    this.selected = this.working.towers.length - 1;
    this.changed();
  }

  /** [ and ] move the selection between towers, wrapping at either end — like a tap, so the shape and size buttons follow the newly selected tower */
  private cycleSelection(dir: 'prev' | 'next'): void {
    const next = cycleCastleTowerSelection(this.working.towers.length, this.selected, dir);
    if (next === null || next === this.selected) return;
    this.selected = next;
    const t = this.working.towers[next];
    this.nextShape = t.shape;
    this.nextSize = t.size;
    this.sync();
  }

  /** Space adds a tower at the plot centre; [ and ] move the selection between towers; arrow keys nudge the selected tower, Delete takes it away */
  private onPlotKey(e: KeyboardEvent): void {
    // A closed builder must not eat keys: the plot keeps focus when the
    // builder closes under Escape (it only fades out), so without this
    // the arrows would stop panning the camera after the builder closed.
    if (!this.isOpen) return;
    if (e.key === ' ') {
      // Space, not Enter: the D-pad navigator takes Enter to activate the
      // focused control, so it never reaches the plot. Space belongs to
      // the plot even on repeat (no second tower): the repeat must not
      // leak to the camera's Space-pan either.
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      this.addTowerAtCentre();
      return;
    }
    if (e.key === '[' || e.key === ']') {
      // [ and ] are not arrows or Enter, so the D-pad navigator leaves
      // them alone — they reach the plot like Space does
      e.preventDefault();
      e.stopPropagation();
      this.cycleSelection(e.key === '[' ? 'prev' : 'next');
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      // preventDefault alone does not stop propagation: without
      // stopPropagation the key keeps bubbling to the window-level camera
      // handler, so nudging a tower also pans the beach behind the
      // builder. With no tower selected there is nothing to nudge, but
      // the key is still swallowed — the plot has focus, so the camera
      // must not move.
      e.preventDefault();
      e.stopPropagation();
      if (this.selected === null) return;
      const dir: CastleNudgeDir =
        e.key === 'ArrowLeft' ? 'left' : e.key === 'ArrowRight' ? 'right' : e.key === 'ArrowUp' ? 'up' : 'down';
      this.working = nudgeCastleTower(this.working, this.selected, dir);
      this.changed();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      this.removeSelected();
    }
  }

  private towerAt(x: number, y: number): number | null {
    let best: number | null = null;
    let bestD = Infinity;
    this.working.towers.forEach((t, i) => {
      const reach = towerRadiusM(t.size) / CASTLE_DESIGN.plotMeters + HIT_SLACK;
      const d = Math.hypot(t.x - x, t.y - y);
      if (d < reach && d < bestD) {
        best = i;
        bestD = d;
      }
    });
    return best;
  }

  /** every change: keep the design on this device, then redraw */
  private changed(): void {
    saveCastleDesign(this.working);
    this.sync();
  }

  private place(): void {
    if (!this.onPlace || validateCastleDesign(this.working).length > 0) return;
    const design = {
      ...this.working,
      towers: this.working.towers.map((t) => ({ ...t })),
      walls: this.working.walls.map((w) => ({ ...w })),
    };
    this.onPlace(design);
    this.close();
  }

  // ---------------------------------------------------------- drawing + state

  private sync(): void {
    const errors = validateCastleDesign(this.working);
    this.placeBtn.disabled = errors.length > 0;
    this.hintEl.textContent =
      errors.length > 0
        ? errors[0]
        : this.mode === 'wall'
          ? this.wallFrom === null
            ? 'Tap a tower, then another, to join them with a wall — or tap the same wall again to take it down.'
            : 'Now tap the tower to join it to.'
          : this.working.towers.length === 0
            ? 'Press Space to add a tower in the middle, or tap the sand.'
            : 'Tap the sand — or press Space — to add a tower, or tap a tower to select it and change it. Arrow keys nudge the selected tower; [ and ] move between towers; Delete removes it.';
    this.modeTowerBtn.classList.toggle('on', this.mode === 'tower');
    this.modeWallBtn.classList.toggle('on', this.mode === 'wall');
    this.modeTowerBtn.setAttribute('aria-pressed', String(this.mode === 'tower'));
    this.modeWallBtn.setAttribute('aria-pressed', String(this.mode === 'wall'));
    this.shapeRoundBtn.classList.toggle('on', this.nextShape === 'round');
    this.shapeSquareBtn.classList.toggle('on', this.nextShape === 'square');
    this.shapeRoundBtn.setAttribute('aria-pressed', String(this.nextShape === 'round'));
    this.shapeSquareBtn.setAttribute('aria-pressed', String(this.nextShape === 'square'));
    for (const b of this.sizeBtns) {
      const on = this.nextSize === Number(b.dataset.size);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    this.moatBtn.classList.toggle('on', this.working.moat);
    this.moatBtn.setAttribute('aria-pressed', String(this.working.moat));
    const row = this.root.querySelector('.castle-builder-selected') as HTMLDivElement;
    row.classList.toggle('hidden', this.selected === null);
    if (this.selected !== null) {
      const t = this.working.towers[this.selected];
      this.selectedEl.textContent = `Tower ${this.selected + 1} · ${t.shape === 'round' ? 'Round' : 'Square'} · ${
        t.size === 1 ? 'Small' : t.size === 2 ? 'Medium' : 'Large'
      }`;
      this.flagBtn.classList.toggle('on', this.working.flag === this.selected);
      this.flagBtn.setAttribute('aria-pressed', String(this.working.flag === this.selected));
    }
    this.draw();
  }

  private draw(): void {
    const c = this.ctx;
    const d = this.working;
    c.clearRect(0, 0, CANVAS, CANVAS);
    // the plot: sand, with a hairline edge
    c.fillStyle = '#ecd9a8';
    c.fillRect(MARGIN, MARGIN, PLOT, PLOT);
    c.strokeStyle = 'rgba(120, 90, 40, 0.35)';
    c.lineWidth = 2;
    c.strokeRect(MARGIN, MARGIN, PLOT, PLOT);
    // the moat: a dug ring, water in the ditch
    const ring = moatRingRadiusM(d);
    if (ring !== null) {
      c.beginPath();
      c.arc(px(0.5), py(0.5), (ring / CASTLE_DESIGN.plotMeters) * PLOT, 0, Math.PI * 2);
      c.strokeStyle = '#6f87a0';
      c.lineWidth = (CASTLE_DESIGN.moatWidth / CASTLE_DESIGN.plotMeters) * PLOT;
      c.stroke();
    }
    // walls: a ridge with a light top, crenellated by the bumps along it
    for (const w of d.walls) {
      const a = d.towers[w.a];
      const b = d.towers[w.b];
      if (!a || !b) continue;
      c.beginPath();
      c.moveTo(px(a.x), py(a.y));
      c.lineTo(px(b.x), py(b.y));
      c.strokeStyle = '#b98d4f';
      c.lineWidth = (CASTLE_DESIGN.wallHalfWidth * 2) / CASTLE_DESIGN.plotMeters * PLOT;
      c.lineCap = 'round';
      c.stroke();
      c.beginPath();
      c.moveTo(px(a.x), py(a.y));
      c.lineTo(px(b.x), py(b.y));
      c.strokeStyle = '#e9cf9c';
      c.lineWidth = 4;
      c.stroke();
    }
    // towers: a shaded mound, round or square
    d.towers.forEach((t, i) => {
      const r = (towerRadiusM(t.size) / CASTLE_DESIGN.plotMeters) * PLOT;
      const cx = px(t.x);
      const cy = py(t.y);
      const grad = c.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.1, cx, cy, r);
      grad.addColorStop(0, '#f4e2b0');
      grad.addColorStop(1, '#c9a05e');
      c.fillStyle = grad;
      c.beginPath();
      if (t.shape === 'round') c.arc(cx, cy, r, 0, Math.PI * 2);
      else c.roundRect(cx - r, cy - r, r * 2, r * 2, r * 0.25);
      c.fill();
      c.strokeStyle = 'rgba(120, 90, 40, 0.5)';
      c.lineWidth = 2;
      c.stroke();
      // the flag: a pole and a red pennant on the flagged tower
      if (d.flag === i) {
        c.beginPath();
        c.moveTo(cx, cy);
        c.lineTo(cx, cy - r - 26);
        c.strokeStyle = '#5a4632';
        c.lineWidth = 3;
        c.stroke();
        c.beginPath();
        c.moveTo(cx, cy - r - 26);
        c.lineTo(cx + 22, cy - r - 18);
        c.lineTo(cx, cy - r - 10);
        c.closePath();
        c.fillStyle = '#e0533f';
        c.fill();
      }
      // selection: a dashed ring; wall mode's first tower: a dotted one
      if (this.selected === i || this.wallFrom === i) {
        c.beginPath();
        c.arc(cx, cy, r + 8, 0, Math.PI * 2);
        c.strokeStyle = '#2e4a6b';
        c.lineWidth = 2;
        c.setLineDash(this.wallFrom === i ? [2, 6] : [6, 4]);
        c.stroke();
        c.setLineDash([]);
      }
    });
  }
}
