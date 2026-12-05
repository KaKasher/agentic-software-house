import './styles/studio.css';

import { StudioAudio, type WorldSpatialProjector } from './audio/studioAudio';
import { ASSET_URLS } from './data/floorplan';
import { COLLEAGUE_ROSTER } from './data/roster';
import { CameraViewport, type CameraViewState } from './engine/cameraViewport';
import {
  STUDIO_CANVAS_H,
  STUDIO_CANVAS_W,
  SceneCompositor,
} from './engine/sceneCompositor';
import { VoxelAssetStore } from './engine/voxelLoader';
import { SandboxSimulation } from './sim/sandboxSim';
import type {
  CameraPreset,
  DuckCommand,
  FloorStyle,
  ScenarioPreset,
  SceneSnapshot,
} from './types/studio';
import { StudioHud } from './ui/hud';

const SPEED_STEPS = [1, 2, 0.5] as const;
const DRAG_THRESHOLD_PX = 5;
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
  getCameraView: () => CameraViewState;
  setScenario: (preset: ScenarioPreset) => void;
  setCamera: (preset: CameraPreset) => void;
  setFloorStyle: (style: FloorStyle) => void;
  setZoomAndPan: (centerX: number, centerY: number, zoom: number) => void;
  focusDuck: (duckId: string, zoom?: number) => void;
  resetView: () => void;
  setFollowDuck: (duckId: string | null) => void;
  selectDuck: (duckId: string | null) => void;
  commandDuck: (duckId: string, cmd: DuckCommand) => void;
  setPaused: (paused: boolean) => void;
  setSpeed: (speed: number) => void;
  isMuted: () => boolean;
  setMuted: (muted: boolean) => void;
  isAudioUnlocked: () => boolean;
  advanceSimSeconds: (seconds: number) => void;
  getDuckClientPos: (duckId: string) => { clientX: number; clientY: number } | null;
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
  const camera = new CameraViewport(STUDIO_CANVAS_W, STUDIO_CANVAS_H, 540, 352);
  const audio = new StudioAudio();

  let speedIdx = 0;
  let ready = false;
  let compositor: SceneCompositor | null = null;
  let pointerOnCanvas = false;
  let lastPointerX = 0;
  let lastPointerY = 0;

  const unlockAudioOnGesture = (): void => {
    audio.unlock();
    if (audio.isUnlocked()) {
      window.removeEventListener('pointerdown', unlockAudioOnGesture, true);
      window.removeEventListener('keydown', unlockAudioOnGesture, true);
    }
  };
  window.addEventListener('pointerdown', unlockAudioOnGesture, { capture: true, passive: true });
  window.addEventListener('keydown', unlockAudioOnGesture, { capture: true, passive: true });

  const projectWorldAudio: WorldSpatialProjector = (wx, wy, wz) => {
    if (!compositor || !ready) return null;
    const { clientX, clientY } = compositor.worldToClient(wx, wy, wz);
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const margin = 72;
    const visible =
      clientX >= -margin &&
      clientX <= vw + margin &&
      clientY >= -margin &&
      clientY <= vh + margin;
    const pan = Math.max(-1, Math.min(1, ((clientX / vw) * 2 - 1) * 0.85));
    const fitZoom = Math.max(0.01, camera.getFitZoom());
    const zoomRatio = camera.zoom / fitZoom;
    return { pan, visible, zoomRatio };
  };

  const getDuckWorldBufPos = (duckId: string): { sx: number; sy: number } | null => {
    if (!compositor) return null;
    const duck = sim.getSnapshot().ducks.find((d) => d.id === duckId);
    if (!duck) return null;
    return compositor.worldToScreen1x(duck.wx, duck.wy, duck.wz + 26);
  };

  const syncNow = (precomputedSnap?: SceneSnapshot): void => {
    const snap = precomputedSnap ?? sim.getSnapshot();
    const camState = camera.getState();
    if (ready && compositor) {
      compositor.render(snap);
    }
    hud.sync(snap, camState, (url) => store.get(url));
  };

  const refreshHover = (): void => {
    if (!ready || !compositor || !pointerOnCanvas || isDragging) return;
    const hit = compositor.hitTest(lastPointerX, lastPointerY);
    if (hit.kind === 'duck' && hit.id) {
      sim.setHoveredDuck(hit.id);
      officeCanvas.classList.add('is-hover-duck');
      audio.playHoverDuck(hit.id);
    } else {
      sim.setHoveredDuck(null);
      officeCanvas.classList.remove('is-hover-duck');
    }
  };

  const setCamera = (preset: CameraPreset, playSfx = false): void => {
    const changed = compositor ? compositor.getCameraPreset() !== preset : true;
    hud.setCameraPreset(preset);
    if (compositor) {
      compositor.setCameraPreset(preset);
      if (ready) {
        compositor.bakeCameraPreset(preset);
      }
    }
    if (playSfx && changed) {
      audio.playCameraSnap();
    }
    // Keep followed duck centered after rotating 90 degrees
    const followId = camera.getFollowingDuckId();
    if (followId) {
      const pos = getDuckWorldBufPos(followId);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
      }
    }
    syncNow();
    refreshHover();
  };

  const setFloorStyle = (style: FloorStyle, playSfx = false): void => {
    const changed = compositor ? compositor.getFloorStyle() !== style : true;
    hud.setFloorStyle(style);
    if (compositor) {
      compositor.setFloorStyle(style);
      if (ready) {
        compositor.bakeCameraPreset(compositor.getCameraPreset());
      }
    }
    if (playSfx && changed) {
      audio.playFloorStyle(style);
    }
    syncNow();
  };

  const toggleMute = (): void => {
    const muted = audio.toggleMuted();
    hud.setMuted(muted);
  };

  const hud = new StudioHud(mountEl, {
    onScenarioChange: (preset) => {
      audio.playScenario(preset);
      sim.setScenario(preset);
      syncNow();
    },
    onCameraChange: (preset) => {
      setCamera(preset, true);
    },
    onFloorChange: (style) => {
      setFloorStyle(style, true);
    },
    onZoomStep: (dir) => {
      hud.setNavHintDismissed();
      camera.zoomStep(dir);
      audio.playZoom(dir, false);
      syncNow();
    },
    onResetView: () => {
      camera.resetView(false);
      audio.playZoom(0, false);
      syncNow();
    },
    onTogglePause: () => {
      const nextPaused = !sim.getSnapshot().paused;
      sim.setPaused(nextPaused);
      audio.playPauseToggle(nextPaused);
      syncNow();
    },
    onCycleSpeed: () => {
      speedIdx = (speedIdx + 1) % SPEED_STEPS.length;
      const nextSpeed = SPEED_STEPS[speedIdx];
      sim.setSpeed(nextSpeed);
      audio.playSpeedCycle(nextSpeed);
      syncNow();
    },
    onToggleMute: () => {
      toggleMute();
    },
    onSelectDuck: (duckId, fromRoster) => {
      const current = sim.getSnapshot().selectedDuckId;
      const wasOpen = current !== null;

      if (duckId === null) {
        sim.setSelectedDuck(null);
        camera.setFollowingDuckId(null);
        audio.playSelectDuck(null, wasOpen);
        syncNow();
        return;
      }

      if (fromRoster && current === duckId) {
        sim.setSelectedDuck(null);
        camera.setFollowingDuckId(null);
        audio.playSelectDuck(null, wasOpen);
      } else {
        sim.setSelectedDuck(duckId);
        if (camera.getFollowingDuckId() && camera.getFollowingDuckId() !== duckId) {
          camera.setFollowingDuckId(duckId);
        }
        // If zoomed in or selected from the roster dock, glide smoothly to frame the duck
        const pos = getDuckWorldBufPos(duckId);
        if (pos && (fromRoster || camera.zoom > camera.getFitZoom() * 1.15)) {
          camera.focusWorldPoint(pos.sx, pos.sy, 0, true);
        }
        audio.playSelectDuck(duckId, wasOpen);
      }
      syncNow();
    },
    onToggleFollow: (duckId) => {
      hud.setNavHintDismissed();
      if (camera.getFollowingDuckId() === duckId) {
        camera.setFollowingDuckId(null);
        audio.playFollowToggle(false);
      } else {
        camera.setFollowingDuckId(duckId);
        const pos = getDuckWorldBufPos(duckId);
        if (pos) {
          camera.updateFollowTarget(pos.sx, pos.sy, true);
        }
        audio.playFollowToggle(true);
      }
      syncNow();
    },
    onCommandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      audio.playCommandDuck(duckId, cmd);
      syncNow();
    },
    onInspectorSpinTick: () => {
      audio.playInspectorSpinTick();
    },
    onInspectorResetView: () => {
      audio.playInspectorReset();
    },
  });
  hud.setMuted(audio.isMuted());

  const officeCanvas = hud.getOfficeCanvas();
  compositor = new SceneCompositor(officeCanvas, store, camera);

  const handleResize = (): void => {
    compositor?.resizeDisplay(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
    if (ready) syncNow();
  };
  handleResize();
  window.addEventListener('resize', handleResize);

  // ── Full-bleed pointer pan, click hit-testing & two-finger pinch zoom ───
  const activePointers = new Map<number, { x: number; y: number }>();
  let primaryPointerId: number | null = null;
  let downX = 0;
  let downY = 0;
  let prevX = 0;
  let prevY = 0;
  let isDragging = false;
  let suppressNextClick = false;
  let pinchPrevDist = 0;
  let pinchPrevMidX = 0;
  let pinchPrevMidY = 0;

  officeCanvas.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    officeCanvas.setPointerCapture(e.pointerId);
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 1) {
      primaryPointerId = e.pointerId;
      downX = e.clientX;
      downY = e.clientY;
      prevX = e.clientX;
      prevY = e.clientY;
      isDragging = false;
    } else if (activePointers.size === 2) {
      // Transition cleanly into two-finger pinch zoom
      isDragging = true;
      suppressNextClick = true;
      const pts = Array.from(activePointers.values());
      pinchPrevDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchPrevMidX = (pts[0].x + pts[1].x) * 0.5;
      pinchPrevMidY = (pts[0].y + pts[1].y) * 0.5;
      hud.setNavHintDismissed();
    }
  });

  officeCanvas.addEventListener('pointermove', (e: PointerEvent) => {
    pointerOnCanvas = true;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;

    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;

      if (pinchPrevDist > 12 && dist > 12) {
        const factor = dist / pinchPrevDist;
        camera.zoomAtClient(factor, midX, midY, officeCanvas.getBoundingClientRect(), true);
      }
      camera.panByScreenDelta(midX - pinchPrevMidX, midY - pinchPrevMidY);
      pinchPrevDist = dist;
      pinchPrevMidX = midX;
      pinchPrevMidY = midY;
      return;
    }

    if (primaryPointerId === e.pointerId && activePointers.size === 1) {
      const totalMove = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (!isDragging && totalMove >= DRAG_THRESHOLD_PX) {
        isDragging = true;
        suppressNextClick = true;
        officeCanvas.classList.add('is-dragging');
        officeCanvas.classList.remove('is-hover-duck');
        sim.setHoveredDuck(null);
        hud.setNavHintDismissed();
      }
      if (isDragging) {
        camera.panByScreenDelta(e.clientX - prevX, e.clientY - prevY);
        prevX = e.clientX;
        prevY = e.clientY;
        return;
      }
    }

    refreshHover();
  });

  const endPointer = (e: PointerEvent): void => {
    activePointers.delete(e.pointerId);
    if (e.pointerId === primaryPointerId) {
      primaryPointerId = null;
      isDragging = false;
      officeCanvas.classList.remove('is-dragging');
    }
    if (activePointers.size === 1) {
      const [remainingId, pos] = Array.from(activePointers.entries())[0];
      primaryPointerId = remainingId;
      prevX = pos.x;
      prevY = pos.y;
      pinchPrevDist = 0;
    } else if (activePointers.size === 0) {
      pinchPrevDist = 0;
    }
  };

  officeCanvas.addEventListener('pointerup', endPointer);
  officeCanvas.addEventListener('pointercancel', endPointer);

  officeCanvas.addEventListener('pointerleave', () => {
    pointerOnCanvas = false;
    sim.setHoveredDuck(null);
    officeCanvas.classList.remove('is-hover-duck');
  });

  officeCanvas.addEventListener('click', (e: MouseEvent) => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    if (!ready || !compositor) return;
    const prevSelected = sim.getSnapshot().selectedDuckId;
    const wasOpen = prevSelected !== null;
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      sim.setSelectedDuck(hit.id);
      if (camera.getFollowingDuckId() && camera.getFollowingDuckId() !== hit.id) {
        camera.setFollowingDuckId(hit.id);
      }
      audio.playSelectDuck(hit.id, wasOpen);
    } else {
      sim.setSelectedDuck(null);
      camera.setFollowingDuckId(null);
      if (wasOpen) {
        audio.playSelectDuck(null, true);
      }
    }
    syncNow();
  });

  // Double-click a duck to zoom in & follow; double-click empty floor to reset view
  officeCanvas.addEventListener('dblclick', (e: MouseEvent) => {
    if (!ready || !compositor) return;
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      hud.setNavHintDismissed();
      sim.setSelectedDuck(hit.id);
      camera.setFollowingDuckId(hit.id);
      const pos = getDuckWorldBufPos(hit.id);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, true);
      }
      audio.playFollowToggle(true);
    } else {
      camera.resetView(false);
      audio.playZoom(0, false);
    }
    syncNow();
  });

  // Smooth cursor-centered mouse wheel & trackpad pinch zoom
  officeCanvas.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      e.preventDefault();
      if (!ready) return;
      hud.setNavHintDismissed();
      const clampedDelta = Math.max(-160, Math.min(160, e.deltaY));
      const sensitivity = e.ctrlKey ? 0.0085 : 0.0022;
      const factor = Math.exp(-clampedDelta * sensitivity);
      camera.zoomAtClient(factor, e.clientX, e.clientY, officeCanvas.getBoundingClientRect());
      if (Math.abs(clampedDelta) > 2) {
        audio.playZoom(clampedDelta < 0 ? 1 : -1, true);
      }
    },
    { passive: false }
  );

  // Studio keyboard shortcuts (1-4 camera angles, +/- zoom, 0 fit, F follow, Space pause, M mute)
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
      setCamera(preset, true);
      return;
    }

    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      hud.setNavHintDismissed();
      camera.zoomStep(1);
      audio.playZoom(1, false);
      syncNow();
      return;
    }
    if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      hud.setNavHintDismissed();
      camera.zoomStep(-1);
      audio.playZoom(-1, false);
      syncNow();
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      camera.resetView(false);
      audio.playZoom(0, false);
      syncNow();
      return;
    }
    if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const sel = sim.getSnapshot().selectedDuckId;
      if (sel) {
        if (camera.getFollowingDuckId() === sel) {
          camera.setFollowingDuckId(null);
          audio.playFollowToggle(false);
        } else {
          camera.setFollowingDuckId(sel);
          audio.playFollowToggle(true);
        }
        syncNow();
      }
      return;
    }
    if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      toggleMute();
      return;
    }
    if (e.code === 'Space' && (!target || target === document.body)) {
      e.preventDefault();
      const nextPaused = !sim.getSnapshot().paused;
      sim.setPaused(nextPaused);
      audio.playPauseToggle(nextPaused);
      syncNow();
    }
  });

  // Expose debug API for inspection & headless Chromium verification
  window.__duckStudio = {
    isReady: () => ready,
    getSnapshot: () => sim.getSnapshot(),
    getCamera: () => compositor?.getCameraPreset() ?? 'se',
    getCameraView: () => camera.getState(),
    setScenario: (preset) => {
      sim.setScenario(preset);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
    },
    setCamera: (preset) => setCamera(preset, false),
    setFloorStyle: (style) => setFloorStyle(style, false),
    setZoomAndPan: (centerX, centerY, zoom) => {
      camera.setFollowingDuckId(null);
      camera.setViewImmediate(centerX, centerY, zoom);
      hud.setNavHintDismissed();
      syncNow();
    },
    focusDuck: (duckId, zoom = 2.6) => {
      const pos = getDuckWorldBufPos(duckId);
      if (!pos) return;
      const offset = sim.getSnapshot().selectedDuckId !== null && window.innerWidth >= 900 ? 140 : 0;
      camera.setViewImmediate(pos.sx + offset / zoom, pos.sy, zoom);
      hud.setNavHintDismissed();
      syncNow();
    },
    resetView: () => {
      camera.resetView(true);
      syncNow();
    },
    setFollowDuck: (duckId) => {
      camera.setFollowingDuckId(duckId);
      if (duckId) {
        const pos = getDuckWorldBufPos(duckId);
        if (pos) {
          camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
        }
      }
      syncNow();
    },
    selectDuck: (duckId) => {
      sim.setSelectedDuck(duckId);
      if (!duckId) camera.setFollowingDuckId(null);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
    },
    commandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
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
    isMuted: () => audio.isMuted(),
    setMuted: (muted) => {
      audio.setMuted(muted, true);
      hud.setMuted(audio.isMuted());
    },
    isAudioUnlocked: () => audio.isUnlocked(),
    advanceSimSeconds: (seconds) => {
      const wasPaused = sim.getSnapshot().paused;
      if (wasPaused) sim.setPaused(false);
      const step = 0.04;
      let rem = Math.max(0, seconds);
      while (rem > 0) {
        const dt = Math.min(step, rem);
        sim.update(dt);
        const followId = camera.getFollowingDuckId();
        if (followId) {
          const pos = getDuckWorldBufPos(followId);
          if (pos) {
            camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
          }
        }
        camera.update(dt);
        rem -= dt;
      }
      if (wasPaused) sim.setPaused(true);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
      refreshHover();
    },
    getDuckClientPos: (duckId) => {
      if (!compositor) return null;
      const duck = sim.getSnapshot().ducks.find((d) => d.id === duckId);
      if (!duck) return null;
      return compositor.worldToClient(duck.wx, duck.wy, duck.wz + 26);
    },
  };

  // Load all 20 unique voxel assets (14 office/env assets + 6 colleague ducks)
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

  // Bake default native 1.0x Iso SE camera preset before revealing the studio
  compositor.bakeCameraPreset('se');
  ready = true;
  hud.setLoading(assetUrls.length, assetUrls.length, true);
  const initialSnap = sim.getSnapshot();
  audio.syncSilentSnapshot(initialSnap);
  syncNow(initialSnap);

  // Main 60 FPS studio loop
  let lastFrameMs = performance.now();
  const tick = (nowMs: number): void => {
    const dtSec = Math.min(0.05, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;

    sim.update(dtSec);

    const followId = camera.getFollowingDuckId();
    if (followId) {
      const pos = getDuckWorldBufPos(followId);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
      }
    }
    camera.update(dtSec);

    refreshHover();
    const snap = sim.getSnapshot();
    audio.observeSnapshot(snap, projectWorldAudio);
    syncNow(snap);

    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

bootstrap().catch((err) => {
  console.error('Duck Software House failed to boot:', err);
});
