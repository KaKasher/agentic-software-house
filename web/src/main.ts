import './styles/studio.css';
import './styles/backend-ui.css';

import { StudioApiClient } from './api/studioClient';
import { CanvasInputController } from './app/canvasInputController';
import { installDebugApi } from './app/debugApi';
import { KeyboardShortcutController } from './app/keyboardShortcuts';
import { StudioAudio, type WorldSpatialProjector } from './audio/studioAudio';
import { ASSET_URLS } from './data/floorplan';
import { BASE_DUCK_ASSET_URL, COLLEAGUE_ROSTER, mergeRosterFromBackend } from './data/roster';
import { CameraViewport } from './engine/cameraViewport';
import {
  STUDIO_CANVAS_H,
  STUDIO_CANVAS_W,
  SceneCompositor,
} from './engine/sceneCompositor';
import { VoxelAssetStore } from './engine/voxelLoader';
import { RunDirector } from './sim/runDirector';
import { SandboxSimulation } from './sim/sandboxSim';
import type { ApiAgentProfile } from './types/backend';
import type {
  CameraPreset,
  FloorStyle,
  SceneSnapshot,
  StudioMode,
} from './types/studio';
import { StudioHud } from './ui/hud';
import { StudioModals } from './ui/modals';
import { RunPanel, type RunPanelTab } from './ui/runPanel';
import { TimelineBar } from './ui/timelineBar';
import { clamp } from './utils/math';

const SPEED_STEPS = [1, 2, 0.5] as const;

