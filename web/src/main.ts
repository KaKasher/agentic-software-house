import './styles/studio.css';
import './styles/backend-ui.css';

import { StudioApiClient } from './api/studioClient';
import { StudioAudio, type WorldSpatialProjector } from './audio/studioAudio';
import { ASSET_URLS } from './data/floorplan';
import { BASE_DUCK_ASSET_URL, COLLEAGUE_ROSTER, mergeRosterFromBackend } from './data/roster';
import { CameraViewport, type CameraViewState } from './engine/cameraViewport';
import {
  STUDIO_CANVAS_H,
  STUDIO_CANVAS_W,
  SceneCompositor,
} from './engine/sceneCompositor';
import { VoxelAssetStore } from './engine/voxelLoader';
import { RunDirector } from './sim/runDirector';
import { SandboxSimulation } from './sim/sandboxSim';
import type { ApiAgentProfile, RunPlaybackState } from './types/backend';
import type {
  CameraPreset,
  DuckCommand,
  FloorStyle,
  ScenarioPreset,
  SceneSnapshot,
  StudioMode,
} from './types/studio';
import { StudioHud, type InspectorTab } from './ui/hud';
import { StudioModals, type ModalKind } from './ui/modals';
import { RunPanel, type RunPanelTab } from './ui/runPanel';
import { TimelineBar } from './ui/timelineBar';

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
  isBackendOnline: () => boolean;
  getMode: () => StudioMode;
  setMode: (mode: StudioMode) => Promise<void>;
  loadRun: (runId: string) => Promise<void>;
  seekRun: (seconds: number) => void;
  stepRunEvent: (delta: -1 | 1) => void;
  openRunPanel: (tab?: RunPanelTab) => void;
  closeRunPanel: () => void;
  openModal: (kind: Exclude<ModalKind, null>) => Promise<void>;
  closeModal: () => void;
  setInspectorTab: (tab: InspectorTab) => void;
  getRunPlaybackState: () => RunPlaybackState | null;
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
  let pointerOnCanvas = false;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastTimelineSyncSec = -1;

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

  let runPanel: RunPanel;
  let timelineBar: TimelineBar;
  let modals: StudioModals;

  const openRunPanelSafe = (
    open: boolean,
    tab?: RunPanelTab,
    agentFilter?: string,
    wide?: boolean
  ): void => {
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
      if (window.innerWidth < 1024 && runPanel.getIsOpen()) {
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
    runPanel.update(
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
      timelineBar.setVisible(false);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
      return;
    }

    if (!backendOnline) {
      const ok = await probeBackend();
      if (!ok) {
        return;
      }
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
        await modals.open('runs');
      }
    } catch {
      await modals.open('runs');
    }
  };

  const hud = new StudioHud(mountEl, {
    onModeChange: (mode) => {
      void switchMode(mode);
    },
    onOpenRunsModal: () => {
      void modals.open('runs');
    },
    onOpenLaunchModal: () => {
      void modals.open('launch');
    },
    onOpenRosterModal: () => {
      void modals.open('roster');
    },
    onToggleRunPanel: () => {
      openRunPanelSafe(!runPanel.getIsOpen());
    },
    onRetryBackend: () => {
      void probeBackend();
    },
    onOpenAgentInRunPanel: (agentId) => {
      openRunPanelSafe(true, 'brains', agentId, true);
    },
    onOpenConsoleError: () => {
      openRunPanelSafe(true, 'feed');
      runPanel.openConsole();
      syncNow();
    },
    onSelectMemoryJournal: (journal) => {
      void director.loadMemoryJournal(journal || null, null);
    },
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
    onTogglePause: togglePauseForCurrentMode,
    onCycleSpeed: cycleSpeedForCurrentMode,
    onToggleMute: toggleMute,
    onSelectDuck: selectDuckSafe,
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
      hud.setRunPanelOpenState(runPanel.getIsOpen(), wide);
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
    onSelectRun: (runId) => {
      void switchMode('runs', runId);
    },
    onRunStarted: (runId) => {
      void switchMode('runs', runId).then(() => {
        openRunPanelSafe(true, 'feed');
      });
    },
    onRosterUpdated: (profiles) => {
      applyRosterProfiles(profiles);
    },
  });

  director.subscribe(() => {
    const view = director.getDerivedView();
    const pb = director.getPlaybackState();
    const mem = director.getMemory();
    const roster = director.getRosterProfiles();
    hud.setRunContext(view, pb, mem, roster);
    runPanel.update(view, pb, roster, mem, director.getMemorySelection());
    timelineBar.sync(pb, view?.markers ?? []);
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
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      selectDuckSafe(hit.id, false);
    } else {
      selectDuckSafe(null, false);
    }
  });

  officeCanvas.addEventListener('dblclick', (e: MouseEvent) => {
    if (!ready || !compositor) return;
    const hit = compositor.hitTest(e.clientX, e.clientY);
    if (hit.kind === 'duck' && hit.id) {
      hud.setNavHintDismissed();
      selectDuckSafe(hit.id, false);
      camera.setFollowingDuckId(hit.id);
      const pos = getDuckWorldBufPos(hit.id);
      if (pos) {
        camera.updateFollowTarget(pos.sx, pos.sy, true);
      }
      audio.playFollowToggle(true);
      syncNow();
    } else {
      camera.resetView(false);
      audio.playZoom(0, false);
      syncNow();
    }
  });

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

  // Studio keyboard shortcuts (1-4 camera angles, +/- zoom, 0 fit, F follow, Space pause, M mute, Esc modal)
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && modals.isOpen()) {
      e.preventDefault();
      modals.close();
      return;
    }
    if (modals.isOpen()) return;

    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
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
      togglePauseForCurrentMode();
    }
  });

  // Expose debug API for inspection & headless Chromium verification
  window.__duckStudio = {
    isReady: () => ready,
    isBackendOnline: () => backendOnline,
    getMode: () => studioMode,
    setMode: (mode) => switchMode(mode),
    loadRun: (runId) => switchMode('runs', runId),
    seekRun: (seconds) => director.seekToSeconds(seconds),
    stepRunEvent: (delta) => director.stepEvent(delta),
    openRunPanel: (tab) => openRunPanelSafe(true, tab),
    closeRunPanel: () => openRunPanelSafe(false),
    openModal: (kind) => modals.open(kind),
    closeModal: () => modals.close(),
    setInspectorTab: (tab) => {
      hud.setInspectorTab(tab);
      syncNow();
    },
    getRunPlaybackState: () => director.getPlaybackState(),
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
      selectDuckSafe(duckId, false);
    },
    commandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      syncNow(snap);
    },
    setPaused: (paused) => {
      if (studioMode === 'runs' && director.isActive()) {
        director.setPaused(paused);
      } else {
        sim.setPaused(paused);
      }
      syncNow();
    },
    setSpeed: (speed) => {
      if (studioMode === 'runs' && director.isActive()) {
        director.setSpeed(speed);
      } else {
        sim.setSpeed(speed);
        const found = SPEED_STEPS.indexOf(speed as (typeof SPEED_STEPS)[number]);
        if (found >= 0) speedIdx = found;
      }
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
        if (studioMode === 'runs') {
          director.tick(dt);
        }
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
        timelineBar.sync(pb, director.getDerivedView()?.markers ?? []);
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
