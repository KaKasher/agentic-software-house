#!/usr/bin/env node
/**
 * Builds the Ewa Borsuk colleague duck asset (Team-Lead Boom-Mic Headset +
 * Crisp White Collar & Navy/Gold Necktie) on the shared Base Yellow Duck rig.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';
import { EWA_HEADSET_TIE_PALETTE, EWA_ACCESSORIES } from './accessory_headset_tie.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/ewa-headset-tie');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Ewa Borsuk — Team-Lead Headset & Tie Duck',
  accentHex: '#2b4684',
  accentBorderHex: '#4e74b8',
  palSpec: EWA_HEADSET_TIE_PALETTE,
  accessories: EWA_ACCESSORIES,
  sliceZs: [2, 34, 49, 61, 68, 85],
  sliceNames: ['Z02 FEET', 'Z34 TIE', 'Z49 COLLAR', 'Z61 MIC', 'Z68 EAR', 'Z85 BAND'],
  minStandPct: 55,
  maxStandPct: 72,
  defaultViewerAction: 'idle',
});
