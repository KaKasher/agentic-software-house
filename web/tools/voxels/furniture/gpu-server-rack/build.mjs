#!/usr/bin/env node
/**
 * Build script for the Local llama.cpp GPU Server Rack (`gpu_server_rack`)
 * 360-degree stacked-pixel isometric hardware tower prop.
 *
 * Canonical scale locked to 84-vox duck & 48x48 tile grid:
 * - Volume: 56 x 56 x 112 (tower ~46 x 44 x 106 vox on 4 chunky rubber feet)
 * - Front rack face faces +Y (yaw = 0 & Iso SE 35° showcase front GPU blades & LEDs)
 * - 4 animated states x 4 frames each (16 frames): idle, workers_active, inkling_review, error
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dotLight, clamp } from '../../shared/voxel_core.mjs';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/furniture/gpu-server-rack');

const VOX_W = 56;
const VOX_L = 56;
const VOX_H = 112;
const STRIDE_Z = VOX_W * VOX_L;

// Strictly <= 28 colors (1 INK + 11 solid swatches + 16 outline-free FX swatches = 28)
const palSpec = createPropPalette({
  swatches: [
    // Gunmetal / charcoal-indigo steel enclosure ramp
    { key: 'STEEL_HI',     rgba: [104, 116, 144, 255], crease: 'STEEL_MID' },   // #687490
    { key: 'STEEL_MID',    rgba: [70, 78, 104, 255],   crease: 'STEEL_DARK' },  // #464E68
    { key: 'STEEL_DARK',   rgba: [46, 52, 74, 255],    crease: 'STEEL_DEEP' },  // #2E344A
    { key: 'STEEL_DEEP',   rgba: [29, 32, 50, 255],    crease: 'STEEL_DEEP' },  // #1D2032
    // Brushed aluminum rack ears, handles, screws & rear fan grilles
    { key: 'ALUM_HI',      rgba: [220, 228, 242, 255], crease: 'ALUM_MID' },    // #DCE4F2
    { key: 'ALUM_MID',     rgba: [158, 172, 196, 255], crease: 'STEEL_HI' },    // #9EACC4
    // Blade faceplates, recessed vent/LCD cavities, rubber feet/cable, copper ports & Inkling trim
    { key: 'BLADE_MID',    rgba: [57, 64, 88, 255],    crease: 'STEEL_DEEP' },  // #394058
    { key: 'VENT_DARK',    rgba: [22, 25, 40, 255],    crease: 'INK' },         // #161928
    { key: 'RUBBER_MID',   rgba: [58, 54, 72, 255],    crease: 'STEEL_DEEP' },  // #3A3648
    { key: 'COPPER_HI',    rgba: [216, 148, 76, 255],  crease: 'STEEL_DEEP' },  // #D8944C
    { key: 'INKLING_TRIM', rgba: [94, 84, 142, 255],   crease: 'STEEL_DARK' },  // #5E548E
  ],
  fxSwatches: [
    // Idle standby teal/blue & Workers Active vivid cyan/emerald
    { key: 'FX_CYAN_HI',    rgba: [184, 252, 255, 255] }, // #B8FCFF
    { key: 'FX_CYAN',       rgba: [44, 232, 245, 255] },  // #2CE8F5
    { key: 'FX_TEAL_DIM',   rgba: [29, 116, 140, 255] },  // #1D748C
    { key: 'FX_BLUE_DIM',   rgba: [40, 74, 122, 255] },   // #284A7A
    { key: 'FX_GREEN_HI',   rgba: [166, 255, 184, 255] }, // #A6FFB8
    { key: 'FX_GREEN',      rgba: [46, 232, 120, 255] },  // #2EE878
    { key: 'FX_GREEN_DIM',  rgba: [29, 120, 74, 255] },   // #1D784A
    // Inkling Review warm violet & amber-gold + UPS amber indicator
    { key: 'FX_VIOLET_HI',  rgba: [232, 186, 255, 255] }, // #E8BAFF
    { key: 'FX_VIOLET',     rgba: [168, 92, 249, 255] },  // #A85CF9
    { key: 'FX_VIOLET_DIM', rgba: [91, 50, 138, 255] },   // #5B328A
    { key: 'FX_AMBER_HI',   rgba: [255, 232, 150, 255] }, // #FFE896
    { key: 'FX_AMBER',      rgba: [255, 170, 40, 255] },  // #FFAA28
    { key: 'FX_AMBER_DIM',  rgba: [158, 92, 30, 255] },   // #9E5C1E
    // Error urgent flashing crimson (high-visibility luminance across strobe beats)
    { key: 'FX_RED_HI',     rgba: [255, 178, 178, 255] }, // #FFB2B2
    { key: 'FX_RED',        rgba: [255, 58, 74, 255] },   // #FF3A4A
    { key: 'FX_RED_DIM',    rgba: [176, 38, 58, 255] },   // #B0263A
  ],
});

const C = palSpec.idx;

// --- Voxel drawing helpers ---
function setVox(vox, x, y, z, val) {
  if (x < 0 || x >= VOX_W || y < 0 || y >= VOX_L || z < 0 || z >= VOX_H) return;
  vox[z * STRIDE_Z + y * VOX_W + x] = val;
}

function shadeSteel(nx, ny, nz) {
  const ndl = dotLight(nx, ny, nz);
  if (ndl > 0.52) return C.STEEL_HI;
  if (ndl > 0.08) return C.STEEL_MID;
  if (ndl > -0.42) return C.STEEL_DARK;
  return C.STEEL_DEEP;
}

function fillBox(vox, x0, x1, y0, y1, z0, z1, colOrFn) {
  const isFn = typeof colOrFn === 'function';
  for (let z = z0; z <= z1; z++) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        setVox(vox, x, y, z, isFn ? colOrFn(x, y, z) : colOrFn);
      }
    }
  }
}

function clearBox(vox, x0, x1, y0, y1, z0, z1) {
  fillBox(vox, x0, x1, y0, y1, z0, z1, 0);
}

// Cabinet outer geometry constants (46 x 44 x 106 vox, symmetric around cx = 27.5, cy = 27.5)
const X0 = 5;
const X1 = 50;
const Y0 = 6;   // Rear face (-Y)
const Y1 = 49;  // Front face (+Y)
const BAY_X0 = 10;
const BAY_X1 = 45;
const FACE_Y = 48; // Front module faceplate plane (1 vox inside outer corner pillars)

// 4 Worker blade Z ranges (each 10 vox tall, separated by 1-vox recessed shadow grooves)
const WORKER_BLADES = [
  { z0: 24, z1: 33 }, // Nanbeige Worker 1
  { z0: 35, z1: 44 }, // Nanbeige Worker 2
  { z0: 46, z1: 55 }, // Nanbeige Worker 3
  { z0: 57, z1: 66 }, // Nanbeige Worker 4
];

/**
 * Build the static structural hardware chassis (feet, chamfered enclosure, side louvers,
 * rear dual exhaust fan grilles, bundled rear power cable, front module frames & roof vents).
 */
