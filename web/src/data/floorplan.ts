import type {
  AnimatedEnvPlacement,
  FloorStyle,
  GridPoint,
  StaticPlacement,
  TileKind,
  WorkstationSlot,
} from '../types/studio';

/**
 * Declarative 16 x 12 Spacious Duck Software House Floorplan.
 * Locked to canonical 48x48 voxel tiles, z = 12 walking deck, z = 8 water surface.
 * Matches the approved office-layout-sketch.png 1:1.
 */
export const TILE_VOX = 48;
export const STUDIO_COLS = 16;
export const STUDIO_ROWS = 12;
export const FLOOR_Z = 12;
export const WATER_Z = 8;
/** Duck swim waterline is at local z = 21; shift wz so ripples sit flush on WATER_Z = 8 */
export const DUCK_SWIM_Z = WATER_Z - 21;

export const ASSET_URLS = {
  woodFloor: '/assets/environment/office-tiles/wood_floor_voxels.json',
  pondWater: '/assets/environment/office-tiles/pond_water_voxels.json',
  pondCurb: '/assets/environment/office-tiles/pond_curb_voxels.json',
  loftWall: '/assets/environment/office-tiles/loft_wall_voxels.json',
  pondDock: '/assets/environment/pond-kit/pond_dock_voxels.json',
  pondFoliage: '/assets/environment/pond-kit/pond_foliage_voxels.json',
  pondBench: '/assets/environment/pond-kit/pond_bench_voxels.json',
  desk: '/assets/furniture/dev-desk-chair/desk_voxels.json',
  chair: '/assets/furniture/dev-desk-chair/chair_voxels.json',
  crt: '/assets/furniture/crt-workstation/crt_workstation_voxels.json',
  kanban: '/assets/furniture/kanban-whiteboard/kanban_whiteboard_voxels.json',
  gpuRack: '/assets/furniture/gpu-server-rack/gpu_server_rack_voxels.json',
  coffee: '/assets/furniture/coffee-monstera/coffee_station_voxels.json',
  monstera: '/assets/furniture/coffee-monstera/monstera_plant_voxels.json',
} as const;

export function tileToWorld(col: number, row: number): { wx: number; wy: number } {
  return {
    wx: (col + 0.5) * TILE_VOX,
    wy: (row + 0.5) * TILE_VOX,
  };
}

export function worldToTile(wx: number, wy: number): GridPoint {
  return {
    col: Math.max(0, Math.min(STUDIO_COLS - 1, Math.floor(wx / TILE_VOX))),
    row: Math.max(0, Math.min(STUDIO_ROWS - 1, Math.floor(wy / TILE_VOX))),
  };
}

function makeWorkstation(
  id: string,
  ownerId: string,
  label: string,
  colCenter: number,
  rowCenter: number,
  variant: 'standard' | 'lead' = 'standard',
  rotDeg = 0
): WorkstationSlot {
  const wx = colCenter * TILE_VOX;
  const wy = rowCenter * TILE_VOX;
  const rad = (rotDeg * Math.PI) / 180;
  const fx = Math.sin(rad);
  const fy = Math.cos(rad);
  const chairWx = wx + fx * 34;
  const chairWy = wy + fy * 34;
  const seatWx = wx + fx * 30;
  const seatWy = wy + fy * 30;
  return {
    id,
    ownerId,
    label,
    variant,
    wx,
    wy,
    rotDeg,
    chairWx,
    chairWy,
    seatWx,
    seatWy,
    seatFacingDeg: (rotDeg + 180) % 360,
    approachTile: {
      col: Math.round(colCenter),
      row: Math.min(STUDIO_ROWS - 1, Math.round(rowCenter + 1.15)),
    },
  };
}

export const WORKSTATIONS: WorkstationSlot[] = [
  makeWorkstation('desk-1', 'michal-taczka', 'Desk 1 · Michał', 2.35, 2.55, 'standard', 0),
  makeWorkstation('desk-2', 'jan-pieprzyca', 'Desk 2 · Jan', 6.55, 2.55, 'standard', 0),
  makeWorkstation('desk-3', 'zaneta-zaba', 'Desk 3 · Żaneta', 2.35, 5.75, 'standard', 0),
  makeWorkstation('desk-4', 'marek-marucha', 'Desk 4 · Marek', 6.55, 5.75, 'standard', 0),
  makeWorkstation('desk-ewa', 'ewa-borsuk', 'Lead Desk · Ewa', 3.35, 9.05, 'lead', 0),
  makeWorkstation('desk-tomek', 'tomek-wrobel', 'Review Desk · Tomek', 7.35, 9.05, 'lead', 0),
];

