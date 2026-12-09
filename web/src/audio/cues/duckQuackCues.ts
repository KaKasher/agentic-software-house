import type { DuckCommand } from "../../types/studio";
import { clamp } from "../../utils/math";
import type { DuckVoiceProfile } from "../duckVoices";
import { EPS, SfxEngine, clampFreq, jitter, type VoiceSession } from "../sfxEngine";

export type QuackStyle = "greet" | "ack" | "chat" | "angry" | "wave";

export interface QuackSyllableOptions {
  startTime: number;
  duration: number;
  pitchMul: number;
  formantScale: number;
  qScale: number;
  gain: number;
  tailRise?: boolean;
  angryBite?: boolean;
}

/** Stylized resonant formant-swept duck quack personalized per colleague. */
export function playDuckQuack(engine: SfxEngine, voiceProfile: DuckVoiceProfile, style: QuackStyle, gain = 0.42, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const endTime = scheduleQuack(engine, voice, voiceProfile, style, clamp(gain, 0, 1.3), now);
  voice.finalize(endTime + 0.025);
}

/** Short duck ack chirp followed ~55ms later by a playful icon-matched micro-sound. */
export function playCommandCue(engine: SfxEngine, cmd: DuckCommand, voiceProfile: DuckVoiceProfile): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const quackEnd = scheduleQuack(engine, voice, voiceProfile, 'ack', 0.3, now);
  const cueStart = now + 0.055;
  const p = jitter(0.035);
  let cueEnd = cueStart + 0.08;

  switch (cmd) {
    case 'swim': {
      // Mini water bloop
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: cueStart,
        duration: 0.068,
        startFreq: 310 * p,
        endFreq: 725 * p,
        freqRampRatio: 0.72,
        gain: 0.27,
        attack: 0.004,
      });
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: cueStart,
        duration: 0.068,
        startFreq: 1340 * p,
        endFreq: 1320 * p,
        gain: 0.18,
        attack: 0.0015,
      });
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: cueStart,
        duration: 0.048,
        startFreq: 2520 * p,
        gain: 0.1,
        attack: 0.0015,
      });
      engine.scheduleNoise(voice, {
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
      engine.scheduleTone(voice, {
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
      engine.scheduleNoise(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: cueStart,
        duration: 0.105,
        startFreq: 523.25 * p,
        gain: 0.2,
        attack: 0.008,
      });
      engine.scheduleTone(voice, {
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
        engine.scheduleTone(voice, {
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
        engine.scheduleNoise(voice, {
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
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: cueStart,
        duration: 0.044,
        startFreq: 520 * p,
        endFreq: 705 * p,
        freqRampRatio: 0.7,
        gain: 0.22,
        attack: 0.0025,
      });
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: cueStart,
        duration: 0.075,
        startFreq: 523.25 * p,
        gain: 0.21,
        attack: 0.004,
      });
      engine.scheduleTone(voice, {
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

export function scheduleQuack(engine: SfxEngine, 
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
      const end1 = scheduleQuackSyllable(voice, profile, {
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
      engine.scheduleTone(voice, {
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
      const end1 = scheduleQuackSyllable(voice, profile, {
        startTime,
        duration: dur,
        pitchMul: baseJitter * 1.07,
        formantScale: 1.06,
        qScale: 1.02,
        gain: gain * 0.92,
        tailRise: true,
      });
      engine.scheduleTone(voice, {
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
        const end = scheduleQuackSyllable(voice, profile, {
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
      engine.scheduleNoise(voice, {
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
        const end = scheduleQuackSyllable(voice, profile, {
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

      const end1 = scheduleQuackSyllable(voice, profile, {
        startTime,
        duration: dur1,
        pitchMul: baseJitter * 1.0,
        formantScale: 1.02,
        qScale: 0.96,
        gain: gain * 0.86,
        tailRise: true,
      });

      const end2 = scheduleQuackSyllable(voice, profile, {
        startTime: t2,
        duration: dur2,
        pitchMul: baseJitter * 1.2,
        formantScale: 1.12,
        qScale: 1.0,
        gain: gain * 0.96,
        tailRise: true,
      });

      // Joyful melodic chirp crown
      engine.scheduleTone(voice, {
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
export function scheduleQuackSyllable(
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
