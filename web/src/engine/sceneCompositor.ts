import {
  ASSET_URLS,
  DYNAMIC_PROP_ANCHORS,
  FLOOR_Z,
  STUDIO_COLS,
  STUDIO_ROWS,
  TILE_VOX,
  WORKSTATIONS,
  buildAnimatedEnvPlacements,
  buildStaticStudioPlacements,
} from '../data/floorplan';
import type {
  AnimatedEnvPlacement,
  CameraPreset,
  DuckEntity,
  FloorStyle,
  HitResult,
  LoadedVoxelAsset,
  SceneSnapshot,
  StaticPlacement,
  VoxelBox,
} from '../types/studio';
import { CameraViewport, type WorldRect } from './cameraViewport';
import { PixelConfetti, drawDuckOverlay1x } from './pixelFx';
import type { VoxelAssetStore } from './voxelLoader';
import { DepthSpriteCache, type DepthSprite } from './voxelProjector';

export const CAMERA_YAWS: Record<CameraPreset, number> = {
  se: 45,
  sw: 135,
  nw: 225,
  ne: 315,
};

/** Native 1.0x voxel world buffer dimensions covering the full 16x12 studio loft */
export const STUDIO_CANVAS_W = 1080;
export const STUDIO_CANVAS_H = 660;

const SCALE = 1.0;
const PITCH_DEG = 26.565;
const PITCH_RAD = (PITCH_DEG * Math.PI) / 180;
const Y_SCALE = Math.sin(PITCH_RAD);
const Z_SCALE = Math.cos(PITCH_RAD);
const INV_Y_SCALE = 1.0 / Y_SCALE;
const INV_SCALE = 1.0 / SCALE;
const DEPTH_PER_DY = Z_SCALE * INV_Y_SCALE;

const ROOM_CX = STUDIO_COLS * TILE_VOX * 0.5;
const ROOM_CY = STUDIO_ROWS * TILE_VOX * 0.5;
const PX_C = 540;
const PY_C = 400;

const PIXEL_COUNT = STUDIO_CANVAS_W * STUDIO_CANVAS_H;
const NEG_INF_DEPTH = -1e9;
const CREASE_THRESH = 8.5 * SCALE; // Canonical 1.0x fofr.ai depth crease threshold
const FG_OUTLINE_THRESH = 3.0 * SCALE;
const ENV_PHASE_COUNT = 8;
const MAX_BAKED_PRESETS = 2;
const OVERLAY_PX_SCALE = 2;

const OUTLINE_R = 21;
const OUTLINE_G = 18;
const OUTLINE_B = 32;

const BASE_DUCK_FALLBACK_URL = '/assets/ducks/base/duck_voxels.json';
const CRT_GROUP_BASE = 30;
const DUCK_GROUP_BASE = 50;

interface PhaseBuffers {
  depBuf: Float32Array;
  palBuf: Uint8Array;
  assetIdxBuf: Int16Array;
  groupBuf: Int16Array;
  fxFlagBuf: Uint8Array;
}

interface BakedPreset {
  phases: PhaseBuffers[];
}

interface DuckOverlayRecord {
  duck: DuckEntity;
  sx: number;
  headTopY: number;
  depth: number;
  priority: number;
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function findSpriteTopSolidRow(sprite: DepthSprite): number {
  const { w, h, pal, fx } = sprite;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      if (pal[idx] !== 0 && fx[idx] === 0) {
        return y;
      }
    }
  }
  return 0;
}

/**
 * Full-bleed native 1.0x HTML5 Canvas 2D isometric voxel-stacking compositor.
 *
 * Renders the 16x12 studio loft at full 1.0x voxel resolution (1080x660 offscreen
 * buffer with transparent background) using 2-tier camera baking, cached depth
 * sprites, and visible-rect fofr.ai crease + #151220 1px silhouette post-pass,
 * then composites crisply onto a full-viewport canvas via CameraViewport pan & zoom.
 */
export class SceneCompositor {
  private readonly displayCanvas: HTMLCanvasElement;
  private readonly displayCtx: CanvasRenderingContext2D;
  private readonly offscreenCanvas: HTMLCanvasElement;
  private readonly offscreenCtx: CanvasRenderingContext2D;
  private readonly store: VoxelAssetStore;
  private readonly camera: CameraViewport;
  private readonly spriteCache = new DepthSpriteCache(3200);
  private readonly confetti = new PixelConfetti(STUDIO_CANVAS_W, STUDIO_CANVAS_H, 60);

  private staticPlacements: StaticPlacement[];
  private readonly animatedEnvPlacements: AnimatedEnvPlacement[];

  private preset: CameraPreset = 'se';
  private floorStyle: FloorStyle = 'oak_plank';
  private readonly bakedPresets: Partial<Record<CameraPreset, BakedPreset>> = {};
  private readonly bakeOrder: CameraPreset[] = [];

  // Working buffers for the active frame (reused every frame, zero GC)
  private readonly depBuf = new Float32Array(PIXEL_COUNT);
  private readonly palBuf = new Uint8Array(PIXEL_COUNT);
  private readonly assetIdxBuf = new Int16Array(PIXEL_COUNT);
  private readonly groupBuf = new Int16Array(PIXEL_COUNT);
  private readonly fxFlagBuf = new Uint8Array(PIXEL_COUNT);
  private readonly imgData: ImageData;

  // Flat palette & crease lookup tables indexed by assetIdx
  private readonly assetUrlToIdx = new Map<string, number>();
  private readonly palR: Uint8Array[] = [];
  private readonly palG: Uint8Array[] = [];
  private readonly palB: Uint8Array[] = [];
  private readonly creaseMaps: Uint8Array[] = [];

