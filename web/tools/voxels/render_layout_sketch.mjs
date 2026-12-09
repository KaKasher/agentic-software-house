#!/usr/bin/env node
/**
 * Renders a spacious, airy 16x12 canonical 0.5x-scale isometric pixel-art studio
 * layout sketch directly from all compiled voxel assets (seamless plain walls,
 * wide walkways between all 6 workstations, roomy standup plaza, coffee lounge,
 * and a large 5x6 sunken indoor duck pond) PLUS a matching top-down blueprint.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { clamp, writePNG, blitScaled, drawLabel } from './shared/voxel_core.mjs';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ASSETS_DIR = path.join(WEB_DIR, 'assets');
const PREVIEWS_DIR = path.join(WEB_DIR, '.asset-previews');
fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
const OUT_SKETCH = path.join(PREVIEWS_DIR, 'office-layout-sketch.png');
const OUT_BLUEPRINT = path.join(PREVIEWS_DIR, 'office-floorplan-blueprint.png');

const TILE = 48; // canonical 48x48 voxel tile
const COLS = 16; // X: 0..15 (East)
const ROWS = 12; // Y: 0..11 (South)
const FLOOR_Z = 12; // top walking surface of wood_floor tiles
const WATER_Z = 8;  // top surface of pond_water tiles

const assetCache = new Map();
function loadAsset(relPath) {
  if (assetCache.has(relPath)) return assetCache.get(relPath);
  const raw = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, relPath), 'utf8'));
  const frames = {};
  for (const [act, list] of Object.entries(raw.actions)) {
    frames[act] = list.map(([x0, y0, z0, w, l, h, b64]) => ({
      x0, y0, z0, w, l, h,
      data: new Uint8Array(zlib.inflateRawSync(Buffer.from(b64, 'base64'))),
    }));
  }
  const obj = {
    relPath,
    voxW: raw.voxW,
    voxL: raw.voxL,
    voxH: raw.voxH,
    fxStart: raw.fxStart,
    palette: raw.palette,
    creaseMap: new Uint8Array(raw.creaseMap),
    frames,
  };
  assetCache.set(relPath, obj);
  return obj;
}

/**
 * Airy, Zero-Crowding 16 x 12 Duck Software House Floorplan:
 * - Clean seamless back walls: mostly calm `plain` sunlit plaster + 4 spaced windows + 1 single framed duck art!
 * - NW Corner (C0.7, R0.7): Local llama.cpp GPU Server Rack with generous clearance
 * - North Wall Center (C5.0, R0.45): Standing Kanban Whiteboard + wide 2-tile standup plaza in front
 * - Worker Bay Row 1 (R2.5): Desk 1 (Michał @ C2.2) & Desk 2 (Jan @ C6.5) — 2.5 full empty tiles apart!
 * - Worker Bay Row 2 (R5.8): Desk 3 (Żaneta @ C2.2) & Desk 4 (Marek @ C6.5) — wide 2.3-tile main corridor between rows!
 * - Lead & Review Hub on spacious 6x3 Studio Rug (R9.2): Ewa (@ C3.2) & Tomek (@ C7.3) — wide aisle above & below!
 * - West Coffee Lounge (C0.6, R8.2): Espresso Bar with open standing space + corner Monstera plants
 * - Indoor Courtyard Pond (C10..15, R1..8): Spacious 5x6 sunken aqua pool (C11..15, R2..7), seamless limestone curb,
 *   Cedar Duck Dock (C10.55, R4.8), lotus lily pads, cattails, and wide sunlit pond deck (R9..11) with Cedar Nap Bench!
 */
