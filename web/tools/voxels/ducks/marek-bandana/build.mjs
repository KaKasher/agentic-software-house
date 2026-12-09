#!/usr/bin/env node
/**
 * Builds Marek Marucha ("marek-bandana") colleague duck by mounting the modular
 * Tied Charcoal-Indigo Developer Bandana onto the shared Base Yellow Duck voxel rig.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';
import { MAREK_BANDANA_PALETTE, marekBandanaAccessory } from './accessory_bandana.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/marek-bandana');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Marek Marucha — Tied Bandana Duck',
  accentHex: '#da3438',
  accentBorderHex: '#ff7454',
  palSpec: MAREK_BANDANA_PALETTE,
  accessories: [marekBandanaAccessory],
  sliceZs: [2, 32, 68, 72, 76, 81],
  sliceNames: ['Z02 FEET', 'Z32 BODY', 'Z68 FACE', 'Z72 KNOT', 'Z76 BAND', 'Z81 CROWN'],
  minStandPct: 55,
  maxStandPct: 72,
  defaultViewerAction: 'idle',
});
