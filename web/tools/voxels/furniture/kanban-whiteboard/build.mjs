#!/usr/bin/env node
/**
 * Standing Sprint Kanban Whiteboard (`kanban_whiteboard`)
 *
 * 360-degree stacked-pixel voxel prop locked to our 84-vox duck scale:
 * - Volume: 100 x 36 x 104 (canvas 256 x 176), front face toward +Y
 * - Rolling studio mobile whiteboard on sleek dark slate T-feet with 4 caster wheels,
 *   brushed-aluminum side uprights, lower stabilizer cross-bar, extruded silver-slate
 *   frame, ribbed slate back panel, and full-width marker tray with 3 dry-erase markers
 *   (red, blue, green) + dark felt eraser.
 * - 4 distinct software-house workflow states:
 *   1. empty         — clean 4-column board (TODO | DOING | TEST | DONE)
 *   2. sprint_active — colorful yellow, cyan, coral (+1 done green) stickies & flow arrows
 *   3. rework_alert  — stalled TEST tasks, crimson red X + alert sticky, red rework arc back to DOING
 *   4. approved      — all stickies completed in DONE (vivid emerald green) + gold star & green check
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';
import { dotLight, clamp } from '../../shared/voxel_core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/furniture/kanban-whiteboard');

const VOX_W = 100;
const VOX_L = 36;
const VOX_H = 104;
const CX = 49.5; // exact symmetry center: ix <-> 99 - ix
const CY = 17.5; // exact symmetry center: iy <-> 35 - iy

// Bridged hue-shifted palette (27 colors + slot 0 EMPTY -> strictly <= 28 budget)
const PAL = createPropPalette({
  swatches: [
    // Porcelain whiteboard surface (cool sunlit white ramp)
    { key: 'BOARD_HI',    rgba: [255, 255, 255, 255], crease: 'BOARD_SHADE' }, // #FFFFFF
    { key: 'BOARD_MID',   rgba: [242, 245, 252, 255], crease: 'BOARD_SHADE' }, // #F2F5FC
    { key: 'BOARD_SHADE', rgba: [204, 213, 232, 255], crease: 'ALU_MID' },     // #CCD5E8

    // Cool brushed silver-slate aluminum (frame, uprights, crossbar, tray)
    { key: 'ALU_HI',      rgba: [222, 230, 244, 255], crease: 'ALU_MID' },     // #DEE6F4
    { key: 'ALU_MID',     rgba: [166, 178, 198, 255], crease: 'ALU_SHADOW' },  // #A6B2C6
    { key: 'ALU_SHADOW',  rgba: [116, 128, 152, 255], crease: 'SLATE_MID' },   // #748098
    { key: 'ALU_DEEP',    rgba: [82, 92, 114, 255],   crease: 'SLATE_DARK' },  // #525C72

    // Sleek dark slate (T-feet, casters, clamps, corner caps, eraser, dark text)
    { key: 'SLATE_HI',    rgba: [100, 110, 132, 255], crease: 'SLATE_MID' },   // #646E84
    { key: 'SLATE_MID',   rgba: [62, 68, 86, 255],    crease: 'SLATE_DARK' },  // #3E4456
    { key: 'SLATE_DARK',  rgba: [38, 40, 56, 255],    crease: 'INK' },         // #262838

    // Sunny yellow stickies & celebratory gold star
    { key: 'YEL_HI',      rgba: [255, 244, 136, 255], crease: 'YEL_CORE' },    // #FFF488
    { key: 'YEL_CORE',    rgba: [255, 214, 50, 255],  crease: 'YEL_SHADE' },   // #FFD632
    { key: 'YEL_SHADE',   rgba: [216, 144, 22, 255],  crease: 'SLATE_DARK' },  // #D89016

    // Crisp cyan stickies
    { key: 'CYAN_HI',     rgba: [148, 240, 254, 255], crease: 'CYAN_CORE' },   // #94F0FE
    { key: 'CYAN_CORE',   rgba: [52, 198, 236, 255],  crease: 'CYAN_SHADE' },  // #34C6EC
    { key: 'CYAN_SHADE',  rgba: [26, 126, 188, 255],  crease: 'SLATE_DARK' },  // #1A7EBC

    // Warm coral stickies
    { key: 'CORAL_HI',    rgba: [255, 180, 156, 255], crease: 'CORAL_CORE' },  // #FFB49C
    { key: 'CORAL_CORE',  rgba: [252, 126, 104, 255], crease: 'CORAL_SHADE' }, // #FC7E68
    { key: 'CORAL_SHADE', rgba: [204, 74, 68, 255],   crease: 'RED_SHADE' },   // #CC4A44

    // Royal blue dry-erase marker & sprint flow arrows
    { key: 'BLUE_MARKER', rgba: [46, 114, 220, 255],  crease: 'SLATE_DARK' },  // #2E72DC

    // Bold crimson red (rework alert sticky, red X, rework arrow, red marker)
    { key: 'RED_HI',      rgba: [255, 96, 102, 255],  crease: 'RED_CORE' },    // #FF6066
    { key: 'RED_CORE',    rgba: [224, 36, 54, 255],   crease: 'RED_SHADE' },   // #E02436
    { key: 'RED_SHADE',   rgba: [152, 20, 42, 255],   crease: 'INK' },         // #98142A

    // Vivid emerald green (approved DONE stickies, green checkmark, green marker)
    { key: 'GRN_HI',      rgba: [128, 242, 154, 255], crease: 'GRN_CORE' },    // #80F29A
    { key: 'GRN_CORE',    rgba: [38, 196, 106, 255],  crease: 'GRN_SHADE' },   // #26C46A
    { key: 'GRN_SHADE',   rgba: [20, 130, 74, 255],   crease: 'SLATE_DARK' },  // #14824A
  ],
});

const C = PAL.idx;
const STRIDE_Y = VOX_W;
const STRIDE_Z = VOX_W * VOX_L;

function createVolume() {
  return new Uint8Array(VOX_W * VOX_L * VOX_H);
}

function setVox(vox, ix, iy, iz, col) {
  if (ix < 0 || ix >= VOX_W || iy < 0 || iy >= VOX_L || iz < 0 || iz >= VOX_H) return;
  vox[iz * STRIDE_Z + iy * STRIDE_Y + ix] = col;
}

function getVox(vox, ix, iy, iz) {
  if (ix < 0 || ix >= VOX_W || iy < 0 || iy >= VOX_L || iz < 0 || iz >= VOX_H) return 0;
  return vox[iz * STRIDE_Z + iy * STRIDE_Y + ix];
}

// Normal-shaded box helper using shared key light (-0.26, 0.56, 0.787)
function shadeAlu(nx, ny, nz) {
  const ndl = dotLight(nx, ny, nz);
  if (ndl > 0.58) return C.ALU_HI;
  if (ndl > 0.12) return C.ALU_MID;
  if (ndl > -0.38) return C.ALU_SHADOW;
  return C.ALU_DEEP;
}

function shadeSlate(nx, ny, nz) {
  const ndl = dotLight(nx, ny, nz);
  if (ndl > 0.45) return C.SLATE_HI;
  if (ndl > -0.25) return C.SLATE_MID;
  return C.SLATE_DARK;
}

/**
 * Fill an axis-aligned box with automatic face-normal shading.
 */
