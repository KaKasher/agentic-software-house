import { DYNAMIC_PROP_ANCHORS, TILE_VOX } from '../data/floorplan';
import type {
  BubbleKind,
  CoffeeState,
  DuckAction,
  DuckCommand,
  DuckEntity,
  FloorStyle,
  KanbanState,
  ScenarioPreset,
  SceneSnapshot,
} from '../types/studio';
import { getDuckVoice } from './duckVoices';
import { SfxSynth } from './sfxSynth';

const STORAGE_MUTED_KEY = 'duck-studio:sfx-muted';

// UI interaction cooldowns & suppression windows (wall-clock ms)
const WHEEL_ZOOM_COOLDOWN_MS = 130;
const HOVER_TICK_COOLDOWN_MS = 120;
const INSPECTOR_SPIN_COOLDOWN_MS = 45;
const SCENARIO_SUPPRESS_MS = 450;
const COMMAND_DUCK_SUPPRESS_MS = 300;

// Autonomous world SFX base cooldowns (wall-clock ms, scaled up gently at >1x sim speed)
const SPLASH_COOLDOWN_MS = 180;
const COFFEE_BREW_COOLDOWN_MS = 2000;
const CONFETTI_COOLDOWN_MS = 1000;
const JUMP_COOLDOWN_MS = 220;
const WAVE_COOLDOWN_MS = 550;
const TALK_GLOBAL_COOLDOWN_MS = 900;
const TALK_PER_DUCK_COOLDOWN_MS = 2200;
const KEY_CLACK_COOLDOWN_MS = 1200;
const SLEEP_COOLDOWN_MS = 1500;
const BUBBLE_GLOBAL_COOLDOWN_MS = 240;
const BUBBLE_PER_DUCK_COOLDOWN_MS = 700;
const WADDLE_TAP_COOLDOWN_MS = 240;

// Ambient periodic cue intervals (sim seconds)
const CODE_AMBIENT_MIN_SEC = 2.6;
const CODE_AMBIENT_MAX_SEC = 4.5;
const COFFEE_AMBIENT_FOLLOWUP_SEC = 3.8;
const COFFEE_AMBIENT_REPEAT_MIN_SEC = 4.2;
const COFFEE_AMBIENT_REPEAT_MAX_SEC = 5.6;

// Spatialization & attention-weighting constants
const DUCK_SOUND_Z_OFFSET = 24;
const OFFSCREEN_CULL_ZOOM_RATIO = 1.35;
const FOCUSED_GAIN = 0.82;
const FOCUSED_OFFSCREEN_GAIN = 0.56;
const BACKGROUND_GAIN_BASE = 0.34;
const BACKGROUND_GAIN_ZOOMED = 0.52;
const BACKGROUND_OFFSCREEN_GAIN = 0.14;
const CLOSE_ZOOM_CODE_AMBIENT_RATIO = 1.55;
const MAX_BG_EVENTS_PER_FRAME = 2;
const REF_CHIRP_PITCH_HZ = 587;

export interface SpatialSample {
  /** Stereo pan from -1 (left) to +1 (right) */
  pan: number;
  /** Whether the world point is near/inside the visible viewport */
  visible: boolean;
  /** Current camera zoom ratio relative to fit zoom (>= 1 means zoomed in) */
  zoomRatio: number;
}

export type WorldSpatialProjector = (wx: number, wy: number, wz: number) => SpatialSample | null;

interface PrevDuckState {
  action: DuckAction;
  inWater: boolean;
  bubbleKind: BubbleKind;
  bubbleText: string | undefined;
  animStep: number;
  goal: DuckCommand;
}

interface PrevPropsState {
  coffee: CoffeeState;
  confettiActive: boolean;
  kanban: KanbanState;
}

interface SpatialMix {
  audible: boolean;
  gain: number;
  pan: number;
  zoomRatio: number;
  visible: boolean;
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function readStoredMuted(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return false;
    }
    return window.localStorage.getItem(STORAGE_MUTED_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeStoredMuted(muted: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(STORAGE_MUTED_KEY, muted ? 'true' : 'false');
  } catch {
    // Ignore storage privacy-mode or quota errors
  }
}

function cooldownScaleForSpeed(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 1) {
    return 1;
  }
  return Math.min(1.65, 1 + (speed - 1) * 0.32);
}

