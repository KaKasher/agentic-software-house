import type { BubbleKind, DuckEntity } from '../types/studio';

type RGB = readonly [number, number, number];

const INK: RGB = [21, 18, 32];
const PILL_BG: RGB = [29, 24, 43];
const PILL_TOP_SHEEN: RGB = [42, 35, 62];
const GOLD: RGB = [255, 212, 34];
const GOLD_HI: RGB = [255, 240, 138];
const CREAM: RGB = [243, 240, 232];
const IVORY: RGB = [250, 246, 236];
const IVORY_SHADE: RGB = [228, 220, 204];
const SPEECH_BG: RGB = [255, 248, 224];
const SPEECH_SHADE: RGB = [238, 224, 186];
const SLATE_DOT: RGB = [118, 110, 138];
const PLUM_TEXT: RGB = [42, 34, 58];
const TERM_BG: RGB = [16, 42, 50];
const TERM_BEZEL: RGB = [34, 76, 88];
const TERM_MINT: RGB = [98, 245, 196];
const TERM_CYAN: RGB = [112, 212, 244];
const TERM_DIM: RGB = [52, 166, 146];
const TERM_CURSOR: RGB = [216, 255, 236];
const CRIMSON: RGB = [220, 36, 48];
const CRIMSON_HI: RGB = [255, 108, 116];
const CRIMSON_DARK: RGB = [152, 18, 34];
const AMBER: RGB = [255, 178, 42];
const EMERALD: RGB = [36, 196, 112];
const EMERALD_HI: RGB = [120, 246, 174];
const EMERALD_DARK: RGB = [22, 146, 84];
const WHITE: RGB = [255, 255, 255];
const SLEEP_AQUA: RGB = [178, 234, 252];
const ESPRESSO: RGB = [116, 62, 34];
const CUP_SHADE: RGB = [218, 206, 194];
const SAUCER: RGB = [132, 118, 112];
const STEAM_WARM: RGB = [176, 134, 104];
const STEAM_SOFT: RGB = [204, 174, 150];

/** Crisp 3x5 uppercase pixel bitmap font */
const FONT_3X5: Record<string, readonly string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  A: ['010', '101', '111', '101', '101'],
  B: ['110', '101', '110', '101', '110'],
  C: ['011', '100', '100', '100', '011'],
  D: ['110', '101', '101', '101', '110'],
  E: ['111', '100', '110', '100', '111'],
  F: ['111', '100', '110', '100', '100'],
  G: ['011', '100', '101', '101', '011'],
  H: ['101', '101', '111', '101', '101'],
  I: ['111', '010', '010', '010', '111'],
  J: ['001', '001', '001', '101', '010'],
  K: ['101', '101', '110', '101', '101'],
  L: ['100', '100', '100', '100', '111'],
  M: ['101', '111', '111', '101', '101'],
  N: ['110', '101', '101', '101', '101'],
  O: ['010', '101', '101', '101', '010'],
  P: ['110', '101', '110', '100', '100'],
  Q: ['010', '101', '101', '111', '001'],
  R: ['110', '101', '110', '101', '101'],
  S: ['011', '100', '010', '001', '110'],
  T: ['111', '010', '010', '010', '010'],
  U: ['101', '101', '101', '101', '111'],
  V: ['101', '101', '101', '101', '010'],
  W: ['101', '101', '111', '111', '101'],
  X: ['101', '101', '010', '101', '101'],
  Y: ['101', '101', '010', '010', '010'],
  Z: ['111', '001', '010', '100', '111'],
  ' ': ['000', '000', '000', '000', '000'],
  '-': ['000', '000', '111', '000', '000'],
  '.': ['000', '000', '000', '000', '010'],
  '!': ['010', '010', '010', '000', '010'],
  '?': ['110', '001', '010', '000', '010'],
  '#': ['101', '111', '101', '111', '101'],
  '%': ['101', '001', '010', '100', '101'],
  ':': ['000', '010', '000', '010', '000'],
  '+': ['000', '010', '111', '010', '000'],
  '/': ['001', '001', '010', '100', '100'],
  '>': ['100', '010', '001', '010', '100'],
};

function normalizeAsciiUpper(text: string): string {
  return text
    .replace(/[Łł]/g, 'L')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
}

