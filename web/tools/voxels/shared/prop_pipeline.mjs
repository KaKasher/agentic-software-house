/**
 * Shared 360-degree stacked-pixel prop & environment pipeline
 * (fofr.ai/monstera-pixel-to-3d — exact same voxel density, #151220 outline ink,
 * sunlit (-0.26, 0.56, 0.787) key light, and 1x inverse-mapping projector as ducks).
 *
 * Canonical Office Scale (locked to 84-vox bare duck / 98-vox capped duck):
 * - 1 floor tile = 48 x 48 voxels
 * - Desk top height = z 36 (duck code-action wing tips tap at z 31..39!)
 * - Chair seat height = z 18 (notched low back clears upturned duck tail)
 * - CRT center on desk = local z ~24 (world z ~60, right at duck eye height z 66..71!)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pruneFloatingSpecks,
  packTightBox,
  createProjector,
  blitScaled,
  drawLabel,
  writePNG,
  exportSlicesSheet,
  exportTurntableSheet,
  exportOrthoAudit,
  compressFramesPayload,
  clamp,
} from './voxel_core.mjs';
import { buildViewerHtml } from './viewer_template.mjs';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ASSETS_DIR = path.join(WEB_DIR, 'assets');
const PREVIEWS_ROOT = path.join(WEB_DIR, '.asset-previews');

function resolvePreviewDir(rootDir, previewDir) {
  if (previewDir) return previewDir;
  const rel = path.relative(ASSETS_DIR, rootDir);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return path.join(PREVIEWS_ROOT, rel);
  }
  return path.join(PREVIEWS_ROOT, path.basename(rootDir));
}

/**
 * Create a bridged hue-shifted indexed palette for any prop or environment piece.
 * Slot 0 is always EMPTY, slot 1 is always shared #151220 outline ink.
 * Outline-free emissive / glow / steam / water FX swatches go in `fxSwatches` (>= fxStart).
 */
export function createPropPalette({ swatches = [], fxSwatches = [] } = {}) {
  const entries = [
    { key: 'EMPTY', rgba: [0, 0, 0, 0],      crease: 'EMPTY' },
    { key: 'INK',   rgba: [21, 18, 32, 255], crease: 'INK' },
    ...swatches,
  ];
  const fxStart = entries.length;
  for (const fx of fxSwatches) {
    entries.push({ key: fx.key, rgba: fx.rgba, crease: fx.key });
  }

  if (entries.length - 1 > 28) {
    throw new Error(`Prop palette budget exceeded: ${entries.length - 1} colors (max 28)`);
  }

  const idx = {};
  entries.forEach((e, i) => { idx[e.key] = i; });

  const palette = entries.map((e) => e.rgba);
  const creaseMap = new Uint8Array(entries.length);
  entries.forEach((e, i) => {
    const target = idx[e.crease];
    if (target === undefined) {
      throw new Error(`Unknown crease target "${e.crease}" for swatch "${e.key}"`);
    }
    creaseMap[i] = target;
  });

  return { palette, creaseMap, fxStart, idx };
}

/**
 * Export a crisp contact sheet comparing all prop states / animation frames at Iso SE (35°, 24°).
 */