function computeAnimStep(animTime: number): number {
  return Math.floor(animTime / 4);
}

/**
 * Converts a duck voice's melodic `chirpPitch` (in Hz, e.g. 415–740 Hz, or an
 * already-normalized ratio near 1.0) into a gentle `pitchScale` multiplier.
 */
function voicePitchScale(chirpPitch: number, spread = 1): number {
  const rawRatio = chirpPitch > 20 ? chirpPitch / REF_CHIRP_PITCH_HZ : chirpPitch;
  return clamp(1 + (rawRatio - 1) * spread, 0.72, 1.38);
}

/**
 * High-level studio audio controller combining crisp UI feedback with
 * attention-weighted, spatially panned autonomous world SFX.
 */
export class StudioAudio {
  private readonly synth: SfxSynth;
  private muted: boolean;
  private disposed = false;
  private tabHidden: boolean;
  private needsSilentResync = false;
  private readonly handleVisibilityChange: () => void;

  // Baseline snapshot tracking for diff-driven autonomous SFX
  private hasSnapshotBaseline = false;
  private lastSnapTimeSec = 0;
  private readonly prevDuckStates = new Map<string, PrevDuckState>();
  private prevProps: PrevPropsState = {
    coffee: 'idle',
    confettiActive: false,
    kanban: 'sprint_active',
  };

  // UI throttling & hover deduplication
  private lastWheelZoomMs = -Infinity;
  private lastHoverTickMs = -Infinity;
  private lastHoveredDuckId: string | null = null;
  private lastSpinTickMs = -Infinity;

  // Suppression windows to keep deliberate cues crisp
  private scenarioSuppressUntilMs = -Infinity;
  private readonly duckSuppressUntilMs = new Map<string, number>();

  // Autonomous SFX global & per-duck cooldown timestamps (wall-clock ms)
  private lastSplashMs = -Infinity;
  private lastCoffeeBrewMs = -Infinity;
  private lastConfettiMs = -Infinity;
  private lastJumpMs = -Infinity;
  private lastWaveMs = -Infinity;
  private lastTalkMs = -Infinity;
  private lastKeyClackMs = -Infinity;
  private lastSleepMs = -Infinity;
  private lastBubblePopMs = -Infinity;
  private lastWaddleTapMs = -Infinity;
  private readonly lastDuckTalkMs = new Map<string, number>();
  private readonly lastDuckBubbleMs = new Map<string, number>();

  // Ambient periodic cue schedules (sim timeSec)
  private readonly nextCodeClackSec = new Map<string, number>();
  private nextCoffeeAmbientSec = Infinity;

  constructor() {
    this.synth = new SfxSynth();
    this.muted = readStoredMuted();
    this.synth.setMuted(this.muted);
    this.tabHidden = typeof document !== 'undefined' ? document.hidden : false;

    this.handleVisibilityChange = () => {
      this.tabHidden = typeof document !== 'undefined' ? document.hidden : false;
      if (!this.tabHidden) {
        this.needsSilentResync = true;
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  unlock(): void {
    if (this.disposed) return;
    this.synth.unlock();
  }

  isUnlocked(): boolean {
    if (this.disposed) return false;
    return this.synth.isUnlocked();
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean, silent = false): void {
    if (this.disposed) return;
    this.muted = muted;
    this.synth.setMuted(muted);
    writeStoredMuted(muted);

    if (!muted && !silent) {
      this.synth.unlock();
      this.synth.playButtonPop(1.12, 0.7);
    }
  }

  toggleMuted(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  // ==================== Crisp UI Triggers ====================

  playScenario(preset: ScenarioPreset): void {
    if (this.disposed) return;
    this.scenarioSuppressUntilMs = nowMs() + SCENARIO_SUPPRESS_MS;
    this.unlock();
    if (this.muted) return;
    this.synth.playScenarioSting(preset);
  }

  playCameraSnap(): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    this.synth.playCameraSnap();
  }

  playFloorStyle(style: FloorStyle): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    this.synth.playFloorKnock(style);
  }

  playZoom(dir: 1 | -1 | 0, fromWheel = false): void {
    if (this.disposed) return;
    if (fromWheel) {
      if (this.muted || !this.synth.isUnlocked()) return;
      const now = nowMs();
      if (now - this.lastWheelZoomMs < WHEEL_ZOOM_COOLDOWN_MS) return;
      this.lastWheelZoomMs = now;
      this.synth.playZoomPip(dir, 0.38);
      return;
    }

    this.unlock();
    if (this.muted) return;
    this.synth.playZoomPip(dir, 0.72);
  }

  playPauseToggle(paused: boolean): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    this.synth.playPauseToggle(paused);
  }

  playSpeedCycle(speed: number): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    this.synth.playSpeedPip(speed);
  }

