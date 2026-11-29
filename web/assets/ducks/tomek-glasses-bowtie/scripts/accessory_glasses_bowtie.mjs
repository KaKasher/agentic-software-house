/**
 * Modular Tomek Wróbel accessories:
 * 1. Chunky Round Tortoiseshell / Espresso-Rim Spectacles (attached via worldToHead)
 *    - Open-center circular lens rings framing all 8 facial expressions unobstructed
 *    - Arched keyhole nose bridge cleanly above the orange bill base
 *    - Sleek temple arms with amber-bronze hinge rivets & downward ear hooks
 * 2. Plush Sculpted Burgundy/Wine Bow Tie + Neck Band (attached via worldToBody)
 *    - Perched cleanly at throat crease above chest shine and below talking/sleeping bill
 *    - Central pillowy knot, flared pleated wings, and sleek 360-degree silk collar band
 */
import { createDuckPalette } from '../../../shared/palette.mjs';

export const TOMEK_PALETTE = createDuckPalette({
  accessorySwatches: [
    // Rich warm tortoiseshell-espresso spectacles ramp (4 colors; high contrast vs yellow head, distinct from #151220 ink)
    { key: 'TOR_HI',     rgba: [188, 108, 48, 255], crease: 'TOR_SHADOW' }, // #BC6C30 warm amber-bronze specular / tortoise fleck
    { key: 'TOR_CORE',   rgba: [116, 60, 32, 255],  crease: 'TOR_SHADOW' }, // #743C20 rich chestnut-tortoiseshell core
    { key: 'TOR_SHADOW', rgba: [76, 38, 24, 255],   crease: 'TOR_DEEP' },   // #4C2618 warm dark espresso-mahogany
    { key: 'TOR_DEEP',   rgba: [46, 24, 20, 255],   crease: 'TOR_DEEP' },   // #2E1814 deep roasted walnut
    // Plush burgundy / wine bow tie ramp (4 colors)
    { key: 'BOW_HI',     rgba: [214, 72, 108, 255], crease: 'BOW_SHADOW' }, // #D6486C satin rose-garnet highlight
    { key: 'BOW_CORE',   rgba: [162, 30, 68, 255],  crease: 'BOW_SHADOW' }, // #A21E44 rich burgundy-wine
    { key: 'BOW_SHADOW', rgba: [114, 18, 52, 255],  crease: 'BOW_DEEP' },   // #721234 deep merlot shadow
    { key: 'BOW_DEEP',   rgba: [68, 14, 42, 255],   crease: 'BOW_DEEP' },   // #440E2A dark plum-bordeaux crease
  ],
});

/**
 * Chunky Round Tortoiseshell Spectacles mounted cleanly onto the head transform.
 */
