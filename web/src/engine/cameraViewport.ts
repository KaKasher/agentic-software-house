/**
 * Smooth full-bleed camera viewport controller for the native 1.0x voxel studio.
 * Handles cursor-centered wheel/pinch zoom, drag panning, soft world bounds,
 * duck-follow tracking, and exact client <-> world-buffer coordinate conversion.
 */

export interface WorldRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface CameraViewState {
  centerX: number;
  centerY: number;
  zoom: number;
  fitZoom: number;
  minZoom: number;
  maxZoom: number;
  zoomPercent: number;
  isDefaultView: boolean;
  followingDuckId: string | null;
}

const CONTENT_W = 980;
const CONTENT_H = 532;
const MAX_ZOOM = 4.5;
const FOLLOW_MIN_ZOOM = 2.25;
const DAMPING_RATE = 14;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export class CameraViewport {
  public readonly worldW: number;
  public readonly worldH: number;
  public readonly homeCenterX: number;
  public readonly homeCenterY: number;

  public viewportW = 1280;
  public viewportH = 720;
  public dpr = 1;

  public centerX: number;
  public centerY: number;
  public zoom = 1.35;

  private targetCenterX: number;
  private targetCenterY: number;
  private targetZoom = 1.35;

  private fitZoom = 1.35;
  private minZoom = 0.45;
  private hasInitialized = false;
  private followingDuckId: string | null = null;

  constructor(worldW: number, worldH: number, homeCenterX = worldW * 0.5, homeCenterY = worldH * 0.535) {
    this.worldW = worldW;
    this.worldH = worldH;
    this.homeCenterX = homeCenterX;
    this.homeCenterY = homeCenterY;
    this.centerX = homeCenterX;
    this.centerY = homeCenterY;
    this.targetCenterX = homeCenterX;
    this.targetCenterY = homeCenterY;
  }

  public resize(viewportW: number, viewportH: number, dpr = 1): void {
    const safeW = Math.max(240, Math.round(viewportW));
    const safeH = Math.max(200, Math.round(viewportH));
    const safeDpr = clamp(dpr || 1, 1, 2);

    const prevFit = this.fitZoom;
    this.viewportW = safeW;
    this.viewportH = safeH;
    this.dpr = safeDpr;

    const isMobile = safeW < 768;
    const availW = isMobile ? safeW - 14 : safeW * 0.94;
    const availH = isMobile ? Math.max(220, safeH - 220) : Math.max(280, (safeH - 116) * 0.96);

    const rawFit = Math.min(availW / CONTENT_W, availH / CONTENT_H);
    this.fitZoom = clamp(rawFit, 0.34, 2.2);
    this.minZoom = clamp(this.fitZoom * 0.72, 0.3, this.fitZoom);

    if (!this.hasInitialized) {
      this.hasInitialized = true;
      this.zoom = this.fitZoom;
      this.targetZoom = this.fitZoom;
      this.centerX = this.homeCenterX;
      this.centerY = this.homeCenterY;
      this.targetCenterX = this.homeCenterX;
      this.targetCenterY = this.homeCenterY;
    } else if (Math.abs(this.targetZoom - prevFit) < 0.04) {
      // Keep fit-view fitted smoothly across window resizes
      this.targetZoom = this.fitZoom;
      this.zoom = this.fitZoom;
    } else {
      this.targetZoom = clamp(this.targetZoom, this.minZoom, MAX_ZOOM);
      this.zoom = clamp(this.zoom, this.minZoom, MAX_ZOOM);
    }

    this.clampTargets();
  }

  public getFitZoom(): number {
    return this.fitZoom;
  }

  public getFollowingDuckId(): string | null {
    return this.followingDuckId;
  }

  public setFollowingDuckId(duckId: string | null): void {
    this.followingDuckId = duckId;
  }

  public resetView(immediate = false): void {
    this.followingDuckId = null;
    this.targetCenterX = this.homeCenterX;
    this.targetCenterY = this.homeCenterY;
    this.targetZoom = this.fitZoom;
    if (immediate) {
      this.centerX = this.targetCenterX;
      this.centerY = this.targetCenterY;
      this.zoom = this.targetZoom;
    }
  }

  public setViewImmediate(centerX: number, centerY: number, zoom: number): void {
    this.targetZoom = clamp(zoom, this.minZoom, MAX_ZOOM);
    this.zoom = this.targetZoom;
    this.targetCenterX = centerX;
    this.targetCenterY = centerY;
    this.clampTargets();
    this.centerX = this.targetCenterX;
    this.centerY = this.targetCenterY;
  }

  /**
   * Zooms smoothly around a specific browser client point so the pixel under
   * the user's cursor stays anchored in place.
   */
  public zoomAtClient(
    factor: number,
    clientX: number,
    clientY: number,
    canvasRect: DOMRect,
    immediate = false
  ): void {
    const newZoom = clamp(this.targetZoom * factor, this.minZoom, MAX_ZOOM);
    if (Math.abs(newZoom - this.targetZoom) < 1e-4) return;

    const relX = clientX - canvasRect.left - this.viewportW * 0.5;
    const relY = clientY - canvasRect.top - this.viewportH * 0.5;

    // Anchor world point under cursor using target state for silky rapid wheeling
    const worldX = this.targetCenterX + relX / this.targetZoom;
    const worldY = this.targetCenterY + relY / this.targetZoom;

    this.targetZoom = newZoom;
    this.targetCenterX = worldX - relX / newZoom;
    this.targetCenterY = worldY - relY / newZoom;
    this.clampTargets();

    if (immediate) {
      this.zoom = this.targetZoom;
      this.centerX = this.targetCenterX;
      this.centerY = this.targetCenterY;
    }
  }

  public zoomStep(direction: 1 | -1): void {
    const factor = direction > 0 ? 1.28 : 1 / 1.28;
    const nextZoom = clamp(this.targetZoom * factor, this.minZoom, MAX_ZOOM);
    this.targetZoom = nextZoom;
    this.clampTargets();
  }

  /**
   * Direct 1:1 drag pan in screen CSS pixels (cancels duck-follow immediately).
   */
  public panByScreenDelta(dxCss: number, dyCss: number): void {
    if (Math.abs(dxCss) > 0.01 || Math.abs(dyCss) > 0.01) {
      this.followingDuckId = null;
    }
    const worldDx = dxCss / this.zoom;
    const worldDy = dyCss / this.zoom;
    this.centerX -= worldDx;
    this.centerY -= worldDy;
    this.targetCenterX = this.centerX;
    this.targetCenterY = this.centerY;
    this.clampCurrentAndTarget();
  }

  /**
   * Smoothly focuses the camera on a world-buffer point (e.g. clicking a duck).
   * When the floating right Inspector Card is open on desktop, offsets slightly
   * left so the card never hides the focused duck.
   */
  public focusWorldPoint(
    bx: number,
    by: number,
    minZoom = 0,
    inspectorOpenDesktop = false
  ): void {
    const nextZoom = minZoom > 0 ? clamp(Math.max(this.targetZoom, minZoom), this.minZoom, MAX_ZOOM) : this.targetZoom;
    this.targetZoom = nextZoom;

    const screenOffsetX = inspectorOpenDesktop && this.viewportW >= 900 ? 140 : 0;
    this.targetCenterX = bx + screenOffsetX / nextZoom;
    this.targetCenterY = by;
    this.clampTargets();
  }

  /**
   * Updates smooth follow-duck tracking (called each frame when followingDuckId is set).
   */
  public updateFollowTarget(bx: number, by: number, inspectorOpenDesktop: boolean): void {
    const z = clamp(Math.max(this.targetZoom, FOLLOW_MIN_ZOOM), this.minZoom, MAX_ZOOM);
    this.targetZoom = z;
    const screenOffsetX = inspectorOpenDesktop && this.viewportW >= 900 ? 140 : 0;
    this.targetCenterX = bx + screenOffsetX / z;
    this.targetCenterY = by;
    this.clampTargets();
  }

  public update(dtSec: number): void {
    const dt = clamp(dtSec, 0, 0.05);
    const alpha = 1 - Math.exp(-DAMPING_RATE * dt);

    if (Math.abs(this.targetZoom - this.zoom) < 0.001) {
      this.zoom = this.targetZoom;
    } else {
      this.zoom += (this.targetZoom - this.zoom) * alpha;
    }

    if (Math.abs(this.targetCenterX - this.centerX) < 0.08) {
      this.centerX = this.targetCenterX;
    } else {
      this.centerX += (this.targetCenterX - this.centerX) * alpha;
    }

    if (Math.abs(this.targetCenterY - this.centerY) < 0.08) {
      this.centerY = this.targetCenterY;
    } else {
      this.centerY += (this.targetCenterY - this.centerY) * alpha;
    }
  }

  public clientToWorldBuf(
    clientX: number,
    clientY: number,
    canvasRect: DOMRect
  ): { bx: number; by: number } {
    const relX = clientX - canvasRect.left - this.viewportW * 0.5;
    const relY = clientY - canvasRect.top - this.viewportH * 0.5;
    return {
      bx: this.centerX + relX / this.zoom,
      by: this.centerY + relY / this.zoom,
    };
  }

  public worldBufToClient(
    bx: number,
    by: number,
    canvasRect: DOMRect
  ): { clientX: number; clientY: number } {
    return {
      clientX: canvasRect.left + this.viewportW * 0.5 + (bx - this.centerX) * this.zoom,
      clientY: canvasRect.top + this.viewportH * 0.5 + (by - this.centerY) * this.zoom,
    };
  }

  /**
   * Returns the integer sub-rectangle of the 1080x660 world buffer currently
   * visible on screen (with an 8px margin so rounded blits never clip edges).
   */
  public getVisibleWorldRect(pad = 8): WorldRect {
    const halfWorldW = (this.viewportW * 0.5) / this.zoom;
    const halfWorldH = (this.viewportH * 0.5) / this.zoom;
    const x0 = clamp(Math.floor(this.centerX - halfWorldW) - pad, 0, this.worldW);
    const y0 = clamp(Math.floor(this.centerY - halfWorldH) - pad, 0, this.worldH);
    const x1 = clamp(Math.ceil(this.centerX + halfWorldW) + pad, 0, this.worldW);
    const y1 = clamp(Math.ceil(this.centerY + halfWorldH) + pad, 0, this.worldH);
    return { x0, y0, x1, y1 };
  }

  public getState(): CameraViewState {
    const isDefaultZoom = Math.abs(this.targetZoom - this.fitZoom) < 0.03;
    const isDefaultPos =
      Math.hypot(this.targetCenterX - this.homeCenterX, this.targetCenterY - this.homeCenterY) < 6;
    return {
      centerX: this.centerX,
      centerY: this.centerY,
      zoom: this.zoom,
      fitZoom: this.fitZoom,
      minZoom: this.minZoom,
      maxZoom: MAX_ZOOM,
      zoomPercent: Math.round(this.zoom * 100),
      isDefaultView: isDefaultZoom && isDefaultPos && this.followingDuckId === null,
      followingDuckId: this.followingDuckId,
    };
  }

  private clampTargets(): void {
    const minX = 110;
    const maxX = this.worldW - 110;
    const minY = 90;
    const maxY = this.worldH - 70;
    this.targetCenterX = clamp(this.targetCenterX, minX, maxX);
    this.targetCenterY = clamp(this.targetCenterY, minY, maxY);
  }

  private clampCurrentAndTarget(): void {
    this.clampTargets();
    this.centerX = this.targetCenterX;
    this.centerY = this.targetCenterY;
  }
}
