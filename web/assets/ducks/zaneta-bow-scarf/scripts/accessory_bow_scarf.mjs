/**
 * Żaneta Żaba — Emerald/Mint Crown Hair Bow + Cozy Knit Neck Scarf accessories.
 *
 * Two cohesive modular voxel pieces mounting cleanly onto the shared Base Yellow
 * Duck rig (web/assets/shared/duck_rig.mjs):
 *   1. Sculpted 3D Crown Hair Bow (head-mounted via worldToHead, subtle bounce/tilt)
 *   2. Cozy Wrapped Knit Neck Scarf (body-mounted via worldToBody, bill & wing clear)
 *
 * Palette stays strictly within the 28-color budget (25 total colors) using bridged
 * hue-shifted emerald/mint frog greens and warm cream-gold knit accents sharing #151220 ink.
 */
import { createDuckPalette } from '../../../shared/palette.mjs';

export const BOW_SCARF_PALETTE = createDuckPalette({
  accessorySwatches: [
    // Bridged hue-shifted Emerald/Mint frog-green ramp (sunlit mint -> vivid emerald -> cool jade -> deep pine-teal)
    { key: 'GRN_HI',     rgba: [134, 238, 174, 255], crease: 'GRN_SHADOW' }, // #86EEAE sunlit fresh mint highlight
    { key: 'GRN_CORE',   rgba: [40, 186, 120, 255],  crease: 'GRN_SHADOW' }, // #28BA78 lush vivid emerald-mint
    { key: 'GRN_SHADOW', rgba: [20, 128, 92, 255],   crease: 'GRN_DEEP' },   // #14805C cool jade shadow
    { key: 'GRN_DEEP',   rgba: [12, 74, 68, 255],    crease: 'GRN_DEEP' },   // #0C4A44 deep pine-teal crease
    // Warm soft cream-gold accent ramp (scarf stripes, fringe tassels, bow clasp & tail trim)
    { key: 'CREAM_HI',   rgba: [252, 244, 212, 255], crease: 'CREAM_LO' },   // #FCF4D4 warm ivory-cream
    { key: 'CREAM_LO',   rgba: [216, 186, 124, 255], crease: 'CREAM_DEEP' }, // #D8BA7C cozy oatmeal-gold
    { key: 'CREAM_DEEP', rgba: [158, 122, 72, 255],  crease: 'CREAM_DEEP' }, // #9E7A48 toasted-gold shadow
  ],
});

function makeAccessoryShaders(idx, dotLight) {
  function shadeEmerald(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.66) return idx.GRN_HI;
    if (ndl > -0.06) return idx.GRN_CORE;
    if (ndl > -0.44) return idx.GRN_SHADOW;
    return idx.GRN_DEEP;
  }

  function shadeCream(nx, ny, nz, bias = 0) {
    const ndl = dotLight(nx, ny, nz) + bias;
    if (ndl > 0.22) return idx.CREAM_HI;
    if (ndl > -0.38) return idx.CREAM_LO;
    return idx.CREAM_DEEP;
  }

  return { shadeEmerald, shadeCream };
}

/**
 * Piece 1: Sculpted 3D Emerald/Mint Crown Hair Bow.
 * Strictly symmetric across x = 0 so Gate 2 (0° === 180° width symmetry) holds cleanly.
 */
