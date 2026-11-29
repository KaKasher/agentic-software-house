#!/usr/bin/env node
/**
 * Runs the shared Headless Chromium CDP verification gate on red-cap/previews/viewer.html.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyViewer } from '../../../shared/verify_viewer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
verifyViewer(ROOT).catch((e) => {
  console.error(e);
  process.exit(1);
});
