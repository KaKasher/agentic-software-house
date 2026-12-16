import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const webDir = fileURLToPath(new URL('../', import.meta.url));
const assetDir = path.join(webDir, 'assets');
const outputDir = path.join(webDir, 'dist-demo');

async function readVoxelAssets() {
  const files = await readdir(assetDir, { recursive: true });
  const voxelFiles = files.filter(file => file.endsWith('_voxels.json')).sort();
  const entries = await Promise.all(voxelFiles.map(async file => {
    const url = '/assets/' + file.split(path.sep).join('/');
    const asset = JSON.parse(await readFile(path.join(assetDir, file), 'utf8'));
    return [url, asset];
  }));
  return Object.fromEntries(entries);
}

function inlineJson(data) {
  return JSON.stringify(data).replaceAll('<', '\\u003c');
}

const [bundle, demoData, voxelAssets] = await Promise.all([
  build({
    configFile: false,
    root: webDir,
    publicDir: false,
    build: {
      target: 'es2022',
      write: false,
      lib: {
        entry: path.join(webDir, 'tools/demo-entry.ts'),
        name: 'DuckDemo',
        formats: ['iife'],
      },
    },
  }),
  readFile(path.join(webDir, 'public/demo.json'), 'utf8').then(JSON.parse),
  readVoxelAssets(),
]);

const output = bundle.flatMap(result => result.output);
const script = output.find(part => part.type === 'chunk' && part.isEntry);
const stylesheet = output.find(part => part.type === 'asset' && part.fileName.endsWith('.css'));
if (!script || !stylesheet || output.length !== 2) {
  throw new Error('The standalone demo requires one script and one stylesheet with no external assets.');
}

await mkdir(outputDir, { recursive: true });
await writeFile(path.join(outputDir, 'index.html'), `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#e2dac6" />
  <link rel="icon" href="data:," />
  <title>Duck Software House — Demo</title>
  <style>${String(stylesheet.source).replace(/<(?=\/style)/gi, '<\\')}</style>
</head>
<body>
  <div id="app"></div>
  <script id="duck-demo-data" type="application/json">${inlineJson(demoData)}</script>
  <script id="duck-demo-voxels" type="application/json">${inlineJson(voxelAssets)}</script>
  <script>${script.code.replace(/<(?=\/script)/gi, '<\\')}</script>
</body>
</html>
`);
console.log(path.relative(webDir, path.join(outputDir, 'index.html')));
