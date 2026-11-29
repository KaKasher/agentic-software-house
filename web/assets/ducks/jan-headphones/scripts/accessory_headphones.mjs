/**
 * Modular Chunky Retro Over-Ear Studio Headphones accessory (Jan Pieprzyca).
 * Attaches cleanly onto the shared Base Yellow Duck head transform via worldToHead,
 * featuring plush dark charcoal foam earpads, vivid retro teal-cyan earcups with
 * brushed-silver center medallions, metallic slider yokes, and a thick dual-layer
 * padded over-head arch hugging the crown with subtle secondary bounce.
 */
import { createDuckPalette } from '../../../shared/palette.mjs';

export const JAN_HEADPHONES_PALETTE = createDuckPalette({
  accessorySwatches: [
    // Bridged hue-shifted retro teal-cyan outer shell ramp (warm mint hi -> deep indigo-teal)
    { key: 'HP_TEAL_HI',     rgba: [98, 240, 226, 255],  crease: 'HP_TEAL_SHADOW' }, // #62F0E2
    { key: 'HP_TEAL_CORE',   rgba: [31, 196, 200, 255],  crease: 'HP_TEAL_SHADOW' }, // #1FC4C8
    { key: 'HP_TEAL_SHADOW', rgba: [19, 132, 154, 255],  crease: 'HP_TEAL_DEEP' },   // #13849A
    { key: 'HP_TEAL_DEEP',   rgba: [16, 76, 106, 255],   crease: 'HP_TEAL_DEEP' },   // #104C6A
    // Bridged dark charcoal / slate foam cushions & leather headband underside
    { key: 'HP_PAD_HI',      rgba: [104, 114, 136, 255], crease: 'HP_PAD_CORE' },    // #687288
    { key: 'HP_PAD_CORE',    rgba: [64, 70, 90, 255],    crease: 'HP_PAD_DEEP' },    // #40465A
    { key: 'HP_PAD_DEEP',    rgba: [38, 40, 58, 255],    crease: 'INK' },            // #26283A
  ],
});

