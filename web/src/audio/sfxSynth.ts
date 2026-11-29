/**
 * Cozy procedural Web Audio synthesizer for Duck Software House.
 *
 * Zero-dependency Web Audio API engine tailored for a warm, tactile,
 * toybox-diorama soundscape (Animal Crossing / Nintendo / Tamagotchi feel):
 * - Warm sine & triangle oscillators with curved pitch envelopes
 * - Bandpass formant-swept stylized duck quacks (never raw harsh buzzes)
 * - Shared white-noise buffer for filtered splashes, steam, confetti, and keycaps
 * - Master chain: masterGain -> warmthLowpass (~8200Hz) -> DynamicsCompressor -> destination
 * - Polyphony guard (MAX_ACTIVE_VOICES = 10) + guaranteed node disconnect cleanup
 */

import type { BubbleKind, DuckCommand, FloorStyle, ScenarioPreset } from '../types/studio';
import type { DuckVoiceProfile } from './duckVoices';

export type QuackStyle = 'greet' | 'ack' | 'chat' | 'angry' | 'wave';

const MAX_ACTIVE_VOICES = 10;
const MASTER_GAIN = 0.72;
const WARMTH_LOWPASS_HZ = 8200;
const MUTE_RAMP_SEC = 0.015;
const NOISE_BUFFER_SEC = 1.0;
const UNLOCK_GRACE_MS = 120;
const EPS = 0.0001;

type AudioContextConstructor = typeof AudioContext;

interface VoiceSession {
  readonly ctx: AudioContext;
  readonly out: AudioNode;
  trackNode: <T extends AudioNode>(node: T) => T;
  trackSource: <T extends AudioScheduledSourceNode>(source: T) => T;
  createPanNode: (pan: number) => AudioNode;
  finalize: (endTime: number) => void;
}

interface ToneOptions {
  type: OscillatorType;
  startTime: number;
  duration: number;
  startFreq: number;
  midFreq?: number;
  midRatio?: number;
  endFreq?: number;
  freqRampRatio?: number;
  gain: number;
  attack?: number;
  holdRatio?: number;
  lowpassFreq?: number;
  vibratoHz?: number;
  vibratoDepthHz?: number;
  dest?: AudioNode;
}

interface NoiseOptions {
  startTime: number;
  duration: number;
  gain: number;
  attack?: number;
  peakRatio?: number;
  filterType?: BiquadFilterType;
  freqStart: number;
  freqPeak?: number;
  freqEnd?: number;
  q?: number;
  dest?: AudioNode;
}

interface QuackSyllableOptions {
  startTime: number;
  duration: number;
  pitchMul: number;
  formantScale: number;
  qScale: number;
  gain: number;
  tailRise?: boolean;
  angryBite?: boolean;
}

function getAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof globalThis === 'undefined') return null;
  const host = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return host.AudioContext ?? host.webkitAudioContext ?? null;
}

