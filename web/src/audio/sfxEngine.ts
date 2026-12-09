import { clamp } from '../utils/math';

export const MAX_ACTIVE_VOICES = 10;
export const MASTER_GAIN = 0.72;
export const WARMTH_LOWPASS_HZ = 8200;
export const MUTE_RAMP_SEC = 0.015;
export const NOISE_BUFFER_SEC = 1.0;
export const UNLOCK_GRACE_MS = 120;
export const EPS = 0.0001;

type AudioContextConstructor = typeof AudioContext;

export interface VoiceSession {
  readonly ctx: AudioContext;
  readonly out: AudioNode;
  trackNode: <T extends AudioNode>(node: T) => T;
  trackSource: <T extends AudioScheduledSourceNode>(source: T) => T;
  createPanNode: (pan: number) => AudioNode;
  finalize: (endTime: number) => void;
}

export interface ToneOptions {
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
  lowpassFreq?: number;
  vibratoHz?: number;
  vibratoDepthHz?: number;
  dest?: AudioNode;
}

export interface NoiseOptions {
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

function getAudioContextConstructor(): AudioContextConstructor | null {
  const host = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return host.AudioContext ?? host.webkitAudioContext ?? null;
}

export function clampFreq(ctx: AudioContext, freq: number): number {
  const maxFreq = Math.min(18000, ctx.sampleRate * 0.45);
  return clamp(freq, 24, maxFreq);
}

export function jitter(amount = 0.04): number {
  return 1 + (Math.random() * 2 - 1) * amount;
}

/**
 * Low-level Web Audio engine managing master compressor chain, white-noise
 * buffer, polyphony limits, node cleanup, and core tone/noise/marimba primitives.
 */
export class SfxEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private warmthLowpass: BiquadFilterNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private muted = false;
  private disposed = false;
  private activeVoices = 0;
  private lastUnlockAttemptMs = 0;
  private readonly cleanupTimers = new Set<ReturnType<typeof setTimeout>>();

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

  isUnlocked(): boolean {
    return !this.disposed && this.ctx !== null && this.ctx.state === 'running';
  }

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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const timer of this.cleanupTimers) {
      globalThis.clearTimeout(timer);
    }
    this.cleanupTimers.clear();
    this.activeVoices = 0;

    for (const node of [this.masterGain, this.warmthLowpass, this.compressor]) {
      try {
        node?.disconnect();
      } catch {
        // Ignore disconnect errors on teardown
      }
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

  scheduleMarimbaNote(
    voice: VoiceSession,
    freq: number,
    startTime: number,
    duration: number,
    gain: number
  ): void {
    this.scheduleTone(voice, {
      type: 'sine',
      startTime,
      duration,
      startFreq: freq,
      gain,
      attack: 0.0035,
    });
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

  scheduleTone(voice: VoiceSession, opts: ToneOptions): void {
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

  scheduleNoise(voice: VoiceSession, opts: NoiseOptions): void {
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
      if (Date.now() - this.lastUnlockAttemptMs > UNLOCK_GRACE_MS) {
        return null;
      }
    }
    return this.ctx;
  }

  beginVoice(pan = 0): VoiceSession | null {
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