function buildScenePlacements() {
  const items = [];
  let nextObjGroup = 10; // 1 = floor/curb, 2 = water, 3 = walls, 10+ = distinct outlined props/ducks

  const tileCenter = (col, row) => ({
    wx: (col + 0.5) * TILE,
    wy: (row + 0.5) * TILE,
  });

  // --- 1. FLOOR & SUNKEN POND TILES (16 x 12) ---
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const { wx, wy } = tileCenter(col, row);
      const isWater = col >= 11 && col <= 15 && row >= 2 && row <= 7;
      const isNWCurb = col === 10 && row === 1;
      const isNorthCurb = row === 1 && col >= 11 && col <= 15;
      const isWestCurb = col === 10 && row >= 2 && row <= 7;
      const isSWCurb = col === 10 && row === 8;
      const isSouthCurb = row === 8 && col >= 11 && col <= 15;
      const isRug = col >= 2 && col <= 8 && row >= 8 && row <= 10;

      if (isWater) {
        items.push({
          asset: 'environment/office-tiles/pond_water_voxels.json',
          action: 'water', frame: (col + row) % 8,
          wx, wy, wz: 0, rotDeg: 0, groupId: 2,
        });
      } else if (isNWCurb) {
        items.push({
          asset: 'environment/office-tiles/pond_curb_voxels.json',
          action: 'corner', frame: 0,
          wx, wy, wz: 0, rotDeg: 0, groupId: 1,
        });
      } else if (isNorthCurb) {
        items.push({
          asset: 'environment/office-tiles/pond_curb_voxels.json',
          action: 'straight', frame: 0,
          wx, wy, wz: 0, rotDeg: 0, groupId: 1,
        });
      } else if (isWestCurb) {
        items.push({
          asset: 'environment/office-tiles/pond_curb_voxels.json',
          action: 'straight', frame: 0,
          wx, wy, wz: 0, rotDeg: 90, groupId: 1,
        });
      } else if (isSWCurb) {
        items.push({
          asset: 'environment/office-tiles/pond_curb_voxels.json',
          action: 'corner', frame: 0,
          wx, wy, wz: 0, rotDeg: 90, groupId: 1,
        });
      } else if (isSouthCurb) {
        items.push({
          asset: 'environment/office-tiles/pond_curb_voxels.json',
          action: 'straight', frame: 0,
          wx, wy, wz: 0, rotDeg: 180, groupId: 1,
        });
      } else {
        items.push({
          asset: 'environment/office-tiles/wood_floor_voxels.json',
          action: isRug ? 'rug_tile' : 'oak_plank', frame: 0,
          wx, wy, wz: 0, rotDeg: 0, groupId: 1,
        });
      }
    }
  }

  // --- 2. SEAMLESS CUTAWAY BACK WALLS (mostly calm empty `plain` plaster + spaced windows + 1 art poster!) ---
  // loft_wall body spans local y = 4..13 (center y=8.5 in 20-vox L, front inner plaster face at y=13 -> local +3.5).
  // Placing North wall at wy = -4 puts its front plaster face right at world y = -0.5 (flush with row 0 edge!).
  // Corner pillar sits at (-4, -4) sealing the NW wall junction seamlessly!
  items.push({
    asset: 'environment/office-tiles/loft_wall_voxels.json',
    action: 'corner', frame: 0,
    wx: -4, wy: -4, wz: FLOOR_Z, rotDeg: 0, groupId: 3,
  });

  const northPattern = [
    'plain', 'plain', 'window', 'plain', 'plain', 'plain', 'plain', 'window',
    'plain', 'plain', 'plain', 'window', 'window', 'plain', 'plain', 'plain',
  ];
  for (let col = 0; col < COLS; col++) {
    items.push({
      asset: 'environment/office-tiles/loft_wall_voxels.json',
      action: northPattern[col], frame: 0,
      wx: (col + 0.5) * TILE, wy: -4, wz: FLOOR_Z, rotDeg: 0, groupId: 3,
    });
  }

  // West wall: mostly calm `plain` plaster, 2 bright loft windows, and 1 single framed duck mascot painting!
  const westPattern = [
    'plain', 'plain', 'window', 'plain', 'plain', 'plaster',
    'plain', 'window', 'plain', 'plain', 'plain', 'plain',
  ];
  for (let row = 0; row < ROWS; row++) {
    items.push({
      asset: 'environment/office-tiles/loft_wall_voxels.json',
      action: westPattern[row], frame: 0,
      wx: -4, wy: (row + 0.5) * TILE, wz: FLOOR_Z, rotDeg: 90, groupId: 3,
    });
  }

  const addProp = (asset, action, frame, wx, wy, wz, rotDeg = 0) => {
    items.push({ asset, action, frame, wx, wy, wz, rotDeg, groupId: nextObjGroup++ });
  };

  // --- 3. BACK-WALL TECH, KANBAN, ESPRESSO LOUNGE & MONSTERA PLANTS ---
  addProp('furniture/gpu-server-rack/gpu_server_rack_voxels.json', 'workers_active', 1, 0.72 * TILE, 0.65 * TILE, FLOOR_Z, 0);
  addProp('furniture/kanban-whiteboard/kanban_whiteboard_voxels.json', 'sprint_active', 0, 5.0 * TILE, 0.45 * TILE, FLOOR_Z, 0);
  addProp('furniture/coffee-monstera/coffee_station_voxels.json', 'brewing', 2, 0.65 * TILE, 8.2 * TILE, FLOOR_Z, 90);

  // Just 3 airy corner Monstera plants (plenty of breathing room!)
  addProp('furniture/coffee-monstera/monstera_plant_voxels.json', 'idle', 0, 15.25 * TILE, 0.65 * TILE, FLOOR_Z, 0);
  addProp('furniture/coffee-monstera/monstera_plant_voxels.json', 'idle', 4, 0.72 * TILE, 11.15 * TILE, FLOOR_Z, 45);
  addProp('furniture/coffee-monstera/monstera_plant_voxels.json', 'idle', 2, 9.25 * TILE, 0.65 * TILE, FLOOR_Z, 30);

  // --- 4. SIX SPACIOUS WORKSTATIONS (Huge 2.5+ tile walkways between every desk!) ---
  function addWorkstation({ wx, wy, rotDeg, deskVariant = 'standard', crtState = 'coding', crtFrame = 1, chairOffset = 34 }) {
    addProp('furniture/dev-desk-chair/desk_voxels.json', deskVariant, 0, wx, wy, FLOOR_Z, rotDeg);
    addProp('furniture/crt-workstation/crt_workstation_voxels.json', crtState, crtFrame, wx, wy, FLOOR_Z + 36, rotDeg);
    const rad = (rotDeg * Math.PI) / 180;
    const fx = Math.sin(rad);
    const fy = Math.cos(rad);
    addProp('furniture/dev-desk-chair/chair_voxels.json', 'idle', 0, wx + fx * chairOffset, wy + fy * chairOffset, FLOOR_Z, (rotDeg + 180) % 360);
  }

  // Worker Row 1 (wide open 2-tile standup aisle below Kanban!):
  addWorkstation({ wx: 2.35 * TILE, wy: 2.55 * TILE, rotDeg: 0, crtState: 'coding', crtFrame: 1 });     // Desk 1: Michał
  addWorkstation({ wx: 6.55 * TILE, wy: 2.55 * TILE, rotDeg: 0, crtState: 'off', crtFrame: 0 });        // Desk 2: Jan

  // Worker Row 2 (wide 2.2-tile horizontal corridor between Row 1 and Row 2!):
  addWorkstation({ wx: 2.35 * TILE, wy: 5.75 * TILE, rotDeg: 0, crtState: 'coding', crtFrame: 2 });     // Desk 3: Żaneta
  addWorkstation({ wx: 6.55 * TILE, wy: 5.75 * TILE, rotDeg: 0, crtState: 'tests_fail', crtFrame: 1 }); // Desk 4: Marek

  // Lead & Review Hub on spacious woven studio rug (wide corridor below Row 2!):
  addWorkstation({ wx: 3.35 * TILE, wy: 9.05 * TILE, rotDeg: 0, deskVariant: 'lead', crtState: 'thinking', crtFrame: 1 });   // Ewa
  addWorkstation({ wx: 7.35 * TILE, wy: 9.05 * TILE, rotDeg: 0, deskVariant: 'lead', crtState: 'tests_pass', crtFrame: 0 }); // Tomek

  // --- 5. SPACIOUS INDOOR COURTYARD POND (5 x 6 aqua pool + wide pond deck!) ---
  addProp('environment/pond-kit/pond_dock_voxels.json', 'idle', 0, 10.58 * TILE, 4.75 * TILE, 2, 90);
  addProp('environment/pond-kit/pond_foliage_voxels.json', 'cattails', 0, 14.95 * TILE, 2.55 * TILE, 4, 0);
  addProp('environment/pond-kit/pond_foliage_voxels.json', 'lily_cluster', 2, 14.25 * TILE, 6.75 * TILE, 5, 25);
  addProp('environment/pond-kit/pond_foliage_voxels.json', 'lily_cluster', 6, 12.25 * TILE, 2.85 * TILE, 5, 160);
  addProp('environment/pond-kit/pond_bench_voxels.json', 'idle', 0, 12.85 * TILE, 9.95 * TILE, FLOOR_Z, 0);

  // --- 6. ALL 6 COLLEAGUE DUCKS WITH TONS OF BREATHING ROOM! ---
  // 1) Michał Taczka (Red Cap) — coding at Desk 1!
  addProp('ducks/red-cap/duck_voxels.json', 'code', 1, 2.35 * TILE, 2.55 * TILE + 30, FLOOR_Z + 2, 180);

  // 2) Żaneta Żaba (Bow & Scarf) — coding at Desk 3!
  addProp('ducks/zaneta-bow-scarf/duck_voxels.json', 'code', 3, 2.35 * TILE, 5.75 * TILE + 30, FLOOR_Z + 2, 180);

  // 3) Marek Marucha (Bandana) — gesturing in the wide center promenade beside Desk 4!
  addProp('ducks/marek-bandana/duck_voxels.json', 'talk', 1, 8.65 * TILE, 5.95 * TILE, FLOOR_Z, 30);

  // 4) Ewa Borsuk (Headset & Tie) — leading in the open space in front of the Kanban board!
  addProp('ducks/ewa-headset-tie/duck_voxels.json', 'talk', 6, 4.45 * TILE, 1.55 * TILE, FLOOR_Z, 25);

  // 5) Tomek Wróbel (Specs & Bow Tie) — pondering near his Review Desk on the spacious rug!
  addProp('ducks/tomek-glasses-bowtie/duck_voxels.json', 'think', 3, 8.85 * TILE, 9.95 * TILE, FLOOR_Z, 330);

  // 6) Jan Pieprzyca (Teal Headphones) — swimming leisurely in the huge sunken pond!
  addProp('ducks/jan-headphones/duck_voxels.json', 'swim', 4, 12.95 * TILE, 5.15 * TILE, WATER_Z - 21, 315);

  return items;
}