function clamp(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampFreq(ctx: AudioContext, freq: number): number {
  const maxFreq = Math.min(18000, ctx.sampleRate * 0.45);
  return clamp(freq, 24, maxFreq);
}

function jitter(amount = 0.04): number {
  return 1 + (Math.random() * 2 - 1) * amount;
}

export class SfxSynth {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private warmthLowpass: BiquadFilterNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private muted = false;
  private disposed = false;
  private activeVoices = 0;
  private lastUnlockAttemptMs = 0;
  private cleanupTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor() {
    // Lazy-initialized on unlock() to satisfy browser autoplay policies
    // and gracefully no-op in headless/non-audio environments.
  }

  /**
   * Initializes (if needed) and resumes the Web Audio context.
   * Call inside a user gesture (pointerdown / click / keydown).
   */
  unlock(): boolean {
    if (this.disposed) return false;
    if (!this.ensureContext()) return false;
    if (!this.ctx || this.ctx.state === 'closed') return false;

    this.lastUnlockAttemptMs = Date.now();
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Autoplay policy blocked resume outside a valid user gesture.
      });
    }
    return true;
  }

  /** Returns true when AudioContext is initialized and actively running. */
  isUnlocked(): boolean {
    return !this.disposed && this.ctx !== null && this.ctx.state === 'running';
  }

  isMuted(): boolean {
    return this.muted;
  }

  /** Smoothly ramps master gain over ~15ms to avoid any clicks or pops. */
  setMuted(muted: boolean): void {
    const next = Boolean(muted);
    if (this.muted === next) return;
    this.muted = next;

    if (!this.ctx || !this.masterGain || this.ctx.state === 'closed') return;
    const now = this.ctx.currentTime;
    const target = next ? 0 : MASTER_GAIN;
    const gainParam = this.masterGain.gain;

    gainParam.cancelScheduledValues(now);
    gainParam.setValueAtTime(gainParam.value, now);
    gainParam.linearRampToValueAtTime(target, now + MUTE_RAMP_SEC);
  }

  /** Cleanly closes AudioContext, cancels pending timers, and releases nodes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const timer of this.cleanupTimers) {
      globalThis.clearTimeout(timer);
    }
    this.cleanupTimers.clear();
    this.activeVoices = 0;

    try {
      this.masterGain?.disconnect();
    } catch {
      // Ignore disconnect errors on teardown
    }
    try {
      this.warmthLowpass?.disconnect();
    } catch {
      // Ignore disconnect errors on teardown
    }
    try {
      this.compressor?.disconnect();
    } catch {
      // Ignore disconnect errors on teardown
    }

    const ctx = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.warmthLowpass = null;
    this.compressor = null;
    this.noiseBuffer = null;

    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {
        // Ignore close errors in restricted environments
      });
    }
  }

  // ---------------------------------------------------------------------------
  // UI & Studio Controls
  // ---------------------------------------------------------------------------

  /** Snappy upward bubble-pop + soft woody transient for tactile buttons. */
  playButtonPop(pitchScale = 1, gain = 0.42, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = clamp(pitchScale, 0.45, 2.2, 1) * jitter(0.04);
    const g = clamp(gain, 0, 1.4, 0.42);

    // Upward bubble-pop body
    this.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.062,
      startFreq: 265 * p,
      endFreq: 630 * p,
      freqRampRatio: 0.72,
      gain: g * 0.72,
      attack: 0.003,
    });

    // Warm toybox wooden bloom
    this.scheduleTone(voice, {
      type: 'triangle',
      startTime: now,
      duration: 0.042,
      startFreq: 510 * p,
      endFreq: 735 * p,
      freqRampRatio: 0.68,
      gain: g * 0.22,
      attack: 0.0025,
      lowpassFreq: 2600,
    });

    // Soft tactile click transient
    this.scheduleNoise(voice, {
      startTime: now,
      duration: 0.014,
      gain: g * 0.16,
      attack: 0.0015,
      filterType: 'bandpass',
      freqStart: 1950 * p,
      q: 2.3,
    });

    voice.finalize(now + 0.075);
  }

  /** Ultra-delicate wooden tick (~18ms) for duck hover or portrait turntable spin. */
  playSoftTick(pitchScale = 1, gain = 0.22, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = clamp(pitchScale, 0.5, 2.2, 1) * jitter(0.045);
    const g = clamp(gain, 0, 1.2, 0.22);

    this.scheduleTone(voice, {
      type: 'triangle',
      startTime: now,
      duration: 0.02,
      startFreq: 780 * p,
      endFreq: 510 * p,
      freqRampRatio: 0.85,
      gain: g * 0.54,
      attack: 0.0015,
      lowpassFreq: 3200,
    });

    this.scheduleNoise(voice, {
      startTime: now,
      duration: 0.011,
      gain: g * 0.17,
      attack: 0.001,
      filterType: 'bandpass',
      freqStart: 2550 * p,
      q: 3.1,
    });

    voice.finalize(now + 0.032);
  }

  /** Warm upward two-tone paper-pop when opening an inspector or panel card. */
  playCardOpen(): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.03);

    // Subtle paper slide
    this.scheduleNoise(voice, {
      startTime: now,
      duration: 0.055,
      gain: 0.1,
      attack: 0.008,
      peakRatio: 0.35,
      filterType: 'bandpass',
      freqStart: 1200 * p,
      freqPeak: 2350 * p,
      freqEnd: 1700 * p,
      q: 1.6,
    });

    // Tone 1: warm A4 pop
    this.scheduleTone(voice, {
      type: 'triangle',
      startTime: now,
      duration: 0.068,
      startFreq: 345 * p,
      endFreq: 440 * p,
      freqRampRatio: 0.65,
      gain: 0.24,
      attack: 0.004,
      lowpassFreq: 2200,
    });

    // Tone 2: bright C5 -> E5 bloom
    this.scheduleTone(voice, {
      type: 'sine',
      startTime: now + 0.042,
      duration: 0.098,
      startFreq: 523.25 * p,
      endFreq: 659.25 * p,
      freqRampRatio: 0.55,
      gain: 0.28,
      attack: 0.004,
    });

    voice.finalize(now + 0.155);
  }

  /** Soft muted downward thup when closing an inspector or panel card. */
  playCardClose(): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.03);

    // Gentle paper tuck
    this.scheduleNoise(voice, {
      startTime: now,
      duration: 0.042,
      gain: 0.085,
      attack: 0.005,
      filterType: 'bandpass',
      freqStart: 1750 * p,
      freqEnd: 880 * p,
      q: 1.8,
    });

    // Soft downward sine thup
    this.scheduleTone(voice, {
      type: 'sine',
      startTime: now + 0.006,
      duration: 0.076,
      startFreq: 440 * p,
      endFreq: 245 * p,
      freqRampRatio: 0.78,
      gain: 0.26,
      attack: 0.004,
    });

    // Muted warm body
    this.scheduleTone(voice, {
      type: 'triangle',
      startTime: now + 0.006,
      duration: 0.062,
      startFreq: 325 * p,
      endFreq: 190 * p,
      freqRampRatio: 0.75,
      gain: 0.14,
      attack: 0.004,
      lowpassFreq: 1350,
    });

    voice.finalize(now + 0.098);
  }

  /** Brief filtered air whoosh + crisp tactile mechanical shutter click. */
  playCameraSnap(): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.035);

    // Filtered air whoosh
    this.scheduleNoise(voice, {
      startTime: now,
      duration: 0.105,
      gain: 0.15,
      attack: 0.022,
      peakRatio: 0.36,
      filterType: 'bandpass',
      freqStart: 540 * p,
      freqPeak: 1680 * p,
      freqEnd: 780 * p,
      q: 1.4,
    });

    // Mechanical shutter click
    const clickAt = now + 0.038;
    this.scheduleNoise(voice, {
      startTime: clickAt,
      duration: 0.018,
      gain: 0.23,
      attack: 0.0015,
      filterType: 'bandpass',
      freqStart: 2850 * p,
      freqEnd: 1900 * p,
      q: 2.5,
    });

    this.scheduleTone(voice, {
      type: 'sine',
      startTime: clickAt,
      duration: 0.022,
      startFreq: 920 * p,
      endFreq: 470 * p,
      freqRampRatio: 0.82,
      gain: 0.21,
      attack: 0.0015,
    });

    // Tiny secondary detent snap
    this.scheduleTone(voice, {
      type: 'triangle',
      startTime: clickAt + 0.022,
      duration: 0.02,
      startFreq: 640 * p,
      endFreq: 350 * p,
      freqRampRatio: 0.8,
      gain: 0.13,
      attack: 0.0015,
      lowpassFreq: 2400,
    });

    voice.finalize(now + 0.125);
  }

  /** Material-matched studio floor knock when swapping floor textures. */
  playFloorKnock(style: FloorStyle): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.04);

    switch (style) {
      case 'oak_plank': {
        // Warm hollow marimba / wood knock (~195 -> 120Hz)
        this.scheduleTone(voice, {
          type: 'triangle',
          startTime: now,
          duration: 0.095,
          startFreq: 198 * p,
          endFreq: 120 * p,
          freqRampRatio: 0.56,
          gain: 0.42,
          attack: 0.0025,
          lowpassFreq: 1500,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now,
          duration: 0.048,
          startFreq: 540 * p,
          endFreq: 455 * p,
          freqRampRatio: 0.65,
          gain: 0.17,
          attack: 0.002,
        });
        this.scheduleNoise(voice, {
          startTime: now,
          duration: 0.017,
          gain: 0.14,
          attack: 0.0015,
          filterType: 'bandpass',
          freqStart: 1150 * p,
          q: 2.5,
        });
        voice.finalize(now + 0.115);
        return;
      }

      case 'stone_tile': {
        // Crisp bright ceramic clink (~780Hz + 1480Hz)
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now,
          duration: 0.088,
          startFreq: 785 * p,
          endFreq: 775 * p,
          gain: 0.25,
          attack: 0.0018,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now,
          duration: 0.064,
          startFreq: 1485 * p,
          endFreq: 1465 * p,
          gain: 0.18,
          attack: 0.0015,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now,
          duration: 0.032,
          startFreq: 2320 * p,
          gain: 0.065,
          attack: 0.0015,
        });
        this.scheduleNoise(voice, {
          startTime: now,
          duration: 0.013,
          gain: 0.15,
          attack: 0.001,
          filterType: 'bandpass',
          freqStart: 3350 * p,
          q: 3.0,
        });
        voice.finalize(now + 0.105);
        return;
      }

      case 'loft_slate': {
        // Deeper muted slate thump (~145 -> 85Hz) + soft mineral grit
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now,
          duration: 0.108,
          startFreq: 148 * p,
          endFreq: 84 * p,
          freqRampRatio: 0.62,
          gain: 0.44,
          attack: 0.003,
        });
        this.scheduleTone(voice, {
          type: 'triangle',
          startTime: now,
          duration: 0.072,
          startFreq: 238 * p,
          endFreq: 142 * p,
          freqRampRatio: 0.65,
          gain: 0.17,
          attack: 0.003,
          lowpassFreq: 680,
        });
        this.scheduleNoise(voice, {
          startTime: now,
          duration: 0.034,
          gain: 0.16,
          attack: 0.0025,
          filterType: 'bandpass',
          freqStart: 940 * p,
          freqEnd: 620 * p,
          q: 1.35,
        });
        voice.finalize(now + 0.125);
        return;
      }

      default: {
        const exhaustive: never = style;
        voice.finalize(now + 0.02);
        return exhaustive;
      }
    }
  }

  /** Zoom feedback pip: 1 = upbeat in, -1 = gentle out, 0 = crisp double reset pop. */
  playZoomPip(dir: 1 | -1 | 0, gain = 0.3): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.035);
    const g = clamp(gain, 0, 1.2);

    if (dir === 1) {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.065,
        startFreq: 520 * p,
        endFreq: 745 * p,
        freqRampRatio: 0.68,
        gain: g,
        attack: 0.003,
      });
      voice.finalize(now + 0.08);
    } else if (dir === -1) {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.07,
        startFreq: 560 * p,
        endFreq: 385 * p,
        freqRampRatio: 0.72,
        gain: g,
        attack: 0.003,
      });
      voice.finalize(now + 0.085);
    } else {
      // Crisp double reset pop
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.044,
        startFreq: 440 * p,
        endFreq: 523.25 * p,
        freqRampRatio: 0.7,
        gain: g * 0.85,
        attack: 0.0025,
      });
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now + 0.048,
        duration: 0.066,
        startFreq: 523.25 * p,
        endFreq: 659.25 * p,
        freqRampRatio: 0.65,
        gain: g,
        attack: 0.0025,
      });
      voice.finalize(now + 0.13);
    }
  }

  /** Cozy tape-down bloop on pause, bright wake-up boop on resume. */
  playPauseToggle(paused: boolean): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.03);

    if (paused) {
      this.scheduleTone(voice, {
        type: 'triangle',
        startTime: now,
        duration: 0.145,
        startFreq: 520 * p,
        endFreq: 278 * p,
        freqRampRatio: 0.8,
        gain: 0.3,
        attack: 0.006,
        lowpassFreq: 1750,
      });
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.135,
        startFreq: 520 * p,
        endFreq: 278 * p,
        freqRampRatio: 0.8,
        gain: 0.2,
        attack: 0.006,
      });
      voice.finalize(now + 0.165);
    } else {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.125,
        startFreq: 340 * p,
        endFreq: 625 * p,
        freqRampRatio: 0.68,
        gain: 0.32,
        attack: 0.004,
      });
      this.scheduleTone(voice, {
        type: 'triangle',
        startTime: now + 0.015,
        duration: 0.095,
        startFreq: 680 * p,
        endFreq: 930 * p,
        freqRampRatio: 0.65,
        gain: 0.11,
        attack: 0.004,
        lowpassFreq: 2800,
      });
      voice.finalize(now + 0.145);
    }
  }

  /** Speed indicator pip: 0.5x mellow glide, 1x clean pop, 2x zippy high double-pip. */
  playSpeedPip(speed: number): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.035);

    if (speed < 0.75) {
      // 0.5x mellow low glide
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.125,
        startFreq: 375 * p,
        endFreq: 295 * p,
        freqRampRatio: 0.78,
        gain: 0.3,
        attack: 0.006,
      });
      voice.finalize(now + 0.145);
    } else if (speed > 1.4) {
      // 2x zippy high double-pip
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.04,
        startFreq: 620 * p,
        endFreq: 830 * p,
        freqRampRatio: 0.7,
        gain: 0.25,
        attack: 0.0025,
      });
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now + 0.044,
        duration: 0.058,
        startFreq: 785 * p,
        endFreq: 1090 * p,
        freqRampRatio: 0.7,
        gain: 0.28,
        attack: 0.0025,
      });
      voice.finalize(now + 0.12);
    } else {
      // 1x clean neutral pop
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.068,
        startFreq: 430 * p,
        endFreq: 565 * p,
        freqRampRatio: 0.68,
        gain: 0.29,
        attack: 0.003,
      });
      voice.finalize(now + 0.085);
    }
  }

  /** Bright two-note lock-on chime when following a duck, soft unpin blop when releasing. */
  playFollowPin(following: boolean): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.03);

    if (following) {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.072,
        startFreq: 587.33 * p,
        endFreq: 587.33 * p,
        gain: 0.24,
        attack: 0.003,
      });
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now + 0.048,
        duration: 0.125,
        startFreq: 880 * p,
        endFreq: 880 * p,
        gain: 0.28,
        attack: 0.003,
      });
      this.scheduleTone(voice, {
        type: 'triangle',
        startTime: now + 0.048,
        duration: 0.055,
        startFreq: 1760 * p,
        gain: 0.07,
        attack: 0.002,
        lowpassFreq: 4200,
      });
      voice.finalize(now + 0.19);
    } else {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.078,
        startFreq: 545 * p,
        endFreq: 355 * p,
        freqRampRatio: 0.78,
        gain: 0.26,
        attack: 0.004,
      });
      voice.finalize(now + 0.095);
    }
  }

  // ---------------------------------------------------------------------------
  // Scenario Stings
  // ---------------------------------------------------------------------------

  /** Musical studio scenario transition cues. */
  playScenarioSting(preset: ScenarioPreset): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    // Unified gentle jitter keeps intervals musically pure while staying organic.
    const p = jitter(0.02);

    switch (preset) {
      case 'sandbox': {
        // Cozy warm 2-note major 6th marimba chime (C5 - A5)
        this.scheduleMarimbaNote(voice, 523.25 * p, now, 0.22, 0.3);
        this.scheduleMarimbaNote(voice, 880.0 * p, now + 0.095, 0.26, 0.32);
        voice.finalize(now + 0.38);
        return;
      }

      case 'sprint': {
        // Energetic rising triad blip (C5 - E5 - G5 - C6 quick)
        const notes = [523.25, 659.25, 783.99, 1046.5];
        for (let i = 0; i < notes.length; i++) {
          const t = now + i * 0.058;
          const freq = notes[i] * p;
          const isLast = i === notes.length - 1;
          this.scheduleTone(voice, {
            type: 'sine',
            startTime: t,
            duration: isLast ? 0.18 : 0.085,
            startFreq: freq * 0.93,
            endFreq: freq,
            freqRampRatio: 0.22,
            gain: isLast ? 0.3 : 0.24,
            attack: 0.003,
          });
          this.scheduleTone(voice, {
            type: 'triangle',
            startTime: t,
            duration: isLast ? 0.09 : 0.045,
            startFreq: freq * 2,
            gain: 0.075,
            attack: 0.002,
            lowpassFreq: 3800,
          });
        }
        voice.finalize(now + 0.39);
        return;
      }

      case 'rework': {
        // Playful cartoon descending "uh-oh!" minor/tritone wobble (warm, never harsh)
        this.scheduleTone(voice, {
          type: 'triangle',
          startTime: now,
          duration: 0.115,
          startFreq: 493.88 * p, // B4
          endFreq: 466.16 * p, // Bb4
          freqRampRatio: 0.75,
          gain: 0.28,
          attack: 0.006,
          lowpassFreq: 1650,
        });
        this.scheduleTone(voice, {
          type: 'triangle',
          startTime: now + 0.115,
          duration: 0.225,
          startFreq: 369.99 * p, // F#4 (playful tritone drop)
          endFreq: 311.13 * p, // Eb4
          freqRampRatio: 0.85,
          gain: 0.3,
          attack: 0.008,
          lowpassFreq: 1450,
          vibratoHz: 14.5,
          vibratoDepthHz: 14,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.115,
          duration: 0.22,
          startFreq: 369.99 * p,
          endFreq: 311.13 * p,
          freqRampRatio: 0.85,
          gain: 0.18,
          attack: 0.008,
          vibratoHz: 14.5,
          vibratoDepthHz: 14,
        });
        voice.finalize(now + 0.37);
        return;
      }

      case 'celebrate': {
        // Confetti pop + bright cheerful major-7th arpeggio fanfare (C5-E5-G5-B5-C6)
        const confettiEnd = this.scheduleConfetti(voice, now, 0.34);
        const notes = [523.25, 659.25, 783.99, 987.77, 1046.5];
        let fanfareEnd = now;
        for (let i = 0; i < notes.length; i++) {
          const t = now + 0.04 + i * 0.064;
          const isFinal = i === notes.length - 1;
          const dur = isFinal ? 0.34 : 0.14;
          this.scheduleMarimbaNote(voice, notes[i] * p, t, dur, isFinal ? 0.3 : 0.23);
          fanfareEnd = Math.max(fanfareEnd, t + dur);
        }
        voice.finalize(Math.max(confettiEnd, fanfareEnd) + 0.04);
        return;
      }

      case 'pond_break': {
        // Watery bloop + sunny relaxed pentatonic ripple (G4 - A4 - C5 - D5)
        const splashEnd = this.scheduleSplashInternal(voice, true, now, 0.28);
        const notes = [392.0, 440.0, 523.25, 587.33];
        let rippleEnd = now;
        for (let i = 0; i < notes.length; i++) {
          const t = now + 0.075 + i * 0.082;
          const dur = i === notes.length - 1 ? 0.28 : 0.21;
          this.scheduleMarimbaNote(voice, notes[i] * p, t, dur, 0.24);
          rippleEnd = Math.max(rippleEnd, t + dur);
        }
        voice.finalize(Math.max(splashEnd, rippleEnd) + 0.04);
        return;
      }

      default: {
        const exhaustive: never = preset;
        voice.finalize(now + 0.02);
        return exhaustive;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Duck Voices & Commands
  // ---------------------------------------------------------------------------

  /** Stylized resonant formant-swept duck quack personalized per colleague. */
  playDuckQuack(voiceProfile: DuckVoiceProfile, style: QuackStyle, gain = 0.42, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const endTime = this.scheduleQuack(voice, voiceProfile, style, clamp(gain, 0, 1.3), now);
    voice.finalize(endTime + 0.025);
  }

  /** Short duck ack chirp followed ~55ms later by a playful icon-matched micro-sound. */
  playCommandCue(cmd: DuckCommand, voiceProfile: DuckVoiceProfile): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const quackEnd = this.scheduleQuack(voice, voiceProfile, 'ack', 0.3, now);
    const cueStart = now + 0.055;
    const p = jitter(0.035);
    let cueEnd = cueStart + 0.08;

    switch (cmd) {
      case 'swim': {
        // Mini water bloop
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.068,
          startFreq: 310 * p,
          endFreq: 725 * p,
          freqRampRatio: 0.72,
          gain: 0.27,
          attack: 0.004,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart + 0.045,
          duration: 0.034,
          startFreq: 720 * p,
          endFreq: 960 * p,
          freqRampRatio: 0.75,
          gain: 0.12,
          attack: 0.003,
        });
        cueEnd = cueStart + 0.095;
        break;
      }

      case 'coffee': {
        // Tiny porcelain clink
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.068,
          startFreq: 1340 * p,
          endFreq: 1320 * p,
          gain: 0.18,
          attack: 0.0015,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.048,
          startFreq: 2520 * p,
          gain: 0.1,
          attack: 0.0015,
        });
        this.scheduleNoise(voice, {
          startTime: cueStart,
          duration: 0.011,
          gain: 0.08,
          attack: 0.001,
          filterType: 'bandpass',
          freqStart: 3600 * p,
          q: 3.4,
        });
        cueEnd = cueStart + 0.085;
        break;
      }

      case 'kanban': {
        // Crisp marker / board tap
        this.scheduleTone(voice, {
          type: 'triangle',
          startTime: cueStart,
          duration: 0.034,
          startFreq: 390 * p,
          endFreq: 210 * p,
          freqRampRatio: 0.72,
          gain: 0.25,
          attack: 0.002,
          lowpassFreq: 1800,
        });
        this.scheduleNoise(voice, {
          startTime: cueStart + 0.012,
          duration: 0.02,
          gain: 0.14,
          attack: 0.0015,
          filterType: 'bandpass',
          freqStart: 2450 * p,
          q: 2.6,
        });
        cueEnd = cueStart + 0.065;
        break;
      }

      case 'nap': {
        // Soft cozy descending chime
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.105,
          startFreq: 523.25 * p,
          gain: 0.2,
          attack: 0.008,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart + 0.072,
          duration: 0.155,
          startFreq: 392.0 * p,
          endFreq: 382.0 * p,
          gain: 0.22,
          attack: 0.009,
        });
        cueEnd = cueStart + 0.24;
        break;
      }

      case 'code': {
        // Tiny 2-tap mechanical keyclack
        for (let i = 0; i < 2; i++) {
          const tapT = cueStart + i * 0.046;
          const kp = p * (i === 0 ? 0.96 : 1.08);
          this.scheduleTone(voice, {
            type: 'triangle',
            startTime: tapT,
            duration: 0.02,
            startFreq: 275 * kp,
            endFreq: 145 * kp,
            freqRampRatio: 0.8,
            gain: 0.19,
            attack: 0.0015,
            lowpassFreq: 1400,
          });
          this.scheduleNoise(voice, {
            startTime: tapT,
            duration: 0.013,
            gain: 0.16,
            attack: 0.001,
            filterType: 'bandpass',
            freqStart: 2100 * kp,
            q: 2.7,
          });
        }
        cueEnd = cueStart + 0.095;
        break;
      }

      case 'chat': {
        // Friendly high pip
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.056,
          startFreq: 560 * p,
          endFreq: 855 * p,
          freqRampRatio: 0.72,
          gain: 0.24,
          attack: 0.003,
        });
        cueEnd = cueStart + 0.075;
        break;
      }

      case 'wave': {
        // Cheerful double-pop
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.044,
          startFreq: 520 * p,
          endFreq: 705 * p,
          freqRampRatio: 0.7,
          gain: 0.22,
          attack: 0.0025,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart + 0.048,
          duration: 0.06,
          startFreq: 660 * p,
          endFreq: 920 * p,
          freqRampRatio: 0.7,
          gain: 0.24,
          attack: 0.0025,
        });
        cueEnd = cueStart + 0.125;
        break;
      }

      case 'auto': {
        // Breezy ascending fifth chime (C5 -> G5)
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart,
          duration: 0.075,
          startFreq: 523.25 * p,
          gain: 0.21,
          attack: 0.004,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: cueStart + 0.052,
          duration: 0.125,
          startFreq: 783.99 * p,
          gain: 0.23,
          attack: 0.004,
        });
        cueEnd = cueStart + 0.19;
        break;
      }

      default: {
        const exhaustive: never = cmd;
        voice.finalize(quackEnd + 0.02);
        return exhaustive;
      }
    }

    voice.finalize(Math.max(quackEnd, cueEnd) + 0.02);
  }

  // ---------------------------------------------------------------------------
  // World, Props & Ambient Micro-Events
  // ---------------------------------------------------------------------------

  /** Pond splash: rich splash + water-drop bloop on entry; lighter wet drip on exit. */
  playSplash(enteringWater: boolean, gain = 0.34, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const endTime = this.scheduleSplashInternal(
      voice,
      enteringWater,
      now,
      clamp(gain, 0, 1.3),
    );
    voice.finalize(endTime + 0.02);
  }

  /** Soap-bubble pop with an icon-matched playful tail per bubble kind. */
  playBubblePop(kind: BubbleKind, gain = 0.26, pan = 0): void {
    if (kind === 'none') return;

    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.04);
    const g = clamp(gain, 0, 1.2);

    // Base bubble pop pitch tailored slightly by bubble kind
    const baseStart =
      kind === 'sleep' ? 290 : kind === 'code' ? 420 : kind === 'think' ? 315 : 365;
    const baseEnd =
      kind === 'sleep' ? 510 : kind === 'code' ? 870 : kind === 'think' ? 650 : 770;
    const baseGain = kind === 'sleep' ? g * 0.48 : g * 0.68;

    this.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.042,
      startFreq: baseStart * p,
      endFreq: baseEnd * p,
      freqRampRatio: 0.72,
      gain: baseGain,
      attack: 0.0025,
    });

    let endTime = now + 0.06;

    switch (kind) {
      case 'pass': {
        // Sparkle 2-note chime (G5 -> C6)
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.026,
          duration: 0.085,
          startFreq: 783.99 * p,
          gain: g * 0.62,
          attack: 0.003,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.072,
          duration: 0.13,
          startFreq: 1046.5 * p,
          gain: g * 0.68,
          attack: 0.003,
        });
        endTime = now + 0.215;
        break;
      }

      case 'fail': {
        // Playful muted wooden bonk
        this.scheduleTone(voice, {
          type: 'triangle',
          startTime: now + 0.02,
          duration: 0.09,
          startFreq: 255 * p,
          endFreq: 142 * p,
          freqRampRatio: 0.7,
          gain: g * 0.92,
          attack: 0.003,
          lowpassFreq: 1150,
        });
        endTime = now + 0.125;
        break;
      }

      case 'angry': {
        // Short ruffled squawk-pop
        const miniAngryProfile: DuckVoiceProfile = {
          baseFreq: 235,
          formantStart: 720,
          formantPeak: 1560,
          formantEnd: 840,
          q: 4.0,
          duration: 0.072,
          chirpPitch: 480,
          wobble: 0.15,
          feisty: true,
        };
        endTime = this.scheduleQuackSyllable(voice, miniAngryProfile, {
          startTime: now + 0.018,
          duration: 0.072,
          pitchMul: p,
          formantScale: 1.06,
          qScale: 1.1,
          gain: g * 0.75,
          angryBite: true,
        });
        break;
      }

      case 'coffee': {
        // Tiny porcelain cup clink
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.022,
          duration: 0.068,
          startFreq: 1380 * p,
          endFreq: 1365 * p,
          gain: g * 0.56,
          attack: 0.0015,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.022,
          duration: 0.046,
          startFreq: 2560 * p,
          gain: g * 0.3,
          attack: 0.0015,
        });
        endTime = now + 0.1;
        break;
      }

      case 'sleep': {
        // Soft gentle low sigh
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.02,
          duration: 0.145,
          startFreq: 340 * p,
          endFreq: 230 * p,
          freqRampRatio: 0.85,
          gain: g * 0.55,
          attack: 0.018,
        });
        endTime = now + 0.18;
        break;
      }

      case 'code': {
        // Subtle tiny keycap blip after bubble
        this.scheduleNoise(voice, {
          startTime: now + 0.022,
          duration: 0.012,
          gain: g * 0.35,
          attack: 0.001,
          filterType: 'bandpass',
          freqStart: 2250 * p,
          q: 2.6,
        });
        endTime = now + 0.055;
        break;
      }

      case 'think': {
        // Gentle floating tail
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.024,
          duration: 0.056,
          startFreq: 520 * p,
          endFreq: 690 * p,
          freqRampRatio: 0.7,
          gain: g * 0.34,
          attack: 0.004,
        });
        endTime = now + 0.09;
        break;
      }

      case 'talk': {
        // Subtle upbeat bubble harmonic
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: now + 0.02,
          duration: 0.045,
          startFreq: 620 * p,
          endFreq: 810 * p,
          freqRampRatio: 0.65,
          gain: g * 0.32,
          attack: 0.003,
        });
        endTime = now + 0.075;
        break;
      }

      default: {
        const exhaustive: never = kind;
        voice.finalize(now + 0.04);
        return exhaustive;
      }
    }

    voice.finalize(endTime + 0.02);
  }

  /** Playful bouncy spring upward-curve boing (~240 -> 560Hz). */
  playJumpBoing(pitchScale = 1, gain = 0.32, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = clamp(pitchScale, 0.5, 2.0, 1) * jitter(0.04);
    const g = clamp(gain, 0, 1.3, 0.32);

    // Primary elastic spring sweep with playful bounce vibrato
    this.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.145,
      startFreq: 235 * p,
      midFreq: 495 * p,
      midRatio: 0.58,
      endFreq: 565 * p,
      gain: g * 0.82,
      attack: 0.004,
      vibratoHz: 22,
      vibratoDepthHz: 18 * p,
    });

    // Soft rubbery harmonic bloom
    this.scheduleTone(voice, {
      type: 'triangle',
      startTime: now + 0.006,
      duration: 0.095,
      startFreq: 465 * p,
      endFreq: 840 * p,
      freqRampRatio: 0.72,
      gain: g * 0.18,
      attack: 0.004,
      lowpassFreq: 2200,
    });

    voice.finalize(now + 0.17);
  }

  /** Cozy espresso steam hiss (~2800Hz) + 2-3 bubbly percolator pops. */
  playEspressoBrew(gain = 0.28, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.04);
    const g = clamp(gain, 0, 1.2);

    // Cozy steam hiss swelling softly (~265ms)
    this.scheduleNoise(voice, {
      startTime: now,
      duration: 0.27,
      gain: g * 0.42,
      attack: 0.075,
      peakRatio: 0.34,
      filterType: 'bandpass',
      freqStart: 2450 * p,
      freqPeak: 3050 * p,
      freqEnd: 2550 * p,
      q: 1.55,
    });

    // 2-3 bubbly percolator pops
    const popCount = Math.random() < 0.4 ? 2 : 3;
    const baseOffsets = [0.055, 0.128, 0.198];
    const baseFreqs = [380, 445, 355];
    let lastEnd = now + 0.27;

    for (let i = 0; i < popCount; i++) {
      const t = now + baseOffsets[i] + (Math.random() * 0.016 - 0.008);
      const bp = p * jitter(0.05);
      const dur = 0.04;
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: t,
        duration: dur,
        startFreq: baseFreqs[i] * bp,
        endFreq: baseFreqs[i] * 1.72 * bp,
        freqRampRatio: 0.7,
        gain: g * 0.38,
        attack: 0.003,
      });
      lastEnd = Math.max(lastEnd, t + dur);
    }

    voice.finalize(lastEnd + 0.03);
  }

  /** Punchy party-popper fwip-POP! + 4-5 staggered bright pixel-sparkle chimes. */
  playConfettiBurst(gain = 0.42): void {
    const voice = this.beginVoice(0);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const endTime = this.scheduleConfetti(voice, now, clamp(gain, 0, 1.3));
    voice.finalize(endTime + 0.03);
  }

  /** 2-4 very quiet, warm chunky 90s mechanical keyboard clacks. */
  playKeyClackBurst(gain = 0.18, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const g = clamp(gain, 0, 1.0);
    const count = 2 + Math.floor(Math.random() * 3); // 2..4 clacks

    let cursor = now;
    let lastEnd = now + 0.03;

    for (let i = 0; i < count; i++) {
      const kp = jitter(0.09);
      const vel = 0.8 + Math.random() * 0.35;

      // Chunky beige-plastic thock body
      this.scheduleTone(voice, {
        type: 'triangle',
        startTime: cursor,
        duration: 0.02,
        startFreq: 265 * kp,
        endFreq: 135 * kp,
        freqRampRatio: 0.78,
        gain: g * 0.48 * vel,
        attack: 0.0015,
        lowpassFreq: 1350,
      });

      // Short bandpassed keycap click
      this.scheduleNoise(voice, {
        startTime: cursor,
        duration: 0.013,
        gain: g * 0.44 * vel,
        attack: 0.001,
        filterType: 'bandpass',
        freqStart: 2150 * kp,
        q: 2.5,
      });

      lastEnd = cursor + 0.024;
      cursor += 0.044 + Math.random() * 0.032;
    }

    voice.finalize(lastEnd + 0.02);
  }

  /** Ultra-soft webbed-foot wooden tap on land, or soft water ripple bloop in pond. */
  playWaddleTap(inWater: boolean, gain = 0.16, pan = 0): void {
    const voice = this.beginVoice(pan);
    if (!voice) return;

    const now = voice.ctx.currentTime;
    const p = jitter(0.05);
    const g = clamp(gain, 0, 1.0);

    if (inWater) {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.046,
        startFreq: 315 * p,
        endFreq: 540 * p,
        freqRampRatio: 0.74,
        gain: g * 0.5,
        attack: 0.004,
      });
      this.scheduleNoise(voice, {
        startTime: now,
        duration: 0.034,
        gain: g * 0.2,
        attack: 0.004,
        filterType: 'bandpass',
        freqStart: 1420 * p,
        freqEnd: 920 * p,
        q: 1.5,
      });
      voice.finalize(now + 0.065);
    } else {
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.026,
        startFreq: 195 * p,
        endFreq: 112 * p,
        freqRampRatio: 0.78,
        gain: g * 0.56,
        attack: 0.002,
      });
      this.scheduleNoise(voice, {
        startTime: now,
        duration: 0.015,
        gain: g * 0.22,
        attack: 0.0015,
        filterType: 'bandpass',
        freqStart: 920 * p,
        q: 2.0,
      });
      voice.finalize(now + 0.042);
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Synthesis Helpers
  // ---------------------------------------------------------------------------

  private scheduleMarimbaNote(
    voice: VoiceSession,
    freq: number,
    startTime: number,
    duration: number,
    gain: number,
  ): void {
    // Warm rounded fundamental
    this.scheduleTone(voice, {
      type: 'sine',
      startTime,
      duration,
      startFreq: freq,
      gain,
      attack: 0.0035,
    });
    // Soft mallet overtone blooming quickly on impact
    this.scheduleTone(voice, {
      type: 'triangle',
      startTime,
      duration: Math.min(0.055, duration * 0.35),
      startFreq: freq * 2,
      gain: gain * 0.24,
      attack: 0.002,
      lowpassFreq: 4200,
    });
  }

  private scheduleSplashInternal(
    voice: VoiceSession,
    enteringWater: boolean,
    startTime: number,
    gain: number,
  ): number {
    const p = jitter(0.045);

    if (enteringWater) {
      // Filtered noise splash
      this.scheduleNoise(voice, {
        startTime,
        duration: 0.185,
        gain: gain * 0.56,
        attack: 0.008,
        peakRatio: 0.16,
        filterType: 'bandpass',
        freqStart: 1620 * p,
        freqPeak: 1350 * p,
        freqEnd: 700 * p,
        q: 1.1,
      });

      // Bouncy water-drop sine bloop (280 -> 680Hz)
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: startTime + 0.016,
        duration: 0.088,
        startFreq: 278 * p,
        endFreq: 685 * p,
        freqRampRatio: 0.76,
        gain: gain * 0.66,
        attack: 0.004,
      });

      // Tiny secondary droplet
      this.scheduleTone(voice, {
        type: 'sine',
        startTime: startTime + 0.072,
        duration: 0.048,
        startFreq: 515 * p,
        endFreq: 950 * p,
        freqRampRatio: 0.72,
        gain: gain * 0.24,
        attack: 0.003,
      });

      return startTime + 0.195;
    }

    // Exiting water: lighter wet drip-tap
    this.scheduleNoise(voice, {
      startTime,
      duration: 0.068,
      gain: gain * 0.32,
      attack: 0.004,
      filterType: 'bandpass',
      freqStart: 2200 * p,
      freqEnd: 1350 * p,
      q: 1.6,
    });
    this.scheduleTone(voice, {
      type: 'sine',
      startTime: startTime + 0.01,
      duration: 0.048,
      startFreq: 480 * p,
      endFreq: 830 * p,
      freqRampRatio: 0.74,
      gain: gain * 0.44,
      attack: 0.003,
    });

    return startTime + 0.085;
  }

  private scheduleConfetti(voice: VoiceSession, startTime: number, gain: number): number {
    const p = jitter(0.03);

    // Party-popper "fwip" upward launch
    this.scheduleTone(voice, {
      type: 'sine',
      startTime,
      duration: 0.04,
      startFreq: 215 * p,
      endFreq: 565 * p,
      freqRampRatio: 0.8,
      gain: gain * 0.4,
      attack: 0.003,
    });

    // Punchy "POP!" burst
    const popAt = startTime + 0.028;
    this.scheduleTone(voice, {
      type: 'sine',
      startTime: popAt,
      duration: 0.052,
      startFreq: 295 * p,
      endFreq: 94 * p,
      freqRampRatio: 0.72,
      gain: gain * 0.56,
      attack: 0.002,
    });
    this.scheduleNoise(voice, {
      startTime: popAt,
      duration: 0.072,
      gain: gain * 0.44,
      attack: 0.002,
      filterType: 'bandpass',
      freqStart: 1850 * p,
      freqEnd: 1100 * p,
      q: 1.05,
    });

    // 4-5 staggered bright high pixel-sparkle chimes spread gently across stereo
    const sparkleNotes = [1046.5, 1318.51, 1567.98, 1760.0, 2093.0];
    const sparklePans = [-0.52, 0.42, -0.26, 0.56, 0.08];
    const sparkleCount = Math.random() < 0.25 ? 4 : 5;
    let lastEnd = popAt + 0.08;

    for (let i = 0; i < sparkleCount; i++) {
      const t = popAt + 0.032 + i * 0.042 + Math.random() * 0.012;
      const dur = 0.1 + Math.random() * 0.045;
      const sparkleDest = voice.createPanNode(sparklePans[i]);
      const noteFreq = sparkleNotes[i] * p * jitter(0.015);

      this.scheduleTone(voice, {
        type: 'sine',
        startTime: t,
        duration: dur,
        startFreq: noteFreq,
        endFreq: noteFreq * 1.015,
        gain: gain * 0.22,
        attack: 0.0025,
        dest: sparkleDest,
      });
      lastEnd = Math.max(lastEnd, t + dur);
    }

    return lastEnd;
  }

  private scheduleQuack(
    voice: VoiceSession,
    profile: DuckVoiceProfile,
    style: QuackStyle,
    gain: number,
    startTime: number,
  ): number {
    const baseJitter = jitter(0.04);
    const baseDur = clamp(profile.duration, 0.055, 0.18);

    switch (style) {
      case 'greet': {
        const end1 = this.scheduleQuackSyllable(voice, profile, {
          startTime,
          duration: baseDur * 1.05,
          pitchMul: baseJitter * 1.03,
          formantScale: 1.04,
          qScale: 1.0,
          gain,
          tailRise: true,
        });
        // Friendly tiny chirp grace note at the tail
        const chirpT = startTime + baseDur * 0.68;
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: chirpT,
          duration: 0.052,
          startFreq: profile.chirpPitch * 0.92 * baseJitter,
          endFreq: profile.chirpPitch * 1.08 * baseJitter,
          freqRampRatio: 0.7,
          gain: gain * 0.24,
          attack: 0.004,
        });
        return Math.max(end1, chirpT + 0.058);
      }

      case 'ack': {
        const dur = baseDur * 0.78;
        const end1 = this.scheduleQuackSyllable(voice, profile, {
          startTime,
          duration: dur,
          pitchMul: baseJitter * 1.07,
          formantScale: 1.06,
          qScale: 1.02,
          gain: gain * 0.92,
          tailRise: true,
        });
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: startTime + 0.008,
          duration: 0.045,
          startFreq: profile.chirpPitch * 0.88 * baseJitter,
          endFreq: profile.chirpPitch * 1.05 * baseJitter,
          freqRampRatio: 0.68,
          gain: gain * 0.22,
          attack: 0.003,
        });
        return Math.max(end1, startTime + 0.06);
      }

      case 'chat': {
        // 2-3 cute tiny conversational syllables
        const count = Math.random() < 0.45 ? 2 : 3;
        const contour = [0.96, 1.09, 1.01];
        let cursor = startTime;
        let lastEnd = startTime;

        for (let i = 0; i < count; i++) {
          const sylDur = baseDur * (0.56 + (i === count - 1 ? 0.1 : 0));
          const end = this.scheduleQuackSyllable(voice, profile, {
            startTime: cursor,
            duration: sylDur,
            pitchMul: baseJitter * contour[i] * jitter(0.03),
            formantScale: 0.96 + i * 0.05,
            qScale: 0.95,
            gain: gain * (i === 1 ? 0.86 : 0.76),
            tailRise: i === count - 1,
          });
          lastEnd = Math.max(lastEnd, end);
          cursor += sylDur + 0.024 + Math.random() * 0.014;
        }
        return lastEnd;
      }

      case 'angry': {
        // Feisty ruffled rapid double-squawk (triple if profile.feisty)
        const squawks = profile.feisty ? 3 : 2;
        const step = Math.max(0.068, baseDur * 0.78);
        let lastEnd = startTime;

        // Subtle ruffled-feather flutter
        this.scheduleNoise(voice, {
          startTime,
          duration: 0.045,
          gain: gain * 0.18,
          attack: 0.004,
          filterType: 'bandpass',
          freqStart: 1550 * baseJitter,
          freqEnd: 1050 * baseJitter,
          q: 1.7,
        });

        for (let i = 0; i < squawks; i++) {
          const t = startTime + i * step;
          const end = this.scheduleQuackSyllable(voice, profile, {
            startTime: t,
            duration: baseDur * 0.7,
            pitchMul: baseJitter * (1.06 - i * 0.04) * jitter(0.025),
            formantScale: 1.14,
            qScale: 1.18,
            gain: gain * (i === 0 ? 1.0 : 0.92),
            angryBite: true,
          });
          lastEnd = Math.max(lastEnd, end);
        }
        return lastEnd;
      }

      case 'wave': {
        // Cheerful ascending double-chirp
        const dur1 = baseDur * 0.68;
        const dur2 = baseDur * 0.8;
        const t2 = startTime + dur1 + 0.022;

        const end1 = this.scheduleQuackSyllable(voice, profile, {
          startTime,
          duration: dur1,
          pitchMul: baseJitter * 1.0,
          formantScale: 1.02,
          qScale: 0.96,
          gain: gain * 0.86,
          tailRise: true,
        });

        const end2 = this.scheduleQuackSyllable(voice, profile, {
          startTime: t2,
          duration: dur2,
          pitchMul: baseJitter * 1.2,
          formantScale: 1.12,
          qScale: 1.0,
          gain: gain * 0.96,
          tailRise: true,
        });

        // Joyful melodic chirp crown
        this.scheduleTone(voice, {
          type: 'sine',
          startTime: t2 + 0.01,
          duration: 0.072,
          startFreq: profile.chirpPitch * 1.02 * baseJitter,
          endFreq: profile.chirpPitch * 1.24 * baseJitter,
          freqRampRatio: 0.68,
          gain: gain * 0.28,
          attack: 0.004,
        });

        return Math.max(end1, end2, t2 + 0.088);
      }

      default: {
        const exhaustive: never = style;
        return exhaustive;
      }
    }
  }

  /**
   * Core stylized duck syllable:
   * Softly mixed sawtooth + triangle vocal cord -> sweeping nasal bandpass formant
   * -> warmth lowpass guard, supported by a subtle warm sine body.
   */
  private scheduleQuackSyllable(
    voice: VoiceSession,
    profile: DuckVoiceProfile,
    opts: QuackSyllableOptions,
  ): number {
    const { ctx, out } = voice;
    const t0 = opts.startTime;
    const dur = Math.max(0.036, opts.duration);
    const stopTime = t0 + dur + 0.016;
    const safeGain = clamp(opts.gain, 0, 1.3);
    if (safeGain <= EPS) return stopTime;

    const fBase = clampFreq(ctx, profile.baseFreq * opts.pitchMul);
    const wob = clamp(profile.wobble, 0.01, 0.24);

    let fStart: number;
    let fMid: number;
    let fEnd: number;
    let midRatio: number;

    if (opts.angryBite) {
      fStart = clampFreq(ctx, fBase * (1 + wob * 0.9));
      fMid = clampFreq(ctx, fBase * (1 + wob * 1.15));
      fEnd = clampFreq(ctx, fBase * (1 - wob * 0.72));
      midRatio = 0.2;
    } else if (opts.tailRise) {
      fStart = clampFreq(ctx, fBase * (1 - wob * 0.32));
      fMid = clampFreq(ctx, fBase * (1 + wob * 0.45));
      fEnd = clampFreq(ctx, fBase * (1 + wob * 0.92));
      midRatio = 0.42;
    } else {
      fStart = clampFreq(ctx, fBase * (1 - wob * 0.38));
      fMid = clampFreq(ctx, fBase * (1 + wob * 0.82));
      fEnd = clampFreq(ctx, fBase * (1 - wob * 0.24));
      midRatio = 0.36;
    }

    const tMid = t0 + dur * midRatio;

    // Oscillators (blended saw + warm triangle + soft fundamental sine body)
    const saw = voice.trackSource(ctx.createOscillator());
    const tri = voice.trackSource(ctx.createOscillator());
    const body = voice.trackSource(ctx.createOscillator());

    saw.type = 'sawtooth';
    tri.type = 'triangle';
    body.type = 'sine';

    const oscs = [saw, tri, body];
    for (let i = 0; i < oscs.length; i++) {
      const detuneFactor = i === 1 ? 1.003 : 1;
      const osc = oscs[i];
      osc.frequency.setValueAtTime(clampFreq(ctx, fStart * detuneFactor), t0);
      osc.frequency.exponentialRampToValueAtTime(clampFreq(ctx, fMid * detuneFactor), tMid);
      osc.frequency.exponentialRampToValueAtTime(clampFreq(ctx, fEnd * detuneFactor), t0 + dur);
    }

    const sawMix = voice.trackNode(ctx.createGain());
    const triMix = voice.trackNode(ctx.createGain());
    const bodyMix = voice.trackNode(ctx.createGain());

    sawMix.gain.setValueAtTime(profile.feisty ? 0.66 : 0.54, t0);
    triMix.gain.setValueAtTime(profile.feisty ? 0.34 : 0.46, t0);
    bodyMix.gain.setValueAtTime(0.2, t0);

    // Sweeping nasal bandpass formant
    const formant = voice.trackNode(ctx.createBiquadFilter());
    formant.type = 'bandpass';
    formant.Q.setValueAtTime(clamp(profile.q * opts.qScale, 1.6, 5.8), t0);

    const fmtStart = clampFreq(ctx, profile.formantStart * opts.formantScale);
    const fmtPeak = clampFreq(ctx, profile.formantPeak * opts.formantScale);
    const fmtEnd = clampFreq(ctx, profile.formantEnd * opts.formantScale);

    formant.frequency.setValueAtTime(fmtStart, t0);
    formant.frequency.exponentialRampToValueAtTime(fmtPeak, t0 + dur * 0.35);
    formant.frequency.exponentialRampToValueAtTime(fmtEnd, t0 + dur);

    // Gentle lowpass guard after formant so high overtones stay warm & velvety
    const formantGuard = voice.trackNode(ctx.createBiquadFilter());
    formantGuard.type = 'lowpass';
    formantGuard.frequency.setValueAtTime(3600, t0);
    formantGuard.Q.setValueAtTime(0.7, t0);

    // Compensate for bandpass insertion loss
    const formantBoost = voice.trackNode(ctx.createGain());
    formantBoost.gain.setValueAtTime(1.45, t0);

    // Syllable amplitude envelope
    const env = voice.trackNode(ctx.createGain());
    const attack = opts.angryBite ? 0.005 : 0.008;
    const holdTime = t0 + dur * 0.42;

    env.gain.setValueAtTime(EPS, t0);
    env.gain.linearRampToValueAtTime(safeGain, t0 + Math.min(attack, dur * 0.3));
    env.gain.linearRampToValueAtTime(safeGain * 0.86, holdTime);
    env.gain.exponentialRampToValueAtTime(EPS, t0 + dur);
    env.gain.linearRampToValueAtTime(0, stopTime);

    saw.connect(sawMix);
    tri.connect(triMix);
    sawMix.connect(formant);
    triMix.connect(formant);
    formant.connect(formantGuard);
    formantGuard.connect(formantBoost);
    formantBoost.connect(env);

    body.connect(bodyMix);
    bodyMix.connect(env);

    env.connect(out);

    saw.start(t0);
    tri.start(t0);
    body.start(t0);
    saw.stop(stopTime);
    tri.stop(stopTime);
    body.stop(stopTime);

    return stopTime;
  }

  private scheduleTone(voice: VoiceSession, opts: ToneOptions): void {
    const { ctx } = voice;
    const safeGain = clamp(opts.gain, 0, 1.3);
    if (safeGain <= EPS) return;

    const t0 = opts.startTime;
    const dur = Math.max(0.008, opts.duration);
    const stopTime = t0 + dur + 0.012;
    const attack = Math.min(opts.attack ?? 0.004, dur * 0.45);

    const osc = voice.trackSource(ctx.createOscillator());
    osc.type = opts.type;

    const fStart = clampFreq(ctx, opts.startFreq);
    osc.frequency.setValueAtTime(fStart, t0);

    if (opts.midFreq !== undefined) {
      const midT = t0 + dur * clamp(opts.midRatio ?? 0.5, 0.1, 0.9);
      osc.frequency.exponentialRampToValueAtTime(clampFreq(ctx, opts.midFreq), midT);
      if (opts.endFreq !== undefined) {
        osc.frequency.exponentialRampToValueAtTime(clampFreq(ctx, opts.endFreq), t0 + dur);
      }
    } else if (opts.endFreq !== undefined && Math.abs(opts.endFreq - opts.startFreq) > 0.5) {
      const rampEnd = t0 + dur * clamp(opts.freqRampRatio ?? 0.72, 0.08, 1.0);
      osc.frequency.exponentialRampToValueAtTime(clampFreq(ctx, opts.endFreq), rampEnd);
    }

    if (opts.vibratoHz && opts.vibratoDepthHz) {
      const lfo = voice.trackSource(ctx.createOscillator());
      const lfoGain = voice.trackNode(ctx.createGain());
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(clampFreq(ctx, opts.vibratoHz), t0);
      lfoGain.gain.setValueAtTime(opts.vibratoDepthHz, t0);
      lfo.connect(lfoGain);
      lfoGain.connect(osc.frequency);
      lfo.start(t0);
      lfo.stop(stopTime);
    }

    const env = voice.trackNode(ctx.createGain());
    env.gain.setValueAtTime(EPS, t0);
    env.gain.linearRampToValueAtTime(safeGain, t0 + attack);

    if (opts.holdRatio && opts.holdRatio > 0) {
      const holdAt = t0 + Math.max(attack + 0.002, dur * clamp(opts.holdRatio, 0.1, 0.8));
      env.gain.linearRampToValueAtTime(safeGain * 0.85, holdAt);
    }

    env.gain.exponentialRampToValueAtTime(EPS, t0 + dur);
    env.gain.linearRampToValueAtTime(0, stopTime);

    let tail: AudioNode = osc;
    if (opts.lowpassFreq !== undefined) {
      const lp = voice.trackNode(ctx.createBiquadFilter());
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(clampFreq(ctx, opts.lowpassFreq), t0);
      lp.Q.setValueAtTime(0.7, t0);
      tail.connect(lp);
      tail = lp;
    }

    tail.connect(env);
    env.connect(opts.dest ?? voice.out);

    osc.start(t0);
    osc.stop(stopTime);
  }

  private scheduleNoise(voice: VoiceSession, opts: NoiseOptions): void {
    const { ctx } = voice;
    if (!this.noiseBuffer) return;

    const safeGain = clamp(opts.gain, 0, 1.3);
    if (safeGain <= EPS) return;

    const t0 = opts.startTime;
    const dur = Math.max(0.006, opts.duration);
    const stopTime = t0 + dur + 0.012;
    const attack = Math.min(opts.attack ?? 0.005, dur * 0.45);

    const src = voice.trackSource(ctx.createBufferSource());
    src.buffer = this.noiseBuffer;

    const maxOffset = Math.max(0, this.noiseBuffer.duration - dur - 0.04);
    const offset = maxOffset > 0 ? Math.random() * maxOffset : 0;
    if (dur + 0.03 >= this.noiseBuffer.duration) {
      src.loop = true;
    }

    const filter = voice.trackNode(ctx.createBiquadFilter());
    filter.type = opts.filterType ?? 'bandpass';
    filter.Q.setValueAtTime(clamp(opts.q ?? 1.8, 0.4, 8.0), t0);

    const fStart = clampFreq(ctx, opts.freqStart);
    filter.frequency.setValueAtTime(fStart, t0);

    if (opts.freqPeak !== undefined) {
      const peakT = t0 + dur * clamp(opts.peakRatio ?? 0.35, 0.1, 0.85);
      filter.frequency.exponentialRampToValueAtTime(clampFreq(ctx, opts.freqPeak), peakT);
      if (opts.freqEnd !== undefined) {
        filter.frequency.exponentialRampToValueAtTime(clampFreq(ctx, opts.freqEnd), t0 + dur);
      }
    } else if (opts.freqEnd !== undefined && Math.abs(opts.freqEnd - opts.freqStart) > 1) {
      filter.frequency.exponentialRampToValueAtTime(clampFreq(ctx, opts.freqEnd), t0 + dur);
    }

    const env = voice.trackNode(ctx.createGain());
    env.gain.setValueAtTime(EPS, t0);
    env.gain.linearRampToValueAtTime(safeGain, t0 + attack);
    env.gain.exponentialRampToValueAtTime(EPS, t0 + dur);
    env.gain.linearRampToValueAtTime(0, stopTime);

    src.connect(filter);
    filter.connect(env);
    env.connect(opts.dest ?? voice.out);

    src.start(t0, offset);
    src.stop(stopTime);
  }

  // ---------------------------------------------------------------------------
  // AudioContext Setup, Stereo Panning & Voice Polyphony / Lifecycle
  // ---------------------------------------------------------------------------

  private ensureContext(): boolean {
    if (this.ctx && this.ctx.state !== 'closed') return true;
    if (this.disposed) return false;

    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) return false;

    try {
      const ctx = new AudioCtx();
      const masterGain = ctx.createGain();
      const warmthLowpass = ctx.createBiquadFilter();
      const compressor = ctx.createDynamicsCompressor();

      masterGain.gain.setValueAtTime(this.muted ? 0 : MASTER_GAIN, ctx.currentTime);

      warmthLowpass.type = 'lowpass';
      warmthLowpass.frequency.setValueAtTime(WARMTH_LOWPASS_HZ, ctx.currentTime);
      warmthLowpass.Q.setValueAtTime(0.7, ctx.currentTime);

      compressor.threshold.setValueAtTime(-12, ctx.currentTime);
      compressor.knee.setValueAtTime(18, ctx.currentTime);
      compressor.ratio.setValueAtTime(4, ctx.currentTime);
      compressor.attack.setValueAtTime(0.004, ctx.currentTime);
      compressor.release.setValueAtTime(0.14, ctx.currentTime);

      masterGain.connect(warmthLowpass);
      warmthLowpass.connect(compressor);
      compressor.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGain = masterGain;
      this.warmthLowpass = warmthLowpass;
      this.compressor = compressor;
      this.noiseBuffer = this.createWhiteNoiseBuffer(ctx);
      return true;
    } catch {
      return false;
    }
  }

  private createWhiteNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const length = Math.max(1, Math.floor(ctx.sampleRate * NOISE_BUFFER_SEC));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      channel[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  private prepareContext(): AudioContext | null {
    if (this.disposed || this.muted || !this.ctx || !this.masterGain) return null;
    if (this.ctx.state === 'closed') return null;

    if (this.ctx.state === 'suspended') {
      // Allow immediate playback on the same gesture tick as unlock(),
      // while avoiding queued audio bursts if resume() was blocked.
      if (Date.now() - this.lastUnlockAttemptMs > UNLOCK_GRACE_MS) {
        return null;
      }
    }
    return this.ctx;
  }

  private beginVoice(pan = 0): VoiceSession | null {
    const ctx = this.prepareContext();
    if (!ctx || !this.masterGain) return null;
    if (this.activeVoices >= MAX_ACTIVE_VOICES) return null;

    this.activeVoices += 1;

    const masterOut = this.masterGain;
    const nodes: AudioNode[] = [];
    let pendingSources = 0;
    let finalized = false;
    let released = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const release = (): void => {
      if (released) return;
      released = true;

      if (fallbackTimer !== null) {
        globalThis.clearTimeout(fallbackTimer);
        this.cleanupTimers.delete(fallbackTimer);
        fallbackTimer = null;
      }

      for (let i = 0; i < nodes.length; i++) {
        try {
          nodes[i].disconnect();
        } catch {
          // Node already disconnected or context closed
        }
      }
      nodes.length = 0;
      this.activeVoices = Math.max(0, this.activeVoices - 1);
    };

    const trackNode = <T extends AudioNode>(node: T): T => {
      nodes.push(node);
      return node;
    };

    const trackSource = <T extends AudioScheduledSourceNode>(source: T): T => {
      pendingSources += 1;
      nodes.push(source);
      source.onended = () => {
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors
        }
        pendingSources -= 1;
        if (finalized && pendingSources <= 0) {
          release();
        }
      };
      return source;
    };

    const createPanNode = (targetPan: number): AudioNode => {
      const clampedPan = clamp(targetPan, -0.85, 0.85, 0);
      if (Math.abs(clampedPan) > 0.005 && typeof ctx.createStereoPanner === 'function') {
        const panner = trackNode(ctx.createStereoPanner());
        panner.pan.setValueAtTime(clampedPan, ctx.currentTime);
        panner.connect(masterOut);
        return panner;
      }
      return masterOut;
    };

    const out = createPanNode(pan);

    const finalize = (endTime: number): void => {
      if (released) return;
      finalized = true;
      if (pendingSources <= 0) {
        release();
        return;
      }
      const delayMs = Math.max(60, Math.ceil((endTime - ctx.currentTime + 0.16) * 1000));
      fallbackTimer = globalThis.setTimeout(() => {
        release();
      }, delayMs);
      this.cleanupTimers.add(fallbackTimer);
    };

    return {
      ctx,
      out,
      trackNode,
      trackSource,
      createPanNode,
      finalize,
    };
  }
}
