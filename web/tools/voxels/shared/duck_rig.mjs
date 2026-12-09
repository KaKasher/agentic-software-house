/**
 * Shared Base Yellow Duck 3D Voxel Rig.
 *
 * Synthesizes the canonical yellow duck body, articulated wings, webbed feet,
 * chunky bill, cylindrical curved-surface expressions, and outline-free FX,
 * plus clean attachment hooks for colleague-specific accessories (caps, glasses,
 * bows, headphones, headsets, ties, etc.).
 */
import { clamp, smoothstep, rotX, rotY, rotZ, dotLight, pruneFloatingSpecks } from './voxel_core.mjs';

export const DUCK_SPEC = Object.freeze({
  voxW: 96,
  voxL: 96,
  voxH: 120,
  cx: 47.5,
  cy: 47.5,
  canvasW: 256,
  canvasH: 144,
  zMidRef: 49.0, // shared vertical reference across bare & capped ducks so body height stays locked!
  bodyPivotZ: 33.0,
  headPivotY: 1.6,
  headPivotZ: 55.5,
  head: Object.freeze({
    cx: 0.0,
    cy: 1.6,
    cz: 68.0,
    rx: 18.4,
    ry: 17.8,
    rz: 15.6,
  }),
});

export const DEFAULT_ACTIONS = ['idle', 'walk', 'swim', 'jump', 'wave', 'code', 'think', 'talk', 'sleep'];

export function createBodyShaders(idx) {
  function shadeYellow(nx, ny, nz, yLocal, zLocal) {
    const ndl = dotLight(nx, ny, nz);
    // Warm sunlit cream highlight patch on front upper chest
    if (ny > 0.62 && zLocal > 28 && zLocal < 42 && Math.abs(nx) < 0.48 && ndl > 0.45) return idx.Y_CREAM;
    if (ndl > 0.50) return idx.Y_LIGHT;
    if (ndl > -0.18) return idx.Y_CORE;
    if (ndl > -0.55) return idx.Y_SHADOW;
    return idx.Y_DEEP;
  }

  function shadeOrange(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.42) return idx.O_LIGHT;
    if (ndl > -0.18) return idx.O_CORE;
    if (ndl > -0.54) return idx.O_SHADOW;
    return idx.O_DEEP;
  }

  return { shadeYellow, shadeOrange };
}

/**
 * Cylindrical curved-surface facial expression mapping (fofr.ai method).
 * Strictly symmetric left/right eyes placed cleanly below headwear brim line.
 */
export function sampleFaceExpression(expr, lx, ly, lz, headR, idx) {
  if (ly <= 2.0) return 0; // front hemisphere only
  const theta = Math.atan2(lx, ly);
  const u = theta * headR;
  const au = Math.abs(u);
  const v = lz;

  // Cute pale-cream cheek highlight patches outside & below eyes
  if (au >= 11.2 && au <= 14.8 && v >= -4.2 && v <= -1.4) {
    return idx.Y_CREAM;
  }

  // Symmetrical eye centers at au = 8.4, v = +0.6
  const eu = au - 8.4;
  const ev = v - 0.6;

  if (expr === 'open') {
    if (eu >= -3.6 && eu <= 3.8 && ev >= 1.2 && ev <= 2.9) return idx.INK;
    if (eu >= 2.8 && eu <= 4.3 && ev >= 1.9 && ev <= 3.0) return idx.INK;
    if (eu >= -3.0 && eu <= 3.0 && ev >= -2.3 && ev < 1.2) {
      const pe = eu + 0.15;
      if ((pe * pe) / 3.4 + ((ev - 0.05) * (ev - 0.05)) / 3.2 <= 1.0) {
        if (Math.abs(eu - 0.55) < 0.78 && Math.abs(ev - 0.35) < 0.78) {
          return idx.W_PURE;
        }
        return idx.INK;
      }
      return idx.W_MID;
    }
    return 0;
  }

  if (expr === 'blink') {
    const curve = -0.12 * eu * eu;
    if (eu >= -3.4 && eu <= 3.4 && Math.abs(ev - curve) <= 0.95) return idx.INK;
    return 0;
  }

  if (expr === 'crouch') {
    const tilt = 0.28 * eu;
    if (eu >= -3.4 && eu <= 3.4 && Math.abs(ev - (0.6 + tilt)) <= 1.05) return idx.INK;
    if (eu >= -2.3 && eu <= 2.3 && ev >= -1.7 && ev < (-0.2 + tilt)) {
      return Math.abs(eu) < 1.2 ? idx.INK : idx.W_MID;
    }
    return 0;
  }

  if (expr === 'sparkle') {
    const r2 = (eu / 3.2) ** 2 + ((ev - 0.1) / 3.1) ** 2;
    if (r2 <= 1.0) {
      if (Math.hypot(eu + 1.0, ev - 1.1) < 1.05) return idx.W_PURE;
      if (Math.hypot(eu - 1.2, ev + 0.9) < 0.72) return idx.W_PURE;
      if (ev < -1.6 && Math.abs(eu) < 2.2) return idx.W_MID;
      return idx.INK;
    }
    return 0;
  }

  if (expr === 'happy') {
    const arch = 1.6 - 0.22 * eu * eu;
    if (eu >= -3.4 && eu <= 3.4 && Math.abs(ev - arch) <= 1.05) return idx.INK;
    return 0;
  }

  if (expr === 'focus') {
    // Sharp determined coder / reviewer eyes with crisp CRT glint
    if (eu >= -3.6 && eu <= 3.8 && ev >= 0.7 && ev <= 2.5) return idx.INK;
    if (eu >= 2.6 && eu <= 4.3 && ev >= 1.4 && ev <= 2.6) return idx.INK;
    if (eu >= -3.0 && eu <= 3.0 && ev >= -2.1 && ev < 0.7) {
      const pe = eu + 0.1;
      if ((pe * pe) / 3.2 + ((ev + 0.35) * (ev + 0.35)) / 2.6 <= 1.0) {
        if (Math.abs(eu - 0.5) < 0.8 && Math.abs(ev + 0.1) < 0.75) return idx.W_PURE;
        return idx.INK;
      }
      return idx.W_MID;
    }
    return 0;
  }

  if (expr === 'think') {
    // Pondering upward-gazing eyes (subtle thoughtful brow, looking slightly up-right at ideas!)
    if (eu >= -3.6 && eu <= 3.8 && ev >= 1.3 && ev <= 2.9) return idx.INK;
    if (eu >= -3.0 && eu <= 3.0 && ev >= -2.1 && ev < 1.3) {
      const pe = eu - 0.55;
      const pv = ev - 0.55;
      if ((pe * pe) / 3.0 + (pv * pv) / 2.7 <= 1.0) {
        if (Math.abs(eu - 0.9) < 0.78 && Math.abs(ev - 0.85) < 0.78) return idx.W_PURE;
        return idx.INK;
      }
      return idx.W_MID;
    }
    return 0;
  }

  if (expr === 'sleep') {
    // Peaceful downward-curved closed eyes (U U) for dozing / napping
    const uCurve = -1.1 + 0.18 * eu * eu;
    if (eu >= -3.5 && eu <= 3.5 && Math.abs(ev - uCurve) <= 1.0) return idx.INK;
    // Tiny cute outer eyelash tick
    if (eu >= 3.1 && eu <= 4.3 && Math.abs(ev - (uCurve + 0.4)) <= 0.7) return idx.INK;
    return 0;
  }

  return 0;
}

