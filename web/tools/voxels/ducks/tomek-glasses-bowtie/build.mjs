#!/usr/bin/env node
/**
 * Builds the Tomek Wróbel colleague duck (Round Tortoiseshell Spectacles +
 * Plush Burgundy Bow Tie) onto the shared Base Yellow Duck voxel rig.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';
import { TOMEK_PALETTE, TOMEK_ACCESSORIES } from './accessory_glasses_bowtie.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/tomek-glasses-bowtie');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Tomek Wróbel — Round Spectacles & Burgundy Bow Tie Duck',
  accentHex: '#a21e44',
  accentBorderHex: '#d6486c',
  palSpec: TOMEK_PALETTE,
  accessories: TOMEK_ACCESSORIES,
  sliceZs: [2, 32, 48, 62, 70, 80],
  sliceNames: ['Z02 FEET', 'Z32 BODY', 'Z48 BOWTIE', 'Z62 BILL', 'Z70 SPECS', 'Z80 CROWN'],
  minStandPct: 55,
  maxStandPct: 70,
  defaultViewerAction: 'idle',
});
