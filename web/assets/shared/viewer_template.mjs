/**
 * Shared self-contained interactive HTML5 Canvas 2D pixel-voxel preview viewer.
 * Calm isometric default (no continuous spinning unless toggled on), with 4 snapped
 * isometric angles (SE/SW/NW/NE), manual drag/sliders for asset QA, and crisp 1x
 * nearest-neighbor scaling via ResizeObserver.
 */
import fs from 'node:fs';
import path from 'node:path';

export function buildViewerHtml({
  dataPath,
  outHtmlPath,
  title = 'Stacked Pixel Duck',
  accentHex = '#ffd422',
  accentBorderHex = '#ffec4c',
  defaultAction = 'idle',
  defaultYaw = 32,
  defaultPitch = 24,
  defaultAutoOrbit = false,
}) {
  const dataJson = fs.readFileSync(dataPath, 'utf8');
  const parsed = JSON.parse(dataJson);
  const actionList = Object.keys(parsed.actions);
  const colorCount = parsed.palette.length - 1;
  const cycleSummary = actionList.every((k) => parsed.actions[k].length === 16)
    ? `${actionList.length}×16 voxel cycles`
    : `${actionList.length} state${actionList.length === 1 ? '' : 's'}`;
  const actionButtonsHtml = actionList
    .map((act) => {
      const label = act.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
      const cls = act === defaultAction ? ' class="active"' : '';
      return `        <button data-action="${act}"${cls}>${label}</button>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${title}</title>
<style>
  :root {
    --bg: #14121b;
    --panel: #1d1a27;
    --panel-border: rgba(255, 255, 255, 0.09);
    --text: #f3f0e8;
    --muted: #a6a0b5;
    --accent: ${accentHex};
    --accent-border: ${accentBorderHex};
    --accent-swim: #3a9ed4;
    --gold: #ffd422;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
  }
  .app {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    height: 100%;
    padding: 14px 16px 16px;
    gap: 12px;
  }
  .header {
    width: 100%;
    max-width: 960px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-shrink: 0;
  }
  .title-group {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .badge {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    background: var(--accent);
    box-shadow: 0 0 0 2px var(--gold);
    flex-shrink: 0;
  }
  h1 {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.01em;
  }
  .meta {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .stage-wrap {
    flex: 1 1 auto;
    width: 100%;
    max-width: 960px;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
  }
  .stage-frame {
    position: relative;
    border-radius: 14px;
    overflow: hidden;
    border: 1px solid var(--panel-border);
    box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
    background: #f7f4ec;
    touch-action: none;
    cursor: grab;
    user-select: none;
  }
  .stage-frame:active { cursor: grabbing; }
  canvas#stage {
    display: block;
    image-rendering: pixelated;
    image-rendering: crisp-edges;
  }
  .hint {
    position: absolute;
    right: 10px;
    bottom: 8px;
    padding: 4px 8px;
    border-radius: 6px;
    background: rgba(21, 18, 32, 0.72);
    color: #f3f0e8;
    font-size: 11px;
    letter-spacing: 0.02em;
    pointer-events: none;
    backdrop-filter: blur(4px);
  }
  .controls {
    width: 100%;
    max-width: 960px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    border-radius: 14px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex-shrink: 0;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .actions, .iso-views {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  button {
    appearance: none;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(255, 255, 255, 0.04);
    color: var(--text);
    padding: 7px 13px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    transition: background 0.12s ease, border-color 0.12s ease, transform 0.08s ease;
  }
  button:hover { background: rgba(255, 255, 255, 0.10); }
  button:active { transform: translateY(1px); }
  button.active {
    background: var(--accent);
    border-color: var(--accent-border);
    color: #ffffff;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.25);
  }
  button.active[data-action="swim"] {
    background: var(--accent-swim);
    border-color: #70d4f4;
    box-shadow: 0 2px 12px rgba(58, 158, 212, 0.35);
  }
  button.iso-btn {
    padding: 6px 10px;
    font-size: 12px;
    color: var(--muted);
  }
  button.iso-btn.selected {
    color: var(--gold);
    border-color: rgba(255, 212, 34, 0.5);
    background: rgba(255, 212, 34, 0.12);
  }
  button.toggle.on {
    background: rgba(255, 212, 34, 0.16);
    border-color: rgba(255, 212, 34, 0.55);
    color: var(--gold);
  }
  .sliders {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px;
    width: 100%;
  }
  .slider-group {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 12px;
    color: var(--muted);
  }
  .slider-group label {
    min-width: 38px;
    font-weight: 600;
    color: var(--text);
  }
  .slider-group input[type="range"] {
    flex: 1 1 auto;
    accent-color: var(--accent);
    cursor: pointer;
    margin: 0;
  }
  .slider-group .val {
    min-width: 36px;
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: var(--text);
  }
  @media (max-width: 600px) {
    .app { padding: 10px 10px 12px; gap: 10px; }
    .header { flex-direction: column; align-items: flex-start; gap: 2px; }
    h1 { font-size: 14px; }
    .meta { font-size: 11px; }
    .controls { padding: 10px; gap: 8px; }
    button { padding: 6px 10px; font-size: 12px; }
    .sliders { grid-template-columns: 1fr; gap: 8px; }
  }
</style>
</head>
<body>
<div class="app">
  <header class="header">
    <div class="title-group">
      <span class="badge" aria-hidden="true"></span>
      <h1>${title}</h1>
    </div>
    <div class="meta" id="statusMeta">Loading voxels...</div>
  </header>

  <main class="stage-wrap" id="stageWrap">
    <div class="stage-frame" id="stageFrame">
      <canvas id="stage" width="${parsed.canvasW}" height="${parsed.canvasH}"></canvas>
      <div class="hint" id="hint">Isometric snap or drag · Keys 1–${actionList.length}</div>
    </div>
  </main>

  <section class="controls" aria-label="Animation and camera controls">
    <div class="row">
      <div class="actions" id="actionBtns">
${actionButtonsHtml}
      </div>
      <div class="iso-views">
        <button class="iso-btn selected" data-iso="35">Iso SE</button>
        <button class="iso-btn" data-iso="125">Iso SW</button>
        <button class="iso-btn" data-iso="215">Iso NW</button>
        <button class="iso-btn" data-iso="305">Iso NE</button>
        <button id="orbitBtn" class="toggle${defaultAutoOrbit ? ' on' : ''}" aria-pressed="${defaultAutoOrbit}">Auto-orbit</button>
      </div>
    </div>
    <div class="sliders">
      <div class="slider-group">
        <label for="yawSlider">Yaw</label>
        <input id="yawSlider" type="range" min="0" max="359" step="1" value="${defaultYaw}" />
        <span class="val" id="yawVal">${defaultYaw}°</span>
      </div>
      <div class="slider-group">
        <label for="pitchSlider">Pitch</label>
        <input id="pitchSlider" type="range" min="14" max="66" step="1" value="${defaultPitch}" />
        <span class="val" id="pitchVal">${defaultPitch}°</span>
      </div>
    </div>
  </section>
</div>

<script id="voxel-data" type="application/json">${dataJson}</script>
<script>
(async function () {
  'use strict';

  const rawPayload = JSON.parse(document.getElementById('voxel-data').textContent);
  const {
    voxW, voxL, voxH,
    canvasW, canvasH,
    zMidRef, fxStart,
    pyBase = 79.0,
    palette, creaseMap,
    actions: encodedActions
  } = rawPayload;

  const CREASE = new Uint8Array(creaseMap);
  const PAL_R = new Uint8Array(palette.length);
  const PAL_G = new Uint8Array(palette.length);
  const PAL_B = new Uint8Array(palette.length);
  for (let i = 0; i < palette.length; i++) {
    PAL_R[i] = palette[i][0];
    PAL_G[i] = palette[i][1];
    PAL_B[i] = palette[i][2];
  }

  async function inflateB64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  const actions = {};
  const actionNames = Object.keys(encodedActions);
  await Promise.all(actionNames.map(async (name) => {
    const list = encodedActions[name];
    actions[name] = await Promise.all(list.map(async ([x0, y0, z0, w, l, h, b64]) => ({
      x0, y0, z0, w, l, h, data: await inflateB64(b64)
    })));
  }));

  const stageWrap = document.getElementById('stageWrap');
  const stageFrame = document.getElementById('stageFrame');
  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.imageSmoothingEnabled = false;

  const statusMeta = document.getElementById('statusMeta');
  const yawSlider = document.getElementById('yawSlider');
  const pitchSlider = document.getElementById('pitchSlider');
  const yawVal = document.getElementById('yawVal');
  const pitchVal = document.getElementById('pitchVal');
  const orbitBtn = document.getElementById('orbitBtn');
  const actionBtns = Array.from(document.querySelectorAll('#actionBtns button'));
  const isoBtns = Array.from(document.querySelectorAll('.iso-btn'));

  function resizeStage() {
    const rect = stageWrap.getBoundingClientRect();
    const availW = Math.max(128, Math.floor(rect.width));
    const availH = Math.max(72, Math.floor(rect.height));
    const intScale = Math.floor(Math.min(availW / canvasW, availH / canvasH));
    let cssW, cssH;
    if (intScale >= 2) {
      cssW = canvasW * intScale;
      cssH = canvasH * intScale;
    } else {
      const scale = Math.min(availW / canvasW, availH / canvasH);
      cssW = Math.round(canvasW * scale);
      cssH = Math.round(canvasH * scale);
    }
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    stageFrame.style.width = cssW + 'px';
    stageFrame.style.height = cssH + 'px';
  }

  new ResizeObserver(resizeStage).observe(stageWrap);
  resizeStage();

  const imgData = ctx.createImageData(canvasW, canvasH);
  const imgBytes = imgData.data;
  const colBuf = new Uint8Array(canvasW * canvasH);
  const outBuf = new Uint8Array(canvasW * canvasH);
  const depBuf = new Float32Array(canvasW * canvasH);

  const halfW = voxW * 0.5;
  const halfL = voxL * 0.5;
  const pxC = (canvasW >> 1) + ((voxW & 1) ? 0.5 : 0.0);

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  let swimBlend = ${defaultAction === 'swim' ? 1 : 0};
  const BG_LAND = [247, 244, 236];
  const BG_SWIM = [228, 245, 252];
  const SH_LAND = [223, 217, 204];
  const SH_SWIM = [168, 224, 244];

  function renderBox(box, yawDeg, pitchDeg) {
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

    const ixMin = clamp(Math.floor(sxLo) - 2, 0, canvasW - 1);
    const ixMax = clamp(Math.ceil(sxHi) + 2, 0, canvasW - 1);
    const iyMin = clamp(Math.floor(syLo) - 2, 0, canvasH - 1);
    const iyMax = clamp(Math.ceil(syHi) + 2, 0, canvasH - 1);

    const sliceStride = bw * bl;
    const invYScale = 1.0 / yScale;
    const invSub = 1.0 / substeps;

    const vy00 = rxMin * sinT + ryMin * cosT;
    const vy10 = rxMax * sinT + ryMin * cosT;
    const vy01 = rxMin * sinT + ryMax * cosT;
    const vy11 = rxMax * sinT + ryMax * cosT;
    const minVy = Math.min(vy00, vy10, vy01, vy11) * yScale;
    const maxVy = Math.max(vy00, vy10, vy01, vy11) * yScale;

    for (let iz = 0; iz < bh; iz++) {
      const zWorld = z0 + iz;
      const zOffset = iz * sliceStride;
      for (let s = 0; s < substeps; s++) {
        const zEff = zWorld + s * invSub;
        const zScreenShift = zEff * zScale;
        const zDepthTerm = zEff * yScale;
        const sy0 = clamp(Math.floor(pyC + minVy - zScreenShift) - 1, iyMin, iyMax);
        const sy1 = clamp(Math.ceil(pyC + maxVy - zScreenShift) + 1, iyMin, iyMax);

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

    outBuf.set(colBuf);
    const yLo = Math.max(0, iyMin - 1), yHi = Math.min(canvasH - 1, iyMax + 1);
    const xLo = Math.max(0, ixMin - 1), xHi = Math.min(canvasW - 1, ixMax + 1);
    for (let sy = yLo; sy <= yHi; sy++) {
      const rowOff = sy * canvasW;
      for (let sx = xLo; sx <= xHi; sx++) {
        const idx = rowOff + sx;
        const pal = colBuf[idx];
        if (pal > 0 && pal < fxStart) {
          const d = depBuf[idx];
          let maxN = d;
          if (sx > 0 && colBuf[idx - 1] > 0 && colBuf[idx - 1] < fxStart && depBuf[idx - 1] > maxN) maxN = depBuf[idx - 1];
          if (sx + 1 < canvasW && colBuf[idx + 1] > 0 && colBuf[idx + 1] < fxStart && depBuf[idx + 1] > maxN) maxN = depBuf[idx + 1];
          if (sy > 0 && colBuf[idx - canvasW] > 0 && colBuf[idx - canvasW] < fxStart && depBuf[idx - canvasW] > maxN) maxN = depBuf[idx - canvasW];
          if (sy + 1 < canvasH && colBuf[idx + canvasW] > 0 && colBuf[idx + canvasW] < fxStart && depBuf[idx + canvasW] > maxN) maxN = depBuf[idx + canvasW];
          if (maxN - d > 8.5) outBuf[idx] = CREASE[pal];
        } else {
          const curDepth = pal >= fxStart ? depBuf[idx] : -1e9;
          let touches = false;
          if (sx > 0 && colBuf[idx - 1] > 0 && colBuf[idx - 1] < fxStart && depBuf[idx - 1] > curDepth) touches = true;
          else if (sx + 1 < canvasW && colBuf[idx + 1] > 0 && colBuf[idx + 1] < fxStart && depBuf[idx + 1] > curDepth) touches = true;
          else if (sy > 0 && colBuf[idx - canvasW] > 0 && colBuf[idx - canvasW] < fxStart && depBuf[idx - canvasW] > curDepth) touches = true;
          else if (sy + 1 < canvasH && colBuf[idx + canvasW] > 0 && colBuf[idx + canvasW] < fxStart && depBuf[idx + canvasW] > curDepth) touches = true;
          if (touches) outBuf[idx] = 1;
        }
      }
    }

    const bgR = Math.round(BG_LAND[0] + (BG_SWIM[0] - BG_LAND[0]) * swimBlend);
    const bgG = Math.round(BG_LAND[1] + (BG_SWIM[1] - BG_LAND[1]) * swimBlend);
    const bgB = Math.round(BG_LAND[2] + (BG_SWIM[2] - BG_LAND[2]) * swimBlend);
    for (let i = 0, p = 0; i < canvasW * canvasH; i++, p += 4) {
      imgBytes[p] = bgR; imgBytes[p + 1] = bgG; imgBytes[p + 2] = bgB; imgBytes[p + 3] = 255;
    }

    const shR = Math.round(SH_LAND[0] + (SH_SWIM[0] - SH_LAND[0]) * swimBlend);
    const shG = Math.round(SH_LAND[1] + (SH_SWIM[1] - SH_LAND[1]) * swimBlend);
    const shB = Math.round(SH_LAND[2] + (SH_SWIM[2] - SH_LAND[2]) * swimBlend);
    const baseRx = Math.max(13, 24 - z0 * 0.45);
    const shRx = baseRx + (37 - baseRx) * swimBlend;
    const shRy = Math.max(1.5, shRx * yScale);
    const shCy = pyC - (21.0 * swimBlend) * zScale;
    const sY0 = clamp(Math.floor(shCy - shRy) - 1, 0, canvasH - 1);
    const sY1 = clamp(Math.ceil(shCy + shRy) + 1, 0, canvasH - 1);
    const sX0 = clamp(Math.floor(pxC - shRx) - 1, 0, canvasW - 1);
    const sX1 = clamp(Math.ceil(pxC + shRx) + 1, 0, canvasW - 1);
    for (let sy = sY0; sy <= sY1; sy++) {
      const dy = (sy + 0.5 - shCy) / shRy;
      const dy2 = dy * dy;
      for (let sx = sX0; sx <= sX1; sx++) {
        const dx = (sx + 0.5 - pxC) / shRx;
        if (dx * dx + dy2 <= 1.0) {
          const p = (sy * canvasW + sx) * 4;
          imgBytes[p] = shR; imgBytes[p + 1] = shG; imgBytes[p + 2] = shB;
        }
      }
    }

    for (let sy = yLo; sy <= yHi; sy++) {
      const rowOff = sy * canvasW;
      for (let sx = xLo; sx <= xHi; sx++) {
        const pal = outBuf[rowOff + sx];
        if (pal !== 0) {
          const p = (rowOff + sx) * 4;
          imgBytes[p] = PAL_R[pal];
          imgBytes[p + 1] = PAL_G[pal];
          imgBytes[p + 2] = PAL_B[pal];
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
  }

  let currentAction = ${JSON.stringify(defaultAction)};
  let animTime = 0;
  let yaw = ${defaultYaw};
  let pitch = ${defaultPitch};
  let autoOrbit = ${defaultAutoOrbit};
  let isDragging = false;
  let dragStartX = 0, dragStartY = 0, dragYaw0 = 0, dragPitch0 = 0;

  function setAction(next) {
    if (!actions[next] || next === currentAction) return;
    currentAction = next;
    animTime = 0;
    actionBtns.forEach(btn => btn.classList.toggle('active', btn.dataset.action === next));
  }

  function syncSliders() {
    const yDisp = ((Math.round(yaw) % 360) + 360) % 360;
    const pDisp = Math.round(pitch);
    yawSlider.value = String(yDisp);
    yawVal.textContent = yDisp + '°';
    pitchSlider.value = String(pDisp);
    pitchVal.textContent = pDisp + '°';
    isoBtns.forEach(b => b.classList.toggle('selected', Math.abs(Number(b.dataset.iso) - yDisp) <= 4 && pDisp >= 22 && pDisp <= 28));
  }

  function setAutoOrbit(on) {
    autoOrbit = on;
    orbitBtn.classList.toggle('on', on);
    orbitBtn.setAttribute('aria-pressed', String(on));
  }

  actionBtns.forEach(btn => btn.addEventListener('click', () => setAction(btn.dataset.action)));
  isoBtns.forEach(btn => btn.addEventListener('click', () => {
    yaw = Number(btn.dataset.iso);
    pitch = 24;
    setAutoOrbit(false);
    syncSliders();
  }));
  orbitBtn.addEventListener('click', () => setAutoOrbit(!autoOrbit));

  yawSlider.addEventListener('input', () => {
    yaw = Number(yawSlider.value);
    setAutoOrbit(false);
    syncSliders();
  });
  pitchSlider.addEventListener('input', () => {
    pitch = Number(pitchSlider.value);
    syncSliders();
  });

  stageFrame.addEventListener('pointerdown', (e) => {
    isDragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragYaw0 = yaw;
    dragPitch0 = pitch;
    setAutoOrbit(false);
    stageFrame.setPointerCapture(e.pointerId);
  });
  stageFrame.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    yaw = ((dragYaw0 + dx * 0.55) % 360 + 360) % 360;
    pitch = clamp(dragPitch0 + dy * 0.28, 14, 66);
    syncSliders();
  });
  stageFrame.addEventListener('pointerup', () => { isDragging = false; });
  stageFrame.addEventListener('pointercancel', () => { isDragging = false; });

  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    const k = e.key.toLowerCase();
    const num = Number(k);
    if (num >= 1 && num <= actionNames.length) {
      setAction(actionNames[num - 1]);
      return;
    }
    if (k === 'w') setAction('walk');
    else if (k === 's') setAction('swim');
    else if (k === ' ') { e.preventDefault(); setAction('jump'); }
    else if (k === 'f') setAction('wave');
    else if (k === 'i') setAction('idle');
    else if (k === 'o') setAutoOrbit(!autoOrbit);
  });

  window.__duckViewer = {
    getState: () => ({ action: currentAction, yaw, pitch, autoOrbit, canvasW, canvasH }),
    setAction,
    setCamera: (y, p) => { yaw = y; pitch = clamp(p, 14, 66); setAutoOrbit(false); syncSliders(); },
  };

  statusMeta.textContent = '${parsed.canvasW}×${parsed.canvasH} · ${colorCount} colors · ${cycleSummary}';
  syncSliders();

  let lastTs = null;
  const ACTION_FPS = {
    idle: 10, walk: 16, swim: 14, jump: 16, wave: 14,
    code: 16, think: 10, talk: 15, sleep: 8,
    coding: 6, thinking: 5, tests_pass: 6, tests_fail: 8, conflict: 8,
    workers_active: 6, inkling_review: 6, error: 8, brewing: 7, water: 6,
  };

  function tick(ts) {
    if (lastTs === null) lastTs = ts;
    const dt = Math.max(0, Math.min(0.05, (ts - lastTs) / 1000));
    lastTs = ts;

    if (autoOrbit && !isDragging) {
      yaw = (yaw + dt * 38) % 360;
      syncSliders();
    }

    const targetSwim = currentAction === 'swim' ? 1 : 0;
    swimBlend += (targetSwim - swimBlend) * Math.min(1, dt * 10);

    const fps = ACTION_FPS[currentAction] || 14;
    animTime += dt * fps;
    const list = actions[currentAction];
    const fIdx = ((Math.floor(animTime) % list.length) + list.length) % list.length;

    renderBox(list[fIdx], yaw, pitch);
    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
})();
</script>
</body>
</html>
`;

  fs.mkdirSync(path.dirname(outHtmlPath), { recursive: true });
  fs.writeFileSync(outHtmlPath, html, 'utf8');
  const sz = fs.statSync(outHtmlPath).size;
  console.log(`Built self-contained viewer: ${outHtmlPath} (${(sz / 1024).toFixed(1)} KB)`);
}
