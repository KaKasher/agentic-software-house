#!/usr/bin/env node
/**
 * Builds the extracted bare Base Yellow Duck (zero accessories) using the shared
 * pixel-stacking voxel rig. Serves as the canonical body all 6 software-house
 * colleagues inherit before equipping their distinct accessories.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_DUCK_PALETTE } from '../../shared/palette.mjs';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/base');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Base Software House Duck (No Accessories)',
  accentHex: '#f26818',
  accentBorderHex: '#ffa23a',
  palSpec: BASE_DUCK_PALETTE,
  accessories: [],
  sliceZs: [2, 32, 52, 68, 76, 81],
  sliceNames: ['Z02 FEET', 'Z32 BODY', 'Z52 TAIL', 'Z68 FACE', 'Z76 BROW', 'Z81 CROWN'],
  minStandPct: 55,
  maxStandPct: 68,
  defaultViewerAction: 'idle',
});