function setPx(
  img: Uint8ClampedArray,
  W: number,
  H: number,
  x: number,
  y: number,
  rgb: RGB,
  pxScale = 1
): void {
  const s = pxScale;
  if (s === 1) {
    if (x < 0 || x >= W || y < 0 || y >= H) return;
    const p = (y * W + x) * 4;
    img[p] = rgb[0];
    img[p + 1] = rgb[1];
    img[p + 2] = rgb[2];
    img[p + 3] = 255;
    return;
  }
  const px0 = x * s;
  const py0 = y * s;
  const xStart = Math.max(0, px0);
  const xEnd = Math.min(W - 1, px0 + s - 1);
  const yStart = Math.max(0, py0);
  const yEnd = Math.min(H - 1, py0 + s - 1);
  for (let py = yStart; py <= yEnd; py++) {
    const rowOff = py * W;
    for (let px = xStart; px <= xEnd; px++) {
      const p = (rowOff + px) * 4;
      img[p] = rgb[0];
      img[p + 1] = rgb[1];
      img[p + 2] = rgb[2];
      img[p + 3] = 255;
    }
  }
}

function fillRect(
  img: Uint8ClampedArray,
  W: number,
  H: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: RGB,
  pxScale = 1
): void {
  const s = pxScale;
  const px0 = x0 * s;
  const py0 = y0 * s;
  const pw = w * s;
  const ph = h * s;
  const xStart = Math.max(0, px0);
  const xEnd = Math.min(W - 1, px0 + pw - 1);
  const yStart = Math.max(0, py0);
  const yEnd = Math.min(H - 1, py0 + ph - 1);
  for (let y = yStart; y <= yEnd; y++) {
    const rowOff = y * W;
    for (let x = xStart; x <= xEnd; x++) {
      const p = (rowOff + x) * 4;
      img[p] = rgb[0];
      img[p + 1] = rgb[1];
      img[p + 2] = rgb[2];
      img[p + 3] = 255;
    }
  }
}

function drawPattern(
  img: Uint8ClampedArray,
  W: number,
  H: number,
  x0: number,
  y0: number,
  rows: readonly string[],
  rgb: RGB,
  pxScale = 1
): void {
  for (let r = 0; r < rows.length; r++) {
    const line = rows[r];
    for (let c = 0; c < line.length; c++) {
      if (line.charCodeAt(c) === 49) {
        setPx(img, W, H, x0 + c, y0 + r, rgb, pxScale);
      }
    }
  }
}

/** Returns pixel width of a 1x string rendered in the 3x5 bitmap font. */
export function measurePixelText1x(text: string): number {
  const norm = normalizeAsciiUpper(text);
  if (norm.length === 0) return 0;
  return norm.length * 4 - 1;
}

/**
 * Renders crisp 1x uppercase pixel text directly into an ImageData byte buffer
 * using the 3x5 bitmap font (zero anti-aliasing).
 */
export function drawPixelText1x(
  imgBytes: Uint8ClampedArray,
  W: number,
  H: number,
  text: string,
  x0: number,
  y0: number,
  rgb: RGB,
  pxScale = 1
): void {
  const norm = normalizeAsciiUpper(text);
  let x = x0;
  for (let i = 0; i < norm.length; i++) {
    const glyph = FONT_3X5[norm[i]] ?? FONT_3X5[' '];
    for (let r = 0; r < 5; r++) {
      const row = glyph[r];
      for (let c = 0; c < 3; c++) {
        if (row.charCodeAt(c) === 49) {
          setPx(imgBytes, W, H, x + c, y0 + r, rgb, pxScale);
        }
      }
    }
    x += 4;
  }
}

function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/**
 * Draws a crisp 1px-bordered rounded pixel bubble with optional pointer tail.
 * Returns the top Y coordinate of the bubble (including border) for stacking.
 */
