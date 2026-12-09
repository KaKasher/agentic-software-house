import {
  DUCK_SWIM_Z,
  FLOOR_Z,
  STUDIO_SPOTS,
  WORKSTATION_BY_ID,
  WORKSTATIONS,
  tileToWorld,
} from '../data/floorplan';
import type {
  DuckEntity,
  GridPoint,
  OfficePropStates,
  ScenarioPreset,
} from '../types/studio';
import { randRange } from '../utils/math';
import {
  CELEBRATE_TILES,
  CODE_BUBBLE_BY_ID,
  CODE_STATUS_BY_ID,
  type DuckRuntime,
  type SeatTarget,
  pickRandom,
  vectorToFacingDeg,
} from './duckState';
import type { StudioPathfinder } from './pathfinder';

export interface ScenarioContext {
  pathfinder: StudioPathfinder;
  ducks: DuckEntity[];
  runtimeById: Record<string, DuckRuntime>;
  props: OfficePropStates;
  pushLog: (duck: DuckEntity, message: string) => void;
  leaveCurrentStation: (duck: DuckEntity) => void;
  routeDuckToTile: (
    duck: DuckEntity,
    tile: GridPoint,
    allowWater: boolean,
    arrivalFacingDeg: number | null,
    seatTarget?: SeatTarget | null
  ) => void;
  syncProps: () => void;
}

export function configureOpeningDuck(ctx: ScenarioContext, duck: DuckEntity, rt: DuckRuntime): void {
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
      ctx.props.crtByDeskId[duck.profile.deskId] = 'coding';
      ctx.pushLog(duck, 'Coding HTTP webhook handler at Desk 1');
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
      const swimPath = ctx.pathfinder.findPath(duck.wx, duck.wy, { col: 12, row: 5 }, true);
      duck.path = swimPath;
      if (swimPath.length > 0) {
        const facing = vectorToFacingDeg(swimPath[0].wx - duck.wx, swimPath[0].wy - duck.wy);
        duck.facingDeg = facing;
        rt.targetFacingDeg = facing;
        rt.phase = 'traveling';
      } else {
        duck.facingDeg = 220;
        rt.targetFacingDeg = 220;
        rt.phase = 'active';
      }
      ctx.props.crtByDeskId[duck.profile.deskId] = 'off';
      ctx.pushLog(duck, 'Enjoying an indoor pond swim break');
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
      ctx.props.crtByDeskId[duck.profile.deskId] = 'coding';
      ctx.pushLog(duck, 'Tracing backend storage edge cases at Desk 3');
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
      duck.path = ctx.pathfinder.findPath(
        duck.wx,
        duck.wy,
        { col: coffeeSpot.col, row: coffeeSpot.row },
        false
      );
      if (duck.path.length > 0) {
        const facing = vectorToFacingDeg(duck.path[0].wx - duck.wx, duck.path[0].wy - duck.wy);
        duck.facingDeg = facing;
        rt.targetFacingDeg = facing;
      }
      ctx.props.crtByDeskId[duck.profile.deskId] = 'off';
      ctx.pushLog(duck, 'Heading to the espresso bar before debugging');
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
      ctx.props.crtByDeskId[duck.profile.deskId] = 'off';
      ctx.pushLog(duck, 'Reviewing active sprint lanes on Kanban board');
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
      ctx.props.crtByDeskId[duck.profile.deskId] = 'thinking';
      ctx.pushLog(duck, 'Auditing candidate commit at Review Desk');
      break;
    }

    default: {
      if (ws) {
        duck.wx = ws.seatWx;
        duck.wy = ws.seatWy;
        duck.wz = FLOOR_Z + 2;
        duck.facingDeg = ws.seatFacingDeg;
        rt.targetFacingDeg = ws.seatFacingDeg;
        rt.atDesk = true;
        ctx.props.crtByDeskId[duck.profile.deskId] = 'coding';
      }
      duck.action = 'code';
      duck.goal = 'code';
      duck.goalLabel = 'Coding';
      duck.statusLine = 'Working on assigned ticket';
      duck.bubble = { kind: 'code' };
      rt.phase = 'active';
      ctx.pushLog(duck, 'Joined the studio shift');
      break;
    }
  }
}