export const WORKSTATION_BY_ID: Record<string, WorkstationSlot> = Object.fromEntries(
  WORKSTATIONS.map((w) => [w.id, w])
);

export const DYNAMIC_PROP_ANCHORS = {
  gpuRack: { wx: 0.72 * TILE_VOX, wy: 0.65 * TILE_VOX, wz: FLOOR_Z, rotDeg: 0, groupId: 20 },
  kanban: { wx: 5.0 * TILE_VOX, wy: 0.45 * TILE_VOX, wz: FLOOR_Z, rotDeg: 0, groupId: 21 },
  coffee: { wx: 0.65 * TILE_VOX, wy: 8.2 * TILE_VOX, wz: FLOOR_Z, rotDeg: 90, groupId: 22 },
  dock: { wx: 10.58 * TILE_VOX, wy: 4.75 * TILE_VOX, wz: 2, rotDeg: 90, groupId: 23 },
} as const;

/** Key interactive points of interest for autonomous duck roaming & commands */
export const STUDIO_SPOTS = {
  kanbanStand: [
    { col: 4, row: 1, facingDeg: 180 },
    { col: 5, row: 1, facingDeg: 180 },
    { col: 6, row: 1, facingDeg: 195 },
  ],
  coffeeBar: [
    { col: 1, row: 8, facingDeg: 270 },
    { col: 1, row: 7, facingDeg: 250 },
  ],
  napBench: {
    approachTile: { col: 12, row: 10 },
    sitWx: 12.65 * TILE_VOX,
    sitWy: 9.95 * TILE_VOX,
    sitWz: FLOOR_Z + 12,
    facingDeg: 20,
  },
  dockEntryTile: { col: 10, row: 4 },
  dockWaterTile: { col: 11, row: 4 },
  pondSwimSpots: [
    { col: 12, row: 3 },
    { col: 15, row: 4 },
    { col: 12, row: 6 },
    { col: 14, row: 5 },
    { col: 13, row: 4 },
    { col: 13, row: 6 },
    { col: 13, row: 3 },
    { col: 12, row: 5 },
  ] as GridPoint[],
  chatSpots: [
    { col: 4, row: 4 },
    { col: 8, row: 4 },
    { col: 8, row: 6 },
    { col: 9, row: 4 },
    { col: 5, row: 7 },
    { col: 9, row: 9 },
    { col: 11, row: 9 },
  ] as GridPoint[],
};

/** Classify every tile on the 16 x 12 floorplan */
export function getTileKind(col: number, row: number): TileKind {
  if (col === 10 && row === 4) return 'dock';
  if (col >= 11 && col <= 15 && row >= 2 && row <= 7) return 'water';
  const isCurb =
    (col === 10 && row >= 1 && row <= 8) ||
    ((row === 1 || row === 8) && col >= 11 && col <= 15);
  if (isCurb) return 'curb';
  if (col >= 2 && col <= 8 && row >= 8 && row <= 10) return 'rug';
  return 'oak';
}

/**
 * Walkability grid for A* pathfinding:
 * - 'land': oak, rug, dock entry
 * - 'water': open pond tiles (excluding cattails/lotus anchors)
 * - 'blocked': desks, GPU rack, Kanban, coffee bar, plants, pond curbs (except dock!)
 */
export type NavCell = 'land' | 'water' | 'blocked';

export function buildNavGrid(): NavCell[][] {
  const grid: NavCell[][] = [];
  for (let r = 0; r < STUDIO_ROWS; r++) {
    const row: NavCell[] = [];
    for (let c = 0; c < STUDIO_COLS; c++) {
      const kind = getTileKind(c, r);
      if (kind === 'water') row.push('water');
      else if (kind === 'curb') row.push('blocked');
      else row.push('land');
    }
    grid.push(row);
  }

  const block = (col: number, row: number) => {
    if (row >= 0 && row < STUDIO_ROWS && col >= 0 && col < STUDIO_COLS) {
      grid[row][col] = 'blocked';
    }
  };

  // Back-wall props & plants
  block(0, 0); // GPU rack
  block(4, 0); // Kanban left
  block(5, 0); // Kanban right
  block(9, 0); // North-center Monstera
  block(15, 0); // NE Monstera
  block(0, 7); // Coffee bar top
  block(0, 8); // Coffee bar bottom
  block(0, 11); // SW Monstera

  // 6 Workstations (desk footprints — chairs remain approachable from front!)
  for (const ws of WORKSTATIONS) {
    const c0 = Math.floor(ws.wx / TILE_VOX - 0.85);
    const c1 = Math.floor(ws.wx / TILE_VOX + 0.85);
    const r0 = Math.floor(ws.wy / TILE_VOX - 0.45);
    const r1 = Math.floor(ws.wy / TILE_VOX + 0.45);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) block(c, r);
    }
  }

  // Pond foliage & nap bench
  block(14, 2); // Cattails
  block(15, 2); // Cattails
  block(14, 6); // South lotus
  block(14, 7); // South lotus
  block(12, 2); // North lotus
  block(12, 9); // Nap bench left
  block(13, 9); // Nap bench right

  // Ensure dock ramp connects land (col 9..10, row 4) seamlessly to water (col 11, row 4)
  grid[4][9] = 'land';
  grid[4][10] = 'land';
  grid[4][11] = 'water';

  return grid;
}