function drawBubbleBox(
  img: Uint8ClampedArray,
  W: number,
  H: number,
  cx: number,
  tailTipY: number,
  innerW: number,
  innerH: number,
  fill: RGB,
  topHi: RGB | null,
  botShade: RGB | null,
  tailStyle: 'pointer' | 'cloud',
  pxScale: number
): { left: number; top: number; innerLeft: number; innerTop: number } {
  const boxW = innerW + 2;
  const boxH = innerH + 2;
  const boxBottom = tailTipY - 2;
  const top = boxBottom - boxH + 1;
  const left = cx - (boxW >> 1);
  const right = left + boxW - 1;
  const innerLeft = left + 1;
  const innerTop = top + 1;

  // Fill interior
  fillRect(img, W, H, innerLeft, innerTop, innerW, innerH, fill, pxScale);
  if (topHi) {
    fillRect(img, W, H, innerLeft, innerTop, innerW, 1, topHi, pxScale);
  }
  if (botShade) {
    fillRect(img, W, H, innerLeft, innerTop + innerH - 1, innerW, 1, botShade, pxScale);
  }

  // 1px dark plum rounded border (clipped 1px corners)
  fillRect(img, W, H, left + 1, top, boxW - 2, 1, INK, pxScale);
  fillRect(img, W, H, left + 1, boxBottom, boxW - 2, 1, INK, pxScale);
  fillRect(img, W, H, left, top + 1, 1, boxH - 2, INK, pxScale);
  fillRect(img, W, H, right, top + 1, 1, boxH - 2, INK, pxScale);

  if (tailStyle === 'pointer') {
    // Open 1px notch on bottom border and draw crisp 2px pointer tail
    const tailFill = botShade ?? fill;
    setPx(img, W, H, cx, boxBottom, tailFill, pxScale);
    setPx(img, W, H, cx - 1, boxBottom + 1, INK, pxScale);
    setPx(img, W, H, cx, boxBottom + 1, tailFill, pxScale);
    setPx(img, W, H, cx + 1, boxBottom + 1, INK, pxScale);
    setPx(img, W, H, cx, tailTipY, INK, pxScale);
  } else {
    // Cloud thought dots below bubble
    setPx(img, W, H, cx - 1, boxBottom + 1, IVORY, pxScale);
    setPx(img, W, H, cx, boxBottom + 1, INK, pxScale);
    setPx(img, W, H, cx - 2, boxBottom + 1, INK, pxScale);
    setPx(img, W, H, cx - 1, boxBottom + 2, INK, pxScale);
    setPx(img, W, H, cx + 1, tailTipY, IVORY, pxScale);
    setPx(img, W, H, cx + 2, tailTipY, INK, pxScale);
  }

  return { left, top, innerLeft, innerTop };
}

