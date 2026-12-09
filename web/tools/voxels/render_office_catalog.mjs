#!/usr/bin/env node
/**
 * Renders a unified 5x3 Office Environment & Props Catalog contact sheet at identical
 * 1x canonical voxel scale (2x nearest-neighbor) right next to our Red-Cap duck so
 * scale harmony, palette cohesion, and pixel crispness can be audited in one glance.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createProjector, blitScaled, drawLabel, writePNG } from './shared/voxel_core.mjs';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ASSETS_DIR = path.join(WEB_DIR, 'assets');
const PREVIEWS_DIR = path.join(WEB_DIR, '.asset-previews');
fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
const OUT_PNG = path.join(PREVIEWS_DIR, 'office-catalog-sheet.png');

const ITEMS = [
  // Row 1: Core Coding & Tech
  { label: 'DUCK SCALE REF',  file: 'ducks/red-cap/duck_voxels.json',                                action: 'code',           frame: 1, bg: [250, 248, 242, 255], sh: 'ground' },
  { label: 'CRT WORKSTATION', file: 'furniture/crt-workstation/crt_workstation_voxels.json',         action: 'coding',         frame: 1, bg: [250, 248, 242, 255], sh: 'ground' },
  { label: 'DEV DESK LEAD',   file: 'furniture/dev-desk-chair/desk_voxels.json',                     action: 'lead',           frame: 0, bg: [250, 248, 242, 255], sh: 'ground' },
  { label: 'DUCK CHAIR',      file: 'furniture/dev-desk-chair/chair_voxels.json',                    action: 'idle',           frame: 0, bg: [250, 248, 242, 255], sh: 'ground' },
  { label: 'GPU SERVER RACK', file: 'furniture/gpu-server-rack/gpu_server_rack_voxels.json',         action: 'workers_active', frame: 1, bg: [250, 248, 242, 255], sh: 'ground' },

  // Row 2: Studio Collaboration & Architecture
  { label: 'KANBAN BOARD',    file: 'furniture/kanban-whiteboard/kanban_whiteboard_voxels.json',     action: 'sprint_active',  frame: 0, bg: [248, 244, 234, 255], sh: 'ground' },
  { label: 'ESPRESSO BAR',    file: 'furniture/coffee-monstera/coffee_station_voxels.json',          action: 'brewing',        frame: 2, bg: [248, 244, 234, 255], sh: 'ground' },
  { label: 'MONSTERA PLANT',  file: 'furniture/coffee-monstera/monstera_plant_voxels.json',          action: 'idle',           frame: 0, bg: [248, 244, 234, 255], sh: 'ground' },
  { label: 'LOFT WALL ART',   file: 'environment/office-tiles/loft_wall_voxels.json',                action: 'plaster',        frame: 0, bg: [248, 244, 234, 255], sh: 'none'   },
  { label: 'LOFT WINDOW',     file: 'environment/office-tiles/loft_wall_voxels.json',                action: 'window',         frame: 0, bg: [248, 244, 234, 255], sh: 'none'   },

  // Row 3: Indoor Courtyard Pond & Floor Kit
  { label: 'OAK + RUG TILE',  file: 'environment/office-tiles/wood_floor_voxels.json',               action: 'rug_tile',       frame: 0, bg: [250, 248, 242, 255], sh: 'none'   },
  { label: 'POND CURB TILE',  file: 'environment/office-tiles/pond_curb_voxels.json',                action: 'corner',         frame: 0, bg: [232, 246, 252, 255], sh: 'none'   },
  { label: 'CEDAR DUCK DOCK', file: 'environment/pond-kit/pond_dock_voxels.json',                    action: 'idle',           frame: 0, bg: [232, 246, 252, 255], sh: 'ground' },
  { label: 'POND LOTUS',      file: 'environment/pond-kit/pond_foliage_voxels.json',                 action: 'lily_cluster',   frame: 0, bg: [228, 245, 252, 255], sh: 'water'  },
  { label: 'POND NAP BENCH',  file: 'environment/pond-kit/pond_bench_voxels.json',                   action: 'idle',           frame: 0, bg: [250, 248, 242, 255], sh: 'ground' },
];

// Unified 1x tile size so every object sits on the EXACT same voxel-to-pixel scale!
const CELL_1X_W = 148;
const CELL_1X_H = 152;
const SCALE = 2;
const PAD = 10;
const COLS = 5;
const ROWS = 3;
const CELL_W = CELL_1X_W * SCALE;
const CELL_H = CELL_1X_H * SCALE;
const SW = COLS * CELL_W + (COLS + 1) * PAD;
const SH = ROWS * CELL_H + (ROWS + 1) * PAD;

const buf = new Uint8Array(SW * SH * 4);
for (let i = 0; i < SW * SH; i++) {
  buf[i * 4] = 228; buf[i * 4 + 1] = 221; buf[i * 4 + 2] = 207; buf[i * 4 + 3] = 255;
}

ITEMS.forEach((item, idx) => {
  const fullPath = path.join(ASSETS_DIR, item.file);
  const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  const [x0, y0, z0, w, l, h, b64] = raw.actions[item.action][item.frame];
  const box = { x0, y0, z0, w, l, h, data: new Uint8Array(zlib.inflateRawSync(Buffer.from(b64, 'base64'))) };

  const zMid = z0 + h * 0.5;
  const projector = createProjector({
    voxW: raw.voxW,
    voxL: raw.voxL,
    canvasW: CELL_1X_W,
    canvasH: CELL_1X_H,
    zMidRef: zMid,
    fxStart: raw.fxStart,
    palette: raw.palette,
    creaseMap: new Uint8Array(raw.creaseMap),
    pyBase: 86,
  });

  const { rgba } = projector.renderFrame1x(box, 35, 24, item.bg, item.sh);
  const col = idx % COLS;
  const row = Math.floor(idx / COLS);
  const dx0 = PAD + col * (CELL_W + PAD);
  const dy0 = PAD + row * (CELL_H + PAD);
  blitScaled(buf, SW, rgba, CELL_1X_W, CELL_1X_H, dx0, dy0, SCALE);
  drawLabel(buf, SW, item.label, dx0 + 8, dy0 + 8, 2, [21, 18, 32]);
});

writePNG(OUT_PNG, SW, SH, buf);
const st = fs.statSync(OUT_PNG);
console.log(`Exported unified 1x Office Catalog: ${OUT_PNG} (${SW}x${SH}, ${(st.size / 1024).toFixed(1)} KB)`);
