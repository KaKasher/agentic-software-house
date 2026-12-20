#!/usr/bin/env node
/**
 * Renders transparent 3x nearest-neighbor PNG sprites from the repo's real
 * voxel assets for the offline Duck Studio slide presentation.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createProjector, blitScaled, writePNG, clamp } from '../../web/tools/voxels/shared/voxel_core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const OUT_DIR = path.join(HERE, 'assets');
fs.mkdirSync(OUT_DIR, { recursive: true });

const SCALE = 3;
const PAD = 2;

const SPRITES = [
  { out: 'ewa.png', file: 'web/assets/ducks/ewa-headset-tie/duck_voxels.json', action: 'talk', frame: 3, yaw: 34, pitch: 23, pyBase: 108, canvasW: 200, canvasH: 180 },
  { out: 'tomek.png', file: 'web/assets/ducks/tomek-glasses-bowtie/duck_voxels.json', action: 'think', frame: 4, yaw: 30, pitch: 23, pyBase: 108, canvasW: 200, canvasH: 180 },
  { out: 'michal.png', file: 'web/assets/ducks/red-cap/duck_voxels.json', action: 'code', frame: 2, yaw: 36, pitch: 23, pyBase: 108, canvasW: 200, canvasH: 180 },
  { out: 'jan.png', file: 'web/assets/ducks/jan-headphones/duck_voxels.json', action: 'wave', frame: 4, yaw: 22, pitch: 23, pyBase: 108, canvasW: 200, canvasH: 180 },
  { out: 'zaneta.png', file: 'web/assets/ducks/zaneta-bow-scarf/duck_voxels.json', action: 'talk', frame: 6, yaw: 34, pitch: 23, pyBase: 108, canvasW: 200, canvasH: 180 },
  { out: 'marek.png', file: 'web/assets/ducks/marek-bandana/duck_voxels.json', action: 'talk', frame: 2, yaw: 36, pitch: 23, pyBase: 108, canvasW: 200, canvasH: 180 },
  { out: 'gpu-workers.png', file: 'web/assets/furniture/gpu-server-rack/gpu_server_rack_voxels.json', action: 'workers_active', frame: 1, yaw: 35, pitch: 24, pyBase: 98, canvasW: 200, canvasH: 180 },
  { out: 'gpu-inkling.png', file: 'web/assets/furniture/gpu-server-rack/gpu_server_rack_voxels.json', action: 'inkling_review', frame: 1, yaw: 35, pitch: 24, pyBase: 98, canvasW: 200, canvasH: 180 },
  { out: 'kanban-sprint.png', file: 'web/assets/furniture/kanban-whiteboard/kanban_whiteboard_voxels.json', action: 'sprint_active', frame: 0, yaw: 35, pitch: 24, pyBase: 98, canvasW: 200, canvasH: 180 },
  { out: 'kanban-approved.png', file: 'web/assets/furniture/kanban-whiteboard/kanban_whiteboard_voxels.json', action: 'approved', frame: 0, yaw: 35, pitch: 24, pyBase: 98, canvasW: 200, canvasH: 180 },
];

for (const spec of SPRITES) {
  const fullPath = path.join(REPO_ROOT, spec.file);
  const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  const frames = raw.actions[spec.action];
  if (!frames || !frames[spec.frame]) {
    throw new Error(`Missing frame ${spec.action}[${spec.frame}] in ${spec.file}`);
  }
  const [x0, y0, z0, w, l, h, b64] = frames[spec.frame];
  const box = {
    x0,
    y0,
    z0,
    w,
    l,
    h,
    data: new Uint8Array(zlib.inflateRawSync(Buffer.from(b64, 'base64'))),
  };

  const zMidRef = z0 + h * 0.5;
  const projector = createProjector({
    voxW: raw.voxW,
    voxL: raw.voxL,
    canvasW: spec.canvasW,
    canvasH: spec.canvasH,
    zMidRef,
    fxStart: raw.fxStart,
    palette: raw.palette,
    creaseMap: new Uint8Array(raw.creaseMap),
    pyBase: spec.pyBase,
  });

  const { rgba, bbox } = projector.renderFrame1x(box, spec.yaw, spec.pitch, [0, 0, 0, 0], 'none');
  if (bbox.maxX < bbox.minX || bbox.maxY < bbox.minY) {
    throw new Error(`Empty render bbox for ${spec.out}`);
  }

  const touchedEdge =
    bbox.minX <= 0 ||
    bbox.minY <= 0 ||
    bbox.maxX >= spec.canvasW - 1 ||
    bbox.maxY >= spec.canvasH - 1;

  const cropX0 = clamp(bbox.minX - PAD, 0, spec.canvasW - 1);
  const cropY0 = clamp(bbox.minY - PAD, 0, spec.canvasH - 1);
  const cropX1 = clamp(bbox.maxX + PAD, 0, spec.canvasW - 1);
  const cropY1 = clamp(bbox.maxY + PAD, 0, spec.canvasH - 1);
  const cropW = cropX1 - cropX0 + 1;
  const cropH = cropY1 - cropY0 + 1;

  const outW = cropW * SCALE;
  const outH = cropH * SCALE;
  const outBuf = new Uint8Array(outW * outH * 4);
  blitScaled(outBuf, outW, rgba, spec.canvasW, spec.canvasH, 0, 0, SCALE, cropX0, cropY0, cropW, cropH);

  const outPath = path.join(OUT_DIR, spec.out);
  writePNG(outPath, outW, outH, outBuf);
  const bytes = fs.statSync(outPath).size;
  console.log(
    `${spec.out}: ${outW}x${outH} (${(bytes / 1024).toFixed(1)} KB) bbox=[${bbox.minX},${bbox.minY}..${bbox.maxX},${bbox.maxY}]${touchedEdge ? ' [EDGE-TOUCHED!]' : ''}`,
  );
}
