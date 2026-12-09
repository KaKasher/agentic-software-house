#!/usr/bin/env node
/**
 * Chunky 90s CRT Computer Workstation Prop (`crt_workstation`)
 *
 * Canonical Software House Scale (locked to 84-vox duck & z = 36 desktop):
 * - Local z = 0 sits directly on the desk surface (world z = 36)
 * - Front faces +Y (CRT glass screen, keyboard, and mouse face +Y so yaw=0 FRONT
 *   and yaw=35 Iso SE show the glowing CRT screen, mechanical keyboard, and mouse!)
 * - 6 Software-House States x 4 animated frames (24 frames total):
 *   off | coding | thinking | tests_pass | tests_fail | conflict
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clamp, smoothstep, dotLight } from '../../shared/voxel_core.mjs';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/furniture/crt-workstation');

// Volume & canvas dimensions (even X/Y for exact 0° vs 180° pixel parity)
const VOX_W = 84;
const VOX_L = 56;
const VOX_H = 64;
const CX = (VOX_W - 1) * 0.5; // 41.5
const CY = (VOX_L - 1) * 0.5; // 27.5
const STRIDE_Y = VOX_W;
const STRIDE_Z = VOX_W * VOX_L;

// 28-color bridged hue-shifted retro hardware + outline-free CRT phosphor palette
const PAL = createPropPalette({
  swatches: [
    // Warm 90s putty-beige plastic & steel casing ramp (5 shades)
    { key: 'B_HI',        rgba: [246, 239, 222, 255], crease: 'B_MID' },      // #F6EFDE sunlit top bevel / keycaps
    { key: 'B_LIGHT',     rgba: [234, 224, 202, 255], crease: 'B_SHADE' },    // #EAE0CA lit front/top putty
    { key: 'B_MID',       rgba: [208, 194, 164, 255], crease: 'B_DEEP' },     // #D0C2A4 core putty casing
    { key: 'B_SHADE',     rgba: [168, 151, 122, 255], crease: 'B_DEEP' },     // #A8977A right/under shadow
    { key: 'B_DEEP',      rgba: [122, 106, 86, 255],  crease: 'SLATE_DEEP' }, // #7A6A56 rear/recess deep umber

    // Charcoal / dark mechanical trim, vent slits, cables & modifier keys (3 shades)
    { key: 'SLATE_MID',   rgba: [96, 88, 100, 255],   crease: 'SLATE_DARK' }, // #605864 modifier keys / trim
    { key: 'SLATE_DARK',  rgba: [58, 52, 66, 255],    crease: 'SLATE_DEEP' }, // #3A3442 vents / key well / cables
    { key: 'SLATE_DEEP',  rgba: [34, 30, 44, 255],    crease: 'INK' },        // #221E2C deep slots / rubber feet

    // Dark-teal neoprene mousepad & retro logo badge ramp (3 shades)
    { key: 'PAD_LIGHT',   rgba: [54, 122, 126, 255],  crease: 'PAD_DARK' },   // #367A7E sunlit pad rim / badge
    { key: 'PAD_CORE',    rgba: [36, 88, 96, 255],    crease: 'PAD_DARK' },   // #245860 dark-teal mousepad
    { key: 'PAD_DARK',    rgba: [22, 56, 66, 255],    crease: 'SLATE_DEEP' }, // #163842 mousepad edge shade

    // Vintage 90s burnt-orange tactile power switch accent (1 shade)
    { key: 'RUST_ACCENT', rgba: [216, 94, 54, 255],   crease: 'B_DEEP' },     // #D85E36 retro power switch
  ],
  // Outline-free emissive CRT glass, terminal syntax/status graphics, & status LEDs (15 shades)
  // Total = 1 (INK) + 12 (solid) + 15 (FX) = 28 colors (strictly <= 28 budget)
  fxSwatches: [
    // Recessed dark-teal CRT phosphor glass & curved glare (4 shades)
    { key: 'FX_CRT_DEEP',    rgba: [15, 27, 34, 255] },    // #0F1B22 deep active terminal backdrop
    { key: 'FX_CRT_GLASS',   rgba: [28, 48, 58, 255] },    // #1C303A dark-teal curved CRT glass
    { key: 'FX_CRT_SHEEN',   rgba: [48, 84, 96, 255] },    // #305460 curved glass soft reflection
    { key: 'FX_CRT_GLARE',   rgba: [128, 180, 186, 255] }, // #80B4BA crisp diagonal glass highlight

    // Coding & Tests-Pass phosphor greens / cyan (4 shades)
    { key: 'FX_EMERALD_DIM', rgba: [26, 124, 86, 255] },   // #1A7C56 phosphor glow / status bar
    { key: 'FX_EMERALD',     rgba: [56, 214, 126, 255] },  // #38D67E vivid emerald checkmark / code / LED
    { key: 'FX_MINT',        rgba: [156, 255, 200, 255] }, // #9CFFC8 bright mint syntax / check shine
    { key: 'FX_CYAN',        rgba: [82, 224, 248, 255] },  // #52E0F8 bright cyan keywords / spinner dots

    // Thinking & Conflict ambers / gold (3 shades)
    { key: 'FX_AMBER_DIM',   rgba: [152, 92, 24, 255] },   // #985C18 standby LED / warm trail
    { key: 'FX_AMBER',       rgba: [248, 166, 42, 255] },  // #F8A62A amber spinner / conflict / HDD LED
    { key: 'FX_GOLD',        rgba: [255, 234, 124, 255] }, // #FFEA7C bright gold highlight

    // Tests-Fail & Conflict crimsons (3 shades)
    { key: 'FX_RED_DIM',     rgba: [138, 30, 46, 255] },   // #8A1E2E alert frame wash / dim red LED
    { key: 'FX_RED',         rgba: [242, 62, 74, 255] },   // #F23E4A vivid crimson X / error bars
    { key: 'FX_CORAL',       rgba: [255, 160, 154, 255] }, // #FFA09A hot flash core

    // Crisp pure emissive white for cursor / sparkle / warning exclamation (1 shade)
    { key: 'FX_WHITE',       rgba: [244, 252, 255, 255] }, // #F4FCFF cursor / crisp icon core
  ],
});

const C = PAL.idx;

// --- Voxel grid helpers ---
function setVox(vox, ix, iy, iz, val) {
  if (ix < 0 || ix >= VOX_W || iy < 0 || iy >= VOX_L || iz < 0 || iz >= VOX_H) return;
  vox[iz * STRIDE_Z + iy * STRIDE_Y + ix] = val;
}

function getVox(vox, ix, iy, iz) {
  if (ix < 0 || ix >= VOX_W || iy < 0 || iy >= VOX_L || iz < 0 || iz >= VOX_H) return 0;
  return vox[iz * STRIDE_Z + iy * STRIDE_Y + ix];
}

// Directional cel-shader aligned to shared sunlit key light (-0.26, 0.56, 0.787)
function shadePutty(nx, ny, nz, bias = 0) {
  const len = Math.hypot(nx, ny, nz) || 1;
  const ndl = dotLight(nx / len, ny / len, nz / len) + bias;
  if (ndl > 0.72) return C.B_HI;
  if (ndl > 0.34) return C.B_LIGHT;
  if (ndl > -0.06) return C.B_MID;
  if (ndl > -0.45) return C.B_SHADE;
  return C.B_DEEP;
}

// Smooth superellipse norm: <= 1 inside rounded rectangle
function superNorm(ax, az, rx, rz, p = 4.0) {
  return Math.pow(Math.pow(Math.abs(ax) / rx, p) + Math.pow(Math.abs(az) / rz, p), 1 / p);
}

// ============================================================================
// 1. STATIC RETRO 90s WORKSTATION HARDWARE SCULPT
// ============================================================================
function buildStaticWorkstation() {
  const vox = new Uint8Array(VOX_W * VOX_L * VOX_H);

  // --------------------------------------------------------------------------
  // A. HORIZONTAL RETRO BEIGE DESKTOP PC UNIT (z = 0..11, x = -24..+24, y = -22..+5.5)
  // --------------------------------------------------------------------------
  const pcX0 = 18, pcX1 = 65; // 48 vox wide (x = -23.5 .. +23.5)
  const pcY0 = 5,  pcY1 = 33; // 29 vox deep (y = -22.5 .. +5.5)
  const pcZ0 = 1,  pcZ1 = 11; // 11 vox tall above 1-vox rubber feet

  // 4 recessed dark rubber feet at z = 0
  for (const [fx0, fx1] of [[20, 25], [58, 63]]) {
    for (const [fy0, fy1] of [[7, 11], [27, 31]]) {
      for (let iy = fy0; iy <= fy1; iy++) {
        for (let ix = fx0; ix <= fx1; ix++) {
          setVox(vox, ix, iy, 0, C.SLATE_DEEP);
        }
      }
    }
  }

  // Main beige steel chassis + molded front plastic bezel
  for (let iz = pcZ0; iz <= pcZ1; iz++) {
    for (let iy = pcY0; iy <= pcY1; iy++) {
      for (let ix = pcX0; ix <= pcX1; ix++) {
        const dxL = ix - pcX0, dxR = pcX1 - ix;
        const dyB = iy - pcY0, dyF = pcY1 - iy;
        const dzD = iz - pcZ0, dzU = pcZ1 - iz;

        // Soften the 4 top outer corners slightly
        const cornerTop = (dzU === 0 ? 1 : 0) + (dxL === 0 || dxR === 0 ? 1 : 0) + (dyF === 0 || dyB === 0 ? 1 : 0);
        if (cornerTop >= 3) continue;

        let nx = 0, ny = 0, nz = 0;
        if (dxL <= 1) nx -= (2 - dxL);
        if (dxR <= 1) nx += (2 - dxR);
        if (dyB <= 1) ny -= (2 - dyB);
        if (dyF <= 1) ny += (2 - dyF);
        if (dzD === 0) nz -= 1.5;
        if (dzU <= 1) nz += (2 - dzU) * 1.4;
        if (nx === 0 && ny === 0 && nz === 0) nz = 1;

        let col = shadePutty(nx, ny, nz);

        // Crisp sunlit front-top bevel highlight along front plastic bezel
        if (dzU === 0 && dyF === 0 && dxL > 1 && dxR > 1) {
          col = C.B_HI;
        }
        // Molded parting seam separating front bezel (iy = 31..33) from steel U-cover (iy = 5..30)
        if (iy === 30 && (dzU === 0 || dxL === 0 || dxR === 0)) {
          col = dzU === 0 ? C.B_SHADE : C.B_DEEP;
        }
        // Subtle front bezel perimeter lip
        if (dyF === 0 && iz === 10 && ix >= pcX0 + 1 && ix <= pcX1 - 1) {
          col = C.B_HI;
        }
        if (dyF === 0 && iz === 2 && ix >= pcX0 + 1 && ix <= pcX1 - 1) {
          col = C.B_SHADE;
        }

        setVox(vox, ix, iy, iz, col);
      }
    }
  }

  // PC Left & Right Side Cooling Louvers (3 clean horizontal dark slots with 2-vox ribs)
  for (const sideX of [pcX0, pcX1]) {
    for (const lz of [4, 6, 8]) {
      for (let iy = 10; iy <= 24; iy++) {
        setVox(vox, sideX, iy, lz, C.SLATE_DARK);
      }
    }
  }

  // PC Front Panel Features (iy = 33, cleanly unoccluded at z = 4..10 above keyboard!)
  // 1) Left recessed intake vent grille (ix = 20..35, z = 5, 7, 9) + vintage teal brand badge
  for (let iz = 5; iz <= 9; iz++) {
    for (let ix = 20; ix <= 35; ix++) {
      if (iz === 5 || iz === 7 || iz === 9) {
        setVox(vox, ix, pcY1, iz, C.SLATE_DARK);
        setVox(vox, ix, pcY1 - 1, iz, C.SLATE_DEEP);
      } else {
        setVox(vox, ix, pcY1, iz, C.B_MID);
      }
    }
  }
  // Small retro teal manufacturer badge on upper-left PC bezel
  for (let iz = 8; iz <= 9; iz++) {
    for (let ix = 20; ix <= 23; ix++) {
      setVox(vox, ix, pcY1, iz, iz === 9 ? C.PAD_LIGHT : C.PAD_CORE);
    }
  }

  // 2) Crisp Recessed 3.5" Floppy Drive Bay (ix = 38..52, iz = 5..10)
  // Molded outer bay trim highlight around the recessed drive faceplate
  for (let ix = 38; ix <= 52; ix++) {
    setVox(vox, ix, pcY1, 10, C.B_HI);
    setVox(vox, ix, pcY1, 5, C.B_LIGHT);
  }
  for (let iz = 6; iz <= 9; iz++) {
    for (let ix = 39; ix <= 51; ix++) {
      setVox(vox, ix, pcY1, iz, 0);
      setVox(vox, ix, pcY1 - 1, iz, iz === 9 ? C.B_SHADE : C.B_MID);
    }
  }
  // Dark horizontal 3.5" floppy disk insertion slot + classic center finger cutout
  for (let ix = 40; ix <= 50; ix++) {
    setVox(vox, ix, pcY1 - 1, 8, C.SLATE_DEEP);
    setVox(vox, ix, pcY1 - 2, 8, C.SLATE_DEEP);
  }
  for (let ix = 44; ix <= 46; ix++) {
    setVox(vox, ix, pcY1 - 1, 7, C.SLATE_DARK);
  }
  // Crisp raised square floppy eject button (right below right side of slot)
  for (let ix = 48; ix <= 50; ix++) {
    setVox(vox, ix, pcY1, 6, C.B_HI);
    setVox(vox, ix, pcY1 - 1, 6, C.B_LIGHT);
  }

  // 3) Far-Right Tactile Retro Power Switch (ix = 59..62, iz = 6..8, burnt-orange toggle!)
  for (let iz = 6; iz <= 8; iz++) {
    for (let ix = 59; ix <= 62; ix++) {
      setVox(vox, ix, pcY1, iz, C.SLATE_DARK);
    }
  }
  for (let iz = 6; iz <= 8; iz++) {
    for (let ix = 60; ix <= 61; ix++) {
      setVox(vox, ix, pcY1 + 1, iz, C.RUST_ACCENT);
    }
  }

  // 4) Rear PC Panel Details (iy = 5, visible from BACK 180°!)
  // Power supply circular exhaust fan grille (left rear: ix = 21..31, iz = 3..9)
  for (let iz = 3; iz <= 9; iz++) {
    for (let ix = 21; ix <= 31; ix++) {
      const r = Math.hypot((ix - 26) * 0.9, (iz - 6) * 1.15);
      if (r <= 3.6) {
        const isVent = (iz % 2 === 1) || (ix % 2 === 1);
        setVox(vox, ix, pcY0, iz, isVent ? C.SLATE_DEEP : C.SLATE_DARK);
      }
    }
  }
  // Rear IEC power socket & expansion card I/O slot brackets
  for (let iz = 5; iz <= 8; iz++) {
    for (let ix = 34; ix <= 37; ix++) {
      setVox(vox, ix, pcY0, iz, C.SLATE_DEEP);
    }
  }
  for (let ix = 45; ix <= 61; ix += 3) {
    for (let iz = 3; iz <= 9; iz++) {
      setVox(vox, ix, pcY0, iz, C.SLATE_MID);
      setVox(vox, ix + 1, pcY0, iz, C.SLATE_DARK);
    }
  }

  // --------------------------------------------------------------------------
  // B. SWIVEL TILT-STAND PEDESTAL (z = 11..16, centered at x = 0, y = -3.5)
  // --------------------------------------------------------------------------
  const standCY = 24.0;
  for (let iz = 11; iz <= 16; iz++) {
    let rx, ry, shadeBias = 0;
    if (iz === 11)      { rx = 14.2; ry = 10.8; shadeBias = -0.10; }
    else if (iz === 12) { rx = 13.0; ry = 9.8;  shadeBias = 0.04;  } // crisp sunlit swivel plate lip
    else if (iz === 13) { rx = 9.0;  ry = 7.2;  shadeBias = -0.36; } // recessed dark swivel neck
    else if (iz === 14) { rx = 8.4;  ry = 6.8;  shadeBias = -0.42; }
    else if (iz === 15) { rx = 10.6; ry = 8.2;  shadeBias = -0.30; }
    else                { rx = 12.2; ry = 9.2;  shadeBias = -0.20; }

    for (let iy = 12; iy <= 36; iy++) {
      for (let ix = 25; ix <= 58; ix++) {
        const dx = ix - CX;
        const dy = iy - standCY;
        const d = superNorm(dx, dy, rx, ry, 3.2);
        if (d <= 1.0) {
          let col = shadePutty(dx / rx, dy / ry, iz === 12 ? 0.85 : (iz === 11 ? 0.25 : -0.15), shadeBias);
          if (iz === 13 || iz === 14) {
            col = dotLight(dx / rx, dy / ry, 0) > 0.2 ? C.B_SHADE : C.B_DEEP;
          }
          setVox(vox, ix, iy, iz, col);
        }
      }
    }
  }

  // Subtle ambient contact shadow ring on top of PC right around swivel base
  for (let iy = 11; iy <= 37; iy++) {
    for (let ix = 25; ix <= 58; ix++) {
      const d = superNorm(ix - CX, iy - standCY, 15.2, 11.8, 3.2);
      if (d > 0.94 && d <= 1.10 && getVox(vox, ix, iy, 11) !== 0) {
        setVox(vox, ix, iy, 11, C.B_SHADE);
      }
    }
  }

  // --------------------------------------------------------------------------
  // C. CHUNKY CURVED-BACK RETRO CRT MONITOR (z = 15..48, iy = 6..34)
  // --------------------------------------------------------------------------
  function crtSectionProfile(iy) {
    // 1) Thick molded front bezel frame: iy = 29..34
    if (iy >= 29) {
      const frontChamfer = iy === 34 ? 0.55 : 0.0;
      const seamIndent = iy === 29 ? 0.50 : 0.0;
      const trim = frontChamfer + seamIndent;
      return {
        hw: 19.0 - trim,
        zBot: 15.0 + trim * 0.6,
        zTop: 48.0 - trim * 0.65,
        pow: 5.5,
      };
    }
    // 2) Mid tapered CRT tube shell: iy = 17..28
    if (iy >= 17) {
      const t = (28 - iy) / 11.0;
      const ts = smoothstep(0, 1, t);
      return {
        hw: 18.6 - 3.6 * ts,       // 18.6 -> 15.0
        zBot: 15.3 + 4.5 * ts,     // 15.3 -> 19.8 (lifted rear belly above swivel!)
        zTop: 47.8 - 2.3 * ts,     // 47.8 -> 45.5 (sleek sunlit sloped roof!)
        pow: 4.8 - 0.6 * ts,
      };
    }
    // 3) Stepped rear cathode-ray gun yoke hump: iy = 6..16
    const t = (16 - iy) / 10.0;
    const ts = smoothstep(0, 1, t);
    const backRound = iy <= 7 ? (8 - iy) * 0.85 : 0;
    return {
      hw: 13.4 - 2.9 * ts - backRound,          // 13.4 -> 10.5 (distinct step at iy=16!)
      zBot: 21.4 + 3.0 * ts + backRound * 0.5,  // 21.4 -> 24.4
      zTop: 43.0 - 3.0 * ts - backRound * 0.5,  // 43.0 -> 40.0
      pow: 4.2,
    };
  }

  for (let iy = 6; iy <= 34; iy++) {
    const prof = crtSectionProfile(iy);
    const profPrev = crtSectionProfile(Math.max(6, iy - 1));
    const profNext = crtSectionProfile(Math.min(34, iy + 1));

    const zMid = (prof.zBot + prof.zTop) * 0.5;
    const hz = (prof.zTop - prof.zBot) * 0.5;
    const dhwDy = (profNext.hw - profPrev.hw) * 0.5;
    const dzTopDy = (profNext.zTop - profPrev.zTop) * 0.5;
    const dzBotDy = (profNext.zBot - profPrev.zBot) * 0.5;

    for (let iz = Math.floor(prof.zBot); iz <= Math.ceil(prof.zTop); iz++) {
      for (let ix = Math.floor(CX - prof.hw); ix <= Math.ceil(CX + prof.hw); ix++) {
        const dx = ix - CX;
        const dz = iz - zMid;
        const sn = superNorm(dx, dz, prof.hw, hz, prof.pow);
        if (sn > 1.0) continue;

        // Compute normalized cross-section (nx, nz) FIRST so gentle rear Y-slope
        // never overwhelms the overhead sunlit roof normal!
        const ux = dx / prof.hw;
        const uz = dz / hz;
        const p = prof.pow;
        let gx = Math.sign(ux) * Math.pow(Math.abs(ux), p - 1) / prof.hw;
        let gz = Math.sign(uz) * Math.pow(Math.abs(uz), p - 1) / hz;
        const gLen = Math.hypot(gx, gz) || 1;
        let nx = gx / gLen;
        let nz = gz / gLen;
        let ny = 0;

        if (iy === 34) {
          // Front bezel face: mostly +Y with slight edge bevel roll-off
          ny = 1.0;
          const rim = smoothstep(0.86, 1.0, sn);
          nx *= 0.45 * rim;
          nz *= 0.45 * rim;
        } else if (iy === 6) {
          // Backplate of rear yoke: mostly -Y with slight rounded corner roll-off
          ny = -1.0;
          const rim = smoothstep(0.82, 1.0, sn);
          nx *= 0.45 * rim;
          nz *= 0.45 * rim;
        } else {
          // True geometric surface slope along Y (strictly scaled against unit (nx, nz)!)
          if (Math.abs(ux) >= Math.abs(uz)) {
            ny = -clamp(dhwDy * 0.65, -0.45, 0.45);
          } else if (uz > 0) {
            ny = -clamp(dzTopDy * 0.75, -0.35, 0.35);
          } else {
            ny = clamp(dzBotDy * 0.75, -0.45, 0.45);
          }
          // Step-shoulder rear face at iy = 17 where mid-shell steps down to rear yoke
          if (iy === 17) {
            const profBack = crtSectionProfile(16);
            const zMidB = (profBack.zBot + profBack.zTop) * 0.5;
            const hzB = (profBack.zTop - profBack.zBot) * 0.5;
            if (superNorm(dx, iz - zMidB, profBack.hw, hzB, profBack.pow) > 0.96) {
              ny = -1.1; // clean rear step-down shoulder!
            }
          }
        }

        let col = shadePutty(nx, ny, nz);

        // Crisp sunlit upper-left bevel crown along the front bezel (iy = 33..34)
        if (iy >= 33 && iz >= 47 && dx < 14) col = C.B_HI;
        if (iy === 34 && iz >= 46 && dx < 12) col = C.B_HI;

        // Crisp sunlit top crown highlight on front half of the sloped mid-housing
        if (iy >= 24 && iy <= 32 && iz >= Math.floor(prof.zTop) && Math.abs(dx) < prof.hw - 2.5) {
          col = dx < 4 ? C.B_HI : C.B_LIGHT;
        }

        // Clean molded parting seam between front bezel and rear tube housing at iy = 29
        if (iy === 29 && sn > 0.88) {
          col = nz > 0.5 ? C.B_MID : C.B_DEEP;
        }
        // Subtle lower chin horizontal trim line at z = 19 on front face
        if (iy === 34 && iz === 19 && Math.abs(dx) <= 16.5) {
          col = C.B_SHADE;
        }

        setVox(vox, ix, iy, iz, col);
      }
    }
  }

  // --- Carve Stepped Recessed CRT Screen Opening (iy = 30..34) ---
  for (let iz = 20; iz <= 45; iz++) {
    for (let ix = 25; ix <= 58; ix++) {
      const dx = ix - CX;
      const dz = iz - 32.5;

      // Outer bevel lip at iy = 34
      const dOuter = superNorm(dx, dz, 15.6, 11.7, 6.0);
      if (dOuter <= 1.0) {
        setVox(vox, ix, 34, iz, 0);
      } else if (dOuter <= 1.08) {
        const rimCol = dz < -6 ? C.B_HI : (dx > 8 ? C.B_LIGHT : C.B_SHADE);
        setVox(vox, ix, 34, iz, rimCol);
      }

      // Stepped inner bevel wall at iy = 33
      const dMid = superNorm(dx, dz, 14.6, 10.9, 5.5);
      if (dMid <= 1.0) {
        setVox(vox, ix, 33, iz, 0);
      } else if (dOuter <= 1.0) {
        let bevelCol = C.B_SHADE;
        if (dz < -7.5) bevelCol = C.B_LIGHT;       // sunlit bottom inner sill!
        else if (dz > 7.5) bevelCol = C.B_DEEP;    // shadowed upper overhang!
        else if (dx > 10) bevelCol = C.B_LIGHT;    // right inner bevel catches left key light!
        else if (dx < -10) bevelCol = C.B_DEEP;    // left inner bevel in shadow!
        setVox(vox, ix, 33, iz, bevelCol);
      }

      // Deep inner tube collar at iy = 32 & solid opaque backing at iy = 30..31
      const dGlass = superNorm(dx, dz, 14.0, 10.4, 5.0);
      if (dGlass <= 1.0) {
        setVox(vox, ix, 30, iz, C.SLATE_DEEP);
        setVox(vox, ix, 31, iz, C.SLATE_DEEP);
        setVox(vox, ix, 32, iz, 0);
      } else if (dMid <= 1.0) {
        setVox(vox, ix, 32, iz, dz < -8 ? C.B_SHADE : C.SLATE_DARK);
      }
    }
  }

  // --- Lower Monitor Chin Controls (iy = 34, iz = 16..18) ---
  // Center retro teal brand badge (ix = 39..44, iz = 17..18)
  for (let ix = 39; ix <= 44; ix++) {
    setVox(vox, ix, 34, 17, C.PAD_CORE);
    setVox(vox, ix, 34, 18, ix <= 41 ? C.PAD_LIGHT : C.PAD_CORE);
  }
  // Brightness / contrast thumbwheel slots
  setVox(vox, 48, 34, 17, C.SLATE_DARK);
  setVox(vox, 49, 34, 17, C.SLATE_MID);
  setVox(vox, 51, 34, 17, C.SLATE_DARK);
  setVox(vox, 52, 34, 17, C.SLATE_MID);
  // Power LED dark recessed collar at ix = 55..56, iz = 17..18
  for (let iz = 17; iz <= 18; iz++) {
    for (let ix = 55; ix <= 56; ix++) {
      setVox(vox, ix, 34, iz, C.SLATE_DARK);
    }
  }

  // --- Crisp Non-Speckled CRT Cooling Vent Grooves (TOP, SIDES, and REAR!) ---
  // Helper: find actual highest surface voxel z at (ix, iy) so vents stay flush & clean
  function findTopZ(ix, iy) {
    for (let iz = 52; iz >= 30; iz--) {
      if (getVox(vox, ix, iy, iz) !== 0) return iz;
    }
    return -1;
  }

  // 1) Mid-shell top roof cooling vent slats (strictly inset well away from curved corners!)
  // Placed at iy = 19, 21, 23, 25 (cleanly behind front bezel so they never peek in FRONT view!)
  for (const iy of [19, 21, 23, 25]) {
    for (const [vx0, vx1] of [[32, 39], [44, 51]]) {
      for (let ix = vx0; ix <= vx1; ix++) {
        const tz = findTopZ(ix, iy);
        if (tz >= 40) {
          setVox(vox, ix, iy, tz, C.SLATE_DARK);
          setVox(vox, ix, iy, tz - 1, C.SLATE_DEEP);
        }
      }
    }
  }
  // Rear hump crown vent slats (strictly centered flat roof: iy = 10, 12, 14, ix = 36..47)
  for (const iy of [10, 12, 14]) {
    for (let ix = 36; ix <= 47; ix++) {
      const tz = findTopZ(ix, iy);
      if (tz >= 37) {
        setVox(vox, ix, iy, tz, C.SLATE_DARK);
        setVox(vox, ix, iy, tz - 1, C.SLATE_DEEP);
      }
    }
  }

  // 2) Clean 3-bar Left & Right side cooling louvers (spaced 3 vox apart for crisp beige ribs!)
  for (let iy = 20; iy <= 26; iy++) {
    for (const iz of [35, 38, 41]) {
      let leftX = -1, rightX = -1;
      for (let ix = 20; ix <= 41; ix++) {
        if (getVox(vox, ix, iy, iz) !== 0) { leftX = ix; break; }
      }
      for (let ix = 64; ix >= 42; ix--) {
        if (getVox(vox, ix, iy, iz) !== 0) { rightX = ix; break; }
      }
      if (leftX >= 0) {
        setVox(vox, leftX, iy, iz, C.SLATE_DARK);
        setVox(vox, leftX + 1, iy, iz, C.SLATE_DEEP);
      }
      if (rightX >= 0) {
        setVox(vox, rightX, iy, iz, C.SLATE_DARK);
        setVox(vox, rightX - 1, iy, iz, C.SLATE_DEEP);
      }
    }
  }

  // 3) Rear CRT backplate horizontal vent grille (iy = 6..7) + molded power/VGA cable into PC!
  for (const iz of [28, 30, 32, 34, 36]) {
    for (let ix = 36; ix <= 47; ix++) {
      if (getVox(vox, ix, 6, iz) !== 0) {
        setVox(vox, ix, 6, iz, C.SLATE_DEEP);
        setVox(vox, ix, 7, iz, C.SLATE_DARK);
      }
    }
  }
  // Curved dark VGA / power cable dropping smoothly from rear CRT yoke into PC back
  for (let iz = 7; iz <= 25; iz++) {
    const t = (iz - 7) / 18;
    const cxCable = Math.round(39 + Math.sin(t * Math.PI) * 1.4);
    const cyCable = iz > 21 ? 6 : (iz < 10 ? 5 : 4);
    for (let dx = 0; dx <= 1; dx++) {
      setVox(vox, cxCable + dx, cyCable, iz, dx === 0 ? C.SLATE_MID : C.SLATE_DARK);
      setVox(vox, cxCable + dx, cyCable + 1, iz, C.SLATE_DARK);
    }
  }

  // --------------------------------------------------------------------------
  // D. CHUNKY MECHANICAL KEYBOARD (z = 0..5, x = -23..+11, y = +10..+24)
  // --------------------------------------------------------------------------
  const kbX0 = 19, kbX1 = 52; // 34 vox wide (x = -22.5 .. +10.5)
  const kbY0 = 38, kbY1 = 51; // 14 vox deep (y = +10.5 .. +23.5)

  // Classic retro sloped wedge chassis (tall z=5 rear bezel -> z=2 front lip!)
  for (let iy = kbY0; iy <= kbY1; iy++) {
    const topZ = iy <= kbY0 + 1 ? 5 : (iy <= kbY0 + 5 ? 4 : (iy <= kbY0 + 9 ? 3 : 2));
    for (let ix = kbX0; ix <= kbX1; ix++) {
      if ((ix === kbX0 || ix === kbX1) && (iy === kbY0 || iy === kbY1)) continue;
      for (let iz = 0; iz <= topZ; iz++) {
        let nx = 0, ny = 0, nz = 0;
        if (ix === kbX0) nx = -1;
        else if (ix === kbX1) nx = 1;
        if (iy === kbY0) ny = -1;
        else if (iy === kbY1) ny = 1;
        if (iz === topZ) { nz = 1.0; ny += 0.28; }
        else if (iz === 0) nz = -0.8;

        let col = shadePutty(nx, ny, nz);
        if (iz === topZ && iy === kbY0 && ix > kbX0 && ix < kbX1) col = C.B_HI;
        if (iz === 0) col = C.B_DEEP;
        setVox(vox, ix, iy, iz, col);
      }
    }
  }

  // Recessed dark key well (ix = 21..50, iy = 40..49)
  for (let iy = 40; iy <= 49; iy++) {
    const wellZ = iy <= 43 ? 3 : 2;
    for (let ix = 21; ix <= 50; ix++) {
      setVox(vox, ix, iy, wellZ, C.SLATE_DARK);
      if (wellZ === 3) setVox(vox, ix, iy, 4, 0);
      if (wellZ === 2) setVox(vox, ix, iy, 3, 0);
    }
  }

  // Sculpted two-tone retro keycaps (creamy B_HI/B_LIGHT alpha keys + SLATE_MID modifiers)
  function paintKey(x0, x1, y0, y1, zTop, isModifier = false) {
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        let col;
        if (isModifier) {
          col = (iy === y0 && ix === x0) ? C.B_SHADE : C.SLATE_MID;
        } else {
          col = (iy === y0 && ix <= x1) ? C.B_HI : C.B_LIGHT;
          if (ix === x1 && x1 > x0) col = C.B_LIGHT;
        }
        setVox(vox, ix, iy, zTop, col);
        if (zTop > 1) setVox(vox, ix, iy, zTop - 1, isModifier ? C.SLATE_DARK : C.B_MID);
      }
    }
  }

  // Row 0: Function key clusters along upper deck (iy = 40, z = 4)
  paintKey(21, 22, 40, 40, 4, true);  // Esc
  paintKey(24, 29, 40, 40, 4, false); // F1-F4
  paintKey(31, 36, 40, 40, 4, false); // F5-F8
  paintKey(38, 43, 40, 40, 4, false); // F9-F12
  paintKey(46, 50, 40, 40, 4, true);  // Nav cluster top

  // Row 1: Number row (iy = 42, z = 4) — staggered crisp individual keycaps!
  for (let kx = 21; kx <= 44; kx += 3) {
    paintKey(kx, Math.min(kx + 1, 44), 42, 42, 4, false);
  }
  paintKey(46, 50, 42, 42, 4, true);  // Backspace

  // Row 2: QWERTY row (iy = 44, z = 4 -> 3)
  paintKey(21, 23, 44, 44, 3, true);  // Tab
  for (let kx = 25; kx <= 44; kx += 3) {
    paintKey(kx, Math.min(kx + 1, 44), 44, 44, 3, false);
  }
  paintKey(46, 50, 44, 45, 3, true);  // Big retro L-shaped Enter key!

  // Row 3: Home / Shift row (iy = 46, z = 3)
  paintKey(21, 24, 46, 46, 3, true);  // Left Shift
  for (let kx = 26; kx <= 43; kx += 3) {
    paintKey(kx, Math.min(kx + 1, 43), 46, 46, 3, false);
  }
  paintKey(45, 48, 46, 46, 3, true);  // Right Shift

  // Row 4: Bottom row with chunky SPACEBAR + modifiers + arrow cluster (iy = 48..49, z = 3)
  paintKey(21, 23, 48, 49, 3, true);  // Ctrl
  paintKey(25, 26, 48, 49, 3, true);  // Alt
  // Distinct wide chunky Spacebar (ix = 28..40, width 13!)
  for (let iy = 48; iy <= 49; iy++) {
    for (let ix = 28; ix <= 40; ix++) {
      setVox(vox, ix, iy, 3, iy === 48 ? C.B_HI : C.B_LIGHT);
      setVox(vox, ix, iy, 2, C.B_MID);
    }
  }
  paintKey(42, 43, 48, 49, 3, true);  // AltGr
  // Crisp inverted-T arrow keys on far right
  paintKey(47, 48, 47, 47, 3, false); // Up
  paintKey(45, 46, 49, 49, 3, false); // Left
  paintKey(47, 48, 49, 49, 3, false); // Down
  paintKey(49, 50, 49, 49, 3, false); // Right

  // Keyboard Cable exiting rear center back into PC front
  for (let iy = pcY1; iy <= kbY0; iy++) {
    const cxK = Math.round(35 + Math.sin(((iy - pcY1) / (kbY0 - pcY1)) * Math.PI) * 1.2);
    setVox(vox, cxK, iy, 1, C.SLATE_DARK);
    setVox(vox, cxK + 1, iy, 1, C.SLATE_DEEP);
    setVox(vox, cxK, iy, 2, C.SLATE_MID);
  }

  // --------------------------------------------------------------------------
  // E. DARK-TEAL MOUSEPAD + CHUNKY RETRO BALL MOUSE + CABLE (x = +15..+28, y = +11..+24)
  // --------------------------------------------------------------------------
  const mpX0 = 56, mpX1 = 69; // 14 vox wide (x = +14.5 .. +27.5)
  const mpY0 = 39, mpY1 = 51; // 13 vox deep (y = +11.5 .. +23.5)

  // Neoprene dark-teal mousepad (z = 0..1) with rounded corners & sunlit edge rim
  for (let iy = mpY0; iy <= mpY1; iy++) {
    for (let ix = mpX0; ix <= mpX1; ix++) {
      if ((ix === mpX0 || ix === mpX1) && (iy === mpY0 || iy === mpY1)) continue;
      setVox(vox, ix, iy, 0, C.PAD_DARK);
      let topCol = C.PAD_CORE;
      if (ix === mpX0 || iy === mpY0) topCol = C.PAD_LIGHT;
      else if (ix === mpX1 || iy === mpY1) topCol = C.PAD_DARK;
      setVox(vox, ix, iy, 1, topCol);
    }
  }

  // Chunky Rounded 90s Ball Mouse sitting on mousepad (palm faces +Y, 2 buttons & cable face -Y!)
  const mCX = 62.5;
  const mCY = 45.5;
  for (let iz = 1; iz <= 5; iz++) {
    for (let iy = 41; iy <= 50; iy++) {
      for (let ix = 59; ix <= 66; ix++) {
        const dx = (ix - mCX) / 3.6;
        const dy = (iy - mCY) / 4.4;
        const baseNorm = superNorm(dx, dy, 1.0, 1.0, 2.8);
        if (baseNorm > 1.0) continue;

        const arch = 1.0 - baseNorm * baseNorm * 0.72;
        const palmBias = 0.30 * smoothstep(-0.7, 0.5, dy);
        const hMax = 1.2 + (2.8 + palmBias) * arch;
        const zTop = Math.round(hMax);
        if (iz > zTop) continue;

        const nx = dx * 0.9;
        const ny = dy * 0.7 - (dy < 0 ? 0.35 : 0.0);
        const nz = iz >= zTop ? 1.15 : 0.2;
        let col = shadePutty(nx, ny, nz, 0.05);

        // Crisp 2-button split seam on front half (iy = 41..44) + horizontal palm hinge (iy = 45)!
        const isSurface = (iz === zTop) || (iy === 41 && iz >= 2);
        if (isSurface && iy <= 44 && ix === 62) {
          col = C.SLATE_DARK;
        }
        if (iz === zTop && iy === 45 && Math.abs(dx) < 0.85) {
          col = C.B_SHADE;
        }
        if (iz === zTop && iy <= 44 && ix < 62) {
          col = C.B_HI;
        }

        setVox(vox, ix, iy, iz, col);
      }
    }
  }

  // Smooth Curved Mouse Cable exiting front nose (iy = 41) curving back into PC (iy = 33)
  for (let s = 0; s <= 24; s++) {
    const t = s / 24;
    const py = 41 - t * 8.5;
    const px = 62.5 - 3.2 * Math.sin(t * Math.PI * 0.85) - 2.0 * t;
    const ix = Math.round(px);
    const iy = Math.round(py);
    setVox(vox, ix, iy, 1, C.SLATE_DARK);
    setVox(vox, ix - 1, iy, 1, C.SLATE_DEEP);
    if (s > 1 && s < 23) {
      setVox(vox, ix, iy, 2, C.SLATE_MID);
    }
  }

  return vox;
}

// ============================================================================
// 2. CRT SCREEN PIXEL-ART PAINTER & DYNAMIC LEDs (6 STATES x 4 FRAMES)
// ============================================================================
// Active phosphor grid: u in [0..25] (left->right, ix = 29+u), v in [0..19] (top->bottom, iz = 42-v)
// Placed at iy = 32 (2 voxels recessed behind iy = 34 outer putty bezel!), with dark rounded
// curved-glass corners at iy = 31 (3 voxels recessed!).
function paintScreenAndLeds(vox, state, f) {
  const glassY = 32;

  const baseGlass = state === 'off' ? C.FX_CRT_GLASS : C.FX_CRT_DEEP;
  for (let iz = 21; iz <= 43; iz++) {
    for (let ix = 27; ix <= 56; ix++) {
      const dx = ix - CX;
      const dz = iz - 32.5;
      const dTube = superNorm(dx, dz, 14.0, 10.4, 5.0);
      if (dTube > 1.0) continue;

      setVox(vox, ix, 31, iz, C.FX_CRT_DEEP);

      const dActive = superNorm(dx, dz, 13.5, 10.0, 5.2);
      if (dActive <= 1.0) {
        setVox(vox, ix, glassY, iz, baseGlass);
      }
    }
  }

  function px(u, v, col) {
    if (u < 0 || u > 25 || v < 0 || v > 19) return;
    const ix = 29 + u;
    const iz = 42 - v;
    if (getVox(vox, ix, glassY, iz) !== 0) {
      setVox(vox, ix, glassY, iz, col);
    }
  }

  function hline(u0, u1, v, col) {
    for (let u = u0; u <= u1; u++) px(u, v, col);
  }

  function rect(u0, v0, u1, v1, col) {
    for (let v = v0; v <= v1; v++) {
      for (let u = u0; u <= u1; u++) px(u, v, col);
    }
  }

  function paintSubtleGlint() {
    px(1, 1, C.FX_CRT_SHEEN);
    px(2, 1, C.FX_CRT_SHEEN);
    px(1, 2, C.FX_CRT_SHEEN);
  }

  let monLed = C.FX_EMERALD;
  let hddLed = C.SLATE_DARK;
  let kbLed = C.FX_EMERALD;

  // --- STATE 1: OFF (Glossy dark-teal CRT glass + crisp diagonal glare + dim amber standby LED) ---
  if (state === 'off') {
    for (let v = 0; v <= 19; v++) {
      for (let u = 0; u <= 25; u++) {
        if (v >= 16 || u >= 22 || v === 0 || u === 0) px(u, v, C.FX_CRT_DEEP);
      }
    }
    // Crisp curved diagonal glass glare reflection streak in upper-left quadrant
    for (let v = 1; v <= 14; v++) {
      const diag = 12 - v;
      px(diag - 1, v, C.FX_CRT_SHEEN);
      px(diag,     v, C.FX_CRT_SHEEN);
      px(diag + 1, v, C.FX_CRT_SHEEN);
      px(diag + 2, v, C.FX_CRT_SHEEN);
      // Secondary thinner parallel reflection ribbon
      px(diag + 5, v, C.FX_CRT_SHEEN);
      // Crisp bright specular streak core
      if (v >= 2 && v <= 9) {
        px(diag, v, C.FX_CRT_GLARE);
        px(diag + 1, v, C.FX_CRT_GLARE);
      }
    }
    // Subtle lower-right rim reflection curve
    hline(17, 21, 16, C.FX_CRT_SHEEN);
    px(21, 15, C.FX_CRT_SHEEN);

    monLed = (f === 3) ? C.FX_AMBER : C.FX_AMBER_DIM;
    hddLed = C.SLATE_DARK;
    kbLed = C.SLATE_DARK;
  }

  // --- STATE 2: CODING (Scrolling mint/emerald/cyan syntax lines + blinking cursor + HDD blink) ---
  else if (state === 'coding') {
    // Top terminal status header bar
    hline(1, 24, 1, C.FX_EMERALD_DIM);
    hline(2, 7,  1, C.FX_CYAN);
    hline(21, 23, 1, C.FX_EMERALD);

    const codeLines = [
      [[2, 5, C.FX_CYAN], [7, 14, C.FX_MINT], [16, 20, C.FX_EMERALD]],
      [[4, 8, C.FX_EMERALD], [10, 15, C.FX_CYAN], [17, 22, C.FX_AMBER]],
      [[4, 6, C.FX_CYAN], [8, 17, C.FX_MINT]],
      [[6, 11, C.FX_EMERALD], [13, 21, C.FX_MINT]],
      [[6, 9, C.FX_AMBER], [11, 16, C.FX_CYAN], [18, 22, C.FX_EMERALD]],
      [[4, 12, C.FX_MINT], [14, 19, C.FX_EMERALD]],
      [[2, 5, C.FX_CYAN], [7, 13, C.FX_EMERALD], [15, 20, C.FX_MINT]],
      [[4, 9, C.FX_MINT], [11, 18, C.FX_CYAN]],
    ];

    const rowVs = [4, 6, 8, 10, 12];
    for (let i = 0; i < rowVs.length; i++) {
      const line = codeLines[(i + f) % codeLines.length];
      for (const [u0, u1, col] of line) {
        hline(u0, u1, rowVs[i], col);
      }
    }

    // Active bottom typing line grows across frames 0..3 + bright blinking block cursor
    const typedEnd = 5 + f * 4;
    px(2, 15, C.FX_CYAN);
    hline(4, Math.min(typedEnd, 8), 15, C.FX_EMERALD);
    if (typedEnd > 9) hline(10, Math.min(typedEnd, 14), 15, C.FX_MINT);
    if (typedEnd > 15) hline(16, typedEnd, 15, C.FX_CYAN);

    const curU = typedEnd + 2;
    const curCol = (f % 2 === 0) ? C.FX_WHITE : C.FX_MINT;
    rect(curU, 14, curU + 1, 15, curCol);

    hline(1, 24, 18, C.FX_EMERALD_DIM);
    hline(2, 5, 18, C.FX_MINT);

    paintSubtleGlint();
    monLed = C.FX_EMERALD;
    hddLed = [C.FX_EMERALD, C.FX_AMBER, C.FX_EMERALD, C.FX_AMBER_DIM][f];
    kbLed = C.FX_EMERALD;
  }

  // --- STATE 3: THINKING (Pulsing warm amber/gold/cyan orbital spinner + animated dots) ---
  else if (state === 'thinking') {
    // Top cyan/amber prompt bar
    hline(2, 5, 2, C.FX_CYAN);
    hline(7, 14 + (f % 2) * 3, 2, C.FX_AMBER);
    hline(20, 23, 2, C.FX_GOLD);

    // Bold 8-segment luminous orbital spinner centered at (12.5, 9.0), rotating 90°/frame
    const ringPts = [
      [12, 4], [13, 4],   // 0: Top
      [16, 5], [17, 6],   // 1: Top-Right
      [17, 8], [17, 9],   // 2: Right
      [17, 11], [16, 12], // 3: Bot-Right
      [13, 13], [12, 13], // 4: Bottom
      [9, 12], [8, 11],   // 5: Bot-Left
      [8, 9], [8, 8],     // 6: Left
      [8, 6], [9, 5],     // 7: Top-Left
    ];
    const headSeg = (f * 2) % 8;
    for (let seg = 0; seg < 8; seg++) {
      const distBack = (headSeg - seg + 8) % 8;
      let col = C.FX_AMBER_DIM;
      if (distBack === 0) col = C.FX_WHITE;
      else if (distBack === 1) col = C.FX_GOLD;
      else if (distBack === 2) col = C.FX_AMBER;
      else if (distBack === 3) col = C.FX_CYAN;
      else if (distBack === 4) col = C.FX_AMBER;
      else col = C.FX_AMBER_DIM;

      const [uA, vA] = ringPts[seg * 2];
      const [uB, vB] = ringPts[seg * 2 + 1];
      rect(uA, vA, uA + 1, vA + 1, col);
      rect(uB, vB, uB + 1, vB + 1, col);
    }
    // Pulsing center amber/gold core inside ring
    rect(12, 8, 13, 9, (f % 2 === 0) ? C.FX_GOLD : C.FX_CYAN);

    // 3 bouncing luminous thinking dots along bottom prompt (v = 16..17)
    for (let d = 0; d < 3; d++) {
      const du = 6 + d * 6;
      const isLit = (f === d) || (f === 3 && d === 1);
      const lift = isLit ? -1 : 0;
      const dCol = isLit ? C.FX_CYAN : C.FX_GOLD;
      rect(du, 16 + lift, du + 1, 17 + lift, dCol);
    }

    paintSubtleGlint();
    monLed = C.FX_EMERALD;
    hddLed = [C.FX_AMBER, C.FX_GOLD, C.FX_AMBER, C.FX_AMBER_DIM][f];
    kbLed = C.FX_AMBER;
  }

  // --- STATE 4: TESTS PASS (Crisp vivid emerald checkmark + passing test bars + sparkle sweep) ---
  else if (state === 'tests_pass') {
    hline(1, 24, 1, C.FX_EMERALD_DIM);
    hline(1, 24, 18, C.FX_EMERALD_DIM);

    // Bold 3px-thick vivid emerald checkmark (✓) centered cleanly in upper-mid screen
    const checkPixels = [];
    for (let i = 0; i <= 5; i++) {
      const u = 5 + i;
      const v = 7 + i;
      checkPixels.push([u, v], [u + 1, v], [u, v + 1], [u + 1, v + 1]);
    }
    for (let i = 0; i <= 10; i++) {
      const u = 10 + i;
      const v = 12 - i;
      checkPixels.push([u, v], [u + 1, v], [u, v + 1], [u + 1, v + 1]);
    }
    const sweepU = 6 + f * 4.5;
    for (const [u, v] of checkPixels) {
      const dist = Math.abs(u - sweepU);
      let col = C.FX_EMERALD;
      if (dist < 1.6) col = C.FX_WHITE;
      else if (dist < 3.6) col = C.FX_MINT;
      px(u, v, col);
    }

    // Celebratory pixel sparkles
    const spA = (f % 2 === 0) ? C.FX_WHITE : C.FX_MINT;
    const spB = (f % 2 === 0) ? C.FX_MINT : C.FX_CYAN;
    px(4, 3, spA); px(3, 4, spB); px(5, 4, spB);
    px(22, 8, spB); px(21, 9, spA);

    // Crisp 2-row green passing test progress bars (v = 14..15 and v = 17)
    rect(2, 14, 4, 15, C.FX_MINT);
    rect(6, 14, 23, 15, C.FX_EMERALD);
    const pulseU = 7 + f * 4;
    rect(pulseU, 14, pulseU + 2, 15, C.FX_MINT);

    hline(2, 4, 17, C.FX_CYAN);
    hline(6, 21, 17, C.FX_EMERALD);

    monLed = (f % 2 === 0) ? C.FX_MINT : C.FX_EMERALD;
    hddLed = C.FX_EMERALD;
    kbLed = C.FX_EMERALD;
  }

  // --- STATE 5: TESTS FAIL (Flashing crimson red X + error alert bars) ---
  else if (state === 'tests_fail') {
    const flashBright = (f % 2 === 0);

    // Pulsing crimson danger frame border
    const borderCol = flashBright ? C.FX_RED : C.FX_RED_DIM;
    hline(1, 24, 1, borderCol);
    hline(1, 24, 18, borderCol);
    for (let v = 1; v <= 18; v++) {
      px(1, v, borderCol);
      px(24, v, borderCol);
    }

    // Bold punchy flashing crimson 'X' (stays vividly red on dim frames, flares coral/white on bright!)
    const xOuter = C.FX_RED;
    const xCore  = flashBright ? C.FX_CORAL : C.FX_RED;
    const xHot   = flashBright ? C.FX_WHITE : C.FX_CORAL;
    for (let i = 0; i <= 10; i++) {
      const u1 = 7 + i;
      const u2 = 17 - i;
      const v  = 3 + i;
      rect(u1, v, u1 + 1, v, xOuter);
      px(u1 + 1, v, xCore);
      if (v + 1 <= 13) px(u1, v + 1, xOuter);

      rect(u2, v, u2 + 1, v, xOuter);
      px(u2, v, xCore);
      if (v + 1 <= 13) px(u2 + 1, v + 1, xOuter);
    }
    rect(12, 7, 13, 9, xHot);

    // Chunky crimson error alert bars below (v = 15..16)
    const errShift = (f >= 2) ? 2 : 0;
    hline(3, 9 + errShift, 15, flashBright ? C.FX_CORAL : C.FX_RED);
    hline(12 + errShift, 22, 15, C.FX_RED);
    hline(3, 14, 16, C.FX_RED);
    hline(16, 22, 16, flashBright ? C.FX_CORAL : C.FX_RED_DIM);

    monLed = flashBright ? C.FX_RED : C.FX_RED_DIM;
    hddLed = flashBright ? C.FX_RED : C.FX_AMBER;
    kbLed = C.FX_RED;
  }

  // --- STATE 6: CONFLICT (Alternating amber/crimson warning triangle + split diff bars) ---
  else if (state === 'conflict') {
    const phaseA = (f % 2 === 0);
    const triFill  = phaseA ? C.FX_AMBER : C.FX_RED;
    const triEdge  = phaseA ? C.FX_GOLD : C.FX_AMBER;
    const bangCol  = phaseA ? C.FX_WHITE : C.FX_GOLD;

    // Chunky 2px-tall flanking split diff bars (amber left vs crimson right, alternating!)
    const leftBarCol  = phaseA ? C.FX_AMBER : C.FX_RED;
    const rightBarCol = phaseA ? C.FX_RED : C.FX_AMBER;
    for (const v of [3, 7, 11]) {
      const wL = (v === 7) ? 3 : 2;
      const wR = (v === 3 || v === 11) ? 3 : 2;
      rect(1, v, 1 + wL, v + 1, leftBarCol);
      rect(24 - wR, v, 24, v + 1, rightBarCol);
    }

    // Bold centered Warning Triangle (apex u=12..13, v=2; base u=6..19, v=15)
    for (let row = 0; row <= 13; row++) {
      const v = 2 + row;
      const halfSpan = Math.floor(row * 0.52);
      const uL = 12 - halfSpan;
      const uR = 13 + halfSpan;
      for (let u = uL; u <= uR; u++) {
        const isEdge = (row <= 1 || row >= 12 || u <= uL + 1 || u >= uR - 1);
        px(u, v, isEdge ? triEdge : triFill);
      }
    }
    for (let v = 5; v <= 13; v++) {
      const innerSpan = Math.max(0, Math.floor((v - 4) * 0.36));
      for (let u = 12 - innerSpan; u <= 13 + innerSpan; u++) {
        px(u, v, C.FX_CRT_DEEP);
      }
    }
    // Crisp '!' exclamation mark inside triangle
    rect(12, 6, 13, 10, bangCol);
    rect(12, 12, 13, 13, bangCol);

    // Bottom split-conflict diff bar (<<< amber | >>> crimson)
    hline(2, 11, 17, phaseA ? C.FX_AMBER : C.FX_AMBER_DIM);
    hline(14, 23, 17, phaseA ? C.FX_RED_DIM : C.FX_RED);
    px(12, 17, C.FX_WHITE);
    px(13, 17, C.FX_WHITE);

    monLed = phaseA ? C.FX_AMBER : C.FX_RED;
    hddLed = phaseA ? C.FX_RED : C.FX_AMBER;
    kbLed = phaseA ? C.FX_AMBER : C.FX_RED;
  }

  // --- Stamp Dynamic LEDs (protruding +1 vox forward so post-pass ink never clips them!) ---
  // 1) Monitor Power LED (lower-right CRT bezel: ix = 55..56, iz = 17..18, iy = 35)
  for (let iz = 17; iz <= 18; iz++) {
    for (let ix = 55; ix <= 56; ix++) {
      setVox(vox, ix, 35, iz, monLed);
    }
  }

  // 2) Desktop PC Blinking HDD LED (front panel: ix = 55..56, iz = 7..8, iy = 34)
  for (let iz = 7; iz <= 8; iz++) {
    for (let ix = 55; ix <= 56; ix++) {
      setVox(vox, ix, 33, iz, C.SLATE_DARK);
      if (hddLed !== C.SLATE_DARK) {
        setVox(vox, ix, 34, iz, hddLed);
      }
    }
  }

  // 3) Keyboard Num/Caps status LEDs recessed flush on upper-right bezel (iy = 39, iz = 5)
  if (kbLed !== C.SLATE_DARK) {
    setVox(vox, 47, 39, 5, kbLed);
    setVox(vox, 49, 39, 5, C.FX_EMERALD_DIM);
  }
}

// ============================================================================
// 3. GENERATE ALL 6 STATES x 4 FRAMES & COMPILE ASSET
// ============================================================================
const STATE_NAMES = ['off', 'coding', 'thinking', 'tests_pass', 'tests_fail', 'conflict'];
const baseChassis = buildStaticWorkstation();

const states = {};
for (const st of STATE_NAMES) {
  states[st] = [];
  for (let f = 0; f < 4; f++) {
    const frameVox = new Uint8Array(baseChassis);
    paintScreenAndLeds(frameVox, st, f);
    states[st].push(frameVox);
  }
}

buildPropAsset({
  rootDir: ROOT_DIR,
  id: 'crt_workstation',
  title: 'Chunky 90s CRT Computer Workstation',
  accentHex: '#38d67e',
  accentBorderHex: '#9cffc8',
  voxW: VOX_W,
  voxL: VOX_L,
  voxH: VOX_H,
  canvasW: 256,
  canvasH: 160,
  palSpec: PAL,
  states,
  defaultState: 'coding',
  minCluster: 6,
  shadowStyle: 'ground',
  sliceZs: [1, 7, 13, 30, 44],
  sliceNames: ['DESK', 'PCBOX', 'SWIVEL', 'CRTMID', 'TOP'],
  checkSymmetry: true,
  buildViewer: true,
});
