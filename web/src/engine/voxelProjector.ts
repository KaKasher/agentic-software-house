import type { LoadedVoxelAsset, VoxelBox } from '../types/studio';

export interface DepthSprite {
  w: number;
  h: number;
  anchorX: number;
  anchorY: number;
  relDep: Float32Array;
  pal: Uint8Array;
  fx: Uint8Array;
}

const NEG_INF_DEPTH = -1e9;
const CREASE_THRESH_1X = 8.5;
const BG_LAND_1X: [number, number, number, number] = [247, 244, 236, 255];
const BG_SWIM_1X: [number, number, number, number] = [228, 245, 252, 255];
const SH_LAND_1X: readonly [number, number, number] = [223, 217, 204];
const SH_SWIM_1X: readonly [number, number, number] = [168, 224, 244];

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function resolveActionBox(
  asset: LoadedVoxelAsset,
  action: string,
  frameIdx: number
): { resolvedAction: string; safeFrame: number; box: VoxelBox } | null {
  let resolvedAction = action;
  let frames = asset.actions[resolvedAction];
  if (!frames || frames.length === 0) {
    if (asset.actions['idle'] && asset.actions['idle'].length > 0) {
      resolvedAction = 'idle';
      frames = asset.actions['idle'];
    } else {
      const firstKey = Object.keys(asset.actions)[0];
      if (!firstKey || asset.actions[firstKey].length === 0) return null;
      resolvedAction = firstKey;
      frames = asset.actions[firstKey];
    }
  }
  const safeFrame = ((Math.floor(frameIdx) % frames.length) + frames.length) % frames.length;
  return { resolvedAction, safeFrame, box: frames[safeFrame] };
}

/**
 * Bounded LRU cache of pre-projected depth sprites for mixel-free 2D canvas
 * compositing at arbitrary isometric scales and quantized 15-degree headings.
 */
export class DepthSpriteCache {
  private readonly maxEntries: number;
  private readonly cache = new Map<string, DepthSprite>();

  // Reusable scratch buffers grown on demand during sprite projection
  private scratchSize = 0;
  private scratchDep = new Float32Array(0);
  private scratchPal = new Uint8Array(0);
  private scratchFx = new Uint8Array(0);

  constructor(maxEntries = 3200) {
    this.maxEntries = Math.max(64, maxEntries);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }

  /**
   * Projects (or retrieves from LRU cache) a single voxel frame as a tightly
   * cropped DepthSprite using exact fofr.ai inverse-mapping math.
   */
  getSprite(
    asset: LoadedVoxelAsset,
    action: string,
    frameIdx: number,
    effYawDeg: number,
    pitchDeg: number,
    scale: number
  ): DepthSprite {
    const resolved = resolveActionBox(asset, action, frameIdx);
    if (!resolved) {
      return {
        w: 1,
        h: 1,
        anchorX: 0,
        anchorY: 0,
        relDep: new Float32Array([NEG_INF_DEPTH]),
        pal: new Uint8Array(1),
        fx: new Uint8Array(1),
      };
    }

    const { resolvedAction, safeFrame, box } = resolved;
    const normYaw = ((effYawDeg % 360) + 360) % 360;
    const qYaw = (Math.round(normYaw / 15) * 15) % 360;
    const pitchKey = Math.round(pitchDeg * 10);
    const key = `${asset.url}|${resolvedAction}|${safeFrame}|${qYaw}|${pitchKey}|${scale}`;

    const hit = this.cache.get(key);
    if (hit) {
      // Refresh LRU recency
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    const sprite = this.projectBox(asset, box, qYaw, pitchDeg, scale);

    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, sprite);
    return sprite;
  }

  private ensureScratch(needed: number): void {
    if (needed <= this.scratchSize) return;
    const nextSize = Math.max(needed, this.scratchSize * 2, 4096);
    this.scratchSize = nextSize;
    this.scratchDep = new Float32Array(nextSize);
    this.scratchPal = new Uint8Array(nextSize);
    this.scratchFx = new Uint8Array(nextSize);
  }