export const crownBowAccessory = {
  id: 'zaneta-crown-bow',
  render({ setVox, worldToHead, pose, spec, head, idx, dotLight, rotX, clamp }) {
    const { cx: CX, cy: CY, voxH: VOX_H } = spec;
    const { shadeEmerald, shadeCream } = makeAccessoryShaders(idx, dotLight);

    // Nestled snugly onto the rounded yellow crown apex (z ≈ 83.6) with gentle bounce
    const BOW_CY = 2.6;
    const BOW_CZ = 83.1 + pose.capBounceZ * 0.55;
    // Slight forward pitch (-0.26 rad ≈ 15° toward +y) so bow reads lushly from FRONT, 3/4, SIDE, TOP, BACK
    const bowTilt = -0.26 + pose.capTiltPitch * 0.75;

    // Crown-hugging symmetric ribbon tails draping neatly behind the bow along upper crown
    const tailX0 = 2.6, tailY0 = -1.2;
    const tailDX = 6.2, tailDY = -5.8;
    const tailLen = Math.hypot(tailDX, tailDY);
    const tailUX = tailDX / tailLen, tailUY = tailDY / tailLen;
    const tailPX = -tailUY, tailPY = tailUX;

    for (let iz = 60; iz <= VOX_H - 1; iz++) {
      for (let iy = 18; iy <= 84; iy++) {
        for (let ix = 16; ix <= 79; ix++) {
          const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);

          if (hz < 74.5 || hz > 98.5) continue;

          // Transform into bow-local coordinates (inverse pitch rotation)
          let bx = hx;
          let by = hy - BOW_CY;
          let bz = hz - BOW_CZ;
          [bx, by, bz] = rotX(bx, by, bz, -bowTilt);

          const ax = Math.abs(bx);
          const signX = bx >= 0 ? 1 : -1;

          // --- 1a. Plump Central Fabric Knot with Delicate Cream-Gold Ribbon Clasp ---
          if (ax <= 4.1 && by >= -4.2 && by <= 4.6 && bz >= -2.5 && bz <= 6.2) {
            const kx = bx / 3.85;
            const ky = (by - 0.25) / 4.05;
            const kz = (bz - 1.75) / 3.95;
            const knotD = Math.pow(Math.abs(kx), 2.3) + Math.pow(Math.abs(ky), 2.1) + Math.pow(Math.abs(kz), 2.1);
            if (knotD <= 1.0) {
              const len = Math.hypot(kx, ky, kz) || 1;
              let nx = kx / len, ny = ky / len, nz = kz / len;
              [nx, ny, nz] = rotX(nx, ny, nz, bowTilt);

              const pinchBias = ax > 2.85 ? -0.34 : 0;
              // Crisp centered warm cream-gold ribbon clasp tying bow & scarf together visually
              const isCenterBand = ax <= 1.35;
              const col = isCenterBand
                ? shadeCream(nx, ny, nz, 0.04)
                : shadeEmerald(nx, ny, nz, pinchBias);
              setVox(ix, iy, iz, col);
              continue;
            }
          }

          // --- 1b. Sculpted Puffed Butterfly Ribbon Loops (Unbroken Lush Emerald Silk) ---
          if (ax >= 1.8 && ax <= 16.6 && by >= -9.8 && by <= 6.8 && bz >= -4.0 && bz <= 11.4) {
            const s = clamp((ax - 1.8) / 14.6, 0, 1);
            // Smooth butterfly arch: rises out of knot, billows into rounded lobes, gently kisses crown
            const czLoop = 1.75 + 3.25 * Math.sin(s * Math.PI * 0.72) - 2.65 * s * s;
            const cyLoop = 0.25 - 3.65 * s * s;

            const endCap = Math.sqrt(Math.max(0, 1 - Math.pow(Math.max(0, (s - 0.10) / 0.90), 3.2)));
            const halfH = (2.40 + 4.05 * Math.pow(s, 0.54)) * endCap;
            const halfT = (2.60 + 2.70 * Math.pow(s, 0.50)) * endCap;

            if (halfH > 0.35 && halfT > 0.35) {
              const vz = (bz - czLoop) / halfH;
              const vy = (by - cyLoop) / halfT;
              if (Math.abs(vz) <= 1.02 && Math.abs(vy) <= 1.02) {
                // Plush horizontal fabric gather fold radiating cleanly out of the center knot
                const pinchEnv = Math.sin(clamp((s - 0.03) / 0.76, 0, 1) * Math.PI);
                const crease = 0.30 * Math.exp(-vz * vz * 6.0) * pinchEnv;
                const tScale = 1.0 - crease;

                const dLoop = Math.pow(Math.abs(vy) / tScale, 2.15) + Math.pow(Math.abs(vz), 2.1);
                if (dLoop <= 1.0) {
                  let nxL = signX * Math.pow(s, 2.4) * 0.64;
                  let nyL = vy / tScale;
                  let nzL = vz + (vz >= 0 ? -1 : 1) * crease * 1.25;
                  const len = Math.hypot(nxL, nyL, nzL) || 1;
                  nxL /= len; nyL /= len; nzL /= len;
                  [nxL, nyL, nzL] = rotX(nxL, nyL, nzL, bowTilt);

                  // Shaded dark pine-teal inner folded ribbon pocket visible in SIDE view
                  if (s > 0.74 && Math.abs(vz) < 0.38 && Math.abs(vy) < 0.50) {
                    setVox(ix, iy, iz, idx.GRN_DEEP);
                    continue;
                  }

                  let bias = 0;
                  if (crease > 0.12 && Math.abs(vz) < 0.25) {
                    bias = -0.54;
                  } else if (s < 0.16) {
                    bias = -0.28;
                  } else if (vz > 0.35 && s > 0.22 && s < 0.85) {
                    // Subtle extra sunlit sheen on puffy top lobe crest
                    bias = 0.08;
                  }

                  setVox(ix, iy, iz, shadeEmerald(nxL, nyL, nzL, bias));
                  continue;
                }
              }
            }
          }

          // --- 1c. Chunky Symmetric Crown-Hugging Ribbon Tails ---
          // Thick, smooth, zero-speckle short tails draping snugly down upper back of crown
          const hdx = hx;
          const hdy = hy - head.cy;
          const hdz = hz - head.cz;
          if (hdz >= 9.0 && hdy <= 0.5) {
            const rHead = Math.hypot(hdx / head.rx, hdy / head.ry, hdz / head.rz);
            if (rHead >= 0.88 && rHead <= 1.16) {
              const ahx = Math.abs(hdx);
              const proj = (ahx - tailX0) * tailUX + (hdy - tailY0) * tailUY;
              const t = proj / tailLen;
              if (t >= -0.05 && t <= 1.0) {
                const perp = (ahx - tailX0) * tailPX + (hdy - tailY0) * tailPY;
                const halfW = 2.0 + 1.15 * clamp(t, 0, 1);
                const wNorm = Math.abs(perp) / halfW;
                // Smooth rounded-bevel ribbon tip (clean solid voxels from every angle, zero speckles)
                const maxT = 1.0 - 0.12 * wNorm * wNorm;
                if (wNorm <= 1.0 && t <= maxT) {
                  const nLen = Math.hypot(hdx / head.rx, hdy / head.ry, hdz / head.rz) || 1;
                  const nx = (hdx / head.rx) / nLen;
                  const ny = (hdy / head.ry) / nLen;
                  const nz = (hdz / head.rz) / nLen;
                  const isTipStripe = t >= 0.62 && t <= 0.80;
                  const col = isTipStripe
                    ? shadeCream(nx, ny, nz, -0.04)
                    : shadeEmerald(nx, ny, nz, t < 0.20 ? -0.24 : -0.04);
                  setVox(ix, iy, iz, col);
                }
              }
            }
          }
        }
      }
    }
  },
};