function renderDiorama(items) {
  const SCALE = 0.5;
  const YAW_DEG = 45;
  const PITCH_DEG = 26.565;
  const CANVAS_W = 600;
  const CANVAS_H = 360;

  const yawRad = (YAW_DEG * Math.PI) / 180;
  const pitchRad = (PITCH_DEG * Math.PI) / 180;
  const cosC = Math.cos(yawRad);
  const sinC = Math.sin(yawRad);
  const yScale = Math.sin(pitchRad);
  const zScale = Math.cos(pitchRad);

  const roomCx = (COLS * TILE) * 0.5;
  const roomCy = (ROWS * TILE) * 0.5;
  const pxC = Math.floor(CANVAS_W * 0.50);
  const pyC = Math.floor(CANVAS_H * 0.57);

  const N = CANVAS_W * CANVAS_H;
  const depBuf = new Float32Array(N);
  depBuf.fill(-1e9);
  const palBuf = new Uint8Array(N);
  const assetIdxBuf = new Int16Array(N);
  assetIdxBuf.fill(-1);
  const groupBuf = new Int16Array(N);
  const fxFlagBuf = new Uint8Array(N);

  const loadedAssets = [];
  const assetToIdx = new Map();
  function registerAsset(rel) {
    if (assetToIdx.has(rel)) return assetToIdx.get(rel);
    const a = loadAsset(rel);
    const i = loadedAssets.length;
    loadedAssets.push(a);
    assetToIdx.set(rel, i);
    return i;
  }

  for (const item of items) {
    const aIdx = registerAsset(item.asset);
    const asset = loadedAssets[aIdx];
    const box = asset.frames[item.action][item.frame];
    const { x0, y0, z0, w: bw, l: bl, h: bh, data } = box;

    const rRad = (item.rotDeg * Math.PI) / 180;
    const effRad = yawRad - rRad;
    const cosT = Math.cos(effRad);
    const sinT = Math.sin(effRad);

    const ox = item.wx - roomCx;
    const oy = item.wy - roomCy;
    const baseCamX = (ox * cosC - oy * sinC) * SCALE;
    const baseCamY = (ox * sinC + oy * cosC) * SCALE;
    const baseScreenX = pxC + baseCamX;
    const baseScreenY = pyC + baseCamY * yScale - item.wz * SCALE * zScale;
    const baseDepth = baseCamY * zScale + item.wz * SCALE * yScale;

    const halfW = asset.voxW * 0.5;
    const halfL = asset.voxL * 0.5;
    const rxMin = x0 - halfW, rxMax = x0 + bw - halfW;
    const ryMin = y0 - halfL, ryMax = y0 + bl - halfL;

    let sxLo = CANVAS_W, sxHi = -1, syLo = CANVAS_H, syHi = -1;
    for (const cx of [rxMin, rxMax]) {
      for (const cy of [ryMin, ryMax]) {
        const vx = (cx * cosT - cy * sinT) * SCALE;
        const vy = (cx * sinT + cy * cosT) * SCALE;
        const sx = baseScreenX + vx;
        if (sx < sxLo) sxLo = sx;
        if (sx > sxHi) sxHi = sx;
        for (const cz of [z0, z0 + bh]) {
          const sy = baseScreenY + vy * yScale - cz * SCALE * zScale;
          if (sy < syLo) syLo = sy;
          if (sy > syHi) syHi = sy;
        }
      }
    }
    const ixMin = clamp(Math.floor(sxLo) - 1, 0, CANVAS_W - 1);
    const ixMax = clamp(Math.ceil(sxHi) + 1, 0, CANVAS_W - 1);
    const iyMin = clamp(Math.floor(syLo) - 1, 0, CANVAS_H - 1);
    const iyMax = clamp(Math.ceil(syHi) + 1, 0, CANVAS_H - 1);
    if (ixMin > ixMax || iyMin > iyMax) continue;

    const sliceStride = bw * bl;
    const invYScale = 1.0 / yScale;
    const invScale = 1.0 / SCALE;
    const substeps = 2;
    const invSub = 1.0 / substeps;

    const vy00 = (rxMin * sinT + ryMin * cosT) * SCALE * yScale;
    const vy10 = (rxMax * sinT + ryMin * cosT) * SCALE * yScale;
    const vy01 = (rxMin * sinT + ryMax * cosT) * SCALE * yScale;
    const vy11 = (rxMax * sinT + ryMax * cosT) * SCALE * yScale;
    const minVy = Math.min(vy00, vy10, vy01, vy11);
    const maxVy = Math.max(vy00, vy10, vy01, vy11);

    for (let iz = 0; iz < bh; iz++) {
      const zWorld = z0 + iz;
      const zOffset = iz * sliceStride;
      for (let s = 0; s < substeps; s++) {
        const zEff = (zWorld + s * invSub) * SCALE;
        const zScreenShift = zEff * zScale;
        const zDepthTerm = zEff * yScale;
        const sy0 = clamp(Math.floor(baseScreenY + minVy - zScreenShift) - 1, iyMin, iyMax);
        const sy1 = clamp(Math.ceil(baseScreenY + maxVy - zScreenShift) + 1, iyMin, iyMax);

        for (let sy = sy0; sy <= sy1; sy++) {
          const ryScaled = ((sy + 0.5) - baseScreenY + zScreenShift) * invYScale;
          const depth = baseDepth + ryScaled * zScale + zDepthTerm;
          const ryVox = ryScaled * invScale;
          const baseYsin = ryVox * sinT + halfW;
          const baseYcos = ryVox * cosT + halfL;
          const rowOff = sy * CANVAS_W;

          for (let sx = ixMin; sx <= ixMax; sx++) {
            const pIdx = rowOff + sx;
            if (depth <= depBuf[pIdx]) continue;
            const rxVox = ((sx + 0.5) - baseScreenX) * invScale;
            const vx = Math.floor(rxVox * cosT + baseYsin) - x0;
            if (vx < 0 || vx >= bw) continue;
            const vy = Math.floor(-rxVox * sinT + baseYcos) - y0;
            if (vy < 0 || vy >= bl) continue;
            const pal = data[zOffset + vy * bw + vx];
            if (pal !== 0) {
              depBuf[pIdx] = depth;
              palBuf[pIdx] = pal;
              assetIdxBuf[pIdx] = aIdx;
              groupBuf[pIdx] = item.groupId;
              fxFlagBuf[pIdx] = pal >= asset.fxStart ? 1 : 0;
            }
          }
        }
      }
    }
  }

  const rgba = new Uint8Array(N * 4);
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    rgba[p] = 24; rgba[p + 1] = 21; rgba[p + 2] = 34; rgba[p + 3] = 255;
  }

  const CREASE_THRESH = 8.5 * SCALE;
  const OUTLINE_INK = [21, 18, 32];
  const dirs = [-1, 1, -CANVAS_W, CANVAS_W];

  for (let sy = 0; sy < CANVAS_H; sy++) {
    const rowOff = sy * CANVAS_W;
    for (let sx = 0; sx < CANVAS_W; sx++) {
      const idx = rowOff + sx;
      const aIdx = assetIdxBuf[idx];
      const pal = palBuf[idx];
      const isSolid = aIdx >= 0 && fxFlagBuf[idx] === 0;
      const myGroup = groupBuf[idx];
      const myDepth = depBuf[idx];

      let outlineHit = false;
      let creaseHit = false;

      if (!isSolid) {
        for (const off of dirs) {
          const nIdx = idx + off;
          if (nIdx < 0 || nIdx >= N) continue;
          if (off === -1 && sx === 0) continue;
          if (off === 1 && sx === CANVAS_W - 1) continue;
          if (assetIdxBuf[nIdx] >= 0 && fxFlagBuf[nIdx] === 0 && depBuf[nIdx] > myDepth) {
            outlineHit = true;
            break;
          }
        }
      } else {
        let maxSameGroupN = myDepth;
        for (const off of dirs) {
          const nIdx = idx + off;
          if (nIdx < 0 || nIdx >= N) continue;
          if (off === -1 && sx === 0) continue;
          if (off === 1 && sx === CANVAS_W - 1) continue;
          if (assetIdxBuf[nIdx] >= 0 && fxFlagBuf[nIdx] === 0) {
            const nGroup = groupBuf[nIdx];
            const nDepth = depBuf[nIdx];
            if (nGroup === myGroup) {
              if (nDepth > maxSameGroupN) maxSameGroupN = nDepth;
            } else if (nGroup >= 10 && nDepth > myDepth + 1.5) {
              outlineHit = true;
              break;
            }
          }
        }
        if (!outlineHit && (maxSameGroupN - myDepth) > CREASE_THRESH) {
          creaseHit = true;
        }
      }

      const p = idx * 4;
      if (outlineHit) {
        rgba[p] = OUTLINE_INK[0]; rgba[p + 1] = OUTLINE_INK[1]; rgba[p + 2] = OUTLINE_INK[2];
      } else if (aIdx >= 0) {
        const asset = loadedAssets[aIdx];
        const finalPal = creaseHit ? asset.creaseMap[pal] : pal;
        const c = asset.palette[finalPal];
        rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2];
      }
    }
  }

  const OUT_SCALE = 3;
  const sw = CANVAS_W * OUT_SCALE;
  const sh = CANVAS_H * OUT_SCALE;
  const out = new Uint8Array(sw * sh * 4);
  blitScaled(out, sw, rgba, CANVAS_W, CANVAS_H, 0, 0, OUT_SCALE);
  drawLabel(out, sw, 'DUCK SOFTWARE HOUSE - SPACIOUS 16X12 STUDIO LAYOUT', 22, 18, 2, [243, 240, 232]);
  writePNG(OUT_SKETCH, sw, sh, out);
  console.log(`Rendered isometric layout sketch: ${OUT_SKETCH} (${sw}x${sh})`);
}

