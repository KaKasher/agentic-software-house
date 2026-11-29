/**
 * Shared 360-degree stacked-pixel voxel engine (fofr.ai/monstera-pixel-to-3d).
 * Reusable across all duck agents, chunky CRT workstations, furniture, and pond props.
 *
 * Core invariants:
 * - Direct 3D indexed voxel volumes (Uint8Array Z x Y x X; 0 = empty, 1 = #151220 outline ink)
 * - Shared upper-front-left sunlit key light (-0.26, 0.56, 0.787)
 * - 26-connected floating speck pruning on solid voxels (< fxStart)
 * - Un-outlined 3D slices with post-projection 2D crease shading (> 8.5 depth delta) & 1px exterior outline
 * - Mixel-free 1x inverse-mapping projection with parity centering & vertical sub-stepping
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

// Shared sunlit upper-front-left key light (normalized)
export const LIGHT = Object.freeze({ x: -0.26, y: 0.56, z: 0.787 });

export function dotLight(nx, ny, nz) {
  return nx * LIGHT.x + ny * LIGHT.y + nz * LIGHT.z;
}

// --- 3D math helpers ---
export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function rotX(x, y, z, a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [x, y * c - z * s, y * s + z * c];
}

export function rotY(x, y, z, a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [x * c + z * s, y, -x * s + z * c];
}

export function rotZ(x, y, z, a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [x * c - y * s, x * s + y * c, z];
}

// --- Minimal lossless PNG encoder ---
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(tag, data) {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(tag, 4, 4, 'ascii');
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}

export function writePNG(filePath, w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const out = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(filePath, out);
}

// --- 26-connected speck pruning ---
export function pruneFloatingSpecks(vox, { voxW, voxL, voxH, fxStart, minCluster = 12 }) {
  const total = voxW * voxL * voxH;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const strideY = voxW;
  const strideZ = voxW * voxL;

  for (let idx = 0; idx < total; idx++) {
    const v = vox[idx];
    if (v === 0 || v >= fxStart || visited[idx]) continue;
    let head = 0, tail = 0;
    queue[tail++] = idx;
    visited[idx] = 1;
    while (head < tail) {
      const cur = queue[head++];
      const iz = Math.floor(cur / strideZ);
      const rem = cur - iz * strideZ;
      const iy = Math.floor(rem / strideY);
      const ix = rem - iy * strideY;
      for (let dz = -1; dz <= 1; dz++) {
        const nz = iz + dz;
        if (nz < 0 || nz >= voxH) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = iy + dy;
          if (ny < 0 || ny >= voxL) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nx = ix + dx;
            if (nx < 0 || nx >= voxW) continue;
            const nIdx = nz * strideZ + ny * strideY + nx;
            const nv = vox[nIdx];
            if (nv > 0 && nv < fxStart && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }
    }
    if (tail < minCluster) {
      for (let i = 0; i < tail; i++) vox[queue[i]] = 0;
    }
  }
}

// --- Tight bounding-box packer ---
export function packTightBox(vox, { voxW, voxL, voxH }) {
  let x0 = voxW, x1 = -1, y0 = voxL, y1 = -1, z0 = voxH, z1 = -1;
  const strideZ = voxW * voxL;
  for (let iz = 0; iz < voxH; iz++) {
    const zb = iz * strideZ;
    for (let iy = 0; iy < voxL; iy++) {
      const yb = zb + iy * voxW;
      for (let ix = 0; ix < voxW; ix++) {
        if (vox[yb + ix] !== 0) {
          if (ix < x0) x0 = ix;
          if (ix > x1) x1 = ix;
          if (iy < y0) y0 = iy;
          if (iy > y1) y1 = iy;
          if (iz < z0) z0 = iz;
          if (iz > z1) z1 = iz;
        }
      }
    }
  }
  const bw = x1 - x0 + 1, bl = y1 - y0 + 1, bh = z1 - z0 + 1;
  const sub = new Uint8Array(bw * bl * bh);
  let p = 0;
  for (let iz = z0; iz <= z1; iz++) {
    const zb = iz * strideZ;
    for (let iy = y0; iy <= y1; iy++) {
      const yb = zb + iy * voxW;
      for (let ix = x0; ix <= x1; ix++) sub[p++] = vox[yb + ix];
    }
  }
  return { x0, y0, z0, w: bw, l: bl, h: bh, data: sub };
}

// --- Mixel-free 1x inverse-mapping projector ---
export function createProjector({
  voxW,
  voxL,
  canvasW = 256,
  canvasH = 144,
  zMidRef = 49.0,
  fxStart,
  palette,
  creaseMap,
  creaseThresh = 8.5,
  pyBase = 79.0,
}) {
  const colBuf = new Uint8Array(canvasW * canvasH);
  const outBuf = new Uint8Array(canvasW * canvasH);
  const depBuf = new Float32Array(canvasW * canvasH);
  const halfW = voxW * 0.5;
  const halfL = voxL * 0.5;
  const pxC = (canvasW >> 1) + ((voxW & 1) ? 0.5 : 0.0);

  function renderFrame1x(box, yawDeg, pitchDeg, bgRGBA = [247, 244, 236, 255], shadowStyle = 'ground') {
    const yawRad = (yawDeg * Math.PI) / 180;
    const pitchRad = (pitchDeg * Math.PI) / 180;
    const cosT = Math.cos(yawRad);
    const sinT = Math.sin(yawRad);
    const yScale = Math.sin(pitchRad);
    const zScale = Math.cos(pitchRad);
    const substeps = Math.max(2, Math.ceil(zScale / Math.max(0.25, yScale)));
    const pyC = pyBase + zMidRef * zScale;

    colBuf.fill(0);
    depBuf.fill(-1e9);

    const { x0, y0, z0, w: bw, l: bl, h: bh, data } = box;
    const rxMin = x0 - halfW, rxMax = x0 + bw - halfW;
    const ryMin = y0 - halfL, ryMax = y0 + bl - halfL;

    let sxLo = canvasW, sxHi = -1, syLo = canvasH, syHi = -1;
    for (const cx of [rxMin, rxMax]) {
      for (const cy of [ryMin, ryMax]) {
        const vx = cx * cosT - cy * sinT;
        const vy = cx * sinT + cy * cosT;
        const sx = pxC + vx;
        if (sx < sxLo) sxLo = sx;
        if (sx > sxHi) sxHi = sx;
        for (const cz of [z0, z0 + bh]) {
          const sy = pyC + vy * yScale - cz * zScale;
          if (sy < syLo) syLo = sy;
          if (sy > syHi) syHi = sy;
        }
      }
    }
    const ixMin = clamp(Math.floor(sxLo) - 2, 0, canvasW - 1);
    const ixMax = clamp(Math.ceil(sxHi) + 2, 0, canvasW - 1);
    const iyMin = clamp(Math.floor(syLo) - 2, 0, canvasH - 1);
    const iyMax = clamp(Math.ceil(syHi) + 2, 0, canvasH - 1);

    const sliceStride = bw * bl;
    const invYScale = 1.0 / yScale;
    const invSub = 1.0 / substeps;

    for (let iz = 0; iz < bh; iz++) {
      const zWorld = z0 + iz;
      const zOffset = iz * sliceStride;
      for (let s = 0; s < substeps; s++) {
        const zEff = zWorld + s * invSub;
        const zScreenShift = zEff * zScale;
        const zDepthTerm = zEff * yScale;
        let rowLo = iyMax + 1, rowHi = iyMin - 1;
        for (const cx of [rxMin, rxMax]) {
          for (const cy of [ryMin, ryMax]) {
            const vy = cx * sinT + cy * cosT;
            const sy = pyC + vy * yScale - zScreenShift;
            if (sy < rowLo) rowLo = sy;
            if (sy > rowHi) rowHi = sy;
          }
        }
        const sy0 = clamp(Math.floor(rowLo) - 1, iyMin, iyMax);
        const sy1 = clamp(Math.ceil(rowHi) + 1, iyMin, iyMax);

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

    // Post-pass 1 (depth crease shading) & Post-pass 2 (1px exterior silhouette outline)
    outBuf.set(colBuf);
    let minX = canvasW, maxX = -1, minY = canvasH, maxY = -1;

    for (let sy = Math.max(0, iyMin - 1); sy <= Math.min(canvasH - 1, iyMax + 1); sy++) {
      const rowOff = sy * canvasW;
      for (let sx = Math.max(0, ixMin - 1); sx <= Math.min(canvasW - 1, ixMax + 1); sx++) {
        const idx = rowOff + sx;
        const pal = colBuf[idx];

        if (pal > 0 && pal < fxStart) {
          const d = depBuf[idx];
          let maxN = d;
          if (sx > 0 && colBuf[idx - 1] > 0 && colBuf[idx - 1] < fxStart && depBuf[idx - 1] > maxN) maxN = depBuf[idx - 1];
          if (sx + 1 < canvasW && colBuf[idx + 1] > 0 && colBuf[idx + 1] < fxStart && depBuf[idx + 1] > maxN) maxN = depBuf[idx + 1];
          if (sy > 0 && colBuf[idx - canvasW] > 0 && colBuf[idx - canvasW] < fxStart && depBuf[idx - canvasW] > maxN) maxN = depBuf[idx - canvasW];
          if (sy + 1 < canvasH && colBuf[idx + canvasW] > 0 && colBuf[idx + canvasW] < fxStart && depBuf[idx + canvasW] > maxN) maxN = depBuf[idx + canvasW];
          if (maxN - d > creaseThresh) outBuf[idx] = creaseMap[pal];
        } else {
          const curDepth = pal >= fxStart ? depBuf[idx] : -1e9;
          let touchesBody = false;
          if (sx > 0 && colBuf[idx - 1] > 0 && colBuf[idx - 1] < fxStart && depBuf[idx - 1] > curDepth) touchesBody = true;
          else if (sx + 1 < canvasW && colBuf[idx + 1] > 0 && colBuf[idx + 1] < fxStart && depBuf[idx + 1] > curDepth) touchesBody = true;
          else if (sy > 0 && colBuf[idx - canvasW] > 0 && colBuf[idx - canvasW] < fxStart && depBuf[idx - canvasW] > curDepth) touchesBody = true;
          else if (sy + 1 < canvasH && colBuf[idx + canvasW] > 0 && colBuf[idx + canvasW] < fxStart && depBuf[idx + canvasW] > curDepth) touchesBody = true;
          if (touchesBody) outBuf[idx] = 1;
        }

        if (outBuf[idx] !== 0) {
          if (sx < minX) minX = sx;
          if (sx > maxX) maxX = sx;
          if (sy < minY) minY = sy;
          if (sy > maxY) maxY = sy;
        }
      }
    }

    const rgba = new Uint8Array(canvasW * canvasH * 4);
    for (let i = 0; i < canvasW * canvasH; i++) {
      const p = i * 4;
      rgba[p] = bgRGBA[0]; rgba[p + 1] = bgRGBA[1]; rgba[p + 2] = bgRGBA[2]; rgba[p + 3] = bgRGBA[3];
    }

    if (shadowStyle !== 'none' && bgRGBA[3] === 255) {
      const shColor = shadowStyle === 'water' ? [168, 224, 244] : [223, 217, 204];
      const shRx = shadowStyle === 'water' ? 37 : Math.max(13, 24 - z0 * 0.45);
      const shRy = shRx * yScale;
      const shCy = pyC - (shadowStyle === 'water' ? 21.0 * zScale : 0);
      for (let sy = Math.max(0, Math.floor(shCy - shRy) - 1); sy <= Math.min(canvasH - 1, Math.ceil(shCy + shRy) + 1); sy++) {
        for (let sx = Math.max(0, Math.floor(pxC - shRx) - 1); sx <= Math.min(canvasW - 1, Math.ceil(pxC + shRx) + 1); sx++) {
          const dx = (sx + 0.5 - pxC) / shRx;
          const dy = (sy + 0.5 - shCy) / Math.max(1.5, shRy);
          if (dx * dx + dy * dy <= 1.0) {
            const p = (sy * canvasW + sx) * 4;
            rgba[p] = shColor[0]; rgba[p + 1] = shColor[1]; rgba[p + 2] = shColor[2];
          }
        }
      }
    }

    for (let i = 0; i < canvasW * canvasH; i++) {
      const pal = outBuf[i];
      if (pal !== 0) {
        const c = palette[pal];
        const p = i * 4;
        rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2]; rgba[p + 3] = 255;
      }
    }

    return { rgba, bbox: { minX, maxX, minY, maxY, w: maxX - minX + 1, h: maxY - minY + 1 } };
  }

  return { renderFrame1x, canvasW, canvasH };
}

// --- Nearest-neighbor blit & crisp 3x5 bitmap labels for contact sheets ---
export function blitScaled(dst, dstW, src, srcW, srcH, dx0, dy0, scale, cropX0 = 0, cropY0 = 0, cropW = srcW, cropH = srcH) {
  for (let y = 0; y < cropH; y++) {
    const sy = cropY0 + y;
    for (let x = 0; x < cropW; x++) {
      const sx = cropX0 + x;
      const sp = (sy * srcW + sx) * 4;
      const r = src[sp], g = src[sp + 1], b = src[sp + 2], a = src[sp + 3];
      for (let ky = 0; ky < scale; ky++) {
        const ty = dy0 + y * scale + ky;
        for (let kx = 0; kx < scale; kx++) {
          const tx = dx0 + x * scale + kx;
          const dp = (ty * dstW + tx) * 4;
          dst[dp] = r; dst[dp + 1] = g; dst[dp + 2] = b; dst[dp + 3] = a;
        }
      }
    }
  }
}

const FONT_3X5 = {
  '0': ['111','101','101','101','111'], '1': ['010','110','010','010','111'],
  '2': ['111','001','111','100','111'], '3': ['111','001','111','001','111'],
  '4': ['101','101','111','001','001'], '5': ['111','100','111','001','111'],
  '6': ['111','100','111','101','111'], '7': ['111','001','001','010','010'],
  '8': ['111','101','111','101','111'], '9': ['111','101','111','001','111'],
  'A': ['010','101','111','101','101'], 'B': ['110','101','110','101','110'],
  'C': ['011','100','100','100','011'], 'D': ['110','101','101','101','110'],
  'E': ['111','100','110','100','111'], 'F': ['111','100','110','100','100'],
  'G': ['011','100','101','101','011'], 'H': ['101','101','111','101','101'],
  'I': ['111','010','010','010','111'], 'J': ['001','001','001','101','010'],
  'K': ['101','101','110','101','101'], 'L': ['100','100','100','100','111'],
  'M': ['101','111','111','101','101'], 'N': ['110','101','101','101','101'],
  'O': ['010','101','101','101','010'], 'P': ['110','101','110','100','100'],
  'Q': ['010','101','101','111','001'], 'R': ['110','101','110','101','101'],
  'S': ['011','100','010','001','110'], 'T': ['111','010','010','010','010'],
  'U': ['101','101','101','101','111'], 'V': ['101','101','101','101','010'],
  'W': ['101','101','111','111','101'], 'X': ['101','101','010','101','101'],
  'Y': ['101','101','010','010','010'], 'Z': ['111','001','010','100','111'],
  ' ': ['000','000','000','000','000'], '-': ['000','000','111','000','000'],
};

export function drawLabel(buf, bufW, text, x0, y0, scale = 2, rgb = [60, 52, 72]) {
  let x = x0;
  for (const ch of text.toUpperCase()) {
    const g = FONT_3X5[ch] || FONT_3X5[' '];
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 3; c++) {
        if (g[r][c] === '1') {
          for (let ky = 0; ky < scale; ky++) {
            for (let kx = 0; kx < scale; kx++) {
              const p = ((y0 + r * scale + ky) * bufW + x + c * scale + kx) * 4;
              buf[p] = rgb[0]; buf[p + 1] = rgb[1]; buf[p + 2] = rgb[2]; buf[p + 3] = 255;
            }
          }
        }
      }
    }
    x += 4 * scale;
  }
}

// --- Deterministic verification gates (Gate 1 & Gate 2 from fofr.ai workflow) ---
export function runVerificationGates({
  frames,
  actions,
  projector,
  palette,
  minStandPct = 55,
  maxStandPct = 76,
  minJumpHeadroom = 10,
  yaws = [0, 45, 90, 135, 180, 225, 270, 315],
  pitches = [14, 26, 66],
}) {
  const { renderFrame1x, canvasW, canvasH } = projector;
  let clipFailures = 0;
  let minTopMargin = 999, minBotMargin = 999, minSideMargin = 999;
  const standingHeights = [];

  for (const action of actions) {
    for (let f = 0; f < frames[action].length; f++) {
      const box = frames[action][f];
      for (const pitch of pitches) {
        for (const yaw of yaws) {
          const { bbox } = renderFrame1x(box, yaw, pitch, [0, 0, 0, 0], 'none');
          const topM = bbox.minY;
          const botM = (canvasH - 1) - bbox.maxY;
          const leftM = bbox.minX;
          const rightM = (canvasW - 1) - bbox.maxX;
          if (topM <= 0 || botM <= 0 || leftM <= 0 || rightM <= 0) {
            clipFailures++;
            console.error(`  CLIP FAIL: ${action} F${f} yaw=${yaw} pitch=${pitch} bbox=${JSON.stringify(bbox)}`);
          }
          if (topM < minTopMargin) minTopMargin = topM;
          if (botM < minBotMargin) minBotMargin = botM;
          if (Math.min(leftM, rightM) < minSideMargin) minSideMargin = Math.min(leftM, rightM);
          if (action === 'idle' && f === 0 && pitch === 26) standingHeights.push(bbox.h);
        }
      }
    }
  }

  const r0 = renderFrame1x(frames.idle[0], 0, 26, [0, 0, 0, 0], 'none');
  const r180 = renderFrame1x(frames.idle[0], 180, 26, [0, 0, 0, 0], 'none');
  let nonBinaryAlpha = 0;
  for (let i = 3; i < r0.rgba.length; i += 4) {
    if (r0.rgba[i] !== 0 && r0.rgba[i] !== 255) nonBinaryAlpha++;
  }
  const jumpApex = frames.jump
    ? renderFrame1x(frames.jump[7], 0, 14, [0, 0, 0, 0], 'none')
    : r0;
  const avgStandH = standingHeights.reduce((a, b) => a + b, 0) / standingHeights.length;
  const standPct = (avgStandH / canvasH) * 100;
  const paletteCount = palette.length - 1;

  const totalRenders = actions.reduce((sum, a) => sum + frames[a].length, 0) * yaws.length * pitches.length;
  console.log(`  Gate 1 (Clip check across ${totalRenders} renders): ${clipFailures === 0 ? 'PASS' : 'FAIL'} (${clipFailures} border touches)`);
  console.log(`  Gate 1 (Margins): minTop=${minTopMargin}px, minBot=${minBotMargin}px, minSide=${minSideMargin}px, jumpApexHeadroom=${jumpApex.bbox.minY}px`);
  console.log(`  Gate 1 (Standing height @26°): ${avgStandH.toFixed(1)}px / ${canvasH}px = ${standPct.toFixed(1)}% (target ${minStandPct}%..${maxStandPct}%)`);
  console.log(`  Gate 2 (0° vs 180° width symmetry): w(0°)=${r0.bbox.w}px, w(180°)=${r180.bbox.w}px -> ${r0.bbox.w === r180.bbox.w ? 'PASS' : 'FAIL'}`);
  console.log(`  Gate 2 (Pixel purity): binaryAlpha=${nonBinaryAlpha === 0 ? 'PASS (100%)' : 'FAIL'}, paletteCount=${paletteCount} (budget <= 28)`);

  if (
    clipFailures > 0 ||
    r0.bbox.w !== r180.bbox.w ||
    nonBinaryAlpha > 0 ||
    paletteCount > 28 ||
    jumpApex.bbox.minY < minJumpHeadroom ||
    standPct < minStandPct ||
    standPct > maxStandPct
  ) {
    throw new Error(
      `Verification gate failed! standPct=${standPct.toFixed(1)}%, clip=${clipFailures}, w0=${r0.bbox.w}, w180=${r180.bbox.w}, jumpHeadroom=${jumpApex.bbox.minY}, paletteCount=${paletteCount}`
    );
  }

  return { avgStandH, standPct, minTopMargin, minBotMargin, minSideMargin, jumpHeadroom: jumpApex.bbox.minY, paletteCount };
}

// --- Diagnostic Sheet & Video Exporters ---
export function exportSlicesSheet(outPath, box, { voxW, voxL, palette, sliceZs, sliceNames }) {
  const cell = voxW, scale = 2, pad = 12;
  const sw = sliceZs.length * (cell * scale + pad) + pad;
  const sh = cell * scale + pad * 2 + 24;
  const buf = new Uint8Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    buf[i * 4] = 247; buf[i * 4 + 1] = 244; buf[i * 4 + 2] = 236; buf[i * 4 + 3] = 255;
  }
  sliceZs.forEach((zW, idx) => {
    const dx0 = pad + idx * (cell * scale + pad);
    const dy0 = pad + 20;
    drawLabel(buf, sw, sliceNames[idx], dx0 + 4, pad, 2);
    for (let y = 0; y < cell * scale; y++) {
      for (let x = 0; x < cell * scale; x++) {
        const p = ((dy0 + y) * sw + dx0 + x) * 4;
        buf[p] = 240; buf[p + 1] = 235; buf[p + 2] = 224; buf[p + 3] = 255;
      }
    }
    const iz = zW - box.z0;
    if (iz >= 0 && iz < box.h) {
      const zOff = iz * box.w * box.l;
      for (let iy = 0; iy < box.l; iy++) {
        for (let ix = 0; ix < box.w; ix++) {
          const pal = box.data[zOff + iy * box.w + ix];
          if (!pal) continue;
          const c = palette[pal];
          const wx = box.x0 + ix;
          const wy = (voxL - 1) - (box.y0 + iy);
          for (let ky = 0; ky < scale; ky++) {
            for (let kx = 0; kx < scale; kx++) {
              const p = ((dy0 + wy * scale + ky) * sw + dx0 + wx * scale + kx) * 4;
              buf[p] = c[0]; buf[p + 1] = c[1]; buf[p + 2] = c[2]; buf[p + 3] = 255;
            }
          }
        }
      }
    }
  });
  writePNG(outPath, sw, sh, buf);
}

export function exportTurntableSheet(outPath, box, projector, yaws = [0, 45, 90, 135, 180, 225, 270, 315]) {
  const { renderFrame1x, canvasW, canvasH } = projector;
  const cropW = 128, cropH = 140, cropX0 = (canvasW - cropW) >> 1, cropY0 = 2;
  const scale = 2, pad = 10;
  const cellW = cropW * scale, cellH = cropH * scale;
  const sw = 4 * cellW + 5 * pad;
  const sh = 2 * cellH + 3 * pad;
  const buf = new Uint8Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    buf[i * 4] = 236; buf[i * 4 + 1] = 231; buf[i * 4 + 2] = 220; buf[i * 4 + 3] = 255;
  }
  yaws.forEach((yaw, idx) => {
    const col = idx % 4, row = Math.floor(idx / 4);
    const dx0 = pad + col * (cellW + pad);
    const dy0 = pad + row * (cellH + pad);
    const { rgba } = renderFrame1x(box, yaw, 24, [250, 248, 242, 255], 'ground');
    blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
    drawLabel(buf, sw, `${yaw}`, dx0 + 8, dy0 + 8, 2);
  });
  writePNG(outPath, sw, sh, buf);
}

export function exportActionsSheet(outPath, frames, actions, projector, keyFramesMap) {
  const { renderFrame1x, canvasW, canvasH } = projector;
  const cropW = 132, cropH = 142, cropX0 = (canvasW - cropW) >> 1, cropY0 = 1;
  const scale = 2, pad = 8;
  const cellW = cropW * scale, cellH = cropH * scale;
  const sw = 6 * cellW + 7 * pad;
  const sh = actions.length * cellH + (actions.length + 1) * pad;
  const buf = new Uint8Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    buf[i * 4] = 228; buf[i * 4 + 1] = 221; buf[i * 4 + 2] = 207; buf[i * 4 + 3] = 255;
  }
  actions.forEach((act, rIdx) => {
    const kfs = keyFramesMap[act] || [0, 3, 6, 9, 12, 14];
    const yawMap = { swim: 38, walk: 30, wave: 18, code: 40, think: 34, talk: 36, sleep: 28 };
    const yaw = yawMap[act] ?? 22;
    kfs.forEach((f, cIdx) => {
      const dx0 = pad + cIdx * (cellW + pad);
      const dy0 = pad + rIdx * (cellH + pad);
      const bg = act === 'swim' ? [228, 245, 252, 255] : [248, 244, 234, 255];
      const shStyle = act === 'swim' ? 'water' : 'ground';
      const { rgba } = renderFrame1x(frames[act][f], yaw, 23, bg, shStyle);
      blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
      drawLabel(buf, sw, `${act.toUpperCase()} F${String(f).padStart(2, '0')}`, dx0 + 8, dy0 + 8, 2);
    });
  });
  writePNG(outPath, sw, sh, buf);
}

export function exportOrthoAudit(outPath, box, projector) {
  const { renderFrame1x, canvasW, canvasH } = projector;
  const orthoViews = [
    { label: 'TOP', yaw: 90, pitch: 84 },
    { label: 'FRONT', yaw: 0, pitch: 14 },
    { label: 'SIDE', yaw: 90, pitch: 14 },
    { label: 'BACK', yaw: 180, pitch: 14 },
  ];
  const cropW = 128, cropH = 140, cropX0 = (canvasW - cropW) >> 1, cropY0 = 2;
  const scale = 3, pad = 12;
  const cellW = cropW * scale, cellH = cropH * scale;
  const sw = 2 * cellW + 3 * pad;
  const sh = 2 * cellH + 3 * pad;
  const buf = new Uint8Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    buf[i * 4] = 247; buf[i * 4 + 1] = 244; buf[i * 4 + 2] = 236; buf[i * 4 + 3] = 255;
  }
  orthoViews.forEach((v, idx) => {
    const col = idx % 2, row = Math.floor(idx / 2);
    const dx0 = pad + col * (cellW + pad);
    const dy0 = pad + row * (cellH + pad);
    const { rgba } = renderFrame1x(box, v.yaw, v.pitch, [247, 244, 236, 255], 'none');
    blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
    drawLabel(buf, sw, v.label, dx0 + 10, dy0 + 10, 3);
  });
  writePNG(outPath, sw, sh, buf);
}

export function exportShowcaseMP4(outPath, frames, projector, seq) {
  const { renderFrame1x, canvasW, canvasH } = projector;
  const vidScale = 4;
  const totalAnimFrames = seq.reduce((s, x) => s + x.loops * frames[x.action].length, 0);
  const chunks = [];
  let gFrame = 0;
  for (const seg of seq) {
    const list = frames[seg.action];
    const bg = seg.action === 'swim' ? [228, 245, 252, 255] : [247, 244, 236, 255];
    const shStyle = seg.action === 'swim' ? 'water' : 'ground';
    for (let i = 0; i < seg.loops * list.length; i++) {
      const f = i % list.length;
      const yaw = (gFrame / totalAnimFrames) * 720;
      const pitch = 23 + 5 * Math.sin((gFrame / totalAnimFrames) * Math.PI * 2);
      const { rgba } = renderFrame1x(list[f], yaw, pitch, bg, shStyle);
      chunks.push(Buffer.from(rgba));
      gFrame++;
    }
  }
  const ff = spawnSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${canvasW}x${canvasH}`, '-r', '24', '-i', '-',
    '-vf', `scale=${canvasW * vidScale}:${canvasH * vidScale}:flags=neighbor`,
    '-c:v', 'libx264', '-crf', '15', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    outPath,
  ], {
    input: Buffer.concat(chunks),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (ff.status !== 0) {
    throw new Error('FFmpeg MP4 export failed: ' + ff.stderr?.toString());
  }
}

export function compressFramesPayload({ frames, actions, voxW, voxL, voxH, canvasW, canvasH, zMidRef, fxStart, palette, creaseMap }) {
  let totalRawBytes = 0;
  let totalDeflateBytes = 0;
  const encodedActions = {};
  for (const act of actions) {
    encodedActions[act] = frames[act].map((b) => {
      const compressed = zlib.deflateRawSync(b.data, { level: 9 });
      totalRawBytes += b.data.length;
      totalDeflateBytes += compressed.length;
      return [b.x0, b.y0, b.z0, b.w, b.l, b.h, compressed.toString('base64')];
    });
  }
  return {
    payload: {
      voxW, voxL, voxH,
      canvasW, canvasH,
      zMidRef, fxStart,
      palette,
      creaseMap: Array.from(creaseMap),
      actions: encodedActions,
    },
    totalRawBytes,
    totalDeflateBytes,
  };
}
