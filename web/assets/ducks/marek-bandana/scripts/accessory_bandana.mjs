/**
 * Modular Tied Charcoal-Indigo Developer Bandana / Headband accessory
 * for Marek Marucha ("marek-bandana").
 *
 * Features:
 * - Snug 360-degree folded forehead band sitting cleanly above the eyes
 *   with smooth yellow crown peeking out the top
 * - Bold crimson-ember center trim stripe + subtle front brow pixel emblem
 * - Sculpted 3D cinched rear knot with two symmetric flared cloth ribbon tails
 *   that flutter organically with pose.tailWag, pose.capBounceZ & pose.capTiltPitch
 */
import { createDuckPalette } from '../../../shared/palette.mjs';

export const MAREK_BANDANA_PALETTE = createDuckPalette({
  // 18 core body/white/FX colors + 7 bandana swatches = 25 total colors (strictly <= 28)
  accessorySwatches: [
    // Bridged deep charcoal-indigo cloth ramp (steps cleanly into #151220 ink)
    { key: 'BAND_HI',     rgba: [98, 110, 144, 255],  crease: 'BAND_SHADOW' }, // #626E90 crisp steel-slate highlight
    { key: 'BAND_CORE',   rgba: [64, 70, 98, 255],    crease: 'BAND_SHADOW' }, // #404662 deep developer charcoal-indigo
    { key: 'BAND_SHADOW', rgba: [44, 48, 72, 255],    crease: 'BAND_DEEP' },   // #2C3048 rich indigo fold shadow
    { key: 'BAND_DEEP',   rgba: [29, 31, 50, 255],    crease: 'BAND_DEEP' },   // #1D1F32 midnight-indigo crease
    // Bold crimson-ember center stripe & tail trim accent ramp
    { key: 'TRIM_HI',     rgba: [255, 116, 84, 255],  crease: 'TRIM_SHADOW' }, // #FF7454 warm ember highlight
    { key: 'TRIM_CORE',   rgba: [218, 52, 56, 255],   crease: 'TRIM_SHADOW' }, // #DA3438 vivid crimson stripe
    { key: 'TRIM_SHADOW', rgba: [142, 26, 48, 255],   crease: 'TRIM_SHADOW' }, // #8E1A30 deep crimson-plum shadow
  ],
});

