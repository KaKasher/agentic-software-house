import type {
  BrainEntry,
  LlmCallRecord,
  RunAttempt,
  RunDetail,
  TokenUsage,
  UsageSummary,
  WorkerStep,
} from '../types/backend';

export interface AttemptLogCache {
  attempt: RunAttempt;
  steps: WorkerStep[];
}

const brainEntryOrder = new Intl.Collator(undefined, { numeric: true });

function emptyUsage(): UsageSummary {
  return {
    total: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    by_phase: {},
    by_agent: {},
  };
}

function addTokenUsage(dst: TokenUsage, src: TokenUsage): void {
  dst.prompt_tokens += src.prompt_tokens || 0;
  dst.completion_tokens += src.completion_tokens || 0;
  dst.total_tokens += src.total_tokens || 0;
}

function sumBrainUsage(entries: BrainEntry[]): UsageSummary {
  const out = emptyUsage();
  for (const e of entries) {
    if (!e.usage) continue;
    addTokenUsage(out.total, e.usage);
    const phase = e.kind === 'worker_turn' ? 'work' : e.phase || 'llm';
    if (!out.by_phase[phase]) {
      out.by_phase[phase] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    }
    addTokenUsage(out.by_phase[phase], e.usage);
    if (e.agentId) {
      if (!out.by_agent[e.agentId]) {
        out.by_agent[e.agentId] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      }
      addTokenUsage(out.by_agent[e.agentId], e.usage);
    }
  }
  return out;
}

export function buildBrainEntries(
  llmCalls: readonly LlmCallRecord[],
  workerLogs: ReadonlyMap<string, AttemptLogCache>,
  cutoffSec: number
): BrainEntry[] {
  const entries: BrainEntry[] = [];

  for (const call of llmCalls) {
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

  for (const { attempt, steps } of workerLogs.values()) {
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

      const outputTokens = s.usage?.completion_tokens ?? 0;
      const durationMs = s.durationMs ?? 0;
      const rate = s.generationTokensPerSecond ?? 0;
      const hasGenerationTiming = Number.isFinite(rate) && rate > 0;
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
        outputTokensPerSecond: hasGenerationTiming
          ? rate
          : outputTokens > 0 && Number.isFinite(durationMs) && durationMs > 0
            ? (outputTokens * 1000) / durationMs
            : undefined,
        hasGenerationTiming,
        error: s.error,
      });
    }
  }

  entries.sort((a, b) => a.seconds - b.seconds || brainEntryOrder.compare(a.id, b.id));
  return entries;
}

export function computeEffectiveUsage(
  brainEntries: BrainEntry[],
  detail: RunDetail | null,
  brainSyncToTimeline: boolean,
  mode: 'live' | 'replay',
  totalEvents: number,
  maxIdx: number
): { usage: UsageSummary | null; agentTokenTotals: Record<string, number> } {
  const isMidReplay =
    brainSyncToTimeline &&
    mode === 'replay' &&
    totalEvents > 0 &&
    maxIdx < totalEvents;

  let resolved: UsageSummary | null = null;
  if (isMidReplay) {
    resolved = maxIdx === 0 ? emptyUsage() : sumBrainUsage(brainEntries);
  } else {
    const summaryUsage = detail?.summary.usage ?? null;
    if (summaryUsage) {
      resolved = summaryUsage;
    } else if (brainEntries.length > 0) {
      resolved = sumBrainUsage(brainEntries);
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
        const existing = sumBrainUsage(brainEntries.filter((x) => x.agentId === e.agentId));
        agentTokenTotals[e.agentId] = existing.total.total_tokens;
      }
    }
  }
  return { usage: resolved, agentTokenTotals };
}
