import {
  buildNavGrid,
  STUDIO_COLS,
  STUDIO_ROWS,
  STUDIO_SPOTS,
  TILE_VOX,
  tileToWorld,
  worldToTile,
  type NavCell,
} from '../data/floorplan';
import type { GridPoint } from '../types/studio';

export interface PathWaypoint {
  wx: number;
  wy: number;
  inWater: boolean;
}

const DOCK_ENTRY = STUDIO_SPOTS.dockEntryTile;
const DOCK_WATER = STUDIO_SPOTS.dockWaterTile;

const DIRS: ReadonlyArray<{ dc: number; dr: number; cost: number }> = [
  { dc: 1, dr: 0, cost: 1 },
  { dc: -1, dr: 0, cost: 1 },
  { dc: 0, dr: 1, cost: 1 },
  { dc: 0, dr: -1, cost: 1 },
  { dc: 1, dr: 1, cost: Math.SQRT2 },
  { dc: 1, dr: -1, cost: Math.SQRT2 },
  { dc: -1, dr: 1, cost: Math.SQRT2 },
  { dc: -1, dr: -1, cost: Math.SQRT2 },
];

function isDockTransition(
  fromCol: number,
  fromRow: number,
  toCol: number,
  toRow: number
): boolean {
  return (
    (fromCol === DOCK_ENTRY.col &&
      fromRow === DOCK_ENTRY.row &&
      toCol === DOCK_WATER.col &&
      toRow === DOCK_WATER.row) ||
    (fromCol === DOCK_WATER.col &&
      fromRow === DOCK_WATER.row &&
      toCol === DOCK_ENTRY.col &&
      toRow === DOCK_ENTRY.row)
  );
}

function octileHeuristic(
  col: number,
  row: number,
  goalCol: number,
  goalRow: number
): number {
  const dx = Math.abs(col - goalCol);
  const dy = Math.abs(row - goalRow);
  return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
}

/**
 * 16 x 12 A* pathfinder for the Duck Software House studio.
 *
 * Enforces:
 * - Safe 8-way navigation (diagonals only when both cardinal corner tiles match
 *   and are passable, preventing corner clipping against desks, curbs, and foliage).
 * - Strict Cedar Duck Dock land <-> water rule: the ONLY legal crossing between
 *   'land' and 'water' is (col 10, row 4) <-> (col 11, row 4).
 * - Ducks currently in 'water' can always swim to (11, 4) -> (10, 4) to return
 *   to land even when allowWater is false.
 */
export class StudioPathfinder {
  readonly grid: NavCell[][];

  constructor() {
    this.grid = buildNavGrid();
  }

  getCell(col: number, row: number): NavCell {
    if (col < 0 || col >= STUDIO_COLS || row < 0 || row >= STUDIO_ROWS) {
      return 'blocked';
    }
    return this.grid[row][col];
  }

  isWalkable(col: number, row: number, allowWater = false): boolean {
    const cell = this.getCell(col, row);
    if (cell === 'land') return true;
    if (cell === 'water') return allowWater;
    return false;
  }

  /**
   * Find the nearest passable tile to a world-space point (used when a duck
   * stands up from a blocked desk seat or the pond nap bench).
   */
  private findNearestPassable(
    wx: number,
    wy: number,
    origin: GridPoint,
    allowWater: boolean
  ): GridPoint | null {
    for (let radius = 1; radius <= Math.max(STUDIO_COLS, STUDIO_ROWS); radius++) {
      let best: GridPoint | null = null;
      let bestDistSq = Infinity;

      for (let dr = -radius; dr <= radius; dr++) {
        for (let dc = -radius; dc <= radius; dc++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== radius) continue;
          const col = origin.col + dc;
          const row = origin.row + dr;
          if (!this.isWalkable(col, row, allowWater)) continue;
          const center = tileToWorld(col, row);
          const dx = center.wx - wx;
          const dy = center.wy - wy;
          const distSq = dx * dx + dy * dy;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            best = { col, row };
          }
        }
      }

