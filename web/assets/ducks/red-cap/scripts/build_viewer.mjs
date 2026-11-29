#!/usr/bin/env node
/**
 * Rebuilds the standalone preview viewer at previews/viewer.html from duck_voxels.json.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildViewerHtml } from '../../../shared/viewer_template.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

buildViewerHtml({
  dataPath: path.join(ROOT, 'duck_voxels.json'),
  outHtmlPath: path.join(ROOT, 'previews', 'viewer.html'),
  title: 'Red-Cap Software House Duck',
  accentHex: '#dc1826',
  accentBorderHex: '#ff4852',
  defaultAction: 'walk',
  defaultYaw: 32,
  defaultPitch: 24,
  defaultAutoOrbit: false,
});