  // Duck hit-testing & overlay tracking
  private readonly duckGroupToId = new Map<number, string>();
  private readonly duckOverlays: DuckOverlayRecord[] = [];
  private lastTimeSec: number | null = null;

  constructor(displayCanvas: HTMLCanvasElement, store: VoxelAssetStore, camera?: CameraViewport) {
    this.displayCanvas = displayCanvas;
    const displayCtx = this.displayCanvas.getContext('2d', { alpha: false });
    if (!displayCtx) {
      throw new Error('SceneCompositor: failed to acquire display 2D context');
    }
    displayCtx.imageSmoothingEnabled = false;
    this.displayCtx = displayCtx;

    this.offscreenCanvas = document.createElement('canvas');
    this.offscreenCanvas.width = STUDIO_CANVAS_W;
    this.offscreenCanvas.height = STUDIO_CANVAS_H;
    const offCtx = this.offscreenCanvas.getContext('2d', { alpha: true });
    if (!offCtx) {
      throw new Error('SceneCompositor: failed to acquire offscreen 2D context');
    }
    offCtx.imageSmoothingEnabled = false;
    this.offscreenCtx = offCtx;

    this.imgData = offCtx.createImageData(STUDIO_CANVAS_W, STUDIO_CANVAS_H);
    this.store = store;
    this.camera = camera ?? new CameraViewport(STUDIO_CANVAS_W, STUDIO_CANVAS_H, 540, 352);

    this.staticPlacements = buildStaticStudioPlacements();
    this.animatedEnvPlacements = buildAnimatedEnvPlacements();
  }

  getCameraViewport(): CameraViewport {
    return this.camera;
  }

  getCameraPreset(): CameraPreset {
    return this.preset;
  }

  setCameraPreset(preset: CameraPreset): void {
    this.preset = preset;
  }

  getFloorStyle(): FloorStyle {
    return this.floorStyle;
  }

  setFloorStyle(style: FloorStyle): void {
    if (this.floorStyle === style) return;
    this.floorStyle = style;
    this.staticPlacements = buildStaticStudioPlacements(style);
    this.invalidateBake();
  }

  resizeDisplay(viewportW: number, viewportH: number, dpr = window.devicePixelRatio || 1): void {
    this.camera.resize(viewportW, viewportH, dpr);
    const backingW = Math.round(this.camera.viewportW * this.camera.dpr);
    const backingH = Math.round(this.camera.viewportH * this.camera.dpr);
    if (this.displayCanvas.width !== backingW || this.displayCanvas.height !== backingH) {
      this.displayCanvas.width = backingW;
      this.displayCanvas.height = backingH;
      this.displayCtx.imageSmoothingEnabled = false;
    }
  }

  invalidateBake(): void {
    delete this.bakedPresets.se;
    delete this.bakedPresets.sw;
    delete this.bakedPresets.nw;
    delete this.bakedPresets.ne;
    this.bakeOrder.length = 0;
    this.spriteCache.clear();
  }

  /**
   * Projects world voxel coordinates (wx, wy, wz) onto the native 1.0x
   * 1080x660 studio buffer using the active camera preset.
   */
  worldToScreen1x(wx: number, wy: number, wz: number): { sx: number; sy: number } {
    const yawRad = (CAMERA_YAWS[this.preset] * Math.PI) / 180;
    const cosC = Math.cos(yawRad);
    const sinC = Math.sin(yawRad);
    const ox = wx - ROOM_CX;
    const oy = wy - ROOM_CY;
    const camX = (ox * cosC - oy * sinC) * SCALE;
    const camY = (ox * sinC + oy * cosC) * SCALE;
    return {
      sx: PX_C + camX,
      sy: PY_C + camY * Y_SCALE - wz * SCALE * Z_SCALE,
    };
  }

  /**
   * Projects world voxel coordinates straight to browser client coordinates
   * through the active CameraViewport transform.
   */
  worldToClient(wx: number, wy: number, wz: number): { clientX: number; clientY: number } {
    const { sx, sy } = this.worldToScreen1x(wx, wy, wz);
    return this.camera.worldBufToClient(sx, sy, this.displayCanvas.getBoundingClientRect());
  }

  /**
   * Maps browser client coordinates through CameraViewport into the 1080x660
   * group buffer and tests for a duck (with a 6px fallback radius at 1.0x).
   */
  hitTest(canvasClientX: number, canvasClientY: number): HitResult {
    const rect = this.displayCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { kind: 'none', id: null };
    }

    const { bx, by } = this.camera.clientToWorldBuf(canvasClientX, canvasClientY, rect);
    const px = Math.floor(bx);
    const py = Math.floor(by);
    if (px < 0 || px >= STUDIO_CANVAS_W || py < 0 || py >= STUDIO_CANVAS_H) {
      return { kind: 'none', id: null };
    }

    const centerGroup = this.groupBuf[py * STUDIO_CANVAS_W + px];
    const directDuckId = this.duckGroupToId.get(centerGroup);
    if (directDuckId !== undefined) {
      return { kind: 'duck', id: directDuckId };
    }

    const RADIUS = 6;
    let bestDuckId: string | null = null;
    let bestDistSq = RADIUS * RADIUS + 1;
    let bestDepth = NEG_INF_DEPTH;

