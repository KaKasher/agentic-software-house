/**
 * Shared bridged hue-shifted palette system for all Software House ducks.
 *
 * Every duck shares the exact same body colors (yellow feathers, orange bill/feet,
 * crisp eye whites, #151220 outline ink, and outline-free dust/swim FX swatches).
 * Colleague accessories append their own hue-shifted ramps cleanly before fxStart
 * while staying strictly within the 28-color pixel-art budget.
 */

const CORE_BODY = [
  { key: 'EMPTY',    rgba: [0, 0, 0, 0],         crease: 'EMPTY' },
  { key: 'INK',      rgba: [21, 18, 32, 255],    crease: 'INK' },       // #151220 shared outline & pupil ink
  // Yellow duck feathers (warm lemon highlight -> sunny yellow -> golden ochre -> umber)
  { key: 'Y_CREAM',  rgba: [255, 246, 174, 255], crease: 'Y_CORE' },    // #FFF6AE
  { key: 'Y_LIGHT',  rgba: [255, 236, 76, 255],  crease: 'Y_SHADOW' },  // #FFEC4C
  { key: 'Y_CORE',   rgba: [255, 212, 34, 255],  crease: 'Y_SHADOW' },  // #FFD422
  { key: 'Y_SHADOW', rgba: [234, 158, 22, 255],  crease: 'Y_DEEP' },    // #EA9E16
  { key: 'Y_DEEP',   rgba: [178, 98, 20, 255],   crease: 'Y_DEEP' },    // #B26214
  // Orange bill & webbed feet
  { key: 'O_LIGHT',  rgba: [255, 162, 58, 255],  crease: 'O_SHADOW' },  // #FFA23A
  { key: 'O_CORE',   rgba: [242, 104, 24, 255],  crease: 'O_SHADOW' },  // #F26818
  { key: 'O_SHADOW', rgba: [198, 62, 18, 255],   crease: 'O_DEEP' },    // #C63E12
  { key: 'O_DEEP',   rgba: [132, 32, 18, 255],   crease: 'O_DEEP' },    // #842012
];

const CORE_WHITES = [
  { key: 'W_PURE',   rgba: [255, 255, 255, 255], crease: 'W_SHADE' },   // #FFFFFF eye glint / trim hi
  { key: 'W_MID',    rgba: [240, 242, 250, 255], crease: 'W_SHADE' },   // #F0F2FA eye sclera / crisp white
  { key: 'W_SHADE',  rgba: [184, 192, 218, 255], crease: 'W_SHADE' },   // #B8C0DA cool shaded white
];

const CORE_FX = [
  { key: 'FX_DUST_HI',    rgba: [234, 226, 210, 255], crease: 'FX_DUST_HI' },    // #EAE2D2
  { key: 'FX_DUST_LO',    rgba: [202, 191, 170, 255], crease: 'FX_DUST_LO' },    // #CABFAA
  { key: 'FX_WATER_FOAM', rgba: [234, 252, 255, 255], crease: 'FX_WATER_FOAM' }, // #EAFCFF
  { key: 'FX_WATER_AQUA', rgba: [112, 212, 244, 255], crease: 'FX_WATER_AQUA' }, // #70D4F4
  { key: 'FX_WATER_TEAL', rgba: [58, 158, 212, 255],  crease: 'FX_WATER_TEAL' }, // #3A9ED4
];

/**
 * Build a complete indexed palette + creaseMap + named index dictionary.
 *
 * @param {object} [opts]
 * @param {Array<{key:string, rgba:number[], crease:string}>} [opts.beforeWhites] Optional swatches placed before whites
 * @param {Array<{key:string, rgba:number[], crease:string}>} [opts.accessorySwatches] Swatches placed after whites, before FX
 */
export function createDuckPalette({ beforeWhites = [], accessorySwatches = [] } = {}) {
  const entries = [
    ...CORE_BODY,
    ...beforeWhites,
    ...CORE_WHITES,
    ...accessorySwatches,
  ];
  const fxStart = entries.length;
  entries.push(...CORE_FX);

  if (entries.length - 1 > 28) {
    throw new Error(`Palette budget exceeded: ${entries.length - 1} colors (max 28)`);
  }

  const idx = {};
  entries.forEach((e, i) => {
    idx[e.key] = i;
  });

  const palette = entries.map((e) => e.rgba);
  const creaseMap = new Uint8Array(entries.length);
  entries.forEach((e, i) => {
    const target = idx[e.crease];
    if (target === undefined) {
      throw new Error(`Unknown crease target "${e.crease}" for swatch "${e.key}"`);
    }
    creaseMap[i] = target;
  });

  return { palette, creaseMap, fxStart, idx };
}

export const BASE_DUCK_PALETTE = createDuckPalette();
