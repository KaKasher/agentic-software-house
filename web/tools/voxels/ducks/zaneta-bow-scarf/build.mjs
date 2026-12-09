#!/usr/bin/env node
/**
 * Builds the Żaneta Żaba (Emerald/Mint Crown Hair Bow + Cozy Neck Scarf) colleague duck
 * by mounting ZANETA_ACCESSORIES onto the shared Base Yellow Duck voxel rig.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';
import { BOW_SCARF_PALETTE, ZANETA_ACCESSORIES } from './accessory_bow_scarf.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/zaneta-bow-scarf');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Żaneta Żaba — Emerald Bow & Scarf Duck',
  accentHex: '#28ba78',
  accentBorderHex: '#86eeae',
  palSpec: BOW_SCARF_PALETTE,
  accessories: ZANETA_ACCESSORIES,
  sliceZs: [2, 39, 49, 68, 85, 90],
  sliceNames: ['Z02 FEET', 'Z39 ENDS', 'Z49 SCARF', 'Z68 FACE', 'Z85 BOW', 'Z90 LOOPS'],
  minStandPct: 58,
  maxStandPct: 76,
  defaultViewerAction: 'idle',
});