function buildStaticChassis() {
  const vox = new Uint8Array(VOX_W * VOX_L * VOX_H);

  // 1. Four chunky rubber leveling feet (z = 0..4)
  const footSpecs = [
    { fx0: 7, fx1: 14, fy0: 40, fy1: 47 },  // Front-Left
    { fx0: 41, fx1: 48, fy0: 40, fy1: 47 }, // Front-Right
    { fx0: 7, fx1: 14, fy0: 8, fy1: 15 },   // Back-Left
    { fx0: 41, fx1: 48, fy0: 8, fy1: 15 },  // Back-Right
  ];
  for (const f of footSpecs) {
    // Chunky octagonal rubber pad (z = 0..2)
    for (let z = 0; z <= 2; z++) {
      for (let y = f.fy0; y <= f.fy1; y++) {
        for (let x = f.fx0; x <= f.fx1; x++) {
          const isCorner = (x === f.fx0 || x === f.fx1) && (y === f.fy0 || y === f.fy1);
          if (isCorner) continue;
          const nx = x === f.fx0 ? -1 : x === f.fx1 ? 1 : 0;
          const ny = y === f.fy0 ? -1 : y === f.fy1 ? 1 : 0;
          const nz = z === 2 ? 0.6 : 0;
          const ndl = dotLight(nx, ny, nz);
          setVox(vox, x, y, z, ndl > 0.1 ? C.RUBBER_MID : C.STEEL_DEEP);
        }
      }
    }
    // Narrower steel leveling stem collar (z = 3..4)
    for (let z = 3; z <= 4; z++) {
      for (let y = f.fy0 + 1; y <= f.fy1 - 1; y++) {
        for (let x = f.fx0 + 1; x <= f.fx1 - 1; x++) {
          const isLit = (y === f.fy1 - 1) || (x === f.fx0 + 1);
          setVox(vox, x, y, z, isLit ? C.ALUM_MID : C.STEEL_DARK);
        }
      }
    }
  }

  // 2. Bottom chamfered sub-plinth (z = 4)
  fillBox(vox, X0 + 1, X1 - 1, Y0 + 1, Y1 - 1, 4, 4, (x, y) => {
    const nx = x === X0 + 1 ? -1 : x === X1 - 1 ? 1 : 0;
    const ny = y === Y0 + 1 ? -1 : y === Y1 - 1 ? 1 : 0;
    return shadeSteel(nx, ny, -0.5);
  });

  // 3. Main gunmetal/charcoal-indigo steel outer enclosure (z = 5..101)
  for (let z = 5; z <= 101; z++) {
    for (let y = Y0; y <= Y1; y++) {
      for (let x = X0; x <= X1; x++) {
        // 1-vox 45-degree chamfer on all 4 vertical outer corners
        if ((x === X0 || x === X1) && (y === Y0 || y === Y1)) continue;

        let nx = 0, ny = 0, nz = 0;
        if (x === X0) nx = -1;
        else if (x === X1) nx = 1;
        if (y === Y0) ny = -1;
        else if (y === Y1) ny = 1;
        // Corner chamfer bevels catch directional light nicely
        if (x === X0 + 1 && y === Y1) { nx = -0.7; ny = 0.7; }
        else if (x === X1 - 1 && y === Y1) { nx = 0.7; ny = 0.7; }
        else if (x === X0 && y === Y1 - 1) { nx = -0.7; ny = 0.7; }
        else if (x === X1 && y === Y1 - 1) { nx = 0.7; ny = 0.7; }
        if (z === 101) nz = 1;
        else if (z === 5 && (x === X0 || x === X1 || y === Y0 || y === Y1)) nz = -0.4;

        let col = shadeSteel(nx, ny, nz);
        // Subtle sunlit highlight rim along top perimeter of cabinet cap
        if (z === 101 && (y === Y1 || x === X0)) col = C.STEEL_HI;
        if (z === 101 && y === Y1 && x <= X0 + 2) col = C.ALUM_MID;
        setVox(vox, x, y, z, col);
      }
    }
  }

  // 4. Chamfered Rack Roof & Roof Exhaust Vents (z = 102..105)
  // Lower stepped chamfer cap (z = 102..103)
  for (let z = 102; z <= 103; z++) {
    const rx0 = X0 + 1, rx1 = X1 - 1, ry0 = Y0 + 1, ry1 = Y1 - 1;
    for (let y = ry0; y <= ry1; y++) {
      for (let x = rx0; x <= rx1; x++) {
        if ((x === rx0 || x === rx1) && (y === ry0 || y === ry1)) continue;
        let nx = x === rx0 ? -0.7 : x === rx1 ? 0.7 : 0;
        let ny = y === ry0 ? -0.7 : y === ry1 ? 0.7 : 0;
        let nz = z === 103 ? 1.0 : 0.3;
        setVox(vox, x, y, z, shadeSteel(nx, ny, nz));
      }
    }
  }
  // Raised central roof exhaust plenum with subtle recessed vent slats (z = 104..105)
  const px0 = 10, px1 = 45, py0 = 11, py1 = 44;
  for (let z = 104; z <= 105; z++) {
    for (let y = py0; y <= py1; y++) {
      for (let x = px0; x <= px1; x++) {
        if ((x === px0 || x === px1) && (y === py0 || y === py1)) continue;
        if (z === 105 && x >= 13 && x <= 42 && y >= 15 && y <= 40) {
          // Subtle recessed horizontal vent louvers (1-vox recessed groove, 3-vox steel slat)
          const modY = (y - 15) % 4;
          const isSpine = x === 27 || x === 28;
          if (modY === 0 && !isSpine) {
            setVox(vox, x, y, 104, C.STEEL_DARK);
            continue;
          }
          setVox(vox, x, y, z, modY === 1 && !isSpine ? C.STEEL_MID : C.STEEL_HI);
        } else {
          let nx = x === px0 ? -0.6 : x === px1 ? 0.6 : 0;
          let ny = y === py0 ? -0.6 : y === py1 ? 0.6 : 0;
          let nz = z === 105 ? 1.0 : 0.4;
          setVox(vox, x, y, z, shadeSteel(nx, ny, nz));
        }
      }
    }
  }

  // 5. Vented Side Panels (-X at x = 5 and +X at x = 50, symmetric!)
  for (const side of [-1, 1]) {
    const outerX = side === -1 ? X0 : X1;
    const recessX = side === -1 ? X0 + 1 : X1 - 1;
    const louverX = side === -1 ? X0 + 2 : X1 - 2;
    const panelCol = side === -1 ? C.STEEL_MID : C.STEEL_DARK;
    const slatCol = side === -1 ? C.STEEL_HI : C.STEEL_MID;

    // Two recessed side panel bays: lower bay (z = 11..64) and upper bay (z = 71..96)
    const sideBays = [
      { z0: 11, z1: 64, ventZ0: 16, ventZ1: 59 },
      { z0: 71, z1: 96, ventZ0: 75, ventZ1: 90 },
    ];
    for (const bay of sideBays) {
      // Carve 1-vox outer recess on y = 12..43
      clearBox(vox, outerX, outerX, 12, 43, bay.z0, bay.z1);
      // Paint recessed panel wall
      fillBox(vox, recessX, recessX, 12, 43, bay.z0, bay.z1, panelCol);
      // Horizontal cooling louver slots (2-vox dark slot, 2-vox solid slat — zero 1px noise!)
      for (let z = bay.ventZ0; z <= bay.ventZ1; z++) {
        const mod = (z - bay.ventZ0) % 4;
        if (mod < 2) {
          for (let y = 16; y <= 39; y++) {
            // Vertical center rib on side vents
            if (y === 27 || y === 28) continue;
            setVox(vox, recessX, y, z, 0);
            setVox(vox, louverX, y, z, C.VENT_DARK);
          }
        } else if (mod === 2) {
          // Top edge of louver slat catches light
          for (let y = 16; y <= 39; y++) {
            if (y === 27 || y === 28) continue;
            setVox(vox, recessX, y, z, slatCol);
          }
        }
      }
      // 4 crisp corner fasteners per side bay
      for (const ry of [13, 42]) {
        for (const rz of [bay.z0 + 1, bay.z1 - 1]) {
          setVox(vox, recessX, ry, rz, C.ALUM_MID);
        }
      }
    }
    // Recessed side recessed carry handle pocket near top of upper bay (z = 92..94)
    for (let z = 92; z <= 94; z++) {
      for (let y = 22; y <= 33; y++) {
        setVox(vox, recessX, y, z, 0);
        setVox(vox, louverX, y, z, C.STEEL_DEEP);
      }
    }
  }

  // 6. Rear Dual Exhaust Fan Grilles + Bundled Power Cable (-Y at y = 6)
  // Recessed rear service bay (x = 9..46, z = 8..98)
  clearBox(vox, 9, 46, Y0, Y0, 8, 98);
  fillBox(vox, 9, 46, Y0 + 1, Y0 + 1, 8, 98, C.STEEL_DARK);

  // Two large stacked circular exhaust fan grilles (upper Inkling exhaust & lower worker exhaust)
  const rearFanCentersZ = [44.5, 76.5];
  const rearCx = 27.5;
  for (const fcz of rearFanCentersZ) {
    // Mounting plate bezel (x = 14..41, z = fcz-12..fcz+12)
    const pz0 = Math.round(fcz - 12.5);
    const pz1 = Math.round(fcz + 12.5);
    fillBox(vox, 14, 41, Y0 + 1, Y0 + 1, pz0, pz1, C.STEEL_DEEP);
    // 4 brushed aluminum corner mounting screws
    for (const sx of [15, 40]) {
      for (const sz of [pz0 + 1, pz1 - 1]) {
        setVox(vox, sx, Y0, sz, C.ALUM_MID);
      }
    }
    // Circular recessed fan cavity + inner dark fan blades + proud brushed-silver wire fan guard
    for (let z = pz0; z <= pz1; z++) {
      for (let x = 14; x <= 41; x++) {
        const dx = x - rearCx;
        const dz = z - fcz;
        const r = Math.hypot(dx, dz);
        if (r <= 10.6) {
          // Carve deep circular fan well
          setVox(vox, x, Y0 + 1, z, 0);
          setVox(vox, x, Y0 + 2, z, C.VENT_DARK);
          // Subtle angled dark fan blades inside the well (y = Y0 + 2)
          const ang = Math.atan2(dz, dx);
          const bladeWave = Math.sin(ang * 5 + r * 0.25);
          if (r > 2.8 && r < 9.6 && bladeWave > 0.35) {
            setVox(vox, x, Y0 + 2, z, C.STEEL_DARK);
          }
        }
        // Proud brushed-silver circular fan grille (outer ring, mid ring, center hub, cross struts)
        const onOuterRing = r >= 9.6 && r <= 10.9;
        const onInnerRing = r >= 5.0 && r <= 6.1;
        const onHub = r <= 2.4;
        const onSpoke = r <= 10.6 && (Math.abs(dx) <= 0.7 || Math.abs(dz) <= 0.7);
        if (onOuterRing || onInnerRing || onHub || onSpoke) {
          const guardY = onOuterRing || onHub ? Y0 : Y0 + 1;
          const col = (dz > 3 && onOuterRing) ? C.ALUM_HI : C.ALUM_MID;
          setVox(vox, x, guardY, z, col);
        }
      }
    }
  }

  // Lower Rear PSU Exhaust + IEC Power Socket (z = 10..27)
  // Left PSU vent grid (x = 12..25, z = 12..25)
  fillBox(vox, 12, 25, Y0 + 1, Y0 + 1, 12, 25, C.STEEL_DEEP);
  for (let z = 14; z <= 23; z += 3) {
    for (let x = 14; x <= 23; x++) {
      if (x === 18 || x === 19) continue;
      setVox(vox, x, Y0 + 1, z, 0);
      setVox(vox, x, Y0 + 2, z, C.VENT_DARK);
      setVox(vox, x, Y0 + 1, z + 1, C.STEEL_DARK);
    }
  }
  // Right industrial IEC power socket plate (x = 29..42, z = 12..25)
  fillBox(vox, 29, 42, Y0 + 1, Y0 + 1, 12, 25, C.BLADE_MID);
  // Brass/copper locking plug housing protruding slightly at y = Y0-1..Y0 (centered at x = 35..36, z = 17..19)
  fillBox(vox, 33, 38, Y0, Y0, 15, 21, C.STEEL_DEEP);
  fillBox(vox, 34, 37, Y0 - 2, Y0, 16, 19, (x, y, z) =>
    (y === Y0 - 1 && (z === 19 || x === 34)) ? C.COPPER_HI : C.RUBBER_MID
  );
  // Copper locking collar ring on power connector
  for (let z = 16; z <= 19; z++) {
    setVox(vox, 34, Y0, z, C.COPPER_HI);
    setVox(vox, 37, Y0, z, C.COPPER_HI);
  }

  // Bundled chunky rear power cable sweeping down from socket (35.5, 4, 17.5) to coiled floor bundle
  // Strictly inside x = 19..38 and y = 2..5 so 0° vs 180° width symmetry is 100% preserved!
  const cablePts = [];
  // Smooth drop curve from socket (35.5, 4.0, 17.5) down to floor (34.0, 3.6, 1.5)
  for (let t = 0; t <= 16; t++) {
    const u = t / 16;
    const cx = 35.5 - 1.5 * Math.sin(u * Math.PI * 0.5);
    const cy = 4.0 - 0.6 * Math.sin(u * Math.PI);
    const cz = 17.5 * (1 - u) + 1.5 * u;
    cablePts.push([cx, cy, cz]);
  }
  // Tidy horizontal bundled coil resting cleanly on floor behind rear wall (z = 1.4, x = 34 -> 21 -> 30)
  for (let t = 1; t <= 16; t++) {
    const u = t / 16;
    const cx = 34.0 - 13.0 * u;
    const cy = 3.6 + 0.6 * Math.sin(u * Math.PI);
    const cz = 1.4;
    cablePts.push([cx, cy, cz]);
  }
  for (let t = 1; t <= 10; t++) {
    const u = t / 10;
    const cx = 21.0 + 9.0 * u;
    const cy = 4.4 + 0.6 * u;
    const cz = 1.4;
    cablePts.push([cx, cy, cz]);
  }
  cablePts.forEach(([px, py, pz], idxPt) => {
    const isTie = idxPt === 6 || idxPt === 13 || idxPt === 24;
    const r = 1.45;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx * dx + dy * dy + dz * dz > r * r) continue;
          const vx = Math.round(px + dx);
          const vy = Math.round(py + dy);
          const vz = Math.max(0, Math.round(pz + dz));
          if (vy >= Y0 && vz >= 4) continue; // Don't pierce rear chassis wall
          const col = isTie
            ? (dz >= 0 ? C.COPPER_HI : C.ALUM_MID)
            : (dz > 0 || dx < 0 ? C.RUBBER_MID : C.STEEL_DEEP);
          setVox(vox, vx, vy, vz, col);
        }
      }
    }
  });

  // 7. Front Rack Face Infrastructure (recessed equipment bay x = 10..45, y = 48)
  // Carve 1-vox recess for equipment bay (y = Y1 = 49 cleared across x = 10..45, z = 6..100)
  clearBox(vox, BAY_X0, BAY_X1, Y1, Y1, 6, 100);

  // Brushed-silver vertical front mounting rails flanking the bay (x = 8..9 and x = 46..47, y = Y1)
  for (let z = 6; z <= 100; z++) {
    // Left front rail (sunlit side)
    setVox(vox, 8, Y1, z, C.ALUM_MID);
    setVox(vox, 9, Y1, z, C.STEEL_HI);
    // Right front rail (slightly shaded)
    setVox(vox, 46, Y1, z, C.STEEL_MID);
    setVox(vox, 47, Y1, z, C.ALUM_MID);
  }
  // Horizontal rail notch ticks & bright mounting screws aligned to each module
  const screwZs = [10, 18, 28, 29, 39, 40, 50, 51, 61, 62, 74, 84, 93, 97];
  for (const sz of screwZs) {
    setVox(vox, 8, Y1, sz, C.ALUM_HI);
    setVox(vox, 47, Y1, sz, C.ALUM_HI);
  }

  // Helper: carve crisp 1-vox horizontal recessed shadow groove between modules
  function carveGroove(z) {
    clearBox(vox, BAY_X0, BAY_X1, FACE_Y - 1, FACE_Y, z, z);
    fillBox(vox, BAY_X0, BAY_X1, FACE_Y - 2, FACE_Y - 2, z, z, C.VENT_DARK);
    // Also notch the inner rail edge subtly so the rack unit division reads cleanly
    setVox(vox, 9, Y1, z, C.STEEL_DARK);
    setVox(vox, 46, Y1, z, C.STEEL_DEEP);
  }

  // --- MODULE 1: Bottom UPS Battery Pack (z = 6..22) ---
  fillBox(vox, BAY_X0, BAY_X1, FACE_Y, FACE_Y, 6, 22, (x, y, z) => {
    if (z === 22) return C.STEEL_HI;
    if (z === 6) return C.STEEL_DARK;
    return C.BLADE_MID;
  });
  // UPS brushed silver left/right rack ear grab handles (protruding to Y1 = 49)
  for (const [hx0, hx1] of [[10, 11], [44, 45]]) {
    fillBox(vox, hx0, hx1, Y1, Y1, 9, 19, (x, y, z) =>
      (z === 19 || x === hx0) ? C.ALUM_HI : C.ALUM_MID
    );
  }
  // UPS chunky vertical battery intake cooling fins (x = 14..29, z = 9..19)
  for (let x = 14; x <= 29; x++) {
    const isSlot = ((x - 14) % 3) < 2;
    if (isSlot) {
      clearBox(vox, x, x, FACE_Y, FACE_Y, 9, 19);
      fillBox(vox, x, x, FACE_Y - 1, FACE_Y - 1, 9, 19, C.VENT_DARK);
    } else {
      fillBox(vox, x, x, FACE_Y, FACE_Y, 9, 19, C.STEEL_DARK);
    }
  }
  // Recessed dark UPS indicator housing on right (x = 32..42, z = 10..18, y = FACE_Y - 1)
  clearBox(vox, 32, 42, FACE_Y, FACE_Y, 10, 18);
  fillBox(vox, 32, 42, FACE_Y - 1, FACE_Y - 1, 10, 18, C.VENT_DARK);
  // Small copper/silver UPS breaker toggle below LEDs (x = 34..37, z = 11..12)
  fillBox(vox, 34, 37, FACE_Y, FACE_Y, 11, 12, (x, y, z) => z === 12 ? C.COPPER_HI : C.ALUM_MID);

  // Groove above UPS
  carveGroove(23);

  // --- MODULE 2: 4 Worker Slot Blades (Nanbeige4.2-3B 1..4, z = 24..66) ---
  WORKER_BLADES.forEach((b, bIdx) => {
    fillBox(vox, BAY_X0, BAY_X1, FACE_Y, FACE_Y, b.z0, b.z1, (x, y, z) => {
      if (z === b.z1) return x < 34 ? C.STEEL_HI : C.STEEL_MID;
      if (z === b.z0) return C.STEEL_DARK;
      return C.BLADE_MID;
    });
    // Left & right brushed-aluminum grab handles (y = Y1)
    for (const [hx0, hx1] of [[10, 11], [44, 45]]) {
      fillBox(vox, hx0, hx1, Y1, Y1, b.z0 + 2, b.z1 - 2, (x, y, z) =>
        (z === b.z1 - 2 || x === hx0) ? C.ALUM_HI : C.ALUM_MID
      );
    }
    // Recessed honeycombed / slotted air intake bay (x = 13..26, dz = 2..7)
    clearBox(vox, 13, 26, FACE_Y, FACE_Y, b.z0 + 2, b.z0 + 7);
    fillBox(vox, 13, 26, FACE_Y - 1, FACE_Y - 1, b.z0 + 2, b.z0 + 7, C.VENT_DARK);
    // Clean staggered honeycomb intake struts at FACE_Y (chunky 3x2 open cells, zero 1px noise!)
    fillBox(vox, 13, 26, FACE_Y, FACE_Y, b.z0 + 4, b.z0 + 4, C.STEEL_DARK);
    for (const vx of [16, 20, 24]) {
      fillBox(vox, vx, vx, FACE_Y, FACE_Y, b.z0 + 2, b.z0 + 3, C.STEEL_DARK);
    }
    for (const vx of [14, 18, 22]) {
      fillBox(vox, vx, vx, FACE_Y, FACE_Y, b.z0 + 5, b.z0 + 7, C.STEEL_DARK);
    }
    // Recessed dark LED indicator window (x = 28..42, dz = 2..7, y = FACE_Y - 1)
    // Leaves a full >=1-vox dark recessed moat around all 3 glowing 3x2 LED bars at FACE_Y!
    clearBox(vox, 28, 42, FACE_Y, FACE_Y, b.z0 + 2, b.z0 + 7);
    fillBox(vox, 28, 42, FACE_Y - 1, FACE_Y - 1, b.z0 + 2, b.z0 + 7, C.VENT_DARK);

    // Groove above each worker blade
    carveGroove(b.z1 + 1);
  });

  // Structural brushed-steel horizontal shelf rail separating workers from Inkling 4U (z = 68)
  fillBox(vox, BAY_X0, BAY_X1, FACE_Y, Y1, 68, 68, (x, y) =>
    y === Y1 ? (x < 32 ? C.ALUM_MID : C.STEEL_HI) : C.STEEL_MID
  );
  carveGroove(69);

  // --- MODULE 3: Top Planner/Reviewer Blade (Inkling 2 Mini, 4U GPU Blade, z = 70..88) ---
  fillBox(vox, BAY_X0, BAY_X1, FACE_Y, FACE_Y, 70, 88, (x, y, z) => {
    if (z === 88) return C.STEEL_HI;
    if (z === 87) return C.INKLING_TRIM;
    if (z === 70) return C.STEEL_DARK;
    return C.BLADE_MID;
  });
  // Chunky brushed-silver 4U grab handles (y = Y1)
  for (const [hx0, hx1] of [[10, 11], [44, 45]]) {
    fillBox(vox, hx0, hx1, Y1, Y1, 72, 86, (x, y, z) =>
      (z === 86 || x === hx0) ? C.ALUM_HI : C.ALUM_MID
    );
  }
  // Central metallic Inkling bridge badge between the twin fans (x = 26..29, z = 77..85)
  fillBox(vox, 26, 29, FACE_Y, Y1, 77, 85, (x, y, z) => {
    if (y === Y1) {
      if (z === 85) return C.ALUM_HI;
      if (z === 81 && (x === 27 || x === 28)) return C.COPPER_HI;
      if (z === 79 && (x === 27 || x === 28)) return C.INKLING_TRIM;
      return C.ALUM_MID;
    }
    return C.STEEL_MID;
  });
  // Carve twin recessed circular GPU fan housings (centers: x = 19.5 & 35.5, z = 81.0)
  for (const fcx of [19.5, 35.5]) {
    const fcz = 81.0;
    for (let z = 75; z <= 86; z++) {
      for (let x = 13; x <= 42; x++) {
        const dx = x - fcx;
        const dz = z - fcz;
        const r = Math.hypot(dx, dz);
        if (r <= 5.45) {
          // Deep recessed circular cavity so proud glowing rings at FACE_Y have a clean dark moat
          setVox(vox, x, FACE_Y, z, 0);
          setVox(vox, x, FACE_Y - 1, z, C.VENT_DARK);
          setVox(vox, x, FACE_Y - 2, z, C.VENT_DARK);
        } else if (r <= 6.2) {
          // Chamfered outer shroud ring catching top sunlight
          setVox(vox, x, FACE_Y, z, dz > 1.5 ? C.STEEL_HI : C.STEEL_DARK);
        }
      }
    }
  }
  // Recessed dark horizontal status bar channel below twin fans (x = 13..42, z = 71..74)
  clearBox(vox, 13, 42, FACE_Y, FACE_Y, 71, 74);
  fillBox(vox, 13, 42, FACE_Y - 1, FACE_Y - 1, 71, 74, C.VENT_DARK);

  // Groove above Inkling 4U blade
  carveGroove(89);

  // --- MODULE 4: Top Patch Panel + Tiny Activity LCD Strip (z = 90..100) ---
  fillBox(vox, BAY_X0, BAY_X1, FACE_Y, FACE_Y, 90, 100, (x, y, z) => {
    if (z === 100) return C.STEEL_HI;
    if (z === 90) return C.STEEL_DARK;
    return C.BLADE_MID;
  });
  // Left patch panel recessed port bay (x = 12..25, z = 92..98)
  clearBox(vox, 12, 25, FACE_Y, FACE_Y, 92, 98);
  fillBox(vox, 12, 25, FACE_Y - 1, FACE_Y - 1, 92, 98, C.VENT_DARK);
  // 4 RJ45 Ethernet ports with copper contact accents (x = 13..14, 16..17, 19..20, 22..23)
  for (const px of [13, 16, 19, 22]) {
    setVox(vox, px, FACE_Y, 93, C.STEEL_DARK);
    setVox(vox, px + 1, FACE_Y, 93, C.STEEL_DARK);
    setVox(vox, px, FACE_Y, 94, C.COPPER_HI);
    setVox(vox, px + 1, FACE_Y, 94, C.STEEL_MID);
  }
  // Right Activity LCD bezel & dark tinted recessed glass (x = 27..43, z = 92..98)
  fillBox(vox, 27, 27, FACE_Y, FACE_Y, 92, 98, C.ALUM_MID);
  fillBox(vox, 43, 43, FACE_Y, FACE_Y, 92, 98, C.ALUM_MID);
  clearBox(vox, 28, 42, FACE_Y, FACE_Y, 92, 98);
  fillBox(vox, 28, 42, FACE_Y - 1, FACE_Y - 1, 92, 98, C.VENT_DARK);

  return vox;
}