/**
 * Front torso+neck surface Y envelope in body-local space.
 */
function torsoFrontY(bx, bz, clamp) {
  const tz = (bz - 33.2) / 18.0;
  const tx = bx / 21.0;
  let yNeck = -99;
  if (bz >= 44 && bz <= 60) {
    const nx = bx / 12.4;
    if (Math.abs(nx) < 1.0) yNeck = 1.3 + 12.0 * Math.sqrt(Math.max(0, 1 - nx * nx));
  }
  let yTorso = -99;
  const pear = 1.0 + 0.10 * clamp(-tz, -0.8, 0.8) + 0.042;
  const rem = 1.0 - tz * tz - (tx / pear) * (tx / pear);
  if (rem > 0) {
    yTorso = -2.8 + 22.8 * pear * Math.sqrt(rem);
  }
  return Math.max(yNeck, yTorso);
}

/**
 * Pure back torso+neck surface Y envelope (deliberately EXCLUDING the upturned yellow
 * duck tail so the back-left scarf tail drapes neatly down the rounded upper shoulder
 * and never climbs onto the upturned tail feathers!).
 */
function torsoBackOnlyY(bx, bz, clamp) {
  const tz = (bz - 33.2) / 18.0;
  const tx = bx / 21.0;
  let yNeck = 99;
  if (bz >= 44 && bz <= 60) {
    const nx = bx / 12.4;
    if (Math.abs(nx) < 1.0) yNeck = 1.3 - 12.0 * Math.sqrt(Math.max(0, 1 - nx * nx));
  }
  let yTorso = 99;
  const pear = 1.0 + 0.10 * clamp(-tz, -0.8, 0.8) - 0.03;
  const rem = 1.0 - tz * tz - (tx / pear) * (tx / pear);
  if (rem > 0) {
    yTorso = -2.8 - 22.8 * pear * Math.sqrt(rem);
  }
  return Math.min(yNeck, yTorso);
}

