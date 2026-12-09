/**
 * Reusable runner that compiles any duck asset (bare base duck or colleague with
 * accessories) through the full fofr.ai pixel-stacking pipeline:
 * 1. Synthesize all action x 16 voxel frames via duck_rig.mjs
 * 2. Run deterministic Gate 1 (clipping/margins/height) & Gate 2 (symmetry/pixel purity)
 * 3. Export diagnostic PNG sheets (slices, turntable, actions, 4-view ortho audit)
 * 4. Write deflate-compressed duck_voxels.json
 * 5. Export H.264 showcase MP4 (optional) + self-contained HTML5 Canvas preview viewer
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  packTightBox,
  createProjector,
  runVerificationGates,
  exportSlicesSheet,
  exportTurntableSheet,
  exportActionsSheet,
  exportOrthoAudit,
  exportShowcaseMP4,
  compressFramesPayload,
} from './voxel_core.mjs';
import { DUCK_SPEC, DEFAULT_ACTIONS, buildDuckFrame } from './duck_rig.mjs';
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

const DEFAULT_KEYFRAMES = {
  idle: [0, 3, 6, 8, 11, 14],
  walk: [0, 3, 5, 8, 11, 14],
  swim: [0, 3, 6, 9, 12, 14],
  jump: [0, 2, 5, 7, 11, 13],
  wave: [0, 2, 4, 7, 10, 13],
  code: [0, 1, 2, 3, 4, 12],
  think: [0, 3, 6, 9, 12, 14],
  talk: [0, 1, 3, 6, 9, 12],
  sleep: [0, 3, 6, 9, 12, 14],
};

export function buildDuckAsset({
  rootDir,
  previewDir = null,
  title,
  accentHex = '#ffd422',
  accentBorderHex = '#ffec4c',
  palSpec,
  accessories = [],
  actions = DEFAULT_ACTIONS,
  sliceZs = [2, 32, 52, 68, 76, 81],
  sliceNames = ['Z02 FEET', 'Z32 BODY', 'Z52 TAIL', 'Z68 FACE', 'Z76 BROW', 'Z81 CROWN'],
  minStandPct = 55,
  maxStandPct = 76,
  exportVideo = true,
  defaultViewerAction = 'idle',
}) {
  const t0 = Date.now();
  const resolvedPreviewDir = resolvePreviewDir(rootDir, previewDir);
  const voxelOutPath = path.join(rootDir, 'duck_voxels.json');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(resolvedPreviewDir, { recursive: true });

  const { voxW, voxL, voxH, canvasW, canvasH, zMidRef } = DUCK_SPEC;
  const frames = {};

  console.log(`1. Synthesizing ${actions.length} x 16 = ${actions.length * 16} 3D voxel frames for "${title}"...`);
  for (const action of actions) {
    frames[action] = [];
    for (let f = 0; f < 16; f++) {
      const vox = buildDuckFrame({ action, frame: f, palSpec, accessories });
      frames[action].push(packTightBox(vox, { voxW, voxL, voxH }));
    }
    const b0 = frames[action][0];
    console.log(`  ${action.padEnd(5)}: 16 frames built (F00 sub-box ${b0.w}x${b0.l}x${b0.h} @ z=${b0.z0}..${b0.z0 + b0.h - 1})`);
  }

  const { payload, totalRawBytes, totalDeflateBytes } = compressFramesPayload({
    frames,
    actions,
    voxW, voxL, voxH,
    canvasW, canvasH,
    zMidRef,
    fxStart: palSpec.fxStart,
    palette: palSpec.palette,
    creaseMap: palSpec.creaseMap,
  });
  console.log(
    `  Packed voxel payload: ${(totalRawBytes / 1024).toFixed(1)} KB raw -> ${(totalDeflateBytes / 1024).toFixed(1)} KB deflate (${((totalDeflateBytes / totalRawBytes) * 100).toFixed(1)}%)`
  );

  const projector = createProjector({
    voxW, voxL,
    canvasW, canvasH,
    zMidRef,
    fxStart: palSpec.fxStart,
    palette: palSpec.palette,
    creaseMap: palSpec.creaseMap,
  });

  console.log(`\n2. Running deterministic verification gates across all ${actions.length} x 16 frames...`);
  runVerificationGates({
    frames,
    actions,
    projector,
    palette: palSpec.palette,
    minStandPct,
    maxStandPct,
  });

  console.log('\n3. Exporting diagnostic PNG contact sheets...');
  exportSlicesSheet(path.join(resolvedPreviewDir, 'duck-slices.png'), frames.idle[0], {
    voxW, voxL,
    palette: palSpec.palette,
    sliceZs,
    sliceNames,
  });
  exportTurntableSheet(path.join(resolvedPreviewDir, 'duck-turntable-sheet.png'), frames.idle[0], projector);
  exportActionsSheet(path.join(resolvedPreviewDir, 'duck-actions-sheet.png'), frames, actions, projector, DEFAULT_KEYFRAMES);
  const officeActions = actions.filter((a) => ['code', 'think', 'talk', 'sleep'].includes(a));
  if (officeActions.length > 0) {
    exportActionsSheet(path.join(resolvedPreviewDir, 'duck-office-actions-sheet.png'), frames, officeActions, projector, DEFAULT_KEYFRAMES);
  }
  exportOrthoAudit(path.join(resolvedPreviewDir, 'duck-ortho-audit.png'), frames.idle[0], projector);

  fs.writeFileSync(voxelOutPath, JSON.stringify(payload));

  if (exportVideo) {
    console.log('\n4. Rendering H.264 turntable showcase video (duck-showcase.mp4)...');
    const seq = [
      { action: 'idle', loops: 1 },
      { action: 'walk', loops: 2 },
      { action: 'code', loops: 2 },
      { action: 'think', loops: 2 },
      { action: 'talk', loops: 2 },
      { action: 'sleep', loops: 2 },
      { action: 'swim', loops: 2 },
      { action: 'jump', loops: 2 },
      { action: 'wave', loops: 2 },
    ].filter((s) => frames[s.action]);
    exportShowcaseMP4(path.join(resolvedPreviewDir, 'duck-showcase.mp4'), frames, projector, seq);
  }

  console.log('\n5. Building self-contained preview viewer...');
  buildViewerHtml({
    dataPath: voxelOutPath,
    outHtmlPath: path.join(resolvedPreviewDir, 'viewer.html'),
    title,
    accentHex,
    accentBorderHex,
    defaultAction: defaultViewerAction,
    defaultYaw: 32,
    defaultPitch: 24,
    defaultAutoOrbit: false,
  });

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\nALL DONE in ${elapsed}s! Outputs in ${rootDir} & ${resolvedPreviewDir}:`);
  const summaryFiles = [
    ['duck_voxels.json', voxelOutPath],
    ['duck-slices.png', path.join(resolvedPreviewDir, 'duck-slices.png')],
    ['duck-turntable-sheet.png', path.join(resolvedPreviewDir, 'duck-turntable-sheet.png')],
    ['duck-actions-sheet.png', path.join(resolvedPreviewDir, 'duck-actions-sheet.png')],
    ['duck-ortho-audit.png', path.join(resolvedPreviewDir, 'duck-ortho-audit.png')],
    ['viewer.html', path.join(resolvedPreviewDir, 'viewer.html')],
  ];
  if (exportVideo) summaryFiles.push(['duck-showcase.mp4', path.join(resolvedPreviewDir, 'duck-showcase.mp4')]);
  for (const [label, fullPath] of summaryFiles) {
    const st = fs.statSync(fullPath);
    console.log(`  - ${label} (${(st.size / 1024).toFixed(1)} KB)`);
  }
}