function drawBubble1x(
  img: Uint8ClampedArray,
  W: number,
  H: number,
  cx: number,
  tailTipY: number,
  kind: BubbleKind,
  timeSec: number,
  seed: number,
  pxScale: number
): number {
  const bob = ((Math.floor(timeSec * 2.4 + seed * 0.37) & 1) === 1 ? -1 : 0);
  const tipY = tailTipY + bob;

  switch (kind) {
    case 'none':
      return tailTipY;

    case 'think': {
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img, W, H, cx, tipY, 15, 9, IVORY, null, IVORY_SHADE, 'cloud', pxScale
      );
      // Soft cloud top puff bumps
      setPx(img, W, H, innerLeft + 3, top - 1, INK, pxScale);
      setPx(img, W, H, innerLeft + 4, top - 1, INK, pxScale);
      setPx(img, W, H, innerLeft + 3, top, IVORY, pxScale);
      setPx(img, W, H, innerLeft + 4, top, IVORY, pxScale);
      setPx(img, W, H, innerLeft + 10, top - 1, INK, pxScale);
      setPx(img, W, H, innerLeft + 11, top - 1, INK, pxScale);
      setPx(img, W, H, innerLeft + 10, top, IVORY, pxScale);
      setPx(img, W, H, innerLeft + 11, top, IVORY, pxScale);

      const phase = Math.floor(timeSec * 4.0 + seed) % 4;
      for (let i = 0; i < 3; i++) {
        const active = phase === i;
        const dx = innerLeft + 2 + i * 4;
        const dy = innerTop + 4 + (active ? -2 : 0);
        fillRect(img, W, H, dx, dy, 2, 2, active ? PLUM_TEXT : SLATE_DOT, pxScale);
      }
      return top - 1;
    }

    case 'code': {
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img, W, H, cx, tipY, 17, 11, TERM_BG, null, null, 'pointer', pxScale
      );
      // Mini terminal window top bezel + 3 status LEDs
      fillRect(img, W, H, innerLeft, innerTop, 17, 2, TERM_BEZEL, pxScale);
      setPx(img, W, H, innerLeft + 1, innerTop, CRIMSON_HI, pxScale);
      setPx(img, W, H, innerLeft + 3, innerTop, GOLD, pxScale);
      setPx(img, W, H, innerLeft + 5, innerTop, TERM_MINT, pxScale);

      // Animated mint code lines + blinking cursor
      const step = Math.floor(timeSec * 5.0 + seed) % 6;
      const line1Len = 4 + (step % 3) * 2;
      const line2Len = 3 + ((step + 2) % 4) * 2;
      const line3Len = 2 + ((step + 1) % 3) * 2;

      // Prompt glyph '>' + code bar row 1
      setPx(img, W, H, innerLeft + 1, innerTop + 3, TERM_CYAN, pxScale);
      setPx(img, W, H, innerLeft + 2, innerTop + 4, TERM_CYAN, pxScale);
      setPx(img, W, H, innerLeft + 1, innerTop + 5, TERM_CYAN, pxScale);
      fillRect(img, W, H, innerLeft + 4, innerTop + 4, line1Len, 1, TERM_MINT, pxScale);

      // Code bar row 2
      fillRect(img, W, H, innerLeft + 3, innerTop + 6, line2Len, 1, TERM_DIM, pxScale);
      fillRect(img, W, H, innerLeft + 3 + line2Len + 1, innerTop + 6, 2, 1, TERM_MINT, pxScale);

      // Code bar row 3 + blinking cursor
      fillRect(img, W, H, innerLeft + 3, innerTop + 8, line3Len, 1, TERM_MINT, pxScale);
      if ((Math.floor(timeSec * 6.0) & 1) === 0) {
        fillRect(img, W, H, innerLeft + 4 + line3Len, innerTop + 8, 2, 1, TERM_CURSOR, pxScale);
      }
      return top;
    }

    case 'talk': {
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img, W, H, cx, tipY, 17, 9, SPEECH_BG, null, SPEECH_SHADE, 'pointer', pxScale
      );
      const step = Math.floor(timeSec * 4.5 + seed) % 4;
      const a = 4 + (step % 3);
      const b = 5 - (step % 2);
      const c = 3 + ((step + 1) % 3);
      const d = 4 + ((step + 2) % 3);

      // Row 1 chatter bars
      fillRect(img, W, H, innerLeft + 2, innerTop + 2, a, 1, PLUM_TEXT, pxScale);
      fillRect(img, W, H, innerLeft + 3 + a, innerTop + 2, b, 1, AMBER, pxScale);
      // Row 2 chatter bars
      fillRect(img, W, H, innerLeft + 2, innerTop + 4, c, 1, PLUM_TEXT, pxScale);
      fillRect(img, W, H, innerLeft + 3 + c, innerTop + 4, d, 1, PLUM_TEXT, pxScale);
      // Row 3 animated tail bar
      fillRect(img, W, H, innerLeft + 2, innerTop + 6, 3 + (step % 4), 1, SLATE_DOT, pxScale);
      return top;
    }

    case 'angry': {
      const jitterX = (Math.floor(timeSec * 14.0 + seed) & 1) === 0 ? -1 : 1;
      const flash = (Math.floor(timeSec * 8.0) & 1) === 0;
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img,
        W,
        H,
        cx + jitterX,
        tailTipY,
        17,
        9,
        CRIMSON,
        flash ? AMBER : CRIMSON_HI,
        CRIMSON_DARK,
        'pointer',
        pxScale
      );
      // Sharp crimson/gold "#!%" alert glyphs centered inside 17x9 (width 11)
      drawPixelText1x(
        img,
        W,
        H,
        '#!%',
        innerLeft + 3,
        innerTop + 2,
        flash ? WHITE : GOLD_HI,
        pxScale
      );
      return top;
    }

    case 'sleep': {
      // Outline-free gentle floating bobbing Z / z in soft ivory & aqua
      const cycle1 = (timeSec * 3.4 + seed * 0.7) % 10;
      const cycle2 = (timeSec * 3.4 + seed * 0.7 + 5.0) % 10;

      const zSmallY = Math.round(tailTipY - 1 - cycle1 * 0.85);
      const zSmallX = cx + 2 + Math.round(Math.sin(timeSec * 2.2 + seed) * 1.4);
      drawPattern(img, W, H, zSmallX + 1, zSmallY - 1, ['111', '010', '111'], INK, pxScale);
      drawPattern(img, W, H, zSmallX, zSmallY - 2, ['111', '010', '111'], SLEEP_AQUA, pxScale);

      const zBigY = Math.round(tailTipY - 6 - cycle2 * 0.9);
      const zBigX = cx - 4 + Math.round(Math.cos(timeSec * 2.0 + seed) * 1.6);
      drawPattern(
        img,
        W,
        H,
        zBigX + 1,
        zBigY - 3,
        ['1111', '0010', '0100', '1000', '1111'],
        INK,
        pxScale
      );
      drawPattern(
        img,
        W,
        H,
        zBigX,
        zBigY - 4,
        ['1111', '0010', '0100', '1000', '1111'],
        IVORY,
        pxScale
      );

      return Math.min(zSmallY - 2, zBigY - 4);
    }

    case 'coffee': {
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img, W, H, cx, tipY, 15, 11, IVORY, null, IVORY_SHADE, 'pointer', pxScale
      );
      const cupX = innerLeft + 4;
      const cupY = innerTop + 5;

      // Rising animated warm steam wisps
      const steamPhase = Math.floor(timeSec * 3.6 + seed) % 3;
      const sx1 = cupX + 1 + (steamPhase === 1 ? 1 : 0);
      const sy1 = cupY - 2 - (steamPhase % 2);
      setPx(img, W, H, sx1, sy1, STEAM_WARM, pxScale);
      setPx(img, W, H, sx1, sy1 - 1, STEAM_SOFT, pxScale);
      const sx2 = cupX + 3 - (steamPhase === 2 ? 1 : 0);
      const sy2 = cupY - 3 + (steamPhase === 0 ? 1 : 0);
      setPx(img, W, H, sx2, sy2, STEAM_WARM, pxScale);

      // Porcelain espresso cup + dark outline + espresso crema + handle
      fillRect(img, W, H, cupX, cupY, 5, 4, WHITE, pxScale);
      fillRect(img, W, H, cupX, cupY, 5, 1, ESPRESSO, pxScale);
      fillRect(img, W, H, cupX, cupY + 3, 5, 1, CUP_SHADE, pxScale);
      // Cup border sides & bottom
      fillRect(img, W, H, cupX - 1, cupY, 1, 4, INK, pxScale);
      fillRect(img, W, H, cupX + 5, cupY, 1, 4, INK, pxScale);
      fillRect(img, W, H, cupX, cupY + 4, 5, 1, INK, pxScale);
      // Little right handle
      setPx(img, W, H, cupX + 6, cupY + 1, INK, pxScale);
      setPx(img, W, H, cupX + 6, cupY + 2, INK, pxScale);
      // Saucer underneath
      fillRect(img, W, H, cupX - 1, cupY + 5, 7, 1, SAUCER, pxScale);
      return top;
    }

    case 'pass': {
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img, W, H, cx, tipY, 13, 11, EMERALD, EMERALD_HI, EMERALD_DARK, 'pointer', pxScale
      );
      // Crisp pixel checkmark
      drawPattern(
        img,
        W,
        H,
        innerLeft + 3,
        innerTop + 2,
        [
          '0000011',
          '0000110',
          '1001100',
          '1111000',
          '0110000',
          '0010000',
        ],
        WHITE,
        pxScale
      );
      return top;
    }

    case 'fail': {
      const { top, innerLeft, innerTop } = drawBubbleBox(
        img, W, H, cx, tipY, 13, 11, CRIMSON, CRIMSON_HI, CRIMSON_DARK, 'pointer', pxScale
      );
      // Crisp pixel cross 'X'
      drawPattern(
        img,
        W,
        H,
        innerLeft + 3,
        innerTop + 2,
        [
          '1100011',
          '0110110',
          '0011100',
          '0011100',
          '0110110',
          '1100011',
        ],
        WHITE,
        pxScale
      );
      return top;
    }
  }
}

