// Pet Builder (docs/PET_BUILDER.md): one small modal sheet where a pet's
// look is picked — Body × Face × Detail × Palette, all valid by
// construction. Presets A (Chubby Coral) and C (Peachy Friend) first, then
// mix-your-own rows, a live diorama preview with a Day / Night-Rain toggle,
// Randomise, name + save. Free, reversible, skippable: closing without
// saving keeps the pet as it was.
//
// The preview is the real mesh (buildPetMesh), rebuilt on every tap, in a
// small Babylon scene — not a drawing of the pet. Per-option mesh
// thumbnails are not in v1: the live preview is the thumbnail.
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Engine } from '@babylonjs/core/Engines/engine';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Scene } from '@babylonjs/core/scene';

import { PET_PALETTES as PALETTE_TRIADS, type RGB } from '../palette';
import { registerNavLayer } from '../input/focusNav';
import { buildPetMesh } from '../render/animals';
import { petKind, type PetSpecies } from '../world/pets';
import {
  APPEARANCE_OPTIONS,
  classicAppearance,
  peachyAppearance,
  PET_PALETTES,
  sanitizeAppearance,
  type PetAppearance,
  type PetPaletteId,
} from '../world/petAppearance';

/** the Detail slot's name per species (docs/PET_BUILDER.md §4) */
const DETAIL_LABEL: Record<PetSpecies, string> = {
  octopus: 'Tentacles',
  crab: 'Claws',
  sandpiper: 'Wings and beak',
  seal: 'Spots',
  turtle: 'Shell',
  dolphin: 'Fin',
};

const PALETTE_LABEL: Record<PetPaletteId, string> = {
  coral: 'Coral',
  peach: 'Peach',
  apricot: 'Apricot',
  dune: 'Dune',
};

