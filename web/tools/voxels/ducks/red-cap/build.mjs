#!/usr/bin/env node
/**
 * Builds the Red-Cap colleague duck by mounting the modular redCapAccessory onto
 * the shared Base Yellow Duck voxel rig (web/tools/voxels/shared/).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';
import { RED_CAP_PALETTE, redCapAccessory } from './accessory_red_cap.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/red-cap');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Red-Cap Software House Duck',
  accentHex: '#dc1826',
  accentBorderHex: '#ff4852',
  palSpec: RED_CAP_PALETTE,
  accessories: [redCapAccessory],
  sliceZs: [2, 32, 52, 68, 79, 88],
  sliceNames: ['Z02 FEET', 'Z32 BODY', 'Z52 TAIL', 'Z68 FACE', 'Z79 CAP', 'Z88 DOME'],
  minStandPct: 65,
  maxStandPct: 75,
  defaultViewerAction: 'walk',
});
