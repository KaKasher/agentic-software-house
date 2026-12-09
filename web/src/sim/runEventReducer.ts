import type {
  BrainEntry,
  DerivedFeedItem,
  DerivedRunView,
  DerivedTaskState,
  HouseEvent,
  RunDetail,
  TimelineMarker,
} from '../types/backend';
import type {
  ColleagueProfile,
  CrtState,
  DuckBubble,
  GpuRackState,
  KanbanState,
  OfficePropStates,
} from '../types/studio';
import { clampInt } from '../utils/math';
import { buildBrainEntries, computeEffectiveUsage, type AttemptLogCache } from './brainTraceBuilder';
import type { BackendDuckDirective, BackendDuckStatus } from './sandboxSim';

export interface AgentSimDraft {
  status: BackendDuckStatus;
  goalLabel: string;
  statusLine: string;
  bubble: DuckBubble;
  partnerId: string | null;
  targetSpot: BackendDuckDirective['targetSpot'];
  lastLog?: string;
  lastLogSec?: number;
}

export interface ReducedRunState {
  phase: string;
  round: number;
  maxIdx: number;
  drafts: Map<string, AgentSimDraft>;
  logsByAgent: Map<string, Array<{ seconds: number; text: string }>>;
  propsPatch: Partial<OfficePropStates>;
  view: DerivedRunView;
}

export function defaultSpotForStatus(
  status: BackendDuckStatus,
  partnerId: string | null
): BackendDuckDirective['targetSpot'] {
  switch (status) {
    case 'planning':
      return 'kanban';
    case 'coding':
    case 'reviewing':
    case 'reflecting':
    case 'failed':
      return 'desk';
    case 'talking':
      return partnerId ? 'partner' : 'kanban';
    case 'celebrating':
      return 'celebrate';
    case 'waiting_on_dep':
    case 'idle':
    default:
      return 'lounge';
  }
}

export function defaultBubbleForStatus(status: BackendDuckStatus, taskId?: string | null): DuckBubble {
  switch (status) {
    case 'planning':
      return { kind: 'think', text: 'Plan' };
    case 'coding':
      return { kind: 'code', text: taskId || 'Code' };
    case 'reviewing':
      return { kind: 'think', text: taskId ? `PR ${taskId}` : 'Review' };
    case 'talking':
      return { kind: 'talk', text: 'Chat' };
    case 'reflecting':
      return { kind: 'think', text: 'Memory' };
    case 'waiting_on_dep':
      return { kind: 'think', text: 'Wait' };
    case 'celebrating':
      return { kind: 'pass', text: 'LGTM!' };
    case 'failed':
      return { kind: 'fail', text: 'Fail' };
    case 'idle':
    default:
      return { kind: 'none' };
  }
}

export function defaultStatusLine(status: BackendDuckStatus, taskId?: string | null): string {
  switch (status) {
    case 'planning':
      return 'Decomposing project brief into task DAG';
    case 'coding':
      return taskId ? `Implementing ${taskId}` : 'Writing code at workstation';
    case 'reviewing':
      return taskId ? `Reviewing ${taskId}` : 'Inspecting diff & acceptance evidence';
    case 'talking':
      return 'Discussing task details with teammate';
    case 'reflecting':
      return 'Updating private memory journal';
    case 'waiting_on_dep':
      return 'Waiting on prerequisite tasks';
    case 'celebrating':
      return 'Project accepted — shipping!';
    case 'failed':
      return 'Task attempt failed';
    case 'idle':
    default:
      return 'Idle in studio';
  }
}

export function shortSnippet(raw: unknown, max = 96): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1) + '…';
}

export function computeTimelineMarkers(events: readonly HouseEvent[]): TimelineMarker[] {
  const markers: TimelineMarker[] = [];
  for (const ev of events) {
    if (ev.type === 'plan_created') {
      markers.push({ seconds: ev.seconds, kind: 'plan', label: 'Plan created' });
    } else if (ev.type === 'message_sent' || ev.type === 'peer_debate_turn') {
      markers.push({
        seconds: ev.seconds,
        kind: 'chat',
        label: ev.type === 'peer_debate_turn' ? 'Peer debate' : 'Office chat',
      });
    } else if (ev.type === 'peer_reviewed' || ev.type === 'final_reviewed') {
      markers.push({
        seconds: ev.seconds,
        kind: 'review',
        label: ev.type === 'final_reviewed' ? 'Final review' : 'Peer review',
      });
    } else if (ev.type === 'check_finished') {
      const passed = Boolean((ev.data as Record<string, unknown> | undefined)?.passed);
      markers.push({
        seconds: ev.seconds,
        kind: passed ? 'check' : 'fail',
        label: passed ? 'Checks passed' : 'Checks failed',
      });
    } else if (ev.type === 'task_failed' || ev.type === 'conflict_failed') {
      markers.push({ seconds: ev.seconds, kind: 'fail', label: ev.type });
    } else if (ev.type === 'run_finished') {
      markers.push({ seconds: ev.seconds, kind: 'finish', label: 'Run finished' });
    }
  }
  return markers;
}