/**
 * Per-frame 16-frame periodic animation pose solver.
 * Frame 15 wraps seamlessly back into frame 0.
 */
export function getPose(action, frame) {
  const t = frame / 16;
  const ph = t * Math.PI * 2;
  const pose = {
    bodyDz: 0, bodyDy: 0, bodyPitch: 0, bodyRoll: 0, bodyYaw: 0,
    squashX: 1, squashZ: 1,
    headPitch: 0, headRoll: 0, headYaw: 0, headDz: 0,
    billOpen: 0,
    capBounceZ: 0, capTiltPitch: 0,
    tailWag: 0, tailPitch: 0,
    wingL: { raise: 0, spread: 0, roll: 0, shDy: 0, shDz: 0 },
    wingR: { raise: 0, spread: 0, roll: 0, shDy: 0, shDz: 0 },
    legL: { dy: 0, dz: 0, footPitch: 0, tuckedBack: false },
    legR: { dy: 0, dz: 0, footPitch: 0, tuckedBack: false },
    expr: 'open',
    dustPhase: -1,
    swimPhase: -1,
  };

  if (action === 'idle') {
    const breath = Math.sin(ph);
    pose.bodyDz = 0.8 * breath;
    pose.squashZ = 1 + 0.018 * breath;
    pose.squashX = 1 - 0.012 * breath;
    pose.headDz = 0.45 * Math.sin(ph - 0.5);
    pose.headPitch = 0.03 * Math.sin(ph - 0.4);
    pose.headRoll = 0.035 * Math.sin(ph);
    pose.capBounceZ = 0.35 * Math.sin(ph - 0.9);
    pose.tailWag = 0.11 * Math.sin(ph * 2);
    pose.wingL.spread = 0.04 + 0.04 * breath;
    pose.wingR.spread = 0.04 + 0.04 * breath;
    if (frame === 8 || frame === 9) pose.expr = 'blink';
  } else if (action === 'walk') {
    const sL = Math.sin(ph);
    const cL = Math.cos(ph);
    const sR = -sL;
    const cR = -cL;
    pose.legL.dy = 6.8 * sL;
    pose.legL.dz = Math.max(0, cL) * 5.2;
    pose.legL.footPitch = 0.28 * Math.max(0, cL) - 0.14 * sL;

    pose.legR.dy = 6.8 * sR;
    pose.legR.dz = Math.max(0, cR) * 5.2;
    pose.legR.footPitch = 0.28 * Math.max(0, cR) - 0.14 * sR;

    const bounce = Math.abs(Math.sin(ph));
    pose.bodyDz = 1.8 * bounce - 0.4;
    pose.bodyRoll = 0.10 * sL;
    pose.bodyYaw = 0.075 * sL;
    pose.bodyPitch = 0.05 + 0.03 * Math.cos(ph * 2);
    pose.headRoll = -0.055 * sL;
    pose.headYaw = -0.04 * sL;
    pose.capBounceZ = 0.65 * Math.sin(ph * 2 - 0.7);
    pose.tailWag = 0.24 * sL;
    pose.wingL.spread = 0.16 + 0.12 * Math.max(0, -sL);
    pose.wingL.raise = 0.14 * Math.max(0, -sL);
    pose.wingR.spread = 0.16 + 0.12 * Math.max(0, -sR);
    pose.wingR.raise = 0.14 * Math.max(0, -sR);
  } else if (action === 'swim') {
    pose.swimPhase = t;
    const bob = Math.sin(ph);
    pose.bodyDz = 2.0 + 1.5 * bob;
    pose.bodyPitch = 0.07 + 0.045 * Math.cos(ph);
    pose.bodyRoll = 0.08 * Math.sin(ph);
    pose.headPitch = -0.07 - 0.03 * Math.cos(ph);
    pose.headRoll = -0.045 * Math.sin(ph);
    pose.capBounceZ = 0.45 * Math.sin(ph - 0.6);
    pose.tailWag = 0.18 * Math.sin(ph * 2);
    pose.tailPitch = 0.14 + 0.06 * bob;

    pose.wingL.spread = 0.14 + 0.07 * Math.sin(ph);
    pose.wingR.spread = 0.14 - 0.07 * Math.sin(ph);
    pose.wingL.raise = 0.08 + 0.06 * Math.cos(ph);
    pose.wingR.raise = 0.08 - 0.06 * Math.cos(ph);

    const pL = ph;
    const pR = ph + Math.PI;
    const sL = Math.sin(pL), cL = Math.cos(pL);
    const sR = Math.sin(pR), cR = Math.cos(pR);

    pose.legL.tuckedBack = true;
    pose.legL.dy = -5.5 + 7.0 * sL;
    pose.legL.dz = 6.6 + 3.4 * cL;
    pose.legL.footPitch = -0.65 + 0.35 * cL - 0.25 * sL;

    pose.legR.tuckedBack = true;
    pose.legR.dy = -5.5 + 7.0 * sR;
    pose.legR.dz = 6.6 + 3.4 * cR;
    pose.legR.footPitch = -0.65 + 0.35 * cR - 0.25 * sR;

    if (frame === 10 || frame === 11) pose.expr = 'blink';
  } else if (action === 'jump') {
    if (frame <= 3) {
      const k = Math.sin((frame / 3) * (Math.PI * 0.5));
      pose.bodyDz = -5.0 * k;
      pose.squashZ = 1 - 0.16 * k;
      pose.squashX = 1 + 0.11 * k;
      pose.bodyPitch = 0.14 * k;
      pose.headPitch = -0.10 * k;
      pose.wingL.spread = 0.32 * k;
      pose.wingR.spread = 0.32 * k;
      pose.wingL.raise = -0.18 * k;
      pose.wingR.raise = -0.18 * k;
      pose.expr = frame >= 1 ? 'crouch' : 'open';
    } else if (frame <= 10) {
      const u = (frame - 3.5) / 7.5;
      const arc = Math.sin(u * Math.PI);
      pose.bodyDz = 13.5 * arc;
      const stretch = frame === 4 ? 0.13 : frame === 5 ? 0.07 : 0.0;
      pose.squashZ = 1 + stretch;
      pose.squashX = 1 - stretch * 0.55;
      pose.bodyPitch = -0.10 * Math.cos(u * Math.PI);
      pose.capBounceZ = 1.6 * Math.max(0, Math.sin((u - 0.12) * Math.PI));
      pose.capTiltPitch = -0.10 * arc;
      const tuck = smoothstep(0.1, 0.5, arc);
      pose.legL.dz = 13.5 * arc + 4.8 * tuck;
      pose.legR.dz = 13.5 * arc + 4.8 * tuck;
      pose.legL.dy = -3.0 * tuck;
      pose.legR.dy = -3.0 * tuck;
      pose.legL.footPitch = 0.45 * tuck;
      pose.legR.footPitch = 0.45 * tuck;
      const flapOsc = Math.sin((frame - 4) * 1.45);
      pose.wingL.spread = 0.78 + 0.22 * flapOsc;
      pose.wingR.spread = 0.78 + 0.22 * flapOsc;
      pose.wingL.raise = 0.52 + 0.38 * flapOsc;
      pose.wingR.raise = 0.52 + 0.38 * flapOsc;
      pose.wingL.roll = 0.35 * arc;
      pose.wingR.roll = 0.35 * arc;
      pose.tailPitch = -0.16 * arc;
      pose.expr = (frame >= 5 && frame <= 9) ? 'sparkle' : 'open';
    } else if (frame <= 13) {
      const k = frame === 11 ? 1.0 : frame === 12 ? 0.65 : 0.30;
      pose.bodyDz = -4.5 * k;
      pose.squashZ = 1 - 0.15 * k;
      pose.squashX = 1 + 0.11 * k;
      pose.bodyPitch = 0.11 * k;
      pose.capBounceZ = -1.2 * k;
      pose.wingL.spread = 0.48 * k;
      pose.wingR.spread = 0.48 * k;
      pose.wingL.raise = 0.15 * k;
      pose.wingR.raise = 0.15 * k;
      pose.dustPhase = (frame - 11) / 2.4;
      pose.expr = frame === 11 ? 'crouch' : 'open';
    } else {
      const k = frame === 14 ? 0.25 : 0.08;
      pose.bodyDz = 0.8 * k;
      pose.wingL.spread = 0.10 * k;
      pose.wingR.spread = 0.10 * k;
    }
  } else if (action === 'wave') {
    const raise = smoothstep(0, 3, frame) * (1 - smoothstep(12, 15, frame));
    const waveOsc = Math.sin((frame - 3) * 1.25) * raise;
    pose.bodyDz = 1.0 * raise + 0.4 * Math.abs(waveOsc);
    pose.bodyRoll = 0.09 * raise;
    pose.headRoll = 0.12 * raise - 0.04 * waveOsc;
    pose.headYaw = -0.06 * raise;
    pose.headPitch = -0.08 * raise;
    pose.capTiltPitch = -0.06 * raise;
    pose.tailWag = 0.26 * Math.sin(ph * 3) * raise;

    pose.wingL.spread = 1.15 * raise + 0.20 * waveOsc;
    pose.wingL.raise = 1.48 * raise + 0.34 * waveOsc;
    pose.wingL.roll = 0.55 * raise + 0.25 * waveOsc;

    pose.wingR.spread = 0.18 * raise;
    pose.wingR.raise = -0.05 * raise;

    if (frame >= 3 && frame <= 12) pose.expr = 'happy';
  } else if (action === 'code') {
    // Perched & hunched eagerly FORWARD (-pitch!) over a chunky keyboard, alternating rapid wing taps!
    const tap = Math.sin(ph * 4);        // 4 crisp alternating keystrokes per 16-frame loop
    const groove = Math.cos(ph * 2);
    pose.bodyDz = -2.2 + 0.55 * Math.abs(groove);
    pose.bodyPitch = -0.14 - 0.025 * Math.sin(ph * 2); // leans FORWARD toward keyboard!
    pose.bodyRoll = 0.03 * Math.sin(ph * 2);
    pose.squashZ = 0.96 + 0.015 * Math.abs(groove);
    pose.squashX = 1.03 - 0.01 * Math.abs(groove);

    // Focused head leveled slightly up from hunched torso to read the CRT screen
    pose.headPitch = 0.06 + 0.035 * Math.sin(ph * 2);
    pose.headYaw = 0.09 * Math.sin(ph);
    pose.headRoll = -0.03 * Math.sin(ph);
    pose.capBounceZ = 0.30 * Math.abs(groove);
    pose.tailWag = 0.16 * Math.sin(ph * 2);

    // Feet neatly perched forward
    pose.legL.dy = 3.2;
    pose.legR.dy = 3.2;
    pose.legL.footPitch = 0.10;
    pose.legR.footPitch = 0.10;

    // Both wings reaching clearly forward & slightly wide of the chest so BOTH tapping wings pop in 360°!
    const liftL = Math.max(0, tap);
    const liftR = Math.max(0, -tap);
    pose.wingL.shDy = 5.4;
    pose.wingL.shDz = 1.0;
    pose.wingL.spread = -2.98 - 0.08 * liftL;
    pose.wingL.raise = -0.22 + 0.58 * liftL;
    pose.wingL.roll = 0.42 - 0.15 * liftL;

    pose.wingR.shDy = 5.4;
    pose.wingR.shDz = 1.0;
    pose.wingR.spread = -2.98 - 0.08 * liftR;
    pose.wingR.raise = -0.22 + 0.58 * liftR;
    pose.wingR.roll = 0.42 - 0.15 * liftR;

    pose.expr = frame === 12 ? 'blink' : 'focus';
  } else if (action === 'think') {
    // Classic pondering / code-review pose: slight lean back (+pitch), head tilted UP gazing thoughtfully,
    // left wing (bill-side in Iso SE!) raised up to the chin/bill so the pondering silhouette pops cleanly!
    const sway = Math.sin(ph);
    const tapChin = Math.sin(ph * 2);
    pose.bodyDz = -0.4 + 0.65 * sway;
    pose.bodyPitch = 0.06 + 0.02 * sway;
    pose.bodyRoll = -0.06 + 0.02 * Math.cos(ph);
    pose.headRoll = 0.14 + 0.025 * sway;         // tilts head thoughtfully toward raised wing!
    pose.headPitch = 0.11 + 0.03 * Math.cos(ph); // gazes slightly UP in thought
    pose.headYaw = 0.08 + 0.08 * Math.sin(ph);
    pose.capTiltPitch = 0.04;
    pose.capBounceZ = 0.25 * sway;
    pose.tailWag = 0.06 * sway;

    // Left wing raised clear of chest right up under the orange bill/chin with gentle pondering taps!
    pose.wingL.shDy = 5.2;
    pose.wingL.shDz = 3.2;
    pose.wingL.spread = -3.22;
    pose.wingL.raise = 0.96 + 0.14 * tapChin;
    pose.wingL.roll = 0.42 + 0.08 * tapChin;

    // Right wing tucked calmly against flank (clean asymmetric silhouette!)
    pose.wingR.spread = 0.08;
    pose.wingR.raise = -0.06 + 0.03 * sway;

    pose.expr = (frame === 9 || frame === 10) ? 'blink' : 'think';
  } else if (action === 'talk') {
    // Animated quack-talk / handoff / peer discussion with bright articulated opening orange bill!
    const syl1 = Math.max(0, Math.sin(ph * 3));
    const sylMod = 0.70 + 0.30 * Math.sin(ph + 0.4);
    pose.billOpen = 0.32 * Math.pow(syl1, 0.75) * sylMod;

    const bob = Math.abs(Math.sin(ph * 2));
    pose.bodyDz = 0.9 * bob;
    pose.bodyYaw = 0.09 * Math.sin(ph);
    pose.bodyRoll = 0.055 * Math.sin(ph * 2);
    pose.bodyPitch = -0.04 + 0.05 * syl1;
    pose.headYaw = 0.12 * Math.sin(ph + 0.3);
    pose.headPitch = 0.10 * syl1; // tilts bill enthusiastically UP as it quacks!
    pose.headRoll = -0.06 * Math.sin(ph);
    pose.capBounceZ = 0.55 * syl1;
    pose.tailWag = 0.26 * Math.sin(ph * 2);

    // Expressive alternating outward+forward wing gestures clearly outside torso silhouette!
    const gL = 0.5 + 0.5 * Math.sin(ph * 2);
    const gR = 0.5 + 0.5 * Math.sin(ph * 2 + Math.PI);
    pose.wingL.shDy = 3.2 * gL;
    pose.wingL.shDz = 1.2 * gL;
    pose.wingL.spread = -2.25 - 0.38 * gL;
    pose.wingL.raise = 0.25 + 0.52 * gL;
    pose.wingL.roll = 0.35 + 0.20 * gL;

    pose.wingR.shDy = 3.2 * gR;
    pose.wingR.shDz = 1.2 * gR;
    pose.wingR.spread = -2.25 - 0.38 * gR;
    pose.wingR.raise = 0.25 + 0.52 * gR;
    pose.wingR.roll = 0.35 + 0.20 * gR;

    if (frame >= 5 && frame <= 7) pose.expr = 'happy';
    else if (frame === 14) pose.expr = 'blink';
    else pose.expr = 'open';
  } else if (action === 'sleep') {
    // Cozy dozing / napping cycle: deep slow belly breathing + FORWARD/DOWNWARD sleepy head nod!
    const breath = Math.sin(ph);
    // Sleepy nod: gently droops further forward/down (-pitch!) and softly bobs back up
    const droop = Math.sin(ph - 0.5);
    pose.bodyDz = -3.4 + 1.05 * breath;
    pose.squashZ = 0.93 + 0.032 * breath;
    pose.squashX = 1.06 - 0.024 * breath;
    pose.bodyPitch = -0.10 - 0.03 * droop;  // gently slumped FORWARD!
    pose.bodyRoll = 0.04 * Math.cos(ph);

    pose.headDz = -2.2 + 0.45 * breath;
    pose.headPitch = -0.22 - 0.09 * droop;  // head nods cozily DOWNWARD toward chest!
    pose.headRoll = 0.16 + 0.03 * Math.cos(ph);
    pose.capTiltPitch = -0.06 - 0.03 * droop;
    pose.capBounceZ = 0.25 * breath;

    pose.tailPitch = -0.18;
    pose.tailWag = 0.03 * breath;

    // Wings drooped low and relaxed
    pose.wingL.spread = 0.06 + 0.03 * breath;
    pose.wingL.raise = -0.14;
    pose.wingR.spread = 0.06 + 0.03 * breath;
    pose.wingR.raise = -0.14;

    pose.expr = 'sleep';
  }

  return pose;
}

