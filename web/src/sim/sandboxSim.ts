import {
  DUCK_SWIM_Z,
  FLOOR_Z,
  STUDIO_COLS,
  STUDIO_SPOTS,
  TILE_VOX,
  WORKSTATION_BY_ID,
  WORKSTATIONS,
  tileToWorld,
  worldToTile,
} from '../data/floorplan';
import { COLLEAGUE_ROSTER } from '../data/roster';
import type {
  ColleagueProfile,
  CrtState,
  DuckAction,
  DuckBubble,
  DuckCommand,
  DuckEntity,
  GridPoint,
  OfficePropStates,
  ScenarioPreset,
  SceneSnapshot,
} from '../types/studio';
import { StudioPathfinder, type PathWaypoint } from './pathfinder';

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

const WALK_SPEED = 72; // vox/sec (~1.5 tiles/sec)
const SWIM_SPEED = 44; // vox/sec (~0.92 tiles/sec)
const MAX_LOG_ENTRIES = 12;

type AutonomousActivity = 'code' | 'swim' | 'coffee' | 'kanban' | 'nap' | 'chat' | 'wave';
type DuckPhase = 'traveling' | 'seating' | 'active';
type ScenarioRole =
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

interface SeatTarget {
  wx: number;
  wy: number;
  wz: number;
  facingDeg: number;
  kind: 'desk' | 'bench';
}

interface DuckRuntime {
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
  targetSpot?: 'desk' | 'kanban' | 'partner' | 'lounge' | 'coffee' | 'pond' | 'celebrate';
  logEntry?: string;
}

const CELEBRATE_TILES: GridPoint[] = [
  { col: 4, row: 4 },
  { col: 6, row: 4 },
  { col: 8, row: 4 },
  { col: 4, row: 7 },
  { col: 6, row: 7 },
  { col: 8, row: 7 },
];

