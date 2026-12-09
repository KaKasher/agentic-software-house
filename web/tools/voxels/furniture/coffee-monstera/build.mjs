#!/usr/bin/env node
/**
 * Build script for Office Break Corner: Espresso Coffee Bar + Potted Fenestrated Pixel Monstera Plant
 * (`coffee-monstera` prop pack)
 *
 * Canonical Office Scale (locked to 84-vox duck, front faces +Y, desk/counter top at z = 36):
 *   1. coffee_station  (76 x 52 x 80, canvas 256 x 160, states: idle[1], brewing[8])
 *   2. monstera_plant  (64 x 64 x 92, canvas 256 x 160, states: idle[8])
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';
import { clamp, smoothstep, dotLight } from '../../shared/voxel_core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/furniture/coffee-monstera');

// ============================================================================
// Shared Voxel Volume Helpers
// ============================================================================

function makeVolume(voxW, voxL, voxH) {
  const data = new Uint8Array(voxW * voxL * voxH);
  const strideZ = voxW * voxL;

  function set(ix, iy, iz, col) {
    if (ix < 0 || ix >= voxW || iy < 0 || iy >= voxL || iz < 0 || iz >= voxH) return;
    data[iz * strideZ + iy * voxW + ix] = col;
  }

  function get(ix, iy, iz) {
    if (ix < 0 || ix >= voxW || iy < 0 || iy >= voxL || iz < 0 || iz >= voxH) return 0;
    return data[iz * strideZ + iy * voxW + ix];
  }

  return { data, set, get, voxW, voxL, voxH };
}

/**
 * Compute smooth box surface outward normal at local coordinates (lx, ly, lz)
 * inside a box of half-extents (hx, hy, hz).
 */