function fillShadedBox(vox, x0, x1, y0, y1, z0, z1, shader) {
  for (let iz = z0; iz <= z1; iz++) {
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        let nx = 0, ny = 0, nz = 0;
        if (ix === x0) nx -= 1;
        if (ix === x1) nx += 1;
        if (iy === y0) ny -= 1;
        if (iy === y1) ny += 1;
        if (iz === z0) nz -= 1;
        if (iz === z1) nz += 1;
        const len = Math.hypot(nx, ny, nz);
        if (len > 0) {
          nx /= len; ny /= len; nz /= len;
        } else {
          ny = 1;
        }
        setVox(vox, ix, iy, iz, shader(nx, ny, nz, ix, iy, iz));
      }
    }
  }
}

/**
 * Draw a solid 2D line on the board plane (ix, iz) at fixed iy with optional radius/thickness.
 */
function drawBoardLine(vox, x0, z0, x1, z1, iy, col, thick = 1) {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) * 2));
  const r0 = -Math.floor((thick - 1) / 2);
  const r1 = Math.ceil((thick - 1) / 2);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const cx = Math.round(x0 + dx * t);
    const cz = Math.round(z0 + dz * t);
    for (let oz = r0; oz <= r1; oz++) {
      for (let ox = r0; ox <= r1; ox++) {
        setVox(vox, cx + ox, iy, cz + oz, col);
      }
    }
  }
}

// Clean 2px-tall Kanban column header-bar tick builder (zero 1px aliasing at 35°/45° isometric yaw!)
function drawColumnHeader(vox, { x0, x1, iy, zRule, accentCol, tickCol, barSegments }) {
  // 1. Crisp colored header underline right on the horizontal rule
  for (let ix = x0 + 2; ix <= x1 - 2; ix++) {
    setVox(vox, ix, iy, zRule, accentCol);
  }
  // 2. Colored 2x2 status bullet on left of header
  const dotX = x0 + 3;
  const zBar = zRule + 3; // z = 85..86, plenty of crisp white breathing room above & below
  for (let iz = zBar; iz <= zBar + 1; iz++) {
    for (let ix = dotX; ix <= dotX + 1; ix++) {
      setVox(vox, ix, iy, iz, accentCol);
    }
  }
  // 3. Subtle dark 2-vox-tall header-bar ticks (guaranteed unbroken across all oblique angles)
  for (const [segStart, segLen] of barSegments) {
    for (let iz = zBar; iz <= zBar + 1; iz++) {
      for (let ix = x0 + segStart; ix < x0 + segStart + segLen; ix++) {
        // Subtle top-row tone variation for neat hand-written marker weight
        setVox(vox, ix, iy, iz, tickCol);
      }
    }
  }
}

/**
 * Draw a protruding (+1 vox off the board at iy = 21) Kanban sticky note
 * with sunlit top rim, shaded bottom-right corner curl, subtle cast shadow
 * on the porcelain board (iy = 20), and crisp pixel text squiggles or icon.
 */
