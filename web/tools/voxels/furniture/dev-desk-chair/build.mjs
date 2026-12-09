#!/usr/bin/env node
/**
 * Build the Developer Oak Desk + Duck-Friendly Swivel Chair furniture pack (`dev-desk-chair`).
 *
 * Synthesizes two modular 360-degree stacked-pixel voxel assets locked to the canonical
 * 84-vox duck office scale:
 *   1. `desk`  (96x60x56, 2 states: `standard`, `lead`)   -> desk_voxels.json + previews/viewer.html
 *   2. `chair` (48x48x48, 1 state: `idle`)                -> chair_voxels.json + previews/chair-viewer.html
 *
 * Front faces +Y (yaw = 0 looks from +Y toward -Y).
 * Key light: (-0.26, 0.56, 0.787), shared #151220 exterior ink.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clamp, smoothstep, dotLight } from '../../shared/voxel_core.mjs';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/furniture/dev-desk-chair');

// ============================================================================
// ASSET 1: DEVELOPER OAK DESK (`desk`)
// ============================================================================
const DESK_VOX_W = 96;
const DESK_VOX_L = 60;
const DESK_VOX_H = 56;
const DESK_CX = (DESK_VOX_W - 1) * 0.5; // 47.5
const DESK_CY = (DESK_VOX_L - 1) * 0.5; // 29.5

const DESK_PAL = createPropPalette({
  swatches: [
    // Warm sunlit honey-oak wood ramp (6)
    { key: 'OAK_HI',      rgba: [247, 213, 156, 255], crease: 'OAK_CORE' },
    { key: 'OAK_LIGHT',   rgba: [229, 178, 110, 255], crease: 'OAK_MID' },
    { key: 'OAK_CORE',    rgba: [207, 146, 78, 255],  crease: 'OAK_SHADE' },
    { key: 'OAK_MID',     rgba: [181, 117, 57, 255],  crease: 'OAK_DEEP' },
    { key: 'OAK_SHADE',   rgba: [143, 83, 40, 255],   crease: 'OAK_DEEP' },
    { key: 'OAK_DEEP',    rgba: [94, 50, 28, 255],    crease: 'OAK_DEEP' },

    // Dark indigo-slate steel frame, pedestal & modesty panel (4)
    { key: 'STEEL_HI',    rgba: [108, 118, 153, 255], crease: 'STEEL_MID' },
    { key: 'STEEL_MID',   rgba: [76, 83, 115, 255],   crease: 'STEEL_DARK' },
    { key: 'STEEL_DARK',  rgba: [51, 55, 82, 255],    crease: 'STEEL_DEEP' },
    { key: 'STEEL_DEEP',  rgba: [34, 35, 56, 255],    crease: 'STEEL_DEEP' },

    // Brushed metallic pull handles, hook & organizer rim (3)
    { key: 'METAL_HI',    rgba: [232, 238, 245, 255], crease: 'METAL_MID' },
    { key: 'METAL_MID',   rgba: [176, 188, 208, 255], crease: 'METAL_SHADE' },
    { key: 'METAL_SHADE', rgba: [123, 135, 160, 255], crease: 'STEEL_DARK' },

    // Cozy teal-sage ceramic coffee mug & pen accent (3)
    { key: 'CER_HI',      rgba: [140, 224, 214, 255], crease: 'CER_CORE' },
    { key: 'CER_CORE',    rgba: [70, 179, 170, 255],  crease: 'CER_SHADE' },
    { key: 'CER_SHADE',   rgba: [42, 123, 123, 255],  crease: 'STEEL_DEEP' },

    // Rich dark espresso coffee (1)
    { key: 'COFFEE',      rgba: [66, 36, 26, 255],    crease: 'INK' },

    // Crisp cream spec papers / PR diffs (3)
    { key: 'PAPER_HI',    rgba: [255, 253, 246, 255], crease: 'PAPER_MID' },
    { key: 'PAPER_MID',   rgba: [232, 227, 213, 255], crease: 'PAPER_SHADE' },
    { key: 'PAPER_SHADE', rgba: [190, 184, 172, 255], crease: 'STEEL_MID' },

    // Crimson-red rubber stamp, ink pad & marker (3)
    { key: 'RED_HI',      rgba: [255, 112, 102, 255], crease: 'RED_CORE' },
    { key: 'RED_CORE',    rgba: [224, 58, 58, 255],   crease: 'RED_SHADE' },
    { key: 'RED_SHADE',   rgba: [153, 31, 43, 255],   crease: 'STEEL_DEEP' },

    // Developer pencil gold & PR diff green accents (2)
    { key: 'GOLD_ACC',    rgba: [245, 196, 61, 255],  crease: 'OAK_MID' },
    { key: 'GREEN_DIFF',  rgba: [76, 194, 116, 255],  crease: 'CER_SHADE' },
  ],
});

function createVoxGrid(w, l, h) {
  const vox = new Uint8Array(w * l * h);
  const strideZ = w * l;
  function set(ix, iy, iz, col) {
    if (ix < 0 || ix >= w || iy < 0 || iy >= l || iz < 0 || iz >= h) return;
    vox[iz * strideZ + iy * w + ix] = col;
  }
  function get(ix, iy, iz) {
    if (ix < 0 || ix >= w || iy < 0 || iy >= l || iz < 0 || iz >= h) return 0;
    return vox[iz * strideZ + iy * w + ix];
  }
  return { vox, set, get };
}

function shadeRamp4(ndl, hi, mid, dark, deep) {
  if (ndl > 0.44) return hi;
  if (ndl > -0.05) return mid;
  if (ndl > -0.45) return dark;
  return deep;
}

function shadeRamp3(ndl, hi, core, shade) {
  if (ndl > 0.36) return hi;
  if (ndl > -0.22) return core;
  return shade;
}

/**
 * Helper to draw a solid axis-aligned box in local desk coordinates (x, y centered; z from floor).
 * Automatically computes outward face normals for key-light shading.
 */
function fillBox(grid, cx, cy, { x0, x1, y0, y1, z0, z1 }, shadeFn) {
  const ix0 = Math.max(0, Math.floor(x0 + cx));
  const ix1 = Math.min(DESK_VOX_W - 1, Math.ceil(x1 + cx));
  const iy0 = Math.max(0, Math.floor(y0 + cy));
  const iy1 = Math.min(DESK_VOX_L - 1, Math.ceil(y1 + cy));
  const iz0 = Math.max(0, Math.floor(z0));
  const iz1 = Math.min(DESK_VOX_H - 1, Math.ceil(z1));

  for (let iz = iz0; iz <= iz1; iz++) {
    if (iz < z0 - 1e-6 || iz > z1 + 1e-6) continue;
    for (let iy = iy0; iy <= iy1; iy++) {
      const y = iy - cy;
      if (y < y0 - 1e-6 || y > y1 + 1e-6) continue;
      for (let ix = ix0; ix <= ix1; ix++) {
        const x = ix - cx;
        if (x < x0 - 1e-6 || x > x1 + 1e-6) continue;

        let nx = 0, ny = 0, nz = 0;
        if (x <= x0 + 0.9) nx -= 1;
        if (x >= x1 - 0.9) nx += 1;
        if (y <= y0 + 0.9) ny -= 1;
        if (y >= y1 - 0.9) ny += 1;
        if (iz <= z0 + 0.5) nz -= 1;
        if (iz >= z1 - 0.5) nz += 1;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;
        const col = shadeFn(x, y, iz, nx, ny, nz);
        if (col !== 0) grid.set(ix, iy, iz, col);
      }
    }
  }
}