/**
 * Synthesize one complete 3D indexed voxel frame for the base yellow duck
 * plus any ordered list of modular colleague accessories.
 */
export function buildDuckFrame({ action, frame, palSpec, accessories = [] }) {
  const { voxW: VOX_W, voxL: VOX_L, voxH: VOX_H, cx: CX, cy: CY } = DUCK_SPEC;
  const { idx, fxStart } = palSpec;
  const { shadeYellow, shadeOrange } = createBodyShaders(idx);
  const vox = new Uint8Array(VOX_W * VOX_L * VOX_H);
  const pose = getPose(action, frame);

  const setVox = (ix, iy, iz, val) => {
    if (ix < 0 || ix >= VOX_W || iy < 0 || iy >= VOX_L || iz < 0 || iz >= VOX_H) return;
    vox[(iz * VOX_L + iy) * VOX_W + ix] = val;
  };
  const setVoxIfEmpty = (ix, iy, iz, val) => {
    if (ix < 0 || ix >= VOX_W || iy < 0 || iy >= VOX_L || iz < 0 || iz >= VOX_H) return;
    const p = (iz * VOX_L + iy) * VOX_W + ix;
    if (vox[p] === 0) vox[p] = val;
  };

  const BODY_PIVOT_Z = DUCK_SPEC.bodyPivotZ;
  function worldToBody(wx, wy, wz) {
    let x = wx, y = wy - pose.bodyDy, z = wz - BODY_PIVOT_Z - pose.bodyDz;
    [x, y, z] = rotZ(x, y, z, -pose.bodyYaw);
    [x, y, z] = rotY(x, y, z, -pose.bodyRoll);
    [x, y, z] = rotX(x, y, z, -pose.bodyPitch);
    return [x / pose.squashX, y / (1 + (pose.squashX - 1) * 0.7), z / pose.squashZ + BODY_PIVOT_Z];
  }

  const HEAD_PIV_Y = DUCK_SPEC.headPivotY;
  const HEAD_PIV_Z = DUCK_SPEC.headPivotZ;
  function worldToHead(wx, wy, wz) {
    const [bx, by, bz] = worldToBody(wx, wy, wz);
    let x = bx, y = by - HEAD_PIV_Y, z = bz - HEAD_PIV_Z - pose.headDz;
    [x, y, z] = rotZ(x, y, z, -pose.headYaw);
    [x, y, z] = rotY(x, y, z, -pose.headRoll);
    [x, y, z] = rotX(x, y, z, -pose.headPitch);
    return [x, y + HEAD_PIV_Y, z + HEAD_PIV_Z];
  }

  // --- 1. LEGS & WEBBED FEET ---
  for (const side of [-1, 1]) {
    const leg = side < 0 ? pose.legL : pose.legR;
    const hipX = side * 9.4;
    const hipY = leg.tuckedBack ? -6.5 : -1.5;
    const hipZ = 19.0;
    const footBaseZ = leg.dz;
    const footCenterY = -1.5 + leg.dy;

    const ankleX = hipX;
    const ankleY = footCenterY - 1.5;
    const ankleZ = footBaseZ + 3.0;
    const topX = hipX * (0.92 + 0.08 * pose.squashX);
    const topY = hipY + pose.bodyDy;
    const topZ = Math.max(ankleZ + 3.0, hipZ + pose.bodyDz);

    // 1a. Leg shaft
    const minZ = Math.max(0, Math.floor(footBaseZ) - 1);
    const maxZ = Math.min(VOX_H - 1, Math.ceil(topZ) + 2);
    for (let iz = minZ; iz <= maxZ; iz++) {
      const f = clamp((iz - ankleZ) / Math.max(1, topZ - ankleZ), 0, 1);
      const cxL = ankleX + (topX - ankleX) * f;
      const cyL = ankleY + (topY - ankleY) * f;
      const rLeg = 2.9 + 0.35 * f;
      const ix0 = Math.floor(CX + cxL - rLeg - 1), ix1 = Math.ceil(CX + cxL + rLeg + 1);
      const iy0 = Math.floor(CY + cyL - rLeg - 1), iy1 = Math.ceil(CY + cyL + rLeg + 1);
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const dx = (ix - CX) - cxL;
          const dy = (iy - CY) - cyL;
          if (dx * dx + dy * dy <= rLeg * rLeg) {
            const d = Math.hypot(dx, dy) || 1;
            const c = iz > topZ - 3.5 ? idx.O_SHADOW : shadeOrange(dx / d, dy / d, 0.15);
            setVox(ix, iy, iz, c);
          }
        }
      }
    }

    // 1b. Splayed 3-toed flat webbed duck foot
    const fMinX = Math.floor(CX + ankleX - 12), fMaxX = Math.ceil(CX + ankleX + 12);
    const fMinY = Math.floor(CY + ankleY - 12), fMaxY = Math.ceil(CY + ankleY + 18);
    const fMinZ = Math.max(0, Math.floor(ankleZ - 11)), fMaxZ = Math.min(VOX_H - 1, Math.ceil(ankleZ + 11));
    for (let iz = fMinZ; iz <= fMaxZ; iz++) {
      for (let iy = fMinY; iy <= fMaxY; iy++) {
        for (let ix = fMinX; ix <= fMaxX; ix++) {
          let lx = (ix - CX) - ankleX;
          let ly = (iy - CY) - ankleY;
          let lz = iz - (ankleZ - 1.5);
          [lx, ly, lz] = rotX(lx, ly, lz, -leg.footPitch);
          [lx, ly, lz] = rotZ(lx, ly, lz, -side * 0.12);

          if (ly < -3.8 || ly > 13.5 || lz < -1.8 || lz > 2.4) continue;
          const u = clamp((ly + 3.2) / 15.8, 0, 1);
          const halfW = 3.0 + 4.1 * Math.pow(u, 0.85);
          if (Math.abs(lx) > halfW) continue;
          const toeWave = Math.cos((lx / Math.max(1, halfW)) * Math.PI * 2.0);
          const maxLen = 11.8 + 1.3 * Math.max(0, toeWave) - 0.12 * lx * lx / 8.5;
          if (ly > maxLen) continue;
          const topH = 2.2 * (1 - 0.45 * u) - 0.04 * lx * lx / Math.max(1, halfW);
          if (lz > topH) continue;

          const nz = lz > topH - 0.9 ? 0.85 : -0.35;
          const col = lz < -0.5 ? idx.O_SHADOW : shadeOrange(lx / 8, ly / 13, nz);
          setVox(ix, iy, iz, col);
        }
      }
    }
  }

  // --- 2. PLUMP DUCK TORSO, NECK & UPTURNED TAIL ---
  for (let iz = 10; iz <= 70; iz++) {
    for (let iy = 6; iy <= 82; iy++) {
      for (let ix = 14; ix <= 81; ix++) {
        const [bx, by, bz] = worldToBody(ix - CX, iy - CY, iz);

        const ty = (by + 2.8) / 22.8;
        const tx = bx / 21.0;
        const tz = (bz - 33.2) / 18.0;
        const pear = 1.0 + 0.10 * clamp(-tz, -0.8, 0.8) + 0.06 * clamp(ty, -0.5, 0.8);
        const torsoDist = (tx / pear) ** 2 + (ty / pear) ** 2 + tz * tz;

        const nyNorm = (by - 1.3) / 12.0;
        const nxNorm = bx / 12.4;
        const neckInside = (bz >= 44 && bz <= 63) && (nxNorm * nxNorm + nyNorm * nyNorm <= 1.0);

        let tailInside = false;
        let tailN = [0, -0.8, 0.5];
        if (by < -11 && bz >= 26 && bz <= 59) {
          const s = clamp((bz - 28.0) / 28.0, 0, 1);
          const wagX = Math.sin(pose.tailWag) * s * 4.8;
          const tailYCenter = -17.0 - 12.5 * Math.pow(s, 0.72) + Math.sin(pose.tailPitch) * s * 4.2;
          const tailW = 14.5 * Math.pow(1 - s, 0.78) + 1.2;
          const tailThick = 8.4 * Math.pow(1 - s, 0.72) + 1.3;
          const dtx = (bx - wagX) / tailW;
          const dty = (by - tailYCenter) / tailThick;
          if (dtx * dtx + dty * dty <= 1.0) {
            tailInside = true;
            tailN = [dtx * 0.5, dty * 0.7 - 0.3, 0.55];
          }
        }

        if (torsoDist <= 1.0 || neckInside || tailInside) {
          let nx, ny, nz;
          if (torsoDist <= 1.0) { nx = tx; ny = ty; nz = tz; }
          else if (tailInside) { [nx, ny, nz] = tailN; }
          else { nx = nxNorm; ny = nyNorm; nz = 0.15; }
          const len = Math.hypot(nx, ny, nz) || 1;
          nx /= len; ny /= len; nz /= len;
          let col = shadeYellow(nx, ny, nz, by, bz);
          if (tailInside && by < -20 && bz < 44 && Math.abs(bx) < 10.5) {
            col = bz < 36 ? idx.Y_SHADOW : idx.Y_CORE;
          }
          if (neckInside && bz >= 48 && bz <= 53 && by > 4) col = idx.Y_SHADOW;
          setVox(ix, iy, iz, col);
        }
      }
    }
  }

  // --- 3. ARTICULATED SCALLOPED WINGS ---
  for (const side of [-1, 1]) {
    const wCfg = side < 0 ? pose.wingL : pose.wingR;
    const shX = side * 18.4;
    const shY = 3.8 + (wCfg.shDy || 0);
    const shZ = 38.5 + (wCfg.shDz || 0);

    const zLo = 12, zHi = Math.min(VOX_H - 1, Math.ceil(shZ + 38 + pose.bodyDz));
    const xLo = side < 0 ? 1 : Math.floor(CX + 2);
    const xHi = side < 0 ? Math.ceil(CX - 2) : VOX_W - 2;
    const yHi = wCfg.shDy ? 88 : 80;

    for (let iz = zLo; iz <= zHi; iz++) {
      for (let iy = 8; iy <= yHi; iy++) {
        for (let ix = xLo; ix <= xHi; ix++) {
          const [bx, by, bz] = worldToBody(ix - CX, iy - CY, iz);
          let lx = bx - shX;
          let ly = by - shY;
          let lz = bz - shZ;

          [lx, ly, lz] = rotZ(lx, ly, lz, side * wCfg.spread);
          [lx, ly, lz] = rotX(lx, ly, lz, wCfg.raise);
          [lx, ly, lz] = rotY(lx, ly, lz, -side * wCfg.roll);

          const ox = side * lx;
          if (ox < -2.8 || ox > 7.5 || ly < -23.5 || ly > 6.5 || lz < -14.5 || lz > 7.0) continue;

          const s = clamp((5.5 - ly) / 27.5, 0, 1);
          const featherNotch = s > 0.62 ? 0.14 * Math.sin(lz * 0.90) : 0;
          const uY = (ly + 7.2) / 14.2;
          const uZ = (lz + 3.4 - 2.0 * s) / (9.8 * (1 - 0.24 * s));
          const uX = (ox - 1.8) / (4.8 * (1 - 0.34 * s));
          const d2 = uX * uX + uY * uY + uZ * uZ - featherNotch;

          if (d2 <= 1.0) {
            const len = Math.hypot(uX * side, uY, uZ) || 1;
            let nx = (uX * side) / len, ny = uY / len, nz = uZ / len;
            [nx, ny, nz] = rotY(nx, ny, nz, side * wCfg.roll);
            [nx, ny, nz] = rotX(nx, ny, nz, -wCfg.raise);
            [nx, ny, nz] = rotZ(nx, ny, nz, -side * wCfg.spread);
            let col = shadeYellow(nx, ny, nz, by, bz);
            if (ox > 3.2 && s > 0.50 && s < 0.92 && Math.abs(Math.sin((lz + 2.5) * 0.80)) > 0.90) {
              col = idx.Y_SHADOW;
            }
            setVox(ix, iy, iz, col);
          }
        }
      }
    }
  }

  // --- 4. CHUNKY ROUND HEAD + CYLINDRICAL FACIAL EXPRESSIONS ---
  const { cy: HEAD_CY, cz: HEAD_CZ, rx: HEAD_RX, ry: HEAD_RY, rz: HEAD_RZ } = DUCK_SPEC.head;

  for (let iz = 45; iz <= 96; iz++) {
    for (let iy = 18; iy <= 78; iy++) {
      for (let ix = 16; ix <= 79; ix++) {
        const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
        const dx = hx / HEAD_RX;
        const dy = (hy - HEAD_CY) / HEAD_RY;
        const dz = (hz - HEAD_CZ) / HEAD_RZ;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 <= 1.0) {
          const len = Math.hypot(dx, dy, dz) || 1;
          const nx = dx / len, ny = dy / len, nz = dz / len;
          let col = shadeYellow(nx, ny, nz, hy, hz);

          if (d2 > 0.62) {
            const faceCol = sampleFaceExpression(pose.expr, hx, hy - HEAD_CY, hz - HEAD_CZ, HEAD_RX, idx);
            if (faceCol !== 0) col = faceCol;
          }
          setVox(ix, iy, iz, col);
        }
      }
    }
  }

  // --- 5. BOLD CHUNKY SCULPTED ORANGE DUCK BILL (with articulated jaw when pose.billOpen > 0) ---
  if (pose.billOpen <= 0.001) {
    for (let iz = 48; iz <= 80; iz++) {
      for (let iy = 50; iy <= 90; iy++) {
        for (let ix = 24; ix <= 71; ix++) {
          const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
          const by = hy - 14.5;
          if (by < -1.5 || by > 19.8) continue;
          const u = clamp(by / 18.8, 0, 1);
          const halfW = 10.8 * (1 - 0.34 * Math.pow(u, 1.35));
          const xNorm = hx / halfW;
          if (Math.abs(xNorm) > 1.0) continue;
          const tipCurve = 18.5 - 3.8 * xNorm * xNorm;
          if (by > tipCurve) continue;

          const upperZ = 66.0 - 2.6 * Math.pow(u, 0.65) + 0.8 * Math.sin(u * Math.PI) - 1.2 * xNorm * xNorm;
          const lowerZ = 58.2 + 1.3 * Math.pow(u, 1.4) + 1.3 * xNorm * xNorm;
          if (hz < lowerZ || hz > upperZ) continue;

          const zMid = 0.5 * (upperZ + lowerZ);
          const zNorm = (hz - zMid) / Math.max(0.5, 0.5 * (upperZ - lowerZ));
          const len = Math.hypot(xNorm * 0.65, 0.45 + 0.4 * u, zNorm) || 1;
          let col = shadeOrange((xNorm * 0.65) / len, (0.45 + 0.4 * u) / len, zNorm / len);

          if (hz > upperZ - 1.3 && Math.abs(Math.abs(hx) - 3.3) < 1.0 && Math.abs(by - 4.8) < 1.0) {
            col = idx.O_DEEP;
          }
          const mouthZ = 60.9 + 0.95 * xNorm * xNorm - 0.4 * (1 - u);
          if (Math.abs(hz - mouthZ) < 0.72 && (by > tipCurve - 2.4 || Math.abs(xNorm) > 0.70)) {
            col = idx.O_DEEP;
          }
          if (hz < lowerZ + 1.3) col = idx.O_SHADOW;

          setVox(ix, iy, iz, col);
        }
      }
    }
  } else {
    const HINGE_Y = 14.5;
    const HINGE_Z = 60.8;
    const upperTilt = pose.billOpen * 0.32;
    const lowerTilt = pose.billOpen;

    for (let iz = 42; iz <= 84; iz++) {
      for (let iy = 50; iy <= 92; iy++) {
        for (let ix = 24; ix <= 71; ix++) {
          const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
          let col = 0;

          // 5a. Upper bill (pitched slightly upward)
          {
            const [, uy, uz] = rotX(hx, hy - HINGE_Y, hz - HINGE_Z, -upperTilt);
            const by = uy;
            const hzU = uz + HINGE_Z;
            if (by >= -1.5 && by <= 19.8) {
              const u = clamp(by / 18.8, 0, 1);
              const halfW = 10.8 * (1 - 0.34 * Math.pow(u, 1.35));
              const xNorm = hx / halfW;
              const tipCurve = 18.5 - 3.8 * xNorm * xNorm;
              if (Math.abs(xNorm) <= 1.0 && by <= tipCurve) {
                const upperZ = 66.0 - 2.6 * Math.pow(u, 0.65) + 0.8 * Math.sin(u * Math.PI) - 1.2 * xNorm * xNorm;
                const mouthZ = 60.9 + 0.95 * xNorm * xNorm - 0.4 * (1 - u);
                if (hzU >= mouthZ && hzU <= upperZ) {
                  const zNorm = clamp((hzU - mouthZ) / Math.max(0.5, upperZ - mouthZ), 0, 1);
                  const len = Math.hypot(xNorm * 0.65, 0.45 + 0.4 * u, zNorm) || 1;
                  col = shadeOrange((xNorm * 0.65) / len, (0.45 + 0.4 * u) / len, zNorm / len);
                  if (hzU > upperZ - 1.3 && Math.abs(Math.abs(hx) - 3.3) < 1.0 && Math.abs(by - 4.8) < 1.0) {
                    col = idx.O_DEEP;
                  }
                  if (hzU < mouthZ + 0.85) col = idx.O_DEEP;
                }
              }
            }
          }

          // 5b. Lower bill (hinged downward with bright bold orange outer lip so jaw reads crisply!)
          if (col === 0) {
            const [, ly, lz] = rotX(hx, hy - HINGE_Y, hz - HINGE_Z, lowerTilt);
            const by = ly;
            const hzL = lz + HINGE_Z;
            if (by >= -1.5 && by <= 18.6) {
              const u = clamp(by / 18.8, 0, 1);
              const halfW = 10.4 * (1 - 0.35 * Math.pow(u, 1.35));
              const xNorm = hx / halfW;
              const tipCurve = 17.8 - 3.8 * xNorm * xNorm;
              if (Math.abs(xNorm) <= 1.0 && by <= tipCurve) {
                const lowerZ = 57.6 + 1.2 * Math.pow(u, 1.4) + 1.2 * xNorm * xNorm;
                const mouthZ = 60.9 + 0.95 * xNorm * xNorm - 0.4 * (1 - u);
                if (hzL >= lowerZ && hzL <= mouthZ) {
                  const isInnerFloor = hzL > mouthZ - 1.1 && by < tipCurve - 2.2 && Math.abs(xNorm) < 0.72;
                  if (isInnerFloor) col = idx.O_DEEP;
                  else if (hzL < lowerZ + 1.0) col = idx.O_SHADOW;
                  else col = shadeOrange(xNorm * 0.65, 0.6 + 0.3 * u, 0.25);
                }
              }
            }
          }

          // 5c. Recessed dark inner mouth throat cavity (strictly inside lip walls!)
          if (col === 0) {
            const by = hy - HINGE_Y;
            if (by >= -1.0 && by <= 7.2) {
              const u = clamp(by / 18.8, 0, 1);
              const halfW = 6.2 * (1 - 0.35 * u);
              if (Math.abs(hx) <= halfW) {
                const topCav = HINGE_Z + 0.3 + by * Math.tan(upperTilt);
                const botCav = HINGE_Z - 0.4 - by * Math.tan(lowerTilt);
                if (hz >= botCav && hz <= topCav) {
                  col = by < 3.5 ? idx.INK : idx.O_DEEP;
                }
              }
            }
          }

          if (col !== 0) setVox(ix, iy, iz, col);
        }
      }
    }
  }

  // --- 6. MODULAR COLLEAGUE ACCESSORIES ---
  if (accessories.length > 0) {
    const accCtx = {
      vox,
      setVox,
      setVoxIfEmpty,
      worldToBody,
      worldToHead,
      pose,
      spec: DUCK_SPEC,
      head: DUCK_SPEC.head,
      idx,
      dotLight,
      rotX,
      rotY,
      rotZ,
      clamp,
    };
    for (const acc of accessories) {
      acc.render(accCtx);
    }
  }

  // --- 7. OUTLINE-FREE FX (Jump dust puffs & Swim waterline ripples) ---
  if (pose.dustPhase >= 0) {
    const dp = pose.dustPhase;
    const radius = 15.5 + 11.5 * dp;
    const puffR = 3.5 * (1 - 0.36 * dp);
    const puffZ = 2.4 + 3.0 * dp;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2 + 0.35;
      const px = Math.cos(a) * radius;
      const py = Math.sin(a) * (radius * 0.85) + 1.5;
      const pz = puffZ + (k % 2) * 1.2;
      for (let dz = -4; dz <= 4; dz++) {
        for (let dy = -4; dy <= 4; dy++) {
          for (let dx = -4; dx <= 4; dx++) {
            if (dx * dx + dy * dy + dz * dz <= puffR * puffR) {
              setVoxIfEmpty(
                Math.round(CX + px + dx),
                Math.round(CY + py + dy),
                Math.round(pz + dz),
                dz > 0 ? idx.FX_DUST_HI : idx.FX_DUST_LO
              );
            }
          }
        }
      }
    }
  }

  if (pose.swimPhase >= 0) {
    const sp = pose.swimPhase;
    const waterZ = 21;
    for (let iy = 8; iy < VOX_L - 8; iy++) {
      for (let ix = 8; ix < VOX_W - 8; ix++) {
        const rx = (ix - CX) / 21.5;
        const ry = (iy - CY + 2.0) / 24.5;
        const d = Math.hypot(rx, ry);
        if (d >= 0.88 && d <= 1.07) {
          const ang = Math.atan2(ry, rx);
          const wave = Math.sin(ang * 6 - sp * Math.PI * 2);
          if (wave > -0.4) {
            setVoxIfEmpty(ix, iy, waterZ, wave > 0.35 ? idx.FX_WATER_FOAM : idx.FX_WATER_AQUA);
          }
        }
      }
    }
    for (let ring = 0; ring < 2; ring++) {
      const rp = (sp + ring * 0.5) % 1.0;
      const radX = 22.5 + 12.5 * rp;
      const radY = 25.0 + 13.0 * rp;
      const wakeShiftY = -4.5 * rp;
      const col = rp < 0.35 ? idx.FX_WATER_FOAM : rp < 0.72 ? idx.FX_WATER_AQUA : idx.FX_WATER_TEAL;
      for (let iy = 4; iy < VOX_L - 4; iy++) {
        for (let ix = 4; ix < VOX_W - 4; ix++) {
          const rx = (ix - CX) / radX;
          const ry = (iy - (CY + wakeShiftY) + 2.0) / radY;
          const dist = Math.hypot(rx, ry);
          if (Math.abs(dist - 1.0) * radX <= 1.35) {
            const ang = Math.atan2(ry, rx);
            const shimmer = Math.sin(ang * 5 + sp * Math.PI * 2 + ring * 2.1);
            if (shimmer > -0.35) {
              setVoxIfEmpty(ix, iy, waterZ, shimmer > 0.55 ? idx.FX_WATER_FOAM : col);
              if (shimmer > 0.75) setVoxIfEmpty(ix, iy, waterZ + 1, idx.FX_WATER_FOAM);
            }
          }
        }
      }
    }
    for (let k = 0; k < 6; k++) {
      const side = (k % 2 === 0 ? -1 : 1);
      const baseOff = side < 0 ? 0.70 : 0.20;
      const dp = ((sp - baseOff + 1.0 + Math.floor(k / 2) * 0.14) % 1.0);
      if (dp > 0.65) continue;
      const u = dp / 0.65;
      const sx = side * (8.2 + 4.8 * u);
      const sy = -19.5 - 12.5 * u;
      const sz = waterZ + 1.0 + 4.8 * Math.sin(u * Math.PI);
      const rDrop = u < 0.65 ? 1.55 : 1.05;
      for (let dz = -2; dz <= 2; dz++) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (dx * dx + dy * dy + dz * dz <= rDrop * rDrop) {
              setVoxIfEmpty(
                Math.round(CX + sx + dx),
                Math.round(CY + sy + dy),
                Math.round(sz + dz),
                dz >= 0 ? idx.FX_WATER_FOAM : idx.FX_WATER_AQUA
              );
            }
          }
        }
      }
    }
  }

  // --- 8. 26-CONNECTED SPECK PRUNING ---
  pruneFloatingSpecks(vox, { voxW: VOX_W, voxL: VOX_L, voxH: VOX_H, fxStart });
  return vox;
}
