/**
 * Modular Team-Lead Boom-Mic Headset + Crisp White Collar & Navy/Gold Necktie
 * accessories for colleague duck Ewa Borsuk (`ewa-headset-tie`).
 *
 * Mounts cleanly onto the shared Base Yellow Duck voxel rig (web/assets/shared/)
 * without modifying any base body colors, bill, eyes, or feet.
 */
import { createDuckPalette } from '../../../shared/palette.mjs';

export const EWA_HEADSET_TIE_PALETTE = createDuckPalette({
  // Bridged hue-shifted deep navy cloth + gunmetal slate metallic + burnished gold + active mic LED
  // Core (10) + Whites (3) + Accessories (9) + FX (5) = 27 colors (<= 28 budget)
  accessorySwatches: [
    // Deep authoritative team-lead navy ramp (necktie + headset accent)
    { key: 'NAVY_HI',     rgba: [64, 102, 168, 255],  crease: 'NAVY_SHADOW' }, // #4066A8
    { key: 'NAVY_CORE',   rgba: [34, 58, 118, 255],   crease: 'NAVY_SHADOW' }, // #223A76
    { key: 'NAVY_SHADOW', rgba: [22, 36, 76, 255],    crease: 'INK' },         // #16244C
    // Sleek gunmetal slate-steel & matte charcoal foam (headset band, earcup, boom, capsule)
    { key: 'SLATE_HI',    rgba: [138, 158, 186, 255], crease: 'SLATE_MID' },   // #8A9EBA
    { key: 'SLATE_MID',   rgba: [74, 88, 114, 255],   crease: 'SLATE_DARK' },  // #4A5872
    { key: 'SLATE_DARK',  rgba: [38, 42, 62, 255],    crease: 'INK' },         // #262A3E
    // Burnished antique-gold tie stripe & earpiece accent (distinct from yellow duck feathers)
    { key: 'GOLD_HI',     rgba: [236, 186, 74, 255],  crease: 'GOLD_LO' },     // #ECBA4A
    { key: 'GOLD_LO',     rgba: [176, 120, 32, 255],  crease: 'Y_DEEP' },      // #B07820
    // Active comms mic status LED pixel
    { key: 'LED_LIVE',    rgba: [68, 242, 174, 255],  crease: 'LED_LIVE' },    // #44F2AE
  ],
});

function makeShaders(idx, dotLight) {
  function shadeNavy(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.56) return idx.NAVY_HI;
    if (ndl > -0.10) return idx.NAVY_CORE;
    return idx.NAVY_SHADOW;
  }

  function shadeSlate(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.50) return idx.SLATE_HI;
    if (ndl > -0.12) return idx.SLATE_MID;
    return idx.SLATE_DARK;
  }

  function shadeWhite(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.62) return idx.W_PURE;
    if (ndl > -0.14) return idx.W_MID;
    return idx.W_SHADE;
  }

  function shadeGold(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    return ndl > 0.12 ? idx.GOLD_HI : idx.GOLD_LO;
  }

  return { shadeNavy, shadeSlate, shadeWhite, shadeGold };
}

/**
 * Exact front surface Y of the shared base duck's torso + neck in worldToBody space.
 * Matches duck_rig.mjs pear-torso & neck cylinder so the tie hugs cleanly with zero pinholes.
 */
function getBodyFrontY(bx, bz, clamp) {
  let ySurf = -1e9;
  if (bz >= 44 && bz <= 63) {
    const nx = bx / 12.4;
    if (nx * nx < 1.0) {
      ySurf = Math.max(ySurf, 1.3 + 12.0 * Math.sqrt(1 - nx * nx));
    }
  }
  const tz = (bz - 33.2) / 18.0;
  if (tz * tz < 1.0) {
    const remZ = 1.0 - tz * tz;
    const tx = bx / 21.0;
    let ty = Math.sqrt(Math.max(0, remZ));
    for (let it = 0; it < 3; it++) {
      const pear = 1.0 + 0.10 * clamp(-tz, -0.8, 0.8) + 0.06 * clamp(ty, -0.5, 0.8);
      const inside = remZ - (tx / pear) ** 2;
      if (inside <= 0) {
        ty = -999;
        break;
      }
      ty = pear * Math.sqrt(inside);
    }
    if (ty > -900) {
      ySurf = Math.max(ySurf, -2.8 + 22.8 * ty);
    }
  }
  return ySurf;
}