/**
 * Draws crisp pixel-art duck bubbles, hover/selection name pills, and
 * bobbing gold selection triangle directly onto the offscreen ImageData buffer.
 */
export function drawDuckOverlay1x(
  imgBytes: Uint8ClampedArray,
  W: number,
  H: number,
  screenX: number,
  headTopY: number,
  duck: DuckEntity,
  isSelected: boolean,
  isHovered: boolean,
  timeSec: number,
  pxScale = 1
): void {
  const s = Math.max(1, Math.round(pxScale));
  const logicalW = Math.floor(W / s);
  const logicalH = Math.floor(H / s);
  const cx = Math.round(screenX / s);
  const headY = Math.round(headTopY / s);
  const seed = hashId(duck.id);

  let stackTopY = headY - 5;

  if (duck.bubble.kind !== 'none') {
    const bubbleTop = drawBubble1x(
      imgBytes,
      W,
      H,
      cx,
      headY - 5,
      duck.bubble.kind,
      timeSec,
      seed,
      s
    );
    stackTopY = bubbleTop - 3;
  }

  if (isSelected || isHovered) {
    const label = normalizeAsciiUpper(duck.profile.shortName);
    const textW = measurePixelText1x(label);
    const padX = 3;
    const padY = 2;
    const pillW = textW + padX * 2 + 2;
    const pillH = 5 + padY * 2 + 2;

    const pillLeft = Math.max(2, Math.min(logicalW - pillW - 2, cx - (pillW >> 1)));
    const minTop = isSelected ? 9 : 2;
    const pillTop = Math.max(minTop, Math.min(logicalH - pillH - 2, stackTopY - pillH));
    const pillRight = pillLeft + pillW - 1;
    const pillBottom = pillTop + pillH - 1;

    const borderRGB = isSelected ? GOLD : CREAM;
    const textRGB = isSelected ? GOLD_HI : CREAM;

    // 1px outer drop-ink edge for strong readability over sunlit walls & floors
    fillRect(imgBytes, W, H, pillLeft + 1, pillBottom + 1, pillW - 2, 1, INK, s);

    // Dark-plum interior + subtle top sheen
    fillRect(imgBytes, W, H, pillLeft + 1, pillTop + 1, pillW - 2, pillH - 2, PILL_BG, s);
    fillRect(imgBytes, W, H, pillLeft + 1, pillTop + 1, pillW - 2, 1, PILL_TOP_SHEEN, s);

    // Sharp 1px gold (selected) or cream (hovered) border
    fillRect(imgBytes, W, H, pillLeft, pillTop, pillW, 1, borderRGB, s);
    fillRect(imgBytes, W, H, pillLeft, pillBottom, pillW, 1, borderRGB, s);
    fillRect(imgBytes, W, H, pillLeft, pillTop, 1, pillH, borderRGB, s);
    fillRect(imgBytes, W, H, pillRight, pillTop, 1, pillH, borderRGB, s);

    // Crisp 3x5 pixel name
    drawPixelText1x(
      imgBytes,
      W,
      H,
      label,
      pillLeft + 1 + padX,
      pillTop + 1 + padY,
      textRGB,
      s
    );

    if (isSelected) {
      // Tiny bobbing warm-gold downward pointer triangle above the selected duck
      const triBob = Math.round(Math.sin(timeSec * 6.5) * 1.1);
      const tipX = Math.max(4, Math.min(logicalW - 5, cx));
      const tipY = Math.max(4, pillTop - 2 + triBob);

      // 1px dark-plum outline around gold 5x3 triangle
      fillRect(imgBytes, W, H, tipX - 3, tipY - 3, 7, 1, INK, s);
      setPx(imgBytes, W, H, tipX - 3, tipY - 2, INK, s);
      setPx(imgBytes, W, H, tipX + 3, tipY - 2, INK, s);
      setPx(imgBytes, W, H, tipX - 2, tipY - 1, INK, s);
      setPx(imgBytes, W, H, tipX + 2, tipY - 1, INK, s);
      setPx(imgBytes, W, H, tipX - 1, tipY, INK, s);
      setPx(imgBytes, W, H, tipX + 1, tipY, INK, s);
      setPx(imgBytes, W, H, tipX, tipY + 1, INK, s);

      // Gold fill + bright top highlight
      fillRect(imgBytes, W, H, tipX - 2, tipY - 2, 5, 1, GOLD_HI, s);
      fillRect(imgBytes, W, H, tipX - 1, tipY - 1, 3, 1, GOLD, s);
      setPx(imgBytes, W, H, tipX, tipY, GOLD, s);
    }
  }
}

