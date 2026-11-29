/**
 * Modular Crimson Snapback Baseball Cap accessory (first colleague duck).
 * Attaches cleanly onto the shared Base Yellow Duck head transform.
 */
import { createDuckPalette } from '../../../shared/palette.mjs';

export const RED_CAP_PALETTE = createDuckPalette({
  // Placed in the exact original palette slots (11..14 red, 15..17 whites, 18..19 gold, 20..24 FX)
  // so rebuilt red-cap voxel payloads remain bit-for-bit compatible with the original demo!
  beforeWhites: [
    { key: 'CAP_HI',     rgba: [255, 72, 82, 255],  crease: 'CAP_SHADOW' }, // #FF4852
    { key: 'CAP_CORE',   rgba: [220, 24, 38, 255],  crease: 'CAP_SHADOW' }, // #DC1826
    { key: 'CAP_SHADOW', rgba: [164, 14, 34, 255],  crease: 'CAP_DEEP' },   // #A40E22
    { key: 'CAP_DEEP',   rgba: [104, 10, 34, 255],  crease: 'CAP_DEEP' },   // #680A22
  ],
  accessorySwatches: [
    { key: 'STRAP_HI',   rgba: [248, 190, 38, 255], crease: 'STRAP_LO' },   // #F8BE26
    { key: 'STRAP_LO',   rgba: [176, 104, 18, 255], crease: 'STRAP_LO' },   // #B06812
  ],
});

export const redCapAccessory = {
  id: 'red-cap',
  render({ setVox, worldToHead, pose, spec, idx, dotLight, rotX, clamp }) {
    const { cx: CX, cy: CY, voxH: VOX_H } = spec;
    const CAP_CZ = 77.0 + pose.capBounceZ;
    const CAP_CY = 1.0;
    const CAP_RX = 19.0, CAP_RY = 18.8, CAP_RZ = 18.2;

    function shadeRedCap(nx, ny, nz, isSeam = false) {
      if (isSeam) return idx.CAP_SHADOW;
      const ndl = dotLight(nx, ny, nz);
      if (ndl > 0.72) return idx.CAP_HI;
      if (ndl > -0.04) return idx.CAP_CORE;
      if (ndl > -0.45) return idx.CAP_SHADOW;
      return idx.CAP_DEEP;
    }

    for (let iz = 64; iz <= VOX_H - 1; iz++) {
      for (let iy = 18; iy <= 92; iy++) {
        for (let ix = 16; ix <= 79; ix++) {
          let [hx, hy, hz] = worldToHead(ix - CX, iy - CY, iz);
          if (pose.capTiltPitch !== 0) {
            let tx = hx, ty = hy - CAP_CY, tz = hz - CAP_CZ;
            [tx, ty, tz] = rotX(tx, ty, tz, -pose.capTiltPitch);
            hx = tx; hy = ty + CAP_CY; hz = tz + CAP_CZ;
          }

          const dx = hx;
          const dy = hy - CAP_CY;
          const dz = hz - CAP_CZ;

          // Top button at crown apex
          const btnZ = dz - CAP_RZ;
          if (btnZ >= -1.2 && btnZ <= 2.6 && (dx * dx + dy * dy) <= 2.9 * 2.9) {
            setVox(ix, iy, iz, btnZ > 0.9 ? idx.W_PURE : idx.W_MID);
            continue;
          }

          // Structured 6-panel domed crown
          if (dz >= -0.4) {
            const rx = dx / CAP_RX;
            const ry = dy / CAP_RY;
            const rz = dz / CAP_RZ;
            const dome = Math.pow(rx * rx + ry * ry, 1.08) + Math.pow(Math.max(0, rz), 1.95);
            if (dome <= 1.0) {
              const khVal = (dx * dx) / (6.4 * 6.4) + (dz * dz) / (8.4 * 8.4);
              const isRearKeyhole = dy < -7.5 && dz < 9.0 && khVal < 1.0;
              const isKeyholeRim = dy < -7.5 && dz < 9.8 && khVal >= 1.0 && khVal < 1.32;

              if (isRearKeyhole) {
                const rHoriz = Math.hypot(dx, dy);
                if (dz >= 1.2 && dz <= 4.0 && rHoriz >= CAP_RX - 3.0 && rHoriz <= CAP_RX + 0.4) {
                  const isEdge = dz < 1.85 || dz > 3.45 || Math.abs(dx) < 0.7;
                  setVox(ix, iy, iz, isEdge ? idx.STRAP_LO : idx.STRAP_HI);
                }
                continue;
              }
              if (isKeyholeRim && dome > 0.65) {
                setVox(ix, iy, iz, idx.CAP_DEEP);
                continue;
              }
              if (dz <= 2.0 && dome > 0.64) {
                setVox(ix, iy, iz, dy < -5 ? idx.W_SHADE : idx.W_MID);
                continue;
              }

              const ang = Math.atan2(dx, dy);
              const sector = Math.abs(((ang + Math.PI) % (Math.PI / 3)) - Math.PI / 6);
              const horizDist = Math.hypot(dx, dy);
              const isSeam = horizDist > 3.0 && (Math.abs(Math.PI / 6 - sector) * horizDist < 0.78);

              const len = Math.hypot(rx, ry, rz) || 1;
              setVox(ix, iy, iz, shadeRedCap(rx / len, ry / len, rz / len, isSeam));
              continue;
            }
          }

          // Sleek U-rounded forward visor
          if (dy >= 11.5 && dy <= 28.5 && dz >= -1.8 && dz <= 6.5) {
            const vProg = clamp((dy - 12.5) / 14.0, 0, 1);
            const visorHalfW = 16.4 * Math.sqrt(Math.max(0, 1 - 0.52 * vProg * vProg));
            if (Math.abs(dx) <= visorHalfW) {
              const edgeNorm = Math.abs(dx) / Math.max(1, visorHalfW);
              const frontMaxY = 12.5 + 14.0 * Math.pow(Math.max(0, 1 - Math.pow(edgeNorm, 2.6)), 0.55);
              if (dy <= frontMaxY) {
                const archZ = 1.6 + 1.5 * vProg - 1.9 * edgeNorm * edgeNorm;
                const thick = 2.6 - 0.4 * vProg;
                if (dz >= archZ - thick * 0.5 && dz <= archZ + thick * 0.5) {
                  const nearOuterLip = (dy > frontMaxY - 2.1) || (edgeNorm > 0.87);
                  let col;
                  if (nearOuterLip && dz >= archZ - 0.45) {
                    col = dz > archZ + 0.3 ? idx.W_MID : idx.W_SHADE;
                  } else if (dz < archZ - 0.25) {
                    col = idx.CAP_DEEP;
                  } else {
                    col = shadeRedCap(dx / 26, 0.30, 0.88, false);
                  }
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