/**
 * Piece 1: Crisp Folded White Shirt Collar + Navy/Gold-Stripe Necktie (worldToBody).
 */
export const collarTieAccessory = {
  id: 'ewa-collar-tie',
  render({ setVox, worldToBody, spec, idx, dotLight, clamp }) {
    const { cx: CX, cy: CY, voxH: VOX_H } = spec;
    const { shadeNavy, shadeWhite, shadeGold } = makeShaders(idx, dotLight);

    // Pre-cache neck center matching duck_rig.mjs
    const NECK_CY = 1.3;
    const NECK_RX = 12.4;
    const NECK_RY = 12.0;

    for (let iz = 16; iz <= Math.min(VOX_H - 1, 76); iz++) {
      for (let iy = 22; iy <= 84; iy++) {
        for (let ix = 22; ix <= 73; ix++) {
          const [bx, by, bz] = worldToBody(ix - CX, iy - CY, iz);
          if (bz < 26.0 || bz > 53.5 || Math.abs(bx) > 17.5 || by < -15.5 || by > 26.5) continue;

          // --- 1A. NAVY NECKTIE (Windsor knot + tapered chest blade + subtle diagonal gold stripe) ---
          // Evaluated first so the knot cleanly sits in front of the collar V-opening.
          if (by > 7.0 && Math.abs(bx) <= 4.3 && bz >= 26.8 && bz <= 49.4) {
            const ySurf = getBodyFrontY(bx, bz, clamp);
            if (ySurf > 0) {
              // Tidy Windsor knot at throat (bz = 44.6 .. 48.9)
              if (bz >= 44.6 && bz <= 48.9) {
                const u = clamp((bz - 44.6) / 4.3, 0, 1);
                const knotHalfW = 1.78 + 1.12 * Math.pow(u, 0.82);
                if (Math.abs(bx) <= knotHalfW) {
                  const xFrac = bx / knotHalfW;
                  const dome = Math.sqrt(Math.max(0, 1.0 - 0.55 * xFrac * xFrac));
                  const proud = 2.15 + 0.85 * dome * Math.sin(u * Math.PI * 0.85 + 0.22);
                  if (by >= ySurf - 1.2 && by <= ySurf + proud) {
                    const nx = xFrac * 0.62;
                    const nz = (u - 0.55) * 0.50;
                    const ny = Math.sqrt(Math.max(0.1, 1.0 - nx * nx - nz * nz));
                    let col = shadeNavy(nx, ny, nz);
                    // Crisp lower knot dimple & strong contrast against white collar
                    if (u < 0.24 && Math.abs(bx) < 0.85) col = idx.NAVY_SHADOW;
                    else if (u < 0.14) col = idx.NAVY_SHADOW;
                    else if (col === idx.NAVY_HI && u > 0.72 && bx > -0.3) col = idx.NAVY_CORE;
                    setVox(ix, iy, iz, col);
                    continue;
                  }
                }
              }

              // Tapered tie blade hugging curved chest (bz = 27.0 .. 45.2)
              if (bz >= 27.0 && bz <= 45.2) {
                let bladeHalfW;
                if (bz >= 32.0) {
                  const s = clamp((45.2 - bz) / 13.2, 0, 1);
                  bladeHalfW = 1.75 + 2.05 * Math.pow(s, 0.88);
                } else {
                  const t = clamp((bz - 27.0) / 5.0, 0, 1);
                  bladeHalfW = 3.80 * t;
                }
                if (bladeHalfW > 0.2 && Math.abs(bx) <= bladeHalfW) {
                  const xFrac = bx / bladeHalfW;
                  const edgeBevel = 1.0 - 0.24 * xFrac * xFrac;
                  const proud = 2.05 * edgeBevel;
                  if (by >= ySurf - 1.0 && by <= ySurf + proud) {
                    // Approximate outward normal of the curved chest + subtle tie edge bevel
                    const yDx = getBodyFrontY(bx + 0.6, bz, clamp) - getBodyFrontY(bx - 0.6, bz, clamp);
                    const yDz = getBodyFrontY(bx, bz + 0.6, clamp) - getBodyFrontY(bx, bz - 0.6, clamp);
                    let nx = -yDx / 1.2 + xFrac * 0.28;
                    let ny = 1.0;
                    let nz = -yDz / 1.2;
                    const len = Math.hypot(nx, ny, nz) || 1;
                    nx /= len; ny /= len; nz /= len;

                    // Single subtle crisp diagonal burnished-gold stripe across the navy tie blade
                    const stripeDist = Math.abs(bx * 0.66 + (bz - 36.2) * 0.75);
                    const isGoldStripe = stripeDist <= 0.70 && bz < 43.2 && bz > 29.2;

                    let col;
                    if (isGoldStripe) {
                      col = shadeGold(nx, ny, nz);
                    } else {
                      col = shadeNavy(nx, ny, nz);
                      // Subtle shadow tucked directly beneath the Windsor knot & on far right bevel
                      if (bz > 43.8) col = idx.NAVY_SHADOW;
                      else if (xFrac > 0.68 && col === idx.NAVY_CORE) col = idx.NAVY_SHADOW;
                    }
                    setVox(ix, iy, iz, col);
                    continue;
                  }
                }
              }
            }
          }

          // --- 1B. CRISP WHITE FOLDED SHIRT COLLAR (bz = 44.5 .. 52.0) ---
          if (bz >= 44.4 && bz <= 52.2) {
            const dx = bx / NECK_RX;
            const dy = (by - NECK_CY) / NECK_RY;
            const r = Math.hypot(dx, dy);
            if (r >= 0.86 && r <= 1.34) {
              const ang = Math.atan2(bx, by - NECK_CY); // 0 = front throat, +-PI = back of neck
              const absAng = Math.abs(ang);

              // Standing inner neckband wrapping cleanly around neck base
              const bandTop = 51.6 - 0.8 * Math.max(0, Math.cos(ang));
              const bandBot = 47.6 - 0.5 * Math.max(0, Math.cos(ang));
              const inBand = bz >= bandBot && bz <= bandTop && r >= 0.88 && r <= 1.11;

              // Outer folded collar flaps with sharp pointed front tips framing the Windsor knot
              const flapTop = 51.5 - 0.7 * Math.max(0, Math.cos(ang));
              let flapBot = 47.7;
              let inFrontGap = false;

              if (absAng < 0.76) {
                // V-opening around knot + crisp angled front collar points peaking at |ang| ~ 0.35
                const tipPeak = 0.35;
                if (absAng < tipPeak) {
                  const vFrac = clamp((absAng - 0.15) / (tipPeak - 0.15), 0, 1);
                  if (absAng < 0.15) {
                    inFrontGap = true;
                  } else {
                    flapBot = 48.5 - 3.6 * vFrac;
                  }
                } else {
                  const oFrac = clamp((absAng - tipPeak) / (0.76 - tipPeak), 0, 1);
                  flapBot = 44.9 + 2.8 * oFrac;
                }
              }

              let inFlap = false;
              let isFoldEdge = false;
              if (!inFrontGap && bz >= flapBot && bz <= flapTop) {
                const foldProg = clamp((flapTop - bz) / Math.max(1.2, flapTop - flapBot), 0, 1);
                // Tailored outward flare sitting neatly on shoulders & upper chest
                const frontBoost = absAng < 0.76 ? 0.05 * (1 - absAng / 0.76) : 0;
                const rOuter = 1.11 + (0.11 + frontBoost) * Math.pow(foldProg, 0.74);
                const rInner = Math.max(0.92, rOuter - 0.18);
                if (r >= rInner && r <= rOuter) {
                  inFlap = true;
                  isFoldEdge = bz < flapBot + 0.9;
                }
              }

              if (inFlap || inBand) {
                const len = Math.hypot(dx, dy) || 1;
                const nx = (dx / len) * 0.90;
                const ny = (dy / len) * 0.90;
                const nz = inFlap ? (bz > flapTop - 1.1 ? 0.65 : 0.25) : 0.35;
                let col = shadeWhite(nx, ny, nz);
                // Crisp fold-hem shading & soft under-chin shadow on inner band
                if (isFoldEdge) col = idx.W_SHADE;
                else if (inBand && !inFlap && by > 2.0 && bz > bandTop - 1.4) col = idx.W_SHADE;
                setVox(ix, iy, iz, col);
              }
            }
          }
        }
      }
    }
  },
};

