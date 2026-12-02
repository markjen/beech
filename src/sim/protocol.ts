import type { GridSpec } from '../config';
import type { BrushMode, CastleShape, SimFlags, SimStats } from './beachSim';
import type { CastleDesign } from '../world/castleDesign';
import type { ObjectState, PlacedObject } from './objects';
import type { UndoHistory } from './undoStack';

/** Config sections the debug panel may change live (they're mirrored into the worker). */
export type TunableSection = 'WATER' | 'SAND' | 'EROSION' | 'BRUSH' | 'WAVES';

/** Messages from the main thread to the simulation worker. */
export type ToWorker =
  | { type: 'init'; grid: GridSpec; seed: number; flags: Partial<SimFlags> }
  | { type: 'brush'; phase: 'start' | 'move'; x: number; y: number; r: number; mode: BrushMode }
  | { type: 'brush'; phase: 'end' | 'cancel' }
  | { type: 'castle'; x: number; y: number; shape: CastleShape }
  | { type: 'castle-design'; x: number; y: number; design: CastleDesign }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset' }
  | { type: 'flags'; flags: Partial<SimFlags> }
  | { type: 'pause'; paused: boolean }
  | { type: 'tune'; section: TunableSection; key: string; value: number }
  | { type: 'return'; buf?: Float32Array; objPos?: Float32Array }
  | { type: 'bench' }
  /** ask for the beach's sand (minus the rest beach) for saving; `history`: hand its undo history over too (it leaves the worker) */
  | { type: 'getSand'; id: number; history?: boolean }
  /** replace the sand with another beach, with that beach's own undo history. `grid`: that
   * beach's grid when it has a different number of sand rows inland (the sim is made again at that size) */
  | { type: 'setSand'; loadId?: number; grid?: GridSpec; delta: Float32Array; objects?: PlacedObject[]; cover?: Float32Array; history?: UndoHistory }
  /** replace the whole beach with an imported one, as one undo step */
  | { type: 'importBeach'; delta: Float32Array; objects: PlacedObject[]; cover?: Float32Array }
  /** put an inventory item on the beach (undoable). `group` ties placements
   * of one drag stroke together, so they undo and redo as one step. */
  | { type: 'placeObject'; obj: Omit<PlacedObject, 'id'>; group?: string }
  /** take one off again (undoable) */
  | { type: 'removeObject'; id: number }
  /** pick one up and put it down at (x, y) (undoable) */
  | { type: 'moveObject'; id: number; x: number; y: number }
  /** real-world sea state: diorama tide level (m) and swell multiplier */
  | { type: 'sea'; tide: number; waves: number };

export interface FrameInfo {
  /** sim time (s) */
  t: number;
  /** offshore sea surface (m) */
  eta: number;
  /** tide level (m) */
  tide: number;
  /** eased swell multiplier (the wave strength setting) */
  waveMul: number;
  undoCount: number;
  redoCount: number;
  digIntensity: number;
  /** water volume on the beach face (m^3) */
  swash: number;
  /** things on the beach, where they are now (kept up to date on the main thread from roster + objPos) */
  objects: ObjectState[];
  stats?: SimStats;
  tickMs: number;
}

/** Messages from the worker to the main thread. */
export type FromWorker =
  | { type: 'ready'; grid: GridSpec; rest: Float32Array; seed: number }
  /** the sim was made again at another depth (sand rows inland): its grid and rest beach */
  | { type: 'regrid'; grid: GridSpec; rest: Float32Array }
  | { type: 'bench'; msPerTickLow: number }
  /** an uncaught error inside the worker, reported from its own error
   * handler with the real stack: the `error` event fired at the Worker
   * object on the main thread carries `error: null` (WHATWG HTML spec),
   * so no stack can ever arrive through that path */
  | { type: 'worker-error'; message: string; stack?: string; filename?: string; lineno?: number; colno?: number }
  | { type: 'sand'; id: number; delta: Float32Array; objects: PlacedObject[]; cover?: Float32Array; history?: UndoHistory }
  | ({
      type: 'frame';
      buf: Float32Array;
      /** positions of everything on the beach, in roster order (POS_STRIDE floats each) */
      objPos: Float32Array;
      /** bumped when things are added or removed */
      rosterVersion: number;
      loadId: number;
      /** what's on the beach: only sent when rosterVersion changes */
      roster?: PlacedObject[];
      /** owned things the sea took since the last frame (they're gone from the roster: back in the bag) */
      lost?: PlacedObject[];
      /** footprints washed away since the last frame */
      washedFootprints?: boolean;
      /** things the vacuum swept up since the last frame */
      vacuumed?: PlacedObject[];
    } & Omit<FrameInfo, 'objects'>);
