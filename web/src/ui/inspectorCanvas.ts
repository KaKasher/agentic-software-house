import { renderAsset1x } from '../engine/voxelProjector';
import type { DuckEntity, LoadedVoxelAsset } from '../types/studio';

const INSPECTOR_W = 256;
const INSPECTOR_H = 144;
const DEFAULT_YAW = 32;
const DEFAULT_PITCH = 24;
const MIN_PITCH = 14;
const MAX_PITCH = 60;
const SPIN_TICK_DEG = 28;

export interface InspectorCanvasCallbacks {
  onSpinTick?: () => void;
  onResetView?: () => void;
}

const BG_LAND_R = 247;
const BG_LAND_G = 244;
const BG_LAND_B = 236;
const BG_SWIM_R = 228;
const BG_SWIM_G = 245;
const BG_SWIM_B = 252;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function angularDistanceDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Live 1.0x crisp voxel preview canvas (256x144) inside the Duck Inspector Drawer.
 * Defaults to a calm isometric view (yaw 32°, pitch 24°) with optional drag-to-turn
 * and zero per-frame allocations.
 */
export class DuckInspectorCanvas {
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: InspectorCanvasCallbacks;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly imgData: ImageData;
  private readonly bgRgba: [number, number, number, number] = [
    BG_LAND_R,
    BG_LAND_G,
    BG_LAND_B,
    255,
  ];

  private yaw = DEFAULT_YAW;
  private pitch = DEFAULT_PITCH;
  private lastTickYaw = DEFAULT_YAW;
  private swimBlend = 0;
  private lastRenderMs = 0;
  private lastDuckId: string | null = null;

  private isDragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragYaw0 = DEFAULT_YAW;
  private dragPitch0 = DEFAULT_PITCH;

  // Render cache to avoid re-projecting identical frames when paused or between ticks
  private cachedAsset: LoadedVoxelAsset | undefined = undefined;
  private cachedAction = '';
  private cachedFrame = -1;
  private cachedYaw = Number.NaN;
  private cachedPitch = Number.NaN;
  private cachedBgKey = -1;
  private cachedShadow: 'ground' | 'water' | 'none' = 'none';