function drawStickyNote(vox, {
  x0, z0, w = 12, h = 11,
  hi, core, shade,
  textCol = null,
  icon = 'lines', // 'lines' | 'check' | 'alert' | 'none'
  curlBottomRight = true,
}) {
  const yBoard = 20;
  const ySticky = 21;
  const x1 = x0 + w - 1;
  const z1 = z0 + h - 1;

  // 1. Subtle 1-vox drop shadow on porcelain board (bottom & right, opposite upper-left key light)
  for (let ix = x0 + 1; ix <= x1 + 1; ix++) {
    if (getVox(vox, ix, yBoard, z0 - 1) === C.BOARD_MID || getVox(vox, ix, yBoard, z0 - 1) === C.BOARD_HI) {
      setVox(vox, ix, yBoard, z0 - 1, C.BOARD_SHADE);
    }
  }
  for (let iz = z0 - 1; iz <= z1 - 1; iz++) {
    if (getVox(vox, x1 + 1, yBoard, iz) === C.BOARD_MID || getVox(vox, x1 + 1, yBoard, iz) === C.BOARD_HI) {
      setVox(vox, x1 + 1, yBoard, iz, C.BOARD_SHADE);
    }
  }

  // 2. Sticky note body (+1 vox protrusion at iy = 21)
  for (let iz = z0; iz <= z1; iz++) {
    for (let ix = x0; ix <= x1; ix++) {
      // Optional tiny chamfered bottom-right curl
      if (curlBottomRight && ix === x1 && iz === z0) continue;

      let col = core;
      // Top sunlit highlight lip
      if (iz === z1) col = hi;
      else if (iz === z1 - 1 && ix === x0) col = hi;
      // Bottom & right shaded rim
      else if (iz === z0 || ix === x1) col = shade;
      // Folded curl crease near bottom-right
      else if (curlBottomRight && ix === x1 - 1 && iz === z0 + 1) col = hi;
      else if (curlBottomRight && ((ix === x1 - 1 && iz === z0) || (ix === x1 && iz === z0 + 1))) col = shade;

      setVox(vox, ix, ySticky, iz, col);
    }
  }

  // 3. Pixel content on the sticky note face
  const ink = textCol ?? shade;
  if (icon === 'lines') {
    // 2 or 3 crisp horizontal pixel text squiggle bars
    const row1 = z1 - 3;
    const row2 = z1 - 5;
    const row3 = z1 - 7;
    for (let ix = x0 + 2; ix <= x1 - 2; ix++) {
      if (ix !== x0 + 5) setVox(vox, ix, ySticky, row1, ink);
    }
    for (let ix = x0 + 2; ix <= x1 - 3; ix++) {
      if (ix !== x0 + 6) setVox(vox, ix, ySticky, row2, ink);
    }
    if (h >= 11) {
      for (let ix = x0 + 2; ix <= x0 + Math.floor(w * 0.55); ix++) {
        setVox(vox, ix, ySticky, row3, ink);
      }
    }
  } else if (icon === 'check') {
    // Crisp checkmark inside completed emerald DONE sticky
    const mx = x0 + Math.floor(w * 0.42);
    const mz = z0 + Math.floor(h * 0.34);
    drawBoardLine(vox, mx - 2, mz + 2, mx, mz, ySticky, ink, 1);
    drawBoardLine(vox, mx, mz, mx + 4, mz + 4, ySticky, ink, 1);
    // Second thickness pixel for bold legibility
    drawBoardLine(vox, mx - 2, mz + 3, mx, mz + 1, ySticky, ink, 1);
    drawBoardLine(vox, mx, mz + 1, mx + 4, mz + 5, ySticky, ink, 1);
  } else if (icon === 'alert') {
    // Bold exclamation '!' inside crimson alert sticky
    const mx = Math.floor((x0 + x1) / 2);
    for (let iz = z0 + 4; iz <= z1 - 2; iz++) {
      setVox(vox, mx, ySticky, iz, ink);
      setVox(vox, mx + 1, ySticky, iz, ink);
    }
    setVox(vox, mx, ySticky, z0 + 2, ink);
    setVox(vox, mx + 1, ySticky, z0 + 2, ink);
  }
}

/**
 * Draw a crisp 5-point pixel star on the whiteboard surface.
 */
function drawGoldStar(vox, cx, cz, rOuter, rInner, iy) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const ang = (Math.PI / 2) + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? rOuter : rInner;
    pts.push([cx + Math.cos(ang) * r, cz + Math.sin(ang) * r]);
  }
  const minX = Math.floor(cx - rOuter) - 1;
  const maxX = Math.ceil(cx + rOuter) + 1;
  const minZ = Math.floor(cz - rOuter) - 1;
  const maxZ = Math.ceil(cz + rOuter) + 1;

  function pointInStar(px, pz) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], zi = pts[i][1];
      const xj = pts[j][0], zj = pts[j][1];
      const intersect = ((zi > pz) !== (zj > pz)) &&
        (px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  for (let iz = minZ; iz <= maxZ; iz++) {
    for (let ix = minX; ix <= maxX; ix++) {
      if (!pointInStar(ix, iz)) continue;
      // Check if on boundary for warm gold-ochre rim
      const isEdge =
        !pointInStar(ix - 1, iz) || !pointInStar(ix + 1, iz) ||
        !pointInStar(ix, iz - 1) || !pointInStar(ix, iz + 1);
      let col = C.YEL_CORE;
      if (isEdge) {
        col = (iz > cz + 1 && ix <= cx + 1) ? C.YEL_HI : C.YEL_SHADE;
      } else if (iz - cz - (ix - cx) * 0.4 > 1.8) {
        col = C.YEL_HI;
      }
      setVox(vox, ix, iy, iz, col);
    }
  }
}

/**
 * Build the shared structural Rolling Sprint Kanban Whiteboard chassis + 4-column surface.
 */