export const marekBandanaAccessory = {
  id: 'marek-bandana',
  render({ setVox, worldToHead, pose, spec, head, idx, dotLight, clamp }) {
    const { cx: CX, cy: CY, voxW: VOX_W, voxL: VOX_L, voxH: VOX_H } = spec;
    const { cy: HEAD_CY, cz: HEAD_CZ, rx: HEAD_RX, ry: HEAD_RY, rz: HEAD_RZ } = head;

    function shadeBand(nx, ny, nz, foldShade = 0) {
      const ndl = dotLight(nx, ny, nz) - foldShade;
      if (ndl > 0.64) return idx.BAND_HI;
      if (ndl > -0.10) return idx.BAND_CORE;
      if (ndl > -0.48) return idx.BAND_SHADOW;
      return idx.BAND_DEEP;
    }

    function shadeTrim(nx, ny, nz, foldShade = 0) {
      const ndl = dotLight(nx, ny, nz) - foldShade;
      if (ndl > 0.56) return idx.TRIM_HI;
      if (ndl > -0.18) return idx.TRIM_CORE;
      return idx.TRIM_SHADOW;
    }

    // Rear knot center in head-local space (solidly fused into back of band, tucked cleanly below crown)
    const KNOT_Y = -18.2;
    const KNOT_Z = 72.1;

    // Symmetric dynamic flutter parameters for the two rear ribbon tails.
    // Note: at idle F00, pose.tailWag === 0, keeping exact X-mirror symmetry (0° === 180°).
    const liftZ = pose.capBounceZ * 1.25 - pose.capTiltPitch * 8.0;
    const swayX = pose.tailWag * 6.0;
    const altZ = pose.tailWag * 3.4;

    // Pre-sample both rear tail spines (17 samples -> 16 crisp segments) for fast exact distance + tangent
    const TAIL_STEPS = 16;
    const tails = [-1, 1].map((side) => {
      const pts = new Array(TAIL_STEPS + 1);
      for (let i = 0; i <= TAIL_STEPS; i++) {
        const s = i / TAIL_STEPS;
        const px = side * (1.6 + 7.1 * Math.pow(s, 0.85)) + swayX * s * s;
        const py = -18.5 - 8.8 * s;
        const pz =
          72.2 -
          3.6 * Math.pow(s, 1.35) +
          1.7 * Math.sin(s * Math.PI) +
          liftZ * s * s +
          side * altZ * Math.sin(s * Math.PI * 1.15);
        pts[i] = [px, py, pz];
      }
      // Compute normalized segment tangents & local oriented ribbon frame (T, W_out, N_up)
      const segs = new Array(TAIL_STEPS);
      for (let i = 0; i < TAIL_STEPS; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const len2 = dx * dx + dy * dy + dz * dz || 1;
        const len = Math.sqrt(len2);
        const tx = dx / len, ty = dy / len, tz = dz / len;

        // Broad face angled gracefully up & slightly outward (mirror-symmetric in side!)
        const rx = side * 0.36, ry = 0.0, rz = 0.933;
        const rDotT = rx * tx + ry * ty + rz * tz;
        let nx = rx - rDotT * tx;
        let ny = ry - rDotT * ty;
        let nz = rz - rDotT * tz;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        nx /= nLen; ny /= nLen; nz /= nLen;

        // W = T x N; orient so W points outward (+side in X) for clean mirror symmetry
        let wx = ty * nz - tz * ny;
        let wy = tz * nx - tx * nz;
        let wz = tx * ny - ty * nx;
        const wLen = Math.hypot(wx, wy, wz) || 1;
        wx /= wLen; wy /= wLen; wz /= wLen;
        if (wx * side < 0) {
          wx = -wx; wy = -wy; wz = -wz;
        }

        segs[i] = {
          ax: a[0], ay: a[1], az: a[2],
          dx, dy, dz, len2,
          tx, ty, tz,
          wx, wy, wz,
          nx, ny, nz,
          s0: i / TAIL_STEPS,
          s1: (i + 1) / TAIL_STEPS,
        };
      }
      return { side, segs };
    });

    // Generous world-space scan box covering head band + knot + tails across all 9 animations
    const izMin = 48;
    const izMax = Math.min(VOX_H - 1, 102);
    const iyMin = 4;
    const iyMax = Math.min(VOX_L - 1, 86);
    const ixMin = 12;
    const ixMax = Math.min(VOX_W - 1, 83);

    for (let iz = izMin; iz <= izMax; iz++) {
      for (let iy = iyMin; iy <= iyMax; iy++) {
        for (let ix = ixMin; ix <= ixMax; ix++) {
          const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);

          // Fast head-local reject outside bandana + knot + tails envelope
          if (hz < 59.0 || hz > 82.0 || hy < -35.0 || hy > 24.0 || Math.abs(hx) > 23.0) continue;

          const dx = hx;
          const dy = hy - HEAD_CY;
          const dz = hz - HEAD_CZ;

          // --- 1. SNUG 360-DEGREE FOLDED FOREHEAD BAND ---
          if (hz >= 69.2 && hz <= 80.2 && hy >= -20.5 && hy <= 23.5) {
            const rHoriz = Math.hypot(dx / HEAD_RX, dy / HEAD_RY);
            if (rHoriz > 0.45) {
              const yFrac = clamp(dy / (HEAD_RY * rHoriz), -1, 1);
              const zMid = 74.5 + 1.85 * yFrac;
              const halfH = 2.82 + 0.18 * yFrac;
              const uBand = (hz - zMid) / halfH;

              if (Math.abs(uBand) <= 1.0) {
                const dzNorm = dz / HEAD_RZ;
                const sHead = dzNorm * dzNorm < 0.99 ? Math.sqrt(1 - dzNorm * dzNorm) : 0.1;
                const radialOut = (rHoriz - sHead) * 18.1;

                // Chunky rounded cloth cross-section + subtle folded ridges
                const edgeCurve = Math.sqrt(Math.max(0, 1 - 0.65 * uBand * uBand));
                const foldRidge = 0.20 * Math.cos(uBand * Math.PI * 2.0);
                // Slight raised brow emblem pad at dead-center front
                const isFrontCenter = yFrac > 0.82 && Math.abs(dx) <= 3.6 && Math.abs(uBand) <= 0.65;
                const emblemBump = isFrontCenter
                  ? 0.38 * Math.max(0, 1 - (Math.abs(dx) / 3.6 + Math.abs(uBand) / 0.65) * 0.7)
                  : 0;
                const protrude = 1.48 + 0.70 * edgeCurve + foldRidge + emblemBump;

                // Wall thickness >= 3.2 vox (extends safely -1.6 vox inside head shell -> zero pinholes!)
                if (radialOut >= -1.6 && radialOut <= protrude) {
                  let nx = dx / HEAD_RX;
                  let ny = dy / HEAD_RY;
                  let nz = dz / HEAD_RZ + 0.52 * uBand * Math.abs(uBand);
                  const nLen = Math.hypot(nx, ny, nz) || 1;
                  nx /= nLen; ny /= nLen; nz /= nLen;

                  // Subtle stitched fold grooves flanking the center crimson stripe + rear tension folds
                  const seamDist = Math.abs(Math.abs(uBand) - 0.34);
                  let foldShade = seamDist < 0.10 ? 0.24 : 0.0;
                  if (yFrac < -0.50) {
                    const tension = Math.sin((hz - zMid) * 1.45 - Math.abs(dx) * 0.26);
                    if (tension > 0.72) foldShade += 0.24;
                  }

                  // Front center debugger diamond emblem + crisp 360-degree crimson center trim stripe
                  const frontDiamond =
                    yFrac > 0.80 && Math.abs(dx) / 3.0 + Math.abs(uBand) / 0.66 <= 1.0;
                  const frontSpark =
                    yFrac > 0.84 && Math.abs(dx) <= 1.05 && Math.abs(uBand) <= 0.22;

                  let col;
                  if (frontSpark) {
                    col = idx.W_PURE;
                  } else if (frontDiamond || Math.abs(uBand) <= 0.30) {
                    col = shadeTrim(nx, ny, nz, foldShade * 0.6);
                  } else {
                    col = shadeBand(nx, ny, nz, foldShade);
                  }
                  setVox(ix, iy, iz, col);
                  continue;
                }
              }
            }
          }

          // --- 2. SCULPTED 3D REAR KNOT + CINCHED GATHER COLLARS ---
          if (hy <= -14.0 && hy >= -23.0 && Math.abs(hx) <= 8.2 && hz >= 68.0 && hz <= 76.5) {
            const kx = hx;
            const ky = hy - KNOT_Y;
            const kz = hz - KNOT_Z;

            // Central sculpted cloth knot with slight cinched waist & crisp center wrap
            const waist = 1.0 - 0.08 * Math.exp(-(kx * kx) / 4.0);
            const wrapBulge = Math.abs(kx) <= 1.85 ? 1.06 : 1.0;
            const dKnot =
              (kx / 4.55) ** 2 +
              (ky / (3.35 * wrapBulge)) ** 2 +
              (kz / (3.05 * waist * wrapBulge)) ** 2;

            // Left/right cinched gather shoulders fusing the band smoothly into the knot
            const gx = Math.abs(hx) - 4.2;
            const gy = hy - (KNOT_Y + 1.4);
            const gz = hz - KNOT_Z;
            const dGather = (gx / 2.8) ** 2 + (gy / 2.2) ** 2 + (gz / 2.35) ** 2;

            if (dKnot <= 1.0 || dGather <= 1.0) {
              let nx, ny, nz;
              if (dKnot <= 1.0) {
                nx = kx / 4.55;
                ny = ky / 3.35;
                nz = kz / 3.05;
              } else {
                nx = (hx >= 0 ? gx : -gx) / 2.8;
                ny = gy / 2.2;
                nz = gz / 2.35;
              }
              const nLen = Math.hypot(nx, ny, nz) || 1;
              nx /= nLen; ny /= nLen; nz /= nLen;

              // Crisp knot-wrap fold grooves flanking the central knot cinch
              const isCinchCrease = Math.abs(Math.abs(kx) - 1.95) < 0.55;
              const isKnotTrim = dKnot <= 1.0 && Math.abs(kx) <= 1.75 && Math.abs(kz) <= 1.35;
              const col = isKnotTrim
                ? shadeTrim(nx, ny, nz, isCinchCrease ? 0.25 : 0)
                : shadeBand(nx, ny, nz, isCinchCrease ? 0.28 : 0);
              setVox(ix, iy, iz, col);
              continue;
            }
          }

          // --- 3. TWO SYMMETRIC FLARED FLUTTERING CLOTH RIBBON TAILS ---
          if (hy <= -17.0 && hy >= -34.5 && hz >= 59.5 && hz <= 78.0 && Math.abs(hx) <= 16.0) {
            let bestDist = 999;
            let bestHit = null;

            for (let tIdx = 0; tIdx < 2; tIdx++) {
              const tail = tails[tIdx];
              // Quick side reject with margin for flutter sway
              if (tail.side * hx < -2.2) continue;

              const segs = tail.segs;
              for (let i = 0; i < TAIL_STEPS; i++) {
                const seg = segs[i];
                const vx = hx - seg.ax;
                const vy = hy - seg.ay;
                const vz = hz - seg.az;
                const tRaw = (vx * seg.dx + vy * seg.dy + vz * seg.dz) / seg.len2;
                const t = clamp(tRaw, 0, 1);

                const rx = vx - t * seg.dx;
                const ry = vy - t * seg.dy;
                const rz = vz - t * seg.dz;
                const dist2 = rx * rx + ry * ry + rz * rz;
                if (dist2 > 14.0 || dist2 >= bestDist) continue;

                const s = seg.s0 + t * (seg.s1 - seg.s0);
                // Oriented flat cloth ribbon coordinates
                const uW = rx * seg.wx + ry * seg.wy + rz * seg.wz;
                const uN = rx * seg.nx + ry * seg.ny + rz * seg.nz;

                // Bold flared ribbon width & solid >= 2.7 vox thickness (zero pinholes/specks!)
                const rW = 1.65 + 1.15 * Math.sin(s * Math.PI * 0.72);
                const rN = 1.62 - 0.22 * s;

                // Stylish wind-swept diagonal cloth hem cut at tip (strictly mirror-symmetric!)
                const sMax = 1.0 - 0.06 * clamp(uW / rW, -1, 1);
                if (s > sMax) continue;

                const normW = Math.abs(uW) / rW;
                const normN = Math.abs(uN) / rN;
                const dRib = Math.pow(normW, 2.4) + Math.pow(normN, 2.4);
                if (dRib <= 1.0) {
                  bestDist = dist2;
                  bestHit = { s, uW, uN, rW, rN, seg };
                }
              }
            }

            if (bestHit) {
              const { s, uW, uN, rW, rN, seg } = bestHit;
              const nw = uW / rW;
              const nn = uN / rN;
              let nx = nw * seg.wx * 0.65 + nn * seg.nx;
              let ny = nw * seg.wy * 0.65 + nn * seg.ny;
              let nz = nw * seg.wz * 0.65 + nn * seg.nz;
              const nLen = Math.hypot(nx, ny, nz) || 1;
              nx /= nLen; ny /= nLen; nz /= nLen;

              // Subtle lengthwise cloth crease + crisp crimson band near each flared ribbon tip
              const clothFold = Math.abs(uW) < 0.45 && s > 0.15 && s < 0.68 ? 0.18 : 0.0;
              const isTipStripe = s >= 0.70 && s <= 0.87;
              const col = isTipStripe
                ? shadeTrim(nx, ny, nz, 0)
                : shadeBand(nx, ny, nz, clothFold);
              setVox(ix, iy, iz, col);
            }
          }
        }
      }
    }
  },
};