/**
 * Generate static baked room geometry (floors, curbs, seamless walls, desks, chairs, bench).
 * Animated water, pond dock, pond foliage, and Monstera plants go in buildAnimatedEnvPlacements()
 * so all 8 water/foliage animation frames can be baked once per camera angle!
 */
export function buildStaticStudioPlacements(floorStyle: FloorStyle = 'oak_plank'): StaticPlacement[] {
  const list: StaticPlacement[] = [];
  let propGroup = 100;

  const curbSuffix =
    floorStyle === 'stone_tile' ? '_tile' : floorStyle === 'loft_slate' ? '_slate' : '';
  const curbStraight = `straight${curbSuffix}`;
  const curbCorner = `corner${curbSuffix}`;

  // 1. Non-water floor & limestone curb tiles
  for (let row = 0; row < STUDIO_ROWS; row++) {
    for (let col = 0; col < STUDIO_COLS; col++) {
      const { wx, wy } = tileToWorld(col, row);
      const isWater = col >= 11 && col <= 15 && row >= 2 && row <= 7;
      if (isWater) continue;

      const isNWCurb = col === 10 && row === 1;
      const isNorthCurb = row === 1 && col >= 11 && col <= 15;
      const isWestCurb = col === 10 && row >= 2 && row <= 7;
      const isSWCurb = col === 10 && row === 8;
      const isSouthCurb = row === 8 && col >= 11 && col <= 15;
      const isRug = col >= 2 && col <= 8 && row >= 8 && row <= 10;

      if (isNWCurb) {
        list.push({ assetUrl: ASSET_URLS.pondCurb, action: curbCorner, frame: 0, wx, wy, wz: 0, rotDeg: 0, groupId: 1 });
      } else if (isNorthCurb) {
        list.push({ assetUrl: ASSET_URLS.pondCurb, action: curbStraight, frame: 0, wx, wy, wz: 0, rotDeg: 0, groupId: 1 });
      } else if (isWestCurb) {
        list.push({ assetUrl: ASSET_URLS.pondCurb, action: curbStraight, frame: 0, wx, wy, wz: 0, rotDeg: 90, groupId: 1 });
      } else if (isSWCurb) {
        list.push({ assetUrl: ASSET_URLS.pondCurb, action: curbCorner, frame: 0, wx, wy, wz: 0, rotDeg: 90, groupId: 1 });
      } else if (isSouthCurb) {
        list.push({ assetUrl: ASSET_URLS.pondCurb, action: curbStraight, frame: 0, wx, wy, wz: 0, rotDeg: 180, groupId: 1 });
      } else {
        list.push({
          assetUrl: ASSET_URLS.woodFloor,
          action: isRug ? 'rug_tile' : floorStyle,
          frame: 0,
          wx, wy, wz: 0, rotDeg: 0, groupId: 1,
        });
      }
    }
  }

  // 2. Seamless cutaway back walls (North & West + corner pillar)
  list.push({
    assetUrl: ASSET_URLS.loftWall, action: 'corner', frame: 0,
    wx: -4, wy: -4, wz: FLOOR_Z, rotDeg: 0, groupId: 3,
  });

  const northPattern = [
    'plain', 'plain', 'window', 'plain', 'plain', 'plain', 'plain', 'window',
    'plain', 'plain', 'plain', 'window', 'window', 'plain', 'plain', 'plain',
  ];
  for (let col = 0; col < STUDIO_COLS; col++) {
    list.push({
      assetUrl: ASSET_URLS.loftWall, action: northPattern[col], frame: 0,
      wx: (col + 0.5) * TILE_VOX, wy: -4, wz: FLOOR_Z, rotDeg: 0, groupId: 3,
    });
  }

  const westPattern = [
    'plain', 'plain', 'window', 'plain', 'plain', 'plaster',
    'plain', 'window', 'plain', 'plain', 'plain', 'plain',
  ];
  for (let row = 0; row < STUDIO_ROWS; row++) {
    list.push({
      assetUrl: ASSET_URLS.loftWall, action: westPattern[row], frame: 0,
      wx: -4, wy: (row + 0.5) * TILE_VOX, wz: FLOOR_Z, rotDeg: 90, groupId: 3,
    });
  }

  // 3. Static desks, swivel chairs & pond nap bench
  for (const ws of WORKSTATIONS) {
    list.push({
      assetUrl: ASSET_URLS.desk, action: ws.variant, frame: 0,
      wx: ws.wx, wy: ws.wy, wz: FLOOR_Z, rotDeg: ws.rotDeg, groupId: propGroup++,
    });
    list.push({
      assetUrl: ASSET_URLS.chair, action: 'idle', frame: 0,
      wx: ws.chairWx, wy: ws.chairWy, wz: FLOOR_Z, rotDeg: ws.seatFacingDeg, groupId: propGroup++,
    });
  }

  list.push({
    assetUrl: ASSET_URLS.pondBench, action: 'idle', frame: 0,
    wx: 12.85 * TILE_VOX, wy: 9.95 * TILE_VOX, wz: FLOOR_Z, rotDeg: 0, groupId: propGroup++,
  });

  return list;
}