  private projectBox(
    asset: LoadedVoxelAsset,
    box: VoxelBox,
    effYawDeg: number,
    pitchDeg: number,
    scale: number
  ): DepthSprite {
    const effRad = (effYawDeg * Math.PI) / 180;
    const pitchRad = (pitchDeg * Math.PI) / 180;
    const cosT = Math.cos(effRad);
    const sinT = Math.sin(effRad);
    const yScale = Math.sin(pitchRad);
    const zScale = Math.cos(pitchRad);

    const { x0, y0, z0, w: bw, l: bl, h: bh, data } = box;
    const halfW = asset.voxW * 0.5;
    const halfL = asset.voxL * 0.5;
    const rxMin = x0 - halfW;
    const rxMax = x0 + bw - halfW;
    const ryMin = y0 - halfL;
    const ryMax = y0 + bl - halfL;

    let sxLo = Infinity;
    let sxHi = -Infinity;
    let syLo = Infinity;
    let syHi = -Infinity;

    const cornersX = [rxMin, rxMax];
    const cornersY = [ryMin, ryMax];
    for (let a = 0; a < 2; a++) {
      const cx = cornersX[a];
      for (let b = 0; b < 2; b++) {
        const cy = cornersY[b];
        const vx = (cx * cosT - cy * sinT) * scale;
        const vy = (cx * sinT + cy * cosT) * scale;
        if (vx < sxLo) sxLo = vx;
        if (vx > sxHi) sxHi = vx;
        const sy1 = vy * yScale - z0 * scale * zScale;
        const sy2 = vy * yScale - (z0 + bh) * scale * zScale;
        if (sy1 < syLo) syLo = sy1;
        if (sy1 > syHi) syHi = sy1;
        if (sy2 < syLo) syLo = sy2;
        if (sy2 > syHi) syHi = sy2;
      }
    }

    const minPx = Math.floor(sxLo) - 1;
    const maxPx = Math.ceil(sxHi) + 1;
    const minPy = Math.floor(syLo) - 1;
    const maxPy = Math.ceil(syHi) + 1;
    const fullW = Math.max(1, maxPx - minPx + 1);
    const fullH = Math.max(1, maxPy - minPy + 1);
    const fullAnchorX = -minPx;
    const fullAnchorY = -minPy;
    const total = fullW * fullH;

    this.ensureScratch(total);
    const depBuf = this.scratchDep;
    const palBuf = this.scratchPal;
    const fxBuf = this.scratchFx;
    depBuf.fill(NEG_INF_DEPTH, 0, total);
    palBuf.fill(0, 0, total);
    fxBuf.fill(0, 0, total);

    const sliceStride = bw * bl;
    const invYScale = 1.0 / yScale;
    const invScale = 1.0 / scale;
    const substeps = 2;
    const invSub = 1.0 / substeps;
    const fxStart = asset.fxStart;

    const vy00 = (rxMin * sinT + ryMin * cosT) * scale * yScale;
    const vy10 = (rxMax * sinT + ryMin * cosT) * scale * yScale;
    const vy01 = (rxMin * sinT + ryMax * cosT) * scale * yScale;
    const vy11 = (rxMax * sinT + ryMax * cosT) * scale * yScale;
    const minVy = Math.min(vy00, vy10, vy01, vy11);
    const maxVy = Math.max(vy00, vy10, vy01, vy11);

    let cropMinX = fullW;
    let cropMaxX = -1;
    let cropMinY = fullH;
    let cropMaxY = -1;

    for (let iz = 0; iz < bh; iz++) {
      const zWorld = z0 + iz;
      const zOffset = iz * sliceStride;
      for (let s = 0; s < substeps; s++) {
        const zEff = (zWorld + s * invSub) * scale;
        const zScreenShift = zEff * zScale;
        const zDepthTerm = zEff * yScale;
        const sy0 = clampInt(Math.floor(fullAnchorY + minVy - zScreenShift) - 1, 0, fullH - 1);
        const sy1 = clampInt(Math.ceil(fullAnchorY + maxVy - zScreenShift) + 1, 0, fullH - 1);

        for (let sy = sy0; sy <= sy1; sy++) {
          const ryScaled = ((sy + 0.5) - fullAnchorY + zScreenShift) * invYScale;
          const relDep = ryScaled * zScale + zDepthTerm;
          const ryVox = ryScaled * invScale;
          const baseYsin = ryVox * sinT + halfW;
          const baseYcos = ryVox * cosT + halfL;
          const rowOff = sy * fullW;

          for (let sx = 0; sx < fullW; sx++) {
            const pIdx = rowOff + sx;
            if (relDep <= depBuf[pIdx]) continue;
            const rxVox = ((sx + 0.5) - fullAnchorX) * invScale;
            const vx = Math.floor(rxVox * cosT + baseYsin) - x0;
            if (vx < 0 || vx >= bw) continue;
            const vy = Math.floor(-rxVox * sinT + baseYcos) - y0;
            if (vy < 0 || vy >= bl) continue;
            const pal = data[zOffset + vy * bw + vx];
            if (pal !== 0) {
              depBuf[pIdx] = relDep;
              palBuf[pIdx] = pal;
              fxBuf[pIdx] = pal >= fxStart ? 1 : 0;
              if (sx < cropMinX) cropMinX = sx;
              if (sx > cropMaxX) cropMaxX = sx;
              if (sy < cropMinY) cropMinY = sy;
              if (sy > cropMaxY) cropMaxY = sy;
            }
          }
        }
      }
    }

    if (cropMaxX < cropMinX || cropMaxY < cropMinY) {
      return {
        w: 1,
        h: 1,
        anchorX: 0,
        anchorY: 0,
        relDep: new Float32Array([NEG_INF_DEPTH]),
        pal: new Uint8Array(1),
        fx: new Uint8Array(1),
      };
    }

    const w = cropMaxX - cropMinX + 1;
    const h = cropMaxY - cropMinY + 1;
    const croppedLen = w * h;
    const relDepOut = new Float32Array(croppedLen);
    const palOut = new Uint8Array(croppedLen);
    const fxOut = new Uint8Array(croppedLen);
    relDepOut.fill(NEG_INF_DEPTH);

    for (let y = 0; y < h; y++) {
      const srcOff = (cropMinY + y) * fullW + cropMinX;
      const dstOff = y * w;
      for (let x = 0; x < w; x++) {
        const sIdx = srcOff + x;
        const p = palBuf[sIdx];
        if (p !== 0) {
          const dIdx = dstOff + x;
          relDepOut[dIdx] = depBuf[sIdx];
          palOut[dIdx] = p;
          fxOut[dIdx] = fxBuf[sIdx];
        }
      }
    }

    return {
      w,
      h,
      anchorX: fullAnchorX - cropMinX,
      anchorY: fullAnchorY - cropMinY,
      relDep: relDepOut,
      pal: palOut,
      fx: fxOut,
    };
  }
}

