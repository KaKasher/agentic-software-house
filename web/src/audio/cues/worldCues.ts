import type { BubbleKind, ScenarioPreset } from "../../types/studio";
import { clamp } from "../../utils/math";
import type { DuckVoiceProfile } from "../duckVoices";
import { SfxEngine, jitter, type VoiceSession } from "../sfxEngine";
import { scheduleQuackSyllable } from "./duckQuackCues";

/** Musical studio scenario transition cues. */
export function playScenarioSting(engine: SfxEngine, preset: ScenarioPreset): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  // Unified gentle jitter keeps intervals musically pure while staying organic.
  const p = jitter(0.02);

  switch (preset) {
    case 'sandbox': {
      // Cozy warm 2-note major 6th marimba chime (C5 - A5)
      engine.scheduleMarimbaNote(voice, 523.25 * p, now, 0.22, 0.3);
      engine.scheduleMarimbaNote(voice, 880.0 * p, now + 0.095, 0.26, 0.32);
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
        engine.scheduleTone(voice, {
          type: 'sine',
          startTime: t,
          duration: isLast ? 0.18 : 0.085,
          startFreq: freq * 0.93,
          endFreq: freq,
          freqRampRatio: 0.22,
          gain: isLast ? 0.3 : 0.24,
          attack: 0.003,
        });
        engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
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
      const confettiEnd = scheduleConfetti(engine, voice, now, 0.34);
      const notes = [523.25, 659.25, 783.99, 987.77, 1046.5];
      let fanfareEnd = now;
      for (let i = 0; i < notes.length; i++) {
        const t = now + 0.04 + i * 0.064;
        const isFinal = i === notes.length - 1;
        const dur = isFinal ? 0.34 : 0.14;
        engine.scheduleMarimbaNote(voice, notes[i] * p, t, dur, isFinal ? 0.3 : 0.23);
        fanfareEnd = Math.max(fanfareEnd, t + dur);
      }
      voice.finalize(Math.max(confettiEnd, fanfareEnd) + 0.04);
      return;
    }

    case 'pond_break': {
      // Watery bloop + sunny relaxed pentatonic ripple (G4 - A4 - C5 - D5)
      const splashEnd = scheduleSplashInternal(engine, voice, true, now, 0.28);
      const notes = [392.0, 440.0, 523.25, 587.33];
      let rippleEnd = now;
      for (let i = 0; i < notes.length; i++) {
        const t = now + 0.075 + i * 0.082;
        const dur = i === notes.length - 1 ? 0.28 : 0.21;
        engine.scheduleMarimbaNote(voice, notes[i] * p, t, dur, 0.24);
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

/** Pond splash: rich splash + water-drop bloop on entry; lighter wet drip on exit. */
export function playSplash(engine: SfxEngine, enteringWater: boolean, gain = 0.34, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const endTime = scheduleSplashInternal(engine, 
    voice,
    enteringWater,
    now,
    clamp(gain, 0, 1.3),
  );
  voice.finalize(endTime + 0.02);
}

/** Soap-bubble pop with an icon-matched playful tail per bubble kind. */
export function playBubblePop(engine: SfxEngine, kind: BubbleKind, gain = 0.26, pan = 0): void {
  if (kind === 'none') return;

  const voice = engine.beginVoice(pan);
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

  engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now + 0.026,
        duration: 0.085,
        startFreq: 783.99 * p,
        gain: g * 0.62,
        attack: 0.003,
      });
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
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
      endTime = scheduleQuackSyllable(voice, miniAngryProfile, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now + 0.022,
        duration: 0.068,
        startFreq: 1380 * p,
        endFreq: 1365 * p,
        gain: g * 0.56,
        attack: 0.0015,
      });
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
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
      engine.scheduleNoise(voice, {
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
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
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
export function playJumpBoing(engine: SfxEngine, pitchScale = 1, gain = 0.32, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = clamp(pitchScale, 0.5, 2.0, 1) * jitter(0.04);
  const g = clamp(gain, 0, 1.3, 0.32);

  // Primary elastic spring sweep with playful bounce vibrato
  engine.scheduleTone(voice, {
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
  engine.scheduleTone(voice, {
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
export function playEspressoBrew(engine: SfxEngine, gain = 0.28, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.04);
  const g = clamp(gain, 0, 1.2);

  // Cozy steam hiss swelling softly (~265ms)
  engine.scheduleNoise(voice, {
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
    engine.scheduleTone(voice, {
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
export function playConfettiBurst(engine: SfxEngine, gain = 0.42): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const endTime = scheduleConfetti(engine, voice, now, clamp(gain, 0, 1.3));
  voice.finalize(endTime + 0.03);
}

/** 2-4 very quiet, warm chunky 90s mechanical keyboard clacks. */
export function playKeyClackBurst(engine: SfxEngine, gain = 0.18, pan = 0): void {
  const voice = engine.beginVoice(pan);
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
    engine.scheduleTone(voice, {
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
    engine.scheduleNoise(voice, {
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
export function playWaddleTap(engine: SfxEngine, inWater: boolean, gain = 0.16, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.05);
  const g = clamp(gain, 0, 1.0);

  if (inWater) {
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.046,
      startFreq: 315 * p,
      endFreq: 540 * p,
      freqRampRatio: 0.74,
      gain: g * 0.5,
      attack: 0.004,
    });
    engine.scheduleNoise(voice, {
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
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.026,
      startFreq: 195 * p,
      endFreq: 112 * p,
      freqRampRatio: 0.78,
      gain: g * 0.56,
      attack: 0.002,
    });
    engine.scheduleNoise(voice, {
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

function scheduleSplashInternal(engine: SfxEngine, 
  voice: VoiceSession,
  enteringWater: boolean,
  startTime: number,
  gain: number,
): number {
  const p = jitter(0.045);

  if (enteringWater) {
    // Filtered noise splash
    engine.scheduleNoise(voice, {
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
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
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
  engine.scheduleNoise(voice, {
    startTime,
    duration: 0.068,
    gain: gain * 0.32,
    attack: 0.004,
    filterType: 'bandpass',
    freqStart: 2200 * p,
    freqEnd: 1350 * p,
    q: 1.6,
  });
  engine.scheduleTone(voice, {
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

function scheduleConfetti(engine: SfxEngine, voice: VoiceSession, startTime: number, gain: number): number {
  const p = jitter(0.03);

  // Party-popper "fwip" upward launch
  engine.scheduleTone(voice, {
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
  engine.scheduleTone(voice, {
    type: 'sine',
    startTime: popAt,
    duration: 0.052,
    startFreq: 295 * p,
    endFreq: 94 * p,
    freqRampRatio: 0.72,
    gain: gain * 0.56,
    attack: 0.002,
  });
  engine.scheduleNoise(voice, {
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

    engine.scheduleTone(voice, {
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
