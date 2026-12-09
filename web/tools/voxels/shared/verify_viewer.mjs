#!/usr/bin/env node
/**
 * Shared Headless Chromium CDP verification gate for any generated viewer.html.
 * Auto-discovers Playwright chrome-headless-shell or system Chromium (zero npm deps).
 *
 * Usage: node web/tools/voxels/shared/verify_viewer.mjs <asset-or-preview-dir> [viewer.html]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ASSETS_DIR = path.join(WEB_DIR, 'assets');
const PREVIEWS_ROOT = path.join(WEB_DIR, '.asset-previews');

function resolveOutDir(rootDir, htmlFile) {
  if (fs.existsSync(path.join(rootDir, htmlFile))) return rootDir;
  if (fs.existsSync(path.join(rootDir, 'previews', htmlFile))) return path.join(rootDir, 'previews');
  const rel = path.relative(ASSETS_DIR, rootDir);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return path.join(PREVIEWS_ROOT, rel);
  }
  return path.join(PREVIEWS_ROOT, path.basename(rootDir));
}

function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const pwDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwDir)) {
    const dirs = fs.readdirSync(pwDir)
      .filter((d) => d.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const p = path.join(pwDir, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (fs.existsSync(p)) return p;
    }
    const fullDirs = fs.readdirSync(pwDir)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of fullDirs) {
      const p = path.join(pwDir, d, 'chrome-linux64', 'chrome');
      if (fs.existsSync(p)) return p;
    }
  }
  for (const cand of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error('Could not locate a local Chromium / chrome-headless-shell binary');
}

function launchCDP(chromeBin) {
  const proc = spawn(chromeBin, [
    '--remote-debugging-pipe',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--window-size=1440,900',
    'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });

  const cdpIn = proc.stdio[3];
  const cdpOut = proc.stdio[4];
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  let buf = Buffer.alloc(0);

  cdpOut.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let nul;
    while ((nul = buf.indexOf(0)) !== -1) {
      const msgStr = buf.subarray(0, nul).toString('utf8');
      buf = buf.subarray(nul + 1);
      if (!msgStr) continue;
      const msg = JSON.parse(msgStr);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params, msg.sessionId);
      }
    }
  });

  function send(method, params = {}, sessionId = undefined) {
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      cdpIn.write(JSON.stringify(payload) + '\0');
    });
  }

  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(fn);
  }

  return { proc, send, on };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function verifyViewer(rootDir, htmlFile = 'viewer.html') {
  const outDir = resolveOutDir(rootDir, htmlFile);
  const htmlPath = path.join(outDir, htmlFile);
  const htmlUrl = pathToFileURL(htmlPath).href;
  const chromeBin = findChromeBinary();

  const { proc, send, on } = launchCDP(chromeBin);
  const consoleErrors = [];
  const pageExceptions = [];

  try {
    const { targetInfos } = await send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found');
    const { sessionId } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);

    on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' '));
    });
    on('Runtime.exceptionThrown', (p) => {
      pageExceptions.push(p.exceptionDetails.text + ' ' + (p.exceptionDetails.exception?.description || ''));
    });

    const evalJS = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (res.exceptionDetails) throw new Error('Eval error: ' + JSON.stringify(res.exceptionDetails));
      return res.result.value;
    };

    // 1. Desktop (1440 x 900)
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId);
    await send('Page.navigate', { url: htmlUrl }, sessionId);

    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await evalJS('Boolean(window.__duckViewer && document.getElementById("statusMeta").textContent.includes("colors"))');
      if (ready) break;
      await sleep(100);
    }
    if (!ready) throw new Error('Viewer did not initialize within 6s');
    await sleep(250);

    const desktopMetrics = await evalJS(`(() => {
      const c = document.getElementById('stage');
      const r = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      const st = window.__duckViewer.getState();
      return {
        cssW: Math.round(r.width),
        cssH: Math.round(r.height),
        aspectDiff: Math.abs((r.width / r.height) - (st.canvasW / st.canvasH)),
        imageRendering: cs.imageRendering,
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        overflowY: document.documentElement.scrollHeight > window.innerHeight,
        stageCenterX: Math.round(r.left + r.width / 2),
        stageCenterY: Math.round(r.top + r.height / 2),
      };
    })()`);
    console.log(`[${path.basename(rootDir)}] Desktop 1440x900:`, JSON.stringify(desktopMetrics));

    // Verify default calm isometric state (autoOrbit false) & pointer drag
    const beforeDrag = await evalJS('window.__duckViewer.getState()');
    const sx = desktopMetrics.stageCenterX, sy = desktopMetrics.stageCenterY;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1 }, sessionId);
    for (let k = 1; k <= 6; k++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + k * 20, y: sy + k * 6, button: 'left', buttons: 1 }, sessionId);
      await sleep(20);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx + 120, y: sy + 36, button: 'left', clickCount: 1 }, sessionId);
    await sleep(100);
    const afterDrag = await evalJS('window.__duckViewer.getState()');
    const dragDeltaYaw = Math.abs(afterDrag.yaw - beforeDrag.yaw);
    const dragDeltaPitch = Math.abs(afterDrag.pitch - beforeDrag.pitch);
    console.log(`[${path.basename(rootDir)}] Drag check: dYaw=${dragDeltaYaw.toFixed(1)}°, dPitch=${dragDeltaPitch.toFixed(1)}°, autoOrbit=${afterDrag.autoOrbit}`);
    if (dragDeltaYaw < 10 || dragDeltaPitch < 2 || afterDrag.autoOrbit !== false) {
      throw new Error('Pointer drag verification failed');
    }

    // Exercise action buttons
    const availableActions = await evalJS(`Array.from(document.querySelectorAll('#actionBtns button')).map(b => b.dataset.action)`);
    for (const act of availableActions) {
      await evalJS(`document.querySelector('button[data-action="${act}"]').click()`);
      await sleep(80);
      const st = await evalJS('window.__duckViewer.getState()');
      if (st.action !== act) throw new Error(`Button click failed for ${act}`);
    }

    // Desktop captures (supports both duck viewers and prop/environment viewers)
    const primaryAct = availableActions.includes('walk') ? 'walk' : availableActions[0];
    const secondaryAct = availableActions.includes('swim')
      ? 'swim'
      : (availableActions[1] || availableActions[0]);
    const mobileAct = availableActions.includes('wave') ? 'wave' : secondaryAct;

    await evalJS(`window.__duckViewer.setAction(${JSON.stringify(primaryAct)}); window.__duckViewer.setCamera(35, 24);`);
    await sleep(250);
    let shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(outDir, 'verify_desktop_primary.png'), Buffer.from(shot.data, 'base64'));
    if (primaryAct === 'walk') {
      fs.writeFileSync(path.join(outDir, 'verify_desktop_walk.png'), Buffer.from(shot.data, 'base64'));
    }

    await evalJS(`window.__duckViewer.setAction(${JSON.stringify(secondaryAct)}); window.__duckViewer.setCamera(36, 25);`);
    await sleep(450);
    shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(outDir, 'verify_desktop_secondary.png'), Buffer.from(shot.data, 'base64'));
    if (secondaryAct === 'swim') {
      fs.writeFileSync(path.join(outDir, 'verify_desktop_swim.png'), Buffer.from(shot.data, 'base64'));
    }

    // 2. Mobile (390 x 844)
    await send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    }, sessionId);
    await evalJS(`window.__duckViewer.setAction(${JSON.stringify(mobileAct)}); window.__duckViewer.setCamera(35, 24);`);
    await sleep(450);

    const mobileMetrics = await evalJS(`(() => {
      const c = document.getElementById('stage');
      const r = c.getBoundingClientRect();
      const st = window.__duckViewer.getState();
      return {
        cssW: Math.round(r.width),
        cssH: Math.round(r.height),
        aspectDiff: Math.abs((r.width / r.height) - (st.canvasW / st.canvasH)),
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        overflowY: document.documentElement.scrollHeight > window.innerHeight,
      };
    })()`);
    console.log(`[${path.basename(rootDir)}] Mobile 390x844:`, JSON.stringify(mobileMetrics));

    shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(outDir, 'verify_mobile_wave.png'), Buffer.from(shot.data, 'base64'));

    if (consoleErrors.length || pageExceptions.length) {
      throw new Error(`Runtime errors: ${JSON.stringify({ consoleErrors, pageExceptions })}`);
    }
    if (desktopMetrics.overflowX || desktopMetrics.overflowY || mobileMetrics.overflowX || mobileMetrics.overflowY) {
      throw new Error('Viewport overflow detected');
    }
    if (desktopMetrics.aspectDiff > 0.02 || mobileMetrics.aspectDiff > 0.02) {
      throw new Error('Canvas aspect ratio distorted');
    }
    console.log(`[${path.basename(rootDir)}] HEADLESS BROWSER VERIFICATION PASSED (0 errors, desktop 1440x900 & mobile 390x844)!`);
  } finally {
    proc.kill('SIGKILL');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const targetDir = process.argv[2];
  const htmlFile = process.argv[3] || 'viewer.html';
  if (!targetDir) {
    console.error('Usage: node verify_viewer.mjs <asset-dir> [viewer.html]');
    process.exit(1);
  }
  verifyViewer(path.resolve(targetDir), htmlFile).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