function buildBaseWhiteboard(vox, { alertTestCol = false, approvedMode = false } = {}) {
  // === 1. SLEEK DARK SLATE T-FEET & 4 CASTER WHEELS (z = 0..7) ===
  // Left upright center x = -44 -> ix = 4..7; Right upright center x = +44 -> ix = 92..95 (exact mirror: 4+95=99)
  const legPairs = [
    { x0: 4, x1: 7 },
    { x0: 92, x1: 95 },
  ];

  for (const leg of legPairs) {
    const legMidX = (leg.x0 + leg.x1) * 0.5;

    // 4 Tiny Caster Wheels (2 per T-foot at front/back ends: iy = 5..8 and iy = 27..30, exact mirror 5+30=35)
    const wheelYCenters = [6.5, 28.5];
    for (const wyc of wheelYCenters) {
      const wy0 = Math.floor(wyc - 1.5);
      const wy1 = Math.ceil(wyc + 1.5);
      // Rounded wheel cylinder (z = 0..3, width 4 vox in X matching leg or 2 vox inner tire + hub)
      for (let iz = 0; iz <= 3; iz++) {
        for (let iy = wy0; iy <= wy1; iy++) {
          const dy = iy - wyc;
          const dz = iz - 1.5;
          if (dy * dy + dz * dz > 3.6) continue; // crisp rounded 4x4 wheel profile
          for (let ix = leg.x0; ix <= leg.x1; ix++) {
            const isOuterFace = ix === leg.x0 || ix === leg.x1;
            const isHub = Math.abs(dy) <= 0.6 && Math.abs(dz) <= 0.6;
            let col = C.SLATE_DARK;
            if (isOuterFace && isHub) {
              col = C.ALU_MID; // tiny silver wheel hub axle!
            } else if (iz === 3 && Math.abs(dy) < 1.2) {
              col = C.SLATE_MID;
            }
            setVox(vox, ix, iy, iz, col);
          }
        }
      }
      // Caster fork hood connecting wheel solidly to T-foot runner (z = 3..4)
      fillShadedBox(vox, leg.x0, leg.x1, wy0, wy1, 3, 4, (nx, ny, nz) => {
        if (nz > 0.3) return C.ALU_MID;
        return shadeSlate(nx, ny, nz);
      });
    }

    // Sleek Arched Dark Slate T-Foot Runner Bar (iy = 4..31, exact mirror 4+31=35; z = 4..6 rising to z = 4..8 at collar)
    for (let iy = 4; iy <= 31; iy++) {
      const distY = Math.abs(iy - CY);
      // Taper slightly at very tips (iy = 4 and iy = 31)
      const zBot = 4;
      const zTop = distY <= 3.5 ? 8 : distY <= 6.5 ? 7 : distY >= 13.0 ? 5 : 6;
      const xPad = distY <= 4.0 ? 1 : 0; // slightly wider sculpted collar around the upright base
      const fx0 = leg.x0 - xPad;
      const fx1 = leg.x1 + xPad;
      // Only keep x symmetric across the two legs (left leg x0=4..7 -> 3..8; right leg 92..95 -> 91..96; 3+96=99!)
      fillShadedBox(vox, fx0, fx1, iy, iy, zBot, zTop, (nx, ny, nz, ix, _iy, iz) => {
        // Compute proper smooth normal along the runner
        let snx = ix === fx0 ? -1 : ix === fx1 ? 1 : 0;
        let sny = iy === 4 ? -1 : iy === 31 ? 1 : 0;
        let snz = iz === zTop ? 1 : iz === zBot ? -1 : 0;
        const l = Math.hypot(snx, sny, snz) || 1;
        return shadeSlate(snx / l, sny / l, snz / l);
      });
    }

    // === 2. VERTICAL BRUSHED-ALUMINUM SIDE UPRIGHTS (z = 5..95) ===
    // Cross-section: 4x4 rounded-square post (ix = leg.x0..leg.x1, iy = 16..19)
    for (let iz = 6; iz <= 95; iz++) {
      for (let iy = 16; iy <= 19; iy++) {
        for (let ix = leg.x0; ix <= leg.x1; ix++) {
          const nx = (ix - legMidX) / 1.8;
          const ny = (iy - CY) / 1.8;
          const nz = iz === 95 ? 1.0 : 0.0;
          const l = Math.hypot(nx, ny, nz) || 1;
          // Top rounded dark slate end-cap on upright (z = 94..95)
          if (iz >= 94) {
            setVox(vox, ix, iy, iz, shadeSlate(nx / l, ny / l, (iz === 95 ? 1 : 0.3)));
          } else {
            setVox(vox, ix, iy, iz, shadeAlu(nx / l, ny / l, nz / l));
          }
        }
      }
    }

    // Sleek dark slate side pivot/tilt knob & clamping collar at mid-board height (z = 61..65)
    const isLeft = leg.x0 < 50;
    const knobX0 = isLeft ? leg.x0 - 2 : leg.x1 + 1;
    const knobX1 = isLeft ? leg.x0 - 1 : leg.x1 + 2;
    // Clamp collar wrapping upright
    fillShadedBox(vox, leg.x0, leg.x1, 15, 20, 61, 65, shadeSlate);
    // Outward cylindrical hand-turn tilt knob (ix = 2..3 and 96..97 -> exact mirror 2+97=99!)
    for (let iz = 61; iz <= 65; iz++) {
      for (let iy = 16; iy <= 19; iy++) {
        if ((iz === 61 || iz === 65) && (iy === 16 || iy === 19)) continue;
        for (let ix = knobX0; ix <= knobX1; ix++) {
          const nx = isLeft ? -1 : 1;
          const ny = (iy - CY) / 1.5;
          const nz = (iz - 63) / 2.0;
          const l = Math.hypot(nx, ny, nz) || 1;
          setVox(vox, ix, iy, iz, shadeSlate(nx / l, ny / l, nz / l));
        }
      }
    }
  }

  // === 3. LOWER STABILIZER CROSS-BAR (z = 14..17, ix = 7..92, iy = 16..19) ===
  fillShadedBox(vox, 7, 92, 16, 19, 14, 17, shadeAlu);
  // Dark slate joinery gusset collars where cross-bar meets the uprights
  fillShadedBox(vox, 7, 10, 15, 20, 13, 18, shadeSlate);
  fillShadedBox(vox, 89, 92, 15, 20, 13, 18, shadeSlate);

  // === 4. MAGNETIC WHITEBOARD FRAME & CORE (x = -42..+42 -> ix = 7..92, z = 33..93) ===
  // Extruded cool silver-slate aluminum bezel (3 vox wide all around: ix=7..9, 90..92, z=33..35, 91..93)
  // Depth: iy = 15..21 (frame lip projects +1 vox forward at iy=21 around the recessed board at iy=20!)
  const bX0 = 7, bX1 = 92;
  const bZ0 = 33, bZ1 = 93;
  const iX0 = 10, iX1 = 89; // 80 vox inner porcelain width
  const iZ0 = 36, iZ1 = 90; // 55 vox inner porcelain height

  // Build full perimeter frame with extruded bevel shading
  for (let iz = bZ0; iz <= bZ1; iz++) {
    for (let ix = bX0; ix <= bX1; ix++) {
      const inInnerX = ix >= iX0 && ix <= iX1;
      const inInnerZ = iz >= iZ0 && iz <= iZ1;
      if (inInnerX && inInnerZ) continue; // handled by board core below

      // Detect 4x4 dark slate protective corner bumpers
      const nearLeft = ix <= bX0 + 3;
      const nearRight = ix >= bX1 - 3;
      const nearBot = iz <= bZ0 + 3;
      const nearTop = iz >= bZ1 - 3;
      const isCornerCap = (nearLeft || nearRight) && (nearBot || nearTop);
      // Chamfer the outermost 1x1 pixel of the 4 board corners for sleek rounded silhouette
      if ((ix === bX0 || ix === bX1) && (iz === bZ0 || iz === bZ1)) continue;

      for (let iy = 15; iy <= 21; iy++) {
        let nx = 0, ny = 0, nz = 0;
        if (ix === bX0) nx = -1;
        else if (ix === bX1) nx = 1;
        else if (inInnerZ && ix === iX0 - 1) nx = 1;  // inner left bezel facing right
        else if (inInnerZ && ix === iX1 + 1) nx = -1; // inner right bezel facing left

        if (iz === bZ1) nz = 1;
        else if (iz === bZ0) nz = -1;
        else if (inInnerX && iz === iZ1 + 1) nz = -1; // inner top bezel underside
        else if (inInnerX && iz === iZ0 - 1) nz = 1;  // inner bottom bezel top ledge

        if (iy === 21) ny = 1;
        else if (iy === 15) ny = -1;

        const l = Math.hypot(nx, ny, nz) || 1;
        let col;
        if (isCornerCap) {
          col = shadeSlate(nx / l, ny / l, nz / l);
        } else {
          col = shadeAlu(nx / l, ny / l, nz / l);
          // Give the front face of the bezel a crisp brushed metallic highlight on upper/left border
          if (iy === 21 && (iz >= iZ1 + 2 || ix <= iX0 - 2)) col = C.ALU_HI;
          else if (iy === 21 && (iz === bZ0 || ix === bX1)) col = C.ALU_SHADOW;
        }
        setVox(vox, ix, iy, iz, col);
      }
    }
  }

  // === 5. BOARD CORE: CRISP PORCELAIN FRONT (iy = 18..20) & RIBBED SLATE BACK PANEL (iy = 16..17) ===
  for (let iz = iZ0; iz <= iZ1; iz++) {
    for (let ix = iX0; ix <= iX1; ix++) {
      // Back panel recessed cleanly 1 vox inside back bezel (iy = 16..17)
      // Subtle horizontal structural stiffener ribs + center vertical seam so BACK view looks engineered!
      const isBackRib = (iz >= 49 && iz <= 51) || (iz >= 75 && iz <= 77);
      const isBackSeam = ix === 49 || ix === 50;
      const isBackCornerRivet =
        ((ix === iX0 + 2 || ix === iX1 - 2) && (iz === iZ0 + 2 || iz === iZ1 - 2));
      const isBackBorderShadow = iz === iZ1 || ix === iX0 || ix === iX1 || iz === iZ0;

      // Solid internal core at iy = 17..19
      setVox(vox, ix, 17, iz, C.ALU_DEEP);
      setVox(vox, ix, 18, iz, C.BOARD_SHADE);
      setVox(vox, ix, 19, iz, C.BOARD_MID);

      // Visible back panel face (iy = 16, with protruding horizontal stiffener ribs at iy = 15!)
      let backCol = C.ALU_DEEP;
      if (isBackBorderShadow) backCol = C.SLATE_MID;
      else if (isBackCornerRivet) backCol = C.ALU_MID;
      else if (isBackSeam) backCol = C.SLATE_MID;
      setVox(vox, ix, 16, iz, backCol);

      if (isBackRib) {
        // Sleek brushed-slate rib protruding flush to iy = 15
        const ribCol = iz === 51 || iz === 77 ? C.ALU_SHADOW : iz === 49 || iz === 75 ? C.SLATE_MID : C.SLATE_HI;
        setVox(vox, ix, 15, iz, ribCol);
      }

      // Visible front porcelain-white surface (iy = 20)
      let frontCol = C.BOARD_MID;
      // Subtle inner-frame ambient shadow along top (under top bezel) and left/right inner edges
      if (iz === iZ1) {
        frontCol = C.BOARD_SHADE;
      } else if (ix === iX0 || ix === iX1) {
        frontCol = C.BOARD_SHADE;
      } else {
        // Subtle glossy diagonal porcelain sheen in upper-left quadrant
        const diag = (ix - iX0) + (iZ1 - iz);
        if ((diag >= 12 && diag <= 16) || (diag >= 21 && diag <= 23)) {
          frontCol = C.BOARD_HI;
        }
      }
      setVox(vox, ix, 20, iz, frontCol);
    }
  }

  // === 6. KANBAN 4-COLUMN GRID & HEADERS (TODO | DOING | TEST | DONE) ===
  // Inner X = 10..89 (80 vox) -> 4 columns separated by 3 vertical dividers at ix = 29, 50, 70
  const dividers = [29, 50, 70];
  const headerRuleZ = 82;

  // Vertical column divider lines (z = 37..89) with 1-vox soft companion shade so 35°/45° sampling never breaks!
  for (const dx of dividers) {
    for (let iz = iZ0 + 1; iz <= iZ1 - 1; iz++) {
      setVox(vox, dx, 20, iz, C.ALU_SHADOW);
      setVox(vox, dx + 1, 20, iz, C.BOARD_SHADE);
    }
  }

  // Horizontal header rule across full width (z = 82)
  for (let ix = iX0 + 1; ix <= iX1 - 1; ix++) {
    setVox(vox, ix, 20, headerRuleZ, C.ALU_SHADOW);
  }

  const cols = [
    {
      name: 'TODO', x0: 10, x1: 28,
      accent: C.CYAN_SHADE,
      tickCol: C.SLATE_MID,
      barSegments: [[7, 4], [12, 4]], // clean 2-chunk bar ("TO DO")
    },
    {
      name: 'DOING', x0: 30, x1: 49,
      accent: C.YEL_SHADE,
      tickCol: C.SLATE_MID,
      barSegments: [[7, 6], [14, 3]], // slightly longer bar ("DOING")
    },
    {
      name: 'TEST', x0: 51, x1: 69,
      accent: alertTestCol ? C.RED_CORE : C.CORAL_SHADE,
      tickCol: alertTestCol ? C.RED_CORE : C.SLATE_MID,
      barSegments: [[7, 4], [12, 4]], // clean 2-chunk bar ("TEST")
    },
    {
      name: 'DONE', x0: 71, x1: 89,
      accent: C.GRN_CORE,
      tickCol: approvedMode ? C.GRN_SHADE : C.SLATE_MID,
      barSegments: [[7, 5], [13, 3]], // clean 2-chunk bar ("DONE")
    },
  ];

  for (const col of cols) {
    drawColumnHeader(vox, {
      x0: col.x0,
      x1: col.x1,
      iy: 20,
      zRule: headerRuleZ,
      accentCol: col.accent,
      tickCol: col.tickCol,
      barSegments: col.barSegments,
    });
  }

  // === 7. FULL-WIDTH ALUMINUM MARKER TRAY (z = 29..33, y = +3..+9 -> iy = 20..26) ===
  // Spans ix = 8..91 (exact mirror: 8+91=99), solidly welded into bottom bezel (z = 33, iy = 20..21)
  const tX0 = 8, tX1 = 91;
  // Back mounting flange joining tray cleanly to bottom bezel (z = 30..33, iy = 20..21)
  fillShadedBox(vox, tX0 + 2, tX1 - 2, 20, 21, 30, 33, shadeAlu);
  // Tray bottom shelf (z = 29..30, iy = 20..26)
  fillShadedBox(vox, tX0 + 2, tX1 - 2, 20, 26, 29, 30, shadeAlu);
  // Tray front upturned safety lip (z = 30..31, iy = 25..26) — keeps markers visible above lip!
  fillShadedBox(vox, tX0 + 2, tX1 - 2, 25, 26, 30, 31, (nx, ny, nz) => {
    if (nz > 0.4) return C.ALU_HI;
    if (ny > 0.4) return C.ALU_MID;
    return shadeAlu(nx, ny, nz);
  });
  // Sleek dark slate end-caps on left & right tips of marker tray (ix = 8..9 and 90..91)
  fillShadedBox(vox, tX0, tX0 + 1, 20, 26, 29, 32, shadeSlate);
  fillShadedBox(vox, tX1 - 1, tX1, 20, 26, 29, 32, shadeSlate);

  // === 8. 3 COLORED DRY-ERASE MARKERS (RED, BLUE, GREEN) + DARK FELT ERASER ON TRAY ===
  // Resting cleanly on tray floor (z = 30) so they are 100% solid & connected
  const markers = [
    { x0: 14, capHi: C.RED_HI,    capCore: C.RED_CORE,    capDark: C.RED_SHADE },
    { x0: 28, capHi: C.CYAN_CORE, capCore: C.BLUE_MARKER, capDark: C.SLATE_DARK },
    { x0: 42, capHi: C.GRN_HI,    capCore: C.GRN_CORE,    capDark: C.GRN_SHADE },
  ];

  for (const m of markers) {
    // 11-vox long cylindrical dry-erase marker: 4 vox colored cap + 5 vox white barrel + 2 vox colored tail plug
    // Rounded cylindrical cross-section: z = 31..32 full (iy=22..24) + sunlit top ridge at z = 33 (iy=23..24)
    for (let ix = m.x0; ix < m.x0 + 11; ix++) {
      const rel = ix - m.x0;
      const isCap = rel <= 3;
      const isTail = rel >= 9;
      for (let iz = 31; iz <= 33; iz++) {
        for (let iy = 22; iy <= 24; iy++) {
          if (iz === 33 && iy === 22) continue; // cylindrical bevel on top-back edge
          let col;
          if (isCap || isTail) {
            if (iz === 33) col = m.capHi;
            else if (iz === 31 && iy === 22) col = m.capDark;
            else col = m.capCore;
          } else {
            // Crisp white dry-erase barrel catching sunlit top glint
            col = iz === 33 ? C.BOARD_HI : iz === 32 ? C.BOARD_MID : C.BOARD_SHADE;
          }
          setVox(vox, ix, iy, iz, col);
        }
      }
    }
  }

  // Dark Felt Magnetic Whiteboard Eraser (right side of tray: ix = 69..83, width 15, iy = 22..25, z = 31..34)
  for (let iz = 31; iz <= 34; iz++) {
    for (let iy = 22; iy <= 25; iy++) {
      for (let ix = 69; ix <= 83; ix++) {
        // Bevel top corners slightly for ergonomic grip profile
        if (iz === 34 && (ix === 69 || ix === 83)) continue;
        if (iy === 25 && iz > 32) continue; // tucked cleanly inside tray front lip
        let col;
        if (iz === 31) {
          col = C.SLATE_DARK; // dark felt pad base
        } else if (iz === 32) {
          col = (iy >= 24 || ix === 69) ? C.ALU_HI : C.ALU_MID; // crisp silver grip band
        } else if (iz === 34) {
          col = C.SLATE_HI; // sunlit top handle
        } else {
          col = iy === 24 ? C.SLATE_MID : C.SLATE_DARK;
        }
        setVox(vox, ix, iy, iz, col);
      }
    }
  }
}

