/**
 * WebXR Phase 0 viewer (issue #264, docs/VR_PHASE0_SPIKE.md).
 *
 * Viewer only: put the existing beach in a Quest 3/3S headset, chair view
 * only. No digging, no UI rebuild, no shop, no diorama, no hand tracking,
 * no audio rework, no IAP, no store submission. Nothing in src/sim/,
 * server/ or src/ui/ is touched by this module.
 *
 * The headset owns the camera while a session runs: the flat
 * CameraController is suspended on entry and restored on exit, and the flat
 * screen-space Sky is hidden in favour of a world-direction sky dome.
 *
 * Perf gate settings (recorded with every measurement; never silently
 * lowered to pass): low grid 192², render scale 0.8, fixed foveation 0.5
 * (Babylon's normalized value for the audit's level 2), 72 Hz target.
 *
 * There is no Quest 3 on this machine, so the on-device numbers cannot be
 * measured here. The viewer logs frame timings so the GO/NO-GO gate can be
 * run on-device with the OVR Metrics Tool + these logs (see the spike doc).
 */

import type { Engine } from '@babylonjs/core/Engines/engine';
import { Effect } from '@babylonjs/core/Materials/effect';
import { ShaderMaterial } from '@babylonjs/core/Materials/shaderMaterial';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Ray } from '@babylonjs/core/Culling/ray';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import type { Scene } from '@babylonjs/core/scene';
import { WebXRControllerComponent } from '@babylonjs/core/XR/motionController/webXRControllerComponent';
import type { WebXRAbstractMotionController } from '@babylonjs/core/XR/motionController/webXRAbstractMotionController';
import { WebXRDefaultExperience } from '@babylonjs/core/XR/webXRDefaultExperience';
import type { WebXRInputSource } from '@babylonjs/core/XR/webXRInputSource';
import { WebXRState } from '@babylonjs/core/XR/webXRTypes';
import type { WebXRCamera } from '@babylonjs/core/XR/webXRCamera';

import { WORLD_SIZE_Z } from '../config';
import { CHAIR, type CameraController, type ViewMode } from '../input/cameraController';
import { reportError, reportEvent } from '../net/telemetry';
import type { Palette } from '../palette';
import type { Sky } from '../render/sky';

/** Exact perf-gate settings for Phase 0. Recorded with every measurement. */
export const XR_SETTINGS = {
  /** First framebuffer scale factor. No lower without documenting a cut. */
  renderScale: 0.8,
  /** Babylon normalized fixed foveation (0..1); 0.5 = the audit's level 2. */
  foveation: 0.5,
  /** Sim grid tier forced for the gate; the beach is reloaded at low grid. */
  gridTier: 'low' as const,
  /** Target refresh rate; the stretch goal is 90 Hz, not the gate. */
  targetFrameRate: 72,
} as const;