function synthesizeDesk(state = 'standard') {
  const grid = createVoxGrid(DESK_VOX_W, DESK_VOX_L, DESK_VOX_H);
  const I = DESK_PAL.idx;
  const cx = DESK_CX;
  const cy = DESK_CY;

  const shadeSteel = (nx, ny, nz, bias = 0) =>
    shadeRamp4(dotLight(nx, ny, nz) + bias, I.STEEL_HI, I.STEEL_MID, I.STEEL_DARK, I.STEEL_DEEP);

  const shadeMetal = (nx, ny, nz, bias = 0) =>
    shadeRamp3(dotLight(nx, ny, nz) + bias, I.METAL_HI, I.METAL_MID, I.METAL_SHADE);

  // --------------------------------------------------------------------------
  // 1. FOUR STURDY DARK INDIGO-SLATE STEEL LEGS (4x4 thick, z = 0..31)
  //    Symmetric X = ±39.5 (±38..±42), Y = ±19.5 (±18..±22)
  // --------------------------------------------------------------------------
  for (const sx of [-1, 1]) {
    const lx0 = sx < 0 ? -41.5 : 38.5;
    const lx1 = sx < 0 ? -38.5 : 41.5;
    for (const sy of [-1, 1]) {
      const ly0 = sy < 0 ? -21.5 : 18.5;
      const ly1 = sy < 0 ? -18.5 : 21.5;

      // Grounded dark foot glide pad (z = 0, slightly flared for floor stability)
      fillBox(grid, cx, cy, {
        x0: lx0 - 0.5, x1: lx1 + 0.5,
        y0: ly0 - 0.5, y1: ly1 + 0.5,
        z0: 0, z1: 0,
      }, (x, y, z, nx, ny, nz) => (dotLight(nx, ny, nz) > 0.25 ? I.STEEL_DARK : I.STEEL_DEEP));

      // Main 4x4 steel leg column (z = 1..31)
      fillBox(grid, cx, cy, {
        x0: lx0, x1: lx1,
        y0: ly0, y1: ly1,
        z0: 1, z1: 31,
      }, (x, y, z, nx, ny, nz) => {
        if (z === 1) return I.STEEL_DEEP;
        const ndl = dotLight(nx, ny, nz);
        const topShadow = z >= 30 ? -0.18 : 0; // subtle AO directly under oak slab
        return shadeSteel(nx, ny, nz, topShadow + (ndl > 0.28 ? 0.14 : 0));
      });
    }
  }

  // --------------------------------------------------------------------------
  // 2. HORIZONTAL STEEL SIDE STRETCHERS (z = 6..8) & REAR LOWER CROSSBAR (z = 7..9)
  //    All 3x3 vox thick -> zero pinholes at any yaw/pitch!
  // --------------------------------------------------------------------------
  for (const sx of [-1, 1]) {
    const lx0 = sx < 0 ? -41.0 : 39.0;
    const lx1 = sx < 0 ? -39.0 : 41.0;
    // Lower side stretcher connecting front & rear legs
    fillBox(grid, cx, cy, {
      x0: lx0, x1: lx1,
      y0: -19.5, y1: 19.5,
      z0: 6, z1: 8,
    }, (x, y, z, nx, ny, nz) => shadeSteel(nx, ny, nz, z === 8 ? 0.16 : -0.04));

    // Upper steel apron side rail directly supporting desktop (z = 29..31)
    fillBox(grid, cx, cy, {
      x0: sx < 0 ? -41.5 : 38.5, x1: sx < 0 ? -38.5 : 41.5,
      y0: -21.5, y1: 21.5,
      z0: 29, z1: 31,
    }, (x, y, z, nx, ny, nz) => shadeSteel(nx, ny, nz, -0.10));
  }

  // Rear lower crossbar connecting left & right rear legs (leaves front knee space 100% open!)
  fillBox(grid, cx, cy, {
    x0: -39.5, x1: 39.5,
    y0: -21.0, y1: -19.0,
    z0: 7, z1: 9,
  }, (x, y, z, nx, ny, nz) => shadeSteel(nx, ny, nz, z === 9 ? 0.12 : -0.08));

  // Recessed upper steel apron stiffener bar along front (z = 30..31)
  fillBox(grid, cx, cy, {
    x0: -39.5, x1: 39.5,
    y0: 17.5, y1: 19.5,
    z0: 30, z1: 31,
  }, (x, y, z, nx, ny, nz) => shadeSteel(nx, ny, nz, -0.18));

  // --------------------------------------------------------------------------
  // 3. REAR DARK STEEL MODESTY / CABLE TRAY PANEL (y ≈ -21, z = 16..31)
  //    Aligned flush at z = 16 with the bottom of the right drawer pedestal
  //    so the back view silhouette is crisp & architectural with zero hanging notch!
  // --------------------------------------------------------------------------
  fillBox(grid, cx, cy, {
    x0: -38.5, x1: 38.5,
    y0: -21.5, y1: -19.5,
    z0: 16, z1: 31,
  }, (x, y, z, nx, ny, nz) => {
    // Sleek horizontal cable-channel embossing ribs at z = 20, 24, 28
    const isRib = (z === 20 || z === 24 || z === 28) && Math.abs(x) < 34;
    if (y > -20.2 && isRib) return I.STEEL_HI;
    if (y < -20.8 && isRib) return I.STEEL_MID;
    if (z === 16) return I.STEEL_DEEP;
    return shadeSteel(nx, ny, nz, -0.10);
  });

  // Inner recessed cable management tray trough shelf (z = 17..20, y = -19.5..-15.0)
  fillBox(grid, cx, cy, {
    x0: -34.5, x1: 34.5,
    y0: -19.5, y1: -15.5,
    z0: 17, z1: 18,
  }, (x, y, z) => (z === 18 ? I.STEEL_DARK : I.STEEL_DEEP));
  fillBox(grid, cx, cy, {
    x0: -34.5, x1: 34.5,
    y0: -16.5, y1: -14.5,
    z0: 18, z1: 20,
  }, (x, y, z, nx, ny, nz) => shadeSteel(nx, ny, nz, z === 20 ? 0.14 : -0.05));

  // --------------------------------------------------------------------------
  // 4. RIGHT UNDER-DESK DRAWER PEDESTAL (x = +25.5..+40.5, z = 16..31)
  //    Leaves x = -38..+24 (62 vox wide!) completely clear for duck & swivel chair
  // --------------------------------------------------------------------------
  fillBox(grid, cx, cy, {
    x0: 25.5, x1: 40.5,
    y0: -18.5, y1: 19.5,
    z0: 16, z1: 31,
  }, (x, y, z, nx, ny, nz) => {
    // Crisp dark frame reveal around front drawers
    if (y >= 18.8 && (z === 16 || z === 24 || z === 31 || x <= 26.2 || x >= 39.8)) {
      return I.STEEL_DEEP;
    }
    return shadeSteel(nx, ny, nz, z >= 30 ? -0.15 : -0.02);
  });

  // Two protruding beveled drawer faces on the front (+Y) of the pedestal
  const drawerBands = [
    { z0: 25, z1: 30, pullZ0: 27, pullZ1: 28 }, // Upper utility drawer
    { z0: 17, z1: 23, pullZ0: 19, pullZ1: 20 }, // Lower gear drawer
  ];
  for (const dr of drawerBands) {
    // Slightly raised front panel (y = 19.5..20.5)
    fillBox(grid, cx, cy, {
      x0: 26.5, x1: 39.5,
      y0: 19.5, y1: 20.5,
      z0: dr.z0, z1: dr.z1,
    }, (x, y, z) => {
      if (z === dr.z1) return I.STEEL_HI;      // sunlit upper drawer bevel
      if (z === dr.z0) return I.STEEL_DARK;    // bottom shadow lip
      if (x <= 27.2) return I.STEEL_HI;        // sunlit left edge catchlight
      return I.STEEL_MID;
    });

    // Brushed metallic bar pull handle (y = 20.5..22.0)
    fillBox(grid, cx, cy, {
      x0: 30.0, x1: 36.0,
      y0: 20.5, y1: 22.0,
      z0: dr.pullZ0, z1: dr.pullZ1,
    }, (x, y, z, nx, ny, nz) => {
      if (y < 21.2 && x > 31.0 && x < 35.0) return I.STEEL_DEEP; // recessed finger gap behind bar
      if (z === dr.pullZ1) return I.METAL_HI;
      return shadeMetal(nx, ny, nz, 0.12);
    });
  }

  // Sleek dark-steel side headphone hook mounted neatly along the outer right pedestal rail
  // (x = +40.5..+42.8, y = +6..+10, z = 23..27 — stays strictly inside |x| <= 44.0, subtle & unified!)
  fillBox(grid, cx, cy, {
    x0: 40.5, x1: 42.6,
    y0: 6.5, y1: 9.5,
    z0: 23, z1: 27,
  }, (x, y, z, nx, ny, nz) => {
    // Sculpt clean upturned J-hook silhouette on outer edge
    if (x > 41.6 && z === 27) return 0;
    if (x > 41.6 && z === 26) return I.METAL_MID; // subtle brushed hook tip
    return shadeSteel(nx, ny, nz, 0.05);
  });

  // --------------------------------------------------------------------------
  // 5. BEVELED WARM-OAK WOODEN DESKTOP SLAB (z = 32..36, 88 x 50 vox)
  //    Top surface sits at z = 36; underside clear height z = 0..31!
  // --------------------------------------------------------------------------
  const halfW = 44.0;
  const halfD = 25.0;
  const cornerR = 2.8;

  for (let iz = 32; iz <= 36; iz++) {
    // Bottom bevel on iz = 32 insets by 1 voxel for sleek floating profile
    const slabW = iz === 32 ? halfW - 1.0 : halfW;
    const slabD = iz === 32 ? halfD - 1.0 : halfD;
    const cR = iz === 32 ? 2.2 : cornerR;

    for (let iy = 0; iy < DESK_VOX_L; iy++) {
      const y = iy - cy;
      if (Math.abs(y) > slabD) continue;
      for (let ix = 0; ix < DESK_VOX_W; ix++) {
        const x = ix - cx;
        if (Math.abs(x) > slabW) continue;

        // Softly rounded oak tabletop corners
        const dxC = Math.max(0, Math.abs(x) - (slabW - cR));
        const dyC = Math.max(0, Math.abs(y) - (slabD - cR));
        if (dxC * dxC + dyC * dyC > cR * cR) continue;

        const isTop = iz === 36;
        const isBot = iz === 32;

        if (isTop) {
          // Subtle recessed back-center cable grommet (x ∈ [-4, 4], y ∈ [-20.5, -17.5])
          const gx = x / 4.2;
          const gy = (y + 19.0) / 1.9;
          const gDist = gx * gx + gy * gy;
          if (gDist <= 1.0) {
            grid.set(ix, iy, iz, gDist <= 0.45 ? I.STEEL_DEEP : I.STEEL_DARK);
            continue;
          }

          // Sunlit edge bevel highlight along front (+Y) and left (-X) rim!
          const distFront = slabD - y;
          const distLeft = x + slabW;
          const distBack = y + slabD;
          const distRight = slabW - x;

          if (distFront <= 1.6 || distLeft <= 1.6) {
            grid.set(ix, iy, iz, I.OAK_HI);
            continue;
          }
          if (distBack <= 1.2 || distRight <= 1.2) {
            grid.set(ix, iy, iz, I.OAK_MID);
            continue;
          }

          // 5 horizontal butcher-block oak planks with calm, warm wood-plank grain
          const plankF = (y + 25.0) / 10.0;
          const plankIdx = clamp(Math.floor(plankF), 0, 4);
          const plankFrac = plankF - plankIdx;

          // Subtle 1-voxel recessed seam between planks
          const nearSeam = plankIdx > 0 && plankFrac < 0.08;
          if (nearSeam) {
            grid.set(ix, iy, iz, I.OAK_MID);
            continue;
          }

          // Calm organic wood-grain wave running horizontally along X
          const wave = Math.sin(y * 0.85 + plankIdx * 2.1 + Math.sin(x * 0.09 + plankIdx * 1.9) * 1.35);
          const fine = Math.cos(x * 0.06 + plankIdx * 3.1 + y * 0.35);
          const plankTone = (plankIdx % 2 === 0 ? 0.12 : -0.08) + (plankIdx === 3 ? 0.06 : 0);
          // Soft sunlight gradient across desktop from upper-front-left (-X, +Y)
          const sunGrad = (-x / 44.0) * 0.22 + (y / 25.0) * 0.22;
          const val = plankTone + sunGrad + wave * 0.19 + fine * 0.07;

          let col;
          if (val > 0.52) col = I.OAK_HI;
          else if (val > -0.04) col = I.OAK_LIGHT;
          else if (val > -0.38) col = I.OAK_CORE;
          else col = I.OAK_MID;

          grid.set(ix, iy, iz, col);
        } else {
          // Slab vertical edges & underside (iz = 32..35)
          let nx = 0, ny = 0, nz = isBot ? -0.55 : 0.0;
          if (Math.abs(x) >= slabW - 1.2) nx = Math.sign(x);
          if (Math.abs(y) >= slabD - 1.2) ny = Math.sign(y);
          if (dxC > 0 && dyC > 0) {
            nx = Math.sign(x) * dxC;
            ny = Math.sign(y) * dyC;
          }
          const len = Math.hypot(nx, ny, nz) || 1;
          nx /= len; ny /= len; nz /= len;
          const ndl = dotLight(nx, ny, nz);

          // Subtle horizontal wood-layer grain accent along side edge
          const edgeGrain = iz === 34 ? -0.08 : (iz === 35 ? 0.12 : -0.04);
          let col;
          if (isBot) {
            col = ndl > 0.0 ? I.OAK_SHADE : I.OAK_DEEP;
          } else if (ndl + edgeGrain > 0.34) {
            col = I.OAK_LIGHT;
          } else if (ndl + edgeGrain > 0.04) {
            col = I.OAK_CORE;
          } else if (ndl + edgeGrain > -0.26) {
            col = I.OAK_MID;
          } else if (ndl + edgeGrain > -0.52) {
            col = I.OAK_SHADE;
          } else {
            col = I.OAK_DEEP;
          }
          grid.set(ix, iy, iz, col);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 6. STANDARD DESKTOP PROPS — Far Back-Left Corner (x ≈ -36, y ≈ -15, z = 37..47)
  //    Cleanly separated silhouettes; leaves x = -25..+44 completely clear for CRT!
  // --------------------------------------------------------------------------

  // 6a. Cozy Teal-Sage Ceramic Coffee Mug at (-31.0, -13.0), z = 37..44
  const mugCx = -31.0, mugCy = -13.0;
  for (let iz = 37; iz <= 44; iz++) {
    for (let iy = 0; iy < DESK_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < DESK_VOX_W; ix++) {
        const x = ix - cx;
        const dx = x - mugCx;
        const dy = y - mugCy;
        const r = Math.hypot(dx, dy);
        if (r <= 3.35) {
          // Hollow top with recessed rich dark espresso coffee at z = 43
          if (iz === 44 && r < 2.15) continue;
          if (iz === 43 && r < 2.15) {
            grid.set(ix, iy, iz, I.COFFEE);
            continue;
          }
          const nx = dx / Math.max(0.5, r);
          const ny = dy / Math.max(0.5, r);
          const nz = iz === 44 ? 0.85 : (iz === 37 ? -0.25 : 0.12);
          const len = Math.hypot(nx, ny, nz) || 1;
          let col;
          if (iz === 44) {
            col = dotLight(nx / len, ny / len, nz / len) > 0.2 ? I.PAPER_HI : I.CER_HI;
          } else if (iz === 37) {
            col = I.CER_SHADE;
          } else {
            col = shadeRamp3(dotLight(nx / len, ny / len, nz / len), I.CER_HI, I.CER_CORE, I.CER_SHADE);
          }
          grid.set(ix, iy, iz, col);
        }
      }
    }
  }
  // Chunky mug loop handle on the +X side (clean silhouette against oak surface!)
  fillBox(grid, cx, cy, {
    x0: mugCx + 3.0, x1: mugCx + 5.2,
    y0: mugCy - 1.0, y1: mugCy + 1.0,
    z0: 38, z1: 43,
  }, (x, y, z, nx, ny, nz) => {
    if (x < mugCx + 4.4 && z >= 40 && z <= 41) return 0; // clear finger loop gap
    return shadeRamp3(dotLight(nx, ny, nz), I.CER_HI, I.CER_CORE, I.CER_SHADE);
  });

  // 6b. Chunky Pen Cup with Pencils tucked neatly further back-left at (-39.5, -19.0), z = 37..43
  const cupCx = -39.5, cupCy = -19.0;
  for (let iz = 37; iz <= 43; iz++) {
    for (let iy = 0; iy < DESK_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < DESK_VOX_W; ix++) {
        const x = ix - cx;
        const dx = x - cupCx;
        const dy = y - cupCy;
        const r = Math.hypot(dx, dy);
        if (r <= 2.85) {
          if (iz === 43 && r < 1.85) continue;
          const nx = dx / Math.max(0.5, r);
          const ny = dy / Math.max(0.5, r);
          const nz = iz === 43 ? 0.8 : 0.1;
          const len = Math.hypot(nx, ny, nz) || 1;
          const col = iz === 43
            ? shadeMetal(nx / len, ny / len, nz / len, 0.20)
            : shadeSteel(nx / len, ny / len, nz / len, 0.08);
          grid.set(ix, iy, iz, col);
        }
      }
    }
  }

  // Two cleanly spaced, sturdy developer pencils/markers rising out of the pen cup
  const drawSlantedPen = (baseX, baseY, slopeX, slopeY, zStart, zEnd, bodyCol, tipCol) => {
    for (let iz = zStart; iz <= zEnd; iz++) {
      const t = iz - zStart;
      const px = baseX + slopeX * t;
      const py = baseY + slopeY * t;
      const col = iz >= zEnd - 1 ? tipCol : bodyCol;
      for (let dy = -0.65; dy <= 0.65; dy += 0.65) {
        for (let dx = -0.65; dx <= 0.65; dx += 0.65) {
          grid.set(Math.round(px + dx + cx), Math.round(py + dy + cy), iz, col);
        }
      }
    }
  };
  // Golden wooden pencil with crimson eraser tip leaning slightly left
  drawSlantedPen(cupCx - 0.9, cupCy + 0.3, -0.22, 0.12, 42, 47, I.GOLD_ACC, I.RED_HI);
  // Crimson review marker leaning gently back-right
  drawSlantedPen(cupCx + 0.9, cupCy - 0.4, 0.22, -0.15, 42, 46, I.RED_CORE, I.RED_HI);

  // --------------------------------------------------------------------------
  // 7. LEAD STATE EXTRAS — Team-Lead / Final-Reviewer Desktop Props
  //    Cleanly spaced composition on right side (x = +21..+41, y = -15..+18):
  //      - Tidy stack of pixel spec papers / PR diffs at back-right
  //      - Open crimson ink pad at front-center-right
  //      - Cute chunky turned-wood red rubber stamp at front-right
  // --------------------------------------------------------------------------
  if (state === 'lead') {
    // 7a. Tidy Stack of 3 Slightly-Offset Pixel Spec Papers / PR Diffs (center +32.5, -6.5, z = 37..40)
    const drawSheet = (z, ox, oy, angleDeg, hw, hd, isTop) => {
      const rad = (angleDeg * Math.PI) / 180;
      const ca = Math.cos(rad), sa = Math.sin(rad);
      for (let iy = 0; iy < DESK_VOX_L; iy++) {
        const y = iy - cy;
        for (let ix = 0; ix < DESK_VOX_W; ix++) {
          const x = ix - cx;
          const rx = (x - ox) * ca + (y - oy) * sa;
          const ry = -(x - ox) * sa + (y - oy) * ca;
          if (Math.abs(rx) > hw || Math.abs(ry) > hd) continue;

          if (!isTop) {
            const onEdge = Math.abs(rx) > hw - 1.1 || Math.abs(ry) > hd - 1.1;
            const col = onEdge ? (z === 37 ? I.PAPER_SHADE : I.PAPER_MID) : I.PAPER_HI;
            grid.set(ix, iy, z, col);
            continue;
          }

          // Top page: crisp cream paper with readable pixel PR diff lines & red approval mark!
          let col = I.PAPER_HI;
          if (rx > hw - 1.0 || ry < -hd + 1.0) col = I.PAPER_MID;

          // Header title rule near top of page
          if (ry >= -6.8 && ry <= -5.6 && rx >= -5.0 && rx <= 3.5) {
            col = I.STEEL_MID;
          }
          // PR diff green (+) & red (-) code lines
          else if (ry >= -4.0 && ry <= -3.0 && rx >= -5.0 && rx <= 4.5) {
            col = rx <= -2.0 ? I.GREEN_DIFF : I.PAPER_SHADE;
          } else if (ry >= -2.0 && ry <= -1.0 && rx >= -5.0 && rx <= 3.0) {
            col = rx <= -2.0 ? I.GREEN_DIFF : I.PAPER_SHADE;
          } else if (ry >= 0.0 && ry <= 1.0 && rx >= -5.0 && rx <= 4.0) {
            col = rx <= -2.5 ? I.RED_HI : I.PAPER_SHADE;
          } else if (ry >= 2.0 && ry <= 3.0 && rx >= -5.0 && rx <= 0.8) {
            col = I.PAPER_SHADE;
          }

          // Crisp red stamped approval seal on bottom-right corner of the PR diff!
          if (rx >= 0.8 && rx <= 5.0 && ry >= 3.0 && ry <= 6.0) {
            const onBorder = rx <= 1.8 || rx >= 4.0 || ry <= 4.0 || ry >= 5.0;
            col = onBorder ? I.RED_CORE : I.RED_HI;
          }

          grid.set(ix, iy, z, col);
        }
      }
    };

    drawSheet(37, 32.2, -7.2, 6, 7.0, 8.5, false);
    drawSheet(38, 32.0, -7.0, -4, 7.0, 8.5, false);
    drawSheet(39, 32.4, -6.8, 1, 6.8, 8.3, false);
    drawSheet(40, 32.4, -6.8, 1, 6.8, 8.3, true);

    // 7b. Open Red Ink Pad (x = +21.5..+29.5, y = +10.5..+17.5, z = 37..39)
    //     Cleanly separated in front-left of the rubber stamp!
    fillBox(grid, cx, cy, {
      x0: 21.5, x1: 29.5,
      y0: 10.5, y1: 17.5,
      z0: 37, z1: 38,
    }, (x, y, z, nx, ny, nz) => shadeSteel(nx, ny, nz, 0.05));
    // Vibrant crimson ink pad cushion recessed neatly inside the tin case at z = 39
    fillBox(grid, cx, cy, {
      x0: 22.5, x1: 28.5,
      y0: 11.5, y1: 16.5,
      z0: 39, z1: 39,
    }, (x, y) => (x < 25.5 && y > 13.5 ? I.RED_HI : I.RED_CORE));

    // 7c. Cute Chunky Turned-Wood Rubber Stamp at (+36.5, +13.5), z = 37..46
    //     Rich walnut-toned wood base contrasts clearly against honey-oak desktop!
    const stCx = 36.5, stCy = 13.5;
    // Inked crimson rubber stamp sole (z = 37)
    fillBox(grid, cx, cy, {
      x0: stCx - 3.0, x1: stCx + 3.0,
      y0: stCy - 3.0, y1: stCy + 3.0,
      z0: 37, z1: 37,
    }, (x, y, z, nx, ny, nz) => (dotLight(nx, ny, nz) > 0.1 ? I.RED_CORE : I.RED_SHADE));

    // Rich dark walnut-oak beveled wooden stamp block (z = 38..40) — pops cleanly off desktop!
    fillBox(grid, cx, cy, {
      x0: stCx - 3.0, x1: stCx + 3.0,
      y0: stCy - 3.0, y1: stCy + 3.0,
      z0: 38, z1: 39,
    }, (x, y, z, nx, ny, nz) => {
      const ndl = dotLight(nx, ny, nz);
      return ndl > 0.35 ? I.OAK_MID : (ndl > -0.15 ? I.OAK_SHADE : I.OAK_DEEP);
    });
    fillBox(grid, cx, cy, {
      x0: stCx - 2.2, x1: stCx + 2.2,
      y0: stCy - 2.2, y1: stCy + 2.2,
      z0: 40, z1: 40,
    }, () => I.OAK_CORE);

    // Turned wooden waist peg (z = 41..42)
    for (let iz = 41; iz <= 42; iz++) {
      for (let iy = 0; iy < DESK_VOX_L; iy++) {
        const y = iy - cy;
        for (let ix = 0; ix < DESK_VOX_W; ix++) {
          const x = ix - cx;
          const dx = x - stCx, dy = y - stCy;
          const r = Math.hypot(dx, dy);
          if (r <= 1.55) {
            const ndl = dotLight(dx / Math.max(0.5, r), dy / Math.max(0.5, r), 0.1);
            grid.set(ix, iy, iz, ndl > 0.15 ? I.OAK_MID : I.OAK_DEEP);
          }
        }
      }
    }

    // Adorable glossy crimson-lacquered wooden ball knob handle (sphere centered at z = 44.3, r = 2.65)
    for (let iz = 42; iz <= 47; iz++) {
      for (let iy = 0; iy < DESK_VOX_L; iy++) {
        const y = iy - cy;
        for (let ix = 0; ix < DESK_VOX_W; ix++) {
          const x = ix - cx;
          const dx = x - stCx;
          const dy = y - stCy;
          const dz = iz - 44.3;
          const d = Math.hypot(dx, dy, dz);
          if (d <= 2.65) {
            const len = d || 1;
            const ndl = dotLight(dx / len, dy / len, dz / len);
            grid.set(ix, iy, iz, shadeRamp3(ndl, I.RED_HI, I.RED_CORE, I.RED_SHADE));
          }
        }
      }
    }
  }

  return grid.vox;
}

// ============================================================================
// ASSET 2: DUCK-FRIENDLY SWIVEL CHAIR (`chair`)
// ============================================================================
const CHAIR_VOX_W = 48;
const CHAIR_VOX_L = 48;
const CHAIR_VOX_H = 48;
const CHAIR_CX = (CHAIR_VOX_W - 1) * 0.5; // 23.5
const CHAIR_CY = (CHAIR_VOX_L - 1) * 0.5; // 23.5

const CHAIR_PAL = createPropPalette({
  swatches: [
    // Cozy Studio Denim-Teal upholstered cushion ramp (6)
    { key: 'FAB_STITCH',   rgba: [182, 230, 234, 255], crease: 'FAB_HI' },
    { key: 'FAB_HI',       rgba: [107, 192, 206, 255], crease: 'FAB_LIGHT' },
    { key: 'FAB_LIGHT',    rgba: [76, 157, 179, 255],  crease: 'FAB_CORE' },
    { key: 'FAB_CORE',     rgba: [56, 125, 150, 255],  crease: 'FAB_SHADE' },
    { key: 'FAB_SHADE',    rgba: [40, 92, 117, 255],   crease: 'FAB_DEEP' },
    { key: 'FAB_DEEP',     rgba: [27, 63, 87, 255],    crease: 'FAB_DEEP' },

    // Dark indigo-slate charcoal steel base, shell & footrest (4 — matches desk!)
    { key: 'STEEL_HI',     rgba: [108, 118, 153, 255], crease: 'STEEL_MID' },
    { key: 'STEEL_MID',    rgba: [76, 83, 115, 255],   crease: 'STEEL_DARK' },
    { key: 'STEEL_DARK',   rgba: [51, 55, 82, 255],    crease: 'STEEL_DEEP' },
    { key: 'STEEL_DEEP',   rgba: [34, 35, 56, 255],    crease: 'STEEL_DEEP' },

    // Brushed chrome hydraulic piston & footrest top highlight (3)
    { key: 'CHROME_HI',    rgba: [237, 243, 250, 255], crease: 'CHROME_MID' },
    { key: 'CHROME_MID',   rgba: [181, 194, 214, 255], crease: 'CHROME_SHADE' },
    { key: 'CHROME_SHADE', rgba: [123, 137, 163, 255], crease: 'STEEL_DARK' },

    // Chunky rubber caster wheel + warm studio leather/oak seam tab accent (2)
    { key: 'WHEEL_DARK',   rgba: [41, 41, 61, 255],    crease: 'INK' },
    { key: 'SEAM_WARM',    rgba: [230, 196, 140, 255], crease: 'FAB_SHADE' },
  ],
});

function synthesizeChair() {
  const grid = createVoxGrid(CHAIR_VOX_W, CHAIR_VOX_L, CHAIR_VOX_H);
  const I = CHAIR_PAL.idx;
  const cx = CHAIR_CX;
  const cy = CHAIR_CY;

  const shadeSteel = (nx, ny, nz, bias = 0) =>
    shadeRamp4(dotLight(nx, ny, nz) + bias, I.STEEL_HI, I.STEEL_MID, I.STEEL_DARK, I.STEEL_DEEP);

  const shadeChrome = (nx, ny, nz, bias = 0) =>
    shadeRamp3(dotLight(nx, ny, nz) + bias, I.CHROME_HI, I.CHROME_MID, I.CHROME_SHADE);

  const shadeFabric = (nx, ny, nz, bias = 0) => {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.68) return I.FAB_HI;
    if (ndl > 0.30) return I.FAB_LIGHT;
    if (ndl > -0.10) return I.FAB_CORE;
    if (ndl > -0.45) return I.FAB_SHADE;
    return I.FAB_DEEP;
  };

  // Symmetric 5-spoke star base angles (mirror-symmetric across X = 0!)
  // Spoke 0 points straight BACK (-Y); pairs (-18°, 198°) and (54°, 126°) are exact X mirrors!
  const spokeAngles = [-90, -18, 54, 126, 198].map((deg) => (deg * Math.PI) / 180);
  const spokeDirs = spokeAngles.map((a) => ({ ux: Math.cos(a), uy: Math.sin(a) }));

  // --------------------------------------------------------------------------
  // 1. 5-SPOKE DARK CHARCOAL CASTER BASE (z = 0..6) + CHUNKY CASTER WHEELS
  // --------------------------------------------------------------------------
  for (let iz = 0; iz <= 6; iz++) {
    for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
        const x = ix - cx;
        const r = Math.hypot(x, y);

        // Central cast-steel hub (z = 2..6, r <= 4.3)
        if (iz >= 2 && iz <= 6 && r <= 4.3) {
          const nx = x / Math.max(0.5, r), ny = y / Math.max(0.5, r);
          const nz = iz === 6 ? 0.85 : (iz === 2 ? -0.7 : 0.15);
          const len = Math.hypot(nx, ny, nz) || 1;
          grid.set(ix, iy, iz, shadeSteel(nx / len, ny / len, nz / len, 0.04));
          continue;
        }

        // 5 tapered radial arms (z = 3..5.6 sloping down toward tips, r = 3..15.2)
        for (const { ux, uy } of spokeDirs) {
          const along = x * ux + y * uy;
          const perp = Math.abs(-x * uy + y * ux);
          if (along >= 2.8 && along <= 15.2) {
            const t = clamp((along - 2.8) / 12.4, 0, 1);
            const halfW = 2.05 - 0.35 * t;
            const zLo = 3.2 - 0.5 * t;
            const zHi = 5.6 - 0.8 * t;
            if (perp <= halfW && iz >= Math.floor(zLo) && iz <= Math.round(zHi)) {
              const nz = iz >= zHi - 0.7 ? 0.85 : (iz <= zLo + 0.5 ? -0.6 : 0.15);
              const nx = ux * 0.4 + (x - along * ux) * 0.4;
              const ny = uy * 0.4 + (y - along * uy) * 0.4;
              const len = Math.hypot(nx, ny, nz) || 1;
              grid.set(ix, iy, iz, shadeSteel(nx / len, ny / len, nz / len, iz >= zHi - 0.6 ? 0.15 : -0.05));
            }
          }
        }
      }
    }
  }

  // 5 chunky caster wheels + swivel stems at each spoke tip (r = 14.3, z = 0..4)
  for (const { ux, uy } of spokeDirs) {
    const wx = 14.3 * ux;
    const wy = 14.3 * uy;
    for (let iz = 0; iz <= 4; iz++) {
      for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
        const y = iy - cy;
        for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
          const x = ix - cx;
          const dx = x - wx;
          const dy = y - wy;
          const dxy = Math.hypot(dx, dy);

          // Upper stem collar connecting wheel to spoke tip (z = 3..4)
          if (iz >= 3 && iz <= 4 && dxy <= 1.85) {
            const len = Math.hypot(dx, dy, 0.2) || 1;
            grid.set(ix, iy, iz, shadeSteel(dx / len, dy / len, 0.2 / len));
            continue;
          }

          // Chunky twin-roller caster wheel (z = 0..3, rounded sphere/barrel centered at z = 1.45)
          const dz = (iz - 1.45) / 1.65;
          const dr = dxy / 2.35;
          if (iz <= 3 && dr * dr + dz * dz <= 1.0) {
            const outerProj = dx * ux + dy * uy;
            if ((iz === 1 || iz === 2) && outerProj > 1.2 && Math.abs(-dx * uy + dy * ux) < 0.9) {
              grid.set(ix, iy, iz, I.CHROME_MID);
            } else {
              const len = Math.hypot(dx, dy, dz) || 1;
              const ndl = dotLight(dx / len, dy / len, dz / len);
              grid.set(ix, iy, iz, ndl > 0.3 ? I.STEEL_DARK : I.WHEEL_DARK);
            }
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 2. CENTRAL STEEL HYDRAULIC PISTON (z = 5..15)
  // --------------------------------------------------------------------------
  for (let iz = 5; iz <= 15; iz++) {
    for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
        const x = ix - cx;
        const r = Math.hypot(x, y);

        // Lower dark steel cylinder sleeve (z = 5..10, r <= 2.75)
        if (iz <= 10 && r <= 2.75) {
          const nx = x / Math.max(0.5, r), ny = y / Math.max(0.5, r);
          const nz = iz === 10 ? 0.7 : 0.05;
          const len = Math.hypot(nx, ny, nz) || 1;
          grid.set(ix, iy, iz, shadeSteel(nx / len, ny / len, nz / len, 0.1));
        }
        // Upper gleaming brushed chrome hydraulic shaft (z = 11..14, r <= 2.05)
        else if (iz >= 11 && iz <= 14 && r <= 2.05) {
          const nx = x / Math.max(0.5, r), ny = y / Math.max(0.5, r);
          const len = Math.hypot(nx, ny, 0.1) || 1;
          grid.set(ix, iy, iz, shadeChrome(nx / len, ny / len, 0.1 / len, 0.22));
        }

        // Compact under-seat swivel tilt housing box (z = 14..15, |x| <= 4.8, |y| <= 4.8)
        if (iz >= 14 && iz <= 15 && Math.abs(x) <= 4.8 && Math.abs(y) <= 4.8) {
          const nx = Math.abs(x) > 3.8 ? Math.sign(x) : 0;
          const ny = Math.abs(y) > 3.8 ? Math.sign(y) : 0;
          const nz = iz === 14 ? -0.7 : 0.1;
          const len = Math.hypot(nx, ny, nz) || 1;
          grid.set(ix, iy, iz, shadeSteel(nx / len, ny / len, nz / len, -0.18));
        }
      }
    }
  }

  // Cute height-adjustment lever paddle attached seamlessly to the under-seat tilt box (z = 14)
  for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
    const y = iy - cy;
    if (Math.abs(y) > 1.2) continue;
    for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
      const x = ix - cx;
      if (x >= 4.0 && x <= 10.6) {
        if (x < 8.4 && Math.abs(y) > 0.85) continue;
        grid.set(ix, iy, 14, I.STEEL_DARK);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 3. CIRCULAR DARK STEEL FOOTREST RING (z = 7..9, radius 11) + 5 SPOKES
  //    Sized right for tiny webbed duck feet!
  // --------------------------------------------------------------------------
  for (let iz = 7; iz <= 9; iz++) {
    for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
        const x = ix - cx;
        const r = Math.hypot(x, y);

        // Main circular footrest ring (R = 11.0, thickness r ∈ [9.6, 12.4], z = 7..9)
        const dr = r - 11.0;
        const dz = iz - 8.0;
        if ((dr / 1.42) ** 2 + (dz / 1.32) ** 2 <= 1.0) {
          const nx = (x / Math.max(0.5, r)) * (dr / 1.42);
          const ny = (y / Math.max(0.5, r)) * (dr / 1.42);
          const nz = dz / 1.32;
          const len = Math.hypot(nx, ny, nz) || 1;
          const ndl = dotLight(nx / len, ny / len, nz / len);
          // Crisp brushed-steel sheen on top of the footrest ring (z = 9)!
          if (iz === 9 && ndl > 0.36) {
            grid.set(ix, iy, iz, I.CHROME_MID);
          } else {
            grid.set(ix, iy, iz, shadeSteel(nx / len, ny / len, nz / len, iz === 9 ? 0.22 : -0.05));
          }
          continue;
        }

        // 5 horizontal support struts welding footrest ring to central hydraulic post (z = 7..8)
        if (iz >= 7 && iz <= 8 && r >= 2.2 && r <= 10.6) {
          for (const { ux, uy } of spokeDirs) {
            const along = x * ux + y * uy;
            const perp = Math.abs(-x * uy + y * ux);
            if (along >= 2.0 && along <= 10.6 && perp <= 1.15) {
              grid.set(ix, iy, iz, iz === 8 ? I.STEEL_MID : I.STEEL_DARK);
            }
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 4. TWIN FLUSH CURVED STEEL BACKREST STRUTS (x ≈ ±9.2, z = 14..23)
  //    Aligned flush into the curved backrest spine ySpine(±9.2) = -11.9
  //    so they blend seamlessly into the rear shell with zero protruding bumps,
  //    while leaving the central tail-notch arch (|x| < 6.5) 100% OPEN!
  // --------------------------------------------------------------------------
  const backHalfW = 13.6;
  const backSpineY = (x) => -13.6 + 3.6 * Math.pow(Math.abs(x) / backHalfW, 2.0);

  for (const side of [-1, 1]) {
    const anchorX = side * 9.2;
    const anchorY = backSpineY(anchorX) - 0.8; // sits flush inside rear backrest shell!

    for (let s = 0; s <= 36; s++) {
      const t = s / 36;
      let px, py, pz;
      if (t < 0.48) {
        const u = t / 0.48;
        px = side * (5.2 + 4.0 * u);
        py = -4.5 + (anchorY - (-4.5)) * u;
        pz = 14.5 + 1.0 * u;
      } else {
        const u = (t - 0.48) / 0.52;
        px = anchorX;
        py = anchorY - 0.45 * Math.sin(u * Math.PI);
        pz = 15.5 + 7.5 * u;
      }

      const rad = 1.55;
      for (let dz = -2; dz <= 2; dz++) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const d = Math.hypot(dx, dy, dz);
            if (d > rad) continue;
            const wx = Math.round(px + dx + cx);
            const wy = Math.round(py + dy + cy);
            const wz = Math.round(pz + dz);
            const len = d || 1;
            const col = shadeSteel(dx / len, dy / len, dz / len, 0.06);
            grid.set(wx, wy, wz, col);
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 5. PLUMP CUSHIONED ROUNDED SEAT PAD (z = 15..20, rx = 14, ry = 13)
  //    Cozy studio denim-teal fabric with smooth sunlit dome & crisp piped seam!
  // --------------------------------------------------------------------------
  const seatRx = 14.0;
  const seatRy = 13.0;
  for (let iz = 15; iz <= 20; iz++) {
    for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
        const x = ix - cx;
        // Soft squircle / rounded ergonomic seat planform
        const ux = Math.abs(x) / seatRx;
        const uy = Math.abs(y) / seatRy;
        const planU = Math.pow(ux, 2.5) + Math.pow(uy, 2.5);
        if (planU > 1.0) continue;

        // Molded dark steel under-seat pan shell at z = 15 (inset slightly)
        if (iz === 15) {
          if (planU <= 0.86) {
            const nx = x / seatRx, ny = y / seatRy, nz = -0.6;
            const len = Math.hypot(nx, ny, nz) || 1;
            grid.set(ix, iy, iz, shadeSteel(nx / len, ny / len, nz / len, -0.15));
          }
          continue;
        }

        // Plump cushion vertical rounding: bevel bottom (z=16) and crown top (z=20)
        const maxU = iz === 16 ? 0.90 : (iz === 20 ? 0.84 : 1.0);
        if (planU > maxU) continue;

        const rRadial = Math.sqrt(planU);
        let nx = (x / seatRx) * Math.pow(ux, 0.5);
        let ny = (y / seatRy) * Math.pow(uy, 0.5);
        let nz;
        if (iz === 20) {
          // Plush curved crown dome with smooth sunlit highlight across front-left!
          const crownSlope = rRadial * 0.65;
          nx *= crownSlope;
          ny *= crownSlope;
          nz = 1.0;
        } else if (iz === 19) {
          nz = 0.42;
        } else if (iz === 16) {
          nz = -0.55;
        } else {
          nz = 0.05;
        }
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;

        // Clean continuous stitched piping highlight seam encircling upper cushion shoulder (z = 19)!
        const isPiping = iz === 19 && planU >= 0.78;
        if (isPiping) {
          const ndl = dotLight(nx, ny, nz);
          if (ndl > 0.16) {
            grid.set(ix, iy, iz, I.FAB_STITCH);
          } else if (ndl > -0.18) {
            grid.set(ix, iy, iz, I.FAB_HI);
          } else {
            grid.set(ix, iy, iz, I.FAB_LIGHT);
          }
          continue;
        }

        // Tiny warm studio woven label accent on right-front cushion edge (ties directly to oak desk!)
        if (iz === 18 && x >= 11.4 && x <= 13.8 && y >= 4.2 && y <= 6.6 && planU > 0.76) {
          grid.set(ix, iy, iz, I.SEAM_WARM);
          continue;
        }

        // Rich tonal gradient across top seat cushion so it reads soft, plump & 3D (not flat!)
        const topGrad = iz === 20
          ? (-x / seatRx) * 0.14 + (y / seatRy) * 0.16 - 0.16 * Math.max(0, 1 - rRadial / 0.62)
          : 0.0;
        grid.set(ix, iy, iz, shadeFabric(nx, ny, nz, topGrad));
      }
    }
  }

  // --------------------------------------------------------------------------
  // 6. CUTE LOW NOTCHED / U-ARCHED LUMBAR BACKREST (y ≈ -12..-15, z = 20..35)
  //    Features a crisp lower-center inverted-U tail arch (z = 20..26) so a duck's
  //    upturned yellow tail pokes adorably through/above without clipping!
  // --------------------------------------------------------------------------
  for (let iz = 20; iz <= 36; iz++) {
    for (let iy = 0; iy < CHAIR_VOX_L; iy++) {
      const y = iy - cy;
      for (let ix = 0; ix < CHAIR_VOX_W; ix++) {
        const x = ix - cx;
        const ax = Math.abs(x);
        if (ax > backHalfW) continue;

        // Horizontal C-curve wrapping cozily around duck's lower back & hips
        const ySpine = backSpineY(x);

        // Signature inverted-U central tail notch (z = 20..26 completely open across center!)
        const archFrac = Math.max(0, 1 - (ax / 6.6) ** 2);
        const tailArchLift = 6.5 * Math.pow(archFrac, 0.72); // at x=0 -> +6.5 -> zBot = 26.9!
        const outerCornerLift = 3.2 * smoothstep(10.0, backHalfW, ax);
        const zBot = 20.4 + tailArchLift + outerCornerLift;

        // Smooth, rounded single-arc lumbar top crown peaking cleanly at z = 35
        const zTop = 35.1 - 3.6 * Math.pow(ax / backHalfW, 2.2) - 2.6 * smoothstep(10.2, backHalfW, ax);

        if (iz < zBot || iz > zTop) continue;

        // Distance from 2D silhouette boundary for plump pillow edge rounding!
        const dBot = iz - zBot;
        const dTop = zTop - iz;
        const dSide = backHalfW - ax;
        const edgeDist = Math.min(dBot, dTop, dSide);

        // Uniform, smooth cushion rounding so rear shell & front cushion meet with zero steps!
        const roundFactor = clamp(smoothstep(0.0, 2.0, edgeDist), 0.42, 1.0);
        const frontThick = 2.25 * roundFactor;  // plush front denim-teal pad (+Y)
        const rearThick = 2.10 * roundFactor;   // sleek molded dark steel rear shell (-Y)

        const dy = y - ySpine;
        if (dy < -rearThick || dy > frontThick) continue;

        // Tangent & outward normal along curved C-spine
        // ySpine(x) = -13.6 + 3.6 * (x / 13.6)^2 -> dy/dx = 7.2 * x / 13.6^2
        const slope = (7.2 * x) / (backHalfW * backHalfW);
        let nx = -slope;
        let ny = 1.0;
        const tLen = Math.hypot(nx, ny);
        nx /= tLen; ny /= tLen;

        // Rear molded protective shell hugs cleanly behind the fabric cushion (and stops 1 vox below
        // top crown so the cushion wraps over smoothly in BACK & TOP views with zero jagged ears!)
        const isRearShell = dy < -0.45 && dTop > 0.85;
        if (isRearShell) {
          let rnx = -nx, rny = -ny, rnz = 0;
          if (dTop < 2.2) rnz = 0.55;
          else if (dBot < 1.5) rnz = -0.65;
          if (dSide < 1.8) rnx += Math.sign(x) * 0.7;
          const rLen = Math.hypot(rnx, rny, rnz) || 1;
          const ridgeBias = (iz >= 30 && iz <= 31 && ax < 8.5) ? 0.14 : -0.06;
          grid.set(ix, iy, iz, shadeSteel(rnx / rLen, rny / rLen, rnz / rLen, ridgeBias));
        } else {
          // Front plush denim-teal lumbar cushion + smooth wrap-over top crown
          let fnx = nx, fny = ny, fnz = 0;
          if (dTop < 1.8) fnz = 0.85 * (1 - dTop / 1.8);
          else if (dBot < 1.8) fnz = -0.72 * (1 - dBot / 1.8);
          if (dSide < 2.2) fnx += Math.sign(x) * 0.75 * (1 - dSide / 2.2);
          const fLen = Math.hypot(fnx, fny, fnz) || 1;
          fnx /= fLen; fny /= fLen; fnz /= fLen;

          // Crisp stitched piping highlight trim tracing top crown AND the cute U-arch tail notch!
          const onArchTrim = dBot <= 1.25 && ax <= 7.0 && dy >= -0.1;
          const onTopTrim = dTop <= 1.05 && dy >= -0.35;
          if (onArchTrim || onTopTrim) {
            const ndl = dotLight(fnx, fny, fnz);
            grid.set(ix, iy, iz, ndl > 0.10 ? I.FAB_STITCH : I.FAB_HI);
          } else {
            // Soft tufted horizontal lumbar crease across center bridge (z = 31)
            const tuftBias = (iz === 31 && ax < 6.0 && dy > 0.8) ? -0.18 : 0.02;
            grid.set(ix, iy, iz, shadeFabric(fnx, fny, fnz, tuftBias));
          }
        }
      }
    }
  }

  return grid.vox;
}

// ============================================================================
// BUILD & VERIFY BOTH MODULAR ASSETS
// ============================================================================
function main() {
  console.log('=== Building Furniture Pack: dev-desk-chair ===\n');

  // 1. Developer Oak Desk
  const deskStandard = synthesizeDesk('standard');
  const deskLead = synthesizeDesk('lead');

  buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'desk',
    title: 'Developer Oak Desk',
    accentHex: '#cf924e',
    accentBorderHex: '#f7d59c',
    voxW: DESK_VOX_W,
    voxL: DESK_VOX_L,
    voxH: DESK_VOX_H,
    canvasW: 256,
    canvasH: 160,
    zMidRef: 23.0,
    pyBase: 86,
    palSpec: DESK_PAL,
    states: {
      standard: [deskStandard],
      lead: [deskLead],
    },
    defaultState: 'standard',
    minCluster: 6,
    shadowStyle: 'ground',
    sliceZs: [7, 20, 30, 36, 40],
    sliceNames: ['Z07 STRTCH', 'Z20 PEDSTL', 'Z30 APRON', 'Z36 OAKTOP', 'Z40 PROPS'],
    pitches: [14, 26, 58],
    checkSymmetry: true,
    buildViewer: 'viewer.html',
  });

  console.log('\n------------------------------------------------------------\n');

  // 2. Duck-Friendly Swivel Chair
  const chairIdle = synthesizeChair();

  buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'chair',
    title: 'Duck-Friendly Swivel Chair',
    accentHex: '#387d96',
    accentBorderHex: '#6bc0ce',
    voxW: CHAIR_VOX_W,
    voxL: CHAIR_VOX_L,
    voxH: CHAIR_VOX_H,
    canvasW: 256,
    canvasH: 144,
    zMidRef: 18.0,
    pyBase: 79,
    palSpec: CHAIR_PAL,
    states: {
      idle: [chairIdle],
    },
    defaultState: 'idle',
    minCluster: 6,
    shadowStyle: 'ground',
    sliceZs: [2, 8, 13, 18, 23, 31],
    sliceNames: ['Z02 CASTERS', 'Z08 FOOTRNG', 'Z13 PISTON', 'Z18 SEATPAD', 'Z23 TAILGAP', 'Z31 LUMBAR'],
    pitches: [14, 26, 58],
    checkSymmetry: true,
    buildViewer: 'chair-viewer.html',
  });
}

main();