const rgbCss = (c: RGB): string => `#${c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;

export interface PetBuilderOpenOpts {
  species: PetSpecies;
  /** the pet's current look (null = Classic); the builder edits a copy */
  current: PetAppearance | null;
  name: string;
  /** called on Save; the caller does the API calls and refreshes the pet */
  onSave: (appearance: PetAppearance, name: string) => Promise<void>;
}

export class PetBuilder {
  private readonly root: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly nameInput: HTMLInputElement;
  private readonly saveBtn: HTMLButtonElement;
  private readonly errorEl: HTMLParagraphElement;
  private readonly presetA: HTMLButtonElement;
  private readonly presetC: HTMLButtonElement;
  private readonly randomBtn: HTMLButtonElement;
  private readonly dayBtn: HTMLButtonElement;
  private readonly nightBtn: HTMLButtonElement;
  private readonly rowsEl: HTMLDivElement;

  private species: PetSpecies = 'crab';
  private working: PetAppearance = classicAppearance('crab');
  private original: PetAppearance = classicAppearance('crab');
  private onSave: ((appearance: PetAppearance, name: string) => Promise<void>) | null = null;
  private busy = false;

  private engine: Engine | null = null;
  private scene: Scene | null = null;
  private mesh: Mesh | null = null;
  private mode: 'day' | 'night' = 'day';
  private raf = 0;
  private last = 0;
  /** preview turntable: the face starts toward the camera and the pet
   * sways gently left/right, so the face you're editing is toward you
   * the whole time (a full spin only shows the face a third of the time,
   * and the screenshot that started this fix caught it mid-turn) */
  private previewTime = 0;
  private angle = 0;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'pet-builder';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', 'Customize pet');
    this.root.innerHTML = `
      <div class="pet-builder-card">
        <button type="button" class="pet-builder-close" aria-label="Close">×</button>
        <h2>Customize your pet</h2>
        <canvas width="300" height="220" aria-label="Preview of your pet"></canvas>
        <div class="pet-builder-lights" role="group" aria-label="Preview lighting">
          <button type="button" class="pet-builder-light on" data-mode="day">Day</button>
          <button type="button" class="pet-builder-light" data-mode="night">Night rain</button>
        </div>
        <div class="pet-builder-presets" role="group" aria-label="Presets">
          <button type="button" class="pet-builder-preset"></button>
          <button type="button" class="pet-builder-preset"></button>
        </div>
        <div class="pet-builder-rows"></div>
        <button type="button" class="pet-builder-random">Randomize</button>
        <label class="pet-builder-name">Name
          <input type="text" maxlength="24" autocomplete="off" />
        </label>
        <p class="pet-builder-error" role="status"></p>
        <div class="pet-builder-actions">
          <button type="button" class="pet-builder-save">Save</button>
          <button type="button" class="pet-builder-cancel">Cancel</button>
        </div>
      </div>`;
    parent.appendChild(this.root);
    this.canvas = this.root.querySelector('canvas')!;
    this.nameInput = this.root.querySelector('.pet-builder-name input')!;
    this.saveBtn = this.root.querySelector('.pet-builder-save')!;
    this.errorEl = this.root.querySelector('.pet-builder-error')!;
    this.presetA = this.root.querySelectorAll('.pet-builder-preset')[0] as HTMLButtonElement;
    this.presetC = this.root.querySelectorAll('.pet-builder-preset')[1] as HTMLButtonElement;
    this.randomBtn = this.root.querySelector('.pet-builder-random')!;
    this.dayBtn = this.root.querySelector('[data-mode="day"]') as HTMLButtonElement;
    this.nightBtn = this.root.querySelector('[data-mode="night"]') as HTMLButtonElement;
    this.rowsEl = this.root.querySelector('.pet-builder-rows')!;
    this.presetA.textContent = 'Chubby Coral';
    this.presetC.textContent = 'Peachy Friend';

    this.root.querySelector('.pet-builder-close')!.addEventListener('click', () => this.close());
    this.root.querySelector('.pet-builder-cancel')!.addEventListener('click', () => this.close());
    this.root.addEventListener('click', (e) => {
      if (e.target === this.root) this.close();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen) this.close();
    });
    this.dayBtn.addEventListener('click', () => this.setMode('day'));
    this.nightBtn.addEventListener('click', () => this.setMode('night'));
    this.presetA.addEventListener('click', () => this.applyPreset(classicAppearance(this.species)));
    this.presetC.addEventListener('click', () => this.applyPreset(peachyAppearance(this.species)));
    this.randomBtn.addEventListener('click', () => this.randomise());
    this.saveBtn.addEventListener('click', () => void this.save());
    registerNavLayer({ el: this.root, label: 'pet-builder', isOpen: () => this.isOpen, close: () => this.close() });
  }

  get isOpen(): boolean {
    return this.root.classList.contains('open');
  }

  open(opts: PetBuilderOpenOpts): void {
    this.species = opts.species;
    this.original = sanitizeAppearance(opts.species, opts.current) ?? classicAppearance(opts.species);
    this.working = { ...this.original };
    this.onSave = opts.onSave;
    this.busy = false;
    this.errorEl.textContent = '';
    this.nameInput.value = opts.name;
    this.mode = 'day';
    this.setModeButtons();
    this.buildRows();
    this.root.classList.add('open');
    this.startPreview();
    this.nameInput.focus({ preventScroll: true });
  }

  close(): void {
    this.root.classList.remove('open');
    this.stopPreview();
    this.onSave = null;
  }

  // ---------------------------------------------------------- option rows

  private buildRows(): void {
    const opts = APPEARANCE_OPTIONS[this.species];
    this.rowsEl.innerHTML = '';
    const rows: { label: string; slot: 'body' | 'face' | 'detail' | 'palette'; ids: readonly string[] }[] = [
      { label: 'Body', slot: 'body', ids: opts.bodies },
      { label: 'Face', slot: 'face', ids: opts.faces },
      { label: DETAIL_LABEL[this.species], slot: 'detail', ids: opts.details },
      { label: 'Color', slot: 'palette', ids: PET_PALETTES },
    ];
    for (const row of rows) {
      const wrap = document.createElement('div');
      wrap.className = 'pet-builder-row';
      const label = document.createElement('span');
      label.className = 'pet-builder-row-label';
      label.textContent = row.label;
      wrap.appendChild(label);
      for (const id of row.ids) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pet-builder-opt';
        b.dataset.slot = row.slot;
        b.dataset.id = id;
        if (row.slot === 'palette') {
          const triad = PALETTE_TRIADS[this.species][id as PetPaletteId];
          const swatch = document.createElement('i');
          swatch.className = 'pet-builder-swatch';
          swatch.style.background = rgbCss(triad.body);
          b.append(swatch, document.createTextNode(PALETTE_LABEL[id as PetPaletteId]));
        } else {
          b.textContent = opts.labels[id] ?? id;
        }
        b.setAttribute('aria-pressed', String(this.working[row.slot] === id));
        b.classList.toggle('on', this.working[row.slot] === id);
        b.addEventListener('click', () => this.pick(row.slot, id));
        wrap.appendChild(b);
      }
      this.rowsEl.appendChild(wrap);
    }
  }

  private pick(slot: 'body' | 'face' | 'detail' | 'palette', id: string): void {
    this.working = { ...this.working, [slot]: id };
    this.markSelected();
    this.rebuildMesh();
  }

  private markSelected(): void {
    for (const b of this.rowsEl.querySelectorAll<HTMLButtonElement>('.pet-builder-opt')) {
      const on = this.working[b.dataset.slot as 'body' | 'face' | 'detail' | 'palette'] === b.dataset.id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  private applyPreset(appearance: PetAppearance): void {
    this.working = { ...appearance };
    this.markSelected();
    this.rebuildMesh();
  }

  private randomise(): void {
    const opts = APPEARANCE_OPTIONS[this.species];
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)];
    this.working = {
      v: 1,
      body: pick(opts.bodies),
      face: pick(opts.faces),
      detail: pick(opts.details),
      palette: pick(PET_PALETTES),
    };
    this.markSelected();
    this.rebuildMesh();
  }

  // ---------------------------------------------------------- preview

  private setMode(mode: 'day' | 'night'): void {
    this.mode = mode;
    this.setModeButtons();
    this.applyLights();
  }

  private setModeButtons(): void {
    this.dayBtn.classList.toggle('on', this.mode === 'day');
    this.nightBtn.classList.toggle('on', this.mode === 'night');
    this.dayBtn.setAttribute('aria-pressed', String(this.mode === 'day'));
    this.nightBtn.setAttribute('aria-pressed', String(this.mode === 'night'));
  }

  private startPreview(): void {
    this.stopPreview();
    this.engine = new Engine(this.canvas, true, { stencil: true });
    this.scene = new Scene(this.engine);
    // 3/4 front view like mockup A (docs/PET_BUILDER.md): a lower camera
    // than the top-down play camera, and the pet's face (+Z) turned
    // toward it. beta 1.15 ≈ 66° from vertical; the face-forward angle
    // follows from the camera azimuth: the face direction after
    // rotation.y = θ is (sin θ, cos θ) in (x, z), and the camera sits at
    // (cos α, sin α) in (x, z), so θ = atan2(cos α, sin α).
    const cameraAlpha = -1.1;
    const faceAngle = Math.atan2(Math.cos(cameraAlpha), Math.sin(cameraAlpha));
    new ArcRotateCamera('preview-cam', cameraAlpha, 1.15, 2.1, new Vector3(0, 0.18, 0), this.scene);
    new HemisphericLight('preview-hemi', new Vector3(0, 1, 0), this.scene);
    new DirectionalLight('preview-dir', new Vector3(-0.4, -1, 0.3), this.scene);
    // the diorama: sand under everything, water over it for sea pets
    const sand = MeshBuilder.CreateBox('preview-sand', { width: 1.9, height: 0.08, depth: 1.9 }, this.scene);
    sand.position.y = -0.05;
    const sandMat = new StandardMaterial('preview-sand-mat', this.scene);
    sandMat.diffuseColor = new Color3(0.85, 0.76, 0.6);
    sand.material = sandMat;
    if (petKind(this.species).habitat === 'sea') {
      const water = MeshBuilder.CreateBox('preview-water', { width: 1.9, height: 0.02, depth: 1.9 }, this.scene);
      // a shallow sheen over the sand: the preview scales every pet to the
      // same height, so the game's waterline (petKind().top) would drown it
      water.position.y = 0.03;
      const waterMat = new StandardMaterial('preview-water-mat', this.scene);
      waterMat.diffuseColor = new Color3(0.18, 0.44, 0.56);
      waterMat.alpha = 0.55;
      water.material = waterMat;
    }
    this.applyLights();
    this.rebuildMesh();
    this.previewTime = 0;
    this.angle = faceAngle;
    this.last = performance.now();
    const loop = (t: number) => {
      if (!this.isOpen || !this.engine || !this.scene) return;
      const dt = Math.min((t - this.last) / 1000, 0.1);
      this.last = t;
      // gentle sway around the face-forward angle (±0.5 rad), never a
      // full spin: the face stays toward the camera while the pet turns
      this.previewTime += dt;
      this.angle = faceAngle + 0.5 * Math.sin(this.previewTime * 0.5);
      if (this.mesh) this.mesh.rotation.y = this.angle;
      this.scene.render();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  private applyLights(): void {
    const scene = this.scene;
    if (!scene) return;
    const hemi = scene.getLightByName('preview-hemi') as HemisphericLight | null;
    const dir = scene.getLightByName('preview-dir') as DirectionalLight | null;
    if (this.mode === 'night') {
      // the rainy-night scene from the bug report: dark water, cool light
      scene.clearColor = new Color4(0.11, 0.17, 0.27, 1);
      if (hemi) {
        hemi.diffuse = new Color3(0.35, 0.44, 0.57);
        hemi.groundColor = new Color3(0.16, 0.18, 0.23);
        hemi.intensity = 0.5;
      }
      if (dir) {
        dir.diffuse = new Color3(0.6, 0.7, 0.85);
        dir.intensity = 0.35;
      }
    } else {
      scene.clearColor = new Color4(0.66, 0.85, 0.91, 1);
      if (hemi) {
        hemi.diffuse = new Color3(1, 0.97, 0.91);
        hemi.groundColor = new Color3(0.85, 0.76, 0.6);
        hemi.intensity = 0.9;
      }
      if (dir) {
        dir.diffuse = new Color3(1, 0.93, 0.8);
        dir.intensity = 0.8;
      }
    }
  }

  private rebuildMesh(): void {
    if (!this.scene) return;
    this.mesh?.dispose();
    this.mesh = buildPetMesh(this.scene, this.species, this.working);
    // the builders hand back a disabled mesh with no material (AnimalView
    // enables the one that's out and shares its shader); the preview shows
    // it lit by its own lights, flat-shaded from its vertex colours
    this.petMat ??= this.makePetMaterial();
    this.mesh.material = this.petMat;
    this.mesh.setEnabled(true);
    // normalise the preview size: every species reads at the same scale
    this.mesh.refreshBoundingInfo();
    const bounds = this.mesh.getBoundingInfo().boundingBox;
    const height = Math.max(bounds.maximum.y - bounds.minimum.y, 0.01);
    const s = 0.55 / height;
    this.mesh.scaling.setAll(Math.min(s, 2.5));
    this.mesh.position.y = -bounds.minimum.y * this.mesh.scaling.y;
    this.mesh.rotation.y = this.angle;
  }

  private petMat: StandardMaterial | null = null;

  private makePetMaterial(): StandardMaterial {
    const m = new StandardMaterial('preview-pet-mat', this.scene!);
    m.diffuseColor = new Color3(1, 1, 1);
    m.specularColor = new Color3(0.08, 0.08, 0.08);
    return m;
  }

  private stopPreview(): void {
    cancelAnimationFrame(this.raf);
    this.mesh?.dispose();
    this.mesh = null;
    this.petMat = null; // disposed with the scene
    this.scene?.dispose();
    this.scene = null;
    this.engine?.dispose();
    this.engine = null;
  }

  // ---------------------------------------------------------- save

  private async save(): Promise<void> {
    if (this.busy || !this.onSave) return;
    const name = this.nameInput.value.trim();
    this.busy = true;
    this.saveBtn.disabled = true;
    this.errorEl.textContent = '';
    try {
      await this.onSave({ ...this.working }, name);
      this.close();
    } catch (e) {
      this.errorEl.textContent = e instanceof Error ? e.message : 'Could not save.';
      this.saveBtn.disabled = false;
    } finally {
      this.busy = false;
    }
  }
}
