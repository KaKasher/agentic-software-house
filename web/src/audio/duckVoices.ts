/**
 * Per-colleague stylized duck voice profiles for Duck Software House.
 *
 * Each profile parameterizes the resonant formant-swept quack and melodic
 * chirp synthesis in `SfxSynth`, giving every teammate a distinct, warm,
 * toybox-friendly voice without any external audio assets.
 */

export interface DuckVoiceProfile {
  /** Fundamental vocal pitch in Hz. */
  baseFreq: number;
  /** Starting nasal bandpass formant cutoff in Hz at syllable attack. */
  formantStart: number;
  /** Peak open-beak bandpass formant cutoff in Hz. */
  formantPeak: number;
  /** Closing-beak bandpass formant cutoff in Hz. */
  formantEnd: number;
  /** Bandpass filter resonance (Q) controlling nasal focus. */
  q: number;
  /** Base syllable duration in seconds. */
  duration: number;
  /** Melodic accent pitch in Hz for chirps, waves, and acks. */
  chirpPitch: number;
  /** Fractional pitch inflection / bounce depth (0 = deadpan, ~0.15 = lively). */
  wobble: number;
  /** Emphasizes punchier, slightly ruffled vocal character when true. */
  feisty: boolean;
}

const ROSTER_DUCK_VOICES: Readonly<Record<string, Readonly<DuckVoiceProfile>>> = {
  // Energetic API worker: bright, snappy mid-high bouncy pop-quack
  'michal-taczka': {
    baseFreq: 345,
    formantStart: 920,
    formantPeak: 2050,
    formantEnd: 1180,
    q: 3.6,
    duration: 0.088,
    chirpPitch: 698,
    wobble: 0.13,
    feisty: false,
  },

  // Chill UI/UX duck with headphones: warm, rounded melodic chirp-quack
  'jan-pieprzyca': {
    baseFreq: 285,
    formantStart: 760,
    formantPeak: 1620,
    formantEnd: 940,
    q: 2.8,
    duration: 0.115,
    chirpPitch: 587,
    wobble: 0.11,
    feisty: false,
  },

  // Warm dependable backend/systems engineer: friendly, bright-warm musical quack
  'zaneta-zaba': {
    baseFreq: 375,
    formantStart: 880,
    formantPeak: 1920,
    formantEnd: 1120,
    q: 3.2,
    duration: 0.098,
    chirpPitch: 740,
    wobble: 0.12,
    feisty: false,
  },

  // Feisty veteran debugger: punchy, slightly gruff lower quack
  'marek-marucha': {
    baseFreq: 215,
    formantStart: 640,
    formantPeak: 1480,
    formantEnd: 780,
    q: 4.3,
    duration: 0.092,
    chirpPitch: 466,
    wobble: 0.16,
    feisty: true,
  },

  // Calm, sharp Team Lead: crisp, poised mid-clear chirp-quack
  'ewa-borsuk': {
    baseFreq: 325,
    formantStart: 840,
    formantPeak: 1840,
    formantEnd: 1080,
    q: 3.5,
    duration: 0.09,
    chirpPitch: 659,
    wobble: 0.07,
    feisty: false,
  },

  // Dry skeptical PR reviewer: lower, drier deadpan "hmm-quack"
  'tomek-wrobel': {
    baseFreq: 205,
    formantStart: 600,
    formantPeak: 1220,
    formantEnd: 680,
    q: 3.9,
    duration: 0.118,
    chirpPitch: 415,
    wobble: 0.035,
    feisty: false,
  },
};

/** 32-bit FNV-1a hash for deterministic procedural voice generation. */
function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic pseudo-random step (mulberry32-style) returning [0, 1). */
function nextUnit(seed: number): [number, number] {
  let t = (seed + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return [value, (seed + 0x9e3779b9) >>> 0];
}

function lerp(min: number, max: number, t: number): number {
  return min + (max - min) * t;
}

function deriveFallbackVoice(duckId: string): DuckVoiceProfile {
  let seed = hashString(duckId || 'duck-default');
  let u0: number;
  let u1: number;
  let u2: number;
  let u3: number;
  let u4: number;
  let u5: number;
  let u6: number;

  [u0, seed] = nextUnit(seed);
  [u1, seed] = nextUnit(seed);
  [u2, seed] = nextUnit(seed);
  [u3, seed] = nextUnit(seed);
  [u4, seed] = nextUnit(seed);
  [u5, seed] = nextUnit(seed);
  [u6, seed] = nextUnit(seed);

  const baseFreq = Math.round(lerp(225, 375, u0));
  const formantStart = Math.round(lerp(660, 930, u1));
  const formantPeak = Math.round(formantStart + lerp(680, 1120, u2));
  const formantEnd = Math.round(formantStart + lerp(90, 260, u3));

  return {
    baseFreq,
    formantStart,
    formantPeak,
    formantEnd,
    q: Number(lerp(2.8, 4.1, u4).toFixed(2)),
    duration: Number(lerp(0.088, 0.118, u5).toFixed(3)),
    chirpPitch: Math.round(lerp(470, 740, (u0 * 0.65 + u6 * 0.35))),
    wobble: Number(lerp(0.05, 0.14, u6).toFixed(3)),
    feisty: false,
  };
}

/**
 * Look up the vocal profile for a roster colleague ID, falling back to a
 * deterministic cozy profile for any unknown or future colleague ID.
 */
export function getDuckVoice(duckId: string): DuckVoiceProfile {
  const known = ROSTER_DUCK_VOICES[duckId];
  if (known) {
    return { ...known };
  }
  return deriveFallbackVoice(duckId);
}