/**
 * State 1: `empty` — Clean whiteboard with column headers & divider lines, ready for sprint planning.
 */
function buildEmptyState() {
  const vox = createVolume();
  buildBaseWhiteboard(vox);
  return vox;
}

/**
 * State 2: `sprint_active` — Colorful yellow, cyan, and coral sticky notes across TODO, DOING, TEST
 * (+ 1 completed emerald sticky in DONE), with pixel text squiggles & bold connector arrow lines!
 */
function buildSprintActiveState() {
  const vox = createVolume();
  buildBaseWhiteboard(vox);

  // Crisp 2-vox connector flow arrows on the porcelain surface (iy = 20) — stay solid & unbroken at 35°!
  // Arrow 1: TODO top -> DOING upper (across ix = 25..33 at z = 70..71)
  drawBoardLine(vox, 25, 70, 32, 70, 20, C.BLUE_MARKER, 2);
  drawBoardLine(vox, 30, 72, 32, 70, 20, C.BLUE_MARKER, 1);
  drawBoardLine(vox, 30, 68, 32, 70, 20, C.BLUE_MARKER, 1);

  // Arrow 2: DOING upper -> TEST upper (across ix = 46..53 at z = 68)
  drawBoardLine(vox, 46, 68, 53, 68, 20, C.BLUE_MARKER, 2);
  drawBoardLine(vox, 51, 70, 53, 68, 20, C.BLUE_MARKER, 1);
  drawBoardLine(vox, 51, 66, 53, 68, 20, C.BLUE_MARKER, 1);

  // Arrow 3: TODO mid -> DOING lower (clean dogleg flow arrow across ix = 26..34)
  drawBoardLine(vox, 26, 56, 29, 56, 20, C.BLUE_MARKER, 2);
  drawBoardLine(vox, 29, 56, 29, 52, 20, C.BLUE_MARKER, 2);
  drawBoardLine(vox, 29, 52, 34, 52, 20, C.BLUE_MARKER, 2);
  drawBoardLine(vox, 32, 54, 34, 52, 20, C.BLUE_MARKER, 1);
  drawBoardLine(vox, 32, 50, 34, 52, 20, C.BLUE_MARKER, 1);

  // Arrow 4: TEST upper -> DONE top (emerald flow arrow across ix = 66..73 at z = 70)
  drawBoardLine(vox, 66, 70, 73, 70, 20, C.GRN_SHADE, 2);
  drawBoardLine(vox, 71, 72, 73, 70, 20, C.GRN_SHADE, 1);
  drawBoardLine(vox, 71, 68, 73, 70, 20, C.GRN_SHADE, 1);

  // Column 0: TODO (ix = 10..28)
  drawStickyNote(vox, {
    x0: 13, z0: 66, w: 12, h: 11,
    hi: C.YEL_HI, core: C.YEL_CORE, shade: C.YEL_SHADE,
    textCol: C.SLATE_MID, icon: 'lines',
  });
  drawStickyNote(vox, {
    x0: 14, z0: 51, w: 12, h: 11,
    hi: C.CYAN_HI, core: C.CYAN_CORE, shade: C.CYAN_SHADE,
    textCol: C.SLATE_DARK, icon: 'lines',
  });
  drawStickyNote(vox, {
    x0: 12, z0: 38, w: 12, h: 10,
    hi: C.YEL_HI, core: C.YEL_CORE, shade: C.YEL_SHADE,
    textCol: C.SLATE_MID, icon: 'lines',
  });

  // Column 1: DOING (ix = 30..49)
  drawStickyNote(vox, {
    x0: 33, z0: 63, w: 13, h: 11,
    hi: C.CORAL_HI, core: C.CORAL_CORE, shade: C.CORAL_SHADE,
    textCol: C.SLATE_DARK, icon: 'lines',
  });
  drawStickyNote(vox, {
    x0: 35, z0: 47, w: 12, h: 11,
    hi: C.CYAN_HI, core: C.CYAN_CORE, shade: C.CYAN_SHADE,
    textCol: C.SLATE_DARK, icon: 'lines',
  });

  // Column 2: TEST (ix = 51..69)
  drawStickyNote(vox, {
    x0: 54, z0: 63, w: 12, h: 11,
    hi: C.YEL_HI, core: C.YEL_CORE, shade: C.YEL_SHADE,
    textCol: C.SLATE_MID, icon: 'lines',
  });
  drawStickyNote(vox, {
    x0: 55, z0: 47, w: 12, h: 10,
    hi: C.CORAL_HI, core: C.CORAL_CORE, shade: C.CORAL_SHADE,
    textCol: C.SLATE_DARK, icon: 'lines',
  });

  // Column 3: DONE (ix = 71..89) — 1 early sprint win!
  drawStickyNote(vox, {
    x0: 74, z0: 65, w: 12, h: 11,
    hi: C.GRN_HI, core: C.GRN_CORE, shade: C.GRN_SHADE,
    textCol: C.BOARD_HI, icon: 'check',
  });

  return vox;
}