  playSelectDuck(duckId: string | null, wasOpen: boolean): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;

    if (duckId !== null) {
      this.synth.playDuckQuack(getDuckVoice(duckId), 'greet', 0.85);
      if (!wasOpen) {
        this.synth.playCardOpen();
      }
    } else if (wasOpen) {
      this.synth.playCardClose();
    }
  }

  playFollowToggle(following: boolean): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    this.synth.playFollowPin(following);
  }

  playCommandDuck(duckId: string, cmd: DuckCommand): void {
    if (this.disposed) return;
    this.duckSuppressUntilMs.set(duckId, nowMs() + COMMAND_DUCK_SUPPRESS_MS);
    this.unlock();
    if (this.muted) return;
    this.synth.playCommandCue(cmd, getDuckVoice(duckId));
  }

  playHoverDuck(duckId: string): void {
    if (this.disposed) return;
    if (!duckId) {
      this.lastHoveredDuckId = null;
      return;
    }
    if (duckId === this.lastHoveredDuckId) return;
    this.lastHoveredDuckId = duckId;

    if (this.muted || !this.synth.isUnlocked()) return;
    const now = nowMs();
    if (now - this.lastHoverTickMs < HOVER_TICK_COOLDOWN_MS) return;
    this.lastHoverTickMs = now;

    const voice = getDuckVoice(duckId);
    const pitchScale = voicePitchScale(voice.chirpPitch, 0.55);
    this.synth.playSoftTick(pitchScale, 0.28);
  }

  playInspectorSpinTick(): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    const now = nowMs();
    if (now - this.lastSpinTickMs < INSPECTOR_SPIN_COOLDOWN_MS) return;
    this.lastSpinTickMs = now;
    this.synth.playSoftTick(1.08, 0.34);
  }

  playInspectorReset(): void {
    if (this.disposed) return;
    this.unlock();
    if (this.muted) return;
    this.synth.playZoomPip(0, 0.5);
  }

  // ==================== Autonomous World Observation ====================

  syncSilentSnapshot(snap: SceneSnapshot): void {
    if (this.disposed) return;
    this.captureSnapshotState(snap);
    this.nextCodeClackSec.clear();
    this.nextCoffeeAmbientSec =
      snap.props.coffee === 'brewing'
        ? snap.timeSec + COFFEE_AMBIENT_FOLLOWUP_SEC * cooldownScaleForSpeed(snap.speed)
        : Infinity;
    this.hasSnapshotBaseline = true;
    this.needsSilentResync = false;
    if (snap.hoveredDuckId === null) {
      this.lastHoveredDuckId = null;
    }
  }

  observeSnapshot(snap: SceneSnapshot, projectWorld?: WorldSpatialProjector): void {
    if (this.disposed) return;

    if (snap.hoveredDuckId === null) {
      this.lastHoveredDuckId = null;
    }

    const isHidden =
      this.tabHidden || (typeof document !== 'undefined' && document.hidden);

    // Keep baseline synced without firing audio when locked, muted, paused, hidden, or resyncing
    if (
      !this.hasSnapshotBaseline ||
      this.needsSilentResync ||
      isHidden ||
      snap.paused ||
      this.muted ||
      !this.synth.isUnlocked()
    ) {
      this.syncSilentSnapshot(snap);
      return;
    }

    // If simulation time moved backward or skipped far ahead unexpectedly, re-arm ambient timers cleanly
    const simDelta = snap.timeSec - this.lastSnapTimeSec;
    if (simDelta < -0.001 || simDelta > 5) {
      this.syncSilentSnapshot(snap);
      return;
    }

    const now = nowMs();
    const cdScale = cooldownScaleForSpeed(snap.speed);
    const inScenarioSuppress = now < this.scenarioSuppressUntilMs;

    // 1. Office prop transitions & ambient espresso brew
    this.observeProps(snap, projectWorld, now, cdScale, inScenarioSuppress);

    // 2. Per-duck transitions & ambient cues (evaluate focused duck first so it gets mix priority)
    let bgEventsThisFrame = 0;
    const selectedId = snap.selectedDuckId;

    if (selectedId !== null) {
      const focusedDuck = snap.ducks.find((d) => d.id === selectedId);
      if (focusedDuck) {
        this.observeDuck(
          focusedDuck,
          true,
          snap,
          projectWorld,
          now,
          cdScale,
          inScenarioSuppress,
          true
        );
      }
    }

    for (const duck of snap.ducks) {
      if (duck.id === selectedId) continue;
      const allowSecondaryBg = bgEventsThisFrame < MAX_BG_EVENTS_PER_FRAME;
      const emittedSecondary = this.observeDuck(
        duck,
        false,
        snap,
        projectWorld,
        now,
        cdScale,
        inScenarioSuppress,
        allowSecondaryBg
      );
      if (emittedSecondary) {
        bgEventsThisFrame += 1;
      }
    }

    this.captureSnapshotState(snap);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    this.prevDuckStates.clear();
    this.duckSuppressUntilMs.clear();
    this.lastDuckTalkMs.clear();
    this.lastDuckBubbleMs.clear();
    this.nextCodeClackSec.clear();
    this.synth.dispose();
  }

  // ==================== Internal Helpers ====================

  private captureSnapshotState(snap: SceneSnapshot): void {
    this.lastSnapTimeSec = snap.timeSec;
    this.prevProps = {
      coffee: snap.props.coffee,
      confettiActive: snap.props.confettiActive,
      kanban: snap.props.kanban,
    };

    const seenIds = new Set<string>();
    for (const duck of snap.ducks) {
      seenIds.add(duck.id);
      this.prevDuckStates.set(duck.id, {
        action: duck.action,
        inWater: duck.inWater,
        bubbleKind: duck.bubble.kind,
        bubbleText: duck.bubble.text,
        animStep: computeAnimStep(duck.animTime),
        goal: duck.goal,
      });
    }

    // Prune any removed duck IDs
    for (const id of this.prevDuckStates.keys()) {
      if (!seenIds.has(id)) {
        this.prevDuckStates.delete(id);
        this.nextCodeClackSec.delete(id);
        this.duckSuppressUntilMs.delete(id);
      }
    }
  }

  private sampleSpatial(
    wx: number,
    wy: number,
    wz: number,
    isFocused: boolean,
    projectWorld?: WorldSpatialProjector
  ): SpatialMix {
    if (!projectWorld) {
      return {
        audible: true,
        gain: isFocused ? FOCUSED_GAIN : BACKGROUND_GAIN_BASE,
        pan: 0,
        zoomRatio: 1,
        visible: true,
      };
    }

    const sample = projectWorld(wx, wy, wz);
    if (!sample) {
      return {
        audible: true,
        gain: isFocused ? FOCUSED_GAIN : BACKGROUND_GAIN_BASE,
        pan: 0,
        zoomRatio: 1,
        visible: true,
      };
    }

    const pan = clamp(sample.pan, -1, 1);
    const zoomRatio = Number.isFinite(sample.zoomRatio)
      ? Math.max(0.25, sample.zoomRatio)
      : 1;

    if (!sample.visible && !isFocused) {
      if (zoomRatio > OFFSCREEN_CULL_ZOOM_RATIO) {
        return {
          audible: false,
          gain: 0,
          pan,
          zoomRatio,
          visible: false,
        };
      }
      return {
        audible: true,
        gain: BACKGROUND_OFFSCREEN_GAIN,
        pan,
        zoomRatio,
        visible: false,
      };
    }

    if (isFocused) {
      return {
        audible: true,
        gain: sample.visible ? FOCUSED_GAIN : FOCUSED_OFFSCREEN_GAIN,
        pan,
        zoomRatio,
        visible: sample.visible,
      };
    }

    // Visible background duck: gently boost from 0.34 up to 0.52 when zoomed in closely
    const zoomT = clamp((zoomRatio - 1) / 1.6, 0, 1);
    const gain = BACKGROUND_GAIN_BASE + zoomT * (BACKGROUND_GAIN_ZOOMED - BACKGROUND_GAIN_BASE);
    return {
      audible: true,
      gain,
      pan,
      zoomRatio,
      visible: true,
    };
  }

  private sampleCoffeeBarSpatial(
    snap: SceneSnapshot,
    projectWorld?: WorldSpatialProjector
  ): SpatialMix {
    const anchor = DYNAMIC_PROP_ANCHORS.coffee;
    let closestCoffeeDuck: DuckEntity | null = null;
    let closestDist = TILE_VOX * 2.4;

    for (const duck of snap.ducks) {
      if (duck.goal !== 'coffee') continue;
      const dist = Math.hypot(duck.wx - anchor.wx, duck.wy - anchor.wy);
      if (dist < closestDist) {
        closestDist = dist;
        closestCoffeeDuck = duck;
      }
    }

    const isFocused = Boolean(
      closestCoffeeDuck && closestCoffeeDuck.id === snap.selectedDuckId
    );
    const wx = closestCoffeeDuck ? closestCoffeeDuck.wx : anchor.wx;
    const wy = closestCoffeeDuck ? closestCoffeeDuck.wy : anchor.wy;
    const wz = (closestCoffeeDuck ? closestCoffeeDuck.wz : anchor.wz) + DUCK_SOUND_Z_OFFSET;

    return this.sampleSpatial(wx, wy, wz, isFocused, projectWorld);
  }

  private observeProps(
    snap: SceneSnapshot,
    projectWorld: WorldSpatialProjector | undefined,
    now: number,
    cdScale: number,
    inScenarioSuppress: boolean
  ): void {
    const currProps = snap.props;

    // Espresso bar brew onset & gentle follow-up bubble
    if (currProps.coffee === 'brewing') {
      if (this.prevProps.coffee !== 'brewing') {
        this.nextCoffeeAmbientSec = snap.timeSec + COFFEE_AMBIENT_FOLLOWUP_SEC * cdScale;
        if (!inScenarioSuppress && now - this.lastCoffeeBrewMs >= COFFEE_BREW_COOLDOWN_MS * cdScale) {
          const mix = this.sampleCoffeeBarSpatial(snap, projectWorld);
          if (mix.audible) {
            this.lastCoffeeBrewMs = now;
            this.synth.playEspressoBrew(clamp(mix.gain, 0.22, 0.85), mix.pan);
          }
        }
      } else if (
        !inScenarioSuppress &&
        snap.timeSec >= this.nextCoffeeAmbientSec &&
        now - this.lastCoffeeBrewMs >= COFFEE_BREW_COOLDOWN_MS * cdScale
      ) {
        this.nextCoffeeAmbientSec =
          snap.timeSec +
          randRange(COFFEE_AMBIENT_REPEAT_MIN_SEC, COFFEE_AMBIENT_REPEAT_MAX_SEC) * cdScale;
        const mix = this.sampleCoffeeBarSpatial(snap, projectWorld);
        if (mix.audible) {
          this.lastCoffeeBrewMs = now;
          this.synth.playEspressoBrew(clamp(mix.gain * 0.72, 0.16, 0.62), mix.pan);
        }
      }
    } else {
      this.nextCoffeeAmbientSec = Infinity;
    }

    // Confetti onset (skipped during scenario-sting suppression window)
    if (
      !this.prevProps.confettiActive &&
      currProps.confettiActive &&
      !inScenarioSuppress &&
      now - this.lastConfettiMs >= CONFETTI_COOLDOWN_MS
    ) {
      this.lastConfettiMs = now;
      this.synth.playConfettiBurst(0.75);
    }

    // Kanban board state change (outside scenario switch suppression, e.g. future live updates)
    if (this.prevProps.kanban !== currProps.kanban && !inScenarioSuppress) {
      const kb = DYNAMIC_PROP_ANCHORS.kanban;
      const mix = this.sampleSpatial(
        kb.wx,
        kb.wy,
        kb.wz + DUCK_SOUND_Z_OFFSET,
        false,
        projectWorld
      );
      if (mix.audible) {
        this.synth.playSoftTick(1.04, clamp(mix.gain * 0.75, 0.18, 0.45), mix.pan);
      }
    }
  }

  /**
   * Observes transitions and ambient micro-cues for one duck.
   * Returns true if a secondary (non-splash) background sound was emitted.
   */
  private observeDuck(
    duck: DuckEntity,
    isFocused: boolean,
    snap: SceneSnapshot,
    projectWorld: WorldSpatialProjector | undefined,
    now: number,
    cdScale: number,
    inScenarioSuppress: boolean,
    allowSecondaryBg: boolean
  ): boolean {
    const prev = this.prevDuckStates.get(duck.id);
    if (!prev) {
      return false;
    }

    const mix = this.sampleSpatial(
      duck.wx,
      duck.wy,
      duck.wz + DUCK_SOUND_Z_OFFSET,
      isFocused,
      projectWorld
    );
    const duckSuppressed = now < (this.duckSuppressUntilMs.get(duck.id) ?? -Infinity);
    const voice = getDuckVoice(duck.id);

    // 1. Pond water entry / exit splash (high priority, always lively when walking the dock)
    if (prev.inWater !== duck.inWater && !inScenarioSuppress) {
      if (mix.audible && now - this.lastSplashMs >= SPLASH_COOLDOWN_MS * cdScale) {
        this.lastSplashMs = now;
        this.synth.playSplash(duck.inWater, clamp(mix.gain * 1.05, 0.2, 0.92), mix.pan);
      }
    }

    // Clear or re-arm coding ambient schedule when goal/action changes
    if (duck.action !== 'code') {
      this.nextCodeClackSec.delete(duck.id);
    } else if (prev.goal !== duck.goal || !this.nextCodeClackSec.has(duck.id)) {
      this.nextCodeClackSec.set(
        duck.id,
        snap.timeSec + randRange(CODE_AMBIENT_MIN_SEC, CODE_AMBIENT_MAX_SEC) * cdScale
      );
    }

    let emittedSecondary = false;
    let actionCueFired = false;
    const actionChanged = prev.action !== duck.action;

    // 2. Action transitions
    if (actionChanged && !inScenarioSuppress && !duckSuppressed && mix.audible && allowSecondaryBg) {
      switch (duck.action) {
        case 'jump': {
          if (now - this.lastJumpMs >= JUMP_COOLDOWN_MS * cdScale) {
            this.lastJumpMs = now;
            this.synth.playJumpBoing(
              voicePitchScale(voice.chirpPitch, 0.8),
              mix.gain,
              mix.pan
            );
            actionCueFired = true;
            emittedSecondary = true;
          }
          break;
        }

        case 'wave': {
          if (now - this.lastWaveMs >= WAVE_COOLDOWN_MS * cdScale) {
            this.lastWaveMs = now;
            this.synth.playDuckQuack(voice, 'wave', mix.gain, mix.pan);
            actionCueFired = true;
            emittedSecondary = true;
          }
          break;
        }

        case 'talk': {
          const lastDuckTalk = this.lastDuckTalkMs.get(duck.id) ?? -Infinity;
          if (
            now - this.lastTalkMs >= TALK_GLOBAL_COOLDOWN_MS * cdScale &&
            now - lastDuckTalk >= TALK_PER_DUCK_COOLDOWN_MS * cdScale
          ) {
            this.lastTalkMs = now;
            this.lastDuckTalkMs.set(duck.id, now);
            const style = duck.bubble.kind === 'angry' ? 'angry' : 'chat';
            this.synth.playDuckQuack(voice, style, mix.gain, mix.pan);
            actionCueFired = true;
            emittedSecondary = true;
          }
          break;
        }

        case 'code': {
          if (now - this.lastKeyClackMs >= KEY_CLACK_COOLDOWN_MS * cdScale) {
            this.lastKeyClackMs = now;
            this.synth.playKeyClackBurst(mix.gain * 0.85, mix.pan);
            this.nextCodeClackSec.set(
              duck.id,
              snap.timeSec + randRange(CODE_AMBIENT_MIN_SEC, CODE_AMBIENT_MAX_SEC) * cdScale
            );
            actionCueFired = true;
            emittedSecondary = true;
          }
          break;
        }

        case 'sleep': {
          if (now - this.lastSleepMs >= SLEEP_COOLDOWN_MS * cdScale) {
            this.lastSleepMs = now;
            this.synth.playBubblePop('sleep', mix.gain * 0.9, mix.pan);
            actionCueFired = true;
            emittedSecondary = true;
          }
          break;
        }

        case 'idle':
        case 'walk':
        case 'swim':
        case 'think':
          break;
      }
    }

    // 3. Duck bubble onset / change (skip same-frame collision with action cue or redundant sleep/angry pop)
    const currKind = duck.bubble.kind;
    const bubbleChanged =
      currKind !== 'none' &&
      (currKind !== prev.bubbleKind ||
        (duck.bubble.text !== undefined && duck.bubble.text !== prev.bubbleText));
    const redundantSleepOnTransition = actionChanged && duck.action === 'sleep' && currKind === 'sleep';
    const redundantAngryOnTransition = actionChanged && duck.action === 'talk' && currKind === 'angry';

    if (
      bubbleChanged &&
      !actionCueFired &&
      !redundantSleepOnTransition &&
      !redundantAngryOnTransition &&
      !inScenarioSuppress &&
      !duckSuppressed &&
      mix.audible &&
      allowSecondaryBg
    ) {
      const lastDuckBubble = this.lastDuckBubbleMs.get(duck.id) ?? -Infinity;
      if (
        now - this.lastBubblePopMs >= BUBBLE_GLOBAL_COOLDOWN_MS * cdScale &&
        now - lastDuckBubble >= BUBBLE_PER_DUCK_COOLDOWN_MS * cdScale
      ) {
        this.lastBubblePopMs = now;
        this.lastDuckBubbleMs.set(duck.id, now);
        this.synth.playBubblePop(currKind, mix.gain * 0.9, mix.pan);
        emittedSecondary = true;
      }
    }

    // 4. Periodic ambient micro-cue: subtle coding key clacks when selected or zoomed in closely
    if (
      duck.action === 'code' &&
      !actionChanged &&
      !inScenarioSuppress &&
      !duckSuppressed &&
      allowSecondaryBg
    ) {
      const dueSec = this.nextCodeClackSec.get(duck.id) ?? Infinity;
      if (snap.timeSec >= dueSec) {
        this.nextCodeClackSec.set(
          duck.id,
          snap.timeSec + randRange(CODE_AMBIENT_MIN_SEC, CODE_AMBIENT_MAX_SEC) * cdScale
        );
        if (
          mix.audible &&
          (isFocused || mix.zoomRatio >= CLOSE_ZOOM_CODE_AMBIENT_RATIO) &&
          now - this.lastKeyClackMs >= KEY_CLACK_COOLDOWN_MS * cdScale
        ) {
          this.lastKeyClackMs = now;
          this.synth.playKeyClackBurst(mix.gain * 0.62, mix.pan);
          emittedSecondary = true;
        }
      }
    }

    // 5. Periodic ambient micro-cue: gentle rhythmic waddle/paddle tap for the selected duck
    if (
      isFocused &&
      (duck.action === 'walk' || duck.action === 'swim') &&
      !inScenarioSuppress &&
      mix.audible
    ) {
      const currAnimStep = computeAnimStep(duck.animTime);
      if (
        currAnimStep !== prev.animStep &&
        now - this.lastWaddleTapMs >= WADDLE_TAP_COOLDOWN_MS * cdScale
      ) {
        this.lastWaddleTapMs = now;
        const baseGain = duck.action === 'swim' && duck.path.length === 0 ? 0.16 : 0.22;
        const waddleGain = mix.visible ? baseGain : baseGain * 0.65;
        this.synth.playWaddleTap(duck.inWater, waddleGain, mix.pan);
      }
    }

    return emittedSecondary;
  }
}