function boxNormal(lx, ly, lz, hx, hy, hz, edgeSoft = 1.6) {
  const dx = hx - Math.abs(lx);
  const dy = hy - Math.abs(ly);
  const dz = hz - Math.abs(lz);
  let nx = 0, ny = 0, nz = 0;
  const wx = clamp(1 - dx / edgeSoft, 0, 1);
  const wy = clamp(1 - dy / edgeSoft, 0, 1);
  const wz = clamp(1 - dz / edgeSoft, 0, 1);
  if (wx > 0 || wy > 0 || wz > 0) {
    nx = (lx >= 0 ? 1 : -1) * wx;
    ny = (ly >= 0 ? 1 : -1) * wy;
    nz = (lz >= 0 ? 1 : -1) * wz;
  } else {
    if (dx <= dy && dx <= dz) nx = lx >= 0 ? 1 : -1;
    else if (dy <= dz) ny = ly >= 0 ? 1 : -1;
    else nz = lz >= 0 ? 1 : -1;
  }
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Signed distance to a 2D rounded rectangle centered at (0,0) with half-extents (hx, hy) and corner radius r.
 */
function sdRoundedRect2D(x, y, hx, hy, r) {
  const qx = Math.abs(x) - (hx - r);
  const qy = Math.abs(y) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Distance & parameter along a 3D segment A -> B.
 */
function distToSegment3D(px, py, pz, ax, ay, az, bx, by, bz) {
  const pax = px - ax, pay = py - ay, paz = pz - az;
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const denom = bax * bax + bay * bay + baz * baz || 1e-9;
  const t = clamp((pax * bax + pay * bay + paz * baz) / denom, 0, 1);
  const cx = ax + bax * t;
  const cy = ay + bay * t;
  const cz = az + baz * t;
  const dx = px - cx, dy = py - cy, dz = pz - cz;
  return { dist: Math.hypot(dx, dy, dz), t, dx, dy, dz };
}

// ============================================================================
// ASSET 1: COZY STUDIO ESPRESSO BAR (`coffee_station`)
// ============================================================================

const COFFEE_PAL = createPropPalette({
  swatches: [
    // Warm oak / walnut cabinet & roasted coffee beans (5)
    { key: 'WOOD_HI',        rgba: [222, 166, 104, 255], crease: 'WOOD_SHADE' },
    { key: 'WOOD_CORE',      rgba: [182, 120, 68, 255],  crease: 'WOOD_SHADE' },
    { key: 'WOOD_SHADE',     rgba: [134, 80, 46, 255],   crease: 'WOOD_DEEP' },
    { key: 'WOOD_DEEP',      rgba: [88, 48, 30, 255],    crease: 'WOOD_DARK' },
    { key: 'WOOD_DARK',      rgba: [52, 30, 22, 255],    crease: 'WOOD_DARK' },

    // Cream stone countertop & ceramic mugs (4)
    { key: 'CREAM_HI',       rgba: [254, 250, 240, 255], crease: 'CREAM_SHADE' },
    { key: 'CREAM_CORE',     rgba: [238, 228, 208, 255], crease: 'CREAM_SHADE' },
    { key: 'CREAM_SHADE',    rgba: [200, 186, 166, 255], crease: 'CREAM_DEEP' },
    { key: 'CREAM_DEEP',     rgba: [152, 136, 122, 255], crease: 'CREAM_DEEP' },

    // Glossy Italian crimson-red espresso housing (4)
    { key: 'RED_HI',         rgba: [250, 106, 88, 255],  crease: 'RED_SHADE' },
    { key: 'RED_CORE',       rgba: [216, 46, 52, 255],   crease: 'RED_SHADE' },
    { key: 'RED_SHADE',      rgba: [156, 26, 44, 255],   crease: 'RED_DEEP' },
    { key: 'RED_DEEP',       rgba: [100, 18, 36, 255],   crease: 'RED_DEEP' },

    // Brushed chrome, glass highlights & dark metal plinth/bay (5)
    { key: 'METAL_SPEC',     rgba: [242, 248, 255, 255], crease: 'METAL_CORE' },
    { key: 'METAL_HI',       rgba: [194, 206, 222, 255], crease: 'METAL_SHADE' },
    { key: 'METAL_CORE',     rgba: [136, 148, 166, 255], crease: 'METAL_SHADE' },
    { key: 'METAL_SHADE',    rgba: [80, 88, 108, 255],   crease: 'METAL_DARK' },
    { key: 'METAL_DARK',     rgba: [44, 48, 62, 255],    crease: 'METAL_DARK' },

    // Warm brass pulls / espresso crema / standby amber light (3)
    { key: 'AMBER_HI',       rgba: [255, 224, 114, 255], crease: 'AMBER_SHADE' },
    { key: 'AMBER_CORE',     rgba: [236, 162, 42, 255],  crease: 'AMBER_SHADE' },
    { key: 'AMBER_SHADE',    rgba: [168, 98, 26, 255],   crease: 'WOOD_DEEP' },

    // Cozy studio sage-teal ceramic mug accent (2)
    { key: 'TEAL_HI',        rgba: [122, 198, 188, 255], crease: 'TEAL_SHADE' },
    { key: 'TEAL_SHADE',     rgba: [66, 134, 136, 255],  crease: 'METAL_DARK' },
  ],
  // Outline-free rising pixel steam & active glowing amber brew indicator (4)
  // Total colors = 1 (INK) + 23 + 4 = 28 (exact <= 28 budget)
  fxSwatches: [
    { key: 'FX_STEAM_HI',    rgba: [255, 254, 249, 255] },
    { key: 'FX_STEAM_MID',   rgba: [224, 212, 194, 255] },
    { key: 'FX_STEAM_LO',    rgba: [192, 178, 160, 255] },
    { key: 'FX_AMBER_GLOW',  rgba: [255, 202, 54, 255] },
  ],
});

function buildCoffeeStationFrame({ brewing = false, frameIdx = 0, totalFrames = 8 }) {
  const voxW = 76, voxL = 52, voxH = 80;
  const cx = 37.5, cy = 25.5;
  const vol = makeVolume(voxW, voxL, voxH);
  const { idx } = COFFEE_PAL;

  function shadeWood(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.48) return idx.WOOD_HI;
    if (ndl > -0.08) return idx.WOOD_CORE;
    if (ndl > -0.48) return idx.WOOD_SHADE;
    return idx.WOOD_DEEP;
  }

  function shadeCream(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.56) return idx.CREAM_HI;
    if (ndl > -0.06) return idx.CREAM_CORE;
    if (ndl > -0.45) return idx.CREAM_SHADE;
    return idx.CREAM_DEEP;
  }

  function shadeRed(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.52) return idx.RED_HI;
    if (ndl > -0.10) return idx.RED_CORE;
    if (ndl > -0.48) return idx.RED_SHADE;
    return idx.RED_DEEP;
  }

  function shadeChrome(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.62) return idx.METAL_SPEC;
    if (ndl > 0.16) return idx.METAL_HI;
    if (ndl > -0.28) return idx.METAL_CORE;
    if (ndl > -0.62) return idx.METAL_SHADE;
    return idx.METAL_DARK;
  }

  function shadeDarkMetal(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.42) return idx.METAL_CORE;
    if (ndl > -0.18) return idx.METAL_SHADE;
    return idx.METAL_DARK;
  }

  function shadeBrass(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.40) return idx.AMBER_HI;
    if (ndl > -0.18) return idx.AMBER_CORE;
    return idx.AMBER_SHADE;
  }

  function shadeTeal(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.05) return idx.TEAL_HI;
    return idx.TEAL_SHADE;
  }

  // --------------------------------------------------------------------------
  // 1. Dark Metal Recessed Kickplate / Toe-Kick (z = 0..3)
  // --------------------------------------------------------------------------
  for (let iz = 0; iz <= 3; iz++) {
    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      if (y < -18.5 || y > 17.0) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        if (Math.abs(x) > 31.5) continue;
        if (sdRoundedRect2D(x, y + 0.75, 31.5, 17.75, 1.5) > 0) continue;
        const [nx, ny, nz] = boxNormal(x, y + 0.75, iz - 1.5, 31.5, 17.75, 2.0, 1.2);
        vol.set(ix, iy, iz, shadeDarkMetal(nx, ny, nz, -0.25));
      }
    }
  }

  // --------------------------------------------------------------------------
  // 2. Warm Oak / Walnut Slatted Cabinet Body (z = 4..32)
  //    Clean zero-stipple vertical slatted oak doors + shaker side/back panels
  // --------------------------------------------------------------------------
  const cabHX = 33.5, cabHY = 19.5;
  for (let iz = 4; iz <= 32; iz++) {
    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      if (Math.abs(y) > cabHY + 0.5) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        if (Math.abs(x) > cabHX + 0.5) continue;
        const d2d = sdRoundedRect2D(x, y, cabHX, cabHY, 1.6);
        if (d2d > 0) continue;

        // Top shadow reveal directly under countertop overhang (z = 32)
        const isReveal = iz === 32 && (Math.abs(x) > cabHX - 1.4 || Math.abs(y) > cabHY - 1.4);
        if (isReveal) {
          vol.set(ix, iy, iz, idx.WOOD_DEEP);
          continue;
        }

        // Front cabinet doors (y > cabHY - 1.6): crisp slatted oak doors with zero diagonal stippling!
        if (y > cabHY - 1.6 && Math.abs(x) < cabHX - 1.2) {
          // Clean center shadow reveal between left & right doors
          if (Math.abs(x) <= 0.85 && iz >= 6 && iz <= 30) {
            vol.set(ix, iy, iz, idx.WOOD_DARK);
            continue;
          }

          // Crisp outer perimeter frame around the two slatted doors
          const inDoorX = (x >= -30.5 && x <= -1.6) || (x >= 1.6 && x <= 30.5);
          const inDoorZ = iz >= 6 && iz <= 30;
          const onDoorFrameEdge = inDoorX && inDoorZ && (
            iz === 6 || iz === 30 ||
            Math.abs(x + 30.5) < 0.85 || Math.abs(x + 1.6) < 0.85 ||
            Math.abs(x - 1.6) < 0.85 || Math.abs(x - 30.5) < 0.85
          );
          if (onDoorFrameEdge) {
            vol.set(ix, iy, iz, idx.WOOD_DEEP);
            continue;
          }

          // Flush-beveled vertical oak slats (4-vox repeat: 1 vox dark groove + 1 vox sunlit edge + 2 vox oak body)
          // Flush geometry avoids 45°-yaw diagonal ray aliasing while staying ultra-crisp at every angle!
          const inSlatPanel = ((x >= -28.5 && x <= -3.5) || (x >= 3.5 && x <= 28.5)) && iz >= 8 && iz <= 28;
          if (inSlatPanel) {
            const localDoorX = x < 0 ? (x + 28.5) : (x - 3.5);
            const mod = Math.floor(((localDoorX % 4.0) + 4.0) % 4.0);
            if (mod === 0) {
              vol.set(ix, iy, iz, idx.WOOD_DEEP);
            } else if (mod === 1) {
              vol.set(ix, iy, iz, idx.WOOD_HI);
            } else if (mod === 2) {
              vol.set(ix, iy, iz, idx.WOOD_CORE);
            } else {
              vol.set(ix, iy, iz, idx.WOOD_SHADE);
            }
            continue;
          }
        }

        // Side oak shaker panels (clean flush vertical planks with zero stipple)
        const onSidePanel = Math.abs(x) > cabHX - 1.1 && Math.abs(y) < cabHY - 3.5 && iz >= 7 && iz <= 29;
        if (onSidePanel) {
          const isInsetEdge = Math.abs(Math.abs(y) - (cabHY - 4.2)) < 0.9 || iz === 7 || iz === 29;
          if (isInsetEdge) {
            vol.set(ix, iy, iz, idx.WOOD_DEEP);
            continue;
          }
          const nx = x >= 0 ? 1 : -1;
          const mod = Math.floor(((y + 20) % 5.0 + 5.0) % 5.0);
          const plankBias = mod === 0 ? -0.35 : mod === 1 ? 0.12 : -0.04;
          vol.set(ix, iy, iz, shadeWood(nx, 0, 0, plankBias));
          continue;
        }

        // Back twin shaker wood panels (crafted & legible at 180° / 135° / 225°)
        const onBackPanel = y < -cabHY + 1.1 && Math.abs(x) < cabHX - 3.5 && iz >= 7 && iz <= 29;
        if (onBackPanel) {
          const isCenterStile = Math.abs(x) <= 1.2;
          const isInsetEdge = Math.abs(Math.abs(x) - (cabHX - 4.2)) < 0.9 || iz === 7 || iz === 29 || Math.abs(Math.abs(x) - 1.6) < 0.85;
          if (isCenterStile) {
            vol.set(ix, iy, iz, idx.WOOD_SHADE);
            continue;
          }
          if (isInsetEdge) {
            vol.set(ix, iy, iz, idx.WOOD_DARK);
            continue;
          }
          // Subtle back wood panel tone slightly lighter than deep border so shaker inset reads cleanly!
          const backBias = iz === 28 ? -0.20 : 0.16;
          vol.set(ix, iy, iz, shadeWood(0, -1, 0, backBias));
          continue;
        }

        const [nx, ny, nz] = boxNormal(x, y, iz - 18.0, cabHX, cabHY, 14.5, 1.8);
        const topRailBias = iz === 31 ? -0.18 : 0.04;
        vol.set(ix, iy, iz, shadeWood(nx, ny, nz, topRailBias));
      }
    }
  }

  // Brushed brass vertical door pulls on front cabinet doors (x = -4.5 & +4.5, z = 19..27)
  for (const hx of [-4.5, 4.5]) {
    for (let iz = 19; iz <= 27; iz++) {
      const isBracket = iz === 20 || iz === 26;
      const yStart = Math.round(cy + cabHY);
      const yEnd = yStart + 2;
      for (let iy = yStart; iy <= yEnd; iy++) {
        if (!isBracket && iy === yStart) continue;
        for (let dx = -1; dx <= 0; dx++) {
          const ix = Math.round(cx + hx) + dx;
          const nx = dx < 0 ? -0.5 : 0.5;
          const nz = iz === 27 ? 0.6 : iz === 19 ? -0.6 : 0.0;
          vol.set(ix, iy, iz, shadeBrass(nx, 0.8, nz, 0.10));
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 3. Crisp Cream Stone / Travertine Countertop Slab (z = 33..36)
  // --------------------------------------------------------------------------
  const topHX = 35.0, topHY = 21.5;
  for (let iz = 33; iz <= 36; iz++) {
    const edgeInset = iz === 36 ? 0.35 : 0.0;
    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      if (Math.abs(y) > topHY + 0.5) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        if (Math.abs(x) > topHX + 0.5) continue;
        const d2d = sdRoundedRect2D(x, y, topHX - edgeInset, topHY - edgeInset, 2.0);
        if (d2d > 0) continue;

        let nx = 0, ny = 0, nz = 0;
        if (iz === 36) {
          nz = 1;
          if (d2d > -1.4) {
            const [bx, by] = boxNormal(x, y, 0, topHX, topHY, 2, 2.0);
            nx = bx * 0.5; ny = by * 0.5; nz = 0.86;
          }
        } else if (iz === 33) {
          const [bx, by] = boxNormal(x, y, -1.5, topHX, topHY, 2, 1.8);
          nx = bx; ny = by; nz = -0.35;
        } else {
          const [bx, by] = boxNormal(x, y, 0, topHX, topHY, 2, 1.8);
          nx = bx; ny = by; nz = 0.05;
        }
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;

        let stoneBias = 0;
        if (iz === 36) {
          const sunGrad = (-x * 0.008 + y * 0.010);
          const vein = Math.sin(x * 0.14 + y * 0.22) * Math.cos(x * 0.07 - y * 0.11);
          stoneBias = sunGrad + (vein > 0.72 ? -0.26 : 0.0);
          if (x >= -24 && x <= 3 && y >= -15 && y <= 11) stoneBias -= 0.15;
          if (Math.hypot(x - 21, y + 7) < 6.8) stoneBias -= 0.18;
          if (Math.hypot(x - 13, y - 8) < 5.0) stoneBias -= 0.16;
        } else if (iz === 33) {
          stoneBias = -0.22;
        }
        vol.set(ix, iy, iz, shadeCream(nx, ny, nz, stoneBias));
      }
    }
  }

  // --------------------------------------------------------------------------
  // 4. Retro Italian-Style Espresso Machine (left-center, z = 37..64)
  // --------------------------------------------------------------------------
  const mx = -11.0;

  // 4a. Lower Chrome Base & Recessed Drip Tray (z = 37..40)
  for (let iz = 37; iz <= 40; iz++) {
    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      if (y < -15.5 || y > 12.0) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        const lx = x - mx;
        if (Math.abs(lx) > 13.5) continue;

        const ly = y - (-1.65);
        const dBase = sdRoundedRect2D(lx, ly, 13.0, 12.85, 2.2);
        if (dBase > 0) continue;

        const inDripTray = y >= 0.5 && y <= 9.8 && Math.abs(lx) <= 10.5 && iz >= 39;
        if (inDripTray) {
          if (iz === 40) {
            const slotCheck = Math.floor(y - 0.5) % 2 === 0;
            vol.set(ix, iy, iz, (slotCheck || Math.abs(lx) > 9.3) ? idx.METAL_HI : idx.METAL_DARK);
          } else {
            vol.set(ix, iy, iz, idx.METAL_DARK);
          }
          continue;
        }

        const [nx, ny, nz] = boxNormal(lx, ly, iz - 38.5, 13.0, 12.85, 2.0, 1.4);
        const isBaseDarkFoot = iz === 37 && dBase > -1.3;
        vol.set(ix, iy, iz, isBaseDarkFoot ? idx.METAL_DARK : shadeChrome(nx, ny, nz, 0.04));
      }
    }
  }

  // 4b. Glossy Crimson-Red Retro Boiler Body + Overhanging Group-Head Canopy (z = 41..59)
  for (let iz = 41; iz <= 59; iz++) {
    const topRound = iz === 59 ? 1.4 : iz === 58 ? 0.55 : 0.0;
    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      if (y < -15.5 || y > 6.5) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        const lx = x - mx;
        if (Math.abs(lx) > 13.5) continue;

        const dBack = sdRoundedRect2D(lx, y - (-7.6), 12.8 - topRound, 6.6 - topRound * 0.5, 2.6);
        const dHead = iz >= 51
          ? sdRoundedRect2D(lx, y - 0.7, 12.8 - topRound, 4.7 - topRound * 0.5, 2.4)
          : 99;
        const dCheek = (iz < 51 && Math.abs(lx) >= 9.6 && y >= -2.5 && y <= 1.2)
          ? sdRoundedRect2D(lx, y - (-0.6), 12.8, 1.9, 1.2)
          : 99;

        const dUnion = Math.min(dBack, dHead, dCheek);
        if (dUnion > 0) continue;

        // Dark brushed stainless back wall of recessed brew bay
        if (iz <= 50 && y >= -2.2 && y <= -0.7 && Math.abs(lx) < 9.8) {
          const bayBias = iz > 47 ? -0.35 : -0.10;
          vol.set(ix, iy, iz, shadeDarkMetal(0, 1, 0, bayBias));
          continue;
        }

        // Chrome top cup-warmer deck
        if (iz === 59 && Math.abs(lx) <= 9.8 && y >= -12.0 && y <= 3.0) {
          vol.set(ix, iy, iz, shadeChrome(0, 0, 1, -0.08));
          continue;
        }

        // Front brushed-chrome control faceplate (y >= 4.0, z = 52..57, |lx| <= 10.2)
        if (iz >= 52 && iz <= 57 && y >= 4.0 && Math.abs(lx) <= 10.2) {
          // Left analog pressure gauge dial
          const gDist = Math.hypot(lx - (-6.0), iz - 54.5);
          if (gDist <= 2.35) {
            if (gDist > 1.75) {
              vol.set(ix, iy, iz, idx.METAL_DARK);
            } else if (Math.abs(lx - (-6.0) - (iz - 54.5) * 0.6) < 0.65 && iz >= 54) {
              vol.set(ix, iy, iz, idx.RED_CORE);
            } else {
              vol.set(ix, iy, iz, idx.CREAM_HI);
            }
            continue;
          }

          // Center classic chrome badge bar
          if (Math.abs(lx) <= 2.2 && iz >= 54 && iz <= 55) {
            vol.set(ix, iy, iz, iz === 55 ? idx.METAL_SPEC : idx.METAL_SHADE);
            continue;
          }

          // Right amber power / brew indicator bezel
          const lDist = Math.hypot(lx - 6.5, iz - 54.5);
          if (lDist <= 1.9) {
            if (lDist > 1.35) {
              vol.set(ix, iy, iz, idx.METAL_DARK);
            } else {
              vol.set(ix, iy, iz, brewing ? idx.AMBER_HI : idx.AMBER_CORE);
            }
            continue;
          }

          const fpBias = iz === 57 ? 0.25 : iz === 52 ? -0.22 : 0.05;
          vol.set(ix, iy, iz, shadeChrome(0, 1, 0.15, fpBias));
          continue;
        }

        // Horizontal chrome retro waist trim wrapping around sides & back
        if (iz === 51 && (Math.abs(lx) > 11.4 || y < -12.8)) {
          const [nx, ny] = boxNormal(lx, y - (-4.5), 0, 12.8, 9.8, 9, 2.0);
          vol.set(ix, iy, iz, shadeChrome(nx, ny, 0.2, 0.12));
          continue;
        }

        const useHead = dHead <= dBack;
        const [nx, ny, nz] = useHead
          ? boxNormal(lx, y - 0.7, iz - 55.0, 12.8 - topRound, 4.7 - topRound * 0.5, 4.5, 2.4)
          : boxNormal(lx, y - (-7.6), iz - 50.0, 12.8 - topRound, 6.6 - topRound * 0.5, 9.5, 2.4);

        const sheen = (iz >= 56 && lx < -2 && y > -8) ? 0.18 : 0.0;
        vol.set(ix, iy, iz, shadeRed(nx, ny, nz, sheen));
      }
    }
  }

  // Active Glowing Amber Brew Indicator (outline-free FX amber jewel!) vs warm standby pilot
  if (brewing) {
    const pulse = Math.sin((frameIdx / totalFrames) * Math.PI * 2);
    const ixL = Math.round(cx + mx + 6.5);
    const iyL = Math.round(cy + 5.8);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (Math.abs(dx) + Math.abs(dz) > 1) continue;
        const isCore = dx === 0 && dz === 0;
        const col = (isCore && pulse > -0.3) ? idx.FX_STEAM_HI : idx.FX_AMBER_GLOW;
        vol.set(ixL + dx, iyL, 54 + dz, col);
      }
    }
  } else {
    const ixL = Math.round(cx + mx + 6.5);
    const iyL = Math.round(cy + 5.6);
    vol.set(ixL, iyL, 54, idx.AMBER_HI);
    vol.set(ixL, iyL, 55, idx.AMBER_CORE);
  }

  // 4c. Chrome Group Head Collar & Forward-Jutting Portafilter Handle (z = 47..51)
  for (let iz = 48; iz <= 51; iz++) {
    const rad = iz >= 50 ? 4.1 : 3.5;
    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      const dy = y - 2.8;
      if (Math.abs(dy) > rad + 1) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        const dx = x - mx;
        const r = Math.hypot(dx, dy);
        if (r > rad) continue;
        const nx = dx / (r || 1), ny = dy / (r || 1), nz = iz === 48 ? -0.5 : 0.1;
        vol.set(ix, iy, iz, shadeChrome(nx, ny, nz, 0.08));
      }
    }
  }
  for (const sx of [-1, 0, 1]) {
    vol.set(Math.round(cx + mx + sx), Math.round(cy + 3.0), 47, sx === 0 ? idx.METAL_SHADE : idx.METAL_HI);
  }
  // Forward-jutting portafilter handle (chrome ferrule + dark walnut ergonomic handle)
  for (let iy = 0; iy < voxL; iy++) {
    const y = iy - cy;
    if (y < 5.5 || y > 15.5) continue;
    const t = clamp((y - 5.8) / 9.2, 0, 1);
    const hz = 49.6 - t * 1.4;
    const rad = t < 0.25 ? 1.25 : 1.35 + t * 0.45;
    for (let iz = 46; iz <= 52; iz++) {
      const dz = iz - hz;
      if (Math.abs(dz) > rad + 0.6) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        const dx = x - mx;
        const r = Math.hypot(dx, dz);
        if (r > rad) continue;
        const nx = dx / (r || 1), nz = dz / (r || 1);
        const ny = t > 0.92 ? 0.8 : 0.1;
        let col;
        if (t < 0.28 || t > 0.90) {
          col = shadeChrome(nx, ny, nz, 0.10);
        } else {
          col = dotLight(nx, ny, nz) > 0.25 ? idx.WOOD_DEEP : idx.WOOD_DARK;
        }
        vol.set(ix, iy, iz, col);
      }
    }
  }

  // 4d. Chrome Steam Wand on Right Side of Espresso Machine
  const wandPts = [
    [mx + 12.0, 1.0, 52.0],
    [mx + 14.5, 2.5, 50.0],
    [mx + 15.2, 4.0, 45.5],
    [mx + 14.2, 5.2, 42.5],
  ];
  for (let s = 0; s < wandPts.length - 1; s++) {
    const [ax, ay, az] = wandPts[s];
    const [bx, by, bz] = wandPts[s + 1];
    for (let iz = 41; iz <= 54; iz++) {
      for (let iy = 0; iy < voxL; iy++) {
        const y = iy - cy;
        if (y < -1 || y > 8) continue;
        for (let ix = 0; ix < voxW; ix++) {
          const x = ix - cx;
          if (x < mx + 10 || x > mx + 18) continue;
          const res = distToSegment3D(x, y, iz, ax, ay, az, bx, by, bz);
          const isGrip = s === 1 && res.t > 0.25 && res.t < 0.72;
          const r = isGrip ? 1.25 : 0.95;
          if (res.dist <= r) {
            const len = res.dist || 1;
            const col = isGrip
              ? idx.METAL_DARK
              : shadeChrome(res.dx / len, res.dy / len, res.dz / len, 0.14);
            vol.set(ix, iy, iz, col);
          }
        }
      }
    }
  }

  // 4e. Warm Brushed-Chrome Cup Rail on Top of Espresso Machine (z = 60..62)
  const railX = 10.2, railYMin = -12.6, railYMax = 3.2;
  const railCorners = [
    [mx - railX, railYMin],
    [mx + railX, railYMin],
    [mx - railX, railYMax],
    [mx + railX, railYMax],
  ];
  for (const [px, py] of railCorners) {
    for (let iz = 59; iz <= 62; iz++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (Math.abs(dx) + Math.abs(dy) > 1) continue;
          vol.set(Math.round(cx + px) + dx, Math.round(cy + py) + dy, iz, shadeChrome(dx, dy, 0.4, 0.15));
        }
      }
    }
  }
  const railSegs = [
    [mx - railX, railYMin, 61.5, mx + railX, railYMin, 61.5],
    [mx - railX, railYMin, 61.5, mx - railX, railYMax, 61.5],
    [mx + railX, railYMin, 61.5, mx + railX, railYMax, 61.5],
  ];
  for (const [ax, ay, az, bx, by, bz] of railSegs) {
    for (let iz = 60; iz <= 63; iz++) {
      for (let iy = 0; iy < voxL; iy++) {
        const y = iy - cy;
        for (let ix = 0; ix < voxW; ix++) {
          const x = ix - cx;
          const res = distToSegment3D(x, y, iz, ax, ay, az, bx, by, bz);
          if (res.dist <= 1.05) {
            const len = res.dist || 1;
            vol.set(ix, iy, iz, shadeChrome(res.dx / len, res.dy / len, res.dz / len, 0.18));
          }
        }
      }
    }
  }

  // Two cute warming demitasse espresso cups nestled neatly on back-left of top cup rack!
  function drawMiniDemitasse(ux, uy, zBase, shader) {
    for (let iz = zBase; iz <= zBase + 3; iz++) {
      const rOut = iz === zBase + 3 ? 2.4 : 2.8;
      for (let iy = 0; iy < voxL; iy++) {
        const dy = (iy - cy) - uy;
        if (Math.abs(dy) > 4) continue;
        for (let ix = 0; ix < voxW; ix++) {
          const dx = (ix - cx) - ux;
          const r = Math.hypot(dx, dy);
          if (r <= rOut) {
            const nx = dx / (r || 1), ny = dy / (r || 1), nz = iz === zBase + 3 ? 0.9 : 0.15;
            vol.set(ix, iy, iz, shader(nx, ny, nz, 0.08));
          }
        }
      }
    }
  }
  drawMiniDemitasse(mx - 5.4, -7.8, 60, shadeCream);
  drawMiniDemitasse(mx + 1.4, -8.2, 60, shadeTeal);

  // --------------------------------------------------------------------------
  // Helper: Cozy Ceramic Mug (hollow rim, optional golden crema espresso, C-handle)
  // --------------------------------------------------------------------------
  function drawMug({
    x0, y0, zBase, height = 6, rOuter = 3.7, rInner = 2.4,
    handleAngle = 0,
    shader = shadeCream,
    filledCoffee = false,
    bandColor = null,
  }) {
    const zTop = zBase + height - 1;
    for (let iz = zBase; iz <= zTop; iz++) {
      const rCur = iz === zBase ? rOuter - 0.35 : rOuter;
      for (let iy = 0; iy < voxL; iy++) {
        const dy = (iy - cy) - y0;
        if (Math.abs(dy) > rOuter + 4) continue;
        for (let ix = 0; ix < voxW; ix++) {
          const dx = (ix - cx) - x0;
          if (Math.abs(dx) > rOuter + 4) continue;
          const r = Math.hypot(dx, dy);
          if (r <= rCur) {
            if (iz >= zBase + 2 && r < rInner) {
              if (filledCoffee && iz <= zTop - 1) {
                const cremaSwirl = Math.hypot(dx + 0.5, dy - 0.3) < 1.35;
                vol.set(ix, iy, iz, iz === zTop - 1 ? (cremaSwirl ? idx.AMBER_HI : idx.AMBER_SHADE) : idx.WOOD_DARK);
              }
              continue;
            }
            const isRim = iz === zTop;
            const nx = isRim ? 0 : dx / (r || 1);
            const ny = isRim ? 0 : dy / (r || 1);
            const nz = isRim ? 1 : (iz === zBase ? -0.35 : 0.08);
            const isInnerWall = r < (rOuter + rInner) * 0.5 && iz >= zBase + 2 && !isRim;
            let col;
            if (bandColor && iz === zBase + 2 && !isInnerWall) {
              col = dotLight(nx, ny, nz) > 0.0 ? bandColor[0] : bandColor[1];
            } else {
              col = shader(isInnerWall ? -nx : nx, isInnerWall ? -ny : ny, nz, isInnerWall ? -0.32 : 0.05);
            }
            vol.set(ix, iy, iz, col);
          }
        }
      }
    }
    const ca = Math.cos(handleAngle), sa = Math.sin(handleAngle);
    const zMid = zBase + height * 0.52;
    const hRx = 2.0, hRz = height * 0.34;
    for (let s = 0; s <= 16; s++) {
      const a = -Math.PI * 0.52 + (s / 16) * Math.PI * 1.04;
      const radial = rOuter - 0.3 + Math.cos(a) * hRx;
      const hz = zMid + Math.sin(a) * hRz;
      const hx = x0 + ca * radial;
      const hy = y0 + sa * radial;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (Math.hypot(dx, dy, dz) > 0.92) continue;
            vol.set(Math.round(cx + hx) + dx, Math.round(cy + hy) + dy, Math.round(hz) + dz, shader(ca, sa, Math.sin(a) * 0.6, 0.0));
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 5. Fresh Ceramic Espresso Mug Under Spout (z = 41..46)
  // --------------------------------------------------------------------------
  drawMug({
    x0: mx,
    y0: 4.5,
    zBase: 41,
    height: 6,
    rOuter: 3.7,
    rInner: 2.3,
    handleAngle: 0.25,
    shader: shadeCream,
    filledCoffee: true,
    bandColor: [idx.RED_CORE, idx.RED_SHADE],
  });

  if (brewing) {
    const jitter = (frameIdx % 2 === 0) ? 0 : 1;
    for (let iz = 45; iz <= 47; iz++) {
      const col = ((iz + jitter) % 2 === 0) ? idx.AMBER_CORE : idx.AMBER_SHADE;
      vol.set(Math.round(cx + mx), Math.round(cy + 3.4), iz, col);
      vol.set(Math.round(cx + mx), Math.round(cy + 4.0), iz, idx.WOOD_DEEP);
    }
  }

  // --------------------------------------------------------------------------
  // 6. Right Side of Counter: Glass Bean Jar, Two Stacked Mugs & Tamper
  // --------------------------------------------------------------------------
  // 6a. Glass Coffee Bean Canister (x = +20.5, y = -7.5, z = 37..51)
  {
    const jx = 20.5, jy = -7.5;
    const rGlass = 5.4;
    for (let iz = 37; iz <= 50; iz++) {
      for (let iy = 0; iy < voxL; iy++) {
        const dy = (iy - cy) - jy;
        if (Math.abs(dy) > 7) continue;
        for (let ix = 0; ix < voxW; ix++) {
          const dx = (ix - cx) - jx;
          const r = Math.hypot(dx, dy);

          if (iz >= 48) {
            const lidR = iz === 50 ? 5.1 : 5.75;
            if (r <= lidR) {
              const nx = iz === 50 ? 0 : dx / (r || 1);
              const ny = iz === 50 ? 0 : dy / (r || 1);
              const nz = iz === 50 ? 1 : 0.2;
              vol.set(ix, iy, iz, shadeWood(nx, ny, nz, 0.16));
            }
            continue;
          }

          if (r > rGlass) continue;
          const nx = dx / (r || 1), ny = dy / (r || 1);

          const angle = Math.atan2(ny, nx);
          const isGlint = r > rGlass - 1.15 && Math.abs(angle - 2.05) < 0.26 && iz >= 39 && iz <= 46;
          const isBackGlint = r > rGlass - 1.15 && Math.abs(angle - 0.55) < 0.16 && iz >= 40 && iz <= 45;
          const isBaseRim = iz === 37 || iz === 47;

          if (isGlint) {
            vol.set(ix, iy, iz, idx.METAL_SPEC);
          } else if (isBackGlint || isBaseRim) {
            vol.set(ix, iy, iz, shadeChrome(nx, ny, iz === 47 ? 0.3 : -0.1, 0.05));
          } else if (iz <= 45) {
            const beanNoise = Math.sin(dx * 1.35 + iz * 1.7) * Math.cos(dy * 1.45 - iz * 1.1);
            const lit = dotLight(nx, ny, 0.2);
            let col;
            if (beanNoise > 0.35 && lit > 0.0) col = idx.WOOD_SHADE;
            else if (beanNoise > -0.25 && lit > -0.25) col = idx.WOOD_DEEP;
            else col = idx.WOOD_DARK;
            vol.set(ix, iy, iz, col);
          } else {
            vol.set(ix, iy, iz, shadeChrome(nx, ny, 0.1, -0.10));
          }
        }
      }
    }
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (Math.abs(dx) + Math.abs(dy) > 1) continue;
        vol.set(Math.round(cx + jx) + dx, Math.round(cy + jy) + dy, 51, shadeBrass(dx, dy, 0.8, 0.1));
      }
    }
  }

  // 6b. Two Stacked Spare Ceramic Mugs (x = +14.0, y = +8.5, z = 37..48)
  drawMug({
    x0: 14.0,
    y0: 8.5,
    zBase: 37,
    height: 6,
    rOuter: 3.8,
    rInner: 2.5,
    handleAngle: 0.45,
    shader: shadeTeal,
    filledCoffee: false,
  });
  drawMug({
    x0: 14.4,
    y0: 8.0,
    zBase: 43,
    height: 6,
    rOuter: 3.7,
    rInner: 2.4,
    handleAngle: -0.95,
    shader: shadeCream,
    filledCoffee: false,
    bandColor: [idx.AMBER_CORE, idx.AMBER_SHADE],
  });

  // 6c. Brushed-Steel & Walnut Espresso Tamper (x = +25.5, y = +8.0, z = 37..44)
  {
    const tx = 25.5, ty = 8.0;
    for (let iz = 37; iz <= 44; iz++) {
      let rad, isWood = false;
      if (iz <= 38) { rad = 3.1; }
      else if (iz === 39) { rad = 2.1; }
      else if (iz === 40) { rad = 1.45; }
      else if (iz <= 42) { rad = 2.1; isWood = true; }
      else if (iz === 43) { rad = 2.35; isWood = true; }
      else { rad = 1.75; isWood = true; }
      for (let iy = 0; iy < voxL; iy++) {
        const dy = (iy - cy) - ty;
        if (Math.abs(dy) > 4) continue;
        for (let ix = 0; ix < voxW; ix++) {
          const dx = (ix - cx) - tx;
          const r = Math.hypot(dx, dy);
          if (r <= rad) {
            const nx = dx / (r || 1), ny = dy / (r || 1), nz = iz === 44 ? 0.9 : 0.15;
            vol.set(ix, iy, iz, isWood ? shadeWood(nx, ny, nz, -0.08) : shadeChrome(nx, ny, nz, 0.12));
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 7. Brewing State: Crisp Outline-Free Rising Pixel Steam Wisps (z = 48..76)
  //    Slender S-curl rising cleanly out of the brew bay & blooming above the top rail
  //    so the pressure gauge & glowing amber light remain crisp and unobstructed!
  // --------------------------------------------------------------------------
  if (brewing) {
    const phase = frameIdx / totalFrames; // 0 .. 7/8 (seamless 8-frame loop!)
    const strands = [
      // Main aromatic curling ribbon rising cleanly above machine
      { phaseOff: 0.00, xBase: mx + 0.3, yStart: 6.4, driftX: 2.0, ampX: 2.1, ampY: 1.15, radScale: 0.96, spin: 1.0, puffs: 8 },
      // Secondary lighter companion wisp offset in phase
      { phaseOff: 0.48, xBase: mx - 1.1, yStart: 7.0, driftX: -0.7, ampX: 1.9, ampY: 1.05, radScale: 0.85, spin: -1.0, puffs: 6 },
    ];

    for (const st of strands) {
      const puffsPerStrand = st.puffs;
      for (let p = 0; p < puffsPerStrand; p++) {
        const u = (p / puffsPerStrand + phase + st.phaseOff) % 1.0; // 0..1 rising seamlessly
        const zP = 47.5 + u * 28.5; // z = 47.5 .. 76 (clearly rises into open air above top rail!)
        // Gently arcs forward past the canopy (y <= 5.4), then curves gracefully back over the cup deck
        const forwardClear = smoothstep(0.0, 0.28, u) * 3.8 - smoothstep(0.58, 1.0, u) * 1.4;
        const swirlA = u * Math.PI * 2.4 * st.spin + st.phaseOff * Math.PI * 2;
        const px = st.xBase + st.driftX * u + Math.sin(swirlA) * st.ampX * (0.38 + u * 0.82);
        const py = st.yStart + forwardClear + Math.cos(swirlA) * st.ampY * (0.35 + u * 0.65);

        // Slender near machine faceplate (u < 0.42), blooming softly above top rail (u = 0.48..0.84), tapering cleanly at top
        const bloom = 0.88 + 0.56 * smoothstep(0.34, 0.66, u) * (1.0 - 0.72 * smoothstep(0.76, 1.0, u));
        const fade = smoothstep(0.0, 0.12, u) * smoothstep(1.0, 0.82, u);
        const rad = (1.0 + fade * 1.15 * bloom) * st.radScale;
        if (rad < 0.9) continue;

        const iz0 = Math.max(47, Math.floor(zP - rad));
        const iz1 = Math.min(77, Math.ceil(zP + rad));
        const iy0 = Math.max(0, Math.floor(cy + py - rad));
        const iy1 = Math.min(voxL - 1, Math.ceil(cy + py + rad));
        const ix0 = Math.max(0, Math.floor(cx + px - rad));
        const ix1 = Math.min(voxW - 1, Math.ceil(cx + px + rad));

        for (let iz = iz0; iz <= iz1; iz++) {
          const dz = (iz - zP) * 0.92;
          for (let iy = iy0; iy <= iy1; iy++) {
            const dy = (iy - cy) - py;
            for (let ix = ix0; ix <= ix1; ix++) {
              const dx = (ix - cx) - px;
              const d = Math.hypot(dx, dy, dz);
              if (d <= rad) {
                const cur = vol.get(ix, iy, iz);
                if (cur !== 0 && cur < COFFEE_PAL.fxStart) continue;
                const nx = dx / (d || 1), ny = dy / (d || 1), nz = dz / (d || 1);
                const ndl = dotLight(nx, ny, nz);
                let col;
                if (u > 0.82) {
                  col = ndl > 0.05 ? idx.FX_STEAM_MID : idx.FX_STEAM_LO;
                } else if (ndl > 0.18 || (d < rad * 0.45 && u < 0.72)) {
                  col = idx.FX_STEAM_HI;
                } else if (ndl > -0.32) {
                  col = idx.FX_STEAM_MID;
                } else {
                  col = idx.FX_STEAM_LO;
                }
                if (cur === 0 || col < cur) {
                  vol.set(ix, iy, iz, col);
                }
              }
            }
          }
        }
      }
    }
  }

  return vol.data;
}

// ============================================================================
// ASSET 2: POTTED FENESTRATED PIXEL MONSTERA (`monstera_plant`)
// Direct pixel-art homage to fofr.ai/monstera-pixel-to-3d
// ============================================================================

const MONSTERA_PAL = createPropPalette({
  swatches: [
    // Lush hue-shifted Monstera leaves (warm sunlit yellow-green tips -> tropical emerald -> deep cool teal-green)
    // ZERO white specular dots on leaves so nothing ever misreads as extra leaf holes!
    { key: 'LEAF_SUN',    rgba: [168, 216, 66, 255],  crease: 'LEAF_CORE' },
    { key: 'LEAF_HI',     rgba: [102, 186, 72, 255],  crease: 'LEAF_MID' },
    { key: 'LEAF_CORE',   rgba: [54, 146, 78, 255],   crease: 'LEAF_SHADOW' },
    { key: 'LEAF_MID',    rgba: [34, 108, 76, 255],   crease: 'LEAF_SHADOW' },
    { key: 'LEAF_SHADOW', rgba: [24, 78, 68, 255],    crease: 'LEAF_DEEP' },
    { key: 'LEAF_DEEP',   rgba: [16, 50, 54, 255],    crease: 'LEAF_DEEP' },

    // Organic arching stems (slightly olive-tinted green so stems separate cleanly from blades)
    { key: 'STEM_HI',     rgba: [122, 174, 70, 255],  crease: 'STEM_DEEP' },
    { key: 'STEM_CORE',   rgba: [70, 126, 62, 255],   crease: 'STEM_DEEP' },
    { key: 'STEM_DEEP',   rgba: [34, 72, 48, 255],    crease: 'LEAF_DEEP' },

    // Sun-baked hollow terracotta ceramic pot (5 warm clay tones)
    { key: 'POT_HI',      rgba: [242, 160, 114, 255], crease: 'POT_CORE' },
    { key: 'POT_LIGHT',   rgba: [218, 122, 78, 255],  crease: 'POT_SHADOW' },
    { key: 'POT_CORE',    rgba: [188, 88, 54, 255],   crease: 'POT_SHADOW' },
    { key: 'POT_SHADOW',  rgba: [142, 58, 42, 255],   crease: 'POT_DEEP' },
    { key: 'POT_DEEP',    rgba: [94, 38, 34, 255],    crease: 'POT_DEEP' },

    // Recessed dark potting soil (3 rich organic loam tones)
    { key: 'SOIL_HI',     rgba: [100, 70, 52, 255],   crease: 'SOIL_DEEP' },
    { key: 'SOIL_CORE',   rgba: [68, 46, 36, 255],    crease: 'SOIL_DEEP' },
    { key: 'SOIL_DEEP',   rgba: [42, 28, 26, 255],    crease: 'SOIL_DEEP' },
  ],
  // 1 (INK) + 17 = 18 colors total (way below 28-color budget!)
  fxSwatches: [],
});

/**
 * Evaluate a cubic Bezier curve at t in [0, 1].
 */
function evalCubicBezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const uu = u * u, tt = t * t;
  const uuu = uu * u, ttt = tt * t;
  return [
    uuu * p0[0] + 3 * uu * t * p1[0] + 3 * u * tt * p2[0] + ttt * p3[0],
    uuu * p0[1] + 3 * uu * t * p1[1] + 3 * u * tt * p2[1] + ttt * p3[1],
    uuu * p0[2] + 3 * uu * t * p1[2] + 3 * u * tt * p2[2] + ttt * p3[2],
  ];
}

/**
 * 6 lush heart-shaped fenestrated Monstera deliciosa leaves arranged in a sculpted 360° botanical spiral.
 * Every leaf has a graceful outward arching stem + generous pitch & convex arch so NO leaf ever reads
 * as a flat horizontal plank from any turntable or ortho angle!
 * Azimuth convention: 0° = +Y (front), +90° = +X (right), 180° = -Y (back), -90° = -X (left).
 */
const MONSTERA_LEAVES = [
  // L0: Tall Crown Hero Leaf (front-left-upper presentation, harmonizes cleanly with L1 so zero lone-pole umbrella!)
  {
    azDeg: -148,
    rootR: 2.2,
    splayMidR: 6.8,
    petioleR: 11.4,
    petioleZ: 68.0,
    ctrlMidZ: 49.0,
    len: 25.0,
    wid: 22.4,
    pitchDeg: 40,
    rollDeg: -12,
    archDrop: 8.0,
    slitsL: [0.30, 0.60],
    slitsR: [0.25, 0.55],
    swayPhase: 0.0,
    swayAmp: 1.0,
  },
  // L1: Tall Front-Right Crown Hero Leaf (balances L0 at top of canopy & showcases fenestrations right toward Iso SE!)
  {
    azDeg: 38,
    rootR: 2.4,
    splayMidR: 6.8,
    petioleR: 11.2,
    petioleZ: 69.5,
    ctrlMidZ: 50.0,
    len: 26.0,
    wid: 23.2,
    pitchDeg: 42,
    rollDeg: 10,
    archDrop: 8.2,
    slitsL: [0.26, 0.56],
    slitsR: [0.32, 0.62],
    swayPhase: 1.10,
    swayAmp: 1.05,
  },
  // L2: Mid-High Front-Left Sunlit Hero Leaf (directly illuminated by upper-front-left key light!)
  {
    azDeg: -48,
    rootR: 3.0,
    splayMidR: 7.8,
    petioleR: 12.6,
    petioleZ: 61.5,
    ctrlMidZ: 43.5,
    len: 25.5,
    wid: 22.8,
    pitchDeg: 42,
    rollDeg: -11,
    archDrop: 7.8,
    slitsL: [0.30, 0.60],
    slitsR: [0.25, 0.55],
    swayPhase: 2.25,
    swayAmp: 1.0,
  },
  // L3: Mid Back-Right Leaf (full lush canopy on right & back angles)
  {
    azDeg: 118,
    rootR: 3.4,
    splayMidR: 8.4,
    petioleR: 13.2,
    petioleZ: 58.0,
    ctrlMidZ: 41.0,
    len: 24.5,
    wid: 21.8,
    pitchDeg: 42,
    rollDeg: 10,
    archDrop: 7.6,
    slitsL: [0.27, 0.58],
    slitsR: [0.33, 0.63],
    swayPhase: 3.45,
    swayAmp: 0.95,
  },
  // L4: Lower-Mid Left Leaf arching gracefully over the left terracotta rim
  {
    azDeg: -100,
    rootR: 4.0,
    splayMidR: 9.0,
    petioleR: 13.8,
    petioleZ: 49.5,
    ctrlMidZ: 36.0,
    len: 23.0,
    wid: 20.6,
    pitchDeg: 44,
    rollDeg: -10,
    archDrop: 7.2,
    slitsL: [0.29, 0.59],
    slitsR: [0.25, 0.55],
    swayPhase: 4.60,
    swayAmp: 0.85,
  },
  // L5: Lower Front Accent Leaf cascading softly toward front-center over the hollow terracotta rim!
  {
    azDeg: 0,
    rootR: 4.0,
    splayMidR: 8.8,
    petioleR: 13.4,
    petioleZ: 45.5,
    ctrlMidZ: 34.5,
    len: 22.5,
    wid: 20.0,
    pitchDeg: 46,
    rollDeg: 6,
    archDrop: 7.0,
    slitsL: [0.29, 0.60],
    slitsR: [0.25, 0.56],
    swayPhase: 5.50,
    swayAmp: 0.80,
  },
];

function buildMonsteraFrame({ frameIdx = 0, totalFrames = 8 }) {
  const voxW = 64, voxL = 64, voxH = 92;
  const cx = 31.5, cy = 31.5;
  const vol = makeVolume(voxW, voxL, voxH);
  const { idx } = MONSTERA_PAL;

  const animTheta = (frameIdx / totalFrames) * Math.PI * 2;

  function shadePot(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.56) return idx.POT_HI;
    if (ndl > 0.14) return idx.POT_LIGHT;
    if (ndl > -0.24) return idx.POT_CORE;
    if (ndl > -0.60) return idx.POT_SHADOW;
    return idx.POT_DEEP;
  }

  function shadeSoil(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.42) return idx.SOIL_HI;
    if (ndl > -0.10) return idx.SOIL_CORE;
    return idx.SOIL_DEEP;
  }

  function shadeStem(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.36) return idx.STEM_HI;
    if (ndl > -0.22) return idx.STEM_CORE;
    return idx.STEM_DEEP;
  }

  function shadeLeaf(nx, ny, nz, uTip, worldZ, bias = 0) {
    // Rich tropical emerald-to-teal shadows shifting warm yellow-green on sunlit tips & upper curves.
    // Strictly ZERO white specular dots so nothing ever misreads as extra leaf holes!
    const ndl = dotLight(nx, ny, nz)
      + 0.22 * smoothstep(0.50, 0.98, uTip)
      + 0.10 * smoothstep(46, 82, worldZ)
      + bias;
    if (ndl > 0.78) return idx.LEAF_SUN;
    if (ndl > 0.44) return idx.LEAF_HI;
    if (ndl > 0.06) return idx.LEAF_CORE;
    if (ndl > -0.26) return idx.LEAF_MID;
    if (ndl > -0.56) return idx.LEAF_SHADOW;
    return idx.LEAF_DEEP;
  }

  // --------------------------------------------------------------------------
  // 1. Hollow Terracotta Ceramic Pot (z = 0..30)
  //    Flared radius 11.0 -> 16.5, rolled top lip z = 26..30, wallThick >= 3.35!
  //    Zero diagonal pinholes guaranteed!
  // --------------------------------------------------------------------------
  for (let iz = 0; iz <= 30; iz++) {
    const tBody = clamp(iz / 26.0, 0, 1);
    let rOuter = 11.0 + 5.5 * Math.pow(tBody, 0.92);
    let nzProfile = -0.21;

    if (iz === 0) {
      rOuter = 10.6;
      nzProfile = -0.55;
    }

    let isLip = false;
    let lipNz = 0;
    if (iz >= 26) {
      isLip = true;
      const uLip = (iz - 28.0) / 2.2;
      const bulge = Math.sqrt(Math.max(0, 1.0 - uLip * uLip * 0.72));
      rOuter = 16.5 + 1.55 * bulge;
      lipNz = uLip * 0.85;
    }

    // Thick inner hollow cavity wall (wallThick >= 3.35 everywhere -> zero pinholes!)
    const rInnerBase = 11.0 + 5.5 * Math.pow(clamp(iz / 26.0, 0, 1), 0.92) - 3.35;
    const rInner = iz === 30 ? rInnerBase + 0.55 : rInnerBase;

    for (let iy = 0; iy < voxL; iy++) {
      const y = iy - cy;
      if (Math.abs(y) > 19.5) continue;
      for (let ix = 0; ix < voxW; ix++) {
        const x = ix - cx;
        const r = Math.hypot(x, y);
        if (r > rOuter) continue;
        if (iz >= 21 && r < rInner) continue;

        const ux = x / (r || 1);
        const uy = y / (r || 1);
        let nx, ny, nz, bias = 0;

        if (iz >= 29 && r >= rInner && r <= rOuter) {
          const rMid = (rInner + rOuter) * 0.5;
          const rimT = clamp((r - rMid) / ((rOuter - rInner) * 0.5 + 0.01), -1, 1);
          nx = ux * rimT * 0.65;
          ny = uy * rimT * 0.65;
          nz = Math.sqrt(Math.max(0.15, 1.0 - 0.42 * rimT * rimT));
          bias = 0.14;
        } else if (iz >= 21 && r < rInner + 1.4) {
          // True inward-facing hollow interior terracotta wall
          nx = -ux * 0.95;
          ny = -uy * 0.95;
          nz = 0.25;
          bias = -0.34 - (1.0 - smoothstep(22, 29, iz)) * 0.28;
        } else {
          const nZ = isLip ? lipNz : nzProfile;
          const horiz = Math.sqrt(Math.max(0.05, 1.0 - nZ * nZ));
          nx = ux * horiz;
          ny = uy * horiz;
          nz = nZ;
          if (iz === 25) bias = -0.30;
          if (iz === 14 || iz === 8) bias -= 0.04;
        }

        vol.set(ix, iy, iz, shadePot(nx, ny, nz, bias));
      }
    }
  }

  // --------------------------------------------------------------------------
  // 2. Recessed Dark Potting Soil Bed Inside Hollow Pot (z = 21..25)
  //    Seals 100% snugly against inner terracotta wall with zero perimeter gaps!
  // --------------------------------------------------------------------------
  for (let iy = 0; iy < voxL; iy++) {
    const y = iy - cy;
    if (Math.abs(y) > 15.0) continue;
    for (let ix = 0; ix < voxW; ix++) {
      const x = ix - cx;
      const r = Math.hypot(x, y);
      if (r > 14.2) continue;

      // Smooth organic potting mound: z = 25 at center, 23.5..24.2 at inner wall (solid at Z23!)
      const mound = 25.0 - 1.2 * smoothstep(2.5, 13.0, r);
      const clod = 0.48 * Math.sin(x * 0.58 + y * 0.42) * Math.cos(x * 0.36 - y * 0.64)
        + 0.28 * Math.sin(x * 1.15 - y * 0.95);
      const zSoilTop = clamp(Math.round(mound + clod), 23, 25);

      for (let iz = 21; iz <= zSoilTop; iz++) {
        if (vol.get(ix, iy, iz) !== 0) continue;
        const gx = 0.36 * Math.cos(x * 0.58 + y * 0.42);
        const gy = -0.36 * Math.sin(x * 0.36 - y * 0.64);
        const len = Math.hypot(gx, gy, 1.0);
        const rimAO = -0.38 * smoothstep(5.5, 13.0, r);
        vol.set(ix, iy, iz, shadeSoil(gx / len, gy / len, 1.0 / len, rimAO));
      }
    }
  }

  // --------------------------------------------------------------------------
  // 3. 6 Gracefully Arching Stems + Plump Heart-Shaped Fenestrated Monstera Leaves
  // --------------------------------------------------------------------------
  for (const lf of MONSTERA_LEAVES) {
    // Super gentle sunlit breeze sway (seamless 8-frame loop!)
    const sway1 = Math.sin(animTheta + lf.swayPhase) * lf.swayAmp;
    const sway2 = Math.cos(animTheta + lf.swayPhase * 0.7) * lf.swayAmp;

    const azRad = ((lf.azDeg + sway2 * 1.45) * Math.PI) / 180;
    const dirX = Math.sin(azRad);
    const dirY = Math.cos(azRad);
    const rightX = Math.cos(azRad);
    const rightY = -Math.sin(azRad);

    const pR = lf.petioleR + sway1 * 0.60;
    const pZ = lf.petioleZ + sway1 * 0.70;

    // Graceful botanical S-arch emerging splayed out of the dark potting soil!
    const p0 = [dirX * lf.rootR, dirY * lf.rootR, 23.0];
    const p1 = [dirX * lf.splayMidR, dirY * lf.splayMidR, lf.ctrlMidZ];
    const p2 = [dirX * (pR * 0.78), dirY * (pR * 0.78), pZ + 3.6];
    const p3 = [dirX * pR, dirY * pR, pZ];

    // 3a. Slender, gracefully arching cylindrical stem (rad 1.48 -> 1.12, solid & organic!)
    const stemSteps = 34;
    let prevPt = evalCubicBezier(p0, p1, p2, p3, 0);
    for (let s = 1; s <= stemSteps; s++) {
      const t = s / stemSteps;
      const curPt = evalCubicBezier(p0, p1, p2, p3, t);
      const rad = 1.48 - t * 0.36;

      const minX = Math.max(0, Math.floor(cx + Math.min(prevPt[0], curPt[0]) - rad - 1));
      const maxX = Math.min(voxW - 1, Math.ceil(cx + Math.max(prevPt[0], curPt[0]) + rad + 1));
      const minY = Math.max(0, Math.floor(cy + Math.min(prevPt[1], curPt[1]) - rad - 1));
      const maxY = Math.min(voxL - 1, Math.ceil(cy + Math.max(prevPt[1], curPt[1]) + rad + 1));
      const minZ = Math.max(22, Math.floor(Math.min(prevPt[2], curPt[2]) - rad - 1));
      const maxZ = Math.min(voxH - 1, Math.ceil(Math.max(prevPt[2], curPt[2]) + rad + 1));

      for (let iz = minZ; iz <= maxZ; iz++) {
        for (let iy = minY; iy <= maxY; iy++) {
          const y = iy - cy;
          for (let ix = minX; ix <= maxX; ix++) {
            const x = ix - cx;
            const res = distToSegment3D(x, y, iz, prevPt[0], prevPt[1], prevPt[2], curPt[0], curPt[1], curPt[2]);
            if (res.dist <= rad) {
              const len = res.dist || 1;
              const soilShade = -0.25 * (1 - smoothstep(23, 31, iz));
              vol.set(ix, iy, iz, shadeStem(res.dx / len, res.dy / len, res.dz / len, soilShade));
            }
          }
        }
      }
      prevPt = curPt;
    }

    // 3b. Plump Heart-Shaped Curving Fenestrated Monstera Leaf Blade (exact 3D SDF!)
    const pitchRad = ((lf.pitchDeg + sway1 * 1.9) * Math.PI) / 180;
    const rollRad = ((lf.rollDeg + sway2 * 1.4) * Math.PI) / 180;

    const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);
    const cr = Math.cos(rollRad), sr = Math.sin(rollRad);

    const fx0 = dirX * cp, fy0 = dirY * cp, fz0 = -sp;
    const ux0 = dirX * sp, uy0 = dirY * sp, uz0 = cp;

    const rx = rightX * cr + ux0 * sr;
    const ry = rightY * cr + uy0 * sr;
    const rz = uz0 * sr;
    const ux = -rightX * sr + ux0 * cr;
    const uy = -rightY * sr + uy0 * cr;
    const uz = uz0 * cr;

    const leafLen = lf.len;
    const leafHalfW = lf.wid * 0.5;
    const archDrop = lf.archDrop;

    const reach = leafLen + 4;
    const bx0 = Math.max(1, Math.floor(cx + p3[0] - reach));
    const bx1 = Math.min(voxW - 2, Math.ceil(cx + p3[0] + reach));
    const by0 = Math.max(1, Math.floor(cy + p3[1] - reach));
    const by1 = Math.min(voxL - 2, Math.ceil(cy + p3[1] + reach));
    const bz0 = Math.max(24, Math.floor(p3[2] - reach));
    const bz1 = Math.min(voxH - 2, Math.ceil(p3[2] + 12));

    for (let iz = bz0; iz <= bz1; iz++) {
      const dzW = iz - p3[2];
      for (let iy = by0; iy <= by1; iy++) {
        const dyW = (iy - cy) - p3[1];
        for (let ix = bx0; ix <= bx1; ix++) {
          const dxW = (ix - cx) - p3[0];

          const ly = dxW * fx0 + dyW * fy0 + dzW * fz0;
          const u = ly / leafLen;
          if (u < -0.26 || u > 1.02) continue;

          const lx = dxW * rx + dyW * ry + dzW * rz;
          const av = Math.abs(lx) / leafHalfW;
          if (av > 1.04) continue;

          // --- Plump Classic Heart-Shaped Monstera Deliciosa Silhouette ---
          // Wide rounded basal heart lobes (u in [-0.25..0]) flowing smoothly into a broad
          // glossy ovate heart that tapers gracefully to a clean tropical drip-tip at u = 1.0!
          if (u < 0.0) {
            const backT = -u / 0.25;
            if (backT >= 1.0) continue;
            const lobeOuter = 0.46 + 0.48 * Math.sqrt(Math.max(0, 1.0 - backT * backT));
            const lobeInner = 0.16 + 0.28 * Math.pow(backT, 0.68);
            const sinusInner = backT < 0.15 ? 0.0 : lobeInner * smoothstep(0.12, 0.36, backT);
            if (av > lobeOuter || av < sinusInner) continue;
          } else {
            // Plump botanical heart curve: broad across u = 0.0..0.48, smooth curved taper to tip!
            const tPos = clamp(u, 0, 1);
            const maxV = Math.pow(Math.sin(Math.pow(tPos, 0.66) * Math.PI), 0.72) * 0.94
              + 0.88 * Math.exp(-tPos * 4.5) * (1.0 - tPos);
            const env = clamp(maxV, 0, 1.0) * (tPos > 0.84 ? smoothstep(1.01, 0.82, tPos) : 1.0);
            if (av > env) continue;
          }

          // --- Crisp Monstera Deliciosa Fenestration Splits ---
          // 2 deep, smooth rounded lateral slits per side angled gracefully along lateral veins,
          // leaving plump rounded glossy lobes AND unmistakably open sky-lit cutouts!
          const slits = lx >= 0 ? lf.slitsR : lf.slitsL;
          let inFenestration = false;
          for (let k = 0; k < slits.length; k++) {
            const u0 = slits[k];
            // Graceful forward vein angle (~20° toward leaf tip)
            const uSlitCenter = u0 + (av - 0.27) * 0.24;
            const distAlongU = Math.abs(u - uSlitCenter) * leafLen;
            const minVStart = 0.27; // deep Monstera split while keeping sturdy ~6 vox central midrib!
            if (av > minVStart) {
              const tipDist = (av - minVStart) * leafHalfW;
              // Crisp ~3.2..3.6 vox open split so 1px exterior outlines NEVER pinch it shut from any angle!
              const halfGap = 1.56 + 0.24 * smoothstep(0.42, 0.96, av);
              if (tipDist < halfGap) {
                const capD = Math.hypot(distAlongU, halfGap - tipDist);
                if (capD < halfGap) {
                  inFenestration = true;
                  break;
                }
              } else if (distAlongU < halfGap) {
                inFenestration = true;
                break;
              }
            }
          }
          if (inFenestration) continue;

          // --- 3D Organic Curving Leaf Surface (graceful arch droop + smooth blade cup + ~3 vox thick!) ---
          const lz = dxW * ux + dyW * uy + dzW * uz;
          const uClamped = clamp(u, -0.25, 1.0);
          // Smooth parabolic arch: gently swells near petiole, arches gracefully down toward tip
          const zArch = 2.2 * uClamped - archDrop * uClamped * uClamped;
          // Soft botanical midrib trough + gentle outer lobe curl
          const zCup = 1.55 * av - 2.35 * av * av;
          const zSurf = zArch + zCup;

          const dzDly = (2.2 - 2.0 * archDrop * uClamped) / leafLen;
          const sgnX = lx >= 0 ? 1 : -1;
          const dzDlx = sgnX * (1.55 - 4.70 * av) / leafHalfW;
          const slopeMag = Math.sqrt(1.0 + dzDly * dzDly + dzDlx * dzDlx);

          const perpDist = (lz - zSurf) / slopeMag;
          const midribRidge = Math.exp(-av * av * 16.0) * 0.38;
          const halfThick = 1.44 + midribRidge; // ~2.9..3.6 vox thick everywhere!
          if (Math.abs(perpDist) > halfThick) continue;

          // Analytic surface normal for silky cel shading (top face vs cool shaded underside!)
          let nlx = -dzDlx / slopeMag;
          let nly = -dzDly / slopeMag;
          let nlz = 1.0 / slopeMag;
          if (perpDist < -0.22) {
            nlx = -nlx; nly = -nly; nlz = -nlz;
          }

          const wnx = nlx * rx + nly * fx0 + nlz * ux;
          const wny = nlx * ry + nly * fy0 + nlz * uy;
          const wnz = nlx * rz + nly * fz0 + nlz * uz;

          // Subtle midrib warmth (pure green ramp, zero white specks!) + inner-canopy AO near petiole
          const onMidrib = av < 0.12 && u > -0.02 && u < 0.88 && perpDist > 0.25;
          const baseAO = -0.14 * (1.0 - smoothstep(0.0, 0.35, uClamped));
          const veinBias = (onMidrib ? 0.14 : 0.0) + baseAO;
          vol.set(ix, iy, iz, shadeLeaf(wnx, wny, wnz, uClamped, iz, veinBias));
        }
      }
    }
  }

  return vol.data;
}