function renderBlueprint() {
  const cell = 54;
  const padL = 50, padT = 56, padR = 24, padB = 28;
  const W = padL + COLS * cell + padR;
  const H = padT + ROWS * cell + padB;
  const buf = new Uint8Array(W * H * 4);

  const fillRect = (x0, y0, w, h, rgb) => {
    for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
      for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
        const p = (y * W + x) * 4;
        buf[p] = rgb[0]; buf[p + 1] = rgb[1]; buf[p + 2] = rgb[2]; buf[p + 3] = 255;
      }
    }
  };
  const strokeRect = (x0, y0, w, h, rgb, t = 2) => {
    fillRect(x0, y0, w, t, rgb);
    fillRect(x0, y0 + h - t, w, t, rgb);
    fillRect(x0, y0, t, h, rgb);
    fillRect(x0 + w - t, y0, t, h, rgb);
  };

  fillRect(0, 0, W, H, [247, 244, 236]);
  drawLabel(buf, W, 'TOP-DOWN FLOORPLAN BLUEPRINT - SPACIOUS 16 X 12 STUDIO', padL, 14, 2, [21, 18, 32]);

  for (let r = 0; r < ROWS; r++) {
    drawLabel(buf, W, `R${r}`, 12, padT + r * cell + 20, 2, [104, 92, 120]);
    for (let c = 0; c < COLS; c++) {
      if (r === 0) drawLabel(buf, W, `C${c}`, padL + c * cell + 14, padT - 18, 2, [104, 92, 120]);
      const x = padL + c * cell;
      const y = padT + r * cell;
      const isWater = c >= 11 && c <= 15 && r >= 2 && r <= 7;
      const isCurb = (c === 10 && r >= 1 && r <= 8) || ((r === 1 || r === 8) && c >= 11 && c <= 15);
      const isRug = c >= 2 && c <= 8 && r >= 8 && r <= 10;
      const col = isWater ? [112, 212, 244] : isCurb ? [216, 206, 184] : isRug ? [164, 198, 174] : [236, 208, 158];
      fillRect(x + 1, y + 1, cell - 2, cell - 2, col);
      strokeRect(x, y, cell, cell, [210, 198, 178], 1);
    }
  }

  fillRect(padL - 8, padT - 8, COLS * cell + 8, 8, [56, 62, 84]);
  fillRect(padL - 8, padT - 8, 8, ROWS * cell + 8, [56, 62, 84]);

  const block = (c, r, cw, ch, fill, label1, label2 = '') => {
    const x = Math.round(padL + c * cell);
    const y = Math.round(padT + r * cell);
    const w = Math.round(cw * cell);
    const h = Math.round(ch * cell);
    fillRect(x, y, w, h, fill);
    strokeRect(x, y, w, h, [21, 18, 32], 2);
    drawLabel(buf, W, label1, x + 5, y + 6, 2, [21, 18, 32]);
    if (label2) drawLabel(buf, W, label2, x + 5, y + 20, 2, [58, 48, 72]);
  };

  block(0.2, 0.15, 0.95, 0.95, [110, 122, 152], 'GPU', 'RACK');
  block(4.0, 0.12, 2.0, 0.65, [242, 244, 250], 'KANBAN BOARD');
  block(0.15, 7.5, 0.95, 1.45, [224, 118, 114], 'CAFE');
  block(14.8, 0.15, 0.95, 0.95, [120, 202, 120], 'PLANT');
  block(8.8, 0.15, 0.95, 0.95, [120, 202, 120], 'PLANT');
  block(0.2, 10.7, 0.95, 0.95, [120, 202, 120], 'PLANT');

  block(1.45, 2.05, 1.8, 0.95, [232, 182, 112], 'DESK 1', 'MICHAL');
  block(5.65, 2.05, 1.8, 0.95, [232, 182, 112], 'DESK 2', 'JAN');
  block(1.45, 5.25, 1.8, 0.95, [232, 182, 112], 'DESK 3', 'ZANETA');
  block(5.65, 5.25, 1.8, 0.95, [232, 182, 112], 'DESK 4', 'MAREK');
  block(2.45, 8.55, 1.8, 0.95, [206, 154, 96], 'LEAD', 'EWA');
  block(6.45, 8.55, 1.8, 0.95, [206, 154, 96], 'REVIEW', 'TOMEK');

  block(10.05, 4.25, 1.15, 0.95, [202, 158, 102], 'DOCK');
  block(12.0, 9.6, 1.7, 0.72, [212, 170, 116], 'NAP BENCH');
  drawLabel(buf, W, 'SPACIOUS SWIM POND', padL + 11.7 * cell, padT + 4.8 * cell, 2, [21, 58, 92]);

  writePNG(OUT_BLUEPRINT, W, H, buf);
  console.log(`Rendered top-down blueprint: ${OUT_BLUEPRINT} (${W}x${H})`);
}

const t0 = Date.now();
const items = buildScenePlacements();
renderDiorama(items);
renderBlueprint();
console.log(`Layout sketch complete in ${((Date.now() - t0) / 1000).toFixed(2)}s`);