/**
 * Evaluate cubic Bezier point P(t).
 */
function cubicBezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const b0 = u * u * u;
  const b1 = 3 * u * u * t;
  const b2 = 3 * u * t * t;
  const b3 = t * t * t;
  return [
    b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0],
    b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1],
    b0 * p0[2] + b1 * p1[2] + b2 * p2[2] + b3 * p3[2],
  ];
}

// Pre-sample curved boom-mic spline in head-local coordinates (centered relative to head + bounceZ)
const BOOM_P0 = [19.8, 3.0, 65.4];   // anchored solidly inside lower-front right earcup
const BOOM_P1 = [19.3, 10.6, 63.3];  // sweeps cleanly along lower right cheek
const BOOM_P2 = [15.7, 16.8, 61.7];  // curves neatly inward around cheek corner
const BOOM_P3 = [13.0, 19.9, 61.1];  // foam mic capsule beside right corner of orange bill

const BOOM_STEPS = 28;
const BOOM_PTS = [];
for (let i = 0; i <= BOOM_STEPS; i++) {
  const t = i / BOOM_STEPS;
  BOOM_PTS.push({
    t,
    p: cubicBezier(BOOM_P0, BOOM_P1, BOOM_P2, BOOM_P3, t),
    // Solid >= 2.3 vox diameter along entire arm so speck pruning never breaks it
    r: 1.42 - 0.24 * t,
  });
}