      if (best) return best;
    }
    return null;
  }

  private canStep(
    fromCol: number,
    fromRow: number,
    toCol: number,
    toRow: number,
    allowWater: boolean
  ): boolean {
    if (toCol < 0 || toCol >= STUDIO_COLS || toRow < 0 || toRow >= STUDIO_ROWS) {
      return false;
    }

    const fromCell = this.grid[fromRow][fromCol];
    const toCell = this.grid[toRow][toCol];
    if (toCell === 'blocked') return false;

    // A duck already in water may always traverse water to reach the dock exit.
    if (toCell === 'water' && !allowWater && fromCell !== 'water') {
      return false;
    }

    const isDiag = fromCol !== toCol && fromRow !== toRow;

    // Land <-> Water crossing is ONLY allowed cardinally across the Cedar Duck Dock.
    if (fromCell !== toCell) {
      if (isDiag) return false;
      return isDockTransition(fromCol, fromRow, toCol, toRow);
    }

    // Diagonals require both adjacent cardinal tiles to be passable in the same medium
    // so ducks never clip desk corners, pond curbs, or lotus pads.
    if (isDiag) {
      const adjA = this.grid[fromRow][toCol];
      const adjB = this.grid[toRow][fromCol];
      if (adjA !== fromCell || adjB !== fromCell) {
        return false;
      }
    }

    return true;
  }

  findPath(
    fromWx: number,
    fromWy: number,
    toTile: GridPoint,
    allowWater: boolean
  ): PathWaypoint[] {
    const goalCell = this.getCell(toTile.col, toTile.row);
    if (goalCell === 'blocked') return [];
    if (goalCell === 'water' && !allowWater) return [];

    const rawStart = worldToTile(fromWx, fromWy);
    let start: GridPoint = rawStart;
    let snappedFromBlocked = false;

    if (this.getCell(rawStart.col, rawStart.row) === 'blocked') {
      const nearest = this.findNearestPassable(fromWx, fromWy, rawStart, allowWater);
      if (!nearest) return [];
      start = nearest;
      snappedFromBlocked = true;
    }

    if (start.col === toTile.col && start.row === toTile.row) {
      const center = tileToWorld(toTile.col, toTile.row);
      const dist = Math.hypot(center.wx - fromWx, center.wy - fromWy);
      if (snappedFromBlocked || dist > 3) {
        return [{ wx: center.wx, wy: center.wy, inWater: goalCell === 'water' }];
      }
      return [];
    }

    const total = STUDIO_COLS * STUDIO_ROWS;
    const gScore = new Float64Array(total);
    const fScore = new Float64Array(total);
    const cameFrom = new Int32Array(total);
    const closed = new Uint8Array(total);
    const inOpen = new Uint8Array(total);

    gScore.fill(Infinity);
    fScore.fill(Infinity);
    cameFrom.fill(-1);

    const startIdx = start.row * STUDIO_COLS + start.col;
    const goalIdx = toTile.row * STUDIO_COLS + toTile.col;

    gScore[startIdx] = 0;
    fScore[startIdx] = octileHeuristic(start.col, start.row, toTile.col, toTile.row);

    const openList: number[] = [startIdx];
    inOpen[startIdx] = 1;

    while (openList.length > 0) {
      // Pick lowest fScore node from openList (grid has <= 192 tiles).
      let bestPos = 0;
      let bestIdx = openList[0];
      let bestF = fScore[bestIdx];
      for (let i = 1; i < openList.length; i++) {
        const idx = openList[i];
        const f = fScore[idx];
        if (f < bestF) {
          bestF = f;
          bestIdx = idx;
          bestPos = i;
        }
      }

      if (bestIdx === goalIdx) {
        return this.reconstructWaypoints(
          cameFrom,
          goalIdx,
          fromWx,
          fromWy,
          snappedFromBlocked
        );
      }

      openList[bestPos] = openList[openList.length - 1];
      openList.pop();
      inOpen[bestIdx] = 0;
      closed[bestIdx] = 1;

      const curCol = bestIdx % STUDIO_COLS;
      const curRow = (bestIdx - curCol) / STUDIO_COLS;
      const curG = gScore[bestIdx];

      for (let d = 0; d < DIRS.length; d++) {
        const dir = DIRS[d];
        const nextCol = curCol + dir.dc;
        const nextRow = curRow + dir.dr;
        if (!this.canStep(curCol, curRow, nextCol, nextRow, allowWater)) continue;

        const nextIdx = nextRow * STUDIO_COLS + nextCol;
        if (closed[nextIdx]) continue;

        const tentativeG = curG + dir.cost;
        if (tentativeG < gScore[nextIdx]) {
          cameFrom[nextIdx] = bestIdx;
          gScore[nextIdx] = tentativeG;
          fScore[nextIdx] =
            tentativeG + octileHeuristic(nextCol, nextRow, toTile.col, toTile.row);
          if (!inOpen[nextIdx]) {
            openList.push(nextIdx);
            inOpen[nextIdx] = 1;
          }
        }
      }
    }

    return [];
  }

  private reconstructWaypoints(
    cameFrom: Int32Array,
    goalIdx: number,
    fromWx: number,
    fromWy: number,
    snappedFromBlocked: boolean
  ): PathWaypoint[] {
    const indices: number[] = [];
    let cur = goalIdx;
    while (cur !== -1) {
      indices.push(cur);
      cur = cameFrom[cur];
    }
    indices.reverse();

    const waypoints: PathWaypoint[] = indices.map((idx) => {
      const col = idx % STUDIO_COLS;
      const row = (idx - col) / STUDIO_COLS;
      const { wx, wy } = tileToWorld(col, row);
      return {
        wx,
        wy,
        inWater: this.grid[row][col] === 'water',
      };
    });

    // Skip the starting tile if we did not snap out of a blocked seat/bench
    // and we're already close to its center or continuing onto a next tile.
    if (!snappedFromBlocked && waypoints.length > 1) {
      const first = waypoints[0];
      const distToFirst = Math.hypot(first.wx - fromWx, first.wy - fromWy);
      if (distToFirst < TILE_VOX * 0.85) {
        waypoints.shift();
      }
    }

    return waypoints;
  }
}