export function exportStatesSheet(outPath, framesByState, stateNames, projector, {
  yaw = 35,
  pitch = 24,
  shadowStyle = 'ground',
  bgRGBA = [248, 244, 234, 255],
  scale = 2,
} = {}) {
  const { renderFrame1x, canvasW, canvasH } = projector;
  const cropW = Math.min(canvasW, 176);
  const cropH = Math.min(canvasH, 160);
  const cropX0 = (canvasW - cropW) >> 1;
  const cropY0 = (canvasH - cropH) >> 1;
  const pad = 10;
  const cellW = cropW * scale;
  const cellH = cropH * scale;

  // Flatten entries: if states have 1 frame, show 1 row of states; if animated, show up to 4 frames per state row
  const maxFrames = Math.max(...stateNames.map((s) => Math.min(4, framesByState[s].length)));
  const cols = maxFrames === 1 ? Math.min(4, stateNames.length) : maxFrames;
  const rows = maxFrames === 1 ? Math.ceil(stateNames.length / cols) : stateNames.length;

  const sw = cols * cellW + (cols + 1) * pad;
  const sh = rows * cellH + (rows + 1) * pad;
  const buf = new Uint8Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    buf[i * 4] = 228; buf[i * 4 + 1] = 221; buf[i * 4 + 2] = 207; buf[i * 4 + 3] = 255;
  }

  if (maxFrames === 1) {
    stateNames.forEach((stName, i) => {
      const cIdx = i % cols;
      const rIdx = Math.floor(i / cols);
      const dx0 = pad + cIdx * (cellW + pad);
      const dy0 = pad + rIdx * (cellH + pad);
      const { rgba } = renderFrame1x(framesByState[stName][0], yaw, pitch, bgRGBA, shadowStyle);
      blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
      drawLabel(buf, sw, stName.replace(/_/g, ' '), dx0 + 8, dy0 + 8, 2);
    });
  } else {
    stateNames.forEach((stName, rIdx) => {
      const list = framesByState[stName];
      const pick = list.length <= 4
        ? list.map((_, idx) => idx)
        : [0, Math.floor(list.length * 0.25), Math.floor(list.length * 0.5), Math.floor(list.length * 0.75)];
      pick.forEach((fIdx, cIdx) => {
        const dx0 = pad + cIdx * (cellW + pad);
        const dy0 = pad + rIdx * (cellH + pad);
        const { rgba } = renderFrame1x(list[fIdx], yaw, pitch, bgRGBA, shadowStyle);
        blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
        const lbl = list.length > 1 ? `${stName.replace(/_/g, ' ')} F${String(fIdx).padStart(2, '0')}` : stName.replace(/_/g, ' ');
        drawLabel(buf, sw, lbl, dx0 + 8, dy0 + 8, 2);
      });
    });
  }

  writePNG(outPath, sw, sh, buf);
}

/**
 * Compile, verify, and export any voxel prop or environment asset.
 */
