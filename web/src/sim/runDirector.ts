import { RunEventStream, type StudioApiClient } from '../api/studioClient';
import { mergeRosterFromBackend } from '../data/roster';
import type {
  BrainEntry,
  DerivedFeedItem,
  DerivedRunView,
  DerivedTaskState,
  HouseEvent,
  LlmCallRecord,
  MemoryResponse,
  RunAttempt,
  RunDetail,
  RunPlaybackState,
  StreamConnectionState,
  TimelineMarker,
  TokenUsage,
  UsageSummary,
  WorkerStep,
} from '../types/backend';
import type { ColleagueProfile, CrtState, DuckBubble, KanbanState, GpuRackState } from '../types/studio';
import type { BackendDuckDirective, BackendDuckStatus, SandboxSimulation } from './sandboxSim';

const RUN_SPEED_STEPS = [1, 2, 5, 10, 0.5] as const;

interface AttemptLogCache {
  attempt: RunAttempt;
  steps: WorkerStep[];
}

interface AgentSimDraft {
  status: BackendDuckStatus;
  goalLabel: string;
  statusLine: string;
  bubble: DuckBubble;
  partnerId: string | null;
  targetSpot: BackendDuckDirective['targetSpot'];
  lastLog?: string;
  lastLogSec?: number;
}

