#!/usr/bin/env node
/**
 * Renders a crisp side-by-side 6-duck Software House Team Lineup contact sheet
 * directly from all 6 compiled duck_voxels.json payloads (zero mixels, 1x projection).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createProjector, blitScaled, drawLabel, writePNG } from '../shared/voxel_core.mjs';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DUCKS_DIR = path.join(WEB_DIR, 'assets', 'ducks');
const PREVIEWS_DIR = path.join(WEB_DIR, '.asset-previews', 'ducks');
fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
const OUT_PNG = path.join(PREVIEWS_DIR, 'team-lineup-sheet.png');

const TEAM = [
  { slug: 'red-cap',              label: 'MICHAL - CAP',     role: 'WORKER' },
  { slug: 'jan-headphones',       label: 'JAN - HEADPHONES', role: 'WORKER' },
  { slug: 'zaneta-bow-scarf',     label: 'ZANETA - BOW',     role: 'WORKER' },
  { slug: 'marek-bandana',        label: 'MAREK - BANDANA',  role: 'WORKER' },
  { slug: 'ewa-headset-tie',      label: 'EWA - HEADSET',    role: 'TEAM LEAD' },
  { slug: 'tomek-glasses-bowtie', label: 'TOMEK - SPECS',    role: 'REVIEWER' },
];

const ROWS = [
  { tag: 'ISO SE', action: 'idle',  frame: 0, yaw: 35,  pitch: 24, bg: [250, 248, 242, 255], sh: 'ground' },
  { tag: 'BACK',   action: 'idle',  frame: 0, yaw: 145, pitch: 24, bg: [248, 244, 234, 255], sh: 'ground' },
  { tag: 'CODE',   action: 'code',  frame: 1, yaw: 38,  pitch: 23, bg: [250, 248, 242, 255], sh: 'ground' },
  { tag: 'TALK',   action: 'talk',  frame: 6, yaw: 36,  pitch: 23, bg: [248, 244, 234, 255], sh: 'ground' },
  { tag: 'SWIM',   action: 'swim',  frame: 4, yaw: 38,  pitch: 24, bg: [228, 245, 252, 255], sh: 'water'  },
];

function loadDuck(slug) {
  const raw = JSON.parse(fs.readFileSync(path.join(DUCKS_DIR, slug, 'duck_voxels.json'), 'utf8'));
  const projector = createProjector({
    voxW: raw.voxW,
    voxL: raw.voxL,
    canvasW: raw.canvasW,
    canvasH: raw.canvasH,
    zMidRef: raw.zMidRef,
    fxStart: raw.fxStart,
    palette: raw.palette,
    creaseMap: new Uint8Array(raw.creaseMap),
  });
  const getBox = (action, frame) => {
    const [x0, y0, z0, w, l, h, b64] = raw.actions[action][frame];
    return { x0, y0, z0, w, l, h, data: new Uint8Array(zlib.inflateRawSync(Buffer.from(b64, 'base64'))) };
  };
  return { raw, projector, getBox };
}

const cropW = 128, cropH = 140, cropX0 = (256 - cropW) >> 1, cropY0 = 2;
const scale = 2, pad = 10;
const cellW = cropW * scale, cellH = cropH * scale;
const headerH = 38;
const sw = TEAM.length * cellW + (TEAM.length + 1) * pad;
const sh = headerH + ROWS.length * cellH + (ROWS.length + 1) * pad;
const buf = new Uint8Array(sw * sh * 4);

for (let i = 0; i < sw * sh; i++) {
  buf[i * 4] = 228; buf[i * 4 + 1] = 221; buf[i * 4 + 2] = 207; buf[i * 4 + 3] = 255;
}

TEAM.forEach((member, cIdx) => {
  const { projector, getBox } = loadDuck(member.slug);
  const dx0 = pad + cIdx * (cellW + pad);
  drawLabel(buf, sw, member.label, dx0 + 8, 8, 2, [21, 18, 32]);
  drawLabel(buf, sw, member.role, dx0 + 8, 24, 2, [104, 92, 120]);

  ROWS.forEach((row, rIdx) => {
    const dy0 = headerH + pad + rIdx * (cellH + pad);
    const box = getBox(row.action, row.frame);
    const { rgba } = projector.renderFrame1x(box, row.yaw, row.pitch, row.bg, row.sh);
    blitScaled(buf, sw, rgba, 256, 144, dx0, dy0, scale, cropX0, cropY0, cropW, cropH);
    if (cIdx === 0) {
      drawLabel(buf, sw, row.tag, dx0 + 8, dy0 + 8, 2, [60, 52, 72]);
    }
  });
});

writePNG(OUT_PNG, sw, sh, buf);
const st = fs.statSync(OUT_PNG);
console.log(`Exported 6-duck team lineup sheet: ${OUT_PNG} (${sw}x${sh}, ${(st.size / 1024).toFixed(1)} KB)`);