interface ConfettiParticle {
  x: number;
  y: number;
  vy: number;
  driftAmp: number;
  driftFreq: number;
  phase: number;
  colorIdx: number;
  active: boolean;
}

const CONFETTI_PALETTE: readonly RGB[] = [
  [255, 212, 34],  // duck gold
  [255, 72, 82],   // cap crimson
  [40, 186, 120],  // emerald bow
  [112, 212, 244], // pond aqua
  [255, 162, 58],  // beak orange
  [192, 136, 255], // studio lavender
  [250, 246, 236], // parchment cream
];

/**
 * Lightweight zero-GC pool of 50 crisp 2x2 / 2x1 pixel confetti squares
 * drifting down across the studio whenever celebrations are active.
 */
export class PixelConfetti {
  private readonly particles: ConfettiParticle[];
  private readonly width: number;
  private readonly height: number;
  private wasActive = false;
  private rngState = 0x51a7c3d9;

  constructor(width = 600, height = 360, count = 50) {
    this.width = width;
    this.height = height;
    this.particles = new Array<ConfettiParticle>(count);
    for (let i = 0; i < count; i++) {
      this.particles[i] = {
        x: 0,
        y: -10,
        vy: 32,
        driftAmp: 12,
        driftFreq: 3,
        phase: 0,
        colorIdx: i % CONFETTI_PALETTE.length,
        active: false,
      };
    }
  }