  constructor(canvas: HTMLCanvasElement, callbacks: InspectorCanvasCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.canvas.width = INSPECTOR_W;
    this.canvas.height = INSPECTOR_H;

    const ctx =
      this.canvas.getContext('2d', { alpha: false }) ?? this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('DuckInspectorCanvas: failed to acquire 2D canvas context');
    }
    this.ctx = ctx;
    this.ctx.imageSmoothingEnabled = false;
    this.imgData = this.ctx.createImageData(INSPECTOR_W, INSPECTOR_H);

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('dblclick', this.onDoubleClick);
  }

  public resetView(): void {
    this.yaw = DEFAULT_YAW;
    this.pitch = DEFAULT_PITCH;
    this.lastTickYaw = this.yaw;
  }

  public render(asset: LoadedVoxelAsset | undefined, duck: DuckEntity): void {
    const now = performance.now();
    const targetSwim = duck.action === 'swim' ? 1 : 0;

    if (this.lastDuckId !== duck.id) {
      this.lastDuckId = duck.id;
      this.swimBlend = targetSwim;
      this.lastRenderMs = now;
      if (!this.isDragging) {
        this.yaw = DEFAULT_YAW;
        this.pitch = DEFAULT_PITCH;
        this.lastTickYaw = this.yaw;
      }
      this.cachedFrame = -1;
    } else {
      const dt =
        this.lastRenderMs > 0
          ? Math.min(0.05, Math.max(0, (now - this.lastRenderMs) / 1000))
          : 0;
      this.lastRenderMs = now;
      if (this.swimBlend !== targetSwim) {
        this.swimBlend += (targetSwim - this.swimBlend) * Math.min(1, dt * 10);
        if (Math.abs(targetSwim - this.swimBlend) < 0.002) {
          this.swimBlend = targetSwim;
        }
      }
    }

    const bgR = Math.round(BG_LAND_R + (BG_SWIM_R - BG_LAND_R) * this.swimBlend);
    const bgG = Math.round(BG_LAND_G + (BG_SWIM_G - BG_LAND_G) * this.swimBlend);
    const bgB = Math.round(BG_LAND_B + (BG_SWIM_B - BG_LAND_B) * this.swimBlend);
    this.bgRgba[0] = bgR;
    this.bgRgba[1] = bgG;
    this.bgRgba[2] = bgB;
    this.bgRgba[3] = 255;

    const bgKey = (bgR << 16) | (bgG << 8) | bgB;

    if (!asset) {
      if (this.cachedAsset !== undefined || this.cachedBgKey !== bgKey) {
        this.fillBackdrop(bgR, bgG, bgB);
        this.ctx.putImageData(this.imgData, 0, 0);
        this.cachedAsset = undefined;
        this.cachedBgKey = bgKey;
        this.cachedFrame = -1;
      }
      return;
    }

    const actionName = asset.actions[duck.action] ? duck.action : 'idle';
    const frames = asset.actions[actionName];
    if (!frames || frames.length === 0) {
      return;
    }

    // duck.animTime is already accumulated in frame units by SandboxSimulation
    const rawFrame = Math.floor(duck.animTime);
    const frameIdx = ((rawFrame % frames.length) + frames.length) % frames.length;
    const shadowStyle: 'ground' | 'water' = duck.action === 'swim' ? 'water' : 'ground';

    if (
      this.cachedAsset === asset &&
      this.cachedAction === actionName &&
      this.cachedFrame === frameIdx &&
      this.cachedYaw === this.yaw &&
      this.cachedPitch === this.pitch &&
      this.cachedBgKey === bgKey &&
      this.cachedShadow === shadowStyle
    ) {
      return;
    }

    renderAsset1x(
      asset,
      actionName,
      frameIdx,
      this.yaw,
      this.pitch,
      this.imgData,
      this.bgRgba,
      shadowStyle
    );
    this.ctx.putImageData(this.imgData, 0, 0);

    this.cachedAsset = asset;
    this.cachedAction = actionName;
    this.cachedFrame = frameIdx;
    this.cachedYaw = this.yaw;
    this.cachedPitch = this.pitch;
    this.cachedBgKey = bgKey;
    this.cachedShadow = shadowStyle;
  }

  public dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
  }

  private fillBackdrop(r: number, g: number, b: number): void {
    const bytes = this.imgData.data;
    for (let i = 0; i < bytes.length; i += 4) {
      bytes[i] = r;
      bytes[i + 1] = g;
      bytes[i + 2] = b;
      bytes[i + 3] = 255;
    }
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    this.isDragging = true;
    this.dragStartX = e.clientX;
    this.dragStartY = e.clientY;
    this.dragYaw0 = this.yaw;
    this.dragPitch0 = this.pitch;
    this.lastTickYaw = this.yaw;
    this.canvas.setPointerCapture(e.pointerId);
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.isDragging) return;
    const dx = e.clientX - this.dragStartX;
    const dy = e.clientY - this.dragStartY;
    this.yaw = (((this.dragYaw0 + dx * 0.65) % 360) + 360) % 360;
    this.pitch = clamp(this.dragPitch0 + dy * 0.3, MIN_PITCH, MAX_PITCH);
    if (angularDistanceDeg(this.lastTickYaw, this.yaw) >= SPIN_TICK_DEG) {
      this.lastTickYaw = this.yaw;
      this.callbacks.onSpinTick?.();
    }
  };

  private readonly onPointerUp = (): void => {
    this.isDragging = false;
  };

  private readonly onDoubleClick = (): void => {
    this.resetView();
    this.callbacks.onResetView?.();
  };
}
