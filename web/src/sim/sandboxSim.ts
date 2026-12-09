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
  DuckBubble,
  DuckCommand,
  DuckEntity,
  GridPoint,
  OfficePropStates,
  ScenarioPreset,
  SceneSnapshot,
} from '../types/studio';
import { formatTimeSec } from '../utils/format';
import { clamp, randRange } from '../utils/math';
import {
  applyBackendDuckState as applyBackendDirectiveToSim,
  applyBackendProps,
  type BackendBridgeContext,
  syncBridgeRosterProfiles,
} from './backendSimBridge';
import {
  ACTION_FPS,
  type AutonomousActivity,
  type BackendDuckDirective,
  type BackendDuckStatus,
  CODE_BUBBLE_BY_ID,
  CODE_STATUS_BY_ID,
  type DuckRuntime,
  lerpAngleDeg,
  MAX_LOG_ENTRIES,
  pickRandom,
  type SeatTarget,
  SWIM_SPEED,
  vectorToFacingDeg,
  WALK_SPEED,
} from './duckState';
import { StudioPathfinder, type PathWaypoint } from './pathfinder';
import {
  applyScenarioArrival as applyScenarioArrivalForDuck,
  applyScenarioPreset,
  configureOpeningDuck,
  refreshScenarioActiveRole as refreshScenarioRoleForDuck,
  type ScenarioContext,
} from './sandboxScenarios';

export { ACTION_FPS, type BackendDuckDirective, type BackendDuckStatus };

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

      configureOpeningDuck(this.scenarioContext(), duck, rt);
    });
  }

  private scenarioContext(): ScenarioContext {
    return {
      pathfinder: this.pathfinder,
      ducks: this.ducks,
      runtimeById: this.runtimeById,
      props: this.props,
      pushLog: (d, msg) => this.pushLog(d, msg),
      leaveCurrentStation: (d) => this.leaveCurrentStation(d),
      routeDuckToTile: (d, tile, allowWater, facingDeg, seatTarget) =>
        this.routeDuckToTile(d, tile, allowWater, facingDeg, seatTarget),
      syncProps: () => this.syncProps(),
    };
  }

  private backendBridgeContext(): BackendBridgeContext {
    return {
      ducks: this.ducks,
      duckById: this.duckById,
      runtimeById: this.runtimeById,
      backendStatusById: this.backendStatusById,
      timeSec: this.timeSec,
      leaveCurrentStation: (d) => this.leaveCurrentStation(d),
      findChatTileNearPartner: (d, partner) => this.findChatTileNearPartner(d, partner),
      routeDuckToTile: (d, tile, allowWater, facingDeg, seatTarget) =>
        this.routeDuckToTile(d, tile, allowWater, facingDeg, seatTarget),
      onRemovedDuck: (id) => {
        if (this.selectedDuckId === id) this.selectedDuckId = null;
        if (this.hoveredDuckId === id) this.hoveredDuckId = null;
      },
    };
  }

  private pushLog(duck: DuckEntity, message: string): void {
    const entry = `[${formatTimeSec(this.timeSec)}] ${message}`;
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
      applyScenarioArrivalForDuck(this.scenarioContext(), duck, rt);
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
      refreshScenarioRoleForDuck(
        duck,
        rt,
        () => this.launchNextPondCruiseLeg(duck, rt),
        () => this.chooseNextAutonomousActivity(duck)
      );
      return;
    }

    // Manual override expired -> return to autonomous schedule
    if (duck.manualOverride) {
      duck.manualOverride = false;
      this.pushLog(duck, 'Finished task; back to autonomous flow');
    }

    this.chooseNextAutonomousActivity(duck);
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
    applyScenarioPreset(this.scenarioContext(), preset);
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
    syncBridgeRosterProfiles(this.backendBridgeContext(), profiles);
  }

  setBackendProps(partial: Partial<OfficePropStates>): void {
    applyBackendProps(this.props, partial);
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
    duck.activityLog = recent.map((item) => `[${formatTimeSec(item.seconds)}] ${item.text}`);
  }

  applyBackendDuckState(
    duckId: string,
    directive: BackendDuckDirective,
    snapImmediate = false,
    logTimeSec?: number
  ): void {
    applyBackendDirectiveToSim(
      this.backendBridgeContext(),
      duckId,
      directive,
      snapImmediate,
      logTimeSec
    );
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
    this.speed = clamp(speed, 0, 5);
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