/**
 * Paint animated outline-free glowing LEDs, Inkling fans, and LCD telemetry
 * onto a cloned chassis volume for a given state & frame (0..3).
 */
function buildStateFrame(baseChassis, stateName, frameIdx) {
  const vox = new Uint8Array(baseChassis);

  // --- 1. Bottom UPS Power & Standby Indicators (inside dark bay x = 32..42, z = 10..18) ---
  let upsAmberCol = C.FX_AMBER;
  let upsAmberCore = C.FX_AMBER_HI;
  let upsSecCol = C.FX_TEAL_DIM;

  if (stateName === 'idle') {
    // Gentle standby breathing pulse
    const pulse = [C.FX_AMBER_DIM, C.FX_AMBER, C.FX_AMBER, C.FX_AMBER_DIM][frameIdx];
    const core = [C.FX_AMBER, C.FX_AMBER_HI, C.FX_AMBER_HI, C.FX_AMBER][frameIdx];
    upsAmberCol = pulse;
    upsAmberCore = core;
    upsSecCol = [C.FX_BLUE_DIM, C.FX_TEAL_DIM, C.FX_CYAN, C.FX_TEAL_DIM][frameIdx];
  } else if (stateName === 'workers_active') {
    upsAmberCol = C.FX_AMBER;
    upsAmberCore = C.FX_AMBER_HI;
    upsSecCol = (frameIdx % 2 === 0) ? C.FX_GREEN : C.FX_GREEN_HI;
  } else if (stateName === 'inkling_review') {
    upsAmberCol = C.FX_AMBER;
    upsAmberCore = C.FX_AMBER_HI;
    upsSecCol = (frameIdx % 2 === 0) ? C.FX_VIOLET : C.FX_VIOLET_HI;
  } else if (stateName === 'error') {
    const hi = frameIdx % 2 === 0;
    upsAmberCol = hi ? C.FX_RED : C.FX_RED_DIM;
    upsAmberCore = hi ? C.FX_RED_HI : C.FX_RED;
    upsSecCol = hi ? C.FX_RED_HI : C.FX_RED;
  }

  // 4x2 glowing amber power indicator (x = 34..37, z = 15..16, y = FACE_Y)
  fillBox(vox, 34, 37, FACE_Y, FACE_Y, 15, 16, (x, y, z) =>
    (x === 35 || x === 36) && z === 16 ? upsAmberCore : upsAmberCol
  );
  // 2x2 secondary UPS heartbeat LED (x = 39..40, z = 15..16, y = FACE_Y)
  fillBox(vox, 39, 40, FACE_Y, FACE_Y, 15, 16, upsSecCol);

  // --- 2. Four Nanbeige4.2-3B Worker Blades (3 crisp 3x2 LED bars with 2-vox gaps per blade) ---
  const segXs = [[29, 31], [34, 36], [39, 41]];
  WORKER_BLADES.forEach((b, bIdx) => {
    const zLo = b.z0 + 4;
    const zHi = b.z0 + 5;
    let segCols = [0, 0, 0];

    if (stateName === 'idle') {
      // Calm standby dim blue/teal single heartbeat dot
      const onPulse = (frameIdx === bIdx) ? C.FX_TEAL_DIM : C.FX_BLUE_DIM;
      segCols = [onPulse, 0, 0];
    } else if (stateName === 'workers_active') {
      // Vivid chasing cyan & emerald green load LEDs dancing across all 4 worker blades!
      const phase = (frameIdx + bIdx) % 4;
      const patterns = [
        [C.FX_CYAN_HI,  C.FX_CYAN,     C.FX_GREEN_DIM],
        [C.FX_GREEN,    C.FX_CYAN_HI,  C.FX_CYAN],
        [C.FX_GREEN_HI, C.FX_GREEN,    C.FX_CYAN_HI],
        [C.FX_TEAL_DIM, C.FX_GREEN_HI, C.FX_GREEN],
      ];
      segCols = patterns[phase];
    } else if (stateName === 'inkling_review') {
      // Workers calm & waiting while Inkling 4U reviews above
      const waitCol = ((frameIdx + bIdx) % 4 === 0) ? C.FX_VIOLET_DIM : C.FX_BLUE_DIM;
      segCols = [waitCol, 0, 0];
    } else if (stateName === 'error') {
      // Urgent flashing crimson red fault strobe
      if (frameIdx === 0) {
        segCols = [C.FX_RED, C.FX_RED_HI, C.FX_RED];
      } else if (frameIdx === 2) {
        segCols = [C.FX_RED_HI, C.FX_RED, C.FX_RED_HI];
      } else {
        const oddBlade = (bIdx % 2) === (frameIdx === 1 ? 0 : 1);
        segCols = oddBlade
          ? [C.FX_RED_HI, C.FX_RED, C.FX_RED_HI]
          : [C.FX_RED_DIM, C.FX_RED, C.FX_RED_DIM];
      }
    }

    segXs.forEach(([sx0, sx1], sIdx) => {
      const col = segCols[sIdx];
      if (col) {
        fillBox(vox, sx0, sx1, FACE_Y, FACE_Y, zLo, zHi, col);
      }
    });
  });

  // --- 3. Top Inkling 2 Mini 4U Planner/Reviewer Blade (Dual Glowing Fans + Status Bar) ---
  const fanCenters = [19.5, 35.5];
  const fcz = 81.0;
  const spinDiag = (stateName === 'inkling_review' || stateName === 'workers_active') && (frameIdx % 2 === 1);

  fanCenters.forEach((fcx, fanIdx) => {
    for (let z = 76; z <= 86; z++) {
      for (let x = 14; x <= 41; x++) {
        const dx = x - fcx;
        const dz = z - fcz;
        const r = Math.hypot(dx, dz);

        // Subtle dark rotating fan blades inside recessed cavity (y = FACE_Y - 1)
        if (r > 1.5 && r < 2.95) {
          const onBlade = spinDiag
            ? (Math.abs(Math.abs(dx) - Math.abs(dz)) <= 0.75)
            : (Math.abs(dx) <= 0.75 || Math.abs(dz) <= 0.75);
          if (onBlade) {
            setVox(vox, x, FACE_Y - 1, z, C.STEEL_DARK);
          }
        }

        // Glowing circular ring accent (r = 3.0..4.35 at FACE_Y, framed by dark moat r = 4.35..5.45!)
        if (r >= 3.0 && r <= 4.35) {
          let ringCol = C.FX_BLUE_DIM;
          if (stateName === 'idle') {
            const breathe = frameIdx === 1 || frameIdx === 2;
            ringCol = (breathe && dz > 0) ? C.FX_TEAL_DIM : C.FX_BLUE_DIM;
          } else if (stateName === 'workers_active') {
            ringCol = (dz > 1.5 && ((frameIdx + fanIdx) % 2 === 0)) ? C.FX_CYAN : C.FX_TEAL_DIM;
          } else if (stateName === 'inkling_review') {
            // Warm violet & amber-gold rhythmic inference pulses!
            const ang = Math.atan2(dz, dx);
            const rotPhase = frameIdx * (Math.PI * 0.5) + fanIdx * Math.PI;
            const wave = Math.cos(ang - rotPhase);
            if (frameIdx === 0) {
              ringCol = wave > 0.35 ? C.FX_VIOLET_HI : C.FX_VIOLET;
            } else if (frameIdx === 1) {
              ringCol = wave > 0.25 ? C.FX_AMBER_HI : (wave > -0.35 ? C.FX_VIOLET_HI : C.FX_VIOLET);
            } else if (frameIdx === 2) {
              ringCol = wave > 0.1 ? C.FX_AMBER : C.FX_VIOLET_HI;
            } else {
              ringCol = wave > 0.3 ? C.FX_AMBER : (wave > -0.3 ? C.FX_VIOLET : C.FX_VIOLET_DIM);
            }
          } else if (stateName === 'error') {
            if (frameIdx === 0 || frameIdx === 2) {
              ringCol = dz > 0 ? C.FX_RED_HI : C.FX_RED;
            } else {
              const activeFan = (frameIdx === 1 && fanIdx === 0) || (frameIdx === 3 && fanIdx === 1);
              ringCol = activeFan ? C.FX_RED_HI : C.FX_RED_DIM;
            }
          }
          setVox(vox, x, FACE_Y, z, ringCol);
        }

        // Glowing center hub (r <= 1.35 at FACE_Y)
        if (r <= 1.35) {
          let hubCol = C.FX_TEAL_DIM;
          if (stateName === 'idle') {
            hubCol = frameIdx === 1 ? C.FX_TEAL_DIM : C.FX_BLUE_DIM;
          } else if (stateName === 'workers_active') {
            hubCol = C.FX_CYAN;
          } else if (stateName === 'inkling_review') {
            hubCol = [C.FX_AMBER, C.FX_AMBER_HI, C.FX_AMBER_HI, C.FX_AMBER_DIM][frameIdx];
          } else if (stateName === 'error') {
            const hot = (frameIdx === 0 || frameIdx === 2) ||
              (frameIdx === 1 && fanIdx === 0) || (frameIdx === 3 && fanIdx === 1);
            hubCol = hot ? C.FX_RED_HI : C.FX_RED_DIM;
          }
          setVox(vox, x, FACE_Y, z, hubCol);
        }
      }
    }
  });

  // Inkling 4U Horizontal Status Bar (x = 14..41, z = 72..73, y = FACE_Y, framed by dark channel 13..42, 71..74)
  for (let x = 14; x <= 41; x++) {
    const distCenter = Math.abs(x - 27.5);
    let col = 0;
    if (stateName === 'idle') {
      // Calm subtle centered standby pill
      if (distCenter <= 4.5) {
        col = (frameIdx === 1 || frameIdx === 2) ? C.FX_TEAL_DIM : C.FX_BLUE_DIM;
      } else if (distCenter <= 8.5) {
        col = C.FX_BLUE_DIM;
      }
    } else if (stateName === 'workers_active') {
      // Quiet steady teal telemetry bar while workers churn below
      if (distCenter <= 10.5) {
        const pulseX = 18 + frameIdx * 6;
        col = Math.abs(x - pulseX) <= 1.5 ? C.FX_CYAN : C.FX_TEAL_DIM;
      }
    } else if (stateName === 'inkling_review') {
      // Dramatic warm violet & amber-gold expanding rhythmic inference wave!
      const waveRadii = [3.5, 7.5, 11.5, 6.0];
      const peakR = waveRadii[frameIdx];
      const delta = Math.abs(distCenter - peakR);
      if (delta <= 1.8) {
        col = C.FX_AMBER_HI;
      } else if (delta <= 4.0) {
        col = C.FX_AMBER;
      } else if (distCenter < peakR) {
        col = (frameIdx === 1 || frameIdx === 2) ? C.FX_VIOLET_HI : C.FX_VIOLET;
      } else if (distCenter <= 13.0) {
        col = (frameIdx === 2) ? C.FX_VIOLET : C.FX_VIOLET_DIM;
      }
    } else if (stateName === 'error') {
      if (frameIdx === 0 || frameIdx === 2) {
        col = (x % 4 < 2) ? C.FX_RED_HI : C.FX_RED;
      } else if (frameIdx === 1) {
        col = x < 28 ? C.FX_RED_HI : C.FX_RED_DIM;
      } else {
        col = x >= 28 ? C.FX_RED_HI : C.FX_RED_DIM;
      }
    }
    if (col) {
      setVox(vox, x, FACE_Y, 72, col);
      setVox(vox, x, FACE_Y, 73, col);
    }
  }

  // --- 4. Top Patch Panel Link LEDs + Tiny Activity LCD Strip (z = 92..98) ---
  // 4 Ethernet link pips above RJ45 ports (x = 13..14, 16..17, 19..20, 22..23; z = 96..97)
  const portXs = [13, 16, 19, 22];
  portXs.forEach((px, pIdx) => {
    let pipCol = C.FX_BLUE_DIM;
    if (stateName === 'idle') {
      pipCol = (pIdx === frameIdx) ? C.FX_TEAL_DIM : C.FX_BLUE_DIM;
    } else if (stateName === 'workers_active') {
      pipCol = ((pIdx + frameIdx) % 2 === 0) ? C.FX_GREEN_HI : C.FX_CYAN;
    } else if (stateName === 'inkling_review') {
      pipCol = (pIdx === 1 || pIdx === 2) ? C.FX_AMBER : C.FX_VIOLET;
    } else if (stateName === 'error') {
      pipCol = ((pIdx + frameIdx) % 2 === 0) ? C.FX_RED_HI : C.FX_RED;
    }
    setVox(vox, px, FACE_Y, 96, pipCol);
    setVox(vox, px + 1, FACE_Y, 96, pipCol);
  });

  // Activity LCD Strip (active pixels inside x = 29..41, z = 93..97, y = FACE_Y)
  if (stateName === 'idle') {
    // Calm horizontal standby teal/blue baseline + smooth 3px heartbeat ping gliding across
    const pingX = 30 + frameIdx * 3;
    for (let x = 29; x <= 41; x++) {
      const dist = Math.abs(x - pingX);
      setVox(vox, x, FACE_Y, 94, dist <= 2 ? C.FX_TEAL_DIM : C.FX_BLUE_DIM);
      if (dist <= 1) {
        setVox(vox, x, FACE_Y, 95, dist === 0 ? C.FX_CYAN : C.FX_TEAL_DIM);
        if (dist === 0) setVox(vox, x, FACE_Y, 96, C.FX_CYAN);
      }
    }
  } else if (stateName === 'workers_active') {
    // 4-column animated emerald & cyan load equalizer bars matching the 4 worker blades
    const barHeights = [
      [3, 5, 4, 2],
      [4, 3, 5, 4],
      [2, 4, 3, 5],
      [5, 2, 4, 3],
    ][frameIdx];
    const barStarts = [29, 32, 35, 38];
    barStarts.forEach((bx, idx) => {
      const h = barHeights[idx];
      for (let dz = 0; dz < h; dz++) {
        const col = dz === h - 1 ? C.FX_CYAN_HI : (dz >= 2 ? C.FX_CYAN : C.FX_GREEN);
        setVox(vox, bx, FACE_Y, 93 + dz, col);
        setVox(vox, bx + 1, FACE_Y, 93 + dz, col);
      }
    });
  } else if (stateName === 'inkling_review') {
    // Smooth warm amber-gold & violet neural wave scrolling across the LCD
    for (let x = 29; x <= 41; x++) {
      const t = ((x - 29) / 12) * Math.PI * 2 - frameIdx * Math.PI * 0.5;
      const yWave = Math.round(95 + 1.6 * Math.sin(t));
      const zClamped = clamp(yWave, 93, 97);
      const isPeak = zClamped >= 96;
      setVox(vox, x, FACE_Y, zClamped, isPeak ? C.FX_AMBER_HI : C.FX_AMBER);
      if (zClamped > 93) {
        setVox(vox, x, FACE_Y, zClamped - 1, C.FX_VIOLET);
      }
    }
  } else if (stateName === 'error') {
    // Flashing solid crimson fault LCD screen with bright alert stripes!
    const bright = frameIdx % 2 === 0;
    for (let z = 93; z <= 97; z++) {
      for (let x = 29; x <= 41; x++) {
        const isBorder = z === 93 || z === 97 || x === 29 || x === 41;
        const isExclaim = (x === 33 || x === 37) && (z >= 95 || z === 93);
        let col = bright ? C.FX_RED : C.FX_RED_DIM;
        if (isExclaim) col = C.FX_RED_HI;
        else if (isBorder && bright) col = C.FX_RED_HI;
        setVox(vox, x, FACE_Y, z, col);
      }
    }
  }

  return vox;
}