/**
 * Animated ambient environment pieces baked into an 8-phase loop per camera preset:
 * - 30 shimmering pond water tiles (8 frames)
 * - Cedar duck dock with lapping waterline foam (4 frames)
 * - Swaying cattails + 2 bobbing pink lotus lily pad clusters (8 frames)
 * - 3 gently swaying potted pixel Monstera plants (8 frames)
 */
export function buildAnimatedEnvPlacements(): AnimatedEnvPlacement[] {
  const list: AnimatedEnvPlacement[] = [];
  let propGroup = 200;

  for (let row = 2; row <= 7; row++) {
    for (let col = 11; col <= 15; col++) {
      const { wx, wy } = tileToWorld(col, row);
      list.push({
        assetUrl: ASSET_URLS.pondWater,
        action: 'water',
        frameOffset: (col + row) % 8,
        wx, wy, wz: 0, rotDeg: 0, groupId: 2,
      });
    }
  }

  list.push({
    assetUrl: ASSET_URLS.pondDock, action: 'idle', frameOffset: 0,
    wx: DYNAMIC_PROP_ANCHORS.dock.wx, wy: DYNAMIC_PROP_ANCHORS.dock.wy,
    wz: DYNAMIC_PROP_ANCHORS.dock.wz, rotDeg: DYNAMIC_PROP_ANCHORS.dock.rotDeg,
    groupId: DYNAMIC_PROP_ANCHORS.dock.groupId,
  });

  list.push({
    assetUrl: ASSET_URLS.pondFoliage, action: 'cattails', frameOffset: 0,
    wx: 14.95 * TILE_VOX, wy: 2.55 * TILE_VOX, wz: 4, rotDeg: 0, groupId: propGroup++,
  });
  list.push({
    assetUrl: ASSET_URLS.pondFoliage, action: 'lily_cluster', frameOffset: 2,
    wx: 14.25 * TILE_VOX, wy: 6.75 * TILE_VOX, wz: 5, rotDeg: 25, groupId: propGroup++,
  });
  list.push({
    assetUrl: ASSET_URLS.pondFoliage, action: 'lily_cluster', frameOffset: 6,
    wx: 12.25 * TILE_VOX, wy: 2.85 * TILE_VOX, wz: 5, rotDeg: 160, groupId: propGroup++,
  });

  list.push({
    assetUrl: ASSET_URLS.monstera, action: 'idle', frameOffset: 0,
    wx: 15.25 * TILE_VOX, wy: 0.65 * TILE_VOX, wz: FLOOR_Z, rotDeg: 0, groupId: propGroup++,
  });
  list.push({
    assetUrl: ASSET_URLS.monstera, action: 'idle', frameOffset: 4,
    wx: 0.72 * TILE_VOX, wy: 11.15 * TILE_VOX, wz: FLOOR_Z, rotDeg: 45, groupId: propGroup++,
  });
  list.push({
    assetUrl: ASSET_URLS.monstera, action: 'idle', frameOffset: 2,
    wx: 9.25 * TILE_VOX, wy: 0.65 * TILE_VOX, wz: FLOOR_Z, rotDeg: 30, groupId: propGroup++,
  });

  return list;
}
