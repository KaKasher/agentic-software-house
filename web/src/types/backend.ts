import type { AgentRole } from './studio';

export interface ApiHealth {
  ok: boolean;
  active_run_id: string | null;
  runs_count: number;
}

export interface SystemMemory {
  used_bytes: number;
  total_bytes: number;
}

export interface SystemMetrics {
  cpu: { busy_ticks: number; total_ticks: number; logical_cores: number | null } | null;
  ram: SystemMemory | null;
  swap: SystemMemory | null;
  gpus: Array<{
    index: number;
    name: string;
    vram: SystemMemory | null;
    utilization_percent: number | null;
  }>;
  gpu_error: string | null;
}

export interface ApiAgentProfile {
  id: string;
  name: string;
  role: AgentRole;
  model: string;
  specialties: string[];
  persona_prompt: string[];
}

export interface ApiRosterResponse {
  path: string;
  profiles: ApiAgentProfile[];
}

export interface ProjectTemplate {
  id: string;
  path: string;
  title: string;
  brief: string;
  default_check: string | null;
  has_seed: boolean;
}

export interface ServerProbeResult {
  url: string;
  health_url?: string;
  healthy: boolean;
  port_in_use?: boolean;
  status?: number;
  error?: string;
}

export interface ServerStatusResponse {
  worker: ServerProbeResult;
  planner: ServerProbeResult;
  local_binaries: {
    worker_ready: boolean;
    planner_ready: boolean;
    can_manage_servers: boolean;
  };
  active_run_id: string | null;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface UsageSummary {
  total: TokenUsage;
  by_phase: Record<string, TokenUsage>;
  by_agent: Record<string, TokenUsage>;
}

export interface RunSummary {
  id: string;
  name: string;
  status: string;
  success: boolean | null;
  error?: string | null;
  backend: 'live' | 'pi' | 'scripted' | string;
  brief: string;
  rounds: number;
  seconds: number | null;
  event_count: number;
  has_events: boolean;
  has_llm_calls: boolean;
  has_worker_logs: boolean;
  has_report: boolean;
  has_memory: boolean;
  memory_journal: string | null;
  tasks_total: number;
  tasks_completed: number;
  usage: UsageSummary | null;
  personas: boolean | null;
  mtime: number;
  is_live_managed: boolean;
}

export interface RunTask {
  id: string;
  description: string;
  depends_on: string[];
  context_k: number;
  owner: string | null;
}

export interface RunAttempt {
  attempt_id: string;
  task_id: string | null;
  agent_id: string | null;
  round: number | null;
  started_seconds: number | null;
  ended_seconds: number | null;
  status: string;
  turns: number;
  usage: TokenUsage | null;
  error: string | null;
  handoff: string | null;
  step_count: number;
  log_available: boolean;
  stderr_tail: string;
}

export interface HouseEvent {
  seq: number;
  seconds: number;
  type: string;
  agent_id?: string;
  audience?: string[];
  task_id?: string;
  round?: number;
  data?: Record<string, unknown>;
}

export interface LlmChatMessage {
  role: string;
  content: string;
}

export interface LlmCallRecord {
  seq: number;
  seconds: number;
  phase: string;
  agent_id?: string;
  task_id?: string;
  round?: number;
  model: string;
  schema?: string;
  fallback?: string;
  reasoning?: string;
  content?: string;
  parsed?: unknown;
  finish_reason?: string;
  usage?: TokenUsage;
  error?: string;
  has_messages?: boolean;
  messages?: LlmChatMessage[];
}

export interface WorkerToolCallRef {
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface WorkerStep {
  index: number;
  seconds?: number;
  type: 'assistant_turn' | 'tool_start' | 'tool_end' | 'loop_redirect' | 'loop_handoff' | 'result' | string;
  turn?: number;
  stop_reason?: string;
  usage?: TokenUsage;
  error?: string;
  thinking?: string;
  text?: string;
  tool_calls?: WorkerToolCallRef[];
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  resultText?: string;
  isError?: boolean;
  durationMs?: number;
  generationTokensPerSecond?: number;
  truncated?: boolean;
  details?: Record<string, unknown>;
  reason?: string;
  success?: boolean;
  task_id?: string;
  turns?: number;
  context_tokens?: number;
  loop_redirects?: number;
  handoff?: string | null;
  raw?: unknown;
}

export interface WorkerLogResponse {
  attempt: RunAttempt;
  steps: WorkerStep[];
}

export interface CandidateFileEntry {
  path: string;
  size: number;
}

export interface CandidateFileResponse {
  path: string;
  size: number;
  truncated: boolean;
  content: string;
}

export interface RunDetail {
  summary: RunSummary;
  report: Record<string, unknown> | null;
  roster: ApiAgentProfile[];
  tasks: RunTask[];
  acceptance_criteria: string[];
  events: HouseEvent[];
  attempts: RunAttempt[];
  llm_calls_count: number;
  console_lines: string[];
  candidate_files: CandidateFileEntry[];
  is_live: boolean;
  managed: Record<string, unknown> | null;
}

export interface MemoryJournalInfo {
  id: string;
  name: string;
  path: string;
  size: number;
  mtime: number;
}

export interface MemoryRecollection {
  id: number;
  observer: string;
  coworker: string | null;
  project: string;
  run_id: string;
  event_ids: number[];
  kind: 'recollection' | 'pattern' | string;
  status: 'open' | 'resolved' | string;
  summary: string;
  technical_delta: number;
  comfort_delta: number;
}

export interface MemoryRelationship {
  coworker: string;
  technical_score: number;
  comfort_score: number;
  evidence_runs: string[];
  evidence_events: number[];
  patterns: MemoryRecollection[];
  recollections: MemoryRecollection[];
}

export interface MemoryAgentSnapshot {
  observed_count: number;
  unprocessed_count: number;
  relationships: MemoryRelationship[];
  recollections: MemoryRecollection[];
}

export interface MemoryResponse {
  path: string;
  name: string;
  exists: boolean;
  available_journals: MemoryJournalInfo[];
  max_record_id: number;
  replay_until: number | null;
  stats: {
    events: number;
    observers: number;
    relationships: number;
    recollections: number;
    open: number;
    resolved: number;
  };
  by_agent: Record<string, MemoryAgentSnapshot>;
}

export interface LaunchRunPayload {
  backend: 'live' | 'pi' | 'scripted';
  run_name?: string;
  brief?: string;
  seed?: string;
  check_command?: string;
  workers?: number;
  rounds?: number;
  rework?: boolean;
  manage_servers?: boolean;
  dspark?: boolean;
  personas?: boolean;
  office_chat?: boolean;
  peer_review?: boolean;
  peer_debate?: boolean;
  allow_exec?: boolean;
  resolve_conflicts?: boolean;
  escalate_with_planner?: boolean;
  resume_sessions?: boolean;
  use_memory?: boolean;
  memory_journal?: string;
  project_name?: string;
  memory_reflection?: boolean;
  pi_url?: string;
  pi_model?: string;
  pi_context?: number;
  pi_max_tokens?: number;
  pi_max_turns?: number | null;
  planner_url?: string;
  planner_model?: string;
  planner_context?: number;
  planner_max_tokens?: number;
}

export type StreamConnectionState = 'disconnected' | 'connecting' | 'open' | 'closed' | 'error';

export interface RunPlaybackState {
  mode: 'live' | 'replay';
  runId: string;
  connected: boolean;
  streamState: StreamConnectionState;
  isLive: boolean;
  behindLive: boolean;
  playheadSec: number;
  durationSec: number;
  eventIndex: number;
  totalEvents: number;
  phase: string;
  round: number;
  paused: boolean;
  speed: number;
  status: string;
  success: boolean | null;
  error?: string | null;
  isLiveManaged: boolean;
  brainSyncToTimeline: boolean;
}

export type TaskRuntimeStatus =
  | 'pending'
  | 'coding'
  | 'committed'
  | 'reviewing'
  | 'approved'
  | 'flagged'
  | 'failed'
  | 'conflict';

export interface DerivedTaskState {
  id: string;
  description: string;
  depends_on: string[];
  owner: string | null;
  status: TaskRuntimeStatus;
  commit: string | null;
  round: number | null;
  peerReview?: {
    reviewer_id: string | null;
    approved: boolean;
    comments: string[];
    thread: Array<{ author: string; text: string }>;
  };
  error?: string;
}

export interface DerivedFeedItem {
  id: string;
  seconds: number;
  kind: 'chat' | 'debate' | 'task' | 'phase' | 'review' | 'check' | 'conflict' | 'escalate' | 'console';
  agentId: string | null;
  toAgentId?: string | null;
  taskId?: string | null;
  round?: number | null;
  title: string;
  text: string;
  tone: 'info' | 'pass' | 'fail' | 'warn' | 'chat';
}

export interface TimelineMarker {
  seconds: number;
  kind: 'plan' | 'chat' | 'review' | 'check' | 'fail' | 'finish';
  label: string;
}

export type BrainEntry =
  | {
      kind: 'worker_turn';
      id: string;
      seconds: number;
      agentId: string;
      taskId: string | null;
      attemptId: string;
      turn: number;
      stopReason: string;
      thinking: string;
      text: string;
      toolCalls: Array<{
        id: string;
        name: string;
        args: unknown;
        resultText?: string;
        isError?: boolean;
        durationMs?: number;
        truncated?: boolean;
      }>;
      loopNotice?: string;
      usage?: TokenUsage;
      outputTokensPerSecond?: number;
      hasGenerationTiming?: boolean;
      error?: string;
    }
  | {
      kind: 'llm_call';
      id: string;
      seconds: number;
      agentId: string | null;
      taskId: string | null;
      seq: number;
      phase: string;
      model: string;
      schema?: string;
      fallback?: string;
      reasoning: string;
      content: string;
      parsed?: unknown;
      finishReason?: string;
      usage?: TokenUsage;
      error?: string;
      hasMessages: boolean;
    };

export interface DerivedRunView {
  summary: RunSummary;
  report: Record<string, unknown> | null;
  brief: string;
  acceptanceCriteria: string[];
  tasks: DerivedTaskState[];
  feed: DerivedFeedItem[];
  checkResult: {
    command?: string | null;
    returncode: number;
    passed: boolean;
    output: string;
  } | null;
  finalReviews: Array<{
    round: number | null;
    reviewerId: string | null;
    accepted: boolean;
    findings: Array<{ task_id: string; message: string }>;
  }>;
  usage: UsageSummary | null;
  agentTokenTotals: Record<string, number>;
  markers: TimelineMarker[];
  brainEntries: BrainEntry[];
  agentCurrentTask: Record<string, string | null>;
  agentStatusText: Record<string, string>;
  candidateFiles: CandidateFileEntry[];
  consoleLines: string[];
}
