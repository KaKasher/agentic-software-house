import type { FloorStyle } from "../../types/studio";
import { clamp } from "../../utils/math";
import { SfxEngine, jitter } from "../sfxEngine";

/** Snappy upward bubble-pop + soft woody transient for tactile buttons. */
export function playButtonPop(engine: SfxEngine, pitchScale = 1, gain = 0.42, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = clamp(pitchScale, 0.45, 2.2, 1) * jitter(0.04);
  const g = clamp(gain, 0, 1.4, 0.42);

  // Upward bubble-pop body
  engine.scheduleTone(voice, {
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
  engine.scheduleTone(voice, {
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
  engine.scheduleNoise(voice, {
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
export function playSoftTick(engine: SfxEngine, pitchScale = 1, gain = 0.22, pan = 0): void {
  const voice = engine.beginVoice(pan);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = clamp(pitchScale, 0.5, 2.2, 1) * jitter(0.045);
  const g = clamp(gain, 0, 1.2, 0.22);

  engine.scheduleTone(voice, {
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

  engine.scheduleNoise(voice, {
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
export function playCardOpen(engine: SfxEngine, ): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.03);

  // Subtle paper slide
  engine.scheduleNoise(voice, {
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
  engine.scheduleTone(voice, {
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
  engine.scheduleTone(voice, {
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
export function playCardClose(engine: SfxEngine, ): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.03);

  // Gentle paper tuck
  engine.scheduleNoise(voice, {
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
  engine.scheduleTone(voice, {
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
  engine.scheduleTone(voice, {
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
export function playCameraSnap(engine: SfxEngine, ): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.035);

  // Filtered air whoosh
  engine.scheduleNoise(voice, {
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
  engine.scheduleNoise(voice, {
    startTime: clickAt,
    duration: 0.018,
    gain: 0.23,
    attack: 0.0015,
    filterType: 'bandpass',
    freqStart: 2850 * p,
    freqEnd: 1900 * p,
    q: 2.5,
  });

  engine.scheduleTone(voice, {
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
  engine.scheduleTone(voice, {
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
export function playFloorKnock(engine: SfxEngine, style: FloorStyle): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.04);

  switch (style) {
    case 'oak_plank': {
      // Warm hollow marimba / wood knock (~195 -> 120Hz)
      engine.scheduleTone(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.048,
        startFreq: 540 * p,
        endFreq: 455 * p,
        freqRampRatio: 0.65,
        gain: 0.17,
        attack: 0.002,
      });
      engine.scheduleNoise(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.088,
        startFreq: 785 * p,
        endFreq: 775 * p,
        gain: 0.25,
        attack: 0.0018,
      });
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.064,
        startFreq: 1485 * p,
        endFreq: 1465 * p,
        gain: 0.18,
        attack: 0.0015,
      });
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.032,
        startFreq: 2320 * p,
        gain: 0.065,
        attack: 0.0015,
      });
      engine.scheduleNoise(voice, {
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
      engine.scheduleTone(voice, {
        type: 'sine',
        startTime: now,
        duration: 0.108,
        startFreq: 148 * p,
        endFreq: 84 * p,
        freqRampRatio: 0.62,
        gain: 0.44,
        attack: 0.003,
      });
      engine.scheduleTone(voice, {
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
      engine.scheduleNoise(voice, {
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
export function playZoomPip(engine: SfxEngine, dir: 1 | -1 | 0, gain = 0.3): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.035);
  const g = clamp(gain, 0, 1.2);

  if (dir === 1) {
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.044,
      startFreq: 440 * p,
      endFreq: 523.25 * p,
      freqRampRatio: 0.7,
      gain: g * 0.85,
      attack: 0.0025,
    });
    engine.scheduleTone(voice, {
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
export function playPauseToggle(engine: SfxEngine, paused: boolean): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.03);

  if (paused) {
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.125,
      startFreq: 340 * p,
      endFreq: 625 * p,
      freqRampRatio: 0.68,
      gain: 0.32,
      attack: 0.004,
    });
    engine.scheduleTone(voice, {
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
export function playSpeedPip(engine: SfxEngine, speed: number): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.035);

  if (speed < 0.75) {
    // 0.5x mellow low glide
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.04,
      startFreq: 620 * p,
      endFreq: 830 * p,
      freqRampRatio: 0.7,
      gain: 0.25,
      attack: 0.0025,
    });
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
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
export function playFollowPin(engine: SfxEngine, following: boolean): void {
  const voice = engine.beginVoice(0);
  if (!voice) return;

  const now = voice.ctx.currentTime;
  const p = jitter(0.03);

  if (following) {
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now,
      duration: 0.072,
      startFreq: 587.33 * p,
      endFreq: 587.33 * p,
      gain: 0.24,
      attack: 0.003,
    });
    engine.scheduleTone(voice, {
      type: 'sine',
      startTime: now + 0.048,
      duration: 0.125,
      startFreq: 880 * p,
      endFreq: 880 * p,
      gain: 0.28,
      attack: 0.003,
    });
    engine.scheduleTone(voice, {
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
    engine.scheduleTone(voice, {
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