export const spectaclesAccessory = {
  id: 'round-tortoiseshell-spectacles',
  render({ vox, setVox, worldToHead, spec, head, idx, dotLight, clamp }) {
    const { cx: CX, cy: CY, voxW: VOX_W, voxL: VOX_L, voxH: VOX_H } = spec;
    const { cy: HEAD_CY, cz: HEAD_CZ, rx: HEAD_RX, ry: HEAD_RY, rz: HEAD_RZ } = head;

    const isOrangeBill = (val) => val >= idx.O_LIGHT && val <= idx.O_DEEP;

    function shadeTortoise(nx, ny, nz, ax, hy, hz, isRivet = false) {
      if (isRivet) return idx.TOR_HI;
      const ndl = dotLight(nx, ny, nz);
      // Deliberate broad tortoiseshell amber patches so frames look richly mottled without 1px noise
      const mottle = Math.sin(ax * 0.38 + (hz - HEAD_CZ) * 0.46 + hy * 0.14);
      if (ndl > 0.62 || (ndl > 0.18 && mottle > 0.64)) return idx.TOR_HI;
      if (ndl > -0.06 || (ndl > -0.28 && mottle > 0.34)) return idx.TOR_CORE;
      if (ndl > -0.44) return idx.TOR_SHADOW;
      return idx.TOR_DEEP;
    }

    // Lens ring parameters in cylindrical head coordinates (au = |theta| * HEAD_RX, v = hz - HEAD_CZ)
    // Eyes span au in [4.8, 12.7], hz in [66.5, 71.5] (sparkle: [65.8, 71.8]).
    // Slightly upward center compensates for isometric 24 deg downward camera projection shift!
    const RING_U_CENTER = 8.7;
    const RING_V_CENTER = 1.85; // hz = 69.85
    const RIN_U = 4.75;
    const RIN_V = 4.30;
    const ROUT_U = 6.55;
    const ROUT_V = 6.05;

    for (let iz = 56; iz <= Math.min(VOX_H - 1, 90); iz++) {
      for (let iy = 24; iy <= 84; iy++) {
        for (let ix = 12; ix <= 83; ix++) {
          const [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
          const ax = Math.abs(hx);
          const ly = hy - HEAD_CY;
          const lz = hz - HEAD_CZ;

          // Quick spatial reject
          if (ax > 22.0 || ly < -11.5 || ly > 23.0 || lz < -6.5 || lz > 12.0) continue;

          // Existing voxel at this grid point (never overwrite the orange bill!)
          const curVal = vox[(iz * VOX_L + iy) * VOX_W + ix];
          if (isOrangeBill(curVal)) continue;

          // Normalized ellipsoid distance from head center
          const ex = hx / HEAD_RX;
          const ey = ly / HEAD_RY;
          const ez = lz / HEAD_RZ;
          const eRad = Math.sqrt(ex * ex + ey * ey + ez * ez);
          const rActual = Math.sqrt(hx * hx + ly * ly + lz * lz);
          const rSurf = eRad > 1e-4 ? rActual / eRad : HEAD_RX;
          const distOut = rActual - rSurf; // 0 = head surface, +2 = 2 vox proud

          // --- 1. OPEN-CENTER ROUND SPECTACLE RIMS + ARCHED NOSE BRIDGE (front hemisphere) ---
          if (ly > 2.5) {
            const theta = Math.atan2(hx, ly);
            const au = Math.abs(theta) * HEAD_RX;
            const du = au - RING_U_CENTER;
            const dv = lz - RING_V_CENTER;

            const inNorm2 = (du / RIN_U) ** 2 + (dv / RIN_V) ** 2;
            const outNorm2 = (du / ROUT_U) ** 2 + (dv / ROUT_V) ** 2;

            // 1a. Circular open-center rim (strictly empty when inNorm2 < 1.0!)
            if (inNorm2 >= 1.0 && outNorm2 <= 1.0) {
              // Stay cleanly clear of upper bill base (z >= 64.3; bill voxels already protected above)
              if (hz >= 64.3) {
                const ringFrac = clamp((Math.sqrt(outNorm2) - 0.70) / 0.30, 0, 1);
                const maxOut = 2.10 - 0.32 * (ringFrac - 0.5) * (ringFrac - 0.5) * 4;
                if (distOut >= -0.45 && distOut <= maxOut) {
                  const rimDirU = du / Math.max(0.5, ROUT_U);
                  const rimDirV = dv / Math.max(0.5, ROUT_V);
                  const signX = hx >= 0 ? 1 : -1;
                  const cosT = Math.cos(theta), sinT = Math.sin(theta);
                  const nx = ex + 0.55 * rimDirU * signX * cosT;
                  const ny = ey - 0.55 * rimDirU * Math.abs(sinT) + 0.35;
                  const nz = ez + 0.65 * rimDirV;
                  const len = Math.hypot(nx, ny, nz) || 1;
                  setVox(ix, iy, iz, shadeTortoise(nx / len, ny / len, nz / len, ax, hy, hz));
                  continue;
                }
              }
            }

            // 1b. Classic arched keyhole nose bridge connecting left & right rings
            // Spans across the gap |u| <= 3.1 (fuses cleanly into inner rim edges at au = 2.15)
            if (au <= 3.2) {
              const bridgeArchZ = 70.05 + 0.45 * Math.cos((au / 3.2) * Math.PI * 0.5);
              const bridgeHalfH = 0.95 + 0.18 * (au / 3.2);
              if (Math.abs(hz - bridgeArchZ) <= bridgeHalfH && distOut >= -0.4 && distOut <= 1.95) {
                const nz = (hz - bridgeArchZ) / bridgeHalfH;
                const len = Math.hypot(ex * 0.3, 0.85, nz * 0.65) || 1;
                setVox(ix, iy, iz, shadeTortoise((ex * 0.3) / len, 0.85 / len, (nz * 0.65) / len, ax, hy, hz));
                continue;
              }
            }

            // 1c. Outer temple endpiece / hinge lug smoothly bridging outer rim to temple arm
            if (au >= 13.8 && au <= 18.8) {
              const lugZ = 70.25;
              const lugHalfH = 1.10;
              if (Math.abs(hz - lugZ) <= lugHalfH && distOut >= -0.5 && distOut <= 1.90) {
                const isRivet = au >= 15.3 && au <= 16.8 && Math.abs(hz - lugZ) <= 0.52 && distOut > 1.15;
                const signX = hx >= 0 ? 1 : -1;
                const nz = (hz - lugZ) / lugHalfH;
                const len = Math.hypot(signX * 0.8, 0.55, nz * 0.5) || 1;
                setVox(
                  ix,
                  iy,
                  iz,
                  shadeTortoise((signX * 0.8) / len, 0.55 / len, (nz * 0.5) / len, ax, hy, hz, isRivet)
                );
                continue;
              }
            }
          }

          // --- 2. SLEEK TEMPLE ARMS + DOWNWARD EAR HOOKS ALONG SIDES OF HEAD ---
          // Runs continuously from hinge endpiece back along side of head to ly = -8.6
          if (ly <= 12.2 && ly >= -9.0 && ax >= 12.0) {
            let armZ = 70.25;
            let armHalfH = 0.92;
            if (ly < -4.2) {
              const hookT = clamp((-4.2 - ly) / 4.2, 0, 1);
              armZ = 70.25 - 3.6 * hookT * hookT;
              armHalfH = 0.92 - 0.12 * hookT;
            }
            if (Math.abs(hz - armZ) <= armHalfH) {
              // Hug the head sides smoothly (sleek 1.30 vox proud so BACK view stays tidy!)
              const armOut = ly < -5.5 ? 1.15 : 1.32;
              if (distOut >= -0.65 && distOut <= armOut) {
                const signX = hx >= 0 ? 1 : -1;
                const nz = (hz - armZ) / armHalfH;
                const len = Math.hypot(signX * 0.92, 0.12, nz * 0.55) || 1;
                setVox(ix, iy, iz, shadeTortoise((signX * 0.92) / len, 0.12 / len, (nz * 0.55) / len, ax, hy, hz));
              }
            }
          }
        }
      }
    }
  },
};

/**
 * Plush Sculpted Burgundy/Wine Bow Tie + Sleek 360-degree Silk Collar Band mounted on worldToBody.
 */
export const bowTieAccessory = {
  id: 'burgundy-bow-tie',
  render({ vox, setVox, worldToBody, spec, idx, dotLight, clamp }) {
    const { cx: CX, cy: CY, voxW: VOX_W, voxL: VOX_L, voxH: VOX_H } = spec;

    const isOrangeBill = (val) => val >= idx.O_LIGHT && val <= idx.O_DEEP;

    function shadeBowTie(nx, ny, nz, isCrease = false) {
      if (isCrease) return idx.BOW_DEEP;
      const ndl = dotLight(nx, ny, nz);
      if (ndl > 0.44) return idx.BOW_HI;
      if (ndl > -0.10) return idx.BOW_CORE;
      if (ndl > -0.48) return idx.BOW_SHADOW;
      return idx.BOW_DEEP;
    }

    const BOW_Z = 47.4;

    for (let iz = 36; iz <= Math.min(VOX_H - 1, 62); iz++) {
      for (let iy = 26; iy <= 74; iy++) {
        for (let ix = 24; ix <= 71; ix++) {
          const [bx, by, bz] = worldToBody(ix - CX, iy - CY, iz);
          const ax = Math.abs(bx);
          const dz = bz - BOW_Z;

          // Quick bounding reject
          if (ax > 15.0 || by < -12.5 || by > 20.5 || Math.abs(dz) > 6.5) continue;

          // Never bleed onto the orange bill in extreme sleepy head-droop poses
          const curVal = vox[(iz * VOX_L + iy) * VOX_W + ix];
          if (isOrangeBill(curVal)) continue;

          // --- 1. CENTRAL PILLOWY BOW TIE KNOT ---
          // Placed right at throat front (by ~ 13.0..17.8, bz ~ 45.0..49.8)
          const knotY0 = 15.45;
          const kx = bx / 2.55;
          const ky = (by - knotY0) / 2.35;
          const kz = dz / 2.40;
          const knotD2 = kx * kx + ky * ky + kz * kz;
          if (knotD2 <= 1.0 && by >= 12.2) {
            const len = Math.hypot(kx, ky + 0.35, kz) || 1;
            const isPinch = ax > 1.98 && ky > -0.1 && Math.abs(kz) < 0.72;
            setVox(ix, iy, iz, shadeBowTie(kx / len, (ky + 0.35) / len, kz / len, isPinch));
            continue;
          }

          // --- 2. TWO CRISP FLARED SYMMETRIC BOW WINGS ---
          if (ax >= 1.75 && ax <= 9.75) {
            const s = clamp((ax - 1.85) / 7.9, 0, 1);
            // Pronounced classic hourglass bow-tie flare (pinched tight at knot -> wide plush outer tips!)
            const flare = 1.80 + 2.48 * Math.pow(s, 0.75);
            const outerTipRound = s > 0.78 ? Math.sqrt(Math.max(0, 1 - ((s - 0.78) / 0.22) ** 2)) : 1.0;
            const halfH = flare * (0.26 + 0.74 * outerTipRound);

            if (Math.abs(dz) <= halfH) {
              // Curve wings gracefully around front of neck/chest
              const wingYCenter = 15.2 - 0.044 * ax * ax;
              const zNorm = dz / Math.max(0.5, halfH);
              const pleatWave = Math.exp(-zNorm * zNorm * 9.0) * Math.sin(s * Math.PI);
              const halfThick = (2.05 - 0.48 * s) * (0.55 + 0.45 * Math.sqrt(Math.max(0, 1 - zNorm * zNorm)));
              const yMin = wingYCenter - halfThick * 0.85;
              const yMax = wingYCenter + halfThick - 0.65 * pleatWave;

              if (by >= yMin && by <= yMax) {
                const yNorm = (by - wingYCenter) / Math.max(0.5, halfThick);
                const lobeZ = zNorm * 0.85 + (dz >= 0 ? 0.25 : -0.25) * pleatWave;
                const signX = bx >= 0 ? 1 : -1;
                const nx = signX * (0.25 + 0.35 * s);
                const ny = 0.85 * Math.max(0.15, yNorm + 0.45);
                const nz = lobeZ;
                const len = Math.hypot(nx, ny, nz) || 1;
                const isCrease = Math.abs(dz) < 0.72 && s > 0.06 && s < 0.78 && by > wingYCenter;
                setVox(ix, iy, iz, shadeBowTie(nx / len, ny / len, nz / len, isCrease));
                continue;
              }
            }
          }

          // --- 3. SLEEK 360-DEGREE MATCHING BURGUNDY COLLAR BAND ---
          // Slimmer & slightly quieter than the bow wings so the front ▶●◀ bow tie silhouette pops!
          if (Math.abs(dz) <= 1.05) {
            const nxN = bx / 12.4;
            const nyN = (by - 1.3) / 12.0;
            const neckR = Math.hypot(nxN, nyN);
            if (neckR >= 0.90 && neckR <= 1.085) {
              const len = Math.hypot(nxN, nyN, dz * 0.35) || 1;
              const ndl = dotLight(nxN / len, nyN / len, (dz * 0.35) / len);
              const col = ndl > 0.05 ? idx.BOW_CORE : ndl > -0.40 ? idx.BOW_SHADOW : idx.BOW_DEEP;
              setVox(ix, iy, iz, col);
            }
          }
        }
      }
    }
  },
};

export const TOMEK_ACCESSORIES = [spectaclesAccessory, bowTieAccessory];