const CODE_STATUS_BY_ID: Record<string, string[]> = {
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

const CODE_BUBBLE_BY_ID: Record<string, string> = {
  'michal-taczka': 'API',
  'jan-pieprzyca': 'UI',
  'zaneta-zaba': 'SQL',
  'marek-marucha': 'Fix',
  'ewa-borsuk': 'Spec',
  'tomek-wrobel': 'PR',
};

function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function normalizeDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

/**
 * Studio facing convention:
 * rotDeg = 0 faces +Y (South), 90 faces +X (East), 180 faces -Y (North), 270 faces -X (West).
 */
function vectorToFacingDeg(dx: number, dy: number): number {
  return normalizeDeg((Math.atan2(dx, dy) * 180) / Math.PI);
}

function lerpAngleDeg(currentDeg: number, targetDeg: number, alpha: number): number {
  const diff = ((targetDeg - currentDeg + 540) % 360) - 180;
  if (Math.abs(diff) < 0.25) return normalizeDeg(targetDeg);
  return normalizeDeg(currentDeg + diff * alpha);
}

function formatClock(timeSec: number): string {
  const total = Math.max(0, Math.floor(timeSec));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export class SandboxSimulation {
  private readonly pathfinder: StudioPathfinder;
  private readonly ducks: DuckEntity[] = [];
  private readonly duckById: Record<string, DuckEntity> = {};
  private readonly runtimeById: Record<string, DuckRuntime> = {};
  private readonly props: OfficePropStates;

  private timeSec = 0;
  private scenario: ScenarioPreset = 'sandbox';
  private paused = false;
  private speed = 1;
  private selectedDuckId: string | null = null;
  private hoveredDuckId: string | null = null;
  private backendMode = false;
  private readonly backendStatusById: Record<string, BackendDuckStatus> = {};

  constructor() {
    this.pathfinder = new StudioPathfinder();

    const crtByDeskId: Record<string, CrtState> = {};
    for (const ws of WORKSTATIONS) {
      crtByDeskId[ws.id] = 'off';
    }
    this.props = {
      crtByDeskId,
      kanban: 'sprint_active',
      gpuRack: 'workers_active',
      coffee: 'idle',
      confettiActive: false,
    };

    this.initOpeningScene();
    this.syncProps();
  }

  private initOpeningScene(): void {
    COLLEAGUE_ROSTER.forEach((profile, index) => {
      const ws = WORKSTATION_BY_ID[profile.deskId];
      const basePos = ws ? { wx: ws.seatWx, wy: ws.seatWy } : tileToWorld(4 + index, 4);

      const duck: DuckEntity = {
        id: profile.id,
        profile,
        wx: basePos.wx,
        wy: basePos.wy,
        wz: FLOOR_Z,
        facingDeg: ws ? ws.seatFacingDeg : 0,
        action: 'idle',
        animTime: index * 1.7,
        inWater: false,
        goal: 'code',
        goalLabel: 'Starting shift',
        statusLine: 'Settling into the studio',
        bubble: { kind: 'none' },
        activityLog: [],
        path: [],
        stateTimer: randRange(9, 15),
        manualOverride: false,
        partnerId: null,
      };

      const rt: DuckRuntime = {
        phase: 'active',
        targetFacingDeg: duck.facingDeg,
        seatTarget: null,
        swimLegsRemaining: 0,
        swimPauseTimer: 0,
        subStateTimer: randRange(4, 7),
        atDesk: false,
        onBench: false,
        atCoffeeBar: false,
        scenarioRole: 'none',
        reservedSpotKey: null,
        lastActivity: 'code',
        pendingArrivalFacingDeg: null,
        backendArrivalAction: null,
        backendArrivalBubble: null,
        backendArrivalPartnerId: null,
      };

      this.ducks.push(duck);
      this.duckById[duck.id] = duck;
      this.runtimeById[duck.id] = rt;
      this.backendStatusById[duck.id] = 'idle';

      this.configureOpeningDuck(duck, rt);
    });
  }

  private configureOpeningDuck(duck: DuckEntity, rt: DuckRuntime): void {
    const ws = WORKSTATION_BY_ID[duck.profile.deskId];

    switch (duck.id) {
      case 'michal-taczka': {
        if (ws) {
          duck.wx = ws.seatWx;
          duck.wy = ws.seatWy;
          duck.wz = FLOOR_Z + 2;
          duck.facingDeg = ws.seatFacingDeg;
          rt.targetFacingDeg = ws.seatFacingDeg;
        }
        duck.action = 'code';
        duck.goal = 'code';
        duck.goalLabel = 'Coding at Desk 1';
        duck.statusLine = 'Implementing HTTP webhook endpoint';
        duck.bubble = { kind: 'code', text: 'API' };
        duck.stateTimer = 11.5;
        rt.phase = 'active';
        rt.atDesk = true;
        rt.subStateTimer = 4.8;
        rt.lastActivity = 'code';
        this.props.crtByDeskId[duck.profile.deskId] = 'coding';
        this.pushLog(duck, 'Coding HTTP webhook handler at Desk 1');
        break;
      }

      case 'jan-pieprzyca': {
        const startPos = tileToWorld(13, 4);
        duck.wx = startPos.wx;
        duck.wy = startPos.wy;
        duck.wz = DUCK_SWIM_Z;
        duck.inWater = true;
        duck.action = 'swim';
        duck.goal = 'swim';
        duck.goalLabel = 'Pond Swim Break';
        duck.statusLine = 'Floating by the lotus pads for UI inspiration';
        duck.bubble = { kind: 'none' };
        duck.stateTimer = 10;
        rt.lastActivity = 'swim';
        rt.swimLegsRemaining = 2;
        rt.reservedSpotKey = 'pond:12,5';
        const swimPath = this.pathfinder.findPath(
          duck.wx,
          duck.wy,
          { col: 12, row: 5 },
          true
        );
        duck.path = swimPath;
        if (swimPath.length > 0) {
          const facing = vectorToFacingDeg(
            swimPath[0].wx - duck.wx,
            swimPath[0].wy - duck.wy
          );
          duck.facingDeg = facing;
          rt.targetFacingDeg = facing;
          rt.phase = 'traveling';
        } else {
          duck.facingDeg = 220;
          rt.targetFacingDeg = 220;
          rt.phase = 'active';
        }
        this.props.crtByDeskId[duck.profile.deskId] = 'off';
        this.pushLog(duck, 'Enjoying an indoor pond swim break');
        break;
      }

      case 'zaneta-zaba': {
        if (ws) {
          duck.wx = ws.seatWx;
          duck.wy = ws.seatWy;
          duck.wz = FLOOR_Z + 2;
          duck.facingDeg = ws.seatFacingDeg;
          rt.targetFacingDeg = ws.seatFacingDeg;
        }
        duck.action = 'code';
        duck.goal = 'code';
        duck.goalLabel = 'Coding at Desk 3';
        duck.statusLine = 'Hardening storage edge cases & schema';
        duck.bubble = { kind: 'code', text: 'SQL' };
        duck.stateTimer = 14;
        rt.phase = 'active';
        rt.atDesk = true;
        rt.subStateTimer = 5.6;
        rt.lastActivity = 'code';
        this.props.crtByDeskId[duck.profile.deskId] = 'coding';
        this.pushLog(duck, 'Tracing backend storage edge cases at Desk 3');
        break;
      }

      case 'marek-marucha': {
        const startPos = tileToWorld(4, 7);
        const coffeeSpot = STUDIO_SPOTS.coffeeBar[0];
        duck.wx = startPos.wx;
        duck.wy = startPos.wy;
        duck.wz = FLOOR_Z;
        duck.action = 'walk';
        duck.goal = 'coffee';
        duck.goalLabel = 'Espresso Run';
        duck.statusLine = 'Walking to the espresso bar for a double shot';
        duck.bubble = { kind: 'coffee', text: '☕' };
        duck.stateTimer = 9;
        rt.phase = 'traveling';
        rt.lastActivity = 'coffee';
        rt.reservedSpotKey = 'coffee:0';
        rt.pendingArrivalFacingDeg = coffeeSpot.facingDeg;
        duck.path = this.pathfinder.findPath(
          duck.wx,
          duck.wy,
          { col: coffeeSpot.col, row: coffeeSpot.row },
          false
        );
        if (duck.path.length > 0) {
          const facing = vectorToFacingDeg(
            duck.path[0].wx - duck.wx,
            duck.path[0].wy - duck.wy
          );
          duck.facingDeg = facing;
          rt.targetFacingDeg = facing;
        }
        this.props.crtByDeskId[duck.profile.deskId] = 'off';
        this.pushLog(duck, 'Heading to the espresso bar before debugging');
        break;
      }

      case 'ewa-borsuk': {
        const kanbanSpot = STUDIO_SPOTS.kanbanStand[1];
        const pos = tileToWorld(kanbanSpot.col, kanbanSpot.row);
        duck.wx = pos.wx;
        duck.wy = pos.wy;
        duck.wz = FLOOR_Z;
        duck.facingDeg = kanbanSpot.facingDeg;
        rt.targetFacingDeg = kanbanSpot.facingDeg;
        duck.action = 'think';
        duck.goal = 'kanban';
        duck.goalLabel = 'Reviewing Kanban';
        duck.statusLine = 'Reviewing sprint scope on the Kanban board';
        duck.bubble = { kind: 'think', text: 'Sprint' };
        duck.stateTimer = 10.5;
        rt.phase = 'active';
        rt.lastActivity = 'kanban';
        rt.reservedSpotKey = 'kanban:1';
        this.props.crtByDeskId[duck.profile.deskId] = 'off';
        this.pushLog(duck, 'Reviewing active sprint lanes on Kanban board');
        break;
      }

      case 'tomek-wrobel': {
        if (ws) {
          duck.wx = ws.seatWx;
          duck.wy = ws.seatWy;
          duck.wz = FLOOR_Z + 2;
          duck.facingDeg = ws.seatFacingDeg;
          rt.targetFacingDeg = ws.seatFacingDeg;
        }
        duck.action = 'think';
        duck.goal = 'code';
        duck.goalLabel = 'Inspecting PR';
        duck.statusLine = 'Inspecting candidate commit & test evidence';
        duck.bubble = { kind: 'think', text: 'PR #42' };
        duck.stateTimer = 13;
        rt.phase = 'active';
        rt.atDesk = true;
        rt.subStateTimer = 6.2;
        rt.lastActivity = 'code';
        this.props.crtByDeskId[duck.profile.deskId] = 'thinking';
        this.pushLog(duck, 'Auditing candidate commit at Review Desk');
        break;
      }

      default: {
        // Fallback for any future 7th+ roster colleague
        if (ws) {
          duck.wx = ws.seatWx;
          duck.wy = ws.seatWy;
          duck.wz = FLOOR_Z + 2;
          duck.facingDeg = ws.seatFacingDeg;
          rt.targetFacingDeg = ws.seatFacingDeg;
          rt.atDesk = true;
          this.props.crtByDeskId[duck.profile.deskId] = 'coding';
        }
        duck.action = 'code';
        duck.goal = 'code';
        duck.goalLabel = 'Coding';
        duck.statusLine = 'Working on assigned ticket';
        duck.bubble = { kind: 'code' };
        rt.phase = 'active';
        this.pushLog(duck, 'Joined the studio shift');
        break;
      }
    }
  }

  private pushLog(duck: DuckEntity, message: string): void {
    const entry = `[${formatClock(this.timeSec)}] ${message}`;
    duck.activityLog = [entry, ...duck.activityLog].slice(0, MAX_LOG_ENTRIES);
  }

  private clearPartner(duck: DuckEntity): void {
    if (!duck.partnerId) return;
    const partner = this.duckById[duck.partnerId];
    duck.partnerId = null;
    if (partner && partner.partnerId === duck.id) {
      partner.partnerId = null;
      const partnerRt = this.runtimeById[partner.id];
      if (partnerRt.atDesk) {
        const ws = WORKSTATION_BY_ID[partner.profile.deskId];
        if (ws) partnerRt.targetFacingDeg = ws.seatFacingDeg;
        if (partner.action === 'talk' || partner.action === 'wave') {
          partner.action = partner.profile.role === 'final_reviewer' ? 'think' : 'code';
          partner.bubble = {
            kind: partner.action === 'think' ? 'think' : 'code',
            text: CODE_BUBBLE_BY_ID[partner.id],
          };
        }
      } else if (partnerRt.phase === 'active' && partner.goal === 'chat') {
        partner.stateTimer = Math.min(partner.stateTimer, 1.5);
      }
    }
  }

  private leaveCurrentStation(duck: DuckEntity): void {
    const rt = this.runtimeById[duck.id];
    const wasAtDesk = rt.atDesk;
    rt.atDesk = false;
    rt.onBench = false;
    rt.atCoffeeBar = false;
    rt.seatTarget = null;
    rt.reservedSpotKey = null;
    rt.pendingArrivalFacingDeg = null;
    this.clearPartner(duck);

    if (wasAtDesk && !this.backendMode && (this.scenario === 'sandbox' || duck.manualOverride)) {
      this.props.crtByDeskId[duck.profile.deskId] = 'off';
    }
  }

  private isSpotReserved(key: string, excludeDuckId: string): boolean {
    for (const d of this.ducks) {
      if (d.id === excludeDuckId) continue;
      if (this.runtimeById[d.id].reservedSpotKey === key) return true;
    }
    return false;
  }

  private isPointInPondWater(wx: number, wy: number): boolean {
    return (
      wx >= 11.0 * TILE_VOX &&
      wx <= STUDIO_COLS * TILE_VOX &&
      wy >= 2.0 * TILE_VOX &&
      wy < 8.0 * TILE_VOX
    );
  }

  private computeTargetWz(duck: DuckEntity, rt: DuckRuntime): number {
    // Smooth Cedar Duck Dock ramp across (col 10, row 4) <-> (col 11, row 4)
    const dockStartWx = (STUDIO_SPOTS.dockEntryTile.col + 0.5) * TILE_VOX;
    const dockEndWx = (STUDIO_SPOTS.dockWaterTile.col + 0.5) * TILE_VOX;
    const inDockRowBand = duck.wy >= 4.0 * TILE_VOX && duck.wy <= 5.0 * TILE_VOX;

    if (inDockRowBand && duck.wx > dockStartWx && duck.wx < dockEndWx) {
      const t = (duck.wx - dockStartWx) / (dockEndWx - dockStartWx);
      return FLOOR_Z + (DUCK_SWIM_Z - FLOOR_Z) * t;
    }

    if (duck.inWater) {
      return DUCK_SWIM_Z;
    }

    if (rt.onBench) {
      return STUDIO_SPOTS.napBench.sitWz;
    }

    if (rt.phase === 'seating' && rt.seatTarget && rt.seatTarget.kind === 'bench') {
      const approach = tileToWorld(
        STUDIO_SPOTS.napBench.approachTile.col,
        STUDIO_SPOTS.napBench.approachTile.row
      );
      const totalDist = Math.max(
        1,
        Math.hypot(rt.seatTarget.wx - approach.wx, rt.seatTarget.wy - approach.wy)
      );
      const remDist = Math.hypot(rt.seatTarget.wx - duck.wx, rt.seatTarget.wy - duck.wy);
      const t = Math.max(0, Math.min(1, 1 - remDist / totalDist));
      return FLOOR_Z + (STUDIO_SPOTS.napBench.sitWz - FLOOR_Z) * t;
    }

    if (rt.atDesk || (rt.phase === 'seating' && rt.seatTarget?.kind === 'desk')) {
      return FLOOR_Z + 2;
    }

    return FLOOR_Z;
  }

  update(dtSec: number): void {
    if (!Number.isFinite(dtSec) || dtSec <= 0) return;
    if (this.paused) return;

    const dt = Math.min(0.05, dtSec) * this.speed;
    if (dt <= 0) return;

    this.timeSec += dt;

    for (const duck of this.ducks) {
      this.updateDuck(duck, dt);
    }

    this.syncProps();
  }

  private updateDuck(duck: DuckEntity, dt: number): void {
    const rt = this.runtimeById[duck.id];

    // Advance animation clock using action-specific frame rate
    duck.animTime += dt * ACTION_FPS[duck.action];

    // Phase-specific motion and state transitions
    if (rt.phase === 'traveling') {
      this.advancePathMovement(duck, rt, dt);
    } else if (rt.phase === 'seating') {
      this.advanceSeatingMovement(duck, rt, dt);
    } else {
      this.updateActiveBehavior(duck, rt, dt);
    }

    // Update water immersion state from exact world coordinates
    duck.inWater = this.isPointInPondWater(duck.wx, duck.wy);

    // Ensure locomotion action matches medium while moving
    if (rt.phase === 'traveling') {
      duck.action = duck.inWater ? 'swim' : 'walk';
    } else if (rt.phase === 'seating') {
      duck.action = 'walk';
    }

    // Smoothly turn facingDeg toward targetFacingDeg
    const turnAlpha = 1 - Math.exp(-14 * dt);
    duck.facingDeg = lerpAngleDeg(duck.facingDeg, rt.targetFacingDeg, turnAlpha);

    // Smoothly interpolate vertical wz (dock ramp, swim waterline, desk perch, nap bench)
    const targetWz = this.computeTargetWz(duck, rt);
    const zDiff = targetWz - duck.wz;
    if (Math.abs(zDiff) < 0.05) {
      duck.wz = targetWz;
    } else {
      const zAlpha = Math.min(1, dt * 18);
      duck.wz += zDiff * zAlpha;
    }
  }

  private advancePathMovement(duck: DuckEntity, rt: DuckRuntime, dt: number): void {
    if (duck.path.length === 0) {
      this.handlePathComplete(duck, rt);
      return;
    }

    let remainingMove = (duck.inWater ? SWIM_SPEED : WALK_SPEED) * dt;

    while (remainingMove > 0 && duck.path.length > 0) {
      const wp: PathWaypoint = duck.path[0];
      const dx = wp.wx - duck.wx;
      const dy = wp.wy - duck.wy;
      const dist = Math.hypot(dx, dy);

      if (dist > 0.01) {
        rt.targetFacingDeg = vectorToFacingDeg(dx, dy);
      }

      if (dist <= remainingMove) {
        duck.wx = wp.wx;
        duck.wy = wp.wy;
        remainingMove -= dist;
        duck.path.shift();
        // Refresh water speed mid-step when crossing the Cedar Duck Dock
        const nowWater = this.isPointInPondWater(duck.wx, duck.wy);
        if (nowWater !== duck.inWater) {
          duck.inWater = nowWater;
          remainingMove *= nowWater ? SWIM_SPEED / WALK_SPEED : WALK_SPEED / SWIM_SPEED;
        }
      } else {
        const ratio = remainingMove / dist;
        duck.wx += dx * ratio;
        duck.wy += dy * ratio;
        remainingMove = 0;
      }
    }

    if (duck.path.length === 0) {
      this.handlePathComplete(duck, rt);
    }
  }

  private advanceSeatingMovement(duck: DuckEntity, rt: DuckRuntime, dt: number): void {
    const target = rt.seatTarget;
    if (!target) {
      this.onArrivedAtActivity(duck, rt);
      return;
    }

    const dx = target.wx - duck.wx;
    const dy = target.wy - duck.wy;
    const dist = Math.hypot(dx, dy);
    const step = WALK_SPEED * 0.85 * dt;

    if (dist <= step || dist < 0.5) {
      duck.wx = target.wx;
      duck.wy = target.wy;
      rt.targetFacingDeg = target.facingDeg;
      if (target.kind === 'desk') rt.atDesk = true;
      if (target.kind === 'bench') rt.onBench = true;
      rt.seatTarget = null;
      this.onArrivedAtActivity(duck, rt);
    } else {
      rt.targetFacingDeg = vectorToFacingDeg(dx, dy);
      const ratio = step / dist;
      duck.wx += dx * ratio;
      duck.wy += dy * ratio;
    }
  }

  private handlePathComplete(duck: DuckEntity, rt: DuckRuntime): void {
    if (rt.seatTarget) {
      rt.phase = 'seating';
      return;
    }
    this.onArrivedAtActivity(duck, rt);
  }

  private onArrivedAtActivity(duck: DuckEntity, rt: DuckRuntime): void {
    rt.phase = 'active';
    if (rt.pendingArrivalFacingDeg !== null) {
      rt.targetFacingDeg = rt.pendingArrivalFacingDeg;
      rt.pendingArrivalFacingDeg = null;
    }

    if (this.backendMode && rt.backendArrivalAction !== null) {
      duck.action = rt.backendArrivalAction;
      if (rt.backendArrivalBubble) {
        duck.bubble = { ...rt.backendArrivalBubble };
      }
      if (rt.backendArrivalPartnerId) {
        const partner = this.duckById[rt.backendArrivalPartnerId];
        if (partner) {
          rt.targetFacingDeg = vectorToFacingDeg(partner.wx - duck.wx, partner.wy - duck.wy);
        }
      }
      duck.stateTimer = randRange(5, 9);
      rt.backendArrivalAction = null;
      rt.backendArrivalBubble = null;
      rt.backendArrivalPartnerId = null;
      return;
    }

    // Handle locked scenario roles first
    if (rt.scenarioRole !== 'none' && !duck.manualOverride) {
      this.applyScenarioArrival(duck, rt);
      return;
    }

    const holdScale = duck.manualOverride ? 1.45 : 1;

    switch (duck.goal) {
      case 'code': {
        const isReviewer = duck.profile.role === 'final_reviewer';
        duck.action = isReviewer ? 'think' : 'code';
        duck.goalLabel = isReviewer ? 'Code Review' : `Coding (${duck.profile.shortName})`;
        const lines = CODE_STATUS_BY_ID[duck.id] ?? ['Writing clean code'];
        duck.statusLine = pickRandom(lines);
        duck.bubble = {
          kind: duck.action === 'think' ? 'think' : 'code',
          text: CODE_BUBBLE_BY_ID[duck.id] ?? 'Code',
        };
        duck.stateTimer = randRange(10, 16) * holdScale;
        rt.subStateTimer = randRange(3.8, 6.5);
        this.props.crtByDeskId[duck.profile.deskId] =
          duck.action === 'think' ? 'thinking' : 'coding';
        this.pushLog(
          duck,
          isReviewer
            ? 'Reviewing PR evidence at Review Desk'
            : `Settled at ${WORKSTATION_BY_ID[duck.profile.deskId]?.label ?? 'desk'} to code`
        );
        break;
      }

      case 'swim': {
        duck.action = 'swim';
        duck.goalLabel = 'Pond Swim Break';
        duck.statusLine = 'Cruising lazily past the pink lotus pads';
        duck.bubble = { kind: 'none' };
        if (rt.swimLegsRemaining > 0) {
          rt.swimPauseTimer = randRange(1.4, 3.0);
        } else {
          duck.stateTimer = randRange(3.5, 6.5) * holdScale;
        }
        break;
      }

      case 'coffee': {
        rt.atCoffeeBar = true;
        duck.action = Math.random() < 0.3 ? 'wave' : 'idle';
        duck.goalLabel = 'Espresso Bar';
        duck.statusLine = duck.profile.traits.feisty
          ? 'Pulling a furious double espresso shot'
          : 'Brewing fresh oat-milk cappuccino';
        duck.bubble = { kind: 'coffee', text: '☕' };
        duck.stateTimer = randRange(7, 11) * holdScale;
        this.pushLog(
          duck,
          duck.profile.traits.feisty
            ? 'Brewed double espresso at the coffee bar'
            : 'Brewing fresh espresso at the coffee bar'
        );
        break;
      }

      case 'kanban': {
        duck.action = duck.profile.role === 'team_lead' ? 'talk' : 'think';
        duck.goalLabel = 'Kanban Board';
        duck.statusLine =
          duck.profile.role === 'team_lead'
            ? 'Rearranging sprint tickets & acceptance gates'
            : 'Checking sprint board & next handoff';
        duck.bubble = {
          kind: duck.action === 'talk' ? 'talk' : 'think',
          text: duck.profile.role === 'team_lead' ? 'Plan' : 'Board',
        };
        duck.stateTimer = randRange(7.5, 12.5) * holdScale;
        this.pushLog(duck, 'Checking sprint status at Kanban whiteboard');
        break;
      }

      case 'nap': {
        duck.action = 'sleep';
        duck.goalLabel = 'Pond Bench Nap';
        duck.statusLine = 'Catching a sunlit power nap by the pond';
        duck.bubble = { kind: 'sleep', text: 'Zzz' };
        duck.stateTimer = randRange(10, 16) * holdScale;
        this.pushLog(duck, 'Snoozing peacefully on the sunlit pond bench');
        break;
      }

      case 'chat': {
        this.beginArrivedChat(duck, rt, holdScale);
        break;
      }

      case 'wave': {
        rt.targetFacingDeg = 35;
        duck.action = 'wave';
        duck.goalLabel = 'Saying Hi!';
        duck.statusLine = 'Waving cheerfully toward the camera';
        duck.bubble = { kind: 'talk', text: 'Hi!' };
        duck.stateTimer = randRange(5.5, 8.5) * holdScale;
        this.pushLog(duck, 'Waved warmly to the studio!');
        break;
      }

      case 'auto':
      default: {
        duck.action = 'idle';
        duck.stateTimer = 1.0;
        break;
      }
    }
  }

  private beginArrivedChat(duck: DuckEntity, rt: DuckRuntime, holdScale: number): void {
    let partner = duck.partnerId ? this.duckById[duck.partnerId] : undefined;

    // Validate partner is still nearby, on land, and awake
    if (partner) {
      const dist = Math.hypot(partner.wx - duck.wx, partner.wy - duck.wy);
      if (partner.inWater || partner.action === 'sleep' || dist > TILE_VOX * 2.8) {
        this.clearPartner(duck);
        partner = undefined;
      }
    }

    // Opportunistically chat with another nearby colleague if original partner moved
    if (!partner) {
      partner = this.ducks.find((other) => {
        if (other.id === duck.id) return false;
        if (other.inWater || other.action === 'sleep' || other.partnerId) return false;
        return Math.hypot(other.wx - duck.wx, other.wy - duck.wy) <= TILE_VOX * 2.4;
      });
    }

    if (partner) {
      const partnerRt = this.runtimeById[partner.id];
      const debate =
        (Boolean(duck.profile.traits.feisty) || Boolean(partner.profile.traits.feisty)) &&
        Math.random() < 0.6;

      duck.partnerId = partner.id;
      rt.targetFacingDeg = vectorToFacingDeg(partner.wx - duck.wx, partner.wy - duck.wy);
      duck.action = 'talk';
      duck.goalLabel = debate
        ? `Debating with ${partner.profile.shortName}`
        : `Chatting with ${partner.profile.shortName}`;
      duck.statusLine = debate
        ? `Debating a stubborn bug with ${partner.profile.shortName}`
        : `Syncing design notes with ${partner.profile.shortName}`;
      duck.bubble = debate
        ? { kind: 'angry', text: 'Bug!' }
        : { kind: 'talk', text: 'Sync' };
      duck.stateTimer = randRange(7, 11) * holdScale;

      this.pushLog(
        duck,
        debate
          ? `Heated bug debate with ${partner.profile.shortName}`
          : `Chatting with ${partner.profile.shortName}`
      );

      // Have partner turn & respond if free
      if (!partner.manualOverride && !partnerRt.onBench && partnerRt.scenarioRole === 'none') {
        partner.partnerId = duck.id;
        partnerRt.targetFacingDeg = vectorToFacingDeg(
          duck.wx - partner.wx,
          duck.wy - partner.wy
        );
        if (partnerRt.phase === 'active') {
          partner.action = Math.random() < 0.35 && !debate ? 'wave' : 'talk';
          partner.bubble =
            debate && partner.profile.traits.feisty
              ? { kind: 'angry', text: 'Repro!' }
              : { kind: 'talk', text: debate ? 'Calm!' : 'Yep!' };
          partner.stateTimer = Math.max(partner.stateTimer, duck.stateTimer * 0.85);
        }
      }
    } else {
      rt.targetFacingDeg = 35;
      duck.action = 'wave';
      duck.goalLabel = 'Checking In';
      duck.statusLine = 'Looking around for a teammate to sync with';
      duck.bubble = { kind: 'talk', text: 'Ping?' };
      duck.stateTimer = randRange(5, 7.5);
      this.pushLog(duck, 'Paused in the hallway to wave at teammates');
    }
  }

  private applyScenarioArrival(duck: DuckEntity, rt: DuckRuntime): void {
    switch (rt.scenarioRole) {
      case 'sprint_worker': {
        duck.action = 'code';
        duck.goalLabel = 'Sprint Coding';
        const lines = CODE_STATUS_BY_ID[duck.id] ?? ['Shipping sprint ticket'];
        duck.statusLine = pickRandom(lines);
        duck.bubble = { kind: 'code', text: CODE_BUBBLE_BY_ID[duck.id] ?? 'Ship' };
        duck.stateTimer = randRange(6, 11);
        rt.subStateTimer = randRange(4, 7);
        this.props.crtByDeskId[duck.profile.deskId] = 'coding';
        break;
      }

      case 'sprint_lead': {
        duck.action = 'talk';
        duck.goalLabel = 'Sprint Dispatch';
        duck.statusLine = 'Coordinating active sprint lanes on Kanban';
        duck.bubble = { kind: 'talk', text: 'Sprint!' };
        duck.stateTimer = randRange(6, 9);
        break;
      }

      case 'sprint_reviewer': {
        duck.action = 'think';
        duck.goalLabel = 'Sprint Review';
        duck.statusLine = 'Inspecting incoming worker diffs & test runs';
        duck.bubble = { kind: 'think', text: 'Diff' };
        duck.stateTimer = randRange(6, 10);
        rt.subStateTimer = randRange(4, 7);
        this.props.crtByDeskId[duck.profile.deskId] = 'thinking';
        break;
      }

      case 'rework_hotfix': {
        duck.action = 'code';
        duck.goalLabel = 'Rework Hotfix';
        if (duck.id === 'zaneta-zaba') {
          duck.statusLine = 'Untangling merge conflict in storage module';
          duck.bubble = { kind: 'fail', text: 'Merge!' };
        } else if (duck.id === 'jan-pieprzyca') {
          duck.statusLine = 'Patching frontend regression from rework report';
          duck.bubble = { kind: 'code', text: 'UI Fix' };
        } else {
          duck.statusLine = 'Hotfixing failing acceptance test suite';
          duck.bubble = { kind: 'fail', text: 'Fix!' };
        }
        duck.stateTimer = randRange(6, 10);
        rt.subStateTimer = randRange(3.5, 6);
        break;
      }

      case 'rework_debate': {
        duck.action = 'talk';
        duck.goalLabel = 'Pushing Back';
        duck.statusLine = 'Arguing test flake with Tomek at Kanban';
        duck.bubble = { kind: 'angry', text: 'Works!' };
        duck.stateTimer = randRange(5, 8);
        break;
      }

      case 'rework_reject': {
        duck.action = 'talk';
        duck.goalLabel = 'Changes Requested';
        duck.statusLine = 'Pointing to failed evidence on Kanban board';
        duck.bubble = { kind: 'fail', text: 'Rework' };
        duck.stateTimer = randRange(5, 8);
        break;
      }

      case 'rework_mediate': {
        duck.action = 'talk';
        duck.goalLabel = 'Triage & Scope';
        duck.statusLine = 'Mediating rework plan between Marek & Tomek';
        duck.bubble = { kind: 'think', text: 'Triage' };
        duck.stateTimer = randRange(5, 8);
        break;
      }

      case 'celebrate': {
        duck.action = Math.random() < 0.65 ? 'jump' : 'wave';
        duck.goalLabel = 'Shipped! 🎉';
        duck.statusLine = 'Celebrating approved release with the team!';
        const cheers = ['LGTM!', 'Shipped!', '100%!', 'Clean!', 'Merged!', 'GG!'];
        duck.bubble = { kind: 'pass', text: pickRandom(cheers) };
        duck.stateTimer = randRange(2.5, 4.5);
        break;
      }

      case 'pond_party': {
        duck.action = 'swim';
        duck.goalLabel = 'Pond Break';
        duck.statusLine = 'Cooling off in the indoor lily pond';
        duck.bubble = { kind: 'none' };
        rt.swimPauseTimer = randRange(1.5, 3.2);
        rt.swimLegsRemaining = 3;
        break;
      }

      case 'pond_nap': {
        duck.action = 'sleep';
        duck.goalLabel = 'Bench Power Nap';
        duck.statusLine = 'Fast asleep on the sunlit cedar bench';
        duck.bubble = { kind: 'sleep', text: 'Zzz' };
        duck.stateTimer = 20;
        break;
      }

      case 'none':
      default:
        break;
    }
  }

  private updateActiveBehavior(duck: DuckEntity, rt: DuckRuntime, dt: number): void {
    if (this.backendMode) {
      const bStatus = this.backendStatusById[duck.id] ?? 'idle';
      if (bStatus === 'celebrating') {
        duck.stateTimer -= dt;
        if (duck.stateTimer <= 0) {
          duck.action = duck.action === 'jump' ? 'wave' : 'jump';
          duck.stateTimer = randRange(2.0, 3.6);
        }
        return;
      }
      if (bStatus !== 'idle' && bStatus !== 'waiting_on_dep') {
        return;
      }
      // Gentle cozy lounge/coffee/pond idling while waiting or idle during a run
      if (duck.goal === 'swim' && duck.inWater && rt.swimLegsRemaining > 0) {
        rt.swimPauseTimer -= dt;
        if (rt.swimPauseTimer <= 0) {
          rt.swimLegsRemaining -= 1;
          this.launchNextPondCruiseLeg(duck, rt);
        }
        return;
      }
      duck.stateTimer -= dt;
      if (duck.stateTimer <= 0) {
        const savedStatusLine = bStatus === 'waiting_on_dep' ? duck.statusLine : null;
        const savedBubble = bStatus === 'waiting_on_dep' ? { ...duck.bubble } : null;
        const choice: AutonomousActivity = pickRandom(['coffee', 'swim', 'chat', 'kanban']);
        this.assignActivity(duck, choice, false);
        rt.backendArrivalAction = 'idle';
        rt.backendArrivalBubble = savedBubble ?? { kind: 'none' };
        if (savedStatusLine) duck.statusLine = savedStatusLine;
        if (savedBubble) duck.bubble = savedBubble;
        duck.stateTimer = randRange(7, 13);
      }
      return;
    }

    // Multi-leg pond swimming cruising
    if (duck.goal === 'swim' && duck.inWater && rt.swimLegsRemaining > 0) {
      rt.swimPauseTimer -= dt;
      if (rt.swimPauseTimer <= 0) {
        if (rt.scenarioRole !== 'pond_party') {
          rt.swimLegsRemaining -= 1;
        }
        this.launchNextPondCruiseLeg(duck, rt);
      }
      return;
    }

    // Interleave brief 'think' pauses while coding at desk
    if (rt.atDesk && (duck.action === 'code' || duck.action === 'think') && !duck.partnerId) {
      rt.subStateTimer -= dt;
      if (rt.subStateTimer <= 0) {
        const isReviewer = duck.profile.role === 'final_reviewer';
        if (duck.action === 'code') {
          duck.action = 'think';
          duck.bubble = {
            kind: 'think',
            text: isReviewer ? 'Proof?' : 'Hmm...',
          };
          rt.subStateTimer = randRange(2.6, 4.4);
        } else {
          duck.action = 'code';
          duck.bubble = {
            kind: 'code',
            text: CODE_BUBBLE_BY_ID[duck.id] ?? 'Code',
          };
          rt.subStateTimer = randRange(4.5, 7.5);
        }

        if (this.scenario === 'sandbox' || duck.manualOverride) {
          this.props.crtByDeskId[duck.profile.deskId] =
            duck.action === 'think' ? 'thinking' : 'coding';
        }
      }
    }

    duck.stateTimer -= dt;
    if (duck.stateTimer > 0) return;

    // Scenario loop behaviors (when not overridden manually)
    if (rt.scenarioRole !== 'none' && !duck.manualOverride) {
      this.refreshScenarioActiveRole(duck, rt);
      return;
    }

    // Manual override expired -> return to autonomous schedule
    if (duck.manualOverride) {
      duck.manualOverride = false;
      this.pushLog(duck, 'Finished task; back to autonomous flow');
    }

    this.chooseNextAutonomousActivity(duck);
  }

  private refreshScenarioActiveRole(duck: DuckEntity, rt: DuckRuntime): void {
    switch (rt.scenarioRole) {
      case 'celebrate': {
        duck.action = duck.action === 'jump' ? 'wave' : 'jump';
        duck.stateTimer = randRange(2.2, 4.2);
        break;
      }
      case 'sprint_lead': {
        duck.action = duck.action === 'talk' ? 'think' : 'talk';
        duck.bubble = {
          kind: duck.action === 'talk' ? 'talk' : 'think',
          text: duck.action === 'talk' ? 'Go!' : 'Scope',
        };
        duck.stateTimer = randRange(4.5, 7.5);
        break;
      }
      case 'rework_mediate': {
        duck.action = duck.action === 'talk' ? 'think' : 'talk';
        duck.stateTimer = randRange(4, 6.5);
        break;
      }
      case 'rework_debate':
      case 'rework_reject': {
        duck.action = duck.action === 'talk' ? 'think' : 'talk';
        duck.stateTimer = randRange(4.5, 7);
        break;
      }
      case 'pond_party': {
        this.launchNextPondCruiseLeg(duck, rt);
        break;
      }
      case 'pond_nap': {
        duck.stateTimer = 20;
        break;
      }
      case 'sprint_worker':
      case 'sprint_reviewer':
      case 'rework_hotfix': {
        duck.stateTimer = randRange(6, 11);
        break;
      }
      case 'none':
      default: {
        this.chooseNextAutonomousActivity(duck);
        break;
      }
    }
  }

  private launchNextPondCruiseLeg(duck: DuckEntity, rt: DuckRuntime): void {
    const curTile = worldToTile(duck.wx, duck.wy);
    const spot = this.pickPondSwimSpot(duck.id, curTile);
    rt.reservedSpotKey = `pond:${spot.col},${spot.row}`;
    const path = this.pathfinder.findPath(duck.wx, duck.wy, spot, true);
    if (path.length > 0) {
      duck.path = path;
      rt.phase = 'traveling';
      duck.action = 'swim';
      duck.statusLine = 'Paddling around the indoor lily pond';
    } else {
      rt.swimPauseTimer = 2.5;
    }
  }

  private pickPondSwimSpot(duckId: string, avoidTile?: GridPoint): GridPoint {
    const candidates = STUDIO_SPOTS.pondSwimSpots.filter((spot) => {
      if (avoidTile && spot.col === avoidTile.col && spot.row === avoidTile.row) {
        return false;
      }
      return !this.isSpotReserved(`pond:${spot.col},${spot.row}`, duckId);
    });

    if (candidates.length > 0) {
      // Prefer spots at least 2 tiles away when cruising for nice sweeping swims
      if (avoidTile) {
        const far = candidates.filter(
          (s) => Math.hypot(s.col - avoidTile.col, s.row - avoidTile.row) >= 1.8
        );
        if (far.length > 0) return pickRandom(far);
      }
      return pickRandom(candidates);
    }

    const fallback = STUDIO_SPOTS.pondSwimSpots.filter(
      (s) => !avoidTile || s.col !== avoidTile.col || s.row !== avoidTile.row
    );
    return pickRandom(fallback.length > 0 ? fallback : STUDIO_SPOTS.pondSwimSpots);
  }

  private chooseNextAutonomousActivity(duck: DuckEntity): void {
    const rt = this.runtimeById[duck.id];
    const traits: ColleagueProfile['traits'] = duck.profile.traits;

    const weighted: Array<{ activity: AutonomousActivity; weight: number }> = [
      { activity: 'code', weight: traits.codeWeight },
      { activity: 'swim', weight: traits.swimWeight },
      { activity: 'coffee', weight: traits.coffeeWeight },
      { activity: 'nap', weight: traits.napWeight },
      { activity: 'kanban', weight: traits.kanbanWeight },
      { activity: 'chat', weight: traits.chatWeight },
      { activity: 'wave', weight: 0.04 },
    ];

    // Gently dampen immediate repeat of the same activity so the studio stays lively
    let totalWeight = 0;
    for (const item of weighted) {
      if (item.activity === rt.lastActivity) {
        item.weight *= 0.4;
      }
      totalWeight += item.weight;
    }

    let roll = Math.random() * totalWeight;
    let chosen: AutonomousActivity = 'code';
    for (const item of weighted) {
      roll -= item.weight;
      if (roll <= 0) {
        chosen = item.activity;
        break;
      }
    }

    this.assignActivity(duck, chosen, false);
  }

  private assignActivity(
    duck: DuckEntity,
    activity: AutonomousActivity,
    isManual: boolean
  ): void {
    const rt = this.runtimeById[duck.id];

    // Special case: Nap bench supports only 1 duck at a time; fall back to swimming if taken
    if (activity === 'nap' && this.isSpotReserved('nap:bench', duck.id)) {
      this.pushLog(duck, 'Pond bench occupied — heading for a swim instead');
      this.assignActivity(duck, 'swim', isManual);
      return;
    }

    // If already at own desk and told to code, refresh smoothly in place
    if (activity === 'code' && rt.atDesk) {
      this.clearPartner(duck);
      duck.goal = 'code';
      rt.lastActivity = 'code';
      rt.phase = 'active';
      this.onArrivedAtActivity(duck, rt);
      return;
    }

    // If already napping on bench and told to nap, keep snoozing
    if (activity === 'nap' && rt.onBench) {
      duck.goal = 'nap';
      rt.lastActivity = 'nap';
      rt.phase = 'active';
      this.onArrivedAtActivity(duck, rt);
      return;
    }

    const wasOnBench = rt.onBench;
    this.leaveCurrentStation(duck);
    duck.goal = activity;
    rt.lastActivity = activity;
    duck.bubble = { kind: 'none' };

    switch (activity) {
      case 'code': {
        const ws = WORKSTATION_BY_ID[duck.profile.deskId];
        if (!ws) {
          this.assignActivity(duck, 'kanban', isManual);
          return;
        }
        const path = this.pathfinder.findPath(duck.wx, duck.wy, ws.approachTile, false);
        duck.goalLabel = `Heading to ${ws.label.split(' · ')[0]}`;
        duck.statusLine = duck.inWater
          ? 'Swimming back to the dock to return to desk'
          : `Walking back to ${ws.label}`;
        duck.path = path;
        rt.seatTarget = {
          wx: ws.seatWx,
          wy: ws.seatWy,
          wz: FLOOR_Z + 2,
          facingDeg: ws.seatFacingDeg,
          kind: 'desk',
        };
        rt.phase = path.length > 0 ? 'traveling' : 'seating';
        if (isManual) this.pushLog(duck, `Headed to ${ws.label} to work`);
        break;
      }

      case 'swim': {
        const curTile = worldToTile(duck.wx, duck.wy);
        const spot = this.pickPondSwimSpot(duck.id, duck.inWater ? curTile : undefined);
        const path = this.pathfinder.findPath(duck.wx, duck.wy, spot, true);
        rt.reservedSpotKey = `pond:${spot.col},${spot.row}`;
        rt.swimLegsRemaining = Math.floor(randRange(2, 4)); // 2 or 3 pond legs
        duck.goalLabel = duck.inWater ? 'Pond Swim Break' : 'Heading to Pond';
        duck.statusLine = duck.inWater
          ? 'Gliding over to a fresh spot in the pond'
          : 'Waddling down the cedar dock for a swim';
        duck.path = path;
        rt.phase = path.length > 0 ? 'traveling' : 'active';
        if (rt.phase === 'active') {
          this.onArrivedAtActivity(duck, rt);
        }
        this.pushLog(duck, 'Heading into the indoor pond for a swim');
        break;
      }

      case 'coffee': {
        let spotIdx = STUDIO_SPOTS.coffeeBar.findIndex(
          (_spot, i) => !this.isSpotReserved(`coffee:${i}`, duck.id)
        );
        if (spotIdx === -1) spotIdx = Math.floor(Math.random() * STUDIO_SPOTS.coffeeBar.length);
        const spot = STUDIO_SPOTS.coffeeBar[spotIdx];
        const path = this.pathfinder.findPath(
          duck.wx,
          duck.wy,
          { col: spot.col, row: spot.row },
          false
        );
        rt.reservedSpotKey = `coffee:${spotIdx}`;
        rt.pendingArrivalFacingDeg = spot.facingDeg;
        duck.goalLabel = 'Espresso Run';
        duck.statusLine = 'Heading to the espresso bar for fresh caffeine';
        duck.bubble = { kind: 'coffee', text: '☕' };
        duck.path = path;
        rt.phase = path.length > 0 ? 'traveling' : 'active';
        if (rt.phase === 'active') {
          this.onArrivedAtActivity(duck, rt);
        }
        break;
      }

      case 'kanban': {
        let spotIdx = STUDIO_SPOTS.kanbanStand.findIndex(
          (_spot, i) => !this.isSpotReserved(`kanban:${i}`, duck.id)
        );
        if (spotIdx === -1) {
          spotIdx = Math.floor(Math.random() * STUDIO_SPOTS.kanbanStand.length);
        }
        const spot = STUDIO_SPOTS.kanbanStand[spotIdx];
        const path = this.pathfinder.findPath(
          duck.wx,
          duck.wy,
          { col: spot.col, row: spot.row },
          false
        );
        rt.reservedSpotKey = `kanban:${spotIdx}`;
        rt.pendingArrivalFacingDeg = spot.facingDeg;
        duck.goalLabel = 'Heading to Kanban';
        duck.statusLine = 'Walking over to inspect the Kanban whiteboard';
        duck.path = path;
        rt.phase = path.length > 0 ? 'traveling' : 'active';
        if (rt.phase === 'active') {
          this.onArrivedAtActivity(duck, rt);
        }
        break;
      }

      case 'nap': {
        const bench = STUDIO_SPOTS.napBench;
        const path = this.pathfinder.findPath(duck.wx, duck.wy, bench.approachTile, false);
        rt.reservedSpotKey = 'nap:bench';
        rt.seatTarget = {
          wx: bench.sitWx,
          wy: bench.sitWy,
          wz: bench.sitWz,
          facingDeg: bench.facingDeg,
          kind: 'bench',
        };
        duck.goalLabel = 'Heading to Nap Bench';
        duck.statusLine = 'Waddling to the sunlit pond bench for a nap';
        duck.bubble = { kind: 'sleep', text: 'Zzz' };
        duck.path = path;
        rt.phase = path.length > 0 ? 'traveling' : 'seating';
        break;
      }

      case 'chat': {
        this.startChatNavigation(duck, rt, isManual);
        break;
      }

      case 'wave': {
        // If in water or seated on a blocked tile, step onto adjacent oak floor before waving
        const curTile = worldToTile(duck.wx, duck.wy);
        if (duck.inWater) {
          const dockLand: GridPoint = { col: 9, row: 4 };
          const path = this.pathfinder.findPath(duck.wx, duck.wy, dockLand, false);
          rt.pendingArrivalFacingDeg = 35;
          duck.goalLabel = 'Heading to Wave';
          duck.statusLine = 'Climbing out of the pond to wave hi';
          duck.path = path;
          rt.phase = path.length > 0 ? 'traveling' : 'active';
          if (rt.phase === 'active') this.onArrivedAtActivity(duck, rt);
        } else if (!this.pathfinder.isWalkable(curTile.col, curTile.row, false)) {
          const ws = WORKSTATION_BY_ID[duck.profile.deskId];
          const stepTile = wasOnBench
            ? STUDIO_SPOTS.napBench.approachTile
            : ws
              ? ws.approachTile
              : STUDIO_SPOTS.chatSpots[0];
          const path = this.pathfinder.findPath(duck.wx, duck.wy, stepTile, false);
          rt.pendingArrivalFacingDeg = 35;
          duck.goalLabel = 'Stepping Out to Wave';
          duck.statusLine = 'Stepping into the aisle to wave hi';
          duck.path = path;
          rt.phase = path.length > 0 ? 'traveling' : 'active';
          if (rt.phase === 'active') this.onArrivedAtActivity(duck, rt);
        } else {
          duck.path = [];
          rt.phase = 'active';
          this.onArrivedAtActivity(duck, rt);
        }
        break;
      }
    }
  }

  private startChatNavigation(
    duck: DuckEntity,
    rt: DuckRuntime,
    isManual: boolean
  ): void {
    const candidates = this.ducks.filter((other) => {
      if (other.id === duck.id) return false;
      if (other.inWater || other.action === 'sleep') return false;
      if (other.partnerId) return false;
      if (!isManual && other.manualOverride) return false;
      return true;
    });

    // Prefer stationary teammates so they are likely still there on arrival
    const stationary = candidates.filter((c) => this.runtimeById[c.id].phase === 'active');
    const pool = stationary.length > 0 ? stationary : candidates;

    if (pool.length > 0) {
      const partner = pickRandom(pool);
      const standTile = this.findChatTileNearPartner(duck, partner);
      if (standTile) {
        const path = this.pathfinder.findPath(duck.wx, duck.wy, standTile, false);
        duck.partnerId = partner.id;
        duck.goalLabel = `Walking to ${partner.profile.shortName}`;
        duck.statusLine = `Heading over to chat with ${partner.profile.shortName}`;
        duck.path = path;
        rt.phase = path.length > 0 ? 'traveling' : 'active';
        if (rt.phase === 'active') {
          this.onArrivedAtActivity(duck, rt);
        }
        return;
      }
    }

    // Fallback: pick an open central chat spot
    const spot = pickRandom(STUDIO_SPOTS.chatSpots);
    const path = this.pathfinder.findPath(duck.wx, duck.wy, spot, false);
    duck.goalLabel = 'Hallway Sync';
    duck.statusLine = 'Strolling to the lounge area for a quick chat';
    duck.path = path;
    rt.phase = path.length > 0 ? 'traveling' : 'active';
    if (rt.phase === 'active') {
      this.onArrivedAtActivity(duck, rt);
    }
  }

  private findChatTileNearPartner(duck: DuckEntity, partner: DuckEntity): GridPoint | null {
    const partnerRt = this.runtimeById[partner.id];
    if (partnerRt.atDesk) {
      const ws = WORKSTATION_BY_ID[partner.profile.deskId];
      if (ws && this.pathfinder.isWalkable(ws.approachTile.col, ws.approachTile.row, false)) {
        return ws.approachTile;
      }
    }

    const pTile = worldToTile(partner.wx, partner.wy);
    const offsets: Array<[number, number]> = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [-1, 1],
      [1, -1],
      [-1, -1],
    ];

    let best: GridPoint | null = null;
    let bestDistSq = Infinity;
    for (const [dc, dr] of offsets) {
      const col = pTile.col + dc;
      const row = pTile.row + dr;
      if (!this.pathfinder.isWalkable(col, row, false)) continue;
      const world = tileToWorld(col, row);
      const dx = world.wx - duck.wx;
      const dy = world.wy - duck.wy;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = { col, row };
      }
    }
    return best;
  }

  private syncProps(): void {
    // Coffee bar brews dynamically whenever any duck is actively at the bar
    const anyAtCoffee = this.ducks.some((d) => this.runtimeById[d.id].atCoffeeBar);
    this.props.coffee = anyAtCoffee ? 'brewing' : 'idle';

    if (this.backendMode || this.scenario !== 'sandbox') {
      return;
    }

    this.props.kanban = 'sprint_active';
    this.props.confettiActive = false;

    let anyWorkerCoding = false;
    let anyLeadReviewing = false;

    for (const duck of this.ducks) {
      const rt = this.runtimeById[duck.id];
      if (rt.atDesk) {
        const crt: CrtState = duck.action === 'think' ? 'thinking' : 'coding';
        this.props.crtByDeskId[duck.profile.deskId] = crt;
        if (duck.profile.role === 'worker') {
          anyWorkerCoding = true;
        } else {
          anyLeadReviewing = true;
        }
      } else {
        this.props.crtByDeskId[duck.profile.deskId] = 'off';
        if (
          (duck.profile.role === 'team_lead' || duck.profile.role === 'final_reviewer') &&
          duck.goal === 'kanban' &&
          rt.phase === 'active'
        ) {
          anyLeadReviewing = true;
        }
      }
    }

    if (anyWorkerCoding) {
      this.props.gpuRack = 'workers_active';
    } else if (anyLeadReviewing) {
      this.props.gpuRack = 'inkling_review';
    } else {
      this.props.gpuRack = 'idle';
    }
  }

  private routeDuckToTile(
    duck: DuckEntity,
    tile: GridPoint,
    allowWater: boolean,
    arrivalFacingDeg: number | null,
    seatTarget: SeatTarget | null = null
  ): void {
    const rt = this.runtimeById[duck.id];
    const path = this.pathfinder.findPath(duck.wx, duck.wy, tile, allowWater);
    duck.path = path;
    rt.seatTarget = seatTarget;
    rt.pendingArrivalFacingDeg = arrivalFacingDeg;
    if (path.length > 0) {
      rt.phase = 'traveling';
    } else if (seatTarget) {
      rt.phase = 'seating';
    } else {
      this.onArrivedAtActivity(duck, rt);
    }
  }

  // ==================== Public Control API ====================

  setScenario(preset: ScenarioPreset): void {
    this.scenario = preset;

    for (const duck of this.ducks) {
      duck.manualOverride = false;
      this.runtimeById[duck.id].scenarioRole = 'none';
    }

    switch (preset) {
      case 'sandbox': {
        this.props.kanban = 'sprint_active';
        this.props.confettiActive = false;
        for (const duck of this.ducks) {
          const rt = this.runtimeById[duck.id];
          if (duck.action === 'jump') {
            duck.action = 'idle';
            duck.bubble = { kind: 'none' };
            duck.stateTimer = randRange(0.5, 2.5);
          } else if (rt.phase === 'active') {
            duck.stateTimer = Math.min(duck.stateTimer, randRange(4, 11));
          }
          this.pushLog(duck, 'Switched to autonomous Studio Sandbox');
        }
        this.syncProps();
        break;
      }

      case 'sprint': {
        this.props.kanban = 'sprint_active';
        this.props.gpuRack = 'workers_active';
        this.props.confettiActive = false;
        for (const ws of WORKSTATIONS) {
          this.props.crtByDeskId[ws.id] = ws.variant === 'lead' ? 'thinking' : 'coding';
        }

        for (const duck of this.ducks) {
          const rt = this.runtimeById[duck.id];
          const wasAtDesk = rt.atDesk;
          this.leaveCurrentStation(duck);

          if (duck.id === 'ewa-borsuk') {
            const spot = STUDIO_SPOTS.kanbanStand[1];
            rt.scenarioRole = 'sprint_lead';
            rt.reservedSpotKey = 'kanban:1';
            duck.goal = 'kanban';
            duck.goalLabel = 'Sprint Dispatch';
            duck.statusLine = 'Heading to Kanban board to kick off sprint';
            duck.bubble = { kind: 'talk', text: 'Sprint!' };
            this.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, spot.facingDeg);
            this.pushLog(duck, 'Sprint started — coordinating at Kanban');
          } else {
            const ws = WORKSTATION_BY_ID[duck.profile.deskId];
            const isReviewer = duck.profile.role === 'final_reviewer';
            rt.scenarioRole = isReviewer ? 'sprint_reviewer' : 'sprint_worker';
            duck.goal = 'code';
            duck.goalLabel = isReviewer ? 'Sprint Review' : 'Sprint Coding';
            duck.statusLine = isReviewer
              ? 'Heading to Review Desk for sprint PR queue'
              : 'Rushing to workstation for active sprint';
            duck.bubble = isReviewer
              ? { kind: 'think', text: 'Queue' }
              : { kind: 'code', text: 'Sprint' };
            if (wasAtDesk && ws) {
              rt.atDesk = true;
              rt.phase = 'active';
              rt.targetFacingDeg = ws.seatFacingDeg;
              duck.path = [];
              this.applyScenarioArrival(duck, rt);
            } else if (ws) {
              this.routeDuckToTile(duck, ws.approachTile, false, ws.seatFacingDeg, {
                wx: ws.seatWx,
                wy: ws.seatWy,
                wz: FLOOR_Z + 2,
                facingDeg: ws.seatFacingDeg,
                kind: 'desk',
              });
            }
            this.pushLog(duck, 'All hands on deck — sprint activated!');
          }
        }
        break;
      }

      case 'rework': {
        this.props.kanban = 'rework_alert';
        this.props.gpuRack = 'error';
        this.props.confettiActive = false;
        this.props.crtByDeskId['desk-1'] = 'tests_fail';
        this.props.crtByDeskId['desk-2'] = 'coding';
        this.props.crtByDeskId['desk-3'] = 'conflict';
        this.props.crtByDeskId['desk-4'] = 'tests_fail';
        this.props.crtByDeskId['desk-ewa'] = 'thinking';
        this.props.crtByDeskId['desk-tomek'] = 'tests_fail';

        for (const duck of this.ducks) {
          const rt = this.runtimeById[duck.id];
          const wasAtDesk = rt.atDesk;
          this.leaveCurrentStation(duck);

          if (duck.id === 'tomek-wrobel') {
            const spot = STUDIO_SPOTS.kanbanStand[0];
            rt.scenarioRole = 'rework_reject';
            rt.reservedSpotKey = 'kanban:0';
            duck.goal = 'kanban';
            duck.goalLabel = 'Changes Requested';
            duck.statusLine = 'Flagging failed test evidence at Kanban';
            duck.bubble = { kind: 'fail', text: 'Rework' };
            this.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, 110);
            this.pushLog(duck, 'Rejected candidate commit — missing test proof');
          } else if (duck.id === 'ewa-borsuk') {
            const spot = STUDIO_SPOTS.kanbanStand[1];
            rt.scenarioRole = 'rework_mediate';
            rt.reservedSpotKey = 'kanban:1';
            duck.goal = 'kanban';
            duck.goalLabel = 'Triage';
            duck.statusLine = 'Mediating rework scope at Kanban board';
            duck.bubble = { kind: 'think', text: 'Triage' };
            this.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, spot.facingDeg);
            this.pushLog(duck, 'Triaging rework alert & merge conflict');
          } else if (duck.id === 'marek-marucha') {
            const spot = STUDIO_SPOTS.kanbanStand[2];
            rt.scenarioRole = 'rework_debate';
            rt.reservedSpotKey = 'kanban:2';
            duck.goal = 'chat';
            duck.goalLabel = 'Pushing Back!';
            duck.statusLine = 'Marching to Kanban to challenge Tomek’s rejection';
            duck.bubble = { kind: 'angry', text: 'Works!' };
            this.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, 250);
            this.pushLog(duck, 'Pushing back on rework rejection at Kanban!');
          } else {
            const ws = WORKSTATION_BY_ID[duck.profile.deskId];
            rt.scenarioRole = 'rework_hotfix';
            duck.goal = 'code';
            duck.goalLabel = 'Hotfixing Build';
            duck.statusLine =
              duck.id === 'zaneta-zaba'
                ? 'Resolving merge conflict at Desk 3'
                : 'Heading to desk to patch failing tests';
            duck.bubble = { kind: 'fail', text: 'Fix!' };
            if (wasAtDesk && ws) {
              rt.atDesk = true;
              rt.phase = 'active';
              rt.targetFacingDeg = ws.seatFacingDeg;
              duck.path = [];
              this.applyScenarioArrival(duck, rt);
            } else if (ws) {
              this.routeDuckToTile(duck, ws.approachTile, false, ws.seatFacingDeg, {
                wx: ws.seatWx,
                wy: ws.seatWy,
                wz: FLOOR_Z + 2,
                facingDeg: ws.seatFacingDeg,
                kind: 'desk',
              });
            }
            this.pushLog(duck, 'Rework alert! Racing to hotfix build');
          }
        }
        break;
      }

      case 'celebrate': {
        this.props.kanban = 'approved';
        this.props.gpuRack = 'inkling_review';
        this.props.confettiActive = true;
        for (const ws of WORKSTATIONS) {
          this.props.crtByDeskId[ws.id] = 'tests_pass';
        }

        this.ducks.forEach((duck, index) => {
          const rt = this.runtimeById[duck.id];
          this.leaveCurrentStation(duck);
          rt.scenarioRole = 'celebrate';
          const spot = CELEBRATE_TILES[index % CELEBRATE_TILES.length];
          duck.goal = 'wave';
          duck.goalLabel = 'Release Party!';
          duck.statusLine = 'Gathering in the center to celebrate shipping!';
          duck.bubble = { kind: 'pass', text: 'LGTM!' };
          this.routeDuckToTile(duck, spot, false, 30 + (index % 3) * 10);
          this.pushLog(duck, 'Release approved — confetti time!');
        });
        break;
      }

      case 'pond_break': {
        this.props.kanban = 'empty';
        this.props.gpuRack = 'idle';
        this.props.confettiActive = false;
        for (const ws of WORKSTATIONS) {
          this.props.crtByDeskId[ws.id] = 'off';
        }

        let swimSpotIdx = 0;
        for (const duck of this.ducks) {
          const rt = this.runtimeById[duck.id];
          const wasOnBench = rt.onBench;
          this.leaveCurrentStation(duck);

          if (duck.id === 'jan-pieprzyca') {
            const bench = STUDIO_SPOTS.napBench;
            rt.scenarioRole = 'pond_nap';
            rt.reservedSpotKey = 'nap:bench';
            duck.goal = 'nap';
            duck.goalLabel = 'Bench Power Nap';
            duck.statusLine = 'Claiming the sunlit cedar bench for a pond-side nap';
            duck.bubble = { kind: 'sleep', text: 'Zzz' };
            if (wasOnBench) {
              rt.onBench = true;
              rt.phase = 'active';
              rt.targetFacingDeg = bench.facingDeg;
              duck.path = [];
              this.applyScenarioArrival(duck, rt);
            } else {
              this.routeDuckToTile(duck, bench.approachTile, false, bench.facingDeg, {
                wx: bench.sitWx,
                wy: bench.sitWy,
                wz: bench.sitWz,
                facingDeg: bench.facingDeg,
                kind: 'bench',
              });
            }
            this.pushLog(duck, 'Pond break! Claiming the sunlit nap bench');
          } else {
            const spot =
              STUDIO_SPOTS.pondSwimSpots[swimSpotIdx % STUDIO_SPOTS.pondSwimSpots.length];
            swimSpotIdx += 1;
            rt.scenarioRole = 'pond_party';
            rt.reservedSpotKey = `pond:${spot.col},${spot.row}`;
            rt.swimLegsRemaining = 3;
            duck.goal = 'swim';
            duck.goalLabel = 'Pond Break';
            duck.statusLine = duck.inWater
              ? 'Splashing around the indoor pond with the team'
              : 'Waddling down the cedar dock for pond break!';
            duck.bubble = { kind: 'none' };
            this.routeDuckToTile(duck, spot, true, null);
            this.pushLog(duck, 'Pond break — heading down the cedar dock!');
          }
        }
        break;
      }
    }

    this.syncProps();
  }

  commandDuck(duckId: string, cmd: DuckCommand): void {
    const duck = this.duckById[duckId];
    if (!duck) return;
    const rt = this.runtimeById[duckId];

    rt.scenarioRole = 'none';

    if (cmd === 'auto') {
      duck.manualOverride = false;
      this.pushLog(duck, 'Resumed autonomous studio routine');
      this.chooseNextAutonomousActivity(duck);
      this.syncProps();
      return;
    }

    duck.manualOverride = true;
    this.assignActivity(duck, cmd, true);
    this.syncProps();
  }

  setBackendMode(enabled: boolean): void {
    if (this.backendMode === enabled) return;
    this.backendMode = enabled;
    for (const duck of this.ducks) {
      const rt = this.runtimeById[duck.id];
      duck.manualOverride = false;
      rt.scenarioRole = 'none';
      rt.backendArrivalAction = null;
      rt.backendArrivalBubble = null;
      rt.backendArrivalPartnerId = null;
      this.backendStatusById[duck.id] = 'idle';
    }
    if (enabled) {
      this.props.kanban = 'empty';
      this.props.gpuRack = 'idle';
      this.props.confettiActive = false;
      for (const ws of WORKSTATIONS) {
        this.props.crtByDeskId[ws.id] = 'off';
      }
    } else {
      this.setScenario(this.scenario);
    }
  }

  syncRosterProfiles(profiles: ColleagueProfile[]): void {
    const incomingIds = new Set(profiles.map((p) => p.id));

    // Remove colleagues deleted from roster
    for (let i = this.ducks.length - 1; i >= 0; i--) {
      const d = this.ducks[i];
      if (!incomingIds.has(d.id)) {
        this.leaveCurrentStation(d);
        this.ducks.splice(i, 1);
        delete this.duckById[d.id];
        delete this.runtimeById[d.id];
        delete this.backendStatusById[d.id];
        if (this.selectedDuckId === d.id) this.selectedDuckId = null;
        if (this.hoveredDuckId === d.id) this.hoveredDuckId = null;
      }
    }

    // Update existing and spawn new colleagues
    profiles.forEach((profile, index) => {
      const existing = this.duckById[profile.id];
      if (existing) {
        existing.profile = profile;
        return;
      }
      const ws = WORKSTATION_BY_ID[profile.deskId];
      const spot = STUDIO_SPOTS.chatSpots[index % STUDIO_SPOTS.chatSpots.length];
      const pos = ws ? { wx: ws.seatWx, wy: ws.seatWy } : tileToWorld(spot.col, spot.row);
      const duck: DuckEntity = {
        id: profile.id,
        profile,
        wx: pos.wx,
        wy: pos.wy,
        wz: ws ? FLOOR_Z + 2 : FLOOR_Z,
        facingDeg: ws ? ws.seatFacingDeg : 35,
        action: 'idle',
        animTime: index * 1.3,
        inWater: false,
        goal: 'code',
        goalLabel: 'Ready',
        statusLine: 'Ready in the studio',
        bubble: { kind: 'none' },
        activityLog: [],
        path: [],
        stateTimer: randRange(4, 9),
        manualOverride: false,
        partnerId: null,
      };
      const rt: DuckRuntime = {
        phase: 'active',
        targetFacingDeg: duck.facingDeg,
        seatTarget: null,
        swimLegsRemaining: 0,
        swimPauseTimer: 0,
        subStateTimer: randRange(3, 6),
        atDesk: Boolean(ws),
        onBench: false,
        atCoffeeBar: false,
        scenarioRole: 'none',
        reservedSpotKey: null,
        lastActivity: 'code',
        pendingArrivalFacingDeg: null,
        backendArrivalAction: null,
        backendArrivalBubble: null,
        backendArrivalPartnerId: null,
      };
      this.ducks.push(duck);
      this.duckById[duck.id] = duck;
      this.runtimeById[duck.id] = rt;
      this.backendStatusById[duck.id] = 'idle';
    });
  }

  setBackendProps(partial: Partial<OfficePropStates>): void {
    if (partial.kanban !== undefined) this.props.kanban = partial.kanban;
    if (partial.gpuRack !== undefined) this.props.gpuRack = partial.gpuRack;
    if (partial.coffee !== undefined) this.props.coffee = partial.coffee;
    if (partial.confettiActive !== undefined) this.props.confettiActive = partial.confettiActive;
    if (partial.crtByDeskId) {
      for (const [deskId, state] of Object.entries(partial.crtByDeskId)) {
        this.props.crtByDeskId[deskId] = state;
      }
    }
  }

  clearAllActivityLogs(): void {
    for (const duck of this.ducks) {
      duck.activityLog = [];
    }
  }

  setBackendActivityLog(duckId: string, entries: Array<{ seconds: number; text: string }>): void {
    const duck = this.duckById[duckId];
    if (!duck) return;
    const recent = entries.slice(-MAX_LOG_ENTRIES).reverse();
    duck.activityLog = recent.map((item) => `[${formatClock(item.seconds)}] ${item.text}`);
  }

  applyBackendDuckState(
    duckId: string,
    directive: BackendDuckDirective,
    snapImmediate = false,
    logTimeSec?: number
  ): void {
    const duck = this.duckById[duckId];
    if (!duck) return;
    const rt = this.runtimeById[duckId];
    const prevStatus = this.backendStatusById[duckId] ?? 'idle';
    const prevPartnerId = duck.partnerId;
    this.backendStatusById[duckId] = directive.status;

    duck.goalLabel = directive.goalLabel;
    duck.statusLine = directive.statusLine;
    duck.bubble = { ...directive.bubble };
    duck.manualOverride = false;
    duck.partnerId = directive.partnerId ?? null;
    rt.scenarioRole = 'none';

    if (directive.logEntry) {
      const stamped = `[${formatClock(logTimeSec ?? this.timeSec)}] ${directive.logEntry}`;
      if (duck.activityLog[0] !== stamped) {
        duck.activityLog = [stamped, ...duck.activityLog].slice(0, MAX_LOG_ENTRIES);
      }
    }

    const desiredAction: DuckAction =
      directive.status === 'coding' ? 'code' :
      directive.status === 'planning' ? 'think' :
      directive.status === 'reviewing' ? 'think' :
      directive.status === 'talking' ? 'talk' :
      directive.status === 'reflecting' ? 'think' :
      directive.status === 'celebrating' ? 'jump' :
      directive.status === 'waiting_on_dep' ? 'think' :
      'idle';

    const spot =
      directive.targetSpot ??
      (directive.status === 'planning' ? 'kanban' :
       directive.status === 'talking' ? (directive.partnerId ? 'partner' : 'kanban') :
       directive.status === 'celebrating' ? 'celebrate' :
       directive.status === 'waiting_on_dep' ? 'lounge' :
       directive.status === 'idle' ? 'lounge' :
       'desk');

    const duckIdx = Math.max(0, this.ducks.indexOf(duck));

    // Resolve concrete destination coordinates / tile
    let destTile: GridPoint | null = null;
    let destSeat: SeatTarget | null = null;
    let destFacing: number | null = null;
    let snapPos: { wx: number; wy: number; wz: number; facing: number; atDesk: boolean } | null = null;

    const ws = WORKSTATION_BY_ID[duck.profile.deskId];
    if (spot === 'desk' && ws) {
      destTile = ws.approachTile;
      destSeat = { wx: ws.seatWx, wy: ws.seatWy, wz: FLOOR_Z + 2, facingDeg: ws.seatFacingDeg, kind: 'desk' };
      destFacing = ws.seatFacingDeg;
      snapPos = { wx: ws.seatWx, wy: ws.seatWy, wz: FLOOR_Z + 2, facing: ws.seatFacingDeg, atDesk: true };
    } else if (spot === 'kanban') {
      const kSpot = STUDIO_SPOTS.kanbanStand[duckIdx % STUDIO_SPOTS.kanbanStand.length];
      destTile = { col: kSpot.col, row: kSpot.row };
      destFacing = kSpot.facingDeg;
      const w = tileToWorld(kSpot.col, kSpot.row);
      snapPos = { wx: w.wx, wy: w.wy, wz: FLOOR_Z, facing: kSpot.facingDeg, atDesk: false };
    } else if (spot === 'partner' && directive.partnerId && this.duckById[directive.partnerId]) {
      const partner = this.duckById[directive.partnerId];
      const chatTile = this.findChatTileNearPartner(duck, partner) ?? STUDIO_SPOTS.chatSpots[duckIdx % STUDIO_SPOTS.chatSpots.length];
      destTile = chatTile;
      const w = tileToWorld(chatTile.col, chatTile.row);
      const facing = vectorToFacingDeg(partner.wx - w.wx, partner.wy - w.wy);
      destFacing = facing;
      snapPos = { wx: w.wx, wy: w.wy, wz: FLOOR_Z, facing, atDesk: false };
    } else if (spot === 'celebrate') {
      const cSpot = CELEBRATE_TILES[duckIdx % CELEBRATE_TILES.length];
      destTile = cSpot;
      destFacing = 35;
      const w = tileToWorld(cSpot.col, cSpot.row);
      snapPos = { wx: w.wx, wy: w.wy, wz: FLOOR_Z, facing: 35, atDesk: false };
    } else {
      const lSpot = STUDIO_SPOTS.chatSpots[duckIdx % STUDIO_SPOTS.chatSpots.length];
      destTile = lSpot;
      destFacing = 30;
      const w = tileToWorld(lSpot.col, lSpot.row);
      snapPos = { wx: w.wx, wy: w.wy, wz: FLOOR_Z, facing: 30, atDesk: false };
    }

    if (snapImmediate && snapPos) {
      this.leaveCurrentStation(duck);
      duck.partnerId = directive.partnerId ?? null;
      duck.wx = snapPos.wx;
      duck.wy = snapPos.wy;
      duck.wz = snapPos.wz;
      duck.facingDeg = snapPos.facing;
      rt.targetFacingDeg = snapPos.facing;
      duck.inWater = false;
      duck.path = [];
      rt.phase = 'active';
      rt.atDesk = snapPos.atDesk;
      rt.backendArrivalAction = null;
      rt.backendArrivalBubble = null;
      rt.backendArrivalPartnerId = null;
      duck.action = desiredAction;
      duck.stateTimer = randRange(5, 10);
      return;
    }

    // Smooth live routing: avoid restarting walk if already at the same station
    if (spot === 'desk' && rt.atDesk) {
      duck.action = desiredAction;
      rt.phase = 'active';
      if (ws) rt.targetFacingDeg = ws.seatFacingDeg;
      return;
    }
    if (prevStatus === directive.status && prevPartnerId === (directive.partnerId ?? null) && rt.phase !== 'active') {
      return;
    }
    if (prevStatus === directive.status && directive.status === 'idle') {
      return;
    }

    this.leaveCurrentStation(duck);
    duck.partnerId = directive.partnerId ?? null;
    rt.backendArrivalAction = desiredAction;
    rt.backendArrivalBubble = { ...directive.bubble };
    rt.backendArrivalPartnerId = directive.partnerId ?? null;
    if (destTile) {
      this.routeDuckToTile(duck, destTile, false, destFacing, destSeat);
    } else {
      rt.phase = 'active';
      duck.action = desiredAction;
    }
  }

  setSelectedDuck(duckId: string | null): void {
    if (duckId === null || this.duckById[duckId]) {
      this.selectedDuckId = duckId;
    }
  }

  setHoveredDuck(duckId: string | null): void {
    if (duckId === null || this.duckById[duckId]) {
      this.hoveredDuckId = duckId;
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  setSpeed(speed: number): void {
    if (!Number.isFinite(speed)) return;
    this.speed = Math.max(0, Math.min(5, speed));
  }

  getSnapshot(): SceneSnapshot {
    return {
      timeSec: this.timeSec,
      scenario: this.scenario,
      paused: this.paused,
      speed: this.speed,
      ducks: this.ducks.map((d) => ({
        ...d,
        bubble: { ...d.bubble } as DuckBubble,
        activityLog: d.activityLog.slice(),
        path: d.path.map((wp) => ({ ...wp })),
      })),
      props: {
        ...this.props,
        crtByDeskId: { ...this.props.crtByDeskId },
      },
      selectedDuckId: this.selectedDuckId,
      hoveredDuckId: this.hoveredDuckId,
    };
  }
}