    const yMin = Math.max(0, py - RADIUS);
    const yMax = Math.min(STUDIO_CANVAS_H - 1, py + RADIUS);
    const xMin = Math.max(0, px - RADIUS);
    const xMax = Math.min(STUDIO_CANVAS_W - 1, px + RADIUS);

    for (let ny = yMin; ny <= yMax; ny++) {
      const dy = ny - py;
      const dy2 = dy * dy;
      const rowOff = ny * STUDIO_CANVAS_W;
      for (let nx = xMin; nx <= xMax; nx++) {
        const dx = nx - px;
        const distSq = dx * dx + dy2;
        if (distSq > RADIUS * RADIUS) continue;
        const idx = rowOff + nx;
        const duckId = this.duckGroupToId.get(this.groupBuf[idx]);
        if (duckId !== undefined) {
          const d = this.depBuf[idx];
          if (distSq < bestDistSq || (distSq === bestDistSq && d > bestDepth)) {
            bestDistSq = distSq;
            bestDepth = d;
            bestDuckId = duckId;
          }
        }
      }
    }

    if (bestDuckId !== null) {
      return { kind: 'duck', id: bestDuckId };
    }
    return { kind: 'none', id: null };
  }

  /**
   * 2-tier native 1.0x camera preset bake with LRU preset cap (max 2 angles in RAM).
   */
  bakeCameraPreset(preset: CameraPreset): void {
    if (this.bakedPresets[preset]) {
      // Refresh LRU recency
      const existingPos = this.bakeOrder.indexOf(preset);
      if (existingPos >= 0) {
        this.bakeOrder.splice(existingPos, 1);
      }
      this.bakeOrder.push(preset);
      return;
    }

    for (let i = 0; i < this.staticPlacements.length; i++) {
      if (!this.store.has(this.staticPlacements[i].assetUrl)) return;
    }
    for (let i = 0; i < this.animatedEnvPlacements.length; i++) {
      if (!this.store.has(this.animatedEnvPlacements[i].assetUrl)) return;
    }

    // Evict oldest preset before allocating a new 8-phase native 1.0x bake
    while (this.bakeOrder.length >= MAX_BAKED_PRESETS) {
      const oldest = this.bakeOrder.shift();
      if (oldest) {
        delete this.bakedPresets[oldest];
      }
    }

    const cameraYaw = CAMERA_YAWS[preset];
    const yawRad = (cameraYaw * Math.PI) / 180;
    const cosC = Math.cos(yawRad);
    const sinC = Math.sin(yawRad);

    const showNorthWall = cosC > 0;
    const showWestWall = sinC > 0;
    const showCornerWall = showNorthWall && showWestWall;

    const baseBuffers: PhaseBuffers = {
      depBuf: new Float32Array(PIXEL_COUNT),
      palBuf: new Uint8Array(PIXEL_COUNT),
      assetIdxBuf: new Int16Array(PIXEL_COUNT),
      groupBuf: new Int16Array(PIXEL_COUNT),
      fxFlagBuf: new Uint8Array(PIXEL_COUNT),
    };
    baseBuffers.depBuf.fill(NEG_INF_DEPTH);
    baseBuffers.assetIdxBuf.fill(-1);

    for (let i = 0; i < this.staticPlacements.length; i++) {
      const item = this.staticPlacements[i];
      if (item.groupId === 3) {
        if (item.action === 'corner') {
          if (!showCornerWall) continue;
        } else if (item.rotDeg === 0) {
          if (!showNorthWall) continue;
        } else if (item.rotDeg === 90) {
          if (!showWestWall) continue;
        }
      }

      const asset = this.store.get(item.assetUrl);
      if (!asset) continue;
      const frames = asset.actions[item.action];
      if (!frames || frames.length === 0) continue;
      const box = frames[item.frame % frames.length];
      const aIdx = this.registerAsset(asset);

      this.projectDirectIntoBuffers(
        baseBuffers,
        asset,
        aIdx,
        box,
        item.wx,
        item.wy,
        item.wz,
        item.rotDeg,
        item.groupId,
        yawRad,
        cosC,
        sinC
      );
    }

    const phases: PhaseBuffers[] = new Array<PhaseBuffers>(ENV_PHASE_COUNT);
    for (let phase = 0; phase < ENV_PHASE_COUNT; phase++) {
      const buf: PhaseBuffers = {
        depBuf: baseBuffers.depBuf.slice(),
        palBuf: baseBuffers.palBuf.slice(),
        assetIdxBuf: baseBuffers.assetIdxBuf.slice(),
        groupBuf: baseBuffers.groupBuf.slice(),
        fxFlagBuf: baseBuffers.fxFlagBuf.slice(),
      };

      for (let i = 0; i < this.animatedEnvPlacements.length; i++) {
        const item = this.animatedEnvPlacements[i];
        const asset = this.store.get(item.assetUrl);
        if (!asset) continue;
        const frames = asset.actions[item.action];
        if (!frames || frames.length === 0) continue;
        const frameIdx = (phase + item.frameOffset) % frames.length;
        const aIdx = this.registerAsset(asset);

        if (item.groupId === 2) {
          this.projectDirectIntoBuffers(
            buf,
            asset,
            aIdx,
            frames[frameIdx],
            item.wx,
            item.wy,
            item.wz,
            item.rotDeg,
            item.groupId,
            yawRad,
            cosC,
            sinC
          );
        } else {
          const sprite = this.spriteCache.getSprite(
            asset,
            item.action,
            frameIdx,
            cameraYaw - item.rotDeg,
            PITCH_DEG,
            SCALE
          );
          this.stampSpriteIntoBuffers(
            buf,
            sprite,
            aIdx,
            item.wx,
            item.wy,
            item.wz,
            item.groupId,
            cosC,
            sinC
          );
        }
      }

      phases[phase] = buf;
    }

    this.bakedPresets[preset] = { phases };
    this.bakeOrder.push(preset);
  }

  /**
   * Renders the native 1.0x studio scene into the offscreen buffer (restricted
   * to the visible viewport rectangle for blazing zoom speed) and composites it
   * onto the full-bleed warm drafting-mat display canvas.
   */
  render(snapshot: SceneSnapshot): void {
    const preset = this.preset;
    if (!this.bakedPresets[preset]) {
      this.bakeCameraPreset(preset);
    }

    // 1. Paint full-bleed sunlit architectural drafting mat backdrop
    this.paintStudioBackdrop();

    const baked = this.bakedPresets[preset];
    if (!baked) return;

    const phaseIdx =
      ((Math.floor(snapshot.timeSec * 5) % ENV_PHASE_COUNT) + ENV_PHASE_COUNT) % ENV_PHASE_COUNT;
    const phaseBuf = baked.phases[phaseIdx];

    this.depBuf.set(phaseBuf.depBuf);
    this.palBuf.set(phaseBuf.palBuf);
    this.assetIdxBuf.set(phaseBuf.assetIdxBuf);
    this.groupBuf.set(phaseBuf.groupBuf);
    this.fxFlagBuf.set(phaseBuf.fxFlagBuf);

    const activeBuffers: PhaseBuffers = {
      depBuf: this.depBuf,
      palBuf: this.palBuf,
      assetIdxBuf: this.assetIdxBuf,
      groupBuf: this.groupBuf,
      fxFlagBuf: this.fxFlagBuf,
    };

    const cameraYaw = CAMERA_YAWS[preset];
    const yawRad = (cameraYaw * Math.PI) / 180;
    const cosC = Math.cos(yawRad);
    const sinC = Math.sin(yawRad);

    // 2. Dynamic CRTs (6 workstations)
    const crtAsset = this.store.get(ASSET_URLS.crt);
    if (crtAsset) {
      const crtAssetIdx = this.registerAsset(crtAsset);
      const crtTick = Math.floor(snapshot.timeSec * 6);
      for (let i = 0; i < WORKSTATIONS.length; i++) {
        const ws = WORKSTATIONS[i];
        const state = snapshot.props.crtByDeskId[ws.id] ?? 'off';
        const frames = crtAsset.actions[state] ?? crtAsset.actions['off'];
        if (!frames || frames.length === 0) continue;
        const frame = ((crtTick % frames.length) + frames.length) % frames.length;
        const sprite = this.spriteCache.getSprite(
          crtAsset,
          state,
          frame,
          cameraYaw - ws.rotDeg,
          PITCH_DEG,
          SCALE
        );
        this.stampSpriteIntoBuffers(
          activeBuffers,
          sprite,
          crtAssetIdx,
          ws.wx,
          ws.wy,
          FLOOR_Z + 36,
          CRT_GROUP_BASE + i,
          cosC,
          sinC
        );
      }
    }

    // 3. Dynamic GPU Rack
    const gpuAsset = this.store.get(ASSET_URLS.gpuRack);
    if (gpuAsset) {
      const gpuIdx = this.registerAsset(gpuAsset);
      const state = snapshot.props.gpuRack;
      const frames = gpuAsset.actions[state] ?? gpuAsset.actions['idle'];
      if (frames && frames.length > 0) {
        const frame =
          ((Math.floor(snapshot.timeSec * 6) % frames.length) + frames.length) % frames.length;
        const anchor = DYNAMIC_PROP_ANCHORS.gpuRack;
        const sprite = this.spriteCache.getSprite(
          gpuAsset,
          state,
          frame,
          cameraYaw - anchor.rotDeg,
          PITCH_DEG,
          SCALE
        );
        this.stampSpriteIntoBuffers(
          activeBuffers,
          sprite,
          gpuIdx,
          anchor.wx,
          anchor.wy,
          anchor.wz,
          anchor.groupId,
          cosC,
          sinC
        );
      }
    }

    // 4. Dynamic Kanban Whiteboard
    const kanbanAsset = this.store.get(ASSET_URLS.kanban);
    if (kanbanAsset) {
      const kanbanIdx = this.registerAsset(kanbanAsset);
      const state = snapshot.props.kanban;
      const anchor = DYNAMIC_PROP_ANCHORS.kanban;
      const sprite = this.spriteCache.getSprite(
        kanbanAsset,
        state,
        0,
        cameraYaw - anchor.rotDeg,
        PITCH_DEG,
        SCALE
      );
      this.stampSpriteIntoBuffers(
        activeBuffers,
        sprite,
        kanbanIdx,
        anchor.wx,
        anchor.wy,
        anchor.wz,
        anchor.groupId,
        cosC,
        sinC
      );
    }

    // 5. Dynamic Espresso Coffee Bar
    const coffeeAsset = this.store.get(ASSET_URLS.coffee);
    if (coffeeAsset) {
      const coffeeIdx = this.registerAsset(coffeeAsset);
      const state = snapshot.props.coffee;
      const frames = coffeeAsset.actions[state] ?? coffeeAsset.actions['idle'];
      if (frames && frames.length > 0) {
        const frame =
          ((Math.floor(snapshot.timeSec * 7) % frames.length) + frames.length) % frames.length;
        const anchor = DYNAMIC_PROP_ANCHORS.coffee;
        const sprite = this.spriteCache.getSprite(
          coffeeAsset,
          state,
          frame,
          cameraYaw - anchor.rotDeg,
          PITCH_DEG,
          SCALE
        );
        this.stampSpriteIntoBuffers(
          activeBuffers,
          sprite,
          coffeeIdx,
          anchor.wx,
          anchor.wy,
          anchor.wz,
          anchor.groupId,
          cosC,
          sinC
        );
      }
    }

    // 6. All Ducks
    this.duckGroupToId.clear();
    this.duckOverlays.length = 0;

    for (let i = 0; i < snapshot.ducks.length; i++) {
      const duck = snapshot.ducks[i];
      const duckAsset =
        this.store.get(duck.profile.assetUrl) ?? this.store.get(BASE_DUCK_FALLBACK_URL);
      if (!duckAsset) continue;

      const duckAssetIdx = this.registerAsset(duckAsset);
      const frames = duckAsset.actions[duck.action] ?? duckAsset.actions['idle'];
      if (!frames || frames.length === 0) continue;

      const frame = ((Math.floor(duck.animTime) % frames.length) + frames.length) % frames.length;
      const effYaw = cameraYaw - duck.facingDeg;
      const sprite = this.spriteCache.getSprite(
        duckAsset,
        duck.action,
        frame,
        effYaw,
        PITCH_DEG,
        SCALE
      );

      const groupId = DUCK_GROUP_BASE + i;
      this.duckGroupToId.set(groupId, duck.id);

      const stamped = this.stampSpriteIntoBuffers(
        activeBuffers,
        sprite,
        duckAssetIdx,
        duck.wx,
        duck.wy,
        duck.wz,
        groupId,
        cosC,
        sinC
      );

      const topSolidRow = findSpriteTopSolidRow(sprite);
      const headTopY = stamped.dstY0 + topSolidRow;
      const isSelected = duck.id === snapshot.selectedDuckId;
      const isHovered = duck.id === snapshot.hoveredDuckId;

      this.duckOverlays.push({
        duck,
        sx: stamped.screenX,
        headTopY,
        depth: stamped.baseDepth,
        priority: isSelected ? 2 : isHovered ? 1 : 0,
      });
    }

    // 7. Visible-rect fofr.ai post-pass (depth crease > 8.5 + 1px #151220 outline, transparent BG)
    const vis = this.camera.getVisibleWorldRect(10);
    this.runPostPass(vis);

    // 8. Crisp 2x pixel-art overlays (bubbles, name pills, gold selection triangle)
    this.duckOverlays.sort((a, b) =>
      a.priority !== b.priority ? a.priority - b.priority : a.depth - b.depth
    );
    const imgBytes = this.imgData.data;
    for (let i = 0; i < this.duckOverlays.length; i++) {
      const ov = this.duckOverlays[i];
      drawDuckOverlay1x(
        imgBytes,
        STUDIO_CANVAS_W,
        STUDIO_CANVAS_H,
        ov.sx,
        ov.headTopY,
        ov.duck,
        ov.duck.id === snapshot.selectedDuckId,
        ov.duck.id === snapshot.hoveredDuckId,
        snapshot.timeSec,
        OVERLAY_PX_SCALE
      );
    }

    // 9. Celebration pixel confetti
    let dtSec = 0;
    if (this.lastTimeSec !== null && !snapshot.paused) {
      const delta = snapshot.timeSec - this.lastTimeSec;
      dtSec = delta > 0 && delta < 0.25 ? delta : 1 / 60;
    }
    this.lastTimeSec = snapshot.timeSec;
    this.confetti.updateAndDraw(
      imgBytes,
      STUDIO_CANVAS_W,
      STUDIO_CANVAS_H,
      snapshot.props.confettiActive,
      dtSec,
      snapshot.timeSec,
      OVERLAY_PX_SCALE
    );

    // 10. Upload only visible slice to offscreen canvas & blit crisply onto full-bleed viewport
    const sw = vis.x1 - vis.x0;
    const sh = vis.y1 - vis.y0;
    if (sw > 0 && sh > 0) {
      this.offscreenCtx.putImageData(this.imgData, 0, 0, vis.x0, vis.y0, sw, sh);

      const scale = this.camera.zoom * this.camera.dpr;
      const halfW = this.displayCanvas.width * 0.5;
      const halfH = this.displayCanvas.height * 0.5;
      const dx = Math.round(halfW + (vis.x0 - this.camera.centerX) * scale);
      const dy = Math.round(halfH + (vis.y0 - this.camera.centerY) * scale);
      const dw = Math.round(sw * scale);
      const dh = Math.round(sh * scale);

      this.displayCtx.imageSmoothingEnabled = false;
      this.displayCtx.drawImage(this.offscreenCanvas, vis.x0, vis.y0, sw, sh, dx, dy, dw, dh);
    }
  }

  /**
   * Paints the warm sunlit architectural drafting-mat backdrop, subtle world-anchored
   * blueprint dots (so panning feels grounded), and a soft cast shadow beneath the loft.
   */
  private paintStudioBackdrop(): void {
    const ctx = this.displayCtx;
    const W = this.displayCanvas.width;
    const H = this.displayCanvas.height;
    const dpr = this.camera.dpr;
    const scale = this.camera.zoom * dpr;
    const halfW = W * 0.5;
    const halfH = H * 0.5;

    // Warm sunlit drafting paper gradient anchored gently behind the studio loft
    const glowCx = halfW + (this.camera.homeCenterX - this.camera.centerX) * scale;
    const glowCy = halfH + (this.camera.homeCenterY - this.camera.centerY) * scale;
    const glowR = Math.max(W, H) * 0.78;
    const grad = ctx.createRadialGradient(glowCx, glowCy, glowR * 0.08, glowCx, glowCy, glowR);
    grad.addColorStop(0, '#eee7d6');
    grad.addColorStop(0.55, '#e2dac6');
    grad.addColorStop(1, '#d3c8b0');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // Subtle world-anchored drafting dot pattern (48-vox spacing)
    const gridWorldStep = 48;
    const screenStep = gridWorldStep * scale;
    if (screenStep >= 14) {
      const originX = halfW + (PX_C - this.camera.centerX) * scale;
      const originY = halfH + (PY_C - this.camera.centerY) * scale;
      const startX = ((originX % screenStep) + screenStep) % screenStep;
      const startY = ((originY % screenStep) + screenStep) % screenStep;
      const dotSize = Math.max(1, Math.round(1.5 * dpr));
      ctx.fillStyle = 'rgba(132, 118, 94, 0.24)';
      for (let y = startY; y < H; y += screenStep) {
        const ry = Math.round(y);
        for (let x = startX; x < W; x += screenStep) {
          ctx.fillRect(Math.round(x), ry, dotSize, dotSize);
        }
      }
    }

    // Soft grounded tabletop diorama shadow directly beneath the 16x12 floor slab
    const c0 = this.worldToScreen1x(0, 0, 0);
    const c1 = this.worldToScreen1x(STUDIO_COLS * TILE_VOX, 0, 0);
    const c2 = this.worldToScreen1x(STUDIO_COLS * TILE_VOX, STUDIO_ROWS * TILE_VOX, 0);
    const c3 = this.worldToScreen1x(0, STUDIO_ROWS * TILE_VOX, 0);
    const shadowShiftY = 14 * scale;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(halfW + (c0.sx - this.camera.centerX) * scale, halfH + (c0.sy - this.camera.centerY) * scale + shadowShiftY);
    ctx.lineTo(halfW + (c1.sx - this.camera.centerX) * scale, halfH + (c1.sy - this.camera.centerY) * scale + shadowShiftY);
    ctx.lineTo(halfW + (c2.sx - this.camera.centerX) * scale, halfH + (c2.sy - this.camera.centerY) * scale + shadowShiftY);
    ctx.lineTo(halfW + (c3.sx - this.camera.centerX) * scale, halfH + (c3.sy - this.camera.centerY) * scale + shadowShiftY);
    ctx.closePath();
    ctx.fillStyle = 'rgba(38, 30, 52, 0.13)';
    ctx.fill();
    ctx.restore();
  }

  private registerAsset(asset: LoadedVoxelAsset): number {
    const existing = this.assetUrlToIdx.get(asset.url);
    if (existing !== undefined) return existing;

    const idx = this.palR.length;
    const len = asset.palette.length;
    const rArr = new Uint8Array(len);
    const gArr = new Uint8Array(len);
    const bArr = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const c = asset.palette[i];
      rArr[i] = c[0];
      gArr[i] = c[1];
      bArr[i] = c[2];
    }

    this.palR.push(rArr);
    this.palG.push(gArr);
    this.palB.push(bArr);
    this.creaseMaps.push(asset.creaseMap);
    this.assetUrlToIdx.set(asset.url, idx);
    return idx;
  }

  private projectDirectIntoBuffers(
    target: PhaseBuffers,
    asset: LoadedVoxelAsset,
    aIdx: number,
    box: VoxelBox,
    wx: number,
    wy: number,
    wz: number,
    rotDeg: number,
    groupId: number,
    yawRad: number,
    cosC: number,
    sinC: number
  ): void {
    const { depBuf, palBuf, assetIdxBuf, groupBuf, fxFlagBuf } = target;
    const { x0, y0, z0, w: bw, l: bl, h: bh, data } = box;

    const rRad = (rotDeg * Math.PI) / 180;
    const effRad = yawRad - rRad;
    const cosT = Math.cos(effRad);
    const sinT = Math.sin(effRad);

    const ox = wx - ROOM_CX;
    const oy = wy - ROOM_CY;
    const baseCamX = (ox * cosC - oy * sinC) * SCALE;
    const baseCamY = (ox * sinC + oy * cosC) * SCALE;
    const baseScreenX = PX_C + baseCamX;
    const baseScreenY = PY_C + baseCamY * Y_SCALE - wz * SCALE * Z_SCALE;
    const baseDepth = baseCamY * Z_SCALE + wz * SCALE * Y_SCALE;

    const halfW = asset.voxW * 0.5;
    const halfL = asset.voxL * 0.5;
    const rxMin = x0 - halfW;
    const rxMax = x0 + bw - halfW;
    const ryMin = y0 - halfL;
    const ryMax = y0 + bl - halfL;

    let sxLo = STUDIO_CANVAS_W;
    let sxHi = -1;
    let syLo = STUDIO_CANVAS_H;
    let syHi = -1;

    for (let a = 0; a < 2; a++) {
      const cx = a === 0 ? rxMin : rxMax;
      for (let b = 0; b < 2; b++) {
        const cy = b === 0 ? ryMin : ryMax;
        const vx = (cx * cosT - cy * sinT) * SCALE;
        const vy = (cx * sinT + cy * cosT) * SCALE;
        const sx = baseScreenX + vx;
        if (sx < sxLo) sxLo = sx;
        if (sx > sxHi) sxHi = sx;
        const sy1 = baseScreenY + vy * Y_SCALE - z0 * SCALE * Z_SCALE;
        const sy2 = baseScreenY + vy * Y_SCALE - (z0 + bh) * SCALE * Z_SCALE;
        if (sy1 < syLo) syLo = sy1;
        if (sy1 > syHi) syHi = sy1;
        if (sy2 < syLo) syLo = sy2;
        if (sy2 > syHi) syHi = sy2;
      }
    }

    const ixMin = clampInt(Math.floor(sxLo) - 1, 0, STUDIO_CANVAS_W - 1);
    const ixMax = clampInt(Math.ceil(sxHi) + 1, 0, STUDIO_CANVAS_W - 1);
    const iyMin = clampInt(Math.floor(syLo) - 1, 0, STUDIO_CANVAS_H - 1);
    const iyMax = clampInt(Math.ceil(syHi) + 1, 0, STUDIO_CANVAS_H - 1);
    if (ixMin > ixMax || iyMin > iyMax) return;

    const sliceStride = bw * bl;
    const substeps = 2;
    const invSub = 1.0 / substeps;
    const fxStart = asset.fxStart;

    const vy00 = (rxMin * sinT + ryMin * cosT) * SCALE * Y_SCALE;
    const vy10 = (rxMax * sinT + ryMin * cosT) * SCALE * Y_SCALE;
    const vy01 = (rxMin * sinT + ryMax * cosT) * SCALE * Y_SCALE;
    const vy11 = (rxMax * sinT + ryMax * cosT) * SCALE * Y_SCALE;
    const minVy = Math.min(vy00, vy10, vy01, vy11);
    const maxVy = Math.max(vy00, vy10, vy01, vy11);

    for (let iz = 0; iz < bh; iz++) {
      const zWorld = z0 + iz;
      const zOffset = iz * sliceStride;
      for (let s = 0; s < substeps; s++) {
        const zEff = (zWorld + s * invSub) * SCALE;
        const zScreenShift = zEff * Z_SCALE;
        const zDepthTerm = zEff * Y_SCALE;
        const sy0 = clampInt(Math.floor(baseScreenY + minVy - zScreenShift) - 1, iyMin, iyMax);
        const sy1 = clampInt(Math.ceil(baseScreenY + maxVy - zScreenShift) + 1, iyMin, iyMax);

        for (let sy = sy0; sy <= sy1; sy++) {
          const ryScaled = ((sy + 0.5) - baseScreenY + zScreenShift) * INV_Y_SCALE;
          const depth = baseDepth + ryScaled * Z_SCALE + zDepthTerm;
          const ryVox = ryScaled * INV_SCALE;
          const baseYsin = ryVox * sinT + halfW;
          const baseYcos = ryVox * cosT + halfL;
          const rowOff = sy * STUDIO_CANVAS_W;

          for (let sx = ixMin; sx <= ixMax; sx++) {
            const pIdx = rowOff + sx;
            if (depth <= depBuf[pIdx]) continue;
            const rxVox = ((sx + 0.5) - baseScreenX) * INV_SCALE;
            const vx = Math.floor(rxVox * cosT + baseYsin) - x0;
            if (vx < 0 || vx >= bw) continue;
            const vy = Math.floor(-rxVox * sinT + baseYcos) - y0;
            if (vy < 0 || vy >= bl) continue;
            const pal = data[zOffset + vy * bw + vx];
            if (pal !== 0) {
              depBuf[pIdx] = depth;
              palBuf[pIdx] = pal;
              assetIdxBuf[pIdx] = aIdx;
              groupBuf[pIdx] = groupId;
              fxFlagBuf[pIdx] = pal >= fxStart ? 1 : 0;
            }
          }
        }
      }
    }
  }

  private stampSpriteIntoBuffers(
    target: PhaseBuffers,
    sprite: DepthSprite,
    aIdx: number,
    wx: number,
    wy: number,
    wz: number,
    groupId: number,
    cosC: number,
    sinC: number
  ): { screenX: number; dstY0: number; baseDepth: number } {
    const ox = wx - ROOM_CX;
    const oy = wy - ROOM_CY;
    const baseCamX = (ox * cosC - oy * sinC) * SCALE;
    const baseCamY = (ox * sinC + oy * cosC) * SCALE;
    const baseScreenX = PX_C + baseCamX;
    const baseScreenY = PY_C + baseCamY * Y_SCALE - wz * SCALE * Z_SCALE;
    const baseDepth = baseCamY * Z_SCALE + wz * SCALE * Y_SCALE;

    const roundX = Math.round(baseScreenX);
    const roundY = Math.round(baseScreenY);
    const dstX0 = roundX - sprite.anchorX;
    const dstY0 = roundY - sprite.anchorY;

    const effectiveBaseDepth = baseDepth + (roundY - baseScreenY) * DEPTH_PER_DY;

    const { w: sw, h: sh, relDep, pal: sPalBuf, fx: sFxBuf } = sprite;
    const lxStart = Math.max(0, -dstX0);
    const lxEnd = Math.min(sw - 1, STUDIO_CANVAS_W - 1 - dstX0);
    const lyStart = Math.max(0, -dstY0);
    const lyEnd = Math.min(sh - 1, STUDIO_CANVAS_H - 1 - dstY0);

    if (lxStart <= lxEnd && lyStart <= lyEnd) {
      const { depBuf, palBuf, assetIdxBuf, groupBuf, fxFlagBuf } = target;
      for (let ly = lyStart; ly <= lyEnd; ly++) {
        const srcRow = ly * sw;
        const dstRow = (dstY0 + ly) * STUDIO_CANVAS_W + dstX0;
        for (let lx = lxStart; lx <= lxEnd; lx++) {
          const sIdx = srcRow + lx;
          const sp = sPalBuf[sIdx];
          if (sp === 0) continue;
          const dIdx = dstRow + lx;
          const depth = effectiveBaseDepth + relDep[sIdx];
          if (depth > depBuf[dIdx]) {
            depBuf[dIdx] = depth;
            palBuf[dIdx] = sp;
            assetIdxBuf[dIdx] = aIdx;
            groupBuf[dIdx] = groupId;
            fxFlagBuf[dIdx] = sFxBuf[sIdx];
          }
        }
      }
    }

    return { screenX: roundX, dstY0, baseDepth };
  }

  /**
   * Executes the canonical 1.0x fofr.ai post-pass strictly inside the visible
   * rectangle `vis`, writing transparent alpha=0 for empty backdrop pixels.
   */
  private runPostPass(vis: WorldRect): void {
    const W = STUDIO_CANVAS_W;
    const H = STUDIO_CANVAS_H;
    const x0 = vis.x0;
    const x1 = vis.x1;
    const y0 = vis.y0;
    const y1 = vis.y1;

    const depBuf = this.depBuf;
    const palBuf = this.palBuf;
    const assetIdxBuf = this.assetIdxBuf;
    const groupBuf = this.groupBuf;
    const fxFlagBuf = this.fxFlagBuf;
    const rgba = this.imgData.data;
    const palR = this.palR;
    const palG = this.palG;
    const palB = this.palB;
    const creaseMaps = this.creaseMaps;

    for (let sy = y0; sy < y1; sy++) {
      const rowOff = sy * W;
      const hasUp = sy > 0;
      const hasDown = sy + 1 < H;

      for (let sx = x0; sx < x1; sx++) {
        const idx = rowOff + sx;
        const aIdx = assetIdxBuf[idx];
        const isSolid = aIdx >= 0 && fxFlagBuf[idx] === 0;
        const myDepth = depBuf[idx];
        const p = idx * 4;

        let outlineHit = false;
        let creaseHit = false;

        if (!isSolid) {
          if (sx > 0) {
            const n = idx - 1;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0 && depBuf[n] > myDepth) {
              outlineHit = true;
            }
          }
          if (!outlineHit && sx + 1 < W) {
            const n = idx + 1;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0 && depBuf[n] > myDepth) {
              outlineHit = true;
            }
          }
          if (!outlineHit && hasUp) {
            const n = idx - W;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0 && depBuf[n] > myDepth) {
              outlineHit = true;
            }
          }
          if (!outlineHit && hasDown) {
            const n = idx + W;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0 && depBuf[n] > myDepth) {
              outlineHit = true;
            }
          }
        } else {
          const myGroup = groupBuf[idx];
          const fgThresh = myDepth + FG_OUTLINE_THRESH;
          let maxSameGroupN = myDepth;

          if (sx > 0) {
            const n = idx - 1;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0) {
              const nGroup = groupBuf[n];
              const nDepth = depBuf[n];
              if (nGroup === myGroup) {
                if (nDepth > maxSameGroupN) maxSameGroupN = nDepth;
              } else if (nGroup >= 10 && nDepth > fgThresh) {
                outlineHit = true;
              }
            }
          }

          if (!outlineHit && sx + 1 < W) {
            const n = idx + 1;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0) {
              const nGroup = groupBuf[n];
              const nDepth = depBuf[n];
              if (nGroup === myGroup) {
                if (nDepth > maxSameGroupN) maxSameGroupN = nDepth;
              } else if (nGroup >= 10 && nDepth > fgThresh) {
                outlineHit = true;
              }
            }
          }

          if (!outlineHit && hasUp) {
            const n = idx - W;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0) {
              const nGroup = groupBuf[n];
              const nDepth = depBuf[n];
              if (nGroup === myGroup) {
                if (nDepth > maxSameGroupN) maxSameGroupN = nDepth;
              } else if (nGroup >= 10 && nDepth > fgThresh) {
                outlineHit = true;
              }
            }
          }

          if (!outlineHit && hasDown) {
            const n = idx + W;
            if (assetIdxBuf[n] >= 0 && fxFlagBuf[n] === 0) {
              const nGroup = groupBuf[n];
              const nDepth = depBuf[n];
              if (nGroup === myGroup) {
                if (nDepth > maxSameGroupN) maxSameGroupN = nDepth;
              } else if (nGroup >= 10 && nDepth > fgThresh) {
                outlineHit = true;
              }
            }
          }

          if (!outlineHit && maxSameGroupN - myDepth > CREASE_THRESH) {
            creaseHit = true;
          }
        }

        if (outlineHit) {
          rgba[p] = OUTLINE_R;
          rgba[p + 1] = OUTLINE_G;
          rgba[p + 2] = OUTLINE_B;
          rgba[p + 3] = 255;
        } else if (aIdx >= 0) {
          const pal = palBuf[idx];
          const finalPal = creaseHit ? creaseMaps[aIdx][pal] : pal;
          rgba[p] = palR[aIdx][finalPal];
          rgba[p + 1] = palG[aIdx][finalPal];
          rgba[p + 2] = palB[aIdx][finalPal];
          rgba[p + 3] = 255;
        } else {
          rgba[p] = 0;
          rgba[p + 1] = 0;
          rgba[p + 2] = 0;
          rgba[p + 3] = 0;
        }
      }
    }
  }
}
