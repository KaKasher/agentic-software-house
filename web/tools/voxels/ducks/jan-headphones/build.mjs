#!/usr/bin/env node
/**
 * Builds Jan Pieprzyca — Chunky Retro Over-Ear Studio Headphones colleague duck
 * by mounting headphonesAccessory onto the shared Base Yellow Duck voxel rig.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDuckAsset } from '../../shared/build_duck_asset.mjs';
import { JAN_HEADPHONES_PALETTE, headphonesAccessory } from './accessory_headphones.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../assets/ducks/jan-headphones');

buildDuckAsset({
  rootDir: ROOT,
  title: 'Jan Pieprzyca — Retro Studio Headphones Duck',
  accentHex: '#1fc4c8',
  accentBorderHex: '#62f0e2',
  palSpec: JAN_HEADPHONES_PALETTE,
  accessories: [headphonesAccessory],
  sliceZs: [2, 32, 52, 68, 75, 86],
  sliceNames: ['Z02 FEET', 'Z32 BODY', 'Z52 TAIL', 'Z68 EARCUP', 'Z75 YOKE', 'Z86 BAND'],
  minStandPct: 55,
  maxStandPct: 75,
  defaultViewerAction: 'idle',
});
