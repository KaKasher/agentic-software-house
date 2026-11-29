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
  HitResult,
  LoadedVoxelAsset,
  SceneSnapshot,
  StaticPlacement,
  VoxelBox,
} from '../types/studio';
import { PixelConfetti, drawDuckOverlay1x } from './pixelFx';
import type { VoxelAssetStore } from './voxelLoader';
import { DepthSpriteCache, type DepthSprite } from './voxelProjector';

export const CAMERA_YAWS: Record<CameraPreset, number> = {
  se: 45,
  sw: 135,
  nw: 225,
  ne: 315,
};

export const STUDIO_CANVAS_W = 600;
export const STUDIO_CANVAS_H = 360;

const SCALE = 0.5;
const PITCH_DEG = 26.565;
const PITCH_RAD = (PITCH_DEG * Math.PI) / 180;
const Y_SCALE = Math.sin(PITCH_RAD);
const Z_SCALE = Math.cos(PITCH_RAD);
const INV_Y_SCALE = 1.0 / Y_SCALE;
const INV_SCALE = 1.0 / SCALE;
const DEPTH_PER_DY = Z_SCALE * INV_Y_SCALE;

const ROOM_CX = STUDIO_COLS * TILE_VOX * 0.5;
const ROOM_CY = STUDIO_ROWS * TILE_VOX * 0.5;
const PX_C = Math.floor(STUDIO_CANVAS_W * 0.5);
const PY_C = Math.floor(STUDIO_CANVAS_H * 0.57);

const PIXEL_COUNT = STUDIO_CANVAS_W * STUDIO_CANVAS_H;
const NEG_INF_DEPTH = -1e9;
const CREASE_THRESH = 8.5 * SCALE; // 4.25
const ENV_PHASE_COUNT = 8;

const BG_R = 24;
const BG_G = 21;
const BG_B = 34;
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
 * High-performance 60 FPS pure HTML5 Canvas 2D isometric voxel-stacking
 * compositor matching `render_layout_sketch.mjs` pixel-for-pixel.
 *
 * Uses 2-tier baking per camera preset (static room + 8 ambient water/foliage
 * phases) and cached depth-sprites for dynamic props and animated ducks.
 */
export class SceneCompositor {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly store: VoxelAssetStore;
  private readonly spriteCache = new DepthSpriteCache(3200);
  private readonly confetti = new PixelConfetti(STUDIO_CANVAS_W, STUDIO_CANVAS_H, 50);

  private readonly staticPlacements: StaticPlacement[];
  private readonly animatedEnvPlacements: AnimatedEnvPlacement[];

  private preset: CameraPreset = 'se';
  private readonly bakedPresets: Partial<Record<CameraPreset, BakedPreset>> = {};

  // Active working buffers for the current frame (reused every frame, zero GC)
  private readonly depBuf = new Float32Array(PIXEL_COUNT);
  private readonly palBuf = new Uint8Array(PIXEL_COUNT);
  private readonly assetIdxBuf = new Int16Array(PIXEL_COUNT);
  private readonly groupBuf = new Int16Array(PIXEL_COUNT);
  private readonly fxFlagBuf = new Uint8Array(PIXEL_COUNT);
  private readonly imgData: ImageData;

  // Flat palette & crease lookup registry indexed by assetIdx
  private readonly assetUrlToIdx = new Map<string, number>();
  private readonly palR: Uint8Array[] = [];
  private readonly palG: Uint8Array[] = [];
  private readonly palB: Uint8Array[] = [];
  private readonly creaseMaps: Uint8Array[] = [];

  // Duck hit-testing & overlay tracking
  private readonly duckGroupToId = new Map<number, string>();
  private readonly duckOverlays: DuckOverlayRecord[] = [];
  private lastTimeSec: number | null = null;

  constructor(canvas: HTMLCanvasElement, store: VoxelAssetStore) {
    this.canvas = canvas;
    if (this.canvas.width !== STUDIO_CANVAS_W) {
      this.canvas.width = STUDIO_CANVAS_W;
    }
    if (this.canvas.height !== STUDIO_CANVAS_H) {
      this.canvas.height = STUDIO_CANVAS_H;
    }

    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('SceneCompositor: failed to acquire 2D canvas rendering context');
    }
    ctx.imageSmoothingEnabled = false;
    this.ctx = ctx;
    this.store = store;