// --- Compile all 4 states x 4 frames (16 frames total) ---
console.log('Synthesizing Local llama.cpp GPU Server Rack (56x56x112, 4 states x 4 frames)...');
const baseChassis = buildStaticChassis();

const stateNames = ['idle', 'workers_active', 'inkling_review', 'error'];
const states = {};
for (const st of stateNames) {
  states[st] = [0, 1, 2, 3].map((f) => buildStateFrame(baseChassis, st, f));
}

buildPropAsset({
  rootDir: ROOT_DIR,
  id: 'gpu_server_rack',
  title: 'Local llama.cpp GPU Server Rack',
  accentHex: '#2ce8f5',
  accentBorderHex: '#b8fcff',
  voxW: VOX_W,
  voxL: VOX_L,
  voxH: VOX_H,
  canvasW: 256,
  canvasH: 176,
  pyBase: 92,
  palSpec,
  states,
  defaultState: 'workers_active',
  minCluster: 6,
  shadowStyle: 'ground',
  sliceZs: [1, 15, 40, 81, 95, 105],
  sliceNames: ['FEET Z01', 'UPS Z15', 'BLADE Z40', 'INKLING Z81', 'LCD Z95', 'ROOF Z105'],
  checkSymmetry: true,
  buildViewer: true,
});
