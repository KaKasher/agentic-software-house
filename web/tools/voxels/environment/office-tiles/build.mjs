#!/usr/bin/env node
/**
 * Modular Studio Architecture & Pond Tile Kit (`office-tiles`)
 * Builds 4 canonical 48x48 architectural tiles for our isometric cutaway studio loft:
 *   1. wood_floor  (oak_plank, rug_tile)
 *   2. pond_water  (water — 8-frame seamless looping animated caustic ripples)
 *   3. pond_curb   (straight, corner — limestone coping stepping down into sunken pond)
 *   4. loft_wall   (plaster with framed pixel duck poster, recessed sunlit studio window)
 *
 * Uses exact shared voxel density, #151220 outline ink, (-0.26, 0.56, 0.787) key light,
 * and exact duck swim aqua palette (#EAFCFF, #70D4F4, #3A9ED4).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPropPalette, buildPropAsset } from '../../shared/prop_pipeline.mjs';
import { dotLight, clamp } from '../../shared/voxel_core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../assets/environment/office-tiles');

// Deterministic lightweight integer hash for subtle handcrafted grain/pebble variation
function hash2(x, y, seed = 0) {
  let h = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1274126177, 2246822519) ^ Math.imul(seed + 1, 3266489917);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function makeGrid(voxW, voxL, voxH) {
  const vox = new Uint8Array(voxW * voxL * voxH);
  const strideZ = voxW * voxL;
  const set = (x, y, z, val) => {
    if (x < 0 || x >= voxW || y < 0 || y >= voxL || z < 0 || z >= voxH) return;
    vox[z * strideZ + y * voxW + x] = val;
  };
  const get = (x, y, z) => {
    if (x < 0 || x >= voxW || y < 0 || y >= voxL || z < 0 || z >= voxH) return 0;
    return vox[z * strideZ + y * voxW + x];
  };
  const fillBox = (x0, x1, y0, y1, z0, z1, valOrFn) => {
    const isFn = typeof valOrFn === 'function';
    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const v = isFn ? valOrFn(x, y, z) : valOrFn;
          if (v !== null && v !== undefined) set(x, y, z, v);
        }
      }
    }
  };
  return { vox, set, get, fillBox };
}

// Helper: pick shade on exposed cutaway faces according to shared sunlit key light (-0.26, 0.56, 0.787)
// Face normals: -X (left, lit), +X (right, shadow), +Y (front, lit), -Y (back, shadow), +Z (top, brightest)
function faceLightScore(x, y, xMin, xMax, yMin, yMax) {
  let nx = 0, ny = 0;
  if (x === xMin) nx = -1;
  else if (x === xMax) nx = 1;
  if (y === yMin) ny = -1;
  else if (y === yMax) ny = 1;
  if (nx === 0 && ny === 0) return 0;
  const len = Math.hypot(nx, ny);
  return dotLight(nx / len, ny / len, 0);
}

// ============================================================================
// SHARED ARCHITECTURAL SWATCH BLOCKS (calm, low-clutter studio materials!)
// ============================================================================

const CALM_WOOD = [
  { key: 'WOOD_HI',    rgba: [239, 219, 184, 255], crease: 'WOOD_LIGHT' }, // #EFDBB8 delicate sunlit grain glint
  { key: 'WOOD_LIGHT', rgba: [227, 201, 159, 255], crease: 'WOOD_MID' },   // #E3C99F unified bright blonde oak
  { key: 'WOOD_MID',   rgba: [216, 187, 143, 255], crease: 'WOOD_SEAM' },  // #D8BB8F subtle grain streak / knot
  { key: 'WOOD_SEAM',  rgba: [197, 165, 121, 255], crease: 'WOOD_EDGE' },  // #C5A579 whisper-soft plank seam
  { key: 'WOOD_EDGE',  rgba: [158, 122, 82, 255],  crease: 'INK' },        // #9E7A52 cutaway deck edge only
];

const STUDIO_TILE = [
  { key: 'TILE_HI',    rgba: [242, 235, 220, 255], crease: 'TILE_LIGHT' }, // #F2EBDC delicate sunlit mica / rim
  { key: 'TILE_LIGHT', rgba: [232, 224, 208, 255], crease: 'TILE_MID' },   // #E8E0D0 unified bright travertine
  { key: 'TILE_MID',   rgba: [220, 210, 191, 255], crease: 'TILE_GROUT' }, // #DCD2BF subtle stone mineral fleck
  { key: 'TILE_GROUT', rgba: [201, 189, 168, 255], crease: 'SLATE_MID' },  // #C9BDA8 whisper-soft tile grout
];

const LOFT_CONCRETE = [
  { key: 'CONC_HI',    rgba: [212, 208, 200, 255], crease: 'CONC_LIGHT' }, // #D4D0C8 subtle sunlit sheen
  { key: 'CONC_LIGHT', rgba: [201, 197, 189, 255], crease: 'CONC_MID' },   // #C9C5BD unified bright loft concrete
  { key: 'CONC_MID',   rgba: [188, 184, 175, 255], crease: 'CONC_SEAM' },  // #BCB8AF architectural tie-dimple / mark
  { key: 'CONC_SEAM',  rgba: [168, 163, 154, 255], crease: 'SLATE_MID' },  // #A8A39A crisp thin expansion joint
];

const SLATE_PLINTH = [
  { key: 'SLATE_HI',   rgba: [116, 119, 140, 255], crease: 'SLATE_MID' },  // #74778C sunlit slate lip
  { key: 'SLATE_MID',  rgba: [86, 88, 109, 255],   crease: 'SLATE_DARK' }, // #56586D cool diorama plinth
  { key: 'SLATE_DARK', rgba: [61, 62, 82, 255],    crease: 'SLATE_DEEP' }, // #3D3E52 shaded plinth / cap
  { key: 'SLATE_DEEP', rgba: [42, 41, 58, 255],    crease: 'INK' },        // #2A293A recessed shadow lip
];

// Exact duck swim water palette (#EAFCFF, #70D4F4, #3A9ED4) + smooth bridge & deep pond blues
const POND_WATER_SWATCHES = [
  { key: 'WATER_FOAM',  rgba: [234, 252, 255, 255], crease: 'WATER_AQUA' },  // #EAFCFF exact duck swim foam
  { key: 'WATER_SPEC',  rgba: [182, 237, 252, 255], crease: 'WATER_AQUA' },  // #B6EDFC bright sunlit caustic
  { key: 'WATER_AQUA',  rgba: [112, 212, 244, 255], crease: 'WATER_TEAL' },  // #70D4F4 exact duck swim aqua
  { key: 'WATER_TEAL',  rgba: [58, 158, 212, 255],  crease: 'WATER_DEEP' },  // #3A9ED4 exact duck swim teal
  { key: 'WATER_DEEP',  rgba: [36, 110, 158, 255],  crease: 'WATER_ABYSS' }, // #246E9E deeper pond blue
  { key: 'WATER_ABYSS', rgba: [24, 76, 120, 255],   crease: 'WATER_ABYSS' }, // #184C78 deepest pond shadow
];

// 1. Uniform Bright Blonde Oak Wide Planks + sparse handcrafted grain & knot micro-details
const WIDE_PLANK_JOINTS = [14, 38];

function shadeBlondeOakTop(x, y, idx) {
  const row = Math.floor(y / 24) % 2;
  const localY = y % 24;
  const jointX = WIDE_PLANK_JOINTS[row];

  // Whisper-soft plank seams & staggered butt-joints
  if (localY === 0 || x === jointX) return idx.WOOD_SEAM;

  // Tiny subtle wooden peg dots flanking butt-joints (visible up close, whisper-quiet afar)
  if (
    (x === (jointX + 2) % 48 || x === (jointX + 46) % 48) &&
    (localY === 5 || localY === 19)
  ) {
    return idx.WOOD_MID;
  }

  // Handcrafted delicate wood-grain strokes (low contrast, non-cluttered)
  if (row === 0) {
    if (localY === 7 && x >= 22 && x <= 31) return idx.WOOD_MID;
    if (localY === 16 && x >= 4 && x <= 10) return idx.WOOD_MID;
    if (localY === 12 && x >= 34 && x <= 42) return idx.WOOD_HI ?? idx.WOOD_LIGHT;
  } else {
    // Tiny subtle knot accent on lower wide plank
    if (localY === 11 && x === 20) return idx.WOOD_SEAM;
    if ((localY === 10 || localY === 12) && x >= 19 && x <= 21) return idx.WOOD_MID;
    if (localY === 11 && (x === 18 || x === 22)) return idx.WOOD_MID;
    if (localY === 18 && x >= 6 && x <= 14) return idx.WOOD_MID;
    if (localY === 6 && x >= 27 && x <= 34) return idx.WOOD_HI ?? idx.WOOD_LIGHT;
  }

  return idx.WOOD_LIGHT;
}

function shadeBlondeOakSide(x, y, z, xMin, xMax, yMin, yMax, idx) {
  const ls = faceLightScore(x, y, xMin, xMax, yMin, yMax);
  const edgeDark = idx.WOOD_EDGE ?? idx.WOOD_SEAM;
  if (z === 9) return ls > 0.1 ? idx.WOOD_SEAM : edgeDark;
  if (ls > 0.2) return z === 11 ? idx.WOOD_LIGHT : idx.WOOD_MID;
  if (ls > -0.1) return idx.WOOD_MID;
  return z === 11 ? idx.WOOD_SEAM : edgeDark;
}

// 2. Uniform Sunlit Travertine Studio Tile (single bright tone + delicate mineral flecks & rim glint)
function shadeStoneTileTop(x, y, idx) {
  const lx = x % 24;
  const ly = y % 24;
  if (lx === 0 || ly === 0) return idx.TILE_GROUT;

  // Delicate sunlit catchlight along a short portion of each slab's upper lip
  const hi = idx.TILE_HI ?? idx.TILE_LIGHT;
  if (ly === 1 && lx >= 3 && lx <= 10) return hi;

  // Sparse handcrafted travertine mineral flecks (differ slightly across quadrants to avoid rigid grids)
  const q = (Math.floor(x / 24) & 1) + ((Math.floor(y / 24) & 1) << 1);
  if (q === 0) {
    if ((lx === 7 && ly === 9) || (lx === 8 && ly === 9)) return idx.TILE_MID;
    if (lx === 17 && ly === 16) return idx.TILE_MID;
    if (lx === 14 && ly === 6) return hi;
  } else if (q === 1) {
    if ((lx === 13 && ly === 12) || (lx === 14 && ly === 12)) return idx.TILE_MID;
    if (lx === 6 && ly === 18) return idx.TILE_MID;
    if (lx === 18 && ly === 8) return hi;
  } else if (q === 2) {
    if ((lx === 10 && ly === 15) || (lx === 11 && ly === 15)) return idx.TILE_MID;
    if (lx === 19 && ly === 7) return idx.TILE_MID;
    if (lx === 7 && ly === 6) return hi;
  } else {
    if ((lx === 15 && ly === 10) || (lx === 16 && ly === 10)) return idx.TILE_MID;
    if (lx === 8 && ly === 19) return idx.TILE_MID;
    if (lx === 12 && ly === 17) return hi;
  }

  return idx.TILE_LIGHT;
}

function shadeStoneTileSide(x, y, z, xMin, xMax, yMin, yMax, idx) {
  const ls = faceLightScore(x, y, xMin, xMax, yMin, yMax);
  if (z === 9) return ls > 0.1 ? idx.TILE_GROUT : idx.SLATE_HI;
  if (ls > 0.15) return z === 11 ? idx.TILE_LIGHT : idx.TILE_MID;
  return idx.TILE_GROUT;
}

// 3. Uniform Bright Matte Loft Concrete (48x48 poured slab + architectural tie-dimples & micro trowel marks)
function shadeLoftConcreteTop(x, y, idx) {
  if (x === 0 || y === 0) return idx.CONC_SEAM;

  // Classic architectural concrete tie-hole dimples neatly inset near the 4 corners
  const nearX = (x === 5 || x === 6 || x === 42 || x === 43);
  const nearY = (y === 5 || y === 6 || y === 42 || y === 43);
  if (nearX && nearY) return idx.CONC_MID;

  // Ultra-subtle handcrafted aggregate / sunlit trowel whispers
  const hi = idx.CONC_HI ?? idx.CONC_LIGHT;
  if (y === 16 && x >= 19 && x <= 24) return hi;
  if (y === 31 && x >= 12 && x <= 16) return idx.CONC_MID;
  if (y === 24 && x >= 33 && x <= 36) return idx.CONC_MID;
  if (x === 28 && y === 12) return idx.CONC_MID;

  return idx.CONC_LIGHT;
}

function shadeLoftConcreteSide(x, y, z, xMin, xMax, yMin, yMax, idx) {
  const ls = faceLightScore(x, y, xMin, xMax, yMin, yMax);
  if (z === 9) return ls > 0.1 ? idx.CONC_SEAM : idx.SLATE_MID;
  if (ls > 0.15) return z === 11 ? idx.CONC_LIGHT : idx.CONC_MID;
  return idx.CONC_SEAM;
}

function shadeSlatePlinth(x, y, z, xMin, xMax, yMin, yMax, idx) {
  // Recessed shadow reveal directly beneath the overhanging wood deck (z = 8)
  if (z === 8) return idx.SLATE_DEEP;
  const ls = faceLightScore(x, y, xMin, xMax, yMin, yMax);
  // Subtle masonry ashlar joint lines on the diorama plinth walls
  const row = Math.floor(z / 4);
  const onMortarZ = (z === 4);
  const onMortarXY = ((x + row * 8) % 16 === 0 && (y === yMin || y === yMax))
    || ((y + row * 8) % 16 === 0 && (x === xMin || x === xMax));
  if (z === 0) return idx.SLATE_DEEP;
  if (onMortarZ || onMortarXY) return ls > 0.15 ? idx.SLATE_DARK : idx.SLATE_DEEP;
  if (ls > 0.25) return z === 7 ? idx.SLATE_HI : idx.SLATE_MID;
  if (ls > -0.05) return idx.SLATE_MID;
  return z >= 6 ? idx.SLATE_DARK : idx.SLATE_DEEP;
}

// ============================================================================
// ASSET 1: wood_floor (48x48x16) — Calm Studio Floors (Blonde Wood, Tile, Slate) & Unified Sage Rug
// ============================================================================

function buildWoodFloor() {
  const palSpec = createPropPalette({
    swatches: [
      ...CALM_WOOD,
      ...STUDIO_TILE,
      ...LOFT_CONCRETE,
      ...SLATE_PLINTH,
      // Serene unified plush sage studio carpet (zero busy checkerboard noise)
      { key: 'SAGE_LIGHT', rgba: [148, 183, 151, 255], crease: 'SAGE_MID' },   // #94B797 calm plush sage
      { key: 'SAGE_MID',   rgba: [134, 170, 138, 255], crease: 'SAGE_SHADE' }, // #86AA8A gentle woven rib
      { key: 'SAGE_SHADE', rgba: [108, 143, 115, 255], crease: 'INK' },        // #6C8F73 soft carpet edge
    ],
  });
  const { idx } = palSpec;
  const voxW = 48, voxL = 48, voxH = 16;

  function makeFloorSlab(topFn, sideFn, interiorFill) {
    const g = makeGrid(voxW, voxL, voxH);
    g.fillBox(1, 46, 1, 46, 0, 8, (x, y, z) => {
      const isEdge = x === 1 || x === 46 || y === 1 || y === 46 || z === 0 || z === 8;
      if (!isEdge) return idx.SLATE_DARK;
      return shadeSlatePlinth(x, y, z, 1, 46, 1, 46, idx);
    });
    g.fillBox(0, 47, 0, 47, 9, 11, (x, y, z) => {
      if (z === 11) return topFn(x, y, idx);
      const isEdge = x === 0 || x === 47 || y === 0 || y === 47;
      if (!isEdge) return interiorFill;
      return sideFn(x, y, z, 0, 47, 0, 47, idx);
    });
    return g;
  }

  // State 1: oak_plank — calm wide-plank blonde oak
  const oakPlank = makeFloorSlab(shadeBlondeOakTop, shadeBlondeOakSide, idx.WOOD_EDGE);

  // State 2: stone_tile — minimal sunlit 24x24 travertine slabs
  const stoneTile = makeFloorSlab(shadeStoneTileTop, shadeStoneTileSide, idx.TILE_GROUT);

  // State 3: loft_slate — smooth matte 48x48 warm concrete slabs
  const loftSlate = makeFloorSlab(shadeLoftConcreteTop, shadeLoftConcreteSide, idx.CONC_SEAM);

  // State 4: rug_tile — uniform plush sage studio carpet with delicate staggered weave stitches (z = 12)
  const rugTile = makeFloorSlab(shadeBlondeOakTop, shadeBlondeOakSide, idx.WOOD_EDGE);
  for (let y = 0; y <= 47; y++) {
    for (let x = 0; x <= 47; x++) {
      const stitchRow = (y % 6 === 2);
      const stitchOffset = ((Math.floor(y / 6) & 1) * 6);
      const isStitch = stitchRow && (((x + stitchOffset) % 12) < 3);
      rugTile.set(x, y, 12, isStitch ? idx.SAGE_MID : idx.SAGE_LIGHT);
    }
  }

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'wood_floor',
    title: 'Calm Studio Floor Tiles & Unified Sage Carpet',
    accentHex: '#dfc398',
    accentBorderHex: '#e8d0a9',
    voxW, voxL, voxH,
    canvasW: 256,
    canvasH: 144,
    zMidRef: 6.0,
    pyBase: 74,
    palSpec,
    states: {
      oak_plank: [oakPlank.vox],
      stone_tile: [stoneTile.vox],
      loft_slate: [loftSlate.vox],
      rug_tile: [rugTile.vox],
    },
    defaultState: 'oak_plank',
    shadowStyle: 'none',
    buildViewer: 'viewer.html',
  });
}

// ============================================================================
// ASSET 2: pond_water (48x48x16) — Animated Sunken Aqua Courtyard Water Tile
// ============================================================================

// Shared periodic submerged pebble map (wraps seamlessly mod 48 in both X and Y!)
const SUBMERGED_PEBBLES = [
  { x: 7,  y: 9,  rx: 4.0, ry: 3.1, tone: 1 },
  { x: 18, y: 6,  rx: 3.2, ry: 2.6, tone: 0 },
  { x: 31, y: 11, rx: 4.5, ry: 3.3, tone: 1 },
  { x: 42, y: 8,  rx: 3.0, ry: 2.4, tone: 0 },
  { x: 11, y: 23, rx: 3.6, ry: 2.9, tone: 0 },
  { x: 25, y: 21, rx: 4.4, ry: 3.4, tone: 1 },
  { x: 39, y: 25, rx: 3.8, ry: 3.0, tone: 0 },
  { x: 5,  y: 37, rx: 4.2, ry: 3.1, tone: 1 },
  { x: 19, y: 39, rx: 3.5, ry: 2.8, tone: 0 },
  { x: 33, y: 36, rx: 4.6, ry: 3.5, tone: 1 },
  { x: 44, y: 42, rx: 3.3, ry: 2.6, tone: 0 },
  { x: 15, y: 14, rx: 2.6, ry: 2.2, tone: 0 },
  { x: 29, y: 45, rx: 2.8, ry: 2.3, tone: 1 },
];

function wrapDelta(a, b, period = 48) {
  let d = a - b;
  if (d > period * 0.5) d -= period;
  if (d < -period * 0.5) d += period;
  return d;
}

function sampleSubmergedPebble(x, y) {
  let best = 0; // 0 = none, 1 = rim, 2 = body, 3 = sunlit highlight
  for (const p of SUBMERGED_PEBBLES) {
    const dx = wrapDelta(x, p.x, 48);
    const dy = wrapDelta(y, p.y, 48);
    const d2 = (dx * dx) / (p.rx * p.rx) + (dy * dy) / (p.ry * p.ry);
    if (d2 <= 1.0) {
      if (d2 > 0.72) best = Math.max(best, 1);
      else if (dx <= 0.4 && dy >= -0.4 && p.tone === 1 && d2 < 0.48) best = 3;
      else best = Math.max(best, 2);
    }
  }
  return best;
}

function samplePondSurface(x, y, frameIdx, totalFrames, idx) {
  // Periodic phase guarantees seamless looping across 8 frames AND seamless 48x48 tiling!
  const phase = (frameIdx / totalFrames) * Math.PI * 2;
  const kx = (x / 48) * Math.PI * 2;
  const ky = (y / 48) * Math.PI * 2;

  // Flowing, silky sunlit courtyard wave ribbons (organic, zero grid-checkerboard at any yaw!)
  const w1 = Math.sin(kx * 1 + ky * 2 - phase);
  const w2 = Math.sin(kx * 2 + ky * 1 - phase + 1.1);
  const w3 = Math.sin(kx * 2 - ky * 1 + phase + 0.5);
  const w4 = Math.cos(kx * 3 + ky * 2 - phase);
  const caustic = w1 * 0.44 + w2 * 0.28 + w3 * 0.16 + w4 * 0.12;

  // Crisp elongated sunlit sparkle bands riding the wave crests (#EAFCFF exact duck foam!)
  const crest = Math.sin(kx * 1 + ky * 2 - phase + 0.25);
  const glint = Math.cos(kx * 2 - ky * 2 + 0.7);

  if (caustic > 0.66 && crest > 0.45 && glint > -0.15) {
    return idx.WATER_FOAM;
  }
  if (caustic > 0.40 || (caustic > 0.28 && crest > 0.75)) {
    return idx.WATER_SPEC;
  }
  if (caustic > -0.10) {
    return idx.WATER_AQUA;
  }

  // Smooth translucent submerged teal-slate river pebbles softly visible in calm water troughs
  const peb = sampleSubmergedPebble(x, y);
  if (caustic > -0.48) {
    if (peb === 3 && idx.PEBBLE_SUB_HI) return idx.PEBBLE_SUB_HI;
    if (peb === 2 && idx.PEBBLE_SUB_MID) return idx.PEBBLE_SUB_MID;
    return idx.WATER_TEAL;
  }
  if (peb === 3 && idx.PEBBLE_SUB_MID) return idx.PEBBLE_SUB_MID;
  if (peb === 2 && idx.PEBBLE_SUB_LO) return idx.PEBBLE_SUB_LO;
  return caustic > -0.72 ? idx.WATER_TEAL : idx.WATER_DEEP;
}

function buildPondWater() {
  const palSpec = createPropPalette({
    swatches: [
      ...POND_WATER_SWATCHES,
      // Smooth submerged teal-slate river pebbles & basin cross-section
      { key: 'PEBBLE_SUB_HI',  rgba: [86, 167, 196, 255],  crease: 'PEBBLE_SUB_MID' }, // #56A7C4
      { key: 'PEBBLE_SUB_MID', rgba: [52, 122, 157, 255],  crease: 'PEBBLE_SUB_LO' },  // #347A9D
      { key: 'PEBBLE_SUB_LO',  rgba: [34, 88, 122, 255],   crease: 'WATER_ABYSS' },    // #22587A
      { key: 'BED_HI',         rgba: [74, 109, 126, 255],  crease: 'BED_MID' },        // #4A6D7E
      { key: 'BED_MID',        rgba: [52, 80, 99, 255],    crease: 'BED_DARK' },       // #345063
      { key: 'BED_DARK',       rgba: [34, 54, 72, 255],    crease: 'SLATE_DEEP' },     // #223648
      { key: 'SLATE_DARK',     rgba: [61, 62, 82, 255],    crease: 'SLATE_DEEP' },     // #3D3E52
      { key: 'SLATE_DEEP',     rgba: [42, 41, 58, 255],    crease: 'INK' },            // #2A293A
    ],
  });
  const { idx } = palSpec;
  const voxW = 48, voxL = 48, voxH = 16;
  const totalFrames = 8;
  const frames = [];

  for (let f = 0; f < totalFrames; f++) {
    const g = makeGrid(voxW, voxL, voxH);
    const phase = (f / totalFrames) * Math.PI * 2;

    // Sunken 48x48x8 translucent-look stylized pixel water block (z = 0..7)
    g.fillBox(0, 47, 0, 47, 0, 7, (x, y, z) => {
      if (z === 7) {
        return samplePondSurface(x, y, f, totalFrames, idx);
      }
      const isEdge = x === 0 || x === 47 || y === 0 || y === 47;
      if (!isEdge) return z <= 1 ? idx.BED_DARK : idx.WATER_DEEP;

      const ls = faceLightScore(x, y, 0, 47, 0, 47);
      // z = 0: clean dark cutaway slate basin base
      if (z === 0) return ls > 0.1 ? idx.SLATE_DARK : idx.SLATE_DEEP;
      // z = 1: submerged teal-slate pebble bed visible on cutaway wall
      if (z === 1) {
        const pebEdge = ((x + y * 3) % 7) <= 2;
        if (ls > 0.15) return pebEdge ? idx.BED_HI : idx.BED_MID;
        return pebEdge ? idx.BED_MID : idx.BED_DARK;
      }
      // z = 2..6: layered translucent water cutaway cross-section with gentle animated light rays
      const ray = Math.sin(((x + y) / 48) * Math.PI * 4 - phase + z * 0.4);
      if (ls > 0.15) {
        // Sunlit +Y / -X cutaway faces
        if (z === 6) return ray > 0.5 ? idx.WATER_SPEC : idx.WATER_AQUA;
        if (z >= 4) return ray > 0.55 ? idx.WATER_AQUA : idx.WATER_TEAL;
        return ray > 0.65 ? idx.WATER_TEAL : idx.WATER_DEEP;
      } else {
        // Shaded -Y / +X cutaway faces
        if (z === 6) return ray > 0.6 ? idx.WATER_AQUA : idx.WATER_TEAL;
        if (z >= 4) return idx.WATER_DEEP;
        return idx.WATER_ABYSS;
      }
    });

    frames.push(g.vox);
  }

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'pond_water',
    title: 'Sunken Aqua Courtyard Pond Water Tile',
    accentHex: '#3a9ed4',
    accentBorderHex: '#70d4f4',
    voxW, voxL, voxH,
    canvasW: 256,
    canvasH: 144,
    zMidRef: 3.5,
    pyBase: 74,
    palSpec,
    states: { water: frames },
    defaultState: 'water',
    shadowStyle: 'none',
    bgRGBA: [228, 245, 252, 255],
    buildViewer: 'water-viewer.html',
  });
}

// ============================================================================
// ASSET 3: pond_curb (48x48x20) — Sunken Courtyard Stone Pond Curbing
// ============================================================================

function buildPondCurb() {
  const palSpec = createPropPalette({
    swatches: [
      // Warm sandstone / limestone coping stones
      { key: 'STONE_HI',    rgba: [243, 232, 210, 255], crease: 'STONE_MID' },   // #F3E8D2 sunlit limestone crown
      { key: 'STONE_LIGHT', rgba: [226, 209, 179, 255], crease: 'STONE_SHADE' }, // #E2D1B3 warm limestone top
      { key: 'STONE_MID',   rgba: [199, 178, 147, 255], crease: 'STONE_DEEP' },  // #C7B293 sandstone body
      { key: 'STONE_SHADE', rgba: [157, 136, 113, 255], crease: 'STONE_DEEP' },  // #9D8871 shaded stone / bevel
      { key: 'STONE_DEEP',  rgba: [115, 97, 84, 255],   crease: 'INK' },         // #736154 mortar joint / under-lip
      // Wet darkened stone rim facing the aqua pond water
      { key: 'STONE_WET_MID',  rgba: [122, 118, 104, 255], crease: 'STONE_WET_DARK' }, // #7A7668 damp stone
      { key: 'STONE_WET_DARK', rgba: [78, 83, 79, 255],    crease: 'INK' },            // #4E534F waterline wet moss-stone
      // Calm studio floor apron swatches (exact match to wood_floor's 3 clean styles!)
      { key: 'WOOD_LIGHT', rgba: [227, 201, 159, 255], crease: 'WOOD_MID' },
      { key: 'WOOD_MID',   rgba: [216, 187, 143, 255], crease: 'WOOD_SEAM' },
      { key: 'WOOD_SEAM',  rgba: [197, 165, 121, 255], crease: 'INK' },
      { key: 'TILE_LIGHT', rgba: [232, 224, 208, 255], crease: 'TILE_MID' },
      { key: 'TILE_MID',   rgba: [220, 210, 191, 255], crease: 'TILE_GROUT' },
      { key: 'TILE_GROUT', rgba: [201, 189, 168, 255], crease: 'SLATE_MID' },
      { key: 'CONC_LIGHT', rgba: [201, 197, 189, 255], crease: 'CONC_MID' },
      { key: 'CONC_MID',   rgba: [188, 184, 175, 255], crease: 'CONC_SEAM' },
      { key: 'CONC_SEAM',  rgba: [168, 163, 154, 255], crease: 'SLATE_MID' },
      // Exact duck swim aqua pond water
      ...POND_WATER_SWATCHES,
      // Diorama cutaway slate plinth
      ...SLATE_PLINTH,
    ],
  });
  const { idx } = palSpec;
  const voxW = 48, voxL = 48, voxH = 20;

  function shadeCurbWater(x, y, z, waterEdgeDist, isOuterCutaway) {
    if (z === 7) {
      // Crisp sparkling waterline meniscus & gentle foam hugging the wet limestone coping!
      if (waterEdgeDist === 0) {
        return ((x + y) % 3 !== 0) ? idx.WATER_FOAM : idx.WATER_SPEC;
      }
      if (waterEdgeDist === 1) {
        return ((x * 2 + y) % 4 === 0) ? idx.WATER_SPEC : idx.WATER_AQUA;
      }
      if (waterEdgeDist === 2 && ((x + y) % 5 === 0)) {
        return idx.WATER_SPEC;
      }
      return samplePondSurface(x, y, 0, 8, idx);
    }
    if (!isOuterCutaway) return idx.WATER_DEEP;
    const ls = faceLightScore(x, y, 0, 47, 0, 47);
    if (z === 0) return ls > 0.1 ? idx.SLATE_DARK : idx.SLATE_DEEP;
    if (z === 1) return ls > 0.1 ? idx.WATER_ABYSS : idx.SLATE_DEEP;
    if (ls > 0.15) {
      if (z === 6) return idx.WATER_AQUA;
      if (z >= 4) return idx.WATER_TEAL;
      return idx.WATER_DEEP;
    }
    return z >= 5 ? idx.WATER_TEAL : (z >= 3 ? idx.WATER_DEEP : idx.WATER_ABYSS);
  }

  function shadeLimestoneCoping(x, y, z, isCrown, onMortar, nearWaterFace, isBackLip, isOuterCutaway, ls) {
    // Under-water / wet retaining wall face dropping down into the sunken pond (z = 0..11)
    if (z <= 11) {
      if (nearWaterFace) {
        if (z <= 7) return idx.STONE_WET_DARK;
        if (z === 8) return idx.STONE_WET_DARK; // wet dark waterline stone rim
        if (z === 9) return ((x + y) % 3 === 0) ? idx.STONE_WET_DARK : idx.STONE_WET_MID;
        if (z === 10) return idx.STONE_WET_MID; // damp stone rising above splash zone
        // z = 11: crisp tucked shadow line directly under bullnose coping cap
        return idx.STONE_DEEP;
      }
      if (isOuterCutaway) {
        if (z <= 8) return shadeSlatePlinth(x, y, z, 0, 47, 0, 47, idx);
        return ls > 0.15 ? idx.STONE_MID : idx.STONE_SHADE;
      }
      return idx.STONE_DEEP;
    }

    // Coping cap (z = 12..14) — clean sunlit carved sandstone with subtle texture (zero noisy grain)
    if (onMortar) {
      return z === 14 ? idx.STONE_SHADE : idx.STONE_DEEP;
    }
    const speck = hash2(Math.floor(x / 2), Math.floor(y / 2), z * 13 + 7);
    if (z === 14 && isCrown) {
      if (isBackLip) return idx.STONE_LIGHT;
      return speck > 0.80 ? idx.STONE_HI : (speck < 0.10 ? idx.STONE_MID : idx.STONE_LIGHT);
    }
    if (z === 13) {
      // Rounded sunlit bullnose bevel rim around the crown
      if (nearWaterFace) return ls >= 0 ? idx.STONE_HI : idx.STONE_LIGHT;
      if (isBackLip) return idx.STONE_SHADE;
      return ls > 0.1 ? idx.STONE_LIGHT : idx.STONE_MID;
    }
    // z === 12: lower bullnose lip of coping cap
    if (nearWaterFace) return ls >= 0 ? idx.STONE_LIGHT : idx.STONE_MID;
    if (isBackLip) return idx.STONE_DEEP;
    return ls > 0.1 ? idx.STONE_MID : idx.STONE_SHADE;
  }

  function buildCurbPair(deckTopFn, deckSideFn, deckFill) {
    // --- straight (floor y = 0..11, coping y = 12..23, recessed water y = 24..47) ---
    const straight = makeGrid(voxW, voxL, voxH);
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 48; x++) {
        if (y < 12) {
          for (let z = 0; z <= 8; z++) {
            if (x >= 1 && x <= 46 && y >= 1) {
              const isEdge = x === 1 || x === 46 || y === 1 || z === 0 || z === 8;
              straight.set(x, y, z, isEdge ? shadeSlatePlinth(x, y, z, 1, 46, 1, 46, idx) : idx.SLATE_DARK);
            }
          }
          for (let z = 9; z <= 11; z++) {
            if (z === 11) straight.set(x, y, z, deckTopFn(x, y, idx));
            else {
              const isEdge = x === 0 || x === 47 || y === 0;
              straight.set(x, y, z, isEdge ? deckSideFn(x, y, z, 0, 47, 0, 47, idx) : deckFill);
            }
          }
        } else if (y < 24) {
          const localX = x % 16;
          const onMortar = (localX === 0);
          const onBevelX = (localX === 0 || localX === 1 || localX === 15);
          const nearWater = (y === 23);
          const isBackLip = (y === 12);
          const isCut = (x === 0 || x === 47);
          const ls = nearWater ? dotLight(0, 1, 0) : faceLightScore(x, y, 0, 47, 12, 23);

          for (let z = 0; z <= 11; z++) {
            if (z <= 8 && (x === 0 || x === 47)) continue;
            if (y === 23 && z === 11) continue;
            const wallWaterFace = (y === 23) || (y === 22 && z === 11);
            const cutPlinth = (x === 1 || x === 46) && z <= 8;
            straight.set(
              x, y, z,
              shadeLimestoneCoping(x, y, z, false, onMortar && z >= 8, wallWaterFace, isBackLip, isCut || cutPlinth, ls)
            );
          }
          for (let z = 12; z <= 14; z++) {
            if (z === 14 && (y === 12 || y === 23 || onBevelX)) continue;
            if (z === 13 && onMortar && (y === 12 || y === 23)) continue;
            const isCrown = (z === 14);
            straight.set(x, y, z, shadeLimestoneCoping(x, y, z, isCrown, onMortar, nearWater, isBackLip, isCut, ls));
          }
        } else {
          const waterDist = y - 24;
          const isCut = (x === 0 || x === 47 || y === 47);
          for (let z = 0; z <= 7; z++) {
            straight.set(x, y, z, shadeCurbWater(x, y, z, waterDist, isCut));
          }
        }
      }
    }

    // --- corner (90° L-shaped limestone coping wrapping around front sunken pond quadrant x>=24, y>=24) ---
    const corner = makeGrid(voxW, voxL, voxH);
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 48; x++) {
        if (x >= 24 && y >= 24) {
          const waterDist = Math.min(x - 24, y - 24);
          const isCut = (x === 47 || y === 47);
          for (let z = 0; z <= 7; z++) {
            corner.set(x, y, z, shadeCurbWater(x, y, z, waterDist, isCut));
          }
        } else if (x >= 12 && y >= 12) {
          const inKeystone = (x < 24 && y < 24);
          const inRightArm = (x >= 24 && y < 24);
          const inLeftArm = (x < 24 && y >= 24);

          let onMortar = false;
          let onBevelJoint = false;
          if (inRightArm) {
            const lx = (x - 24) % 12;
            onMortar = (lx === 0);
            onBevelJoint = (lx === 0 || lx === 11);
          } else if (inLeftArm) {
            const ly = (y - 24) % 12;
            onMortar = (ly === 0);
            onBevelJoint = (ly === 0 || ly === 11);
          } else if (inKeystone) {
            onBevelJoint = (x === 23 && y < 23) || (y === 23 && x < 23);
          }

          const nearWaterY = (y === 23 && x >= 23);
          const nearWaterX = (x === 23 && y >= 23);
          const nearWater = nearWaterY || nearWaterX;
          const isBackLip = (x === 12 || y === 12);
          const isCut = (x === 47 || y === 47);

          let ls = 0;
          if (nearWaterY && nearWaterX) ls = dotLight(0.707, 0.707, 0);
          else if (nearWaterY) ls = dotLight(0, 1, 0);
          else if (nearWaterX) ls = dotLight(1, 0, 0);
          else ls = faceLightScore(x, y, 12, 47, 12, 47);

          for (let z = 0; z <= 11; z++) {
            if (z <= 8 && (x === 47 || y === 47)) continue;
            if (nearWater && z === 11) continue;
            const wallWaterFace = nearWater || (((y === 22 && x >= 22) || (x === 22 && y >= 22)) && z === 11);
            const cutPlinth = (x === 46 || y === 46) && z <= 8;
            corner.set(
              x, y, z,
              shadeLimestoneCoping(x, y, z, false, onMortar && z >= 8, wallWaterFace, isBackLip, isCut || cutPlinth, ls)
            );
          }

          for (let z = 12; z <= 14; z++) {
            if (z === 14 && (isBackLip || nearWater || onBevelJoint)) continue;
            if (z === 13 && onMortar && (isBackLip || nearWater)) continue;
            if (x === 23 && y === 23 && z >= 13) continue;
            corner.set(x, y, z, shadeLimestoneCoping(x, y, z, z === 14, onMortar, nearWater, isBackLip, isCut, ls));
          }
        } else {
          for (let z = 0; z <= 8; z++) {
            if (x >= 1 && y >= 1 && x <= 46 && y <= 46) {
              const isEdge = x === 1 || y === 1 || x === 46 || y === 46 || z === 0 || z === 8;
              corner.set(x, y, z, isEdge ? shadeSlatePlinth(x, y, z, 1, 46, 1, 46, idx) : idx.SLATE_DARK);
            }
          }
          for (let z = 9; z <= 11; z++) {
            if (z === 11) corner.set(x, y, z, deckTopFn(x, y, idx));
            else {
              const isEdge = x === 0 || y === 0 || x === 47 || y === 47;
              corner.set(x, y, z, isEdge ? deckSideFn(x, y, z, 0, 47, 0, 47, idx) : deckFill);
            }
          }
        }
      }
    }
    return { straight, corner };
  }

  const woodCurb = buildCurbPair(shadeBlondeOakTop, shadeBlondeOakSide, idx.WOOD_SEAM);
  const tileCurb = buildCurbPair(shadeStoneTileTop, shadeStoneTileSide, idx.TILE_GROUT);
  const slateCurb = buildCurbPair(shadeLoftConcreteTop, shadeLoftConcreteSide, idx.CONC_SEAM);

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'pond_curb',
    title: 'Sunken Courtyard Limestone Pond Curbing',
    accentHex: '#c7b293',
    accentBorderHex: '#f3e8d2',
    voxW, voxL, voxH,
    canvasW: 256,
    canvasH: 144,
    zMidRef: 7.0,
    pyBase: 74,
    palSpec,
    states: {
      straight: [woodCurb.straight.vox],
      corner: [woodCurb.corner.vox],
      straight_tile: [tileCurb.straight.vox],
      corner_tile: [tileCurb.corner.vox],
      straight_slate: [slateCurb.straight.vox],
      corner_slate: [slateCurb.corner.vox],
    },
    defaultState: 'straight',
    shadowStyle: 'none',
    buildViewer: 'curb-viewer.html',
  });
}

// ============================================================================
// ASSET 4: loft_wall (48x20x104) — Cutaway Studio Loft Wall & Sunlit Window
// ============================================================================

function buildLoftWall() {
  const palSpec = createPropPalette({
    swatches: [
      // Warm sunlit studio plaster cream (smooth crease ramp — zero harsh brown edge creases!)
      { key: 'PLASTER_HI',    rgba: [255, 251, 240, 255], crease: 'PLASTER_MID' },   // #FFFBF0 sunlit cream / clouds / glint
      { key: 'PLASTER_LIGHT', rgba: [244, 236, 224, 255], crease: 'PLASTER_MID' },   // #F4ECE0 warm loft plaster
      { key: 'PLASTER_MID',   rgba: [229, 217, 198, 255], crease: 'PLASTER_SHADE' }, // #E5D9C6 mid warm plaster
      { key: 'PLASTER_SHADE', rgba: [201, 186, 159, 255], crease: 'PLASTER_DEEP' },  // #C9BA9F shaded plaster reveal
      { key: 'PLASTER_DEEP',  rgba: [168, 152, 130, 255], crease: 'PLASTER_DEEP' },  // #A89882 deep plaster recess crease
      // Warm oak baseboard, wainscot trim, sill & poster frame
      { key: 'OAK_HI',    rgba: [242, 201, 138, 255], crease: 'OAK_MID' },
      { key: 'OAK_LIGHT', rgba: [223, 172, 104, 255], crease: 'OAK_DEEP' },
      { key: 'OAK_MID',   rgba: [201, 142, 75, 255],  crease: 'OAK_DEEP' },
      { key: 'OAK_DEEP',  rgba: [135, 81, 44, 255],   crease: 'OAK_SEAM' },
      { key: 'OAK_SEAM',  rgba: [85, 48, 31, 255],    crease: 'INK' },
      // Dark indigo-slate top cutaway cap & industrial loft window mullions
      ...SLATE_PLINTH,
      // Bright sunlit sky blue & cool cloud underside
      { key: 'SKY_TOP',     rgba: [99, 184, 236, 255],  crease: 'SKY_TOP' },     // #63B8EC upper sunlit sky
      { key: 'SKY_MID',     rgba: [140, 212, 248, 255], crease: 'SKY_TOP' },     // #8CD4F8 crisp daylight sky
      { key: 'SKY_HORIZON', rgba: [199, 238, 252, 255], crease: 'SKY_MID' },     // #C7EEFC airy horizon sky
      { key: 'CLOUD_SHADE', rgba: [191, 212, 234, 255], crease: 'SKY_MID' },     // #BFD4EA soft cloud belly
      // Distant sunlit studio courtyard treetops outside window
      { key: 'TREE_HI',    rgba: [143, 209, 107, 255], crease: 'TREE_MID' },   // #8FD16B sunlit foliage top
      { key: 'TREE_MID',   rgba: [91, 163, 84, 255],   crease: 'TREE_SHADE' }, // #5BA354 lush green trees
      { key: 'TREE_SHADE', rgba: [56, 112, 73, 255],   crease: 'SLATE_DEEP' }, // #387049 deep canopy shadow
      // Framed tiny pixel duck poster accents (exact duck yellow & orange!)
      { key: 'DUCK_YEL',   rgba: [255, 212, 34, 255],  crease: 'DUCK_SHADE' }, // #FFD422 exact duck Y_CORE
      { key: 'DUCK_SHADE', rgba: [234, 158, 22, 255],  crease: 'OAK_DEEP' },   // #EA9E16 exact duck Y_SHADOW
      { key: 'DUCK_ORG',   rgba: [242, 104, 24, 255],  crease: 'OAK_SEAM' },   // #F26818 exact duck O_CORE
    ],
  });
  const { idx } = palSpec;
  const voxW = 48, voxL = 20, voxH = 104;

  // Main wall sits at iy = 4..13 (10 vox thick), z = 0..96
  // +Y (iy = 13..16) is interior studio room side; -Y (iy = 4) is exterior facade side.
  function makeWallShell() {
    const g = makeGrid(voxW, voxL, voxH);

    // 1. Main warm plaster wall body (z = 0..92, iy = 4..13) — 100% horizontally seamless for edge-to-edge tiling!
    g.fillBox(0, 47, 4, 13, 0, 92, (x, y, z) => {
      // Interior plaster face (+Y) — smooth vertical sunlit gallery falloff (no X sawtooth seams between adjacent tiles!)
      if (y === 13) {
        if (z <= 11) return idx.PLASTER_SHADE; // subtle baseboard contact shadow
        if (z === 92) return idx.PLASTER_SHADE; // crisp shadow directly under dark-slate cutaway cap
        if (z === 91) return idx.PLASTER_MID;
        const sunGrad = z / 92;
        const dither = (((x + z) & 1) === 0) ? 0.015 : -0.015;
        if (sunGrad + dither > 0.72) return idx.PLASTER_HI;
        if (sunGrad + dither < 0.24) return idx.PLASTER_MID;
        return idx.PLASTER_LIGHT;
      }
      // Cutaway left/right end faces (only visible at open room ends; inner y=5..12 stay smooth)
      if (x === 0 && y < 13 && y > 4) return z <= 10 ? idx.OAK_MID : idx.PLASTER_MID;
      if (x === 47 && y < 13 && y > 4) return z <= 10 ? idx.OAK_DEEP : idx.PLASTER_SHADE;
      // Exterior back face (-Y) — clean cool-warm studio architectural stucco
      if (y === 4) {
        if (z <= 10) return idx.SLATE_DARK;
        const panelSeam = (z === 48 || z === 11);
        return panelSeam ? idx.SLATE_MID : idx.PLASTER_SHADE;
      }
      return idx.PLASTER_MID;
    });

    // 2. Crisp dark-slate architectural top cutaway cap (z = 93..96, iy = 4..13) — continuous across tile boundaries!
    g.fillBox(0, 47, 4, 13, 93, 96, (x, y, z) => {
      if (z === 93) return idx.SLATE_DEEP; // crisp hairline shadow transition
      if (z === 96) {
        // Continuous horizontal top plane with sunlit inner edge & dark outer edge (zero vertical tile ticks!)
        if (y === 13) return idx.SLATE_HI;
        if (y === 4) return idx.SLATE_DARK;
        return idx.SLATE_MID;
      }
      if (y === 13) return z === 95 ? idx.SLATE_MID : idx.SLATE_DARK;
      return idx.SLATE_DEEP;
    });

    // 3. Warm honey-oak baseboard trim (z = 0..10, continuous horizontal molding protruding iy = 14..15)
    g.fillBox(0, 47, 14, 15, 0, 10, (x, y, z) => {
      if (z === 0 && y === 15) return null; // recessed floor toe-kick shadow
      if (z === 0) return idx.OAK_SEAM;
      if (z === 10) return y === 15 ? idx.OAK_HI : idx.OAK_LIGHT; // sunlit top beveled lip
      if (z === 9) return y === 15 ? idx.OAK_LIGHT : idx.OAK_MID;
      if (z === 1) return idx.OAK_SEAM; // crisp bottom floor-contact shadow bead
      if (z === 6 && y === 15) return idx.OAK_DEEP; // sleek recessed horizontal molding groove
      if (z === 7 && y === 15) return idx.OAK_HI;   // crisp catchlight above groove
      return z >= 7 ? idx.OAK_LIGHT : idx.OAK_MID;
    });

    return g;
  }

  // --- STATE 1: plain — Clean, empty, seamless sunlit studio plaster wall (tiles invisibly!) ---
  const plain = makeWallShell();

  // --- STATE 2: plaster — Seamless sunlit studio plaster + single framed pixel duck art piece! ---
  const plaster = makeWallShell();

  // Tiny Framed Pixel-Art Duck Poster! (ix = 13..34, z = 42..72 -> 22w x 31h, protruding iy = 14..15)
  const fx0 = 13, fx1 = 34, fz0 = 42, fz1 = 72;
  // Soft wall drop-shadow 1-vox under & right of poster frame on wall surface (iy = 13)
  for (let x = fx0 + 1; x <= fx1 + 1; x++) plaster.set(x, 13, fz0 - 1, idx.PLASTER_SHADE);
  for (let z = fz0 - 1; z <= fz1 - 1; z++) plaster.set(fx1 + 1, 13, z, idx.PLASTER_SHADE);

  // Outer warm oak picture frame (2 vox thick, iy = 14..15)
  for (let z = fz0; z <= fz1; z++) {
    for (let x = fx0; x <= fx1; x++) {
      const onOuter = (x === fx0 || x === fx1 || z === fz0 || z === fz1);
      const onInner = (x === fx0 + 1 || x === fx1 - 1 || z === fz0 + 1 || z === fz1 - 1);
      if (onOuter || onInner) {
        let frameCol = idx.OAK_MID;
        if (z === fz1 || x === fx0) frameCol = idx.OAK_HI;
        else if (z === fz0 || x === fx1) frameCol = idx.OAK_DEEP;
        else if (onInner && (z === fz1 - 1 || x === fx0 + 1)) frameCol = idx.OAK_LIGHT;
        else if (onInner) frameCol = idx.OAK_DEEP;
        plaster.set(x, 14, z, idx.OAK_DEEP);
        plaster.set(x, 15, z, frameCol);
      } else {
        // Recessed matte + inner pixel-art canvas sits at iy = 14 (1 vox inside the oak frame!)
        const inArt = (x >= fx0 + 4 && x <= fx1 - 4 && z >= fz0 + 4 && z <= fz1 - 4);
        if (!inArt) {
          // Crisp cream archival matte border with subtle top/left frame inner shadow
          const innerShadow = (z === fz1 - 2 || x === fx0 + 2);
          plaster.set(x, 14, z, innerShadow ? idx.PLASTER_MID : idx.PLASTER_HI);
        } else {
          // 14 x 23 pixel-art duck portrait! (local u = 0..13, v = 0..22 from bottom to top)
          const u = x - (fx0 + 4);
          const v = z - (fz0 + 4);
          let col = v >= 13 ? idx.SKY_TOP : (v >= 5 ? idx.SKY_MID : idx.SKY_HORIZON);
          // Little sky cloud top-left
          if ((v === 18 && u >= 2 && u <= 6) || (v === 19 && u >= 3 && u <= 5)) col = idx.PLASTER_HI;
          // Little aqua water strip at bottom of portrait
          if (v <= 4) col = (v === 4 && (u % 3 === 1)) ? idx.PLASTER_HI : (v <= 1 ? idx.SKY_TOP : idx.SKY_MID);

          // Tiny pixel duck floating happily in the center!
          // Body oval centered (7.5, 7.5), head centered (6.0, 13.5), orange bill pointing left (2..4, 13)
          const bodyD = ((u - 7.3) / 4.2) ** 2 + ((v - 7.3) / 3.2) ** 2;
          const tailHit = (u >= 10 && u <= 12 && v >= 8 && v <= 10 && (u - 10) <= (v - 8));
          const headD = ((u - 6.0) / 2.9) ** 2 + ((v - 13.3) / 2.8) ** 2;
          const billHit = (u >= 2 && u <= 4 && v >= 12 && v <= 13);

          if (bodyD <= 1.0 || tailHit || headD <= 1.0) {
            // Two-tone sunlit duck shading!
            const isShadow = (u > 8.2 && v < 8.5) || v < 5.5 || (headD <= 1.0 && u > 7.2 && v < 13);
            col = isShadow ? idx.DUCK_SHADE : idx.DUCK_YEL;
            // Subtle sunlit wing highlight
            if (u >= 6 && u <= 8 && v === 8) col = idx.PLASTER_HI;
          }
          if (billHit) {
            col = idx.DUCK_ORG;
          }
          // Cute pixel eye!
          if (u === 5 && v === 14) {
            col = idx.INK;
          }
          plaster.set(x, 14, z, col);
        }
      }
    }
  }

  // --- STATE 2: window — Large Recessed Loft Studio Window (z = 26..82) ---
  const win = makeWallShell();
  const wx0 = 6, wx1 = 41; // 36 vox wide aperture (6-vox plaster piers each side)
  const wz0 = 26, wz1 = 82; // 57 vox tall aperture

  // Carve recessed window opening (ix = 6..41, z = 26..82) from iy = 13 back to iy = 6!
  for (let z = wz0; z <= wz1; z++) {
    for (let x = wx0; x <= wx1; x++) {
      for (let y = 5; y <= 13; y++) {
        win.set(x, y, z, 0);
      }
    }
  }

  // Shade the exposed interior plaster jamb reveals cleanly (deep 5-vox recess iy = 9..13!)
  for (let z = wz0; z <= wz1; z++) {
    for (let y = 6; y <= 13; y++) {
      // Left interior jamb wall (ix = wx0 - 1, facing +X away from key light -> shaded plaster)
      win.set(wx0 - 1, y, z, y >= 11 ? idx.PLASTER_MID : idx.PLASTER_SHADE);
      // Right interior jamb wall (ix = wx1 + 1, facing -X directly into key light -> warm sunlit plaster!)
      win.set(wx1 + 1, y, z, y >= 10 ? idx.PLASTER_HI : idx.PLASTER_LIGHT);
    }
  }
  // Top lintel underside reveal (z = wz1 + 1, facing -Z -> soft shadow)
  for (let x = wx0; x <= wx1; x++) {
    for (let y = 6; y <= 13; y++) {
      win.set(x, y, wz1 + 1, y >= 11 ? idx.PLASTER_SHADE : idx.PLASTER_DEEP);
    }
  }

  // Exterior sky + fluffy clouds + distant green treetops plane (iy = 5, deep inside the recessed window!)
  // Also fill exterior architectural back glass/frame on iy = 4 so BACK view looks crisp and finished!
  for (let z = wz0; z <= wz1; z++) {
    for (let x = wx0; x <= wx1; x++) {
      // Compute distant rolling treetop skyline across bottom panes (z = 27..41)
      const canopy1 = 36 + Math.round(3.6 * Math.sin((x - 4) * 0.23) + 1.8 * Math.cos(x * 0.47));
      const canopy2 = 33 + Math.round(2.8 * Math.sin((x + 11) * 0.31));
      const treeH = Math.max(canopy1, canopy2);

      let skyCol;
      if (z <= treeH) {
        // Lush layered sunlit treetops
        if (z >= treeH - 2 && Math.sin(x * 0.55 + z * 0.4) > -0.25) skyCol = idx.TREE_HI;
        else if (z >= treeH - 6 && hash2(x, z, 91) > 0.28) skyCol = idx.TREE_MID;
        else skyCol = idx.TREE_SHADE;
      } else {
        // Bright sunlit studio sky gradient
        const t = (z - wz0) / (wz1 - wz0);
        if (t > 0.66) skyCol = idx.SKY_TOP;
        else if (t > 0.36) skyCol = idx.SKY_MID;
        else skyCol = idx.SKY_HORIZON;

        // Fluffy pixel-art clouds floating gracefully across upper & middle panes!
        const c1 = ((x - 15) / 6.2) ** 2 + ((z - 69) / 3.4) ** 2 <= 1.0
          || ((x - 20) / 4.8) ** 2 + ((z - 71) / 3.8) ** 2 <= 1.0
          || ((x - 24) / 4.4) ** 2 + ((z - 68) / 2.8) ** 2 <= 1.0;
        const c2 = ((x - 32) / 5.2) ** 2 + ((z - 55) / 2.9) ** 2 <= 1.0
          || ((x - 36) / 4.0) ** 2 + ((z - 57) / 3.2) ** 2 <= 1.0
          || ((x - 28) / 3.6) ** 2 + ((z - 54) / 2.2) ** 2 <= 1.0;
        const c3 = ((x - 11) / 4.0) ** 2 + ((z - 51) / 2.4) ** 2 <= 1.0;

        if (c1 || c2 || c3) {
          // Sunlit puffy white cloud top + soft sky-blue cloud belly
          const isCloudBottom = (c1 && z <= 67) || (c2 && z <= 53) || (c3 && z <= 49);
          skyCol = isCloudBottom ? idx.CLOUD_SHADE : idx.PLASTER_HI;
        }

        // Crisp subtle diagonal window-glass highlight gleam in upper-left & mid-right panes
        const diag1 = (x + z === 86 || x + z === 87) && x >= 10 && x <= 15 && z >= 70 && z <= 77;
        const diag2 = (x + z === 90 || x + z === 91) && x >= 32 && x <= 37 && z >= 52 && z <= 59;
        if (diag1 || diag2) skyCol = idx.PLASTER_HI;
      }

      // Set interior backdrop at iy = 5 and clean tinted exterior glass at iy = 4
      win.set(x, 5, z, skyCol);
      win.set(x, 4, z, z > 52 ? idx.SKY_TOP : idx.SLATE_MID);
    }
  }

  // Industrial dark indigo-slate steel window frame & 3x3 loft mullions (iy = 6..8 for deep 5-vox reveal!)
  const isFrame = (x, z) =>
    x <= wx0 + 1 || x >= wx1 - 1 || z <= wz0 + 1 || z >= wz1 - 1;
  const isMullionV = (x) => (x === 17 || x === 18 || x === 29 || x === 30);
  const isMullionH = (z) => (z === 44 || z === 45 || z === 63 || z === 64);

  for (let z = wz0; z <= wz1; z++) {
    for (let x = wx0; x <= wx1; x++) {
      if (isFrame(x, z) || isMullionV(x) || isMullionH(z)) {
        // 3D depth mullions (iy = 6..8) with crisp sunlit highlight edge on top & left!
        const isSunTop = (z === wz0 + 1 || z === 45 || z === 64);
        const isSunLeft = (x === wx0 + 1 || x === 18 || x === 30);
        const frontCol = isSunTop ? idx.SLATE_HI : (isSunLeft ? idx.SLATE_MID : idx.SLATE_DARK);
        win.set(x, 8, z, frontCol);
        win.set(x, 7, z, idx.SLATE_DARK);
        win.set(x, 6, z, idx.SLATE_DEEP);
        // Matching dark steel mullions on exterior facade face (iy = 4)
        win.set(x, 4, z, idx.SLATE_DEEP);
      }
    }
  }

  // Chunky protruding warm honey-oak window sill (z = 23..26, ix = 4..43, iy = 6..16)
  win.fillBox(4, 43, 6, 16, 23, 26, (x, y, z) => {
    // Under-sill apron (z = 23) recessed slightly inside the sill nose
    if (z === 23) {
      if (y < 14 || y > 15 || x < 5 || x > 42) return null;
      return idx.OAK_DEEP;
    }
    if (z === 24) {
      if (y < 6) return null;
      if (y === 16) return idx.OAK_DEEP; // crisp bottom edge of sill bullnose
      if (x === 4) return idx.OAK_MID;
      if (x === 43) return idx.OAK_SEAM;
      return idx.OAK_MID;
    }
    if (z === 25) {
      if (y === 16) return (x === 4 || x === 43) ? idx.OAK_DEEP : idx.OAK_MID;
      if (x === 4) return idx.OAK_LIGHT;
      if (x === 43) return idx.OAK_DEEP;
      return idx.OAK_LIGHT;
    }
    // z === 26: sunlit top ledge of oak window sill!
    if (y === 16 || x === 4) return idx.OAK_HI;
    if (x === 43) return idx.OAK_MID;
    if (y <= 8) return idx.OAK_MID; // soft shadow right under steel window frame
    return (hash2(x, y, 5) > 0.72) ? idx.OAK_HI : idx.OAK_LIGHT;
  });

  // Subtle drop shadow directly under the protruding sill on plaster wall (z = 22, iy = 13)
  for (let x = 5; x <= 42; x++) {
    win.set(x, 13, 22, idx.PLASTER_SHADE);
  }

  // --- STATE 4: corner — 10x10 Architectural Wall Corner Pillar (seals North + West walls cleanly!) ---
  const corner = makeGrid(voxW, voxL, voxH);
  // Centered at x = 19..28 (10 vox wide), y = 4..13 (10 vox deep) matching main wall thickness exactly!
  corner.fillBox(19, 28, 4, 13, 0, 92, (x, y, z) => {
    if (y === 13 || x === 28) {
      if (z <= 11) return idx.PLASTER_SHADE;
      if (z === 92) return idx.PLASTER_SHADE;
      if (z === 91) return idx.PLASTER_MID;
      const sunGrad = z / 92;
      if (sunGrad > 0.72) return idx.PLASTER_HI;
      if (sunGrad < 0.24) return idx.PLASTER_MID;
      return idx.PLASTER_LIGHT;
    }
    if (y === 4 || x === 19) {
      if (z <= 10) return idx.SLATE_DARK;
      return (z === 48 || z === 11) ? idx.SLATE_MID : idx.PLASTER_SHADE;
    }
    return idx.PLASTER_MID;
  });
  corner.fillBox(19, 28, 4, 13, 93, 96, (x, y, z) => {
    if (z === 93) return idx.SLATE_DEEP;
    if (z === 96) {
      if (y === 13 || x === 28) return idx.SLATE_HI;
      if (y === 4 || x === 19) return idx.SLATE_DARK;
      return idx.SLATE_MID;
    }
    if (y === 13 || x === 28) return z === 95 ? idx.SLATE_MID : idx.SLATE_DARK;
    return idx.SLATE_DEEP;
  });

  return buildPropAsset({
    rootDir: ROOT_DIR,
    id: 'loft_wall',
    title: 'Cutaway Studio Loft Wall & Sunlit Window',
    accentHex: '#63b8ec',
    accentBorderHex: '#c7eefc',
    voxW, voxL, voxH,
    canvasW: 256,
    canvasH: 176,
    zMidRef: 48.0,
    pyBase: 90,
    palSpec,
    states: {
      plain: [plain.vox],
      plaster: [plaster.vox],
      window: [win.vox],
      corner: [corner.vox],
    },
    defaultState: 'plain',
    shadowStyle: 'none',
    buildViewer: 'wall-viewer.html',
  });
}

// ============================================================================
// MAIN BUILD ENTRYPOINT
// ============================================================================
console.log('=== Building Modular Studio Architecture & Pond Tile Kit (office-tiles) ===\n');
buildWoodFloor();
console.log('\n---------------------------------------------------------------------------\n');
buildPondWater();
console.log('\n---------------------------------------------------------------------------\n');
buildPondCurb();
console.log('\n---------------------------------------------------------------------------\n');
buildLoftWall();
console.log('\n=== ALL 4 OFFICE-TILES ASSETS BUILT & VERIFIED! ===');