    this.imgData = ctx.createImageData(STUDIO_CANVAS_W, STUDIO_CANVAS_H);
    const bytes = this.imgData.data;
    for (let i = 0, p = 0; i < PIXEL_COUNT; i++, p += 4) {
      bytes[p] = BG_R;
      bytes[p + 1] = BG_G;
      bytes[p + 2] = BG_B;
      bytes[p + 3] = 255;
    }

    this.staticPlacements = buildStaticStudioPlacements();
    this.animatedEnvPlacements = buildAnimatedEnvPlacements();
  }

  getCameraPreset(): CameraPreset {
    return this.preset;
  }

  setCameraPreset(preset: CameraPreset): void {
    this.preset = preset;
  }

  /** Clears all baked presets and cached sprites (e.g. if assets are reloaded). */
  invalidateBake(): void {
    delete this.bakedPresets.se;
    delete this.bakedPresets.sw;
    delete this.bakedPresets.nw;
    delete this.bakedPresets.ne;
    this.spriteCache.clear();
  }

  /**
   * Projects world voxel coordinates (wx, wy, wz) onto the 1x 600x360 studio
   * buffer using the currently selected camera preset.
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
   * Maps browser client coordinates onto the 600x360 buffer and tests `groupBuf`
   * (with a 3px fallback radius for comfortable duck clicking).
   */
  hitTest(canvasClientX: number, canvasClientY: number): HitResult {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { kind: 'none', id: null };
    }

    const px = Math.floor(((canvasClientX - rect.left) / rect.width) * STUDIO_CANVAS_W);
    const py = Math.floor(((canvasClientY - rect.top) / rect.height) * STUDIO_CANVAS_H);
    if (px < 0 || px >= STUDIO_CANVAS_W || py < 0 || py >= STUDIO_CANVAS_H) {
      return { kind: 'none', id: null };
    }

    const centerGroup = this.groupBuf[py * STUDIO_CANVAS_W + px];
    const directDuckId = this.duckGroupToId.get(centerGroup);
    if (directDuckId !== undefined) {
      return { kind: 'duck', id: directDuckId };
    }

    // 3px radius fallback for forgiving click/hover on tiny 1x duck silhouettes
    const RADIUS = 3;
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
   * 2-tier camera preset bake (cached once per SE/SW/NW/NE quadrant):
   * 1. Projects all visible static room geometry (with automatic cutaway walls)
   *    into a base snapshot.
   * 2. Clones base buffers for phases 0..7 and composites animated pond water,
   *    cedar dock, lotus/cattails, and swaying Monstera plants.
   */
  bakeCameraPreset(preset: CameraPreset): void {
    if (this.bakedPresets[preset]) return;

    // Verify all required static & animated environment assets are loaded
    for (let i = 0; i < this.staticPlacements.length; i++) {
      if (!this.store.has(this.staticPlacements[i].assetUrl)) return;
    }
    for (let i = 0; i < this.animatedEnvPlacements.length; i++) {
      if (!this.store.has(this.animatedEnvPlacements[i].assetUrl)) return;
    }

    const cameraYaw = CAMERA_YAWS[preset];
    const yawRad = (cameraYaw * Math.PI) / 180;
    const cosC = Math.cos(yawRad);
    const sinC = Math.sin(yawRad);

    // Classic cutaway isometric walls: hide walls that sit in the camera foreground.
    // North wall (wy = -4, rotDeg = 0) is background iff cosC > 0 (SE & NE).
    // West wall  (wx = -4, rotDeg = 90) is background iff sinC > 0 (SE & SW).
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

    // Tier 1: Project static room, cutaway walls, desks, chairs & nap bench directly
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

    // Tier 2: Build 8 ambient animation phases onto cloned static buffers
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
          // Project tiled pond water directly at exact float coordinates for zero tile seams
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
          // Stamp discrete animated env props (dock, cattails, lotus, Monstera) via DepthSpriteCache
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
  }

  /**
   * Renders one complete 600x360 frame: copies the active ambient phase,
   * stamps dynamic CRTs, GPU rack, Kanban board, coffee bar, and all ducks,
   * executes the fofr.ai depth-crease + 1px silhouette outline post-pass,
   * composites 1x pixel-art bubbles/pills/confetti, and blits to the canvas.
   */
  render(snapshot: SceneSnapshot): void {
    const preset = this.preset;
    if (!this.bakedPresets[preset]) {
      this.bakeCameraPreset(preset);
    }

    const baked = this.bakedPresets[preset];
    if (!baked) {
      const bytes = this.imgData.data;
      for (let i = 0, p = 0; i < PIXEL_COUNT; i++, p += 4) {
        bytes[p] = BG_R;
        bytes[p + 1] = BG_G;
        bytes[p + 2] = BG_B;
        bytes[p + 3] = 255;
      }
      this.ctx.putImageData(this.imgData, 0, 0);
      return;
    }

    const phaseIdx = ((Math.floor(snapshot.timeSec * 5) % ENV_PHASE_COUNT) + ENV_PHASE_COUNT) % ENV_PHASE_COUNT;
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

    // 1. Dynamic CRTs (6 workstations)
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

    // 2. Dynamic GPU Rack
    const gpuAsset = this.store.get(ASSET_URLS.gpuRack);
    if (gpuAsset) {
      const gpuIdx = this.registerAsset(gpuAsset);
      const state = snapshot.props.gpuRack;
      const frames = gpuAsset.actions[state] ?? gpuAsset.actions['idle'];
      if (frames && frames.length > 0) {
        const frame = ((Math.floor(snapshot.timeSec * 6) % frames.length) + frames.length) % frames.length;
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

    // 3. Dynamic Kanban Whiteboard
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

    // 4. Dynamic Espresso Coffee Bar
    const coffeeAsset = this.store.get(ASSET_URLS.coffee);
    if (coffeeAsset) {
      const coffeeIdx = this.registerAsset(coffeeAsset);
      const state = snapshot.props.coffee;
      const frames = coffeeAsset.actions[state] ?? coffeeAsset.actions['idle'];
      if (frames && frames.length > 0) {
        const frame = ((Math.floor(snapshot.timeSec * 7) % frames.length) + frames.length) % frames.length;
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

    // 5. All Ducks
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

    // 6. Exact fofr.ai post-pass (depth crease > 4.25 + 1px #151220 silhouette outline)
    this.runPostPass();

    // 7. Crisp 1x pixel-art overlays (bubbles, name pills, selection triangle)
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
        snapshot.timeSec
      );
    }

    // 8. Celebration pixel confetti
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
      snapshot.timeSec
    );

    this.ctx.putImageData(this.imgData, 0, 0);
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

  /**
   * Direct floating-point voxel projection matching `render_layout_sketch.mjs`
   * lines 267-363 pixel-for-pixel (used for static room & tiled pond water).
   */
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

  /**
   * Stamps a pre-projected DepthSprite into the depth/palette/group buffers
   * with subpixel-corrected depth bias so contacts (CRTs on desks, duck feet
   * on floors/water) depth-sort with exact continuous precision.
   */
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

    // Compensate for integer Y snap so stamped depth matches exact float projection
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
   * Executes the exact fofr.ai post-pass from `render_layout_sketch.mjs`:
   * - Internal depth crease shading (`maxSameGroupN - myDepth > 4.25`)
   * - Crisp 1px `#151220` exterior & foreground-object silhouette outline
   *   (`nGroup >= 10 && nDepth > myDepth + 1.5`)
   */
  private runPostPass(): void {
    const W = STUDIO_CANVAS_W;
    const H = STUDIO_CANVAS_H;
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

    for (let sy = 0; sy < H; sy++) {
      const rowOff = sy * W;
      const hasUp = sy > 0;
      const hasDown = sy + 1 < H;

      for (let sx = 0; sx < W; sx++) {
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
          const fgThresh = myDepth + 1.5;
          let maxSameGroupN = myDepth;

          // Left neighbor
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

          // Right neighbor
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

          // Up neighbor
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

          // Down neighbor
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
          rgba[p] = BG_R;
          rgba[p + 1] = BG_G;
          rgba[p + 2] = BG_B;
          rgba[p + 3] = 255;
        }
      }
    }
  }
}