// Module-level reusable scratch buffers for renderAsset1x (zero GC churn per frame)
let scratch1xLen = 0;
let colBuf1x = new Uint8Array(0);
let outBuf1x = new Uint8Array(0);
let depBuf1x = new Float32Array(0);

function ensureScratch1x(needed: number): void {
  if (needed <= scratch1xLen) return;
  scratch1xLen = needed;
  colBuf1x = new Uint8Array(needed);
  outBuf1x = new Uint8Array(needed);
  depBuf1x = new Float32Array(needed);
}

/**
 * Full-resolution 1.0x inverse-mapping projection matching `viewer_template.mjs`
 * pixel-for-pixel: parity-centered `pxC`, `pyC = pyBase + zMidRef * zScale`,
 * internal depth crease (`> 8.5`), 1px `#151220` exterior silhouette outline,
 * and warm parchment / aqua backdrop with oval ground/water shadow.
 */
export function renderAsset1x(
  asset: LoadedVoxelAsset,
  action: string,
  frameIdx: number,
  yawDeg: number,
  pitchDeg: number,
  outImageData: ImageData,
  bgRGBA?: [number, number, number, number],
  shadowStyle?: 'ground' | 'water' | 'none'
): void {
  const canvasW = outImageData.width;
  const canvasH = outImageData.height;
  const totalPx = canvasW * canvasH;
  const imgBytes = outImageData.data;

  const isSwim = action === 'swim';
  const bg = bgRGBA ?? (isSwim ? BG_SWIM_1X : BG_LAND_1X);
  const shadow = shadowStyle ?? (isSwim ? 'water' : 'ground');

  const resolved = resolveActionBox(asset, action, frameIdx);
  if (!resolved) {
    for (let i = 0, p = 0; i < totalPx; i++, p += 4) {
      imgBytes[p] = bg[0];
      imgBytes[p + 1] = bg[1];
      imgBytes[p + 2] = bg[2];
      imgBytes[p + 3] = bg[3];
    }
    return;
  }

  ensureScratch1x(totalPx);
  const colBuf = colBuf1x;
  const outBuf = outBuf1x;
  const depBuf = depBuf1x;

  colBuf.fill(0, 0, totalPx);
  depBuf.fill(NEG_INF_DEPTH, 0, totalPx);

  const yawRad = (yawDeg * Math.PI) / 180;
  const pitchRad = (pitchDeg * Math.PI) / 180;
  const cosT = Math.cos(yawRad);
  const sinT = Math.sin(yawRad);
  const yScale = Math.sin(pitchRad);
  const zScale = Math.cos(pitchRad);
  const substeps = Math.max(2, Math.ceil(zScale / Math.max(0.25, yScale)));

  const halfW = asset.voxW * 0.5;
  const halfL = asset.voxL * 0.5;
  const pxC = (canvasW >> 1) + ((asset.voxW & 1) ? 0.5 : 0.0);
  const pyC = asset.pyBase + (canvasH - asset.canvasH) * 0.5 + asset.zMidRef * zScale;

  const { x0, y0, z0, w: bw, l: bl, h: bh, data } = resolved.box;
  const rxMin = x0 - halfW;
  const rxMax = x0 + bw - halfW;
  const ryMin = y0 - halfL;
  const ryMax = y0 + bl - halfL;

  let sxLo = canvasW;
  let sxHi = -1;
  let syLo = canvasH;
  let syHi = -1;

  for (let a = 0; a < 2; a++) {
    const cx = a === 0 ? rxMin : rxMax;
    for (let b = 0; b < 2; b++) {
      const cy = b === 0 ? ryMin : ryMax;
      const vx = cx * cosT - cy * sinT;
      const vy = cx * sinT + cy * cosT;
      const sx = pxC + vx;
      if (sx < sxLo) sxLo = sx;
      if (sx > sxHi) sxHi = sx;
      const sy1 = pyC + vy * yScale - z0 * zScale;
      const sy2 = pyC + vy * yScale - (z0 + bh) * zScale;
      if (sy1 < syLo) syLo = sy1;
      if (sy1 > syHi) syHi = sy1;
      if (sy2 < syLo) syLo = sy2;
      if (sy2 > syHi) syHi = sy2;
    }
  }

  const ixMin = clampInt(Math.floor(sxLo) - 2, 0, canvasW - 1);
  const ixMax = clampInt(Math.ceil(sxHi) + 2, 0, canvasW - 1);
  const iyMin = clampInt(Math.floor(syLo) - 2, 0, canvasH - 1);
  const iyMax = clampInt(Math.ceil(syHi) + 2, 0, canvasH - 1);

  const sliceStride = bw * bl;
  const invYScale = 1.0 / yScale;
  const invSub = 1.0 / substeps;

  const vy00 = rxMin * sinT + ryMin * cosT;
  const vy10 = rxMax * sinT + ryMin * cosT;
  const vy01 = rxMin * sinT + ryMax * cosT;
  const vy11 = rxMax * sinT + ryMax * cosT;
  const minVy = Math.min(vy00, vy10, vy01, vy11) * yScale;
  const maxVy = Math.max(vy00, vy10, vy01, vy11) * yScale;

  if (ixMin <= ixMax && iyMin <= iyMax) {
    for (let iz = 0; iz < bh; iz++) {
      const zWorld = z0 + iz;
      const zOffset = iz * sliceStride;
      for (let s = 0; s < substeps; s++) {
        const zEff = zWorld + s * invSub;
        const zScreenShift = zEff * zScale;
        const zDepthTerm = zEff * yScale;
        const sy0 = clampInt(Math.floor(pyC + minVy - zScreenShift) - 1, iyMin, iyMax);
        const sy1 = clampInt(Math.ceil(pyC + maxVy - zScreenShift) + 1, iyMin, iyMax);

        for (let sy = sy0; sy <= sy1; sy++) {
          const ry = ((sy + 0.5) - pyC + zScreenShift) * invYScale;
          const depth = ry * zScale + zDepthTerm;
          const baseYsin = ry * sinT + halfW;
          const baseYcos = ry * cosT + halfL;
          const rowOff = sy * canvasW;

          for (let sx = ixMin; sx <= ixMax; sx++) {
            const pIdx = rowOff + sx;
            if (depth <= depBuf[pIdx]) continue;
            const rx = (sx + 0.5) - pxC;
            const vx = Math.floor(rx * cosT + baseYsin) - x0;
            if (vx < 0 || vx >= bw) continue;
            const vy = Math.floor(-rx * sinT + baseYcos) - y0;
            if (vy < 0 || vy >= bl) continue;
            const pal = data[zOffset + vy * bw + vx];
            if (pal !== 0) {
              colBuf[pIdx] = pal;
              depBuf[pIdx] = depth;
            }
          }
        }
      }
    }
  }

  // Post-pass 1: internal depth crease shading (> 8.5)
  // Post-pass 2: crisp 1px #151220 exterior silhouette outline
  outBuf.set(colBuf.subarray(0, totalPx));
  const fxStart = asset.fxStart;
  const creaseMap = asset.creaseMap;
  const yLo = Math.max(0, iyMin - 1);
  const yHi = Math.min(canvasH - 1, iyMax + 1);
  const xLo = Math.max(0, ixMin - 1);
  const xHi = Math.min(canvasW - 1, ixMax + 1);

  for (let sy = yLo; sy <= yHi; sy++) {
    const rowOff = sy * canvasW;
    for (let sx = xLo; sx <= xHi; sx++) {
      const idx = rowOff + sx;
      const pal = colBuf[idx];

      if (pal > 0 && pal < fxStart) {
        const d = depBuf[idx];
        let maxN = d;
        if (sx > 0) {
          const np = colBuf[idx - 1];
          if (np > 0 && np < fxStart && depBuf[idx - 1] > maxN) maxN = depBuf[idx - 1];
        }
        if (sx + 1 < canvasW) {
          const np = colBuf[idx + 1];
          if (np > 0 && np < fxStart && depBuf[idx + 1] > maxN) maxN = depBuf[idx + 1];
        }
        if (sy > 0) {
          const np = colBuf[idx - canvasW];
          if (np > 0 && np < fxStart && depBuf[idx - canvasW] > maxN) maxN = depBuf[idx - canvasW];
        }
        if (sy + 1 < canvasH) {
          const np = colBuf[idx + canvasW];
          if (np > 0 && np < fxStart && depBuf[idx + canvasW] > maxN) maxN = depBuf[idx + canvasW];
        }
        if (maxN - d > CREASE_THRESH_1X) {
          outBuf[idx] = creaseMap[pal];
        }
      } else {
        const curDepth = pal >= fxStart ? depBuf[idx] : NEG_INF_DEPTH;
        let touches = false;
        if (sx > 0) {
          const np = colBuf[idx - 1];
          if (np > 0 && np < fxStart && depBuf[idx - 1] > curDepth) touches = true;
        }
        if (!touches && sx + 1 < canvasW) {
          const np = colBuf[idx + 1];
          if (np > 0 && np < fxStart && depBuf[idx + 1] > curDepth) touches = true;
        }
        if (!touches && sy > 0) {
          const np = colBuf[idx - canvasW];
          if (np > 0 && np < fxStart && depBuf[idx - canvasW] > curDepth) touches = true;
        }
        if (!touches && sy + 1 < canvasH) {
          const np = colBuf[idx + canvasW];
          if (np > 0 && np < fxStart && depBuf[idx + canvasW] > curDepth) touches = true;
        }
        if (touches) {
          outBuf[idx] = 1;
        }
      }
    }
  }

  // Fill backdrop
  const bgR = bg[0];
  const bgG = bg[1];
  const bgB = bg[2];
  const bgA = bg[3];
  for (let i = 0, p = 0; i < totalPx; i++, p += 4) {
    imgBytes[p] = bgR;
    imgBytes[p + 1] = bgG;
    imgBytes[p + 2] = bgB;
    imgBytes[p + 3] = bgA;
  }

  // Ground or water oval shadow
  if (shadow !== 'none' && bgA === 255) {
    const shColor = shadow === 'water' ? SH_SWIM_1X : SH_LAND_1X;
    const shRx = shadow === 'water' ? 37 : Math.max(13, 24 - z0 * 0.45);
    const shRy = Math.max(1.5, shRx * yScale);
    const shCy = pyC - (shadow === 'water' ? 21.0 * zScale : 0);
    const sY0 = clampInt(Math.floor(shCy - shRy) - 1, 0, canvasH - 1);
    const sY1 = clampInt(Math.ceil(shCy + shRy) + 1, 0, canvasH - 1);
    const sX0 = clampInt(Math.floor(pxC - shRx) - 1, 0, canvasW - 1);
    const sX1 = clampInt(Math.ceil(pxC + shRx) + 1, 0, canvasW - 1);
    for (let sy = sY0; sy <= sY1; sy++) {
      const dy = (sy + 0.5 - shCy) / shRy;
      const dy2 = dy * dy;
      const rowOff = sy * canvasW;
      for (let sx = sX0; sx <= sX1; sx++) {
        const dx = (sx + 0.5 - pxC) / shRx;
        if (dx * dx + dy2 <= 1.0) {
          const p = (rowOff + sx) * 4;
          imgBytes[p] = shColor[0];
          imgBytes[p + 1] = shColor[1];
          imgBytes[p + 2] = shColor[2];
        }
      }
    }
  }

  // Composite final palette colors onto ImageData
  const palette = asset.palette;
  for (let sy = yLo; sy <= yHi; sy++) {
    const rowOff = sy * canvasW;
    for (let sx = xLo; sx <= xHi; sx++) {
      const pal = outBuf[rowOff + sx];
      if (pal !== 0) {
        const c = palette[pal];
        const p = (rowOff + sx) * 4;
        imgBytes[p] = c[0];
        imgBytes[p + 1] = c[1];
        imgBytes[p + 2] = c[2];
        imgBytes[p + 3] = 255;
      }
    }
  }
}