const VALID_COLLEAGUE_STATUSES = new Set<BackendDuckStatus>([
  'planning',
  'coding',
  'reviewing',
  'talking',
  'reflecting',
  'waiting_on_dep',
]);

function extractLastCheck(report: Record<string, unknown>): DerivedRunView['checkResult'] {
  if (!report.last_check || typeof report.last_check !== 'object') return null;
  const lc = report.last_check as Record<string, unknown>;
  const returncode = Number(lc.returncode ?? 0);
  return {
    command: typeof lc.command === 'string' ? lc.command : null,
    returncode,
    passed: returncode === 0,
    output: String(lc.output ?? ''),
  };
}

export function reduceRunState(params: {
  detail: RunDetail;
  events: readonly HouseEvent[];
  llmCalls: readonly import('../types/backend').LlmCallRecord[];
  workerLogs: ReadonlyMap<string, AttemptLogCache>;
  consoleLines: string[];
  markers: TimelineMarker[];
  activeRoster: readonly ColleagueProfile[];
  shortNameById: ReadonlyMap<string, string>;
  deskById: ReadonlyMap<string, string>;
  limitIdx: number;
  durationSec: number;
  playheadSec: number;
  mode: 'live' | 'replay';
  brainSyncToTimeline: boolean;
}): ReducedRunState {
  const {
    detail,
    events,
    llmCalls,
    workerLogs,
    consoleLines,
    markers,
    activeRoster,
    shortNameById,
    deskById,
    limitIdx,
    durationSec,
    playheadSec,
    mode,
    brainSyncToTimeline,
  } = params;

  const tasksMap = new Map<string, DerivedTaskState>();
  for (const t of detail.tasks ?? []) {
    tasksMap.set(t.id, {
      id: t.id,
      description: t.description,
      depends_on: [...(t.depends_on ?? [])],
      owner: t.owner,
      status: 'pending',
      commit: null,
      round: null,
    });
  }

  const drafts = new Map<string, AgentSimDraft>();
  const crtByDeskId: Record<string, CrtState> = {};
  for (const p of activeRoster) {
    drafts.set(p.id, {
      status: 'idle',
      goalLabel: 'Ready',
      statusLine: 'Ready in the studio',
      bubble: { kind: 'none' },
      partnerId: null,
      targetSpot: 'lounge',
    });
    if (p.deskId) crtByDeskId[p.deskId] = 'off';
  }

  let kanban: KanbanState = 'empty';
  let gpuRack: GpuRackState = 'idle';
  let confettiActive = false;

  const feed: DerivedFeedItem[] = [];
  const finalReviews: DerivedRunView['finalReviews'] = [];
  let checkResult: DerivedRunView['checkResult'] = null;
  let acceptanceCriteria = [...(detail.acceptance_criteria ?? [])];
  let phase = 'idle';
  let round = 0;

  const activeTaskByAgent: Record<string, string | null> = {};
  const statusTextByAgent: Record<string, string> = {};
  const failedAgents = new Set<string>();
  const logsByAgent = new Map<string, Array<{ seconds: number; text: string }>>();

  const recordDraftLog = (aid: string, sec: number, text: string) => {
    const d = drafts.get(aid);
    if (!d) return;
    d.lastLog = text;
    d.lastLogSec = sec;
    let list = logsByAgent.get(aid);
    if (!list) {
      list = [];
      logsByAgent.set(aid, list);
    }
    if (list[list.length - 1]?.text !== text) {
      list.push({ seconds: sec, text });
    }
  };

  const applyStatusesMap = (statuses: Record<string, string>) => {
    for (const [aid, rawState] of Object.entries(statuses)) {
      const d = drafts.get(aid);
      if (!d) continue;
      const status: BackendDuckStatus = VALID_COLLEAGUE_STATUSES.has(rawState as BackendDuckStatus)
        ? (rawState as BackendDuckStatus)
        : 'idle';
      d.status = status;
      const tid = activeTaskByAgent[aid] ?? null;
      d.goalLabel =
        status === 'planning' ? 'Planning' :
        status === 'coding' ? (tid ? `Coding ${tid}` : 'Coding') :
        status === 'reviewing' ? (tid ? `Review ${tid}` : 'Reviewing') :
        status === 'talking' ? 'Team Chat' :
        status === 'reflecting' ? 'Reflecting' :
        status === 'waiting_on_dep' ? 'Waiting' :
        'Idle';
      if (status !== 'talking') d.partnerId = null;
      d.targetSpot = defaultSpotForStatus(status, d.partnerId);
      d.bubble = defaultBubbleForStatus(status, tid);
      d.statusLine = statusTextByAgent[aid] || defaultStatusLine(status, tid);

      const deskId = deskById.get(aid);
      if (deskId) {
        crtByDeskId[deskId] =
          status === 'coding' ? 'coding' :
          status === 'reviewing' || status === 'planning' || status === 'reflecting' ? 'thinking' :
          'off';
      }
    }
  };

  const maxIdx = clampInt(limitIdx, 0, events.length);
  for (let i = 0; i < maxIdx; i++) {
    const ev = events[i];
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (typeof ev.round === 'number') round = ev.round;

    switch (ev.type) {
      case 'phase_changed': {
        phase = String(data.phase ?? phase);
        gpuRack =
          phase === 'plan' || phase === 'review' || phase === 'conflict' || phase === 'escalate'
            ? 'inkling_review'
            : 'workers_active';
        if (kanban === 'empty') kanban = 'sprint_active';
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'phase',
          agentId: ev.agent_id ?? null,
          round: ev.round ?? round,
          title: `Phase: ${phase}`,
          text: ev.round ? `Entered ${phase} (Round ${ev.round})` : `Entered ${phase} phase`,
          tone: 'info',
        });
        break;
      }

      case 'plan_created': {
        const planTasks = Array.isArray(data.tasks) ? data.tasks : [];
        if (planTasks.length > 0) {
          tasksMap.clear();
          for (const rawT of planTasks) {
            if (rawT && typeof rawT === 'object') {
              const t = rawT as Record<string, unknown>;
              const id = String(t.id ?? '');
              if (!id) continue;
              tasksMap.set(id, {
                id,
                description: String(t.description ?? ''),
                depends_on: Array.isArray(t.depends_on) ? t.depends_on.map(String) : [],
                owner: typeof t.owner === 'string' ? t.owner : null,
                status: 'pending',
                commit: null,
                round: null,
              });
            }
          }
        }
        if (Array.isArray(data.acceptance_criteria)) {
          acceptanceCriteria = data.acceptance_criteria.map(String);
        }
        kanban = 'sprint_active';
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'task',
          agentId: ev.agent_id ?? null,
          title: `Plan created (${tasksMap.size} tasks)`,
          text: Array.from(tasksMap.values())
            .map((t) => `${t.id} → ${shortNameById.get(t.owner ?? '') ?? t.owner ?? 'unassigned'}`)
            .join(' · '),
          tone: 'info',
        });
        if (ev.agent_id && drafts.has(ev.agent_id)) {
          recordDraftLog(ev.agent_id, ev.seconds, `Planned ${tasksMap.size} tasks`);
        }
        break;
      }

      case 'colleague_status': {
        const statuses = data.statuses;
        if (statuses && typeof statuses === 'object') {
          applyStatusesMap(statuses as Record<string, string>);
        }
        break;
      }

      case 'task_started': {
        const tid = ev.task_id ?? '';
        const aid = ev.agent_id ?? '';
        const t = tasksMap.get(tid);
        if (t) {
          t.status = 'coding';
          t.round = ev.round ?? round;
          if (aid) t.owner = aid;
        }
        if (aid) {
          activeTaskByAgent[aid] = tid || null;
          statusTextByAgent[aid] = tid ? `Implementing ${tid}` : 'Coding';
          const d = drafts.get(aid);
          if (d) {
            d.status = 'coding';
            d.goalLabel = tid ? `Coding ${tid}` : 'Coding';
            d.statusLine = statusTextByAgent[aid];
            d.bubble = { kind: 'code', text: tid || 'Code' };
            d.targetSpot = 'desk';
            recordDraftLog(aid, ev.seconds, `Started ${tid}`);
          }
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'task',
          agentId: ev.agent_id ?? null,
          taskId: ev.task_id ?? null,
          round: ev.round ?? round,
          title: `Task ${tid} started`,
          text: t?.description ? shortSnippet(t.description, 110) : `Started ${tid}`,
          tone: 'info',
        });
        break;
      }

      case 'task_completed': {
        const tid = ev.task_id ?? '';
        const aid = ev.agent_id ?? '';
        const commit = typeof data.commit === 'string' ? data.commit : null;
        const t = tasksMap.get(tid);
        if (t) {
          t.status = 'committed';
          t.commit = commit;
        }
        if (aid) {
          failedAgents.delete(aid);
          activeTaskByAgent[aid] = null;
          statusTextByAgent[aid] = `Committed ${tid}`;
          if (drafts.has(aid)) {
            recordDraftLog(aid, ev.seconds, `Committed ${tid}${commit ? ` (${commit.slice(0, 7)})` : ''}`);
          }
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'task',
          agentId: ev.agent_id ?? null,
          taskId: ev.task_id ?? null,
          round: ev.round ?? round,
          title: `Task ${tid} committed`,
          text: commit ? `Commit ${commit.slice(0, 8)}` : 'Committed task worktree',
          tone: 'pass',
        });
        break;
      }

      case 'task_failed': {
        const tid = ev.task_id ?? '';
        const aid = ev.agent_id ?? '';
        const errText = typeof data.error === 'string' ? data.error : 'Worker failed';
        const t = tasksMap.get(tid);
        if (t) {
          t.status = 'failed';
          t.error = errText;
        }
        kanban = 'rework_alert';
        gpuRack = 'error';
        if (aid) {
          failedAgents.add(aid);
          activeTaskByAgent[aid] = null;
          statusTextByAgent[aid] = `Failed ${tid}: ${shortSnippet(errText, 64)}`;
          const deskId = deskById.get(aid);
          if (deskId) crtByDeskId[deskId] = 'tests_fail';
          const d = drafts.get(aid);
          if (d) {
            d.status = 'failed';
            d.goalLabel = `Failed ${tid}`;
            d.statusLine = statusTextByAgent[aid];
            d.bubble = { kind: 'fail', text: 'Fail!' };
            recordDraftLog(aid, ev.seconds, `Failed ${tid}: ${shortSnippet(errText, 60)}`);
          }
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'task',
          agentId: ev.agent_id ?? null,
          taskId: ev.task_id ?? null,
          round: ev.round ?? round,
          title: `Task ${tid} failed`,
          text: shortSnippet(errText, 140),
          tone: 'fail',
        });
        break;
      }

      case 'task_escalated': {
        const tid = ev.task_id ?? '';
        const action = String(data.action ?? 'clarify');
        const newOwner = typeof data.new_owner === 'string' ? data.new_owner : null;
        const msg = typeof data.message === 'string' ? data.message : '';
        const t = tasksMap.get(tid);
        if (t && action === 'reassign' && newOwner) {
          t.owner = newOwner;
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'escalate',
          agentId: ev.agent_id ?? null,
          toAgentId: newOwner,
          taskId: ev.task_id ?? null,
          round: ev.round ?? round,
          title: `Escalated ${tid}: ${action}`,
          text: msg || `Escalation (${action})`,
          tone: 'warn',
        });
        break;
      }

      case 'message_sent': {
        const author = String(data.author ?? ev.agent_id ?? '');
        const to = String(data.to ?? 'team');
        const kind = String(data.kind ?? 'chat');
        const text = String(data.text ?? '');
        const authorName = shortNameById.get(author) ?? author;
        const toName = to === 'team' ? 'team' : (shortNameById.get(to) ?? to);
        if (author && drafts.has(author)) {
          const d = drafts.get(author)!;
          const partner = to !== 'team' && to !== author && drafts.has(to) ? to : null;
          d.status = 'talking';
          d.partnerId = partner;
          d.targetSpot = partner ? 'partner' : 'kanban';
          d.goalLabel = `${kind} → ${toName}`;
          d.statusLine = `${authorName} → ${toName}: ${shortSnippet(text, 76)}`;
          d.bubble = { kind: 'talk', text: kind === 'question' ? 'Ask' : kind === 'help' ? 'Help' : 'Chat' };
          recordDraftLog(author, ev.seconds, `To ${toName}: ${shortSnippet(text, 64)}`);
          statusTextByAgent[author] = d.statusLine;
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'chat',
          agentId: author || null,
          toAgentId: to === 'team' ? null : to,
          taskId: ev.task_id ?? null,
          round: ev.round ?? round,
          title: `${authorName} → ${toName} (${kind})`,
          text,
          tone: 'chat',
        });
        break;
      }

      case 'peer_debate_turn': {
        const author = ev.agent_id ?? '';
        const to = String(data.to ?? '');
        const text = String(data.text ?? '');
        const tid = ev.task_id ?? '';
        const t = tasksMap.get(tid);
        if (t) {
          if (!t.peerReview) {
            t.peerReview = { reviewer_id: author || null, approved: false, comments: [], thread: [] };
          }
          t.peerReview.thread.push({ author, text });
        }
        kanban = 'rework_alert';
        if (author && drafts.has(author)) {
          const d = drafts.get(author)!;
          const partner = to && to !== author && drafts.has(to) ? to : null;
          d.status = 'talking';
          d.partnerId = partner;
          d.targetSpot = partner ? 'partner' : 'kanban';
          d.goalLabel = `Debating ${tid}`;
          d.statusLine = shortSnippet(text, 80);
          d.bubble = { kind: 'angry', text: 'Debate' };
          recordDraftLog(author, ev.seconds, `Debate (${tid}): ${shortSnippet(text, 60)}`);
        }
        const aName = shortNameById.get(author) ?? author;
        const tName = shortNameById.get(to) ?? to;
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'debate',
          agentId: author || null,
          toAgentId: to || null,
          taskId: tid || null,
          round: ev.round ?? round,
          title: `Peer debate · ${aName} → ${tName} (${tid})`,
          text,
          tone: 'warn',
        });
        break;
      }

      case 'peer_reviewed': {
        const tid = ev.task_id ?? '';
        const reviewer = ev.agent_id ?? null;
        const approved = Boolean(data.approved);
        const comments = Array.isArray(data.comments) ? data.comments.map(String) : [];
        const thread = Array.isArray(data.thread)
          ? data.thread.map((x) => {
              const o = x as Record<string, unknown>;
              return { author: String(o.author ?? ''), text: String(o.text ?? '') };
            })
          : [];
        const t = tasksMap.get(tid);
        if (t) {
          t.status = approved ? 'approved' : 'flagged';
          t.peerReview = {
            reviewer_id: reviewer,
            approved,
            comments,
            thread: t.peerReview?.thread.length ? t.peerReview.thread : thread,
          };
        }
        if (reviewer) {
          const deskId = deskById.get(reviewer);
          if (deskId) crtByDeskId[deskId] = approved ? 'tests_pass' : 'tests_fail';
          if (drafts.has(reviewer)) {
            recordDraftLog(reviewer, ev.seconds, `${approved ? 'Approved' : 'Flagged'} ${tid}`);
          }
        }
        const rName = reviewer ? (shortNameById.get(reviewer) ?? reviewer) : 'Peer';
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'review',
          agentId: reviewer,
          taskId: tid || null,
          round: ev.round ?? round,
          title: `${rName} ${approved ? 'approved' : 'flagged'} ${tid}`,
          text: comments.join('; ') || (approved ? 'Looks good.' : 'Issues found.'),
          tone: approved ? 'pass' : 'warn',
        });
        break;
      }

      case 'check_finished': {
        const passed = Boolean(data.passed);
        const returncode = typeof data.returncode === 'number' ? data.returncode : passed ? 0 : 1;
        const output = typeof data.output === 'string' ? data.output : '';
        checkResult = { returncode, passed, output };
        kanban = passed ? 'sprint_active' : 'rework_alert';
        if (!passed) gpuRack = 'error';
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'check',
          agentId: null,
          round: ev.round ?? round,
          title: passed ? 'Acceptance checks passed' : `Acceptance checks failed (exit ${returncode})`,
          text: shortSnippet(output, 160),
          tone: passed ? 'pass' : 'fail',
        });
        break;
      }

      case 'final_reviewed': {
        const accepted = Boolean(data.accepted);
        const findingsRaw = Array.isArray(data.findings) ? data.findings : [];
        const findings = findingsRaw
          .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
          .map((f) => ({ task_id: String(f.task_id ?? ''), message: String(f.message ?? '') }));
        finalReviews.push({
          round: ev.round ?? round,
          reviewerId: ev.agent_id ?? null,
          accepted,
          findings,
        });
        if (accepted) {
          kanban = 'approved';
          confettiActive = true;
          for (const key of Object.keys(crtByDeskId)) crtByDeskId[key] = 'tests_pass';
        } else {
          kanban = 'rework_alert';
          for (const f of findings) {
            const t = tasksMap.get(f.task_id);
            if (t) {
              t.status = 'flagged';
              const deskId = t.owner ? deskById.get(t.owner) : undefined;
              if (deskId) crtByDeskId[deskId] = 'tests_fail';
            }
          }
        }
        const revName = ev.agent_id ? (shortNameById.get(ev.agent_id) ?? ev.agent_id) : 'Reviewer';
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'review',
          agentId: ev.agent_id ?? null,
          round: ev.round ?? round,
          title: `${revName}: ${accepted ? 'Candidate ACCEPTED' : 'Changes requested'}`,
          text: accepted
            ? 'All requirements and acceptance criteria satisfied.'
            : findings.map((f) => `${f.task_id}: ${f.message}`).join(' · '),
          tone: accepted ? 'pass' : 'fail',
        });
        break;
      }

      case 'conflict_resolved':
      case 'conflict_failed': {
        const resolved = ev.type === 'conflict_resolved';
        const tid = ev.task_id ?? '';
        const paths = Array.isArray(data.paths) ? data.paths.map(String) : [];
        const t = tasksMap.get(tid);
        if (t) t.status = resolved ? 'committed' : 'conflict';
        if (!resolved) {
          kanban = 'rework_alert';
          gpuRack = 'error';
        }
        if (ev.agent_id) {
          const deskId = deskById.get(ev.agent_id);
          if (deskId) crtByDeskId[deskId] = resolved ? 'coding' : 'conflict';
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'conflict',
          agentId: ev.agent_id ?? null,
          taskId: tid || null,
          round: ev.round ?? round,
          title: resolved ? `Merge conflict resolved (${tid})` : `Merge conflict failed (${tid})`,
          text: paths.join(', ') + (typeof data.reason === 'string' && data.reason ? ` — ${data.reason}` : ''),
          tone: resolved ? 'pass' : 'fail',
        });
        break;
      }

      case 'run_finished': {
        const ok = Boolean(data.success);
        const status = String(data.status ?? (ok ? 'accepted' : 'failed'));
        phase = 'finished';
        if (ok) {
          kanban = 'approved';
          gpuRack = 'inkling_review';
          confettiActive = true;
          for (const key of Object.keys(crtByDeskId)) crtByDeskId[key] = 'tests_pass';
          for (const [aid, d] of drafts) {
            d.status = 'celebrating';
            d.goalLabel = 'Shipped!';
            d.statusLine = 'Run accepted — celebrating release!';
            d.bubble = { kind: 'pass', text: 'Shipped!' };
            d.targetSpot = 'celebrate';
            recordDraftLog(aid, ev.seconds, 'Project accepted!');
            statusTextByAgent[aid] = d.statusLine;
          }
        } else {
          kanban = 'rework_alert';
          gpuRack = 'error';
          confettiActive = false;
          for (const [aid, d] of drafts) {
            const showFail = failedAgents.has(aid) || (failedAgents.size === 0 && aid === 'ewa-borsuk');
            d.status = showFail ? 'failed' : 'idle';
            d.goalLabel = status;
            d.statusLine = `Run ended (${status})`;
            d.bubble = showFail ? { kind: 'fail', text: 'Fail' } : { kind: 'none' };
            d.targetSpot = showFail ? 'desk' : 'lounge';
            recordDraftLog(aid, ev.seconds, `Run finished (${status})`);
            statusTextByAgent[aid] = d.statusLine;
          }
        }
        feed.push({
          id: `ev-${ev.seq}`,
          seconds: ev.seconds,
          kind: 'phase',
          agentId: null,
          title: ok ? `Run accepted (${status})` : `Run ended (${status})`,
          text: typeof data.commit === 'string' && data.commit ? `Final commit ${data.commit.slice(0, 8)}` : '',
          tone: ok ? 'pass' : 'fail',
        });
        break;
      }
    }
  }

  // If scripted/no-events run finished, reflect final report outcome
  if (events.length === 0 && detail.report) {
    const ok = Boolean(detail.summary.success);
    phase = 'finished';
    kanban = ok ? 'approved' : 'rework_alert';
    confettiActive = ok;
    gpuRack = ok ? 'inkling_review' : 'error';
    const reportCheck = extractLastCheck(detail.report);
    if (reportCheck) checkResult = reportCheck;
    if (ok) {
      for (const d of drafts.values()) {
        d.status = 'celebrating';
        d.goalLabel = 'Shipped!';
        d.statusLine = 'Run accepted!';
        d.bubble = { kind: 'pass', text: 'LGTM!' };
        d.targetSpot = 'celebrate';
      }
    }
  }

  // Populate checkResult from report when at the end of the run
  if (maxIdx >= events.length && detail.report) {
    const reportCheck = extractLastCheck(detail.report);
    if (reportCheck) checkResult = reportCheck;
  }

  // Surface crashed/stopped/interrupted outcomes clearly when reaching the end
  const summaryStatus = detail.summary.status;
  if (
    maxIdx >= events.length &&
    (summaryStatus === 'crashed' || summaryStatus === 'stopped' || summaryStatus === 'interrupted')
  ) {
    kanban = 'rework_alert';
    if (summaryStatus === 'crashed') gpuRack = 'error';
    for (const [aid, d] of drafts) {
      const isFailed = summaryStatus === 'crashed' && failedAgents.has(aid);
      activeTaskByAgent[aid] = null;
      d.status = isFailed ? 'failed' : 'idle';
      d.goalLabel =
        summaryStatus === 'crashed' ? 'Crashed' :
        summaryStatus === 'stopped' ? 'Stopped' : 'Interrupted';
      d.statusLine =
        summaryStatus === 'stopped'
          ? 'Run stopped by user'
          : (detail.summary.error || `Run ${summaryStatus}`);
      d.bubble = isFailed ? { kind: 'fail', text: 'Fail' } : { kind: 'none' };
      d.partnerId = null;
      d.targetSpot = isFailed ? 'desk' : 'lounge';
      statusTextByAgent[aid] = d.statusLine;
      const deskId = deskById.get(aid);
      if (deskId) crtByDeskId[deskId] = isFailed ? 'tests_fail' : 'off';
    }
    const errSec = Math.max(durationSec, events[events.length - 1]?.seconds ?? 0);
    if (summaryStatus === 'crashed') {
      feed.push({
        id: 'run-crash',
        seconds: errSec,
        kind: 'console',
        agentId: null,
        title: 'Run crashed',
        text:
          detail.summary.error ||
          'Backend process exited unexpectedly. Open Console tab for the full traceback.',
        tone: 'fail',
      });
    } else {
      feed.push({
        id: `run-${summaryStatus}`,
        seconds: errSec,
        kind: 'console',
        agentId: null,
        title: summaryStatus === 'stopped' ? 'Run stopped by user' : 'Run interrupted',
        text:
          detail.summary.error ||
          (summaryStatus === 'stopped'
            ? 'Live run was terminated from the UI.'
            : 'Run exited before finishing.'),
        tone: 'warn',
      });
    }
  }

  const cutoffSec =
    brainSyncToTimeline && mode === 'replay' ? playheadSec + 0.001 : Number.POSITIVE_INFINITY;
  const brainEntries: BrainEntry[] = buildBrainEntries(llmCalls, workerLogs, cutoffSec);
  const { usage: effectiveUsage, agentTokenTotals } = computeEffectiveUsage(
    brainEntries,
    detail,
    brainSyncToTimeline,
    mode,
    events.length,
    maxIdx
  );

  return {
    phase,
    round,
    maxIdx,
    drafts,
    logsByAgent,
    propsPatch: {
      kanban,
      gpuRack,
      confettiActive,
      crtByDeskId,
    },
    view: {
      summary: detail.summary,
      report: detail.report,
      brief: detail.summary.brief,
      acceptanceCriteria,
      tasks: Array.from(tasksMap.values()),
      feed,
      checkResult,
      finalReviews,
      usage: effectiveUsage,
      agentTokenTotals,
      markers,
      brainEntries,
      agentCurrentTask: activeTaskByAgent,
      agentStatusText: statusTextByAgent,
      candidateFiles: detail.candidate_files ?? [],
      consoleLines,
    },
  };
}
