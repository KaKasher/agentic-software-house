import type { StudioAudio } from '../audio/studioAudio';
import type { CameraViewport, CameraViewState } from '../engine/cameraViewport';
import type { SceneCompositor } from '../engine/sceneCompositor';
import type { RunDirector } from '../sim/runDirector';
import type { SandboxSimulation } from '../sim/sandboxSim';
import type { RunPlaybackState } from '../types/backend';
import type {
  CameraPreset,
  DuckCommand,
  FloorStyle,
  ScenarioPreset,
  SceneSnapshot,
  StudioMode,
} from '../types/studio';
import type { InspectorTab } from '../ui/hud';
import type { ModalKind } from '../ui/modals';
import type { RunPanelTab } from '../ui/runPanel';

export interface DuckStudioDebugApi {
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

export interface DebugApiDeps {
  isReady: () => boolean;
  isBackendOnline: () => boolean;
  getMode: () => StudioMode;
  switchMode: (mode: StudioMode, targetRunId?: string) => Promise<void>;
  director: RunDirector;
  sim: SandboxSimulation;
  camera: CameraViewport;
  audio: StudioAudio;
  getCompositor: () => SceneCompositor | null;
  openRunPanel: (open: boolean, tab?: RunPanelTab) => void;
  openModal: (kind: Exclude<ModalKind, null>) => Promise<void>;
  closeModal: () => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setCamera: (preset: CameraPreset, playSfx: boolean) => void;
  setFloorStyle: (style: FloorStyle, playSfx: boolean) => void;
  setNavHintDismissed: () => void;
  setHudMuted: (muted: boolean) => void;
  selectDuck: (duckId: string | null) => void;
  setSimSpeed: (speed: number) => void;
  getDuckWorldBufPos: (duckId: string) => { sx: number; sy: number } | null;
  syncNow: (snap?: SceneSnapshot) => void;
  refreshHover: () => void;
}

export function installDebugApi(deps: DebugApiDeps): void {
  const { director, sim, camera, audio } = deps;

  window.__duckStudio = {
    isReady: deps.isReady,
    isBackendOnline: deps.isBackendOnline,
    getMode: deps.getMode,
    setMode: (mode) => deps.switchMode(mode),
    loadRun: (runId) => deps.switchMode('runs', runId),
    seekRun: (seconds) => director.seekToSeconds(seconds),
    stepRunEvent: (delta) => director.stepEvent(delta),
    openRunPanel: (tab) => deps.openRunPanel(true, tab),
    closeRunPanel: () => deps.openRunPanel(false),
    openModal: deps.openModal,
    closeModal: deps.closeModal,
    setInspectorTab: (tab) => {
      deps.setInspectorTab(tab);
      deps.syncNow();
    },
    getRunPlaybackState: () => director.getPlaybackState(),
    getSnapshot: () => sim.getSnapshot(),
    getCamera: () => deps.getCompositor()?.getCameraPreset() ?? 'se',
    getCameraView: () => camera.getState(),
    setScenario: (preset) => {
      sim.setScenario(preset);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      deps.syncNow(snap);
    },
    setCamera: (preset) => deps.setCamera(preset, false),
    setFloorStyle: (style) => deps.setFloorStyle(style, false),
    setZoomAndPan: (centerX, centerY, zoom) => {
      camera.setFollowingDuckId(null);
      camera.setViewImmediate(centerX, centerY, zoom);
      deps.setNavHintDismissed();
      deps.syncNow();
    },
    focusDuck: (duckId, zoom = 2.6) => {
      const pos = deps.getDuckWorldBufPos(duckId);
      if (!pos) return;
      const offset =
        sim.getSnapshot().selectedDuckId !== null && window.innerWidth >= 900 ? 140 : 0;
      camera.setViewImmediate(pos.sx + offset / zoom, pos.sy, zoom);
      deps.setNavHintDismissed();
      deps.syncNow();
    },
    resetView: () => {
      camera.resetView(true);
      deps.syncNow();
    },
    setFollowDuck: (duckId) => {
      camera.setFollowingDuckId(duckId);
      if (duckId) {
        const pos = deps.getDuckWorldBufPos(duckId);
        if (pos) {
          camera.updateFollowTarget(pos.sx, pos.sy, sim.getSnapshot().selectedDuckId !== null);
        }
      }
      deps.syncNow();
    },
    selectDuck: (duckId) => {
      deps.selectDuck(duckId);
    },
    commandDuck: (duckId, cmd) => {
      sim.commandDuck(duckId, cmd);
      const snap = sim.getSnapshot();
      audio.syncSilentSnapshot(snap);
      deps.syncNow(snap);
    },
    setPaused: (paused) => {
      if (deps.getMode() === 'runs' && director.isActive()) {
        director.setPaused(paused);
      } else {
        sim.setPaused(paused);
      }
      deps.syncNow();
    },
    setSpeed: (speed) => {
      if (deps.getMode() === 'runs' && director.isActive()) {
        director.setSpeed(speed);
      } else {
        deps.setSimSpeed(speed);
      }
      deps.syncNow();
    },
    isMuted: () => audio.isMuted(),
    setMuted: (muted) => {
      audio.setMuted(muted, true);
      deps.setHudMuted(audio.isMuted());
    },
    isAudioUnlocked: () => audio.isUnlocked(),
    advanceSimSeconds: (seconds) => {
      const wasPaused = sim.getSnapshot().paused;
      if (wasPaused) sim.setPaused(false);
      const step = 0.04;
      let rem = Math.max(0, seconds);
      while (rem > 0) {
        const dt = Math.min(step, rem);
        if (deps.getMode() === 'runs') {
          director.tick(dt);
        }
        sim.update(dt);
        const followId = camera.getFollowingDuckId();
        if (followId) {
          const pos = deps.getDuckWorldBufPos(followId);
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
      deps.syncNow(snap);
      deps.refreshHover();
    },
    getDuckClientPos: (duckId) => {
      const compositor = deps.getCompositor();
      if (!compositor) return null;
      const duck = sim.getSnapshot().ducks.find((d) => d.id === duckId);
      if (!duck) return null;
      return compositor.worldToClient(duck.wx, duck.wy, duck.wz + 26);
    },
  };
}
