import { RunEventStream, type StudioApiClient } from '../api/studioClient';
import { mergeRosterFromBackend } from '../data/roster';
import type {
  DerivedRunView,
  HouseEvent,
  LlmCallRecord,
  MemoryResponse,
  RunDetail,
  RunPlaybackState,
  StreamConnectionState,
  TimelineMarker,
  WorkerStep,
} from '../types/backend';
import type { ColleagueProfile } from '../types/studio';
import type { AttemptLogCache } from './brainTraceBuilder';
import { computeTimelineMarkers, reduceRunState, shortSnippet } from './runEventReducer';
import type { SandboxSimulation } from './sandboxSim';

const RUN_SPEED_STEPS = [1, 2, 5, 10, 0.5] as const;

export class RunDirector {
  private readonly api: StudioApiClient;
  private readonly sim: SandboxSimulation;
  private readonly stream = new RunEventStream();
  private readonly listeners = new Set<() => void>();
  private readonly consoleListeners = new Set<() => void>();

  private active = false;
  private detail: RunDetail | null = null;
  private events: HouseEvent[] = [];
  private cachedMarkers: TimelineMarker[] = [];
  private markersDirty = true;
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
  private readonly lastReplayLogKey = new Set<string>();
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

  subscribeConsole(listener: () => void): () => void {
    this.consoleListeners.add(listener);
    return () => this.consoleListeners.delete(listener);
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  private notifyConsole(): void {
    if (this.consoleListeners.size > 0) {
      for (const fn of this.consoleListeners) {
        fn();
      }
      return;
    }
    this.notify();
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
    this.cachedMarkers = [];
    this.markersDirty = true;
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
    this.markersDirty = true;
    this.llmCalls = llmRes.calls ?? [];
    this.consoleLines = detail.console_lines ?? [];
    this.workerLogs.clear();

    if (detail.roster && detail.roster.length > 0) {
      this.setRosterProfiles(mergeRosterFromBackend(detail.roster));
    }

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
      this.eventIndex = 0;
      this.playheadSec =
        this.events.length === 0
          ? this.durationSec
          : Math.max(0, (this.events[0]?.seconds ?? 0) - 0.05);
      this.applyStateAtIndex(0, true);
    }
    this.notify();
  }

  private getMarkers(): TimelineMarker[] {
    if (this.markersDirty) {
      this.cachedMarkers = computeTimelineMarkers(this.events);
      this.markersDirty = false;
    }
    return this.cachedMarkers;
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
          this.markersDirty = true;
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
          this.applyLiveWorkerDuckHint(entry, step);
          this.recomputeDerivedView();
          this.notify();
        },
        onConsoleLine: ({ line }) => {
          if (gen !== this.loadGeneration) return;
          this.consoleLines.push(line);
          if (this.consoleLines.length > 1000) {
            this.consoleLines.splice(0, this.consoleLines.length - 1000);
          }
          if (!this.currentView) {
            this.recomputeDerivedView();
          }
          this.notifyConsole();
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
          void this.refreshCompletedLiveDetails(runId, gen);
          this.notify();
        },
      }
    );
  }

  private applyLiveWorkerDuckHint(entry: AttemptLogCache, step: WorkerStep): void {
    if (this.behindLive || this.paused || !entry.attempt.agent_id) return;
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

  private async refreshCompletedLiveDetails(runId: string, gen: number): Promise<void> {
    try {
      const [detail, llmRes] = await Promise.all([
        this.api.getRunDetail(runId),
        this.api.getLlmCalls(runId).catch(() => ({ calls: [] })),
      ]);
      if (gen !== this.loadGeneration) return;
      this.detail = detail;
      this.events = detail.events ?? this.events;
      this.markersDirty = true;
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
    if (this.mode === 'live' && !this.behindLive) return;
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
    const reduced = reduceRunState({
      detail: this.detail,
      events: this.events,
      llmCalls: this.llmCalls,
      workerLogs: this.workerLogs,
      consoleLines: this.consoleLines,
      markers: this.getMarkers(),
      activeRoster: this.activeRoster,
      shortNameById: this.shortNameById,
      deskById: this.deskById,
      limitIdx,
      durationSec: this.durationSec,
      playheadSec: this.playheadSec,
      mode: this.mode,
      brainSyncToTimeline: this.brainSyncToTimeline,
    });
    this.currentPhase = reduced.phase;
    this.currentRound = reduced.round;
    this.currentView = reduced.view;

    if (!viewOnly) {
      this.sim.setBackendProps(reduced.propsPatch);
      if (snapImmediate) {
        this.sim.clearAllActivityLogs();
        this.lastReplayLogKey.clear();
        for (const aid of reduced.drafts.keys()) {
          const entries = (reduced.logsByAgent.get(aid) ?? []).slice(-5);
          this.sim.setBackendActivityLog(aid, entries);
          for (const item of entries) {
            this.lastReplayLogKey.add(`${aid}|${item.seconds}|${item.text}`);
          }
        }
      }

      for (const [aid, d] of reduced.drafts) {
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
  }
}