/**
 * State 3: `rework_alert` — Tasks stalled in TEST with a bold crimson red `X` + alert sticky
 * and a bold red rework arrow arcing back toward DOING!
 */
function buildReworkAlertState() {
  const vox = createVolume();
  buildBaseWhiteboard(vox, { alertTestCol: true });

  // Column 0: TODO — 1 waiting backlog card
  drawStickyNote(vox, {
    x0: 13, z0: 63, w: 12, h: 11,
    hi: C.YEL_HI, core: C.YEL_CORE, shade: C.YEL_SHADE,
    textCol: C.SLATE_MID, icon: 'lines',
  });

  // Column 1: DOING — task receiving rework + secondary active card
  drawStickyNote(vox, {
    x0: 33, z0: 55, w: 12, h: 11,
    hi: C.CORAL_HI, core: C.CORAL_CORE, shade: C.CORAL_SHADE,
    textCol: C.SLATE_DARK, icon: 'lines',
  });
  drawStickyNote(vox, {
    x0: 35, z0: 39, w: 12, h: 10,
    hi: C.CYAN_HI, core: C.CYAN_CORE, shade: C.CYAN_SHADE,
    textCol: C.SLATE_DARK, icon: 'lines',
  });

  // Column 2: TEST — Stalled task slashed with a BOLD crimson red X + crimson alert '!' sticky below
  drawStickyNote(vox, {
    x0: 54, z0: 59, w: 13, h: 12,
    hi: C.YEL_HI, core: C.YEL_CORE, shade: C.YEL_SHADE,
    textCol: C.SLATE_MID, icon: 'lines',
  });
  // Bold crimson red `X` drawn sharply right over the stalled TEST sticky (iy = 21) with dark crimson shadow edge
  drawBoardLine(vox, 56, 60, 66, 70, 21, C.RED_SHADE, 2);
  drawBoardLine(vox, 56, 70, 66, 60, 21, C.RED_SHADE, 2);
  drawBoardLine(vox, 55, 61, 65, 71, 21, C.RED_CORE, 2);
  drawBoardLine(vox, 55, 71, 65, 61, 21, C.RED_CORE, 2);
  // Highlight center core pixel of the X for extra pop
  setVox(vox, 60, 21, 66, C.RED_HI);

  // Bold crimson red alert sticky right below it in TEST
  drawStickyNote(vox, {
    x0: 54, z0: 41, w: 13, h: 12,
    hi: C.RED_HI, core: C.RED_CORE, shade: C.RED_SHADE,
    textCol: C.BOARD_HI, icon: 'alert',
  });

  // Bold crimson red REWORK ARROW arcing UP and BACK from TEST (ix = 60, z = 73) over divider to DOING (ix = 39, z = 69)
  const arcPts = [
    [60, 73],
    [59, 76],
    [55, 79],
    [49, 79],
    [43, 77],
    [40, 74],
    [39, 69],
  ];
  for (let i = 0; i < arcPts.length - 1; i++) {
    drawBoardLine(vox, arcPts[i][0], arcPts[i][1], arcPts[i + 1][0], arcPts[i + 1][1], 20, C.RED_CORE, 2);
  }
  // Bold crimson arrowhead pointing cleanly down into DOING card at (39, 67)
  drawBoardLine(vox, 39, 67, 35, 72, 20, C.RED_CORE, 2);
  drawBoardLine(vox, 39, 67, 43, 72, 20, C.RED_CORE, 2);
  setVox(vox, 39, 20, 67, C.RED_SHADE);
  setVox(vox, 49, 20, 78, C.RED_SHADE);

  // Column 3: DONE — 1 small earlier finished card (shows sprint isn't done yet!)
  drawStickyNote(vox, {
    x0: 74, z0: 63, w: 12, h: 10,
    hi: C.GRN_HI, core: C.GRN_CORE, shade: C.GRN_SHADE,
    textCol: C.BOARD_HI, icon: 'check',
  });

  return vox;
}