// ============================================================================
// BUILD BOTH ASSETS VIA SHARED `buildPropAsset` PIPELINE
// ============================================================================

console.log('=== Building Office Break Corner: coffee-monstera prop pack ===\n');

// 1. Espresso Coffee Bar (`coffee_station`)
const coffeeIdle = [buildCoffeeStationFrame({ brewing: false, frameIdx: 0, totalFrames: 1 })];
const coffeeBrewing = [];
for (let f = 0; f < 8; f++) {
  coffeeBrewing.push(buildCoffeeStationFrame({ brewing: true, frameIdx: f, totalFrames: 8 }));
}

buildPropAsset({
  rootDir: ROOT_DIR,
  id: 'coffee_station',
  title: 'Office Espresso Coffee Bar',
  accentHex: '#d82e34',
  accentBorderHex: '#fa6a58',
  voxW: 76,
  voxL: 52,
  voxH: 80,
  canvasW: 256,
  canvasH: 160,
  zMidRef: 37.0,
  pyBase: 86,
  palSpec: COFFEE_PAL,
  states: {
    idle: coffeeIdle,
    brewing: coffeeBrewing,
  },
  defaultState: 'brewing',
  minCluster: 6,
  shadowStyle: 'ground',
  sliceZs: [2, 18, 35, 44, 54, 62],
  sliceNames: ['PLINTH', 'DOORS', 'COUNTER', 'MUGS', 'ESPRESSO', 'RAIL'],
  buildViewer: 'viewer.html',
  previewPrefix: 'coffee_station',
});

console.log('\n----------------------------------------------------------------\n');

// 2. Potted Fenestrated Pixel Monstera (`monstera_plant`)
const monsteraIdle = [];
for (let f = 0; f < 8; f++) {
  monsteraIdle.push(buildMonsteraFrame({ frameIdx: f, totalFrames: 8 }));
}

buildPropAsset({
  rootDir: ROOT_DIR,
  id: 'monstera_plant',
  title: 'Potted Fenestrated Pixel Monstera',
  accentHex: '#36924e',
  accentBorderHex: '#66ba48',
  voxW: 64,
  voxL: 64,
  voxH: 92,
  canvasW: 256,
  canvasH: 160,
  zMidRef: 44.0,
  pyBase: 86,
  palSpec: MONSTERA_PAL,
  states: {
    idle: monsteraIdle,
  },
  defaultState: 'idle',
  minCluster: 6,
  shadowStyle: 'ground',
  sliceZs: [4, 23, 28, 46, 62, 76],
  sliceNames: ['BASE', 'SOIL', 'LIP', 'LOWLF', 'MIDLF', 'CROWN'],
  buildViewer: 'monstera-viewer.html',
  previewPrefix: 'monstera_plant',
});

console.log('\n=== Both coffee-monstera assets built successfully! ===');
