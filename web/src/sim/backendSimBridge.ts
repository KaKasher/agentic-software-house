import {
  FLOOR_Z,
  STUDIO_SPOTS,
  WORKSTATION_BY_ID,
  tileToWorld,
} from '../data/floorplan';
import type {
  ColleagueProfile,
  DuckAction,
  DuckEntity,
  GridPoint,
  OfficePropStates,
} from '../types/studio';
import { formatTimeSec } from '../utils/format';
import { randRange } from '../utils/math';
import {
  CELEBRATE_TILES,
  MAX_LOG_ENTRIES,
  type BackendDuckDirective,
  type BackendDuckStatus,
  type DuckRuntime,
  type SeatTarget,
  vectorToFacingDeg,
} from './duckState';

export interface BackendBridgeContext {
  ducks: DuckEntity[];
  duckById: Record<string, DuckEntity>;
  runtimeById: Record<string, DuckRuntime>;
  backendStatusById: Record<string, BackendDuckStatus>;
  timeSec: number;
  leaveCurrentStation: (duck: DuckEntity) => void;
  findChatTileNearPartner: (duck: DuckEntity, partner: DuckEntity) => GridPoint | null;
  routeDuckToTile: (
    duck: DuckEntity,
    tile: GridPoint,
    allowWater: boolean,
    arrivalFacingDeg: number | null,
    seatTarget?: SeatTarget | null
  ) => void;
  onRemovedDuck: (duckId: string) => void;
}

export function syncBridgeRosterProfiles(
  ctx: BackendBridgeContext,
  profiles: ColleagueProfile[]
): void {
  const incomingIds = new Set(profiles.map((p) => p.id));

  for (let i = ctx.ducks.length - 1; i >= 0; i--) {
    const d = ctx.ducks[i];
    if (!incomingIds.has(d.id)) {
      ctx.leaveCurrentStation(d);
      ctx.ducks.splice(i, 1);
      delete ctx.duckById[d.id];
      delete ctx.runtimeById[d.id];
      delete ctx.backendStatusById[d.id];
      ctx.onRemovedDuck(d.id);
    }
  }

  profiles.forEach((profile, index) => {
    const existing = ctx.duckById[profile.id];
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
    ctx.ducks.push(duck);
    ctx.duckById[duck.id] = duck;
    ctx.runtimeById[duck.id] = rt;
    ctx.backendStatusById[duck.id] = 'idle';
  });
}

export function applyBackendProps(
  props: OfficePropStates,
  partial: Partial<OfficePropStates>
): void {
  if (partial.kanban !== undefined) props.kanban = partial.kanban;
  if (partial.gpuRack !== undefined) props.gpuRack = partial.gpuRack;
  if (partial.coffee !== undefined) props.coffee = partial.coffee;
  if (partial.confettiActive !== undefined) props.confettiActive = partial.confettiActive;
  if (partial.crtByDeskId) {
    for (const [deskId, state] of Object.entries(partial.crtByDeskId)) {
      props.crtByDeskId[deskId] = state;
    }
  }
}

export function applyBackendDuckState(
  ctx: BackendBridgeContext,
  duckId: string,
  directive: BackendDuckDirective,
  snapImmediate = false,
  logTimeSec?: number
): void {
  const duck = ctx.duckById[duckId];
  if (!duck) return;
  const rt = ctx.runtimeById[duckId];
  const prevStatus = ctx.backendStatusById[duckId] ?? 'idle';
  const prevPartnerId = duck.partnerId;
  ctx.backendStatusById[duckId] = directive.status;

  duck.goalLabel = directive.goalLabel;
  duck.statusLine = directive.statusLine;
  duck.bubble = { ...directive.bubble };
  duck.manualOverride = false;
  duck.partnerId = directive.partnerId ?? null;
  rt.scenarioRole = 'none';

  if (directive.logEntry) {
    const stamped = `[${formatTimeSec(logTimeSec ?? ctx.timeSec)}] ${directive.logEntry}`;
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

  const duckIdx = Math.max(0, ctx.ducks.indexOf(duck));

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
  } else if (spot === 'partner' && directive.partnerId && ctx.duckById[directive.partnerId]) {
    const partner = ctx.duckById[directive.partnerId];
    const chatTile = ctx.findChatTileNearPartner(duck, partner) ?? STUDIO_SPOTS.chatSpots[duckIdx % STUDIO_SPOTS.chatSpots.length];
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
    ctx.leaveCurrentStation(duck);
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

  ctx.leaveCurrentStation(duck);
  duck.partnerId = directive.partnerId ?? null;
  rt.backendArrivalAction = desiredAction;
  rt.backendArrivalBubble = { ...directive.bubble };
  rt.backendArrivalPartnerId = directive.partnerId ?? null;
  if (destTile) {
    ctx.routeDuckToTile(duck, destTile, false, destFacing, destSeat);
  } else {
    rt.phase = 'active';
    duck.action = desiredAction;
  }
}