/**
 * Piece 2: Cozy Wrapped Knit Neck Scarf.
 * Attached via worldToBody around z ≈ 45..53.4, snugly below the opening bill in talk
 * and sleep, with a short front-right tucked end and a neat back-left shoulder tail
 * (staying clear of the upturned duck tail and all wing motions).
 */
export const neckScarfAccessory = {
  id: 'zaneta-neck-scarf',
  render({ vox, setVox, worldToBody, pose, spec, idx, dotLight, clamp }) {
    const { voxW: VOX_W, voxL: VOX_L, cx: CX, cy: CY } = spec;
    const { shadeEmerald, shadeCream } = makeAccessoryShaders(idx, dotLight);

    // Protect bill (orange) and facial ink/whites so bill rests cleanly over scarf in sleep/talk
    const isProtected = (ix, iy, iz) => {
      const cur = vox[(iz * VOX_L + iy) * VOX_W + ix];
      if (cur === 0) return false;
      if (cur >= idx.O_LIGHT && cur <= idx.O_DEEP) return true;
      if (cur === idx.INK || (cur >= idx.W_PURE && cur <= idx.W_SHADE)) return true;
      return false;
    };

    const COLLAR_CY = 0.55;

    for (let iz = 24; iz <= 72; iz++) {
      for (let iy = 12; iy <= 80; iy++) {
        for (let ix = 20; ix <= 75; ix++) {
          if (isProtected(ix, iy, iz)) continue;

          const [bx, by, bz] = worldToBody(ix - CX, iy - CY, iz);
          if (bz < 33.5 || bz > 55.2) continue;

          // --- 2a. Plump Wrapped Ribbed Knit Collar ---
          if (bz >= 43.2 && bz <= 54.4) {
            const relY = by - COLLAR_CY;
            const ang = Math.atan2(bx, relY); // 0 = front (+y), ±π = back (-y)
            const frontFactor = Math.max(0, Math.cos(ang));

            // Dips gently lower in front to clear closed & open bill cleanly
            const zBase = 49.45 - 1.25 * Math.pow(frontFactor, 1.35);
            // Gentle cozy wrapped-coil diagonal tilt
            const zCollar = zBase + 0.48 * Math.sin(ang - 0.65);
            const zHalf = 3.85;
            const uZ = (bz - zCollar) / zHalf;

            if (Math.abs(uZ) <= 1.0) {
              // Subtle cozy overlap bulge on front-right where the scarf wraps over itself
              const overlap = 0.72 * Math.exp(-Math.pow((ang - 0.52) / 0.62, 2));
              const rxOut = 15.05 + overlap * 0.55;
              const ryOut = 14.45 + overlap * 0.65;
              const rNorm = Math.hypot(bx / rxOut, relY / ryOut);

              if (rNorm <= 1.0 && rNorm >= 0.58) {
                const uR = rNorm > 0.70 ? (rNorm - 0.70) / 0.30 : 0;
                const rollDist = Math.pow(uR, 2.25) + Math.pow(Math.abs(uZ), 2.25);

                if (rollDist <= 1.0) {
                  const rLen = Math.hypot(bx / rxOut, relY / ryOut) || 1;
                  let nx = (bx / rxOut) / rLen;
                  let ny = (relY / ryOut) / rLen;
                  let nz = uZ * 0.82;
                  const nLen = Math.hypot(nx, ny, nz) || 1;
                  nx /= nLen; ny /= nLen; nz /= nLen;

                  // Double-wrap horizontal fold crease & subtle vertical knit ribbing
                  const foldZ = -0.04 + 0.16 * Math.sin(ang + 0.35);
                  const inFold = Math.abs(uZ - foldZ) < 0.16 && rNorm > 0.84;
                  const rib = Math.sin(ang * 14.0) * 0.08;
                  const bias = (inFold ? -0.46 : rib) + (uZ < -0.68 ? -0.14 : 0);

                  // Crisp knitted cream-gold accent stripe wrapping neatly around lower coil
                  const isStripe = uZ >= -0.68 && uZ <= -0.32 && !inFold;
                  const col = isStripe
                    ? shadeCream(nx, ny, nz, bias * 0.6)
                    : shadeEmerald(nx, ny, nz, bias);
                  setVox(ix, iy, iz, col);
                  continue;
                }
              }
            }
          }

          // --- 2b. Cozy Front-Right Tucked Scarf End (clear of sleep bill & code wings!) ---
          if (bx >= 3.0 && bx <= 12.6 && by >= 6.0 && bz >= 34.8 && bz <= 47.6) {
            const u = clamp((47.2 - bz) / 9.8, 0, 1); // 0 at collar -> 1 at hem (bz = 37.4)
            const isFringe = bz < 37.4;
            const cxEnd = 7.1 + 0.85 * u;
            const hwEnd = 2.85 + 0.35 * u;
            const wx = (bx - cxEnd) / hwEnd;

            if (Math.abs(wx) <= 1.0) {
              const inTassel = !isFringe || (
                bz >= 35.1 && (
                  Math.abs(wx) <= 0.24 ||
                  (Math.abs(wx) >= 0.48 && Math.abs(wx) <= 0.92)
                )
              );
              if (inTassel) {
                const ySurf = torsoFrontY(bx, bz, clamp);
                if (ySurf > 0) {
                  const edgeBulge = Math.sqrt(Math.max(0.18, 1.0 - 0.62 * wx * wx));
                  const thickOut = (isFringe ? 1.85 : 2.55) * edgeBulge;
                  if (by >= ySurf - 1.3 && by <= ySurf + thickOut) {
                    let nx = wx * 0.52 + 0.22;
                    let ny = 0.82;
                    let nz = isFringe ? -0.25 : 0.26;
                    const len = Math.hypot(nx, ny, nz) || 1;
                    nx /= len; ny /= len; nz /= len;

                    const rib = Math.sin(wx * Math.PI * 2.5) * 0.08;
                    // Crisp emerald band separates the cream-gold stripe from the cream fringed tassels!
                    const isStripe = u >= 0.48 && u <= 0.67;
                    const col = (isFringe || isStripe)
                      ? shadeCream(nx, ny, nz, isFringe ? -0.08 : rib * 0.5)
                      : shadeEmerald(nx, ny, nz, rib + (u < 0.14 ? -0.22 : 0));
                    setVox(ix, iy, iz, col);
                    continue;
                  }
                }
              }
            }
          }

          // --- 2c. Neat Back-Left Shoulder Scarf Tail (hugging torso cleanly clear of upturned tail & left wing!) ---
          if (bx >= -15.0 && bx <= -6.8 && by <= -7.5 && by >= -20.8 && bz >= 36.8 && bz <= 47.8) {
            const u = clamp((47.5 - bz) / 8.3, 0, 1); // 0 at collar -> 1 at hem (bz = 39.2)
            const isFringe = bz < 39.2;
            // Curves gently outward onto the upper back-left shoulder, cleanly outside the upturned central tail!
            const cxBack = -9.8 - 2.1 * u;
            const hwBack = 2.45 + 0.28 * u;
            const wx = (bx - cxBack) / hwBack;

            if (Math.abs(wx) <= 1.0) {
              const inTassel = !isFringe || (
                bz >= 37.1 && (
                  Math.abs(wx) <= 0.24 ||
                  (Math.abs(wx) >= 0.48 && Math.abs(wx) <= 0.92)
                )
              );
              if (inTassel) {
                const ySurf = torsoBackOnlyY(bx, bz, clamp);
                if (ySurf < 0) {
                  const edgeBulge = Math.sqrt(Math.max(0.18, 1.0 - 0.62 * wx * wx));
                  const thickOut = (isFringe ? 1.80 : 2.45) * edgeBulge;
                  if (by <= ySurf + 1.3 && by >= Math.max(-20.6, ySurf - thickOut)) {
                    let nx = wx * 0.48 - 0.36;
                    let ny = -0.78;
                    let nz = isFringe ? -0.18 : 0.30;
                    const len = Math.hypot(nx, ny, nz) || 1;
                    nx /= len; ny /= len; nz /= len;

                    const rib = Math.sin(wx * Math.PI * 2.5) * 0.08;
                    const isStripe = u >= 0.48 && u <= 0.68;
                    const col = (isFringe || isStripe)
                      ? shadeCream(nx, ny, nz, isFringe ? -0.06 : rib * 0.5)
                      : shadeEmerald(nx, ny, nz, rib + (u < 0.16 ? -0.22 : 0));
                    setVox(ix, iy, iz, col);
                  }
                }
              }
            }
          }
        }
      }
    }
  },
};

export const ZANETA_ACCESSORIES = [neckScarfAccessory, crownBowAccessory];
