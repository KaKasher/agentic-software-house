import './styles/studio.css';

import { ASSET_URLS } from './data/floorplan';
import { COLLEAGUE_ROSTER } from './data/roster';
import { SceneCompositor } from './engine/sceneCompositor';
import { VoxelAssetStore } from './engine/voxelLoader';
import { SandboxSimulation } from './sim/sandboxSim';
import type {
  CameraPreset,
  DuckCommand,
  ScenarioPreset,
  SceneSnapshot,
} from './types/studio';
import { StudioHud } from './ui/hud';

const SPEED_STEPS = [1, 2, 0.5] as const;
const CAMERA_KEY_MAP: Record<string, CameraPreset> = {
  '1': 'se',
  '2': 'sw',
  '3': 'nw',
  '4': 'ne',
};

interface DuckStudioDebugApi {
  isReady: () => boolean;
  getSnapshot: () => SceneSnapshot;
  getCamera: () => CameraPreset;
  setScenario: (preset: ScenarioPreset) => void;
  setCamera: (preset: CameraPreset) => void;
  selectDuck: (duckId: string | null) => void;
  commandDuck: (duckId: string, cmd: DuckCommand) => void;
  setPaused: (paused: boolean) => void;
  setSpeed: (speed: number) => void;
  advanceSimSeconds: (seconds: number) => void;
  getDuckScreenPos: (duckId: string) => { sx: number; sy: number } | null;
}

declare global {
  interface Window {
    __duckStudio?: DuckStudioDebugApi;
  }
}

async function bootstrap(): Promise<void> {
  const mountEl = document.getElementById('app');
  if (!mountEl) {
    throw new Error('Duck Software House: missing #app mount element');
  }

  const store = new VoxelAssetStore();
  const sim = new SandboxSimulation();

  let speedIdx = 0;
  let ready = false;
  let compositor: SceneCompositor | null = null;
  let pointerOnCanvas = false;
  let lastPointerX = 0;
  let lastPointerY = 0;

  const syncNow = (): void => {
    const snap = sim.getSnapshot();
    if (ready && compositor) {
      compositor.render(snap);
    }
    hud.sync(snap, (url) => store.get(url));
  };

  const refreshHover = (): void => {
    if (!ready || !compositor || !pointerOnCanvas) return;
    const hit = compositor.hitTest(lastPointerX, lastPointerY);
    if (hit.kind === 'duck' && hit.id) {
      sim.setHoveredDuck(hit.id);
      officeCanvas.style.cursor = 'pointer';
    } else {
      sim.setHoveredDuck(null);
      officeCanvas.style.cursor = 'default';
    }
  };

  const setCamera = (preset: CameraPreset): void => {
    hud.setCameraPreset(preset);
    if (compositor) {
      compositor.setCameraPreset(preset);
      if (ready) {
        compositor.bakeCameraPreset(preset);
      }
    }
    syncNow();
    refreshHover();
  };

  const hud = new StudioHud(mountEl, {
    onScenarioChange: (preset) => {
      sim.setScenario(preset);
      syncNow();
    },
    onCameraChange: (preset) => {
      setCamera(preset);
    },
    onTogglePause: () => {
      const snap = sim.getSnapshot();
      sim.setPaused(!snap.paused);
      syncNow();
    },
    onCycleSpeed: () => {
      speedIdx = (speedIdx + 1) % SPEED_STEPS.length;
      sim.setSpeed(SPEED_STEPS[speedIdx]);
      syncNow();
    },
    onSelectDuck: (duckId) => {
      if (duckId === null) {
        sim.setSelectedDuck(null);
      } else {
        const current = sim.getSnapshot().selectedDuckId;
        sim.setSelectedDuck(current === duckId ? null : duckId);
      }
      syncNow();
    },
    onCommandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      syncNow();
    },
  });

  const officeCanvas = hud.getOfficeCanvas();
  compositor = new SceneCompositor(officeCanvas, store);

  // Pointer hover & click hit-testing against the 1x voxel group buffer
  officeCanvas.addEventListener('pointermove', (e: PointerEvent) => {
    pointerOnCanvas = true;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    refreshHover();
  });

  officeCanvas.addEventListener('pointerleave', () => {
    pointerOnCanvas = false;
    sim.setHoveredDuck(null);
    officeCanvas.style.cursor = 'default';
  });

  officeCanvas.addEventListener('click', (e: MouseEvent) => {
    if (!ready || !compositor) return;
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      sim.setSelectedDuck(hit.id);
    } else {
      sim.setSelectedDuck(null);
    }
    syncNow();
  });

  // Gentle studio keyboard shortcuts (1-4 camera presets, Space pause when unfocused)
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT')
    ) {
      return;
    }
    const preset = CAMERA_KEY_MAP[e.key];
    if (preset && !e.ctrlKey && !e.metaKey && !e.altKey) {
      setCamera(preset);
      return;
    }
    if (e.code === 'Space' && (!target || target === document.body)) {
      e.preventDefault();
      sim.setPaused(!sim.getSnapshot().paused);
      syncNow();
    }
  });

  // Expose lightweight debug handle for inspection & automated headless verification
  window.__duckStudio = {
    isReady: () => ready,
    getSnapshot: () => sim.getSnapshot(),
    getCamera: () => compositor?.getCameraPreset() ?? 'se',
    setScenario: (preset) => {
      sim.setScenario(preset);
      syncNow();
    },
    setCamera,
    selectDuck: (duckId) => {
      sim.setSelectedDuck(duckId);
      syncNow();
    },
    commandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      syncNow();
    },
    setPaused: (paused) => {
      sim.setPaused(paused);
      syncNow();
    },
    setSpeed: (speed) => {
      sim.setSpeed(speed);
      const found = SPEED_STEPS.indexOf(speed as (typeof SPEED_STEPS)[number]);
      if (found >= 0) speedIdx = found;
      syncNow();
    },
    advanceSimSeconds: (seconds) => {
      const wasPaused = sim.getSnapshot().paused;
      if (wasPaused) sim.setPaused(false);
      const step = 0.04;
      let rem = Math.max(0, seconds);
      while (rem > 0) {
        const dt = Math.min(step, rem);
        sim.update(dt);
        rem -= dt;
      }
      if (wasPaused) sim.setPaused(true);
      syncNow();
      refreshHover();
    },
    getDuckScreenPos: (duckId) => {
      if (!compositor) return null;
      const duck = sim.getSnapshot().ducks.find((d) => d.id === duckId);
      if (!duck) return null;
      return compositor.worldToScreen1x(duck.wx, duck.wy, duck.wz + 22);
    },
  };

  // Collect all unique voxel asset URLs (14 office/env assets + 6 colleague ducks)
  const assetUrls = Array.from(
    new Set<string>([
      ...Object.values(ASSET_URLS),
      ...COLLEAGUE_ROSTER.map((c) => c.assetUrl),
    ])
  );

  hud.setLoading(0, assetUrls.length, false);
  await store.loadAll(assetUrls, (loaded, total) => {
    hud.setLoading(loaded, total, false);
  });

  // Bake default Iso SE camera preset before lifting the loading curtain
  compositor.bakeCameraPreset('se');
  ready = true;
  hud.setLoading(assetUrls.length, assetUrls.length, true);

  // Render first frame synchronously so there is zero blank flash
  syncNow();

  // Main 60 FPS studio loop
  let lastFrameMs = performance.now();
  const tick = (nowMs: number): void => {
    const dtSec = Math.min(0.05, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;

    sim.update(dtSec);
    refreshHover();
    syncNow();

    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

bootstrap().catch((err) => {
  console.error('Duck Software House failed to boot:', err);
});
