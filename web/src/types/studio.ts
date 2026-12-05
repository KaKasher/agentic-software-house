/**
 * Shared TypeScript contracts for the Duck Software House web app.
 * Used across data/, engine/, sim/, and ui/ so all subsystems stay decoupled
 * and ready for future live-run SSE / replay adapters.
 */

export type DuckAction =
  | 'idle'
  | 'walk'
  | 'swim'
  | 'jump'
  | 'wave'
  | 'code'
  | 'think'
  | 'talk'
  | 'sleep';

export type CrtState = 'off' | 'coding' | 'thinking' | 'tests_pass' | 'tests_fail' | 'conflict';
export type KanbanState = 'empty' | 'sprint_active' | 'rework_alert' | 'approved';
export type GpuRackState = 'idle' | 'workers_active' | 'inkling_review' | 'error';
export type CoffeeState = 'idle' | 'brewing';

export type BubbleKind =
  | 'none'
  | 'think'
  | 'code'
  | 'talk'
  | 'angry'
  | 'sleep'
  | 'coffee'
  | 'pass'
  | 'fail';

export type CameraPreset = 'se' | 'sw' | 'nw' | 'ne';
export type FloorStyle = 'oak_plank' | 'stone_tile' | 'loft_slate';
export type ScenarioPreset = 'sandbox' | 'sprint' | 'rework' | 'celebrate' | 'pond_break';
export type StudioMode = 'sandbox' | 'runs';
export type DuckCommand = 'auto' | 'code' | 'swim' | 'coffee' | 'kanban' | 'nap' | 'chat' | 'wave';

export type AgentRole = 'worker' | 'team_lead' | 'final_reviewer';

export interface GridPoint {
  col: number;
  row: number;
}

export interface WorldPos {
  wx: number;
  wy: number;
  wz: number;
}

export interface VoxelBox {
  x0: number;
  y0: number;
  z0: number;
  w: number;
  l: number;
  h: number;
  data: Uint8Array;
}

export interface LoadedVoxelAsset {
  id: string;
  url: string;
  voxW: number;
  voxL: number;
  voxH: number;
  canvasW: number;
  canvasH: number;
  zMidRef: number;
  pyBase: number;
  fxStart: number;
  palette: [number, number, number, number][];
  creaseMap: Uint8Array;
  actions: Record<string, VoxelBox[]>;
}

export interface ColleagueProfile {
  id: string;
  name: string;
  shortName: string;
  role: AgentRole;
  roleLabel: string;
  model: string;
  specialties: string[];
  personaSummary: string;
  personaPrompt?: string[];
  duckSlug: string;
  assetUrl: string;
  accessoryLabel: string;
  accentHex: string;
  deskId: string;
  /** Weighted autonomous behavior tendencies for sandbox personality */
  traits: {
    codeWeight: number;
    swimWeight: number;
    coffeeWeight: number;
    napWeight: number;
    kanbanWeight: number;
    chatWeight: number;
    feisty?: boolean;
  };
}

export interface WorkstationSlot {
  id: string;
  ownerId: string;
  label: string;
  variant: 'standard' | 'lead';
  /** Center of desk in world voxels */
  wx: number;
  wy: number;
  rotDeg: number;
  /** Center of swivel chair in world voxels */
  chairWx: number;
  chairWy: number;
  /** Where the duck stands/perches while coding at this desk */
  seatWx: number;
  seatWy: number;
  seatFacingDeg: number;
  /** Tile coordinate for pathfinding to this workstation */
  approachTile: GridPoint;
}

export type TileKind = 'oak' | 'rug' | 'curb' | 'water' | 'dock';

export interface StaticPlacement {
  assetUrl: string;
  action: string;
  frame: number;
  wx: number;
  wy: number;
  wz: number;
  rotDeg: number;
  groupId: number;
}

export interface AnimatedEnvPlacement {
  assetUrl: string;
  action: string;
  frameOffset: number;
  wx: number;
  wy: number;
  wz: number;
  rotDeg: number;
  groupId: number;
}

export interface DuckBubble {
  kind: BubbleKind;
  text?: string;
}

export interface DuckEntity {
  id: string;
  profile: ColleagueProfile;
  wx: number;
  wy: number;
  wz: number;
  facingDeg: number;
  action: DuckAction;
  animTime: number;
  inWater: boolean;
  goal: DuckCommand;
  goalLabel: string;
  statusLine: string;
  bubble: DuckBubble;
  /** Recent sandbox/office micro-events for the Duck Inspector log */
  activityLog: string[];
  /** Current pathfinding waypoints in world space */
  path: Array<{ wx: number; wy: number; inWater: boolean }>;
  /** Seconds remaining in current activity before picking next autonomous behavior */
  stateTimer: number;
  /** When true, user manually commanded this duck; stays until timer expires or 'auto' */
  manualOverride: boolean;
  /** Optional chat partner ID */
  partnerId: string | null;
}

export interface OfficePropStates {
  crtByDeskId: Record<string, CrtState>;
  kanban: KanbanState;
  gpuRack: GpuRackState;
  coffee: CoffeeState;
  confettiActive: boolean;
}

export interface SceneSnapshot {
  timeSec: number;
  scenario: ScenarioPreset;
  paused: boolean;
  speed: number;
  ducks: DuckEntity[];
  props: OfficePropStates;
  selectedDuckId: string | null;
  hoveredDuckId: string | null;
}

export interface HitResult {
  kind: 'duck' | 'prop' | 'none';
  id: string | null;
}
