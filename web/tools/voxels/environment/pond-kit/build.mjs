#!/usr/bin/env node
/**
 * Indoor Courtyard Pond Prop Kit (`pond-kit`) voxel builder.
 *
 * Builds three canonical-scale modular courtyard pond props locked to our
 * 84-vox duck rig & 48x48 floor tile grid:
 *   1. pond_dock    (72x56x36) — Wooden Duck Ramp & Mini Dock (4 seamless ripple frames)
 *   2. pond_foliage (60x60x64) — Floating Lily Pads + Pink Lotus & Swaying Cattail Reeds (2x8 frames)
 *   3. pond_bench   (84x44x40) — Sunlit Cedar Pond-Side Nap Bench w/ Teal-Sage Cushion (idle)
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';
import { clamp, dotLight, smoothstep } from '../../shared/voxel_core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/environment/pond-kit');

// Exact duck swim water aqua palette from web/assets/shared/palette.mjs
const WATER_FX_SWATCHES = [
  { key: 'FX_WATER_FOAM', rgba: [234, 252, 255, 255] }, // #EAFCFF
  { key: 'FX_WATER_AQUA', rgba: [112, 212, 244, 255] }, // #70D4F4
  { key: 'FX_WATER_TEAL', rgba: [58, 158, 212, 255] },  // #3A9ED4
];

// Shared warm sunlit cedar ramp (hue-shifted cream-gold -> honey -> cedar -> sienna -> deep walnut)
const CEDAR_SWATCHES = [
  { key: 'W_HI',     rgba: [246, 214, 156, 255], crease: 'W_MID' },    // #F6D69C sunlit edge highlight
  { key: 'W_LIT',    rgba: [228, 176, 108, 255], crease: 'W_SHAD' },   // #E4B06C warm sunlit cedar top
  { key: 'W_MID',    rgba: [202, 138, 74, 255],  crease: 'W_SHAD' },   // #CA8A4A core cedar plank
  { key: 'W_SHAD',   rgba: [158, 96, 48, 255],   crease: 'W_DEEP' },   // #9E6030 shaded warm cedar
  { key: 'W_DEEP',   rgba: [112, 62, 34, 255],   crease: 'W_GROOVE' }, // #703E22 deep shadow cedar
  { key: 'W_GROOVE', rgba: [72, 38, 24, 255],    crease: 'W_GROOVE' }, // #482618 crisp dark plank seam
];

function createVolume(voxW, voxL, voxH) {
  const vox = new Uint8Array(voxW * voxL * voxH);
  const strideZ = voxW * voxL;
  function set(ix, iy, iz, col) {
    if (ix < 0 || ix >= voxW || iy < 0 || iy >= voxL || iz < 0 || iz >= voxH) return;
    vox[iz * strideZ + iy * voxW + ix] = col;
  }
  function setIfEmpty(ix, iy, iz, col) {
    if (ix < 0 || ix >= voxW || iy < 0 || iy >= voxL || iz < 0 || iz >= voxH) return;
    const i = iz * strideZ + iy * voxW + ix;
    if (vox[i] === 0) vox[i] = col;
  }
  function get(ix, iy, iz) {
    if (ix < 0 || ix >= voxW || iy < 0 || iy >= voxL || iz < 0 || iz >= voxH) return 0;
    return vox[iz * strideZ + iy * voxW + ix];
  }
  return { vox, set, setIfEmpty, get };
}

function hash2(x, y) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

function shadeCedar(idx, nx, ny, nz, { wet = false, plankTint = 0, edgeHi = false } = {}) {
  const ndl = dotLight(nx, ny, nz) + plankTint;
  if (wet) {
    if (ndl > 0.45) return idx.W_SHAD;
    if (ndl > -0.10) return idx.W_WET;
    return idx.W_WET_DARK;
  }
  if (edgeHi && ndl > 0.30) return idx.W_HI;
  if (ndl > 0.68) return idx.W_HI;
  if (ndl > 0.34) return idx.W_LIT;
  if (ndl > -0.10) return idx.W_MID;
  if (ndl > -0.48) return idx.W_SHAD;
  return idx.W_DEEP;
}

// ============================================================================
// ASSET 1: pond_dock — Wooden Duck Ramp & Mini Dock (72 x 56 x 36)
// ============================================================================
function buildPondDock() {
  const voxW = 72, voxL = 56, voxH = 36;
  const palSpec = createPropPalette({
    swatches: [
      ...CEDAR_SWATCHES,
      // Damp/wet timber transition near water line
      { key: 'W_WET',      rgba: [134, 80, 48, 255],   crease: 'W_WET_DARK' }, // #865030
      { key: 'W_WET_DARK', rgba: [88, 50, 32, 255],    crease: 'W_GROOVE' },   // #583220
      // Coiled hemp rope
      { key: 'R_HI',       rgba: [244, 227, 184, 255], crease: 'R_MID' },      // #F4E3B8
      { key: 'R_MID',      rgba: [216, 188, 130, 255], crease: 'R_SHAD' },     // #D8BC82
      { key: 'R_SHAD',     rgba: [168, 136, 82, 255],  crease: 'R_DARK' },     // #A88852
      { key: 'R_DARK',     rgba: [114, 88, 52, 255],   crease: 'R_DARK' },     // #725834
      // Wet dock piling moss
      { key: 'G_LIT',      rgba: [132, 196, 88, 255],  crease: 'G_MID' },      // #84C458
      { key: 'G_MID',      rgba: [82, 148, 66, 255],   crease: 'G_SHAD' },     // #529442
      { key: 'G_SHAD',     rgba: [50, 100, 48, 255],   crease: 'G_SHAD' },     // #326430
      // Forged iron dock bolts / brackets
      { key: 'M_MID',      rgba: [94, 100, 118, 255],  crease: 'M_DARK' },     // #5E6476
      { key: 'M_DARK',     rgba: [56, 59, 74, 255],    crease: 'M_DARK' },     // #383B4A
    ],
    fxSwatches: WATER_FX_SWATCHES,
  });
  const { idx } = palSpec;

  // Smooth gentle ramp profile along +Y:
  // Upper deck: iy = 7..25 (top z = 12)
  // Gentle duck ramp: iy = 26..49 (slopes smoothly from z = 12 down to z = 2 waterline)
  function deckTopZ(iy) {
    if (iy <= 26) return 12;
    const t = clamp((iy - 26) / 23, 0, 1);
    return Math.round(12 - 10 * t);
  }

  // Plank layout along +Y: 4-vox cedar boards separated by crisp dark 1-vox seams across +Y!
  function isPlankSeam(iy) {
    return iy === 11 || iy === 16 || iy === 21 || iy === 26 || iy === 31 || iy === 36 || iy === 41 || iy === 46;
  }

  function renderDockFrame(frameIdx) {
    const { vox, set, setIfEmpty } = createVolume(voxW, voxL, voxH);
    const phase = frameIdx / 4;
    const theta = phase * Math.PI * 2;

    const xMin = 13;
    const xMax = 58; // 46 vox wide clear cedar walkway
    const yDeckStart = 7;
    const yRampEnd = 49;

    // 1. Structural under-deck beams & sloping ramp stringers
    for (const [by0, by1] of [[9, 12], [22, 25]]) {
      for (let iz = 6; iz <= 9; iz++) {
        for (let iy = by0; iy <= by1; iy++) {
          for (let ix = 12; ix <= 59; ix++) {
            const ny = iy === by0 ? -1 : iy === by1 ? 1 : 0;
            const nz = iz === 6 ? -1 : 0;
            set(ix, iy, iz, shadeCedar(idx, 0, ny, nz, { wet: iz <= 6 }));
          }
        }
      }
    }
    for (const [sx0, sx1] of [[14, 17], [34, 37], [54, 57]]) {
      for (let iy = yDeckStart + 1; iy <= yRampEnd - 1; iy++) {
        const zTop = deckTopZ(iy);
        const zBot = Math.max(0, zTop - 5);
        for (let iz = zBot; iz <= zTop - 2; iz++) {
          for (let ix = sx0; ix <= sx1; ix++) {
            const nx = ix === sx0 ? -1 : ix === sx1 ? 1 : 0;
            const wet = iz <= 4 || iy >= 42;
            set(ix, iy, iz, shadeCedar(idx, nx, 0.2, iz === zBot ? -0.9 : -0.2, { wet }));
          }
        }
      }
    }

    // 2. Warm sunlit cedar deck & smoothly sloping ramp planks with crisp 1-vox dark seams across +Y
    for (let iy = yDeckStart; iy <= yRampEnd; iy++) {
      const seam = isPlankSeam(iy);
      const plankIdx = Math.floor((iy - yDeckStart) / 5);
      const isRamp = iy >= 27;
      // Smooth continuous ramp slope so ramp reads as sunlit angled planks (not dark stair risers!)
      const zTop = deckTopZ(iy);
      const plankBias = ((plankIdx % 3) - 1) * 0.07;
      const wetPlank = iy >= 47 || zTop <= 2;
      const dampPlank = iy >= 44 && !wetPlank;

      for (let ix = xMin; ix <= xMax; ix++) {
        const grain = (Math.sin(ix * 0.42 + plankIdx * 2.3) > 0.74) ? -0.09 : 0.0;
        const zThick = 3;
        // On upper flat deck, recess seam by 1 vox for crisp shadow groove;
        // On sloping ramp, draw seam flush at zTop so it stays a sharp 1px dark line (no thick shadow band!)
        const topNow = (seam && !isRamp) ? zTop - 1 : zTop;

        for (let iz = Math.max(0, topNow - zThick + 1); iz <= topNow; iz++) {
          let col;
          if (seam) {
            col = (iz === topNow || !isRamp) ? idx.W_GROOVE : idx.W_DEEP;
          } else if (iz === topNow) {
            const slopeNy = isRamp ? 0.42 : 0.0;
            const slopeNz = isRamp ? 0.91 : 1.0;
            const isFrontLip = isPlankSeam(iy + 1) || iy === yRampEnd;
            const isBackLip = isPlankSeam(iy - 1) || iy === yDeckStart;
            const inPlankMidY = ((iy - yDeckStart) % 5) === 2;
            const isPeg = inPlankMidY && (ix === 16 || ix === 55);

            if (isPeg) {
              col = wetPlank ? idx.W_GROOVE : idx.W_DEEP;
            } else if (wetPlank) {
              col = isFrontLip ? idx.W_WET_DARK : shadeCedar(idx, 0, slopeNy, slopeNz, { wet: true });
            } else if (dampPlank) {
              col = isFrontLip ? idx.W_SHAD : shadeCedar(idx, 0, slopeNy, slopeNz, { plankTint: -0.22 + grain });
            } else if (isBackLip && ix < 53) {
              // Sunlit top bevel catchlight immediately following each dark seam!
              col = idx.W_HI;
            } else if (isFrontLip) {
              col = idx.W_MID;
            } else {
              col = shadeCedar(idx, -0.05, slopeNy, slopeNz, {
                plankTint: plankBias + grain + (isRamp ? 0.08 : 0),
                edgeHi: ix <= xMin + 2,
              });
            }
          } else {
            // Vertical front lip & plank underside (keep visible ramp step risers warmly lit, never overly dark!)
            const isVisibleStepFront = isRamp && iz >= deckTopZ(iy + 1) && !seam;
            if (isVisibleStepFront) {
              col = wetPlank ? idx.W_WET : dampPlank ? idx.W_SHAD : idx.W_MID;
            } else {
              const ny = iy === yRampEnd ? 1 : iy === yDeckStart ? -1 : 0;
              const nx = ix === xMin ? -1 : ix === xMax ? 1 : 0;
              col = shadeCedar(idx, nx, ny, iz === topNow - zThick + 1 ? -0.9 : 0, {
                wet: wetPlank || iz <= 4,
              });
            }
          }
          set(ix, iy, iz, col);
        }
      }
    }

    // 3. Chunky Cedar Side Curbs / Apron Fascia framing left & right edges (ix = 11..12 and 59..60)
    for (const side of [-1, 1]) {
      const cx0 = side < 0 ? 11 : 59;
      const cx1 = side < 0 ? 12 : 60;
      for (let iy = yDeckStart; iy <= yRampEnd - 1; iy++) {
        const zTop = deckTopZ(iy) + (iy <= 26 ? 1 : 0);
        const zBot = Math.max(1, zTop - 4);
        const wet = iy >= 46 || zTop <= 3;
        for (let iz = zBot; iz <= zTop; iz++) {
          for (let ix = cx0; ix <= cx1; ix++) {
            const isTop = iz === zTop;
            const nx = side < 0 ? (ix === cx0 ? -1 : 0.2) : (ix === cx1 ? 1 : -0.2);
            const nz = isTop ? 0.95 : iz === zBot ? -0.8 : 0.1;
            const col = shadeCedar(idx, nx, iy > 26 ? 0.35 : 0, nz, {
              wet: wet || iz <= 3,
              edgeHi: isTop && side < 0,
            });
            set(ix, iy, iz, col);
          }
        }
      }
    }

    // 4. Four Chunky Timber Corner Dock Posts (z = 0..26 front bollards, z = 0..24 back posts)
    const posts = [
      { cx: 10.5, cy: 8.5,  h: 24, r: 3.3, isFrontLeft: false },
      { cx: 60.5, cy: 8.5,  h: 24, r: 3.3, isFrontLeft: false },
      { cx: 10.5, cy: 25.5, h: 26, r: 3.4, isFrontLeft: true  },
      { cx: 60.5, cy: 25.5, h: 26, r: 3.4, isFrontLeft: false },
    ];

    for (const p of posts) {
      for (let iz = 0; iz <= p.h; iz++) {
        const isCap = iz >= p.h - 1;
        const rHere = iz === p.h ? p.r - 0.85 : p.r;
        for (let dy = -4; dy <= 4; dy++) {
          for (let dx = -4; dx <= 4; dx++) {
            const ix = Math.round(p.cx + dx);
            const iy = Math.round(p.cy + dy);
            const ax = Math.abs(ix - p.cx);
            const ay = Math.abs(iy - p.cy);
            if (ax > rHere || ay > rHere || ax + ay > rHere * 1.62) continue;

            let nx = 0, ny = 0, nz = 0;
            if (isCap && iz === p.h) {
              nz = 1;
            } else {
              nx = Math.sign(ix - p.cx) * (ax >= ay ? 0.9 : 0.45);
              ny = Math.sign(iy - p.cy) * (ay >= ax ? 0.9 : 0.45);
              nz = isCap ? 0.55 : 0.08;
            }
            const wet = iz <= 4;
            let col;
            const mossMask = iz >= 2 && iz <= 5 && (hash2(ix * 1.3, iy * 1.7 + iz) > 0.42) && (iy >= p.cy - 1 || ix <= p.cx);
            const ironBand = (iz === 11 || iz === 12) && (ax > rHere - 1.1 || ay > rHere - 1.1);

            if (ironBand) {
              col = dotLight(nx, ny, nz) > 0.15 ? idx.M_MID : idx.M_DARK;
            } else if (mossMask) {
              const ndl = dotLight(nx, ny, 0.35);
              col = ndl > 0.3 ? idx.G_LIT : ndl > -0.15 ? idx.G_MID : idx.G_SHAD;
            } else if (iz === p.h) {
              const dTop = Math.hypot(ix - p.cx, iy - p.cy);
              col = dTop < 1.3 ? idx.W_MID : (ix < p.cx ? idx.W_HI : idx.W_LIT);
            } else {
              const grain = ((ix + iy) % 3 === 0 && iz % 4 !== 0) ? -0.12 : 0;
              col = shadeCedar(idx, nx, ny, nz, { wet, plankTint: grain, edgeHi: isCap && nx <= 0 });
            }
            set(ix, iy, iz, col);
          }
        }
      }
    }

    // 5. Rustic Cedar Side Guard Rails linking back posts to front bollards (z = 19..21)
    for (const side of [-1, 1]) {
      const rxCenter = side < 0 ? 10.5 : 60.5;
      for (let iy = 10; iy <= 24; iy++) {
        for (let iz = 19; iz <= 21; iz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const ix = Math.round(rxCenter + dx);
            const nx = dx === 0 ? 0 : Math.sign(dx);
            const nz = iz === 21 ? 0.95 : iz === 19 ? -0.8 : 0;
            const col = shadeCedar(idx, nx * 0.7, 0.1, nz, { edgeHi: iz === 21 && dx <= 0 });
            set(ix, iy, iz, col);
          }
        }
      }
    }

    // 6. Refined Tiny Coiled Hemp Rope Accent on Front-Left Bollard Post (10.5, 25.5)
    // 6a. 3 tight slender helical rope wraps snugly around z = 16..20.5 (leaving cedar cap z=22..26 crisp & proud!)
    {
      const pcx = 10.5, pcy = 25.5;
      const steps = 140;
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const ang = u * Math.PI * 2 * 3.0 + 0.3;
        const rz = 16.2 + u * 4.4;
        const c = Math.cos(ang), sn = Math.sin(ang);
        const sq = Math.max(Math.abs(c), Math.abs(sn));
        const rad = 3.52 / Math.max(0.78, sq * 0.94 + (Math.abs(c) + Math.abs(sn)) * 0.10);
        const rx = pcx + c * rad;
        const ry = pcy + sn * rad;

        for (let dz = -1; dz <= 1; dz++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx * dx + dy * dy + dz * dz > 0.92) continue;
              const ix = Math.round(rx + dx);
              const iy = Math.round(ry + dy);
              const iz = Math.round(rz + dz);
              const nx = c * 0.8 + dx * 0.25;
              const ny = sn * 0.8 + dy * 0.25;
              const nz = dz * 0.7 + 0.25;
              // Crisp twist striping between turns
              const turnSeam = Math.abs(((u * 3.0) % 1) - 0.5) > 0.40 ? -0.25 : 0;
              const twist = Math.sin(u * Math.PI * 2 * 24) * 0.18 + turnSeam;
              const ndl = dotLight(nx, ny, nz) + twist;
              const col = ndl > 0.48 ? idx.R_HI : ndl > 0.06 ? idx.R_MID : ndl > -0.32 ? idx.R_SHAD : idx.R_DARK;
              set(ix, iy, iz, col);
            }
          }
        }
      }

      // 6b. Slender draped rope tail descending to a petite crisp spiral coil on the deck (17.5, 22.0, z=13)
      for (let s = 0; s <= 20; s++) {
        const t = s / 20;
        const rx = 13.6 + t * (15.8 - 13.6);
        const ry = 24.4 + t * (23.2 - 24.4);
        const rz = 16.0 * (1 - t) + 13.2 * t - Math.sin(t * Math.PI) * 0.6;
        for (let dz = 0; dz <= 1; dz++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx * dx + dy * dy + dz * dz > 0.85) continue;
              const ndl = dotLight(dx * 0.4, dy * 0.4 + 0.3, dz * 0.7 + 0.4);
              set(Math.round(rx + dx), Math.round(ry + dy), Math.round(rz + dz),
                ndl > 0.4 ? idx.R_HI : ndl > 0 ? idx.R_MID : idx.R_SHAD);
            }
          }
        }
      }
      // Petite 2-ring spiral deck rope coil (clean 1-vox profile with darker center eye)
      const coilCx = 18.0, coilCy = 22.0;
      for (let s = 0; s <= 90; s++) {
        const u = s / 90;
        const ang = u * Math.PI * 2 * 2.0;
        const rad = 1.45 + u * 1.95;
        const rx = coilCx + Math.cos(ang) * rad;
        const ry = coilCy + Math.sin(ang) * rad;
        const ix = Math.round(rx);
        const iy = Math.round(ry);
        const twist = Math.sin(u * Math.PI * 2 * 14) * 0.20;
        const ndl = dotLight(Math.cos(ang) * 0.35, Math.sin(ang) * 0.35, 0.85) + twist;
        const col = ndl > 0.48 ? idx.R_HI : ndl > 0.05 ? idx.R_MID : idx.R_SHAD;
        set(ix, iy, 13, col);
        if (u > 0.35 && u < 0.85) set(ix, iy, 14, ndl > 0.35 ? idx.R_HI : idx.R_MID);
      }
    }

    // 7. Outline-Free Aqua Waterline Ripples (z = 2..3) lapping seamlessly across 4 frames!
    const waterZ = 2;

    // 7a. Gentle shimmering foam ribbon hugging the wet lower ramp toe (iy = 45..54)
    for (let ix = 8; ix <= 63; ix++) {
      const xNorm = (ix - 35.5) / 27.5;
      const edgeTaper = smoothstep(1.06, 0.72, Math.abs(xNorm));
      const wave1 = Math.sin(ix * 0.26 + theta) * 1.35;
      const wave2 = Math.cos(ix * 0.18 - theta) * 0.95;
      const foamY = 48.8 + wave1 + 0.45 * (xNorm * xNorm);

      for (let iy = 44; iy <= 54; iy++) {
        const dy = iy - foamY;
        if (Math.abs(dy) <= 1.35 * edgeTaper) {
          const isCrest = Math.abs(dy) < 0.80 && Math.sin(ix * 0.34 + theta) > -0.25;
          setIfEmpty(ix, iy, waterZ, isCrest ? idx.FX_WATER_FOAM : idx.FX_WATER_AQUA);
          if (isCrest && iy <= 50 && Math.sin(ix * 0.46 - theta) > 0.42) {
            setIfEmpty(ix, iy, waterZ + 1, idx.FX_WATER_FOAM);
          }
        }
        // Expanding outer aqua & teal shimmer band in front of ramp
        const outerY = 51.8 + wave2 * 0.85 + Math.sin(theta + Math.abs(xNorm) * 2.5) * 0.90;
        const dOut = Math.abs(iy - outerY);
        if (dOut <= 1.15 * edgeTaper) {
          const shimmer = Math.cos(ix * 0.30 - theta);
          if (shimmer > -0.40) {
            setIfEmpty(ix, iy, waterZ, shimmer > 0.42 ? idx.FX_WATER_AQUA : idx.FX_WATER_TEAL);
          }
        }
      }
    }

    // 7b. Side aqua waterline ripples hugging the submerged lower ramp curbs
    for (const side of [-1, 1]) {
      for (let iy = 37; iy <= 51; iy++) {
        const u = (iy - 37) / 14;
        const wave = Math.sin(iy * 0.44 - theta) * 1.0;
        const innerX = side < 0 ? (10.2 - u * 1.9 + wave * 0.6) : (60.8 + u * 1.9 - wave * 0.6);
        for (let k = -1; k <= 2; k++) {
          const ix = Math.round(innerX + side * k * 0.9);
          const dist = Math.abs(ix - innerX);
          if (dist <= 1.45 && (u > 0.15 || dist < 0.8)) {
            const col = dist < 0.65 && Math.sin(iy * 0.5 + theta) > 0.0
              ? idx.FX_WATER_FOAM
              : dist < 1.1 ? idx.FX_WATER_AQUA : idx.FX_WATER_TEAL;
            setIfEmpty(ix, iy, waterZ, col);
          }
        }
      }
    }

    // 7c. Gentle circular water ripple rings around the 4 submerged corner dock post bases
    for (const p of posts) {
      const rRing = 5.0 + 0.75 * Math.sin(theta + (p.cy > 15 ? 0 : Math.PI));
      for (let dy = -7; dy <= 7; dy++) {
        for (let dx = -7; dx <= 7; dx++) {
          const d = Math.hypot(dx, dy);
          if (Math.abs(d - rRing) <= 0.95) {
            const ang = Math.atan2(dy, dx);
            const sh = Math.sin(ang * 4 - theta);
            if (sh > -0.35) {
              setIfEmpty(
                Math.round(p.cx + dx),
                Math.round(p.cy + dy),
                waterZ,
                sh > 0.45 ? idx.FX_WATER_FOAM : sh > 0.0 ? idx.FX_WATER_AQUA : idx.FX_WATER_TEAL
              );
            }
          }
        }
      }
    }

    return vox;
  }

  const idleFrames = [0, 1, 2, 3].map((f) => renderDockFrame(f));

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'pond_dock',
    title: 'Courtyard Pond — Wooden Duck Ramp & Mini Dock',
    accentHex: '#c87e3a',
    accentBorderHex: '#e8a85c',
    voxW,
    voxL,
    voxH,
    canvasW: 256,
    canvasH: 160,
    zMidRef: 13.0,
    pyBase: 88,
    palSpec,
    states: { idle: idleFrames },
    defaultState: 'idle',
    minCluster: 6,
    shadowStyle: 'ground',
    bgRGBA: [248, 244, 234, 255],
    sliceZs: [2, 6, 12, 18, 25],
    sliceNames: ['Z02 WATER', 'Z06 BEAM', 'Z12 DECK', 'Z18 ROPE', 'Z25 POST'],
    checkSymmetry: true,
    buildViewer: 'viewer.html',
  });
}

// ============================================================================
// ASSET 2: pond_foliage — Floating Lily Pads, Lotus Bloom & Cattails (60x60x64)
// ============================================================================
function buildPondFoliage() {
  const voxW = 60, voxL = 60, voxH = 64;
  const palSpec = createPropPalette({
    swatches: [
      // Lush lily & reed greens
      { key: 'G_HI',    rgba: [168, 224, 102, 255], crease: 'G_MID' },   // #A8E066
      { key: 'G_LIT',   rgba: [118, 194, 78, 255],  crease: 'G_SHAD' },  // #76C24E
      { key: 'G_MID',   rgba: [74, 152, 66, 255],   crease: 'G_SHAD' },  // #4A9842
      { key: 'G_SHAD',  rgba: [44, 108, 56, 255],   crease: 'G_DEEP' },  // #2C6C38
      { key: 'G_DEEP',  rgba: [26, 68, 46, 255],    crease: 'G_DEEP' },  // #1A442E
      // Pink/cream lotus blossom
      { key: 'P_CREAM', rgba: [255, 244, 248, 255], crease: 'P_LIT' },   // #FFF4F8
      { key: 'P_LIT',   rgba: [255, 192, 214, 255], crease: 'P_MID' },   // #FFC0D6
      { key: 'P_MID',   rgba: [240, 126, 168, 255], crease: 'P_SHAD' },  // #F07EA8
      { key: 'P_SHAD',  rgba: [194, 74, 124, 255],  crease: 'P_DEEP' },  // #C24A7C
      { key: 'P_DEEP',  rgba: [132, 42, 86, 255],   crease: 'P_DEEP' },  // #842A56
      // Sunny golden lotus stamen
      { key: 'S_HI',    rgba: [255, 234, 96, 255],  crease: 'S_MID' },   // #FFEA60
      { key: 'S_MID',   rgba: [236, 168, 36, 255],  crease: 'S_MID' },   // #ECA824
      // Rich velvety brown cattail heads
      { key: 'C_HI',    rgba: [182, 110, 66, 255],  crease: 'C_MID' },   // #B66E42
      { key: 'C_MID',   rgba: [132, 68, 38, 255],   crease: 'C_SHAD' },  // #844426
      { key: 'C_SHAD',  rgba: [90, 44, 28, 255],    crease: 'C_DEEP' },  // #5A2C1C
      { key: 'C_DEEP',  rgba: [56, 26, 20, 255],    crease: 'C_DEEP' },  // #381A14
      // Mossy pond stone
      { key: 'ST_HI',   rgba: [208, 216, 214, 255], crease: 'ST_MID' },  // #D0D8D6
      { key: 'ST_MID',  rgba: [152, 164, 170, 255], crease: 'ST_SHAD' }, // #98A4AA
      { key: 'ST_SHAD', rgba: [100, 112, 126, 255], crease: 'ST_DEEP' }, // #64707E
      { key: 'ST_DEEP', rgba: [60, 68, 82, 255],    crease: 'ST_DEEP' }, // #3C4452
    ],
    fxSwatches: WATER_FX_SWATCHES,
  });
  const { idx } = palSpec;

  function shadeGreen(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.66) return idx.G_HI;
    if (ndl > 0.30) return idx.G_LIT;
    if (ndl > -0.10) return idx.G_MID;
    if (ndl > -0.45) return idx.G_SHAD;
    return idx.G_DEEP;
  }

  function shadeLotus(nx, ny, nz, tipRatio) {
    const ndl = dotLight(nx, ny, nz) + tipRatio * 0.45;
    if (tipRatio > 0.78 && ndl > 0.35) return idx.P_CREAM;
    if (ndl > 0.56) return idx.P_LIT;
    if (ndl > 0.14) return idx.P_MID;
    if (ndl > -0.26) return idx.P_SHAD;
    return idx.P_DEEP;
  }

  function shadeCattail(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.40) return idx.C_HI;
    if (ndl > 0.00) return idx.C_MID;
    if (ndl > -0.36) return idx.C_SHAD;
    return idx.C_DEEP;
  }

  function shadeStone(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.52) return idx.ST_HI;
    if (ndl > 0.10) return idx.ST_MID;
    if (ndl > -0.32) return idx.ST_SHAD;
    return idx.ST_DEEP;
  }

  // Helper: sculpt a crisp, lush floating notched circular lily pad with smooth sunlit cup & clean radial ribs
  function drawLilyPad(vol, { cx, cy, baseZ, radius, notchAngle, notchHalf = 0.36 }) {
    const rMax = Math.ceil(radius) + 2;
    const zBot = Math.round(baseZ);
    for (let dy = -rMax; dy <= rMax; dy++) {
      for (let dx = -rMax; dx <= rMax; dx++) {
        const ix = Math.round(cx + dx);
        const iy = Math.round(cy + dy);
        const rx = ix - cx;
        const ry = iy - cy;
        const d = Math.hypot(rx, ry);
        const ang = Math.atan2(ry, rx);
        const scallop = radius * (1.0 + 0.025 * Math.sin(ang * 6));
        if (d > scallop) continue;

        // Crisp iconic lily pad V-notch
        let da = ang - notchAngle;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        const notchW = notchHalf * clamp((d - 1.0) / Math.max(1, radius * 0.42), 0.20, 1.0);
        if (d > 1.6 && Math.abs(da) < notchW) continue;

        const rFrac = d / radius;
        const isRim = rFrac > 0.80;
        const zTop = zBot + 1 + (isRim ? 1 : 0);

        // Clean continuous star-rib veins (zero noisy pixel speckles!)
        const aRel = Math.abs(da);
        let isVein = false;
        if (d > 2.0 && d < radius * 0.72) {
          for (const targetA of [1.05, 2.10, 3.14]) {
            if (Math.abs(aRel - targetA) * d < 0.62) {
              isVein = true;
              break;
            }
          }
        }

        for (let iz = zBot; iz <= zTop; iz++) {
          let col;
          if (iz < zTop) {
            col = idx.G_DEEP;
          } else if (isVein) {
            col = idx.G_MID;
          } else if (isRim) {
            const nx = rx / Math.max(0.1, d);
            const ny = ry / Math.max(0.1, d);
            col = shadeGreen(nx * 0.55, ny * 0.55, 0.84, 0.16);
          } else {
            const nx = (rx / radius) * 0.25;
            const ny = (ry / radius) * 0.25;
            col = shadeGreen(nx, ny, 0.96, 0.10 - rFrac * 0.06);
          }
          vol.set(ix, iy, iz, col);
        }
      }
    }
  }

  // Helper: draw smooth outline-free aqua ripple rings hugging pad/stone footprints
  function drawPondRipples(vol, centers, waterZ, theta) {
    for (let iy = 2; iy < voxL - 2; iy++) {
      for (let ix = 2; ix < voxW - 2; ix++) {
        let minEdgeDist = 999;
        let nearAng = 0;
        for (const c of centers) {
          const dx = ix - c.cx;
          const dy = iy - c.cy;
          const d = Math.hypot(dx, dy) - c.r;
          if (d < minEdgeDist) {
            minEdgeDist = d;
            nearAng = Math.atan2(dy, dx);
          }
        }
        // Smooth expanding concentric ripple phase
        const expand = ((theta / (Math.PI * 2)) % 1.0);
        const rInner = 1.6 + 1.4 * Math.sin(theta + nearAng * 2) * 0.45;
        const rOuter = 3.2 + 2.2 * expand;
        const d1 = Math.abs(minEdgeDist - rInner);
        const d2 = Math.abs(minEdgeDist - rOuter);

        if (d1 <= 0.78) {
          const sh = Math.sin(nearAng * 4 - theta);
          if (sh > -0.35) {
            vol.setIfEmpty(ix, iy, waterZ, sh > 0.35 ? idx.FX_WATER_FOAM : idx.FX_WATER_AQUA);
          }
        } else if (d2 <= 0.72) {
          const sh = Math.cos(nearAng * 4 + theta);
          if (sh > -0.25) {
            vol.setIfEmpty(ix, iy, waterZ, expand < 0.45 ? idx.FX_WATER_AQUA : idx.FX_WATER_TEAL);
          }
        }
      }
    }
  }

  // --- STATE 1: lily_cluster (8 seamless gently bobbing frames) ---
  function renderLilyCluster(frameIdx) {
    const vol = createVolume(voxW, voxL, voxH);
    const theta = (frameIdx / 8) * Math.PI * 2;

    const bobMain = Math.sin(theta) * 0.85;
    const bobSec  = Math.sin(theta + 2.1) * 0.75;
    const bobSm   = Math.sin(theta + 4.2) * 0.70;
    const driftX  = Math.sin(theta) * 0.45;
    const driftY  = Math.cos(theta) * 0.35;

    // Cleanly separated organic 3-pad cluster (zero tight pinholes between pads!)
    const pads = [
      { cx: 21.5 + driftX,       cy: 29.0 + driftY,       baseZ: 2.4 + bobMain, radius: 13.8, notchAngle: -0.62, notchHalf: 0.36 },
      { cx: 43.0 - driftX * 0.6, cy: 19.5 + driftY * 0.6, baseZ: 2.4 + bobSec,  radius:  9.8, notchAngle:  2.30, notchHalf: 0.38 },
      { cx: 41.5 + driftX * 0.5, cy: 41.5 - driftY * 0.6, baseZ: 2.3 + bobSm,   radius:  8.2, notchAngle: -2.15, notchHalf: 0.38 },
    ];

    for (const p of pads) {
      drawLilyPad(vol, p);
    }

    // Sculpted Pink/Cream Pixel Lotus Flower blooming atop the main hero pad!
    const lcx = 21.0 + driftX * 1.15;
    const lcy = 28.5 + driftY * 1.15;
    const lcz = 4.3 + bobMain;

    // Leafy green calyx cup anchoring lotus onto the main pad
    for (let dz = 0; dz <= 2; dz++) {
      const r = 4.8 - dz * 0.6;
      for (let dy = -5; dy <= 5; dy++) {
        for (let dx = -5; dx <= 5; dx++) {
          if (dx * dx + dy * dy <= r * r) {
            vol.set(Math.round(lcx + dx), Math.round(lcy + dy), Math.round(lcz + dz), idx.G_SHAD);
          }
        }
      }
    }

    // Three layered rings of sculpted pink-to-cream cupped lotus petals
    const petalLayers = [
      { count: 6, angleOff: 0.25, len: 8.8, halfW: 3.0, liftZ: 5.8, baseLift: 1.0, cupCurve: 0.68 },
      { count: 6, angleOff: 0.25 + Math.PI / 6, len: 6.4, halfW: 2.4, liftZ: 8.6, baseLift: 1.8, cupCurve: 0.52 },
      { count: 5, angleOff: 0.55, len: 4.2, halfW: 1.8, liftZ: 10.2, baseLift: 2.6, cupCurve: 0.38 },
    ];

    for (const layer of petalLayers) {
      for (let k = 0; k < layer.count; k++) {
        const pAng = (k / layer.count) * Math.PI * 2 + layer.angleOff;
        const cosA = Math.cos(pAng);
        const sinA = Math.sin(pAng);
        const tx = -sinA;
        const ty = cosA;

        for (let su = 0; su <= 26; su++) {
          const u = su / 26;
          const wEnv = Math.sin(Math.pow(u, 0.72) * Math.PI) * layer.halfW;
          const radial = 1.3 + u * layer.len;
          const pz = lcz + layer.baseLift + Math.pow(u, layer.cupCurve) * layer.liftZ + Math.sin(u * Math.PI) * 0.6;

          const vSteps = Math.max(3, Math.ceil(wEnv * 3));
          for (let sv = -vSteps; sv <= vSteps; sv++) {
            const vFrac = sv / vSteps;
            const lat = vFrac * wEnv;
            const cupZ = (vFrac * vFrac) * 0.9;
            const px = lcx + cosA * radial + tx * lat;
            const py = lcy + sinA * radial + ty * lat;
            const fz = pz + cupZ;

            for (let tz = -1; tz <= 0; tz++) {
              const ix = Math.round(px);
              const iy = Math.round(py);
              const iz = Math.round(fz + tz);
              const nx = cosA * (0.45 + 0.35 * u) + tx * vFrac * 0.45;
              const ny = sinA * (0.45 + 0.35 * u) + ty * vFrac * 0.45;
              const nz = tz < 0 ? -0.35 : (0.75 - 0.2 * u);
              vol.set(ix, iy, iz, shadeLotus(nx, ny, nz, u));
            }
          }
        }
      }
    }

    // Sunny golden lotus stamen center
    for (let dz = 0; dz <= 4; dz++) {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const r2 = (dx * dx + dy * dy) / (2.7 * 2.7) + ((dz - 1.5) * (dz - 1.5)) / (2.8 * 2.8);
          if (r2 <= 1.0) {
            const ndl = dotLight(dx * 0.3, dy * 0.3, dz * 0.45 + 0.4);
            vol.set(
              Math.round(lcx + dx),
              Math.round(lcy + dy),
              Math.round(lcz + 4.2 + dz),
              ndl > 0.32 ? idx.S_HI : idx.S_MID
            );
          }
        }
      }
    }

    // Petite pink lotus bud perched on secondary pad
    {
      const bcx = pads[1].cx - 0.5, bcy = pads[1].cy - 0.4, bcz = 4.2 + bobSec;
      for (let dz = 0; dz <= 6; dz++) {
        const u = dz / 6;
        const rad = Math.sin(Math.pow(u, 0.65) * Math.PI) * 2.6 + (u < 0.25 ? 1.2 : 0.0);
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            if (dx * dx + dy * dy <= rad * rad) {
              const col = dz <= 1
                ? idx.G_MID
                : shadeLotus(dx / Math.max(1, rad), dy / Math.max(1, rad), 0.35 + u * 0.4, u);
              vol.set(Math.round(bcx + dx), Math.round(bcy + dy), Math.round(bcz + dz), col);
            }
          }
        }
      }
    }

    // Outline-free aqua ripple ring encircling the pads
    drawPondRipples(
      vol,
      pads.map((p) => ({ cx: p.cx, cy: p.cy, r: p.radius })),
      2,
      theta
    );

    return vol.vox;
  }

  // --- STATE 2: cattails (8 seamless gently swaying frames) ---
  function renderCattails(frameIdx) {
    const vol = createVolume(voxW, voxL, voxH);
    const theta = (frameIdx / 8) * Math.PI * 2;
    const bobPad = Math.sin(theta + 1.1) * 0.65;

    // 1. Sculpted Mossy Pond Stone at base (z = 0..13) + companion pebble
    const stones = [
      { cx: 26.5, cy: 29.0, cz: 3.6, rx: 11.4, ry: 10.2, rz: 9.8 },
      { cx: 17.5, cy: 35.0, cz: 2.0, rx:  5.8, ry:  5.2, rz: 5.4 },
    ];

    for (const s of stones) {
      for (let iz = 0; iz <= Math.ceil(s.cz + s.rz) + 1; iz++) {
        for (let iy = Math.floor(s.cy - s.ry) - 1; iy <= Math.ceil(s.cy + s.ry) + 1; iy++) {
          for (let ix = Math.floor(s.cx - s.rx) - 1; ix <= Math.ceil(s.cx + s.rx) + 1; ix++) {
            const nx = (ix - s.cx) / s.rx;
            const ny = (iy - s.cy) / s.ry;
            const nz = (iz - s.cz) / s.rz;
            const bump = 0.06 * Math.sin(ix * 0.45 + iy * 0.35) + 0.05 * Math.cos(iz * 0.55 - ix * 0.3);
            if (nx * nx + ny * ny + nz * nz <= 1.0 + bump) {
              const len = Math.max(0.001, Math.hypot(nx, ny, nz));
              const unx = nx / len, uny = ny / len, unz = nz / len;
              // Crisp emerald moss cap perched on top-back/left crown (keeping bright grey river stone clearly readable!)
              const mossNoise = Math.sin(ix * 0.52) * Math.cos(iy * 0.52);
              const isMoss = iz >= 8 && unz > 0.55 && (uny < 0.35) && (unz + mossNoise * 0.22 > 0.64);
              const col = isMoss
                ? shadeGreen(unx, uny, unz, 0.14)
                : iz <= 2
                  ? idx.ST_DEEP
                  : shadeStone(unx, uny, unz);
              vol.set(ix, iy, iz, col);
            }
          }
        }
      }
    }

    // 2. Small notched lily pad resting right beside the mossy pond stone
    const smallPad = {
      cx: 41.5, cy: 37.5, baseZ: 2.3 + bobPad,
      radius: 8.6, notchAngle: -0.60, notchHalf: 0.38,
    };
    drawLilyPad(vol, smallPad);

    // Helper: sweep a slender, 100% continuous curved cattail stalk + velvety brown cigar head
    function drawCattailStalk({ x0, y0, z0, leanX, leanY, height, swayAmp, swayLag, headStart, headEnd, headR, stemR }) {
      const steps = Math.ceil(height * 4.0);
      const swayX = swayAmp * Math.sin(theta + swayLag);
      const swayY = swayAmp * 0.45 * Math.cos(theta + swayLag);

      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const bend = u * u;
        const px = x0 + leanX * bend + swayX * Math.pow(u, 1.75);
        const py = y0 + leanY * bend + swayY * Math.pow(u, 1.75);
        const pz = z0 + u * height;

        const inHead = u >= headStart && u <= headEnd;
        let rHere;
        if (inHead) {
          const hu = (u - headStart) / (headEnd - headStart);
          const taper = smoothstep(0.0, 0.15, hu) * smoothstep(1.0, 0.85, hu);
          rHere = Math.max(stemR, headR * (0.45 + 0.55 * taper));
        } else if (u > headEnd) {
          const tu = (u - headEnd) / Math.max(0.01, 1 - headEnd);
          rHere = Math.max(1.12, stemR * (0.98 - 0.16 * tu));
        } else {
          rHere = Math.max(1.15, stemR * (1.10 - 0.14 * u));
        }

        const ri = Math.ceil(rHere) + 1;
        for (let dz = -ri; dz <= ri; dz++) {
          for (let dy = -ri; dy <= ri; dy++) {
            for (let dx = -ri; dx <= ri; dx++) {
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 > rHere * rHere) continue;
              const ix = Math.round(px + dx);
              const iy = Math.round(py + dy);
              const iz = Math.round(pz + dz);
              const len = Math.max(0.01, Math.sqrt(d2));
              const nx = dx / len, ny = dy / len, nz = dz / len * 0.35 + 0.15;
              const col = inHead
                ? shadeCattail(nx, ny, nz)
                : shadeGreen(nx, ny, nz, 0.06);
              vol.set(ix, iy, iz, col);
            }
          }
        }
      }
    }

    // Helper: sweep a slender, airy arching reed leaf blade (graceful C-curve, zero floating specks!)
    function drawArchingReed({ x0, y0, z0, dirAng, reach, height, swayAmp, swayLag, baseW, tipW }) {
      const steps = 110;
      const cosA = Math.cos(dirAng);
      const sinA = Math.sin(dirAng);
      const perpX = -sinA;
      const perpY = cosA;
      const sway = swayAmp * Math.sin(theta + swayLag);

      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        // Graceful botanical S/C arch: rises cleanly then arches outward with airy separation!
        const rDist = reach * Math.pow(u, 1.50) + sway * Math.pow(u, 1.85);
        const zCur = z0 + height * Math.sin(u * Math.PI * 0.56);
        const px = x0 + cosA * rDist + perpX * (sway * 0.35 * u * u);
        const py = y0 + sinA * rDist + perpY * (sway * 0.35 * u * u);

        const wHere = baseW * (1 - u) + tipW * u;
        const thick = Math.max(1.12, 1.28 - 0.16 * u);
        const vCount = Math.max(1, Math.ceil(wHere * 1.4));

        for (let iv = -vCount; iv <= vCount; iv++) {
          const vf = iv / vCount;
          const bx = px + perpX * (vf * wHere);
          const by = py + perpY * (vf * wHere);
          const ti = Math.ceil(thick);
          for (let dz = -ti; dz <= ti; dz++) {
            for (let dy = -ti; dy <= ti; dy++) {
              for (let dx = -ti; dx <= ti; dx++) {
                if (dx * dx + dy * dy + dz * dz > thick * thick) continue;
                const ix = Math.round(bx + dx);
                const iy = Math.round(by + dy);
                const iz = Math.round(zCur + dz);
                const nx = cosA * 0.35 + perpX * vf * 0.5 + dx * 0.25;
                const ny = sinA * 0.35 + perpY * vf * 0.5 + dy * 0.25;
                const nz = 0.55 - u * 0.28 + dz * 0.35;
                vol.set(ix, iy, iz, shadeGreen(nx, ny, nz, 0.12 + u * 0.10));
              }
            }
          }
        }
      }
    }

    // 3. Three slender fanned velvety brown cattail stalks rising gracefully out of the mossy stone (z = 6..56!)
    drawCattailStalk({
      x0: 27.0, y0: 25.5, z0: 6,
      leanX: -3.8, leanY: -2.5, height: 49.5, // peaks z = 55..56
      swayAmp: 3.6, swayLag: 0.0,
      headStart: 0.64, headEnd: 0.87, headR: 2.75, stemR: 1.25,
    });
    drawCattailStalk({
      x0: 32.0, y0: 27.0, z0: 6,
      leanX: 8.2, leanY: -1.5, height: 39.5, // peaks z = 45..46
      swayAmp: 3.2, swayLag: 0.85,
      headStart: 0.60, headEnd: 0.86, headR: 2.55, stemR: 1.22,
    });
    drawCattailStalk({
      x0: 21.8, y0: 27.0, z0: 6,
      leanX: -9.0, leanY: 2.2, height: 31.5, // peaks z = 37..38
      swayAmp: 2.8, swayLag: 1.65,
      headStart: 0.57, headEnd: 0.85, headR: 2.40, stemR: 1.20,
    });

    // 4. Five sleek, widely fanned arching green reed blades with airy daylight separation!
    drawArchingReed({
      x0: 29.5, y0: 24.0, z0: 7,
      dirAng: -0.95, reach: 14.5, height: 41.0, swayAmp: 3.4, swayLag: 0.45, baseW: 1.45, tipW: 0.65,
    });
    drawArchingReed({
      x0: 33.5, y0: 29.5, z0: 7,
      dirAng: 0.18, reach: 16.5, height: 27.0, swayAmp: 3.2, swayLag: 1.20, baseW: 1.50, tipW: 0.68,
    });
    drawArchingReed({
      x0: 21.0, y0: 29.5, z0: 7,
      dirAng: 2.70, reach: 15.5, height: 28.5, swayAmp: 3.0, swayLag: 2.05, baseW: 1.45, tipW: 0.68,
    });
    drawArchingReed({
      x0: 25.5, y0: 32.0, z0: 7,
      dirAng: 1.80, reach: 13.5, height: 20.5, swayAmp: 2.5, swayLag: 2.85, baseW: 1.35, tipW: 0.65,
    });
    drawArchingReed({
      x0: 24.5, y0: 23.0, z0: 7,
      dirAng: -2.20, reach: 14.0, height: 36.5, swayAmp: 3.3, swayLag: 3.60, baseW: 1.40, tipW: 0.65,
    });

    // 5. Outline-free aqua ripples hugging stone + pebble + small lily pad
    drawPondRipples(
      vol,
      [
        { cx: 26.5, cy: 29.0, r: 11.2 },
        { cx: 17.5, cy: 35.0, r: 5.6 },
        { cx: smallPad.cx, cy: smallPad.cy, r: smallPad.radius },
      ],
      2,
      theta
    );

    return vol.vox;
  }

  const lilyFrames = Array.from({ length: 8 }, (_, f) => renderLilyCluster(f));
  const cattailFrames = Array.from({ length: 8 }, (_, f) => renderCattails(f));

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'pond_foliage',
    title: 'Courtyard Pond — Lily Pads, Lotus & Cattails',
    accentHex: '#ec7ea6',
    accentBorderHex: '#ffb4cf',
    voxW,
    voxL,
    voxH,
    canvasW: 256,
    canvasH: 160,
    zMidRef: 22.0,
    pyBase: 94,
    palSpec,
    states: {
      lily_cluster: lilyFrames,
      cattails: cattailFrames,
    },
    defaultState: 'lily_cluster',
    minCluster: 8,
    shadowStyle: 'water',
    bgRGBA: [228, 245, 252, 255],
    sliceZs: [2, 4, 8, 12, 15],
    sliceNames: ['Z02 WATER', 'Z04 PADS', 'Z08 PETAL', 'Z12 BLOOM', 'Z15 TIP'],
    checkSymmetry: true,
    buildViewer: 'foliage-viewer.html',
  });
}

// ============================================================================
// ASSET 3: pond_bench — Sunlit Cedar Pond-Side Nap Bench (84 x 44 x 40)
// ============================================================================
function buildPondBench() {
  const voxW = 84, voxL = 44, voxH = 40;
  const palSpec = createPropPalette({
    swatches: [
      ...CEDAR_SWATCHES,
      // Dark slate metal hairpin / architectural sled frame legs
      { key: 'M_HI',    rgba: [128, 140, 160, 255], crease: 'M_MID' },   // #808CA0
      { key: 'M_LIT',   rgba: [94, 104, 124, 255],  crease: 'M_MID' },   // #5E687C
      { key: 'M_MID',   rgba: [68, 74, 92, 255],    crease: 'M_DARK' },  // #444A5C
      { key: 'M_DARK',  rgba: [42, 45, 58, 255],    crease: 'M_DARK' },  // #2A2D3A
      // Cozy soft teal-sage throw cushion (matches Jan's sunlit courtyard vibe!)
      { key: 'T_HI',    rgba: [198, 238, 226, 255], crease: 'T_MID' },   // #C6EEE2
      { key: 'T_LIT',   rgba: [142, 208, 194, 255], crease: 'T_SHAD' },  // #8ED0C2
      { key: 'T_MID',   rgba: [96, 172, 160, 255],  crease: 'T_SHAD' },  // #60ACA0
      { key: 'T_SHAD',  rgba: [62, 128, 122, 255],  crease: 'T_DEEP' },  // #3E807A
      { key: 'T_DEEP',  rgba: [38, 86, 86, 255],    crease: 'T_DEEP' },  // #265656
      // Warm cream woven stripe & stitched corner-knot accent
      { key: 'CR_HI',   rgba: [246, 238, 218, 255], crease: 'CR_SHAD' }, // #F6EEDA
      { key: 'CR_SHAD', rgba: [206, 192, 164, 255], crease: 'CR_SHAD' }, // #CEC0A4
    ],
    fxSwatches: [],
  });
  const { idx } = palSpec;

  function shadeMetal(nx, ny, nz) {
    const ndl = dotLight(nx, ny, nz);
    if (ndl > 0.56) return idx.M_HI;
    if (ndl > 0.16) return idx.M_LIT;
    if (ndl > -0.24) return idx.M_MID;
    return idx.M_DARK;
  }

  function shadeCushion(nx, ny, nz, weave = 0) {
    const ndl = dotLight(nx, ny, nz) + weave;
    if (ndl > 0.64) return idx.T_HI;
    if (ndl > 0.28) return idx.T_LIT;
    if (ndl > -0.10) return idx.T_MID;
    if (ndl > -0.45) return idx.T_SHAD;
    return idx.T_DEEP;
  }

  function renderBenchFrame() {
    const { vox, set } = createVolume(voxW, voxL, voxH);

    // 1. Dark Slate Metal Trapezoid Hairpin / Sled Frame Legs (z = 0..17)
    // Tucked cleanly inside the wooden seat footprint (iy = 8..34) so TOP view is razor-clean!
    const legCentersX = [12.5, 70.5];
    for (const lx of legCentersX) {
      const ix0 = Math.floor(lx - 1.5);
      const ix1 = Math.ceil(lx + 1.5);

      // Floor runner rail (iy = 8..34, z = 0..2)
      for (let iz = 0; iz <= 2; iz++) {
        for (let iy = 8; iy <= 34; iy++) {
          for (let ix = ix0; ix <= ix1; ix++) {
            const nx = ix === ix0 ? -1 : ix === ix1 ? 1 : 0;
            const ny = iy === 8 ? -1 : iy === 34 ? 1 : 0;
            const nz = iz === 2 ? 1 : iz === 0 ? -1 : 0;
            set(ix, iy, iz, shadeMetal(nx * 0.6, ny * 0.4, nz));
          }
        }
      }

      // Two splayed hairpin/trapezoid leg uprights per end
      for (const leg of [
        { yBot: 9.5,  yTop: 11.2 },
        { yBot: 32.5, yTop: 30.8 },
      ]) {
        for (let s = 0; s <= 48; s++) {
          const t = s / 48;
          const cy = leg.yBot + (leg.yTop - leg.yBot) * t;
          const cz = 1.0 + 16.5 * t;
          const iz = Math.round(cz);
          for (let dy = -1; dy <= 1; dy++) {
            const iy = Math.round(cy + dy);
            for (let ix = ix0; ix <= ix1; ix++) {
              const nx = ix === ix0 ? -1 : ix === ix1 ? 1 : 0;
              const ny = dy === 0 ? 0 : Math.sign(dy);
              set(ix, iy, iz, shadeMetal(nx * 0.75, ny * 0.65, 0.2));
            }
          }
        }
      }

      // Upper steel cross-saddle supporting the cedar slats (iy = 9..33, z = 16..17)
      for (let iz = 16; iz <= 17; iz++) {
        for (let iy = 9; iy <= 33; iy++) {
          for (let ix = ix0; ix <= ix1; ix++) {
            const nx = ix === ix0 ? -1 : ix === ix1 ? 1 : 0;
            set(ix, iy, iz, shadeMetal(nx * 0.7, 0, iz === 16 ? -0.6 : 0.2));
          }
        }
      }
    }

    // Horizontal steel longitudinal stretcher tying left & right leg frames (z = 5..7, iy = 20..22)
    for (let iz = 5; iz <= 7; iz++) {
      for (let iy = 20; iy <= 22; iy++) {
        for (let ix = 13; ix <= 70; ix++) {
          const ny = iy === 20 ? -1 : iy === 22 ? 1 : 0;
          const nz = iz === 7 ? 1 : iz === 5 ? -1 : 0;
          set(ix, iy, iz, shadeMetal(0, ny * 0.6, nz * 0.8));
        }
      }
    }
    // Crossbar junctions at left & right legs (z = 5..7, iy = 10..32)
    for (const lx of legCentersX) {
      const ix0 = Math.floor(lx - 0.5);
      const ix1 = Math.ceil(lx + 0.5);
      for (let iz = 5; iz <= 7; iz++) {
        for (let iy = 10; iy <= 32; iy++) {
          for (let ix = ix0; ix <= ix1; ix++) {
            set(ix, iy, iz, shadeMetal(ix === ix0 ? -0.7 : 0.7, 0, iz === 7 ? 0.8 : -0.4));
          }
        }
      }
    }

    // Under-seat dark slate steel perimeter apron rails (z = 16..17)
    for (const [ay0, ay1] of [[10, 11], [31, 32]]) {
      for (let iz = 16; iz <= 17; iz++) {
        for (let iy = ay0; iy <= ay1; iy++) {
          for (let ix = 12; ix <= 71; ix++) {
            set(ix, iy, iz, shadeMetal(0, ay0 < 20 ? -0.8 : 0.8, iz === 16 ? -0.7 : 0));
          }
        }
      }
    }
    // Central under-seat steel cross-rib at ix = 40..43
    for (let iz = 16; iz <= 17; iz++) {
      for (let iy = 9; iy <= 33; iy++) {
        for (let ix = 40; ix <= 43; ix++) {
          set(ix, iy, iz, shadeMetal(ix === 40 ? -0.7 : ix === 43 ? 0.7 : 0, 0, -0.5));
        }
      }
    }

    // 2. Cozy Slatted Warm-Cedar Bench Seat (76 x 31 vox: ix = 4..79, iy = 6..36, z = 18..22!)
    const slats = [
      [7, 11],
      [13, 17],
      [19, 23],
      [25, 29],
      [31, 35],
    ];

    // Mitered outer cedar end-caps (ix = 4..7 and ix = 76..79)
    for (let iz = 18; iz <= 22; iz++) {
      const isTop = iz === 22;
      const isBot = iz === 18;
      for (const [ex0, ex1] of [[4, 7], [76, 79]]) {
        for (let iy = 6; iy <= 36; iy++) {
          for (let ix = ex0; ix <= ex1; ix++) {
            const outerX = (ix === 4 || ix === 79);
            const outerY = (iy === 6 || iy === 36);
            if ((isTop || isBot) && outerX && outerY) continue;
            if (isTop && (outerX || outerY)) continue;

            const nx = ix === 4 ? -1 : ix === 79 ? 1 : 0;
            const ny = iy === 6 ? -1 : iy === 36 ? 1 : 0;
            const nz = isTop ? 1 : isBot ? -1 : 0.15;
            const col = shadeCedar(idx, nx, ny, nz, {
              edgeHi: (isTop && ix <= 6) || (iz === 21 && (ix === 4 || iy === 36)),
            });
            set(ix, iy, iz, col);
          }
        }
      }
    }

    // Five long warm-cedar seat slats running across ix = 8..75
    slats.forEach(([sy0, sy1], sIdx) => {
      const slatTint = ((sIdx % 3) - 1) * 0.06;
      for (let iz = 18; iz <= 22; iz++) {
        const isTop = iz === 22;
        const isBot = iz === 18;
        for (let iy = sy0; iy <= sy1; iy++) {
          const isFrontEdge = iy === sy1;
          const isBackEdge = iy === sy0;
          for (let ix = 8; ix <= 75; ix++) {
            const grain = Math.sin(ix * 0.24 + sIdx * 1.9 + iy * 0.6) > 0.72 ? -0.09 : 0;
            const isMiterSeam = isTop && (ix === 8 || ix === 75);
            let col;
            if (isMiterSeam) {
              col = idx.W_GROOVE;
            } else if (isTop) {
              if (isBackEdge) {
                col = idx.W_HI;
              } else if (isFrontEdge) {
                col = idx.W_MID;
              } else {
                col = shadeCedar(idx, -0.06, 0.1, 0.98, { plankTint: slatTint + grain });
              }
            } else {
              const ny = isFrontEdge ? 1 : isBackEdge ? -1 : 0;
              const nz = isBot ? -0.95 : 0;
              col = shadeCedar(idx, 0, ny, nz, { plankTint: slatTint });
            }
            set(ix, iy, iz, col);
          }
        }
      }
    });

    // Crisp recessed dark shadow strips inside slat gaps over steel cross-saddles
    for (const gapY of [12, 18, 24, 30]) {
      for (let ix = 8; ix <= 75; ix++) {
        const overSupport = (ix >= 11 && ix <= 14) || (ix >= 40 && ix <= 43) || (ix >= 69 && ix <= 72);
        if (overSupport) {
          set(ix, gapY, 18, idx.W_GROOVE);
        }
      }
    }

    // Subtle integrated rounded cedar end-bolster lips (ix = 5..7 and 76..78, z = 22..23)
    for (const [bx0, bx1] of [[5, 7], [76, 78]]) {
      for (let iy = 8; iy <= 34; iy++) {
        for (let iz = 22; iz <= 23; iz++) {
          if (iz === 23 && (iy === 8 || iy === 34)) continue;
          const isLeft = bx0 < 20;
          for (let ix = bx0; ix <= bx1; ix++) {
            if (iz === 23 && (ix === 7 || ix === 76)) continue; // smooth beveled inner ramp
            const nx = isLeft ? -0.45 : 0.45;
            const nz = iz === 23 ? 1.0 : 0.45;
            set(ix, iy, iz, shadeCedar(idx, nx, 0.1, nz, { edgeHi: iz === 23 && isLeft }));
          }
        }
      }
    }

    // 3. Cozy Plump Squarish Soft Teal-Sage Throw Pillow resting on the sunlit left end!
    // Pinched square pillow ears + Scandinavian woven cream linen accent stripes + tiny corner stitch tufts
    {
      const pcx = 21.0;
      const pcy = 21.5;
      const pBaseZ = 22.0;
      const ang = -0.10; // casual ~-6° cozy angle
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      const halfW = 11.4;
      const halfL = 10.6;
      const height = 6.4;

      for (let iz = 22; iz <= 29; iz++) {
        for (let iy = 8; iy <= 35; iy++) {
          for (let ix = 7; ix <= 36; ix++) {
            const dx = ix - pcx;
            const dy = iy - pcy;
            const lx = dx * cosA - dy * sinA;
            const ly = dx * sinA + dy * cosA;
            const ux = lx / halfW;
            const uy = ly / halfL;

            // Squarish pillow planform with cute pinched throw-pillow corners!
            const rPlan = Math.pow(Math.abs(ux), 3.8) + Math.pow(Math.abs(uy), 3.8);
            if (rPlan > 1.02) continue;

            // Gentle soft puff dome (higher in center, pinched smoothly down to seams at corners & edges!)
            const edgeFade = Math.sqrt(Math.max(0, 1.02 - rPlan));
            const cornerPull = 1.0 - 0.16 * (ux * ux * uy * uy);
            const zTop = pBaseZ + 1.1 + height * Math.pow(edgeFade, 0.56) * cornerPull;
            const zBot = pBaseZ + (1 - edgeFade) * 0.85;

            if (iz < zBot - 0.15 || iz > zTop) continue;

            const nx = ux * 0.82;
            const ny = uy * 0.82;
            const nz = (iz > pBaseZ + 2.2) ? 0.78 * edgeFade + 0.18 : -0.45;
            const wnx = nx * cosA + ny * sinA;
            const wny = -nx * sinA + ny * cosA;
            const len = Math.max(0.01, Math.hypot(wnx, wny, nz));

            // Stitched perimeter seam welt
            const isPiping = rPlan > 0.86 && Math.abs(iz - (pBaseZ + 2.0)) <= 0.80;
            // Subtle Scandinavian woven cream double-stripe accent running across the pillow width!
            const isCreamStripe = iz >= zTop - 1.1 && (Math.abs(Math.abs(lx) - 3.8) < 0.72) && rPlan < 0.85;
            // Cute tiny warm cream corner-stitch tassel accents on the 4 pinched ears
            const isCornerKnot = Math.abs(ux) > 0.76 && Math.abs(uy) > 0.76 && rPlan > 0.78 && iz <= pBaseZ + 2.8;
            // Soft linen cross-weave texture
            const weave = (((ix + iy) & 1) === 0 ? 0.04 : -0.04);

            let col;
            if (isCreamStripe || isCornerKnot) {
              col = dotLight(wnx / len, wny / len, nz / len) > 0.25 ? idx.CR_HI : idx.CR_SHAD;
            } else if (isPiping) {
              col = dotLight(wnx / len, wny / len, 0.25) > 0.15 ? idx.T_SHAD : idx.T_DEEP;
            } else {
              col = shadeCushion(wnx / len, wny / len, nz / len, weave);
            }
            set(ix, iy, iz, col);
          }
        }
      }
    }

    return vox;
  }

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'pond_bench',
    title: 'Courtyard Pond — Sunlit Cedar Nap Bench',
    accentHex: '#4aa89c',
    accentBorderHex: '#84dcd0',
    voxW,
    voxL,
    voxH,
    canvasW: 256,
    canvasH: 144,
    zMidRef: 14.0,
    pyBase: 81,
    palSpec,
    states: { idle: [renderBenchFrame()] },
    defaultState: 'idle',
    minCluster: 6,
    shadowStyle: 'ground',
    bgRGBA: [248, 244, 234, 255],
    sliceZs: [1, 6, 17, 21, 26],
    sliceNames: ['Z01 FEET', 'Z06 BAR', 'Z17 FRAME', 'Z21 SLATS', 'Z26 PILLOW'],
    checkSymmetry: true,
    buildViewer: 'bench-viewer.html',
  });
}

// ============================================================================
// BUILD ALL THREE PROPS
// ============================================================================
console.log('=== Building Indoor Courtyard Pond Prop Kit (pond-kit) ===\n');
buildPondDock();
console.log('\n----------------------------------------------------------\n');
buildPondFoliage();
console.log('\n----------------------------------------------------------\n');
buildPondBench();
console.log('\n=== All 3 Pond Kit props built and verified! ===');
