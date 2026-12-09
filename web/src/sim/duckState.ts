import type { DuckAction, DuckBubble, GridPoint } from '../types/studio';

export const ACTION_FPS: Record<DuckAction, number> = {
  idle: 10,
  walk: 16,
  swim: 14,
  jump: 16,
  wave: 14,
  code: 16,
  think: 10,
  talk: 15,
  sleep: 8,
};

export const WALK_SPEED = 72; // vox/sec (~1.5 tiles/sec)
export const SWIM_SPEED = 44; // vox/sec (~0.92 tiles/sec)
export const MAX_LOG_ENTRIES = 12;

export type AutonomousActivity = 'code' | 'swim' | 'coffee' | 'kanban' | 'nap' | 'chat' | 'wave';
export type DuckPhase = 'traveling' | 'seating' | 'active';
export type ScenarioRole =
  | 'none'
  | 'sprint_worker'
  | 'sprint_lead'
  | 'sprint_reviewer'
  | 'rework_hotfix'
  | 'rework_debate'
  | 'rework_mediate'
  | 'rework_reject'
  | 'celebrate'
  | 'pond_party'
  | 'pond_nap';

export interface SeatTarget {
  wx: number;
  wy: number;
  wz: number;
  facingDeg: number;
  kind: 'desk' | 'bench';
}

export interface DuckRuntime {
  phase: DuckPhase;
  targetFacingDeg: number;
  seatTarget: SeatTarget | null;
  swimLegsRemaining: number;
  swimPauseTimer: number;
  subStateTimer: number;
  atDesk: boolean;
  onBench: boolean;
  atCoffeeBar: boolean;
  scenarioRole: ScenarioRole;
  reservedSpotKey: string | null;
  lastActivity: AutonomousActivity;
  pendingArrivalFacingDeg: number | null;
  backendArrivalAction: DuckAction | null;
  backendArrivalBubble: DuckBubble | null;
  backendArrivalPartnerId: string | null;
}

export type BackendDuckStatus =
  | 'planning'
  | 'coding'
  | 'reviewing'
  | 'talking'
  | 'reflecting'
  | 'waiting_on_dep'
  | 'idle'
  | 'celebrating'
  | 'failed';

export interface BackendDuckDirective {
  status: BackendDuckStatus;
  goalLabel: string;
  statusLine: string;
  bubble: DuckBubble;
  partnerId?: string | null;
  targetSpot?: 'desk' | 'kanban' | 'partner' | 'lounge' | 'celebrate';
  logEntry?: string;
}

export const CELEBRATE_TILES: GridPoint[] = [
  { col: 4, row: 4 },
  { col: 6, row: 4 },
  { col: 8, row: 4 },
  { col: 4, row: 7 },
  { col: 6, row: 7 },
  { col: 8, row: 7 },
];

export const CODE_STATUS_BY_ID: Record<string, string[]> = {
  'michal-taczka': [
    'Implementing HTTP webhook endpoint',
    'Patching API pagination & retry guard',
    'Wiring up integration test fixtures',
  ],
  'jan-pieprzyca': [
    'Polishing pixel UI hover transitions',
    'Refining inspector layout & contrast',
    'Tuning browser workflow ergonomics',
  ],
  'zaneta-zaba': [
    'Hardening storage edge cases & schema',
    'Verifying transaction rollback paths',
    'Tracing downstream interface contracts',
  ],
  'marek-marucha': [
    'Hunting race condition in worker pool',
    'Reproducing flaky integration failure',
    'Hardening low-level state serializer',
  ],
  'ewa-borsuk': [
    'Drafting crisp task brief & interfaces',
    'Trimming sprint scope & dependencies',
    'Preparing clean handoff checklist',
  ],
  'tomek-wrobel': [
    'Auditing candidate commit & test logs',
    'Verifying acceptance criteria evidence',
    'Writing dry, thorough PR review notes',
  ],
};

export const CODE_BUBBLE_BY_ID: Record<string, string> = {
  'michal-taczka': 'API',
  'jan-pieprzyca': 'UI',
  'zaneta-zaba': 'SQL',
  'marek-marucha': 'Fix',
  'ewa-borsuk': 'Spec',
  'tomek-wrobel': 'PR',
};

export function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

export function normalizeDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

/**
 * Studio facing convention:
 * rotDeg = 0 faces +Y (South), 90 faces +X (East), 180 faces -Y (North), 270 faces -X (West).
 */
export function vectorToFacingDeg(dx: number, dy: number): number {
  return normalizeDeg((Math.atan2(dx, dy) * 180) / Math.PI);
}

export function lerpAngleDeg(currentDeg: number, targetDeg: number, alpha: number): number {
  const diff = ((targetDeg - currentDeg + 540) % 360) - 180;
  if (Math.abs(diff) < 0.25) return normalizeDeg(targetDeg);
  return normalizeDeg(currentDeg + diff * alpha);
}