/**
 * State 4: `approved` — All task stickies moved proudly into DONE (turned vivid emerald green!)
 * with a celebratory gold star & bold green checkmark sketched across the clear board!
 */
function buildApprovedState() {
  const vox = createVolume();
  buildBaseWhiteboard(vox, { approvedMode: true });

  // Celebratory GOLD 5-POINT STAR sketched cleanly in TODO/left area (center ix = 22, z = 60)
  drawGoldStar(vox, 22, 60, 10.5, 4.4, 20);

  // Tiny gold sparkle crosses around the star & checkmark for joyful celebratory punch
  const sparkles = [
    [14, 73, C.YEL_CORE],
    [34, 73, C.YEL_CORE],
    [63, 75, C.YEL_CORE],
    [33, 45, C.GRN_CORE],
  ];
  for (const [sx, sz, sc] of sparkles) {
    setVox(vox, sx, 20, sz, C.YEL_HI);
    setVox(vox, sx - 1, 20, sz, sc);
    setVox(vox, sx + 1, 20, sz, sc);
    setVox(vox, sx, 20, sz - 1, sc);
    setVox(vox, sx, 20, sz + 1, sc);
  }

  // Celebratory BOLD EMERALD GREEN CHECKMARK sketched boldly across DOING & TEST (ix = 38..64, z = 47..72)
  // First draw deep emerald shadow 1px down-right, then vibrant emerald stroke on top!
  drawBoardLine(vox, 39, 57, 47, 48, 20, C.GRN_SHADE, 3);
  drawBoardLine(vox, 47, 48, 64, 69, 20, C.GRN_SHADE, 3);
  drawBoardLine(vox, 38, 58, 46, 49, 20, C.GRN_CORE, 3);
  drawBoardLine(vox, 46, 49, 63, 70, 20, C.GRN_CORE, 3);
  // Crisp sunlit emerald highlight ridge along upper edge of checkmark
  drawBoardLine(vox, 38, 59, 46, 51, 20, C.GRN_HI, 1);
  drawBoardLine(vox, 47, 51, 63, 71, 20, C.GRN_HI, 1);

  // Column 3: DONE (ix = 71..89) — ALL task stickies stacked proudly in vivid EMERALD GREEN!
  drawStickyNote(vox, {
    x0: 74, z0: 68, w: 12, h: 11,
    hi: C.GRN_HI, core: C.GRN_CORE, shade: C.GRN_SHADE,
    textCol: C.BOARD_HI, icon: 'check',
  });
  drawStickyNote(vox, {
    x0: 73, z0: 54, w: 12, h: 11,
    hi: C.GRN_HI, core: C.GRN_CORE, shade: C.GRN_SHADE,
    textCol: C.BOARD_HI, icon: 'check',
  });
  drawStickyNote(vox, {
    x0: 75, z0: 40, w: 12, h: 11,
    hi: C.GRN_HI, core: C.GRN_CORE, shade: C.GRN_SHADE,
    textCol: C.BOARD_HI, icon: 'check',
  });

  return vox;
}

buildPropAsset({
  rootDir: ROOT_DIR,
  id: 'kanban_whiteboard',
  title: 'Standing Sprint Kanban Whiteboard',
  accentHex: '#26c46a',
  accentBorderHex: '#80f29a',
  voxW: VOX_W,
  voxL: VOX_L,
  voxH: VOX_H,
  canvasW: 256,
  canvasH: 176,
  pyBase: 95,
  palSpec: PAL,
  states: {
    empty:         [buildEmptyState()],
    sprint_active: [buildSprintActiveState()],
    rework_alert:  [buildReworkAlertState()],
    approved:      [buildApprovedState()],
  },
  defaultState: 'sprint_active',
  minCluster: 6,
  shadowStyle: 'ground',
  sliceZs: [2, 16, 31, 63, 86],
  sliceNames: ['WHEELS', 'XBAR', 'TRAY', 'BOARD', 'HEADER'],
  checkSymmetry: true,
  buildViewer: true,
});