function defaultSpotForStatus(status: BackendDuckStatus, partnerId: string | null): BackendDuckDirective['targetSpot'] {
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

function defaultBubbleForStatus(status: BackendDuckStatus, taskId?: string | null): DuckBubble {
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

function defaultStatusLine(status: BackendDuckStatus, taskId?: string | null): string {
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

function shortSnippet(raw: unknown, max = 96): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1) + '…';
}

export class RunDirector {
  private readonly api: StudioApiClient;
  private readonly sim: SandboxSimulation;
  private readonly stream = new RunEventStream();
  private readonly listeners = new Set<() => void>();

  private active = false;
  private detail: RunDetail | null = null;
  private events: HouseEvent[] = [];
  private llmCalls: LlmCallRecord[] = [];
  private readonly workerLogs = new Map<string, AttemptLogCache>();
  private consoleLines: string[] = [];
  private memory: MemoryResponse | null = null;
  private memoryJournalRef: string | null = null;
  private memoryReplayUntil: number | null = null;

  private activeRoster: ColleagueProfile[] = [];
  private readonly shortNameById = new Map<string, string>();
  private readonly deskById = new Map<string, string>();

  private mode: 'live' | 'replay' = 'replay';
  private streamState: StreamConnectionState = 'disconnected';
  private playheadSec = 0;
  private durationSec = 0;
  private eventIndex = 0;
  private paused = false;
  private speedIdx = 0;
  private behindLive = false;
  private brainSyncToTimeline = true;

  private currentView: DerivedRunView | null = null;
  private currentPhase = 'idle';
  private currentRound = 0;
  private lastReplayLogKey = new Set<string>();
  private loadGeneration = 0;
  private lastKnownLiveRunId: string | null = null;

  constructor(api: StudioApiClient, sim: SandboxSimulation, initialRoster: ColleagueProfile[]) {
    this.api = api;
    this.sim = sim;
    this.setRosterProfiles(initialRoster);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  setRosterProfiles(profiles: ColleagueProfile[]): void {
    this.activeRoster = profiles;
    this.shortNameById.clear();
    this.deskById.clear();
    for (const p of profiles) {
      this.shortNameById.set(p.id, p.shortName);
      this.deskById.set(p.id, p.deskId);
    }
    this.sim.syncRosterProfiles(profiles);
  }

  getRosterProfiles(): ColleagueProfile[] {
    return this.activeRoster;
  }

  isActive(): boolean {
    return this.active;
  }

  getSpeed(): number {
    return RUN_SPEED_STEPS[this.speedIdx] ?? 1;
  }

  cycleSpeed(): number {
    this.speedIdx = (this.speedIdx + 1) % RUN_SPEED_STEPS.length;
    this.notify();
    return this.getSpeed();
  }

  setSpeed(speed: number): void {
    const idx = RUN_SPEED_STEPS.indexOf(speed as (typeof RUN_SPEED_STEPS)[number]);
    if (idx >= 0) {
      this.speedIdx = idx;
      this.notify();
    }
  }

  setPaused(paused: boolean): void {
    if (
      !paused &&
      this.mode === 'replay' &&
      this.events.length > 0 &&
      (this.eventIndex >= this.events.length || this.playheadSec >= this.durationSec - 0.01)
    ) {
      this.playheadSec = Math.max(0, (this.events[0]?.seconds ?? 0) - 0.05);
      this.eventIndex = 0;
      this.applyStateAtIndex(0, true);
    }
    this.paused = paused;
    this.notify();
  }

  reactivate(): boolean {
    if (!this.detail || this.detail.is_live) return false;
    this.active = true;
    this.sim.setBackendMode(true);
    this.sim.syncRosterProfiles(this.activeRoster);
    this.applyStateAtIndex(this.eventIndex, true);
    this.notify();
    return true;
  }

  async refreshCurrentRun(): Promise<void> {
    if (!this.detail) return;
    await this.refreshCompletedLiveDetails(this.detail.summary.id, this.loadGeneration);
  }

  setBrainSyncToTimeline(sync: boolean): void {
    this.brainSyncToTimeline = sync;
    this.recomputeDerivedView();
    this.notify();
  }

  getPlaybackState(): RunPlaybackState | null {
    if (!this.active || !this.detail) return null;
    return {
      mode: this.mode,
      runId: this.detail.summary.id,
      connected: this.streamState === 'open' || this.streamState === 'connecting',
      streamState: this.streamState,
      isLive: this.detail.is_live,
      behindLive: this.behindLive,
      playheadSec: this.playheadSec,
      durationSec: this.durationSec,
      eventIndex: this.eventIndex,
      totalEvents: this.events.length,
      phase: this.currentPhase,
      round: this.currentRound,
      paused: this.paused,
      speed: this.getSpeed(),
      status: this.detail.summary.status,
      success: this.detail.summary.success,
      error: this.detail.summary.error ?? null,
      isLiveManaged: this.detail.summary.is_live_managed,
      brainSyncToTimeline: this.brainSyncToTimeline,
    };
  }

  getDerivedView(): DerivedRunView | null {
    return this.currentView;
  }

  getMemory(): MemoryResponse | null {
    return this.memory;
  }

  getEvents(): HouseEvent[] {
    return this.events;
  }

  getRunDetail(): RunDetail | null {
    return this.detail;
  }

  getLastRunId(): string | null {
    return this.detail?.summary.id ?? this.lastKnownLiveRunId;
  }

  deactivate(): void {
    this.loadGeneration += 1;
    this.active = false;
    this.stream.close();
    this.streamState = 'disconnected';
    this.sim.setBackendMode(false);
    this.notify();
  }

  async loadRun(runId: string): Promise<void> {
    const gen = ++this.loadGeneration;
    this.stream.close();
    this.streamState = 'disconnected';
    this.active = true;
    this.paused = false;
    this.detail = null;
    this.currentView = null;
    this.lastKnownLiveRunId = runId;
    this.sim.setBackendMode(true);
    this.sim.clearAllActivityLogs();
    this.lastReplayLogKey.clear();
    this.notify();

    const [detail, llmRes] = await Promise.all([
      this.api.getRunDetail(runId),
      this.api.getLlmCalls(runId).catch(() => ({ calls: [] })),
    ]);
    if (gen !== this.loadGeneration) return;

    this.detail = detail;
    this.events = detail.events ?? [];
    this.llmCalls = llmRes.calls ?? [];
    this.consoleLines = detail.console_lines ?? [];
    this.workerLogs.clear();

    if (detail.roster && detail.roster.length > 0) {
      this.setRosterProfiles(mergeRosterFromBackend(detail.roster));
    }

    // Fetch worker logs for all attempts (in parallel) so Thinking & Tool calls are immediately browsable
    const availableAttempts = (detail.attempts ?? []).filter((a) => a.log_available);
    if (availableAttempts.length > 0) {
      const logs = await Promise.all(
        availableAttempts.map((a) => this.api.getWorkerLog(runId, a.attempt_id).catch(() => null))
      );
      if (gen !== this.loadGeneration) return;
      for (const wl of logs) {
        if (wl) {
          this.workerLogs.set(wl.attempt.attempt_id, { attempt: wl.attempt, steps: wl.steps });
        }
      }
    }

    // Load linked memory journal (or default) asynchronously
    this.memoryJournalRef = detail.summary.memory_journal ?? null;
    this.memoryReplayUntil = null;
    this.api
      .getMemory({ journal: this.memoryJournalRef })
      .then((mem) => {
        if (gen !== this.loadGeneration) return;
        this.memory = mem;
        this.notify();
      })
      .catch(() => {
        // memory is optional
      });

    this.computeDuration();

    if (detail.is_live) {
      this.mode = 'live';
      this.behindLive = false;
      this.paused = false;
      this.brainSyncToTimeline = false;
      this.eventIndex = this.events.length;
      this.playheadSec = this.durationSec;
      this.applyStateAtIndex(this.eventIndex, true);
      this.connectLiveStream(runId, gen);
    } else {
      this.mode = 'replay';
      this.behindLive = false;
      this.paused = false;
      this.brainSyncToTimeline = true;
      if (this.events.length === 0) {
        this.eventIndex = 0;
        this.playheadSec = this.durationSec;
        this.applyStateAtIndex(0, true);
      } else {
        // Start just before the first event so replay begins briskly
        const startSec = Math.max(0, (this.events[0]?.seconds ?? 0) - 0.05);
        this.playheadSec = startSec;
        this.eventIndex = 0;
        this.applyStateAtIndex(0, true);
      }
    }
    this.notify();
  }

  private computeDuration(): void {
    const lastEv = this.events.length > 0 ? this.events[this.events.length - 1].seconds : 0;
    const lastLlm = this.llmCalls.length > 0 ? this.llmCalls[this.llmCalls.length - 1].seconds : 0;
    const reportSec = this.detail?.summary.seconds ?? 0;
    let lastWorker = 0;
    for (const cache of this.workerLogs.values()) {
      for (const s of cache.steps) {
        if (typeof s.seconds === 'number' && s.seconds > lastWorker) {
          lastWorker = s.seconds;
        }
      }
    }
    this.durationSec = Math.max(0.1, lastEv, lastLlm, lastWorker, reportSec ?? 0);
  }

  private connectLiveStream(runId: string, gen: number): void {
    const lastEvSeq = this.events.length > 0 ? this.events[this.events.length - 1].seq : 0;
    const lastLlmSeq = this.llmCalls.length > 0 ? this.llmCalls[this.llmCalls.length - 1].seq : 0;
    this.stream.connect(
      runId,
      { afterSeq: lastEvSeq, afterLlm: lastLlmSeq, afterConsole: this.consoleLines.length },
      {
        onStateChange: (st) => {
          if (gen !== this.loadGeneration) return;
          this.streamState = st;
          this.notify();
        },
        onHouseEvent: (ev) => {
          if (gen !== this.loadGeneration) return;
          if (this.events.some((existing) => existing.seq === ev.seq)) return;
          this.events.push(ev);
          this.computeDuration();
          if (!this.behindLive && !this.paused) {
            this.eventIndex = this.events.length;
            this.playheadSec = Math.max(this.playheadSec, ev.seconds);
            this.applyStateAtIndex(this.eventIndex, false);
          } else {
            this.recomputeDerivedView();
          }
          this.notify();
        },
        onLlmCall: (call) => {
          if (gen !== this.loadGeneration) return;
          if (this.llmCalls.some((c) => c.seq === call.seq)) return;
          this.llmCalls.push(call);
          this.computeDuration();
          this.recomputeDerivedView();
          this.notify();
        },
        onWorkerStep: ({ attempt_id, task_id, agent_id, step }) => {
          if (gen !== this.loadGeneration) return;
          let entry = this.workerLogs.get(attempt_id);
          if (!entry) {
            entry = {
              attempt: {
                attempt_id,
                task_id,
                agent_id,
                round: this.currentRound || null,
                started_seconds: this.playheadSec,
                ended_seconds: null,
                status: 'running',
                turns: 0,
                usage: null,
                error: null,
                handoff: null,
                step_count: 0,
                log_available: true,
                stderr_tail: '',
              },
              steps: [],
            };
            this.workerLogs.set(attempt_id, entry);
          }
          if (task_id && !entry.attempt.task_id) entry.attempt.task_id = task_id;
          if (agent_id && !entry.attempt.agent_id) entry.attempt.agent_id = agent_id;
          if (!entry.steps.some((s) => s.index === step.index)) {
            const stamped: WorkerStep = {
              ...step,
              seconds: typeof step.seconds === 'number' ? step.seconds : this.durationSec,
            };
            entry.steps.push(stamped);
            entry.attempt.step_count = entry.steps.length;
            if (step.type === 'assistant_turn' && typeof step.turn === 'number') {
              entry.attempt.turns = Math.max(entry.attempt.turns, step.turn);
            }
            if (step.type === 'result') {
              entry.attempt.status = step.success && !step.handoff ? 'completed' : 'failed';
              entry.attempt.usage = step.usage ?? entry.attempt.usage;
              entry.attempt.error = step.error ?? null;
              entry.attempt.handoff = step.handoff ?? null;
            }
          }
          if (!this.behindLive && !this.paused && entry.attempt.agent_id) {
            const aid = entry.attempt.agent_id;
            const tid = entry.attempt.task_id;
            if (step.type === 'assistant_turn' && step.thinking?.trim()) {
              this.sim.applyBackendDuckState(aid, {
                status: 'coding',
                goalLabel: tid ? `Coding ${tid}` : 'Coding',
                statusLine: `Turn ${step.turn ?? '?'} · Thinking: ${shortSnippet(step.thinking, 64)}`,
                bubble: { kind: 'think', text: tid || 'Think' },
                targetSpot: 'desk',
              });
            } else if (step.type === 'tool_start') {
              const tName = step.toolName || 'tool';
              const argPreview =
                step.args && typeof step.args === 'object'
                  ? ((step.args as Record<string, unknown>).path ??
                    (step.args as Record<string, unknown>).command ??
                    (step.args as Record<string, unknown>).to ??
                    '')
                  : '';
              this.sim.applyBackendDuckState(aid, {
                status: 'coding',
                goalLabel: tid ? `Coding ${tid}` : 'Coding',
                statusLine: `${tName}${argPreview ? `: ${shortSnippet(String(argPreview), 56)}` : ''}`,
                bubble: { kind: tName === 'send_message' ? 'talk' : 'code', text: tName },
                targetSpot: 'desk',
              });
            } else if (step.type === 'tool_end' && step.isError) {
              this.sim.applyBackendDuckState(aid, {
                status: 'coding',
                goalLabel: tid ? `Coding ${tid}` : 'Coding',
                statusLine: `${step.toolName || 'tool'} error: ${shortSnippet(step.resultText ?? '', 56)}`,
                bubble: { kind: 'fail', text: 'Err' },
                targetSpot: 'desk',
              });
            } else if (step.type === 'loop_redirect' || step.type === 'loop_handoff') {
              this.sim.applyBackendDuckState(aid, {
                status: 'coding',
                goalLabel: tid ? `Coding ${tid}` : 'Coding',
                statusLine: step.reason ? shortSnippet(step.reason, 72) : 'Loop steering triggered',
                bubble: { kind: 'angry', text: 'Loop!' },
                targetSpot: 'desk',
              });
            }
          }
          this.recomputeDerivedView();
          this.notify();
        },
        onConsoleLine: ({ line }) => {
          if (gen !== this.loadGeneration) return;
          this.consoleLines.push(line);
          if (this.consoleLines.length > 1000) {
            this.consoleLines.splice(0, this.consoleLines.length - 1000);
          }
          this.recomputeDerivedView();
          this.notify();
        },
        onRunComplete: (summary) => {
          if (gen !== this.loadGeneration) return;
          if (this.detail) {
            this.detail = { ...this.detail, summary, is_live: false };
          }
          this.mode = 'replay';
          this.behindLive = false;
          this.paused = true;
          this.eventIndex = this.events.length;
          this.playheadSec = this.durationSec;
          this.applyStateAtIndex(this.eventIndex, false);
          // Fetch finalized report, candidate files, annotated timestamps, and updated memory
          void this.refreshCompletedLiveDetails(runId, gen);
          this.notify();
        },
      }
    );
  }

  private async refreshCompletedLiveDetails(runId: string, gen: number): Promise<void> {
    try {
      const [detail, llmRes] = await Promise.all([
        this.api.getRunDetail(runId),
        this.api.getLlmCalls(runId).catch(() => ({ calls: [] })),
      ]);
      if (gen !== this.loadGeneration) return;
      this.detail = detail;
      this.events = detail.events ?? this.events;
      if (llmRes.calls.length > 0) this.llmCalls = llmRes.calls;
      this.consoleLines = detail.console_lines ?? this.consoleLines;

      const availableAttempts = (detail.attempts ?? []).filter((a) => a.log_available);
      if (availableAttempts.length > 0) {
        const logs = await Promise.all(
          availableAttempts.map((a) => this.api.getWorkerLog(runId, a.attempt_id).catch(() => null))
        );
        if (gen !== this.loadGeneration) return;
        for (const wl of logs) {
          if (wl) this.workerLogs.set(wl.attempt.attempt_id, { attempt: wl.attempt, steps: wl.steps });
        }
      }

      if (detail.summary.memory_journal) {
        this.memoryJournalRef = detail.summary.memory_journal;
      }
      this.memory = await this.api.getMemory({ journal: this.memoryJournalRef }).catch(() => this.memory);
      if (gen !== this.loadGeneration) return;
      this.computeDuration();
      this.eventIndex = this.events.length;
      this.playheadSec = this.durationSec;
      this.applyStateAtIndex(this.eventIndex, true);
      this.notify();
    } catch {
      // ignore transient error
    }
  }

  async loadMemoryJournal(journalRef: string | null, replayUntil: number | null = null): Promise<void> {
    this.memoryJournalRef = journalRef;
    this.memoryReplayUntil = replayUntil;
    this.memory = await this.api.getMemory({ journal: journalRef, replayUntil });
    this.notify();
  }

  getMemorySelection(): { journal: string | null; replayUntil: number | null } {
    return { journal: this.memoryJournalRef, replayUntil: this.memoryReplayUntil };
  }

  async fetchLlmPrompt(seq: number): Promise<LlmCallRecord | null> {
    if (!this.detail) return null;
    const existing = this.llmCalls.find((c) => c.seq === seq);
    if (existing?.messages) return existing;
    const full = await this.api.getLlmCallDetail(this.detail.summary.id, seq);
    const idx = this.llmCalls.findIndex((c) => c.seq === seq);
    if (idx >= 0) {
      this.llmCalls[idx] = full;
    } else {
      this.llmCalls.push(full);
    }
    this.recomputeDerivedView();
    this.notify();
    return full;
  }

  jumpToLive(): void {
    if (!this.active || !this.detail) return;
    this.behindLive = false;
    this.paused = false;
    this.eventIndex = this.events.length;
    this.playheadSec = this.durationSec;
    this.applyStateAtIndex(this.eventIndex, true);
    this.notify();
  }

  seekToSeconds(sec: number): void {
    if (!this.active || !this.detail) return;
    const clamped = Math.max(0, Math.min(this.durationSec, sec));
    this.playheadSec = clamped;
    if (this.mode === 'live') {
      this.behindLive = clamped < this.durationSec - 0.05;
    }
    let idx = 0;
    while (idx < this.events.length && this.events[idx].seconds <= clamped + 0.0001) {
      idx += 1;
    }
    this.eventIndex = idx;
    this.applyStateAtIndex(idx, true);
    this.notify();
  }

  stepEvent(delta: 1 | -1): void {
    if (!this.active || !this.detail || this.events.length === 0) return;
    const nextIdx = Math.max(0, Math.min(this.events.length, this.eventIndex + delta));
    this.eventIndex = nextIdx;
    this.playheadSec = nextIdx === 0 ? 0 : this.events[nextIdx - 1].seconds;
    if (this.mode === 'live') {
      this.behindLive = nextIdx < this.events.length;
    }
    this.applyStateAtIndex(nextIdx, true);
    this.notify();
  }

  tick(dtSec: number): void {
    if (!this.active || !this.detail || this.paused) return;
    if (this.mode === 'live' && !this.behindLive) {
      return;
    }
    if (this.events.length === 0) return;

    const prevIdx = this.eventIndex;
    const nextSec = Math.min(this.durationSec, this.playheadSec + dtSec * this.getSpeed());
    this.playheadSec = nextSec;

    let idx = prevIdx;
    while (idx < this.events.length && this.events[idx].seconds <= nextSec + 0.0001) {
      idx += 1;
    }

    if (idx !== prevIdx) {
      this.eventIndex = idx;
      this.applyStateAtIndex(idx, false);
      this.notify();
    } else if (nextSec >= this.durationSec && !this.paused) {
      if (this.mode === 'live') {
        this.behindLive = false;
      } else {
        this.paused = true;
      }
      this.notify();
    }
  }

  private recomputeDerivedView(): void {
    this.applyStateAtIndex(this.eventIndex, false, true);
  }

  private applyStateAtIndex(limitIdx: number, snapImmediate: boolean, viewOnly = false): void {
    if (!this.detail) return;

    const tasksMap = new Map<string, DerivedTaskState>();
    for (const t of this.detail.tasks ?? []) {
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
    for (const p of this.activeRoster) {
      drafts.set(p.id, {
        status: 'idle',
        goalLabel: 'Ready',
        statusLine: 'Ready in the studio',
        bubble: { kind: 'none' },
        partnerId: null,
        targetSpot: 'lounge',
      });
    }

    const crtByDeskId: Record<string, CrtState> = {};
    for (const p of this.activeRoster) {
      if (p.deskId) crtByDeskId[p.deskId] = 'off';
    }
    let kanban: KanbanState = 'empty';
    let gpuRack: GpuRackState = 'idle';
    let confettiActive = false;

    const feed: DerivedFeedItem[] = [];
    const finalReviews: DerivedRunView['finalReviews'] = [];
    let checkResult: DerivedRunView['checkResult'] = null;
    let acceptanceCriteria = [...(this.detail.acceptance_criteria ?? [])];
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
        const status: BackendDuckStatus =
          rawState === 'planning' ||
          rawState === 'coding' ||
          rawState === 'reviewing' ||
          rawState === 'talking' ||
          rawState === 'reflecting' ||
          rawState === 'waiting_on_dep'
            ? rawState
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
        if (status !== 'talking') {
          d.partnerId = null;
        }
        d.targetSpot = defaultSpotForStatus(status, d.partnerId);
        d.bubble = defaultBubbleForStatus(status, tid);
        d.statusLine = statusTextByAgent[aid] || defaultStatusLine(status, tid);

        const deskId = this.deskById.get(aid);
        if (deskId) {
          crtByDeskId[deskId] =
            status === 'coding' ? 'coding' :
            status === 'reviewing' || status === 'planning' || status === 'reflecting' ? 'thinking' :
            'off';
        }
      }
    };

    const maxIdx = Math.max(0, Math.min(this.events.length, limitIdx));
    for (let i = 0; i < maxIdx; i++) {
      const ev = this.events[i];
      const data = (ev.data ?? {}) as Record<string, unknown>;
      if (typeof ev.round === 'number') round = ev.round;

      switch (ev.type) {
        case 'phase_changed': {
          phase = String(data.phase ?? phase);
          if (phase === 'plan' || phase === 'review' || phase === 'conflict' || phase === 'escalate') {
            gpuRack = 'inkling_review';
          } else {
            gpuRack = 'workers_active';
          }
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
              .map((t) => `${t.id} → ${this.shortNameById.get(t.owner ?? '') ?? t.owner ?? 'unassigned'}`)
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
            const deskId = this.deskById.get(aid);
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
          const authorName = this.shortNameById.get(author) ?? author;
          const toName = to === 'team' ? 'team' : (this.shortNameById.get(to) ?? to);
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
          const aName = this.shortNameById.get(author) ?? author;
          const tName = this.shortNameById.get(to) ?? to;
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
            const deskId = this.deskById.get(reviewer);
            if (deskId) crtByDeskId[deskId] = approved ? 'tests_pass' : 'tests_fail';
            if (drafts.has(reviewer)) {
              recordDraftLog(reviewer, ev.seconds, `${approved ? 'Approved' : 'Flagged'} ${tid}`);
            }
          }
          const rName = reviewer ? (this.shortNameById.get(reviewer) ?? reviewer) : 'Peer';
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
          const returncode = typeof data.returncode === 'number' ? data.returncode : (passed ? 0 : 1);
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
                const deskId = t.owner ? this.deskById.get(t.owner) : undefined;
                if (deskId) crtByDeskId[deskId] = 'tests_fail';
              }
            }
          }
          const revName = ev.agent_id ? (this.shortNameById.get(ev.agent_id) ?? ev.agent_id) : 'Reviewer';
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
            const deskId = this.deskById.get(ev.agent_id);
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
    if (this.events.length === 0 && this.detail.report) {
      const ok = Boolean(this.detail.summary.success);
      phase = 'finished';
      kanban = ok ? 'approved' : 'rework_alert';
      confettiActive = ok;
      gpuRack = ok ? 'inkling_review' : 'error';
      if (this.detail.report.last_check && typeof this.detail.report.last_check === 'object') {
        const lc = this.detail.report.last_check as Record<string, unknown>;
        checkResult = {
          command: typeof lc.command === 'string' ? lc.command : null,
          returncode: Number(lc.returncode ?? 0),
          passed: Number(lc.returncode ?? 0) === 0,
          output: String(lc.output ?? ''),
        };
      }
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

    // Populate checkResult from report when at the end of the run (contains command & full output)
    if (maxIdx >= this.events.length && this.detail.report?.last_check && typeof this.detail.report.last_check === 'object') {
      const lc = this.detail.report.last_check as Record<string, unknown>;
      checkResult = {
        command: typeof lc.command === 'string' ? lc.command : null,
        returncode: Number(lc.returncode ?? 0),
        passed: Number(lc.returncode ?? 0) === 0,
        output: String(lc.output ?? ''),
      };
    }

    // Surface crashed/stopped/interrupted outcomes clearly when reaching the end
    const summaryStatus = this.detail.summary.status;
    if (
      maxIdx >= this.events.length &&
      (summaryStatus === 'crashed' || summaryStatus === 'stopped' || summaryStatus === 'interrupted')
    ) {
      kanban = 'rework_alert';
      if (summaryStatus === 'crashed') {
        gpuRack = 'error';
      }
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
            : (this.detail.summary.error || `Run ${summaryStatus}`);
        d.bubble = isFailed ? { kind: 'fail', text: 'Fail' } : { kind: 'none' };
        d.partnerId = null;
        d.targetSpot = isFailed ? 'desk' : 'lounge';
        statusTextByAgent[aid] = d.statusLine;
        const deskId = this.deskById.get(aid);
        if (deskId) {
          crtByDeskId[deskId] = isFailed ? 'tests_fail' : 'off';
        }
      }
      const errSec = Math.max(this.durationSec, this.events[this.events.length - 1]?.seconds ?? 0);
      if (summaryStatus === 'crashed') {
        feed.push({
          id: 'run-crash',
          seconds: errSec,
          kind: 'console',
          agentId: null,
          title: 'Run crashed',
          text:
            this.detail.summary.error ||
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
            this.detail.summary.error ||
            (summaryStatus === 'stopped'
              ? 'Live run was terminated from the UI.'
              : 'Run exited before finishing.'),
          tone: 'warn',
        });
      }
    }

    this.currentPhase = phase;
    this.currentRound = round;

    if (!viewOnly) {
      this.sim.setBackendProps({
        kanban,
        gpuRack,
        confettiActive,
        crtByDeskId,
      });

      if (snapImmediate) {
        this.sim.clearAllActivityLogs();
        this.lastReplayLogKey.clear();
        for (const aid of drafts.keys()) {
          const entries = (logsByAgent.get(aid) ?? []).slice(-5);
          this.sim.setBackendActivityLog(aid, entries);
          for (const item of entries) {
            this.lastReplayLogKey.add(`${aid}|${item.seconds}|${item.text}`);
          }
        }
      }

      for (const [aid, d] of drafts) {
        let logEntry: string | undefined;
        if (!snapImmediate && d.lastLog) {
          const logKey = `${aid}|${d.lastLogSec ?? ''}|${d.lastLog}`;
          if (!this.lastReplayLogKey.has(logKey)) {
            this.lastReplayLogKey.add(logKey);
            logEntry = d.lastLog;
          }
        }
        this.sim.applyBackendDuckState(
          aid,
          {
            status: d.status,
            goalLabel: d.goalLabel,
            statusLine: d.statusLine,
            bubble: d.bubble,
            partnerId: d.partnerId,
            targetSpot: d.targetSpot,
            logEntry,
          },
          snapImmediate,
          d.lastLogSec
        );
      }
    }

    const cutoffSec =
      this.brainSyncToTimeline && this.mode === 'replay' ? this.playheadSec + 0.001 : Number.POSITIVE_INFINITY;

    const markers: TimelineMarker[] = [];
    for (const ev of this.events) {
      if (ev.type === 'plan_created') {
        markers.push({ seconds: ev.seconds, kind: 'plan', label: 'Plan created' });
      } else if (ev.type === 'message_sent' || ev.type === 'peer_debate_turn') {
        markers.push({ seconds: ev.seconds, kind: 'chat', label: ev.type === 'peer_debate_turn' ? 'Peer debate' : 'Office chat' });
      } else if (ev.type === 'peer_reviewed' || ev.type === 'final_reviewed') {
        markers.push({ seconds: ev.seconds, kind: 'review', label: ev.type === 'final_reviewed' ? 'Final review' : 'Peer review' });
      } else if (ev.type === 'check_finished') {
        const passed = Boolean((ev.data as Record<string, unknown> | undefined)?.passed);
        markers.push({ seconds: ev.seconds, kind: passed ? 'check' : 'fail', label: passed ? 'Checks passed' : 'Checks failed' });
      } else if (ev.type === 'task_failed' || ev.type === 'conflict_failed') {
        markers.push({ seconds: ev.seconds, kind: 'fail', label: ev.type });
      } else if (ev.type === 'run_finished') {
        markers.push({ seconds: ev.seconds, kind: 'finish', label: 'Run finished' });
      }
    }

    const brainEntries = this.buildBrainEntries(cutoffSec);
    const { usage: effectiveUsage, agentTokenTotals } = this.computeEffectiveUsage(
      brainEntries,
      maxIdx
    );

    this.currentView = {
      summary: this.detail.summary,
      report: this.detail.report,
      brief: this.detail.summary.brief,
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
      candidateFiles: this.detail.candidate_files ?? [],
      consoleLines: this.consoleLines,
    };
  }

  private computeEffectiveUsage(
    brainEntries: BrainEntry[],
    maxIdx: number
  ): { usage: UsageSummary | null; agentTokenTotals: Record<string, number> } {
    const emptyUsage = (): UsageSummary => ({
      total: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      by_phase: {},
      by_agent: {},
    });
    const addTo = (dst: TokenUsage, src: TokenUsage) => {
      dst.prompt_tokens += src.prompt_tokens || 0;
      dst.completion_tokens += src.completion_tokens || 0;
      dst.total_tokens += src.total_tokens || 0;
    };

    const sumEntries = (entries: BrainEntry[]): UsageSummary => {
      const out = emptyUsage();
      for (const e of entries) {
        if (!e.usage) continue;
        addTo(out.total, e.usage);
        const phase = e.kind === 'worker_turn' ? 'work' : e.phase || 'llm';
        if (!out.by_phase[phase]) out.by_phase[phase] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
        addTo(out.by_phase[phase], e.usage);
        if (e.agentId) {
          if (!out.by_agent[e.agentId]) out.by_agent[e.agentId] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
          addTo(out.by_agent[e.agentId], e.usage);
        }
      }
      return out;
    };

    const isMidReplay =
      this.brainSyncToTimeline &&
      this.mode === 'replay' &&
      this.events.length > 0 &&
      maxIdx < this.events.length;

    let resolved: UsageSummary | null = null;
    if (isMidReplay) {
      if (maxIdx === 0) {
        resolved = emptyUsage();
      } else {
        resolved = sumEntries(brainEntries);
      }
    } else {
      const summaryUsage = this.detail?.summary.usage ?? null;
      if (summaryUsage) {
        resolved = summaryUsage;
      } else if (brainEntries.length > 0) {
        resolved = sumEntries(brainEntries);
      }
    }

    const agentTokenTotals: Record<string, number> = {};
    if (resolved?.by_agent) {
      for (const [aid, u] of Object.entries(resolved.by_agent)) {
        agentTokenTotals[aid] = u?.total_tokens ?? 0;
      }
    }
    if (!isMidReplay) {
      for (const e of brainEntries) {
        if (e.agentId && e.usage && agentTokenTotals[e.agentId] === undefined) {
          const existing = sumEntries(brainEntries.filter((x) => x.agentId === e.agentId));
          agentTokenTotals[e.agentId] = existing.total.total_tokens;
        }
      }
    }
    return { usage: resolved, agentTokenTotals };
  }

  private buildBrainEntries(cutoffSec: number): BrainEntry[] {
    const entries: BrainEntry[] = [];

    for (const call of this.llmCalls) {
      if (call.seconds > cutoffSec) continue;
      entries.push({
        kind: 'llm_call',
        id: `llm-${call.seq}`,
        seconds: call.seconds,
        agentId: call.agent_id ?? null,
        taskId: call.task_id ?? null,
        seq: call.seq,
        phase: call.phase,
        model: call.model,
        schema: call.schema,
        fallback: call.fallback,
        reasoning: call.reasoning ?? '',
        content: call.content ?? '',
        parsed: call.parsed,
        finishReason: call.finish_reason,
        usage: call.usage,
        error: call.error,
        hasMessages: Boolean(call.has_messages || (call.messages && call.messages.length > 0)),
      });
    }

    for (const { attempt, steps } of this.workerLogs.values()) {
      const agentId = attempt.agent_id ?? 'worker';
      const taskId = attempt.task_id ?? null;
      const toolResultsById = new Map<string, WorkerStep>();
      const toolArgsById = new Map<string, unknown>();

      for (const s of steps) {
        if (s.type === 'tool_start' && s.toolCallId) {
          toolArgsById.set(s.toolCallId, s.args);
        } else if (s.type === 'tool_end' && s.toolCallId) {
          toolResultsById.set(s.toolCallId, s);
        }
      }

      const pendingNotices: string[] = [];
      for (const s of steps) {
        const sec = typeof s.seconds === 'number' ? s.seconds : (attempt.started_seconds ?? 0);
        if (s.type === 'loop_redirect') {
          pendingNotices.push(`Loop steering triggered at turn ${s.turn ?? '?'}`);
          continue;
        }
        if (s.type === 'loop_handoff') {
          pendingNotices.push(`Loop handoff: ${s.reason ?? 'aborted'}`);
          continue;
        }
        if (s.type !== 'assistant_turn') continue;
        if (sec > cutoffSec) continue;

        const toolCalls = (s.tool_calls ?? []).map((tc, idx) => {
          const tcId = tc.id ?? `${attempt.attempt_id}-${s.index}-${idx}`;
          const endStep = tc.id ? toolResultsById.get(tc.id) : undefined;
          const args = tc.arguments ?? (tc.id ? toolArgsById.get(tc.id) : undefined);
          return {
            id: tcId,
            name: tc.name ?? endStep?.toolName ?? 'tool',
            args,
            resultText: endStep?.resultText,
            isError: endStep?.isError,
            durationMs: endStep?.durationMs,
            truncated: endStep?.truncated,
          };
        });

        entries.push({
          kind: 'worker_turn',
          id: `worker-${attempt.attempt_id}-${s.index}`,
          seconds: sec,
          agentId,
          taskId,
          attemptId: attempt.attempt_id,
          turn: s.turn ?? 0,
          stopReason: s.stop_reason ?? '',
          thinking: s.thinking ?? '',
          text: s.text ?? '',
          toolCalls,
          loopNotice: pendingNotices.length > 0 ? pendingNotices.splice(0).join('; ') : undefined,
          usage: s.usage,
          error: s.error,
        });
      }
    }

    entries.sort((a, b) => a.seconds - b.seconds || a.id.localeCompare(b.id));
    return entries;
  }
}