/** World directions + alphas for the dome, matching the flat sky at the same time of day. */
export interface XrSkyFrame {
  sunDir: [number, number, number];
  sunAlpha: number;
  moonDir: [number, number, number];
  moonAlpha: number;
  /** 0..1 star visibility (0 in daylight). */
  stars: number;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Where a controller ray lands on the sand: intersect the ray with the
 * horizontal plane at the ground height under the ray origin, then refine
 * with the ground height under the hit. Returns null when the ray points
 * up or the landing is beyond maxDist. Ground height is a lookup, not a
 * mesh pick: the sand mesh is not pickable and its displacement is
 * shader-side, so scene picking would be wrong here.
 */
export function landingFromRay(
  origin: { x: number; y: number; z: number },
  dir: { x: number; y: number; z: number },
  groundHeight: (x: number, z: number) => number,
  maxDist = 25,
): { x: number; z: number } | null {
  if (dir.y >= -1e-6) return null; // up or level: no landing
  const g0 = groundHeight(origin.x, origin.z);
  if (!Number.isFinite(g0)) return null;
  const t0 = (g0 - origin.y) / dir.y;
  if (t0 < 0 || t0 > maxDist) return null;
  let x = origin.x + dir.x * t0;
  let z = origin.z + dir.z * t0;
  // One refinement pass: the sand is not flat, so re-intersect at the hit's height.
  const g1 = groundHeight(x, z);
  if (!Number.isFinite(g1)) return null;
  const t1 = (g1 - origin.y) / dir.y;
  if (t1 < 0 || t1 > maxDist) return null;
  x = origin.x + dir.x * t1;
  z = origin.z + dir.z * t1;
  return { x, z };
}

/**
 * Max water depth at a seat, sampled at the centre and the four offset
 * points (same 5 samples as CameraController's private footWaterDepth).
 */
export function footWaterDepth(
  x: number,
  z: number,
  waterDepth: (x: number, z: number) => number,
): number {
  const m = CHAIR.waterMargin;
  return Math.max(
    waterDepth(x, z),
    waterDepth(x + m, z),
    waterDepth(x - m, z),
    waterDepth(x, z + m),
    waterDepth(x, z - m),
  );
}

export interface WalkBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/**
 * One walk step, mirroring CameraController.tryMoveChair: 0.25 m increments,
 * slide-along-wall fallbacks, same water/bounds rules. The caller keeps the
 * walker's height above the ground when the sand height changes.
 */
export function stepWalk(
  x: number,
  z: number,
  dx: number,
  dz: number,
  waterDepth: (x: number, z: number) => number,
  bounds: WalkBounds,
): { x: number; z: number } {
  const dist = Math.hypot(dx, dz);
  if (dist < 1e-6) return { x, z };
  const canStep = (tx: number, tz: number, curDepth: number): boolean => {
    if (tx < bounds.minX || tx > bounds.maxX || tz < bounds.minZ || tz > bounds.maxZ) return false;
    const targetDepth = footWaterDepth(tx, tz, waterDepth);
    return targetDepth <= CHAIR.maxWaterDepth || targetDepth < curDepth;
  };
  const steps = Math.max(1, Math.ceil(dist / 0.25));
  const sx = dx / steps;
  const sz = dz / steps;
  let cx = x;
  let cz = z;
  for (let i = 0; i < steps; i++) {
    const curDepth = footWaterDepth(cx, cz, waterDepth);
    const tx = Math.min(bounds.maxX, Math.max(bounds.minX, cx + sx));
    const tz = Math.min(bounds.maxZ, Math.max(bounds.minZ, cz + sz));
    if (canStep(tx, tz, curDepth)) {
      cx = tx;
      cz = tz;
    } else if (sx !== 0 && canStep(tx, cz, curDepth)) {
      cx = tx;
    } else if (sz !== 0 && canStep(cx, tz, curDepth)) {
      cz = tz;
    } else {
      break;
    }
  }
  return { x: cx, z: cz };
}

// ---------------------------------------------------------------------------
// Sky dome (replaces the flat screen-space Sky while in XR)
// ---------------------------------------------------------------------------

Effect.ShadersStore['xrSkyDomeVertexShader'] = /* glsl */ `
precision highp float;
attribute vec3 position;
uniform mat4 worldViewProjection;
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = worldViewProjection * vec4(position, 1.0);
}
`;

Effect.ShadersStore['xrSkyDomeFragmentShader'] = /* glsl */ `
precision highp float;
varying vec3 vDir;
uniform vec3 skyTop;
uniform vec3 skyBottom;
uniform vec3 fogCol;
uniform vec3 sunDir;
uniform vec3 sunCol;
uniform float sunAlpha;
uniform vec3 moonDir;
uniform vec3 moonCol;
uniform float moonAlpha;
uniform float stars;
float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  vec3 col = mix(fogCol, skyBottom, smoothstep(-0.08, 0.12, h));
  col = mix(col, skyTop, smoothstep(0.12, 0.65, h));
  col = mix(fogCol, col, smoothstep(-0.12, -0.02, h));
  float s = dot(d, normalize(sunDir));
  col += sunCol * (smoothstep(0.9993, 0.9997, s) * 0.95 + smoothstep(0.985, 0.999, s) * 0.25) * sunAlpha;
  float m = dot(d, normalize(moonDir));
  col += moonCol * (smoothstep(0.9995, 0.9998, m) * 0.95 + smoothstep(0.99, 0.999, m) * 0.2) * moonAlpha;
  if (stars > 0.01) {
    vec3 cell = floor(d * 180.0);
    float r = hash13(cell);
    float star = step(0.997, r) * stars;
    col += vec3(1.0, 1.0, 0.96) * star * smoothstep(0.1, 0.5, d.y);
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * A world-direction sky dome. Known difference from the flat sky for the
 * spike: no clouds (the flat sky draws them from a canvas texture), and the
 * moon is a full disc (the flat sky draws the phase). Same palette, same
 * sun/moon directions, same time of day.
 */
export class XrSkyDome {
  private readonly mat: ShaderMaterial;
  private readonly mesh: Mesh;
  private readonly tmpTop = new Color3(0, 0, 0);
  private readonly tmpBottom = new Color3(0, 0, 0);
  private readonly tmpFog = new Color3(0, 0, 0);
  private readonly tmpSunCol = new Color3(0, 0, 0);
  private readonly tmpSunDir = new Vector3(0, 1, 0);
  private readonly tmpMoonDir = new Vector3(0, -1, 0);

  constructor(scene: Scene) {
    this.mat = new ShaderMaterial('xrSkyDome', scene, 'xrSkyDome', {
      attributes: ['position'],
      uniforms: [
        'worldViewProjection',
        'skyTop',
        'skyBottom',
        'fogCol',
        'sunDir',
        'sunCol',
        'sunAlpha',
        'moonDir',
        'moonCol',
        'moonAlpha',
        'stars',
      ],
    });
    this.mesh = MeshBuilder.CreateSphere(
      'xrSkyDome',
      { diameter: 1800, segments: 32, sideOrientation: Mesh.BACKSIDE },
      scene,
    );
    this.mesh.material = this.mat;
    this.mesh.infiniteDistance = true;
    this.mesh.alwaysSelectAsActiveMesh = true;
    this.mesh.isPickable = false;
    this.mat.disableDepthWrite = true;
    this.mesh.setEnabled(false);
  }

  setEnabled(on: boolean): void {
    this.mesh.setEnabled(on);
  }

  update(palette: Palette, sky: XrSkyFrame): void {
    this.tmpTop.copyFromFloats(palette.skyTop[0], palette.skyTop[1], palette.skyTop[2]);
    this.tmpBottom.copyFromFloats(palette.skyBottom[0], palette.skyBottom[1], palette.skyBottom[2]);
    this.tmpFog.copyFromFloats(palette.fog[0], palette.fog[1], palette.fog[2]);
    this.tmpSunCol.copyFromFloats(palette.sun[0], palette.sun[1], palette.sun[2]);
    this.tmpSunDir.copyFromFloats(sky.sunDir[0], sky.sunDir[1], sky.sunDir[2]);
    this.tmpMoonDir.copyFromFloats(sky.moonDir[0], sky.moonDir[1], sky.moonDir[2]);
    this.mat.setColor3('skyTop', this.tmpTop);
    this.mat.setColor3('skyBottom', this.tmpBottom);
    this.mat.setColor3('fogCol', this.tmpFog);
    this.mat.setVector3('sunDir', this.tmpSunDir);
    this.mat.setColor3('sunCol', this.tmpSunCol);
    this.mat.setFloat('sunAlpha', sky.sunAlpha);
    this.mat.setVector3('moonDir', this.tmpMoonDir);
    this.mat.setColor3('moonCol', new Color3(0.96, 0.97, 1.0));
    this.mat.setFloat('moonAlpha', sky.moonAlpha);
    this.mat.setFloat('stars', sky.stars);
  }
}

// ---------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------

export interface XrViewerContext {
  engine: Engine;
  scene: Scene;
  cam: CameraController;
  sky: Sky;
  /** Current sim grid tier ('low' | 'medium' | 'high'), for the gate check. */
  tier: string;
  /** Root element for the Enter VR button. */
  uiRoot: HTMLElement;
}

export class XrViewer {
  /** True between the IN_XR and NOT_IN_XR state changes of a session. */
  inSession = false;

  private readonly ctx: XrViewerContext;
  private experience: WebXRDefaultExperience | null = null;
  private dome: XrSkyDome | null = null;
  private ring: Mesh | null = null;
  private prevMode: ViewMode | null = null;
  private entering = false;
  private enterAt = 0;
  private sessionStartAt = 0;
  private frameCount = 0;
  private frameMs = 0;
  private lastLogAt = 0;
  private readonly ray = new Ray(Vector3.Zero(), Vector3.Up());
  private squeezeSource: WebXRInputSource | null = null;
  private squeezeLanding: { x: number; z: number } | null = null;
  private thumbstick = { x: 0, y: 0 };

  constructor(ctx: XrViewerContext) {
    this.ctx = ctx;
  }

  /**
   * Add the Enter VR button once immersive-vr is supported. The button is
   * never added on a device without WebXR, so the flat smoke test sees no
   * change. The user must tap it; the app never auto-enters.
   */
  async maybeShowEnterButton(): Promise<void> {
    if (!(await isXrSupported())) return;
    const button = document.createElement('button');
    button.className = 'vr-enter';
    button.type = 'button';
    button.textContent = 'Enter VR';
    button.addEventListener('click', () => {
      void this.enter().catch((err) => {
        console.warn('[beech-xr] Enter VR failed', err);
        reportError('xr', err, { source: 'viewer.enter' });
      });
    });
    this.ctx.uiRoot.appendChild(button);
  }

  /**
   * Enter VR. If the sim is not on the low grid tier, reload once at low
   * grid instead of re-simming the beach mid-session; the store restores
   * the same beach on reload. Session end returns to the flat chair view,
   * same beach, same seat.
   */
  async enter(): Promise<void> {
    if (this.inSession || this.entering) return;
    if (this.ctx.tier !== XR_SETTINGS.gridTier) {
      const url = new URL(location.href);
      url.searchParams.set('quality', XR_SETTINGS.gridTier);
      location.replace(url.toString());
      return;
    }
    this.entering = true;
    try {
      const xr = await this.getExperience();
      const { cam } = this.ctx;
      this.prevMode = cam.mode;
      if (cam.mode !== 'chair' || cam.animating) cam.setMode('chair', false);
      this.enterAt = performance.now();
      try {
        await xr.baseExperience.enterXRAsync('immersive-vr', 'local-floor', undefined, {
          requiredFeatures: ['local-floor'],
        });
      } catch (err) {
        // Session never started: put the flat view back where it was.
        if (this.prevMode !== 'chair') cam.setMode(this.prevMode, false);
        this.prevMode = null;
        throw err;
      }
      const sm = xr.baseExperience.sessionManager;
      if (sm.supportedFrameRates?.includes(XR_SETTINGS.targetFrameRate)) {
        await sm.updateTargetFrameRate(XR_SETTINGS.targetFrameRate).catch(() => {
          /* 72 Hz request refused: the session still runs at its default rate. */
        });
      }
    } finally {
      this.entering = false;
    }
  }

  /** Update the sky dome (called from the flat render loop while in XR). */
  updateSky(palette: Palette, sky: XrSkyFrame): void {
    if (!this.inSession || !this.dome) return;
    this.dome.update(palette, sky);
  }

  private async getExperience(): Promise<WebXRDefaultExperience> {
    if (this.experience) return this.experience;
    const { scene } = this.ctx;
    const xr = await WebXRDefaultExperience.CreateAsync(scene, {
      // Viewer only: no teleportation, pointer selection, near interaction
      // or hand tracking. Teleport and walk are wired by hand below, using
      // the ground-height lookup (the sand mesh is not pickable).
      disableDefaultUI: true,
      disablePointerSelection: true,
      disableTeleportation: true,
      disableNearInteraction: true,
      disableHandTracking: true,
      uiOptions: {
        sessionMode: 'immersive-vr',
        referenceSpaceType: 'local-floor',
      },
      outputCanvasOptions: {
        canvasOptions: {
          framebufferScaleFactor: XR_SETTINGS.renderScale,
        },
      },
    });
    const sm = xr.baseExperience.sessionManager;
    if (sm.isFixedFoveationSupported) sm.fixedFoveation = XR_SETTINGS.foveation;
    xr.baseExperience.onStateChangedObservable.add((state) => {
      if (state === WebXRState.IN_XR) this.onSessionStart();
      else if (state === WebXRState.NOT_IN_XR) this.onSessionEnd();
    });
    xr.baseExperience.onInitialXRPoseSetObservable.add((camera) => this.alignFloor(camera));
    sm.onXRFrameObservable.add(() => this.onXRFrame());
    xr.input.onControllerAddedObservable.add((source) => this.watchController(source));
    xr.input.onControllerRemovedObservable.add((source) => {
      if (this.squeezeSource === source) {
        this.squeezeSource = null;
        this.squeezeLanding = null;
        this.ring?.setEnabled(false);
      }
    });
    this.experience = xr;
    return xr;
  }

  private getDome(): XrSkyDome {
    if (!this.dome) this.dome = new XrSkyDome(this.ctx.scene);
    return this.dome;
  }

  private getRing(): Mesh {
    if (this.ring) return this.ring;
    const ring = MeshBuilder.CreateTorus(
      'xrTeleportRing',
      { diameter: 0.7, thickness: 0.035, tessellation: 32 },
      this.ctx.scene,
    );
    const mat = new StandardMaterial('xrTeleportRingMat', this.ctx.scene);
    mat.emissiveColor = new Color3(1, 1, 1);
    mat.disableLighting = true;
    ring.material = mat;
    ring.rotation.x = Math.PI / 2;
    ring.isPickable = false;
    ring.setEnabled(false);
    this.ring = ring;
    return ring;
  }

  private onSessionStart(): void {
    this.inSession = true;
    this.sessionStartAt = performance.now();
    this.frameCount = 0;
    this.frameMs = 0;
    this.lastLogAt = performance.now();
    this.thumbstick = { x: 0, y: 0 };
    this.ctx.cam.suspendXR();
    this.ctx.sky.setEnabled(false);
    this.getDome().setEnabled(true);
    reportEvent('xr_session_start', {
      renderScale: XR_SETTINGS.renderScale,
      foveation: XR_SETTINGS.foveation,
      gridTier: this.ctx.tier,
      targetFrameRate: XR_SETTINGS.targetFrameRate,
    });
  }

  private onSessionEnd(): void {
    if (!this.inSession) return;
    const durationMs = this.sessionStartAt ? performance.now() - this.sessionStartAt : 0;
    this.inSession = false;
    this.squeezeSource = null;
    this.squeezeLanding = null;
    this.thumbstick = { x: 0, y: 0 };
    this.ring?.setEnabled(false);
    this.ctx.cam.resumeXR();
    if (this.prevMode && this.prevMode !== 'chair') this.ctx.cam.setMode(this.prevMode, false);
    this.prevMode = null;
    this.ctx.sky.setEnabled(true);
    this.dome?.setEnabled(false);
    reportEvent('xr_session_end', {
      durationMs: Math.round(durationMs),
      frames: this.frameCount,
    });
  }

  /**
   * First head-tracked pose: put the user's feet on the sand at the seat,
   * facing the sea. Babylon's WebXRCamera defines position.y as the GROUND
   * level before the first frame — setTransformationFromNonVRCamera forces
   * y = 0 ("set the ground level") and the first XR frame adds the
   * headset's real head height on top (position.y += _referencedPosition.y)
   * — so this must set the ground height only. Setting eye height here
   * would double-count head height and spawn the user ~1.6 m above the
   * sand. Do not read realWorldHeight here either: it is 0 until XR frames
   * flow, so it can only ever be the 1.6 fallback at this point. The gaze
   * target stays level with the ground (not at eye height) so the baked
   * reference-space offset faces the sea horizontally; the headset takes
   * over the eye height on the first frame. (Mid-session position writes
   * such as finishTeleport are unaffected: _firstFrame is false by then,
   * so setting eye height there is correct.)
   */
  private alignFloor(camera: WebXRCamera): void {
    const { cam } = this.ctx;
    const ground = cam.groundHeight(cam.seatX, cam.seatZ);
    const base = Number.isFinite(ground) ? ground : 0.8;
    camera.position.set(cam.seatX, base, cam.seatZ);
    camera.setTarget(new Vector3(cam.seatX, base, cam.seatZ - 10));
    if (this.enterAt) {
      const ms = Math.round(performance.now() - this.enterAt);
      console.info(`[beech-xr] first head-tracked frame after ${ms} ms`);
      reportEvent('xr_first_frame', { msToFirstFrame: ms });
    }
  }

  private onXRFrame(): void {
    if (!this.inSession || !this.experience) return;
    const dtMs = this.ctx.engine.getDeltaTime();
    this.frameCount++;
    this.frameMs += dtMs;
    this.logFrame();
    this.updateTeleportRing();
    this.applyThumbstickWalk(dtMs / 1000);
  }

  private logFrame(): void {
    const now = performance.now();
    if (now - this.lastLogAt < 5000) return;
    const avg = this.frameMs / Math.max(1, this.frameCount);
    const meta = {
      fps: Math.round((1000 / Math.max(0.01, avg)) * 10) / 10,
      avgMs: Math.round(avg * 100) / 100,
      frames: this.frameCount,
      meshes: this.ctx.scene.getActiveMeshes().length,
      engineFps: Math.round(this.ctx.engine.getFps() * 10) / 10,
      renderScale: XR_SETTINGS.renderScale,
      foveation: XR_SETTINGS.foveation,
      gridTier: this.ctx.tier,
    };
    console.info('[beech-xr]', JSON.stringify(meta));
    reportEvent('xr_frame', meta);
    this.frameCount = 0;
    this.frameMs = 0;
    this.lastLogAt = now;
  }

  private watchController(source: WebXRInputSource): void {
    const watch = (mc: WebXRAbstractMotionController): void => {
      const squeeze = mc.getComponentOfType(WebXRControllerComponent.SQUEEZE_TYPE);
      squeeze?.onButtonStateChangedObservable.add((c) => {
        if (!this.inSession) return;
        if (c.pressed) this.startTeleport(source);
        else this.finishTeleport();
      });
      const stick = mc.getComponentOfType(WebXRControllerComponent.THUMBSTICK_TYPE);
      stick?.onAxisValueChangedObservable.add((axes) => {
        if (!this.inSession) return;
        this.thumbstick = { x: axes.x, y: axes.y };
      });
    };
    if (source.motionController) watch(source.motionController);
    else source.onMotionControllerInitObservable.addOnce(watch);
  }

  private startTeleport(source: WebXRInputSource): void {
    this.squeezeSource = source;
    this.updateTeleportRing();
  }

  private finishTeleport(): void {
    if (this.squeezeSource && this.squeezeLanding) {
      const xrCamera = this.experience!.baseExperience.camera;
      const { cam } = this.ctx;
      const ground = cam.groundHeight(this.squeezeLanding.x, this.squeezeLanding.z);
      const eyeHeight = xrCamera.realWorldHeight > 0 ? xrCamera.realWorldHeight : 1.6;
      const eye = (Number.isFinite(ground) ? ground : 0.8) + eyeHeight;
      xrCamera.position.set(this.squeezeLanding.x, eye, this.squeezeLanding.z);
    }
    this.squeezeSource = null;
    this.squeezeLanding = null;
    this.ring?.setEnabled(false);
  }

  private updateTeleportRing(): void {
    if (!this.squeezeSource || !this.experience) return;
    this.squeezeSource.getWorldPointerRayToRef(this.ray, true);
    const landing = landingFromRay(
      this.ray.origin,
      this.ray.direction,
      this.ctx.cam.groundHeight,
    );
    this.squeezeLanding = landing;
    const ring = this.getRing();
    if (!landing) {
      ring.setEnabled(false);
      return;
    }
    const ground = this.ctx.cam.groundHeight(landing.x, landing.z);
    ring.position.set(landing.x, (Number.isFinite(ground) ? ground : 0.8) + 0.05, landing.z);
    ring.setEnabled(true);
  }

  /**
   * Thumbstick walk, mirroring the flat chair walk: 1.8 m/s max, same
   * water/bounds rules, height above the ground preserved across the sand.
   * The gamepad poll is skipped in XR (see main.ts), so the flat gamepad
   * path cannot fight the rig.
   */
  private applyThumbstickWalk(dt: number): void {
    const { x, y } = this.thumbstick;
    const deadZone = 0.12;
    const fwdAmt = -y; // gamepad convention: pushing up is -y
    const strafeAmt = x;
    if (Math.abs(fwdAmt) < deadZone && Math.abs(strafeAmt) < deadZone) return;
    if (!this.experience) return;
    const xrCamera = this.experience.baseExperience.camera;
    const fwd = this.ctx.cam.forward();
    const len = Math.hypot(fwd.x, fwd.z);
    if (len < 1e-6) return;
    const nx = fwd.x / len;
    const nz = fwd.z / len;
    const rx = -nz;
    const rz = nx;
    let mx = nx * fwdAmt + rx * strafeAmt;
    let mz = nz * fwdAmt + rz * strafeAmt;
    const mLen = Math.hypot(mx, mz);
    if (mLen > 1) {
      mx /= mLen;
      mz /= mLen;
    }
    const cur = xrCamera.position;
    const h0 = cur.y - this.ctx.cam.groundHeight(cur.x, cur.z);
    const next = stepWalk(cur.x, cur.z, mx * CHAIR.walkSpeed * dt, mz * CHAIR.walkSpeed * dt, this.ctx.cam.waterDepth, {
      minX: this.ctx.cam.minX + CHAIR.edgeMargin,
      maxX: this.ctx.cam.maxX - CHAIR.edgeMargin,
      minZ: -WORLD_SIZE_Z / 2 + CHAIR.edgeMargin,
      maxZ: this.ctx.cam.maxZ - CHAIR.edgeMargin,
    });
    const ground = this.ctx.cam.groundHeight(next.x, next.z);
    xrCamera.position.set(next.x, (Number.isFinite(ground) ? ground : 0.8) + (Number.isFinite(h0) ? h0 : 1.6), next.z);
  }
}

/** Whether this browser could enter an immersive-vr session at all. */
export async function isXrSupported(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('xr' in navigator)) return false;
  return navigator.xr?.isSessionSupported('immersive-vr').catch(() => false) ?? false;
}