export function applyScenarioArrival(ctx: ScenarioContext, duck: DuckEntity, rt: DuckRuntime): void {
  switch (rt.scenarioRole) {
    case 'sprint_worker': {
      duck.action = 'code';
      duck.goalLabel = 'Sprint Coding';
      const lines = CODE_STATUS_BY_ID[duck.id] ?? ['Shipping sprint ticket'];
      duck.statusLine = pickRandom(lines);
      duck.bubble = { kind: 'code', text: CODE_BUBBLE_BY_ID[duck.id] ?? 'Ship' };
      duck.stateTimer = randRange(6, 11);
      rt.subStateTimer = randRange(4, 7);
      ctx.props.crtByDeskId[duck.profile.deskId] = 'coding';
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
      ctx.props.crtByDeskId[duck.profile.deskId] = 'thinking';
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

export function refreshScenarioActiveRole(
  duck: DuckEntity,
  rt: DuckRuntime,
  onNextPondLeg: () => void,
  onAutonomous: () => void
): void {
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
      onNextPondLeg();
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
      onAutonomous();
      break;
    }
  }
}

export function applyScenarioPreset(ctx: ScenarioContext, preset: ScenarioPreset): void {
  for (const duck of ctx.ducks) {
    duck.manualOverride = false;
    ctx.runtimeById[duck.id].scenarioRole = 'none';
  }

  switch (preset) {
    case 'sandbox': {
      ctx.props.kanban = 'sprint_active';
      ctx.props.confettiActive = false;
      for (const duck of ctx.ducks) {
        const rt = ctx.runtimeById[duck.id];
        if (duck.action === 'jump') {
          duck.action = 'idle';
          duck.bubble = { kind: 'none' };
          duck.stateTimer = randRange(0.5, 2.5);
        } else if (rt.phase === 'active') {
          duck.stateTimer = Math.min(duck.stateTimer, randRange(4, 11));
        }
        ctx.pushLog(duck, 'Switched to autonomous Studio Sandbox');
      }
      ctx.syncProps();
      break;
    }

    case 'sprint': {
      ctx.props.kanban = 'sprint_active';
      ctx.props.gpuRack = 'workers_active';
      ctx.props.confettiActive = false;
      for (const ws of WORKSTATIONS) {
        ctx.props.crtByDeskId[ws.id] = ws.variant === 'lead' ? 'thinking' : 'coding';
      }

      for (const duck of ctx.ducks) {
        const rt = ctx.runtimeById[duck.id];
        const wasAtDesk = rt.atDesk;
        ctx.leaveCurrentStation(duck);

        if (duck.id === 'ewa-borsuk') {
          const spot = STUDIO_SPOTS.kanbanStand[1];
          rt.scenarioRole = 'sprint_lead';
          rt.reservedSpotKey = 'kanban:1';
          duck.goal = 'kanban';
          duck.goalLabel = 'Sprint Dispatch';
          duck.statusLine = 'Heading to Kanban board to kick off sprint';
          duck.bubble = { kind: 'talk', text: 'Sprint!' };
          ctx.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, spot.facingDeg);
          ctx.pushLog(duck, 'Sprint started — coordinating at Kanban');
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
            applyScenarioArrival(ctx, duck, rt);
          } else if (ws) {
            ctx.routeDuckToTile(duck, ws.approachTile, false, ws.seatFacingDeg, {
              wx: ws.seatWx,
              wy: ws.seatWy,
              wz: FLOOR_Z + 2,
              facingDeg: ws.seatFacingDeg,
              kind: 'desk',
            });
          }
          ctx.pushLog(duck, 'All hands on deck — sprint activated!');
        }
      }
      break;
    }

    case 'rework': {
      ctx.props.kanban = 'rework_alert';
      ctx.props.gpuRack = 'error';
      ctx.props.confettiActive = false;
      ctx.props.crtByDeskId['desk-1'] = 'tests_fail';
      ctx.props.crtByDeskId['desk-2'] = 'coding';
      ctx.props.crtByDeskId['desk-3'] = 'conflict';
      ctx.props.crtByDeskId['desk-4'] = 'tests_fail';
      ctx.props.crtByDeskId['desk-ewa'] = 'thinking';
      ctx.props.crtByDeskId['desk-tomek'] = 'tests_fail';

      for (const duck of ctx.ducks) {
        const rt = ctx.runtimeById[duck.id];
        const wasAtDesk = rt.atDesk;
        ctx.leaveCurrentStation(duck);

        if (duck.id === 'tomek-wrobel') {
          const spot = STUDIO_SPOTS.kanbanStand[0];
          rt.scenarioRole = 'rework_reject';
          rt.reservedSpotKey = 'kanban:0';
          duck.goal = 'kanban';
          duck.goalLabel = 'Changes Requested';
          duck.statusLine = 'Flagging failed test evidence at Kanban';
          duck.bubble = { kind: 'fail', text: 'Rework' };
          ctx.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, 110);
          ctx.pushLog(duck, 'Rejected candidate commit — missing test proof');
        } else if (duck.id === 'ewa-borsuk') {
          const spot = STUDIO_SPOTS.kanbanStand[1];
          rt.scenarioRole = 'rework_mediate';
          rt.reservedSpotKey = 'kanban:1';
          duck.goal = 'kanban';
          duck.goalLabel = 'Triage';
          duck.statusLine = 'Mediating rework scope at Kanban board';
          duck.bubble = { kind: 'think', text: 'Triage' };
          ctx.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, spot.facingDeg);
          ctx.pushLog(duck, 'Triaging rework alert & merge conflict');
        } else if (duck.id === 'marek-marucha') {
          const spot = STUDIO_SPOTS.kanbanStand[2];
          rt.scenarioRole = 'rework_debate';
          rt.reservedSpotKey = 'kanban:2';
          duck.goal = 'chat';
          duck.goalLabel = 'Pushing Back!';
          duck.statusLine = 'Marching to Kanban to challenge Tomek’s rejection';
          duck.bubble = { kind: 'angry', text: 'Works!' };
          ctx.routeDuckToTile(duck, { col: spot.col, row: spot.row }, false, 250);
          ctx.pushLog(duck, 'Pushing back on rework rejection at Kanban!');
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
            applyScenarioArrival(ctx, duck, rt);
          } else if (ws) {
            ctx.routeDuckToTile(duck, ws.approachTile, false, ws.seatFacingDeg, {
              wx: ws.seatWx,
              wy: ws.seatWy,
              wz: FLOOR_Z + 2,
              facingDeg: ws.seatFacingDeg,
              kind: 'desk',
            });
          }
          ctx.pushLog(duck, 'Rework alert! Racing to hotfix build');
        }
      }
      break;
    }

    case 'celebrate': {
      ctx.props.kanban = 'approved';
      ctx.props.gpuRack = 'inkling_review';
      ctx.props.confettiActive = true;
      for (const ws of WORKSTATIONS) {
        ctx.props.crtByDeskId[ws.id] = 'tests_pass';
      }

      ctx.ducks.forEach((duck, index) => {
        const rt = ctx.runtimeById[duck.id];
        ctx.leaveCurrentStation(duck);
        rt.scenarioRole = 'celebrate';
        const spot = CELEBRATE_TILES[index % CELEBRATE_TILES.length];
        duck.goal = 'wave';
        duck.goalLabel = 'Release Party!';
        duck.statusLine = 'Gathering in the center to celebrate shipping!';
        duck.bubble = { kind: 'pass', text: 'LGTM!' };
        ctx.routeDuckToTile(duck, spot, false, 30 + (index % 3) * 10);
        ctx.pushLog(duck, 'Release approved — confetti time!');
      });
      break;
    }

    case 'pond_break': {
      ctx.props.kanban = 'empty';
      ctx.props.gpuRack = 'idle';
      ctx.props.confettiActive = false;
      for (const ws of WORKSTATIONS) {
        ctx.props.crtByDeskId[ws.id] = 'off';
      }

      let swimSpotIdx = 0;
      for (const duck of ctx.ducks) {
        const rt = ctx.runtimeById[duck.id];
        const wasOnBench = rt.onBench;
        ctx.leaveCurrentStation(duck);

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
            applyScenarioArrival(ctx, duck, rt);
          } else {
            ctx.routeDuckToTile(duck, bench.approachTile, false, bench.facingDeg, {
              wx: bench.sitWx,
              wy: bench.sitWy,
              wz: bench.sitWz,
              facingDeg: bench.facingDeg,
              kind: 'bench',
            });
          }
          ctx.pushLog(duck, 'Pond break! Claiming the sunlit nap bench');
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
          ctx.routeDuckToTile(duck, spot, true, null);
          ctx.pushLog(duck, 'Pond break — heading down the cedar dock!');
        }
      }
      break;
    }
  }

  ctx.syncProps();
}