async function bootstrap(): Promise<void> {
  const mountEl = document.getElementById('app');
  if (!mountEl) {
    throw new Error('Duck Software House: missing #app mount element');
  }

  const api = new StudioApiClient();
  const store = new VoxelAssetStore();
  const sim = new SandboxSimulation();
  const director = new RunDirector(api, sim, COLLEAGUE_ROSTER);
  const camera = new CameraViewport(STUDIO_CANVAS_W, STUDIO_CANVAS_H, 540, 352);
  const audio = new StudioAudio();

  let speedIdx = 0;
  let ready = false;
  let backendOnline = false;
  let studioMode: StudioMode = 'sandbox';
  let compositor: SceneCompositor | null = null;
  let lastTimelineSyncSec = -1;
  let rafId = 0;

  let runPanel: RunPanel | null = null;
  let timelineBar: TimelineBar | null = null;
  let modals: StudioModals | null = null;
  let canvasInput: CanvasInputController | null = null;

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
    const pan = clamp(((clientX / vw) * 2 - 1) * 0.85, -1, 1);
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
    const followId = camera.getFollowingDuckId();
    if (followId) {
      const pos = getDuckWorldBufPos(followId);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
      }
    }
    syncNow();
    canvasInput?.refreshHover();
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

  const openRunPanelSafe = (
    open: boolean,
    tab?: RunPanelTab,
    agentFilter?: string,
    wide?: boolean
  ): void => {
    if (!runPanel) return;
    if (open && window.innerWidth < 1024) {
      sim.setSelectedDuck(null);
      camera.setFollowingDuckId(null);
    }
    if (tab !== undefined) {
      runPanel.setTab(tab, { agentFilter, wide });
    }
    runPanel.setOpen(open);
    hud.setRunPanelOpenState(runPanel.getIsOpen(), runPanel.getIsWide());
    if (open) {
      runPanel.update(
        director.getDerivedView(),
        director.getPlaybackState(),
        director.getRosterProfiles(),
        director.getMemory(),
        director.getMemorySelection()
      );
    }
    syncNow();
  };

  const selectDuckSafe = (duckId: string | null, fromRoster = false): void => {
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
      if (window.innerWidth < 1024 && runPanel?.getIsOpen()) {
        runPanel.setOpen(false);
        hud.setRunPanelOpenState(false, runPanel.getIsWide());
      }
      sim.setSelectedDuck(duckId);
      if (camera.getFollowingDuckId() && camera.getFollowingDuckId() !== duckId) {
        camera.setFollowingDuckId(duckId);
      }
      const pos = getDuckWorldBufPos(duckId);
      if (pos && (fromRoster || camera.zoom > camera.getFitZoom() * 1.15)) {
        camera.focusWorldPoint(pos.sx, pos.sy, 0, true);
      }
      audio.playSelectDuck(duckId, wasOpen);
    }
    syncNow();
  };

  const toggleFollowDuck = (duckId: string): void => {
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
  };

  const togglePauseForCurrentMode = (): void => {
    if (studioMode === 'runs' && director.isActive()) {
      const pb = director.getPlaybackState();
      const nextPaused = !(pb?.paused ?? false);
      director.setPaused(nextPaused);
      audio.playPauseToggle(nextPaused);
      syncNow();
      return;
    }
    const nextPaused = !sim.getSnapshot().paused;
    sim.setPaused(nextPaused);
    audio.playPauseToggle(nextPaused);
    syncNow();
  };

  const cycleSpeedForCurrentMode = (): void => {
    if (studioMode === 'runs' && director.isActive()) {
      const nextSpeed = director.cycleSpeed();
      audio.playSpeedCycle(nextSpeed);
      syncNow();
      return;
    }
    speedIdx = (speedIdx + 1) % SPEED_STEPS.length;
    const nextSpeed = SPEED_STEPS[speedIdx];
    sim.setSpeed(nextSpeed);
    audio.playSpeedCycle(nextSpeed);
    syncNow();
  };

  const applyRosterProfiles = (apiProfiles: ApiAgentProfile[]): void => {
    const merged = mergeRosterFromBackend(apiProfiles);
    director.setRosterProfiles(merged);
    hud.setRunContext(
      director.getDerivedView(),
      director.getPlaybackState(),
      director.getMemory(),
      merged
    );
    runPanel?.update(
      director.getDerivedView(),
      director.getPlaybackState(),
      merged,
      director.getMemory(),
      director.getMemorySelection()
    );
    syncNow();
  };

  const probeBackend = async (): Promise<boolean> => {
    try {
      await api.health(2500);
      backendOnline = true;
      hud.setBackendOnline(true);
      const [rosterRes, memRes] = await Promise.all([
        api.getRoster().catch(() => null),
        api.getMemory().catch(() => null),
      ]);
      if (rosterRes) {
        applyRosterProfiles(rosterRes.profiles);
      }
      if (memRes) {
        hud.setRunContext(
          director.getDerivedView(),
          director.getPlaybackState(),
          memRes,
          director.getRosterProfiles()
        );
      }
      return true;
    } catch {
      backendOnline = false;
      hud.setBackendOnline(false);
      return false;
    }
  };

  const switchMode = async (nextMode: StudioMode, targetRunId?: string): Promise<void> => {
    if (nextMode === 'sandbox') {
      studioMode = 'sandbox';
      director.deactivate();
      hud.setStudioMode('sandbox');
      openRunPanelSafe(false);
      timelineBar?.setVisible(false);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
      return;
    }

    if (!backendOnline) {
      const ok = await probeBackend();
      if (!ok) return;
    }

    studioMode = 'runs';
    hud.setStudioMode('runs');

    if (!targetRunId && director.reactivate()) {
      if (window.innerWidth >= 1024) {
        openRunPanelSafe(true);
      }
      syncNow();
      return;
    }

    const desiredRun = targetRunId ?? director.getLastRunId();
    if (desiredRun) {
      await director.loadRun(desiredRun);
      if (window.innerWidth >= 1024) {
        openRunPanelSafe(true);
      }
      return;
    }

    try {
      const res = await api.listRuns();
      const preferred =
        res.active_run_id ??
        res.runs.find((r) => r.has_events)?.id ??
        res.runs[0]?.id ??
        null;
      if (preferred) {
        await director.loadRun(preferred);
        if (window.innerWidth >= 1024) {
          openRunPanelSafe(true);
        }
      } else {
        await modals?.open('runs');
      }
    } catch {
      await modals?.open('runs');
    }
  };

  const stepZoom = (dir: 1 | -1): void => {
    hud.setNavHintDismissed();
    camera.zoomStep(dir);
    audio.playZoom(dir, false);
    syncNow();
  };

  const resetView = (): void => {
    camera.resetView(false);
    audio.playZoom(0, false);
    syncNow();
  };

  const hud = new StudioHud(mountEl, {
    onModeChange: (mode) => void switchMode(mode),
    onOpenRunsModal: () => void modals?.open('runs'),
    onOpenLaunchModal: () => void modals?.open('launch'),
    onOpenSystemMonitor: () => void modals?.open('system'),
    onOpenRosterModal: () => void modals?.open('roster'),
    onToggleRunPanel: () => openRunPanelSafe(!runPanel?.getIsOpen()),
    onRetryBackend: () => void probeBackend(),
    onOpenAgentInRunPanel: (agentId) => openRunPanelSafe(true, 'brains', agentId, true),
    onOpenConsoleError: () => {
      openRunPanelSafe(true, 'feed');
      runPanel?.openConsole();
      syncNow();
    },
    onSelectMemoryJournal: (journal) => void director.loadMemoryJournal(journal || null, null),
    onLoadPrompt: async (seq) => {
      const full = await director.fetchLlmPrompt(seq);
      return full?.messages ?? null;
    },
    onSaveAgentProfile: async (updated) => {
      const current = await api.getRoster();
      const idx = current.profiles.findIndex((p) => p.id === updated.id);
      const nextProfiles = [...current.profiles];
      if (idx >= 0) {
        nextProfiles[idx] = updated;
      } else {
        nextProfiles.push(updated);
      }
      const saved = await api.saveRoster(nextProfiles);
      applyRosterProfiles(saved.profiles);
    },
    onScenarioChange: (preset) => {
      audio.playScenario(preset);
      sim.setScenario(preset);
      syncNow();
    },
    onCameraChange: (preset) => setCamera(preset, true),
    onFloorChange: (style) => setFloorStyle(style, true),
    onZoomStep: stepZoom,
    onResetView: resetView,
    onTogglePause: togglePauseForCurrentMode,
    onCycleSpeed: cycleSpeedForCurrentMode,
    onToggleMute: toggleMute,
    onSelectDuck: selectDuckSafe,
    onToggleFollow: toggleFollowDuck,
    onCommandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      audio.playCommandDuck(duckId, cmd);
      syncNow();
    },
    onInspectorSpinTick: () => audio.playInspectorSpinTick(),
    onInspectorResetView: () => audio.playInspectorReset(),
  });
  hud.setMuted(audio.isMuted());

  runPanel = new RunPanel(hud.getHudLayer(), api, {
    onClose: () => openRunPanelSafe(false),
    onSelectAgent: (agentId) => selectDuckSafe(agentId, false),
    onSeekSeconds: (sec) => director.seekToSeconds(sec),
    onToggleBrainSync: () => {
      const pb = director.getPlaybackState();
      director.setBrainSyncToTimeline(!(pb?.brainSyncToTimeline ?? true));
    },
    onLoadPrompt: async (seq) => {
      const full = await director.fetchLlmPrompt(seq);
      return full?.messages ?? null;
    },
    onSelectMemoryJournal: (journal, replayUntil) => {
      void director.loadMemoryJournal(journal || null, replayUntil);
    },
    onWideChange: (wide) => {
      hud.setRunPanelOpenState(Boolean(runPanel?.getIsOpen()), wide);
    },
  });

  timelineBar = new TimelineBar(hud.getHudLayer(), {
    onTogglePause: togglePauseForCurrentMode,
    onCycleSpeed: cycleSpeedForCurrentMode,
    onStepEvent: (delta) => director.stepEvent(delta),
    onSeekSeconds: (sec) => director.seekToSeconds(sec),
    onJumpToLive: () => director.jumpToLive(),
    onStopRun: () => {
      const runId = director.getPlaybackState()?.runId;
      if (runId) {
        void api
          .stopRun(runId)
          .then(() => director.refreshCurrentRun())
          .catch(() => undefined);
      }
    },
  });

  modals = new StudioModals(hud.getRootElement(), api, {
    onSelectRun: (runId) => void switchMode('runs', runId),
    onRunStarted: (runId) => {
      void switchMode('runs', runId).then(() => {
        openRunPanelSafe(true, 'feed');
      });
    },
    onRosterUpdated: (profiles) => applyRosterProfiles(profiles),
  });

  const unsubscribeDirector = director.subscribe(() => {
    const view = director.getDerivedView();
    const pb = director.getPlaybackState();
    const mem = director.getMemory();
    const roster = director.getRosterProfiles();
    hud.setRunContext(view, pb, mem, roster);
    runPanel?.update(view, pb, roster, mem, director.getMemorySelection());
    timelineBar?.sync(pb, view?.markers ?? []);
    syncNow();
  });

  const officeCanvas = hud.getOfficeCanvas();
  compositor = new SceneCompositor(officeCanvas, store, camera);

  const handleResize = (): void => {
    compositor?.resizeDisplay(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
    if (ready) syncNow();
  };
  handleResize();
  window.addEventListener('resize', handleResize);

  canvasInput = new CanvasInputController({
    canvas: officeCanvas,
    isReady: () => ready,
    getCompositor: () => compositor,
    camera,
    sim,
    audio,
    onNavHintDismissed: () => hud.setNavHintDismissed(),
    onSelectDuck: (id) => selectDuckSafe(id, false),
    onFollowDuck: (id) => {
      hud.setNavHintDismissed();
      selectDuckSafe(id, false);
      camera.setFollowingDuckId(id);
      const pos = getDuckWorldBufPos(id);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, true);
      }
      audio.playFollowToggle(true);
      syncNow();
    },
    onResetView: resetView,
  });
  canvasInput.attach();

  const keyboard = new KeyboardShortcutController({
    isModalOpen: () => Boolean(modals?.isOpen()),
    closeModal: () => modals?.close(),
    onCameraPreset: (preset) => setCamera(preset, true),
    onZoomStep: stepZoom,
    onResetView: resetView,
    onToggleFollowSelected: () => {
      const sel = sim.getSnapshot().selectedDuckId;
      if (sel) toggleFollowDuck(sel);
    },
    onToggleMute: toggleMute,
    onTogglePause: togglePauseForCurrentMode,
  });
  keyboard.attach();

  installDebugApi({
    isReady: () => ready,
    isBackendOnline: () => backendOnline,
    getMode: () => studioMode,
    switchMode,
    director,
    sim,
    camera,
    audio,
    getCompositor: () => compositor,
    openRunPanel: (open, tab) => openRunPanelSafe(open, tab),
    openModal: (kind) => modals?.open(kind) ?? Promise.resolve(),
    closeModal: () => modals?.close(),
    setInspectorTab: (tab) => hud.setInspectorTab(tab),
    setCamera,
    setFloorStyle,
    setNavHintDismissed: () => hud.setNavHintDismissed(),
    setHudMuted: (muted) => hud.setMuted(muted),
    selectDuck: (id) => selectDuckSafe(id, false),
    setSimSpeed: (speed) => {
      sim.setSpeed(speed);
      const found = SPEED_STEPS.indexOf(speed as (typeof SPEED_STEPS)[number]);
      if (found >= 0) speedIdx = found;
    },
    getDuckWorldBufPos,
    syncNow,
    refreshHover: () => canvasInput?.refreshHover(),
  });

  const dispose = (): void => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    window.removeEventListener('pointerdown', unlockAudioOnGesture, true);
    window.removeEventListener('keydown', unlockAudioOnGesture, true);
    window.removeEventListener('resize', handleResize);
    window.removeEventListener('beforeunload', dispose);
    keyboard.dispose();
    canvasInput?.dispose();
    unsubscribeDirector();
    director.deactivate();
    modals?.dispose();
    hud.dispose();
    audio.dispose();
  };
  window.addEventListener('beforeunload', dispose);

  // Load all voxel assets including base duck fallback for dynamically added colleagues
  const assetUrls = Array.from(
    new Set<string>([
      ...Object.values(ASSET_URLS),
      ...COLLEAGUE_ROSTER.map((c) => c.assetUrl),
      BASE_DUCK_ASSET_URL,
    ])
  );

  hud.setLoading(0, assetUrls.length, false);
  await store.loadAll(assetUrls, (loaded, total) => {
    hud.setLoading(loaded, total, false);
  });

  compositor.bakeCameraPreset('se');
  ready = true;
  hud.setLoading(assetUrls.length, assetUrls.length, true);
  const initialSnap = sim.getSnapshot();
  audio.syncSilentSnapshot(initialSnap);
  syncNow(initialSnap);

  // Probe backend non-blockingly and auto-open ?run=<id> if provided
  const urlRun = new URLSearchParams(window.location.search).get('run');
  void probeBackend().then((online) => {
    if (online && urlRun) {
      void switchMode('runs', urlRun);
    }
  });

  // Main 60 FPS studio loop
  let lastFrameMs = performance.now();
  const tick = (nowMs: number): void => {
    const dtSec = Math.min(0.05, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;

    if (studioMode === 'runs') {
      director.tick(dtSec);
      const pb = director.getPlaybackState();
      if (pb && Math.abs(pb.playheadSec - lastTimelineSyncSec) >= 0.12) {
        lastTimelineSyncSec = pb.playheadSec;
        timelineBar?.sync(pb, director.getDerivedView()?.markers ?? []);
      }
    }
    sim.update(dtSec);

    const followId = camera.getFollowingDuckId();
    if (followId) {
      const pos = getDuckWorldBufPos(followId);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
      }
    }
    camera.update(dtSec);

    canvasInput?.refreshHover();
    const snap = sim.getSnapshot();
    audio.observeSnapshot(snap, projectWorldAudio);
    syncNow(snap);

    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

const start = window.location.pathname.replace(/\/$/, '') === '/experiments'
  ? import('./ui/experiments').then(({ mountExperiments }) => mountExperiments())
  : window.location.pathname.replace(/\/$/, '') === '/demo'
    ? import('./demo').then(({ mountDemo }) => mountDemo())
    : bootstrap();

start.catch((err) => {
  console.error('Duck Software House failed to boot:', err);
});