  private nextRand(): number {
    // Deterministic xorshift32
    let x = this.rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    return ((x >>> 0) % 10000) / 10000;
  }

  private spawnParticle(p: ConfettiParticle, initialBurst: boolean): void {
    p.x = 12 + this.nextRand() * (this.width - 24);
    p.y = initialBurst
      ? -12 - this.nextRand() * 110 + this.nextRand() * (this.height * 0.35)
      : -4 - this.nextRand() * 24;
    p.vy = 24 + this.nextRand() * 26;
    p.driftAmp = 8 + this.nextRand() * 14;
    p.driftFreq = 2.2 + this.nextRand() * 2.6;
    p.phase = this.nextRand() * Math.PI * 2;
    p.colorIdx = Math.floor(this.nextRand() * CONFETTI_PALETTE.length);
    p.active = true;
  }

  update(active: boolean, dtSec: number, timeSec: number): void {
    const list = this.particles;
    if (!active) {
      if (this.wasActive) {
        for (let i = 0; i < list.length; i++) {
          list[i].active = false;
        }
        this.wasActive = false;
      }
      return;
    }

    if (!this.wasActive) {
      for (let i = 0; i < list.length; i++) {
        this.spawnParticle(list[i], true);
      }
      this.wasActive = true;
    }

    const dt = Math.max(0, Math.min(0.1, dtSec));
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.active) {
        this.spawnParticle(p, false);
        continue;
      }
      p.y += p.vy * dt;
      p.x += Math.sin(timeSec * p.driftFreq + p.phase) * p.driftAmp * dt;

      if (p.y >= this.height + 2) {
        this.spawnParticle(p, false);
      }
    }
  }

  draw(imgBytes: Uint8ClampedArray, W: number, H: number, timeSec: number, pxScale = 1): void {
    const list = this.particles;
    const sw = Math.max(2, 2 * pxScale);
    const shTall = Math.max(2, 2 * pxScale);
    const shFlat = Math.max(1, pxScale);
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.active) continue;
      const px = Math.round(p.x);
      const py = Math.round(p.y);
      if (px < -sw || px >= W || py < -shTall || py >= H) continue;
      const tumble = Math.sin(timeSec * 6.5 + p.phase);
      const h = tumble > -0.2 ? shTall : shFlat;
      const rgb = CONFETTI_PALETTE[p.colorIdx];
      // Subtle 1px ink outline shadow under confetti so colors pop cleanly on sunlit linen
      fillRect(imgBytes, W, H, px + 1, py + 1, sw, h, INK);
      fillRect(imgBytes, W, H, px, py, sw, h, rgb);
    }
  }

  updateAndDraw(
    imgBytes: Uint8ClampedArray,
    W: number,
    H: number,
    active: boolean,
    dtSec: number,
    timeSec: number,
    pxScale = 1
  ): void {
    this.update(active, dtSec, timeSec);
    this.draw(imgBytes, W, H, timeSec, pxScale);
  }
}