export function buildPropAsset({
  rootDir,
  previewDir = null,
  id,
  title,
  accentHex = '#3a9ed4',
  accentBorderHex = '#70d4f4',
  voxW,
  voxL,
  voxH,
  canvasW = 256,
  canvasH = 160,
  zMidRef = null,
  pyBase = null,
  palSpec,
  states, // { [stateName]: Uint8Array[] }
  defaultState = null,
  minCluster = 6,
  shadowStyle = 'ground',
  bgRGBA = [248, 244, 234, 255],
  sliceZs = null,
  sliceNames = null,
  pitches = [14, 26, 58],
  checkSymmetry = true,
  buildViewer = true,
  previewPrefix = null,
}) {
  const t0 = Date.now();
  const stateNames = Object.keys(states);
  if (stateNames.length === 0) throw new Error('buildPropAsset requires at least one state');
  const firstState = defaultState || stateNames[0];
  const prefix = previewPrefix ?? id;

  const resolvedPreviewDir = resolvePreviewDir(rootDir, previewDir);
  const voxelOutPath = path.join(rootDir, `${id}_voxels.json`);
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(resolvedPreviewDir, { recursive: true });

  const frames = {};
  console.log(`1. Packing & pruning prop "${title}" (${voxW}x${voxL}x${voxH}, ${stateNames.length} state(s))...`);
  for (const st of stateNames) {
    frames[st] = [];
    for (let f = 0; f < states[st].length; f++) {
      const vox = states[st][f];
      if (minCluster > 1) {
        pruneFloatingSpecks(vox, { voxW, voxL, voxH, fxStart: palSpec.fxStart, minCluster });
      }
      frames[st].push(packTightBox(vox, { voxW, voxL, voxH }));
    }
    const b0 = frames[st][0];
    console.log(`  ${st.padEnd(14)}: ${frames[st].length} frame(s) (F00 sub-box ${b0.w}x${b0.l}x${b0.h} @ z=${b0.z0}..${b0.z0 + b0.h - 1})`);
  }

  const refBox = frames[firstState][0];
  const resolvedZMid = zMidRef ?? (refBox.z0 + refBox.h * 0.5);
  const resolvedPyBase = pyBase ?? Math.round(canvasH * 0.56);

  const { payload, totalRawBytes, totalDeflateBytes } = compressFramesPayload({
    frames,
    actions: stateNames,
    voxW, voxL, voxH,
    canvasW, canvasH,
    zMidRef: resolvedZMid,
    fxStart: palSpec.fxStart,
    palette: palSpec.palette,
    creaseMap: palSpec.creaseMap,
  });
  // Store pyBase & prop metadata cleanly inside the voxel JSON
  payload.id = id;
  payload.pyBase = resolvedPyBase;
  console.log(
    `  Packed voxel payload: ${(totalRawBytes / 1024).toFixed(1)} KB raw -> ${(totalDeflateBytes / 1024).toFixed(1)} KB deflate (${((totalDeflateBytes / Math.max(1, totalRawBytes)) * 100).toFixed(1)}%)`
  );

  const projector = createProjector({
    voxW, voxL,
    canvasW, canvasH,
    zMidRef: resolvedZMid,
    fxStart: palSpec.fxStart,
    palette: palSpec.palette,
    creaseMap: palSpec.creaseMap,
    pyBase: resolvedPyBase,
  });

  // --- Gate 1 & Gate 2 ---
  console.log('\n2. Running deterministic prop verification gates...');
  const yaws = [0, 45, 90, 135, 180, 225, 270, 315];
  let clipFailures = 0;
  let minTop = 999, minBot = 999, minSide = 999;
  let totalRenders = 0;

  for (const st of stateNames) {
    for (let f = 0; f < frames[st].length; f++) {
      const box = frames[st][f];
      for (const pitch of pitches) {
        for (const yaw of yaws) {
          const { bbox } = projector.renderFrame1x(box, yaw, pitch, [0, 0, 0, 0], 'none');
          totalRenders++;
          const topM = bbox.minY;
          const botM = (canvasH - 1) - bbox.maxY;
          const leftM = bbox.minX;
          const rightM = (canvasW - 1) - bbox.maxX;
          if (topM <= 0 || botM <= 0 || leftM <= 0 || rightM <= 0) {
            clipFailures++;
            console.error(`  CLIP FAIL: ${st} F${f} yaw=${yaw} pitch=${pitch} bbox=${JSON.stringify(bbox)}`);
          }
          if (topM < minTop) minTop = topM;
          if (botM < minBot) minBot = botM;
          if (Math.min(leftM, rightM) < minSide) minSide = Math.min(leftM, rightM);
        }
      }
    }
  }

  const r0 = projector.renderFrame1x(refBox, 0, 24, [0, 0, 0, 0], 'none');
  const r180 = projector.renderFrame1x(refBox, 180, 24, [0, 0, 0, 0], 'none');
  let nonBinaryAlpha = 0;
  for (let i = 3; i < r0.rgba.length; i += 4) {
    if (r0.rgba[i] !== 0 && r0.rgba[i] !== 255) nonBinaryAlpha++;
  }
  const paletteCount = palSpec.palette.length - 1;
  const symPass = !checkSymmetry || (r0.bbox.w === r180.bbox.w);

  console.log(`  Gate 1 (Clip check across ${totalRenders} renders): ${clipFailures === 0 ? 'PASS' : 'FAIL'} (${clipFailures} border touches)`);
  console.log(`  Gate 1 (Margins): minTop=${minTop}px, minBot=${minBot}px, minSide=${minSide}px, bbox@0°=${r0.bbox.w}x${r0.bbox.h}px`);
  console.log(`  Gate 2 (0° vs 180° width parity): w(0°)=${r0.bbox.w}px, w(180°)=${r180.bbox.w}px -> ${symPass ? 'PASS' : 'FAIL'}`);
  console.log(`  Gate 2 (Pixel purity): binaryAlpha=${nonBinaryAlpha === 0 ? 'PASS (100%)' : 'FAIL'}, paletteCount=${paletteCount} (budget <= 28)`);

  if (clipFailures > 0 || !symPass || nonBinaryAlpha > 0 || paletteCount > 28) {
    throw new Error(`Prop verification gate failed for "${id}"!`);
  }

  // --- Diagnostic Sheets ---
  console.log('\n3. Exporting diagnostic PNG contact sheets...');
  const autoSliceZs = sliceZs || [
    refBox.z0 + 1,
    refBox.z0 + Math.floor(refBox.h * 0.25),
    refBox.z0 + Math.floor(refBox.h * 0.5),
    refBox.z0 + Math.floor(refBox.h * 0.75),
    refBox.z0 + Math.max(1, refBox.h - 2),
  ];
  const autoSliceNames = sliceNames || autoSliceZs.map((z) => `Z${String(z).padStart(2, '0')}`);

  exportSlicesSheet(path.join(resolvedPreviewDir, `${prefix}-slices.png`), refBox, {
    voxW, voxL, palette: palSpec.palette, sliceZs: autoSliceZs, sliceNames: autoSliceNames,
  });

  // Custom crop-safe turntable & ortho for wider props
  const cropW = clamp(Math.max(128, Math.ceil((Math.max(voxW, voxL) * 1.45) / 2) * 2), 128, canvasW);
  const cropH = clamp(Math.max(140, canvasH - 4), 140, canvasH);
  const cropX0 = (canvasW - cropW) >> 1;
  const cropY0 = (canvasH - cropH) >> 1;

  // Turntable sheet (8 isometric views at pitch 24°)
  {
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
      const { rgba } = projector.renderFrame1x(refBox, yaw, 24, [250, 248, 242, 255], shadowStyle);
      blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
      drawLabel(buf, sw, `${yaw}`, dx0 + 8, dy0 + 8, 2);
    });
    writePNG(path.join(resolvedPreviewDir, `${prefix}-turntable-sheet.png`), sw, sh, buf);
  }

  // Ortho audit (TOP, FRONT, SIDE, BACK)
  {
    const orthoViews = [
      { label: 'TOP', yaw: 90, pitch: 84 },
      { label: 'FRONT', yaw: 0, pitch: 14 },
      { label: 'SIDE', yaw: 90, pitch: 14 },
      { label: 'BACK', yaw: 180, pitch: 14 },
    ];
    const scale = 2, pad = 12;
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
      const { rgba } = projector.renderFrame1x(refBox, v.yaw, v.pitch, [247, 244, 236, 255], 'none');
      blitScaled(buf, sw, rgba, canvasW, canvasH, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
      drawLabel(buf, sw, v.label, dx0 + 10, dy0 + 10, 2);
    });
    writePNG(path.join(resolvedPreviewDir, `${prefix}-ortho-audit.png`), sw, sh, buf);
  }

  // States / animation sheet
  exportStatesSheet(path.join(resolvedPreviewDir, `${prefix}-states-sheet.png`), frames, stateNames, projector, {
    yaw: 35,
    pitch: 24,
    shadowStyle,
    bgRGBA,
  });

  fs.writeFileSync(voxelOutPath, JSON.stringify(payload));

  if (buildViewer) {
    console.log('\n4. Building self-contained calm-isometric preview viewer...');
    buildViewerHtml({
      dataPath: voxelOutPath,
      outHtmlPath: path.join(resolvedPreviewDir, buildViewer === true ? 'viewer.html' : buildViewer),
      title,
      accentHex,
      accentBorderHex,
      defaultAction: firstState,
      defaultYaw: 35,
      defaultPitch: 24,
      defaultAutoOrbit: false,
    });
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\nDONE "${id}" in ${elapsed}s -> ${voxelOutPath} (${(fs.statSync(voxelOutPath).size / 1024).toFixed(1)} KB)`);
  return { voxelOutPath, payload, frames, projector };
}
