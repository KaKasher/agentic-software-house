#!/usr/bin/env node
/**
 * Builds a single self-contained docs/presentation/index.html from src.html
 * by inlining every local <img src="..."> asset as a base64 data URI.
 * Works identically in Flatpak browsers (Zen), file://, offline USB, and GitHub Pages.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.join(HERE, 'src.html');
const OUT_PATH = path.join(HERE, 'index.html');
const ASSETS_DIR = path.join(HERE, 'assets');

const REQUIRED_SPRITES = [
  'ewa.png',
  'tomek.png',
  'michal.png',
  'jan.png',
  'zaneta.png',
  'marek.png',
  'gpu-workers.png',
  'gpu-inkling.png',
  'kanban-sprint.png',
  'kanban-approved.png',
];

const missingSprite = REQUIRED_SPRITES.some((name) => !fs.existsSync(path.join(ASSETS_DIR, name)));
if (missingSprite) {
  console.log('Missing sprite asset(s); running render_sprites.mjs...');
  execFileSync(process.execPath, [path.join(HERE, 'render_sprites.mjs')], { stdio: 'inherit' });
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const html = fs.readFileSync(SRC_PATH, 'utf8');
const cache = new Map();
let inlinedCount = 0;

const outHtml = html.replace(/(<img\b[^>]*?\bsrc=")([^"]+)(")/g, (match, prefix, src, suffix) => {
  if (/^(?:data:|https?:\/\/|\/\/)/i.test(src)) {
    return match;
  }
  const absPath = path.resolve(HERE, src);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Missing image asset referenced by src.html: ${src} (resolved: ${absPath})`);
  }
  let dataUri = cache.get(absPath);
  if (!dataUri) {
    const ext = path.extname(absPath).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) {
      throw new Error(`Unsupported image extension for ${src}: ${ext}`);
    }
    const buf = fs.readFileSync(absPath);
    dataUri = `data:${mime};base64,${buf.toString('base64')}`;
    cache.set(absPath, dataUri);
  }
  inlinedCount += 1;
  return `${prefix}${dataUri}${suffix}`;
});

// Sanity check: no stray relative <img src="..."> left
const remainingRel = [...outHtml.matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/g)]
  .map((m) => m[1])
  .filter((src) => !/^(?:data:|https?:\/\/|\/\/)/i.test(src));
if (remainingRel.length > 0) {
  throw new Error(`Un-inlined relative <img> src(s) remain: ${remainingRel.join(', ')}`);
}

fs.writeFileSync(OUT_PATH, outHtml, 'utf8');
const sizeMB = (fs.statSync(OUT_PATH).size / (1024 * 1024)).toFixed(2);
console.log(`Built ${OUT_PATH}`);
console.log(`  Inlined ${inlinedCount} <img> tags (${cache.size} unique files) -> ${sizeMB} MB`);