export const headphonesAccessory = {
  id: 'jan-headphones',
  render({ setVox, worldToHead, pose, spec, head, idx, dotLight, rotX, clamp }) {
    const { cx: CX, cy: CY, voxH: VOX_H } = spec;

    // Centered cleanly behind eyes & cheeks (eyes sit at y > 13, bill at y > 13)
    const HP_CY = 1.0;
    const HP_CZ = 68.0;

    // Subtle secondary bounce & tilt, damped so embedded cushions maintain zero gaps in all frames
    const bounceZ = pose.capBounceZ * 0.50;
    const tiltPitch = pose.capTiltPitch * 0.50;

    // Headband arch ellipses in (|hx|, dz) centered at (0, HP_CZ)
    // Inner ellipse embeds ~1.3 vox inside head (rx=18.4, rz=15.6) -> zero floating gap even at jump apex
    const BAND_RX_IN = 17.2;
    const BAND_RZ_IN = 14.3;
    const BAND_RX_OUT = 22.2;
    const BAND_RZ_OUT = 20.5; // crown top at z = 68.0 + 20.5 = 88.5

    function shadeTeal(nx, ny, nz) {
      const ndl = dotLight(nx, ny, nz);
      if (ndl > 0.62) return idx.HP_TEAL_HI;
      if (ndl > -0.06) return idx.HP_TEAL_CORE;
      if (ndl > -0.46) return idx.HP_TEAL_SHADOW;
      return idx.HP_TEAL_DEEP;
    }

    function shadePad(nx, ny, nz) {
      const ndl = dotLight(nx, ny, nz);
      if (ndl > 0.36) return idx.HP_PAD_HI;
      if (ndl > -0.34) return idx.HP_PAD_CORE;
      return idx.HP_PAD_DEEP;
    }

    function shadeSilver(nx, ny, nz) {
      const ndl = dotLight(nx, ny, nz);
      if (ndl > 0.44) return idx.W_PURE;
      if (ndl > -0.22) return idx.W_MID;
      return idx.W_SHADE;
    }

    // Symmetric X bounds (10 + 85 === 95 === voxW - 1) preserve exact 0° === 180° width symmetry
    for (let iz = 44; iz <= VOX_H - 1; iz++) {
      for (let iy = 20; iy <= 84; iy++) {
        for (let ix = 10; ix <= 85; ix++) {
          let [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
          hz -= bounceZ;
          if (tiltPitch !== 0) {
            let tx = hx;
            let ty = hy - HP_CY;
            let tz = hz - HP_CZ;
            [tx, ty, tz] = rotX(tx, ty, tz, -tiltPitch);
            hx = tx;
            hy = ty + HP_CY;
            hz = tz + HP_CZ;
          }

          const ax = Math.abs(hx);
          const sx = hx < 0 ? -1 : 1;
          const dy = hy - HP_CY;
          const dz = hz - HP_CZ;

          // Quick bounding reject in headphone-local space
          if (ax > 25.5 || Math.abs(dy) > 8.2 || dz < -8.0 || dz > 21.0) continue;

          const rCup = Math.hypot(dy, dz);

          // --- 1. CHUNKY ROUNDED EARCUPS (strictly symmetric left & right) ---
          if (ax >= 14.5 && rCup <= 7.45) {
            // 1a. Crisp brushed-silver raised center disc medallion
            if (ax >= 23.0 && rCup <= 3.15) {
              const discMaxX = 24.85 - 0.30 * (rCup / 3.15) ** 2;
              if (ax <= discMaxX) {
                const dny = dy * 0.16;
                const dnz = dz * 0.18 + 0.14;
                const len = Math.hypot(0.65, dny, dnz) || 1;
                setVox(ix, iy, iz, shadeSilver((sx * 0.65) / len, dny / len, dnz / len));
                continue;
              }
            }

            // 1b. Recessed dark charcoal bezel ring framing the center disc
            if (ax >= 23.3 && ax <= 24.35 && rCup > 3.15 && rCup <= 4.05) {
              setVox(ix, iy, iz, dz > 0.5 ? idx.HP_PAD_CORE : idx.HP_PAD_DEEP);
              continue;
            }

            // 1c. Vibrant retro teal-cyan outer earcup shell (chamfered chunky studio drum)
            if (ax >= 19.5 && ax <= 24.4) {
              let rShell = 6.80;
              if (ax > 22.6) {
                const u = clamp((ax - 22.6) / 1.8, 0, 1);
                rShell = 5.0 + 1.8 * Math.sqrt(Math.max(0, 1 - u * u));
              } else if (ax < 20.1) {
                // Soft inner bevel tucking smoothly into the wider foam cushion
                const u = clamp((20.1 - ax) / 0.6, 0, 1);
                rShell = 6.80 - 0.35 * u * u;
              }
              if (rCup <= rShell) {
                const invR = rCup > 0.001 ? 1 / rCup : 0;
                const bevelMix = clamp((ax - 22.4) / 2.0, 0, 1);
                let nx = sx * (0.28 + 0.72 * bevelMix);
                let ny = dy * invR * (1.0 - 0.72 * bevelMix);
                let nz = dz * invR * (1.0 - 0.72 * bevelMix);
                const len = Math.hypot(nx, ny, nz) || 1;
                nx /= len; ny /= len; nz /= len;
                setVox(ix, iy, iz, shadeTeal(nx, ny, nz));
                continue;
              }
            }

            // 1d. Plush dark charcoal foam earpad cushion pressing flush against yellow head
            const hdy = (hy - head.cy) / head.ry;
            const hdz = (hz - head.cz) / head.rz;
            const hRadSq = 1.0 - hdy * hdy - hdz * hdz;
            const hxHead = hRadSq > 0 ? head.rx * Math.sqrt(hRadSq) : 14.5;
            const padInnerX = Math.max(14.8, hxHead - 1.6);

            if (ax >= padInnerX && ax <= 20.0) {
              const padT = clamp((ax - 18.2) / 1.8, 0, 1);
              const rPad = 7.25 - 0.55 * padT * padT;
              if (rCup <= rPad) {
                const invR = rCup > 0.001 ? 1 / rCup : 0;
                const len = Math.hypot(0.24, dy * invR, dz * invR) || 1;
                setVox(ix, iy, iz, shadePad((sx * 0.24) / len, (dy * invR) / len, (dz * invR) / len));
                continue;
              }
            }
          }

          // --- 2. THICK PADDED OVER-HEAD ARCH + STUDIO SLIDER COLLARS ---
          if (dz >= 4.2) {
            const eIn = Math.hypot(ax / BAND_RX_IN, dz / BAND_RZ_IN);
            const eOut = Math.hypot(ax / BAND_RX_OUT, dz / BAND_RZ_OUT);

            // Sleek dark-slate studio yoke collar right above each earcup (flush profile, zero protruding stray pixels)
            const isYokeZ = dz >= 6.2 && dz <= 8.2;

            if (eIn >= 1.0 && eOut <= 1.0) {
              const archSin = dz / Math.max(0.001, Math.hypot(ax, dz));
              const halfY = 3.6 + 1.4 * Math.pow(archSin, 0.70); // 10 vox wide at crown, 7.8 vox at yoke

              if (Math.abs(dy) <= halfY) {
                const fRad = clamp((eIn - 1.0) / Math.max(0.001, (eIn - 1.0) + (1.0 - eOut)), 0, 1);
                const vRad = (fRad - 0.5) * 2.0; // -1 inner .. +1 outer
                const vY = dy / halfY;

                // Rounded outer pillow profile; fuller inner underside so cushion hugs crown with zero gap
                const cross = Math.pow(Math.max(0, vRad), 2.5) + Math.pow(Math.abs(vY), 3.2);
                if (cross <= 1.0) {
                  // Smooth outward arch normal
                  let nx = sx * (ax / (BAND_RX_OUT * BAND_RX_OUT));
                  let nz = dz / (BAND_RZ_OUT * BAND_RZ_OUT);
                  const rLen = Math.hypot(nx, nz) || 1;
                  nx /= rLen; nz /= rLen;
                  let ny = vY * 0.55;
                  const nLen = Math.hypot(nx, ny, nz) || 1;
                  nx /= nLen; ny /= nLen; nz /= nLen;

                  if (isYokeZ && fRad >= 0.42) {
                    // Dark charcoal/gunmetal hinge collar with crisp centered brushed-silver slider pin on the side
                    if (fRad >= 0.72 && Math.abs(dy) <= 1.6 && dz >= 6.75 && dz <= 7.75) {
                      setVox(ix, iy, iz, shadeSilver(nx, ny, nz));
                    } else {
                      setVox(ix, iy, iz, shadePad(nx, ny, nz));
                    }
                  } else if (fRad < 0.50) {
                    // Plush dark charcoal leather inner underside hugging the yellow crown cleanly (~2px visible)
                    setVox(ix, iy, iz, shadePad(nx, ny, nz));
                  } else {
                    // Vivid retro teal-cyan outer headband shell (>= 3 vox thick)
                    setVox(ix, iy, iz, shadeTeal(nx, ny, nz));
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
