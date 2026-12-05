import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.join(WEB_DIR, 'assets');

/**
 * Serves web/assets/*_voxels.json directly at /assets/... in dev & preview,
 * and copies only compiled *_voxels.json files into dist/assets/ on production build
 * (zero duplication of preview PNGs/MP4s or reference JPEGs).
 */
function voxelAssetsPlugin(): Plugin {
  function serveAsset(reqUrl: string | undefined, res: import('node:http').ServerResponse, next: () => void) {
    if (!reqUrl || !reqUrl.startsWith('/assets/')) return next();
    const rel = decodeURIComponent(reqUrl.slice('/assets/'.length).split('?')[0]);
    const fullPath = path.resolve(ASSETS_DIR, rel);
    if (!fullPath.startsWith(ASSETS_DIR + path.sep) || !fs.existsSync(fullPath)) return next();
    const ext = path.extname(fullPath).toLowerCase();
    const mime =
      ext === '.json' ? 'application/json; charset=utf-8' :
      ext === '.png' ? 'image/png' :
      ext === '.html' ? 'text/html; charset=utf-8' :
      'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(fullPath).pipe(res);
  }

  function copyVoxelFiles(srcDir: string, dstDir: string) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'previews' || entry.name === 'refs' || entry.name === 'scripts' || entry.name === 'shared') continue;
        copyVoxelFiles(src, dst);
      } else if (entry.name.endsWith('_voxels.json')) {
        fs.mkdirSync(dstDir, { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
  }

  return {
    name: 'duck-voxel-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => serveAsset(req.url, res, next));
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => serveAsset(req.url, res, next));
    },
    closeBundle() {
      const distAssets = path.join(WEB_DIR, 'dist', 'assets');
      copyVoxelFiles(ASSETS_DIR, distAssets);
    },
  };
}

export default defineConfig({
  plugins: [voxelAssetsPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8765',
        changeOrigin: true,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