/**
 * Piece 2: Sleek Team-Lead Boom-Mic Headset (worldToHead + subtle capBounceZ).
 * - Slim dark-navy / brushed-slate headband arching over crown (~2.6 vox thick, ~4.5 vox wide)
 * - Compact right-side earpiece cup (x > 0, camera-facing in Iso SE!) with navy+gold medallion
 * - Matching slim left-side stabilizer pad (x < 0) reaching exact same |x| = 21.4 for 0° === 180° symmetry
 * - Curved right-side boom-mic arm + charcoal foam mic capsule + bright status LED pixel
 */
export const boomHeadsetAccessory = {
  id: 'ewa-boom-headset',
  render({ setVox, worldToHead, pose, spec, head, idx, dotLight, clamp }) {
    const { cx: CX, cy: CY, voxH: VOX_H } = spec;
    const { cy: HEAD_CY, cz: HEAD_CZ, rx: HEAD_RX, rz: HEAD_RZ } = head;
    const { shadeNavy, shadeSlate, shadeGold } = makeShaders(idx, dotLight);

    // Subtle secondary bounce on jumps/idle while staying firmly seated on the head
    const bounceZ = pose.capBounceZ * 0.35;
    const earZ = 67.6 + bounceZ;
    const earY = HEAD_CY; // 1.6

    // Outer X extent matched identically on left & right sides (|hx| <= 21.4)
    const OUTER_X = 21.4;

    // Mic capsule center (at end of boom spline + bounceZ)
    const micX = BOOM_P3[0];
    const micY = BOOM_P3[1];
    const micZ = BOOM_P3[2] + bounceZ;

    for (let iz = 46; iz <= VOX_H - 1; iz++) {
      for (let iy = 16; iy <= 92; iy++) {
        for (let ix = 12; ix <= 83; ix++) {
          const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
          // Fast reject outside headset envelope
          if (Math.abs(hx) > 22.8 || hy < -6.0 || hy > 23.5 || hz < 57.5 || hz > 89.0) continue;

          const dyEar = hy - earY;
          const dzHead = hz - (HEAD_CZ + bounceZ);
          const dzEar = hz - earZ;

          // --- 2A. SLEEK ARCHED HEADBAND (~2.6 vox thick, ~4.5 vox wide in Y) ---
          if (dzEar >= -0.6 && Math.abs(dyEar) <= 2.45) {
            // Arch ellipse hugging cleanly outside head (rx = 18.4, rz = 15.6)
            // Inner edge embeds slightly (~0.5 vox) into head so zero gaps appear at any angle
            const rxIn = HEAD_RX - 0.4;
            const rzIn = HEAD_RZ - 0.3;
            const rxOut = HEAD_RX + 2.45; // 20.85 (slightly inside earcup OUTER_X = 21.4)
            const rzOut = HEAD_RZ + 2.65; // 18.25 -> crown top ~86.25 (sleek ~2.65 vox above head!)

            const dIn = (hx / rxIn) ** 2 + (dzHead / rzIn) ** 2;
            const dOut = (hx / rxOut) ** 2 + (dzHead / rzOut) ** 2;

            if (dIn >= 1.0 && dOut <= 1.0) {
              // Slight crown width swell (~4.6 vox at top -> ~3.7 vox near ear yokes)
              const crownFrac = clamp(dzHead / HEAD_RZ, 0, 1);
              const halfBandY = 1.85 + 0.45 * Math.pow(crownFrac, 0.7);
              if (Math.abs(dyEar) <= halfBandY) {
                const len = Math.hypot(hx / rxOut, dyEar / 6.0, dzHead / rzOut) || 1;
                const nx = (hx / rxOut) / len;
                const ny = (dyEar / 6.0) / len;
                const nz = (dzHead / rzOut) / len;

                let col;
                // Sleek 3-layer styling: dark-navy top-center inlay strip flanked by brushed slate rails
                const onInnerCushion = dIn < 1.09 && crownFrac > 0.55;
                const onNavyInlay = Math.abs(dyEar) <= 1.05 && dOut > 0.85 && crownFrac > 0.20;
                if (onInnerCushion) {
                  col = idx.SLATE_DARK;
                } else if (onNavyInlay) {
                  col = shadeNavy(nx, ny, nz);
                } else {
                  col = shadeSlate(nx, ny, nz);
                }
                setVox(ix, iy, iz, col);
                continue;
              }
            }
          }

          // --- 2B. COMPACT RIGHT EARPIECE CUP (hx > 0, camera-facing in Iso SE!) ---
          if (hx >= 16.2 && hx <= OUTER_X + 0.05) {
            const rYZ = Math.hypot(dyEar, dzEar);
            // Soft dark charcoal earpad cushion hugging side of head
            if (hx <= 19.4 && rYZ <= 5.25) {
              const nx = 0.75;
              const ny = (dyEar / 5.25) * 0.45;
              const nz = (dzEar / 5.25) * 0.45;
              const col = (hx > 18.6 && rYZ > 4.2) ? shadeSlate(nx, ny, nz) : idx.SLATE_DARK;
              setVox(ix, iy, iz, col);
              continue;
            }
            // Crisp beveled outer earpiece shell (hx = 18.8 .. 21.4)
            if (hx >= 18.8 && hx <= OUTER_X) {
              const bevel = clamp((hx - 18.8) / (OUTER_X - 18.8), 0, 1);
              const capR = 4.85 - 1.15 * bevel * bevel;
              if (rYZ <= capR) {
                const nx = 0.88;
                const ny = (dyEar / Math.max(1, capR)) * 0.48;
                const nz = (dzEar / Math.max(1, capR)) * 0.48;
                const len = Math.hypot(nx, ny, nz) || 1;

                let col;
                if (hx >= OUTER_X - 1.0 && rYZ <= 1.45) {
                  // Crisp central burnished-gold team-lead emblem dot
                  col = idx.GOLD_HI;
                } else if (hx >= OUTER_X - 1.35 && rYZ <= 3.05) {
                  // Authoritative navy center medallion
                  col = shadeNavy(nx / len, ny / len, nz / len);
                } else {
                  // Brushed slate metallic housing bezel
                  col = shadeSlate(nx / len, ny / len, nz / len);
                }
                setVox(ix, iy, iz, col);
                continue;
              }
            }
          }

          // --- 2C. SLIM LEFT STABILIZER PAD (hx < 0, exact |hx| = OUTER_X for 0° === 180° symmetry!) ---
          if (hx <= -16.2 && hx >= -OUTER_X - 0.05) {
            const ax = -hx;
            // Slim vertical cushion pad (noticeably leaner than the right earcup)
            const padNorm = (dyEar / 2.8) ** 2 + (dzEar / 3.9) ** 2;
            if (ax <= 19.4 && padNorm <= 1.0) {
              setVox(ix, iy, iz, idx.SLATE_DARK);
              continue;
            }
            // Slim brushed-slate outer T-bar stabilizer cap reaching exact -OUTER_X (-21.4)
            if (ax >= 18.8 && ax <= OUTER_X) {
              const bevel = clamp((ax - 18.8) / (OUTER_X - 18.8), 0, 1);
              const ryCap = 2.4 - 0.55 * bevel * bevel;
              const rzCap = 3.4 - 0.70 * bevel * bevel;
              const capNorm = (dyEar / ryCap) ** 2 + (dzEar / rzCap) ** 2;
              if (capNorm <= 1.0) {
                const nx = -0.88;
                const ny = (dyEar / ryCap) * 0.42;
                const nz = (dzEar / rzCap) * 0.42;
                const len = Math.hypot(nx, ny, nz) || 1;
                const isNavyStrip = ax >= OUTER_X - 1.1 && Math.abs(dyEar) <= 0.95 && Math.abs(dzEar) <= 2.1;
                const col = isNavyStrip
                  ? shadeNavy(nx / len, ny / len, nz / len)
                  : shadeSlate(nx / len, ny / len, nz / len);
                setVox(ix, iy, iz, col);
                continue;
              }
            }
          }

          // --- 2D. FOAM MIC CAPSULE + BRIGHT STATUS LED PIXEL ---
          if (hx >= 10.5 && hx <= 16.0 && hy >= 16.5 && hy <= 22.5) {
            const mx = hx - micX;
            const my = hy - micY;
            const mz = hz - micZ;
            // Crisp compact oval foam mic capsule (r ~ 1.95 x 2.15 x 1.90)
            const micNorm = (mx / 1.92) ** 2 + (my / 2.15) ** 2 + (mz / 1.88) ** 2;
            if (micNorm <= 1.0) {
              // Tiny bright mint-cyan active-comms status LED on outer-front-upper surface
              const ledDist = Math.hypot(mx - 1.05, my - 0.95, mz - 0.55);
              if (ledDist <= 0.95) {
                setVox(ix, iy, iz, idx.LED_LIVE);
              } else {
                const len = Math.hypot(mx, my, mz) || 1;
                const ndl = dotLight(mx / len, my / len, mz / len);
                // Matte dark charcoal foam with subtle rim highlight
                setVox(ix, iy, iz, ndl > 0.58 ? idx.SLATE_MID : idx.SLATE_DARK);
              }
              continue;
            }
          }

          // --- 2E. CURVED BOOM-MIC ARM (right earcup -> mic capsule, stays strictly inside |hx| <= OUTER_X) ---
          if (hx >= 11.2 && hx <= OUTER_X && hy >= 1.5 && hy <= 20.5 && hz >= 59.0 && hz <= 67.5) {
            let minRatio = 999;
            let bestDx = 0, bestDy = 0, bestDz = 0, bestT = 0;
            for (let i = 0; i < BOOM_PTS.length; i++) {
              const s = BOOM_PTS[i];
              const dx = hx - s.p[0];
              const dy = hy - s.p[1];
              const dz = hz - (s.p[2] + bounceZ);
              const d2 = dx * dx + dy * dy + dz * dz;
              const r2 = s.r * s.r;
              if (d2 <= r2) {
                const ratio = d2 / r2;
                if (ratio < minRatio) {
                  minRatio = ratio;
                  bestDx = dx; bestDy = dy; bestDz = dz; bestT = s.t;
                }
              }
            }
            if (minRatio <= 1.0) {
              const len = Math.hypot(bestDx, bestDy, bestDz) || 1;
              const nx = bestDx / len, ny = bestDy / len, nz = bestDz / len;
              // Crisp slate-metallic boom swivel near earcup transitioning to sleek matte-slate arm
              let col = shadeSlate(nx, ny, nz);
              if (bestT < 0.14 && dotLight(nx, ny, nz) > 0.25) {
                col = idx.SLATE_HI;
              }
              setVox(ix, iy, iz, col);
            }
          }
        }
      }
    }
  },
};

export const EWA_ACCESSORIES = [collarTieAccessory, boomHeadsetAccessory];
