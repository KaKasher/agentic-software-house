import type {
  AgentTraceResponse,
  ApiAgentProfile,
  ApiHealth,
  ApiRosterResponse,
  CandidateFileResponse,
  HouseEvent,
  LaunchRunPayload,
  LlmCallRecord,
  MemoryResponse,
  ProjectTemplate,
  RunDetail,
  RunSummary,
  ServerStatusResponse,
  StreamConnectionState,
  WorkerLogResponse,
  WorkerStep,
} from '../types/backend';

export class ApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const timeoutMs = init?.timeoutMs ?? 10000;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const errMsg =
        parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : response.statusText || `HTTP ${response.status}`;
      throw new ApiError(response.status, errMsg);
    }
    return parsed as T;
  } finally {
    window.clearTimeout(timer);
  }
}

export class StudioApiClient {
  async health(timeoutMs = 2500): Promise<ApiHealth> {
    return requestJson<ApiHealth>('/api/health', { timeoutMs });
  }

  async getRoster(): Promise<ApiRosterResponse> {
    return requestJson<ApiRosterResponse>('/api/roster');
  }

  async saveRoster(profiles: ApiAgentProfile[]): Promise<ApiRosterResponse> {
    return requestJson<ApiRosterResponse>('/api/roster', {
      method: 'PUT',
      body: JSON.stringify({ profiles }),
    });
  }

  async listProjects(): Promise<{ projects: ProjectTemplate[] }> {
    return requestJson<{ projects: ProjectTemplate[] }>('/api/projects');
  }

  async getServerStatus(piUrl?: string, plannerUrl?: string): Promise<ServerStatusResponse> {
    const params = new URLSearchParams();
    if (piUrl) params.set('pi_url', piUrl);
    if (plannerUrl) params.set('planner_url', plannerUrl);
    const qs = params.toString();
    return requestJson<ServerStatusResponse>(`/api/servers/status${qs ? `?${qs}` : ''}`, { timeoutMs: 4000 });
  }

  async listRuns(): Promise<{ runs: RunSummary[]; active_run_id: string | null }> {
    return requestJson<{ runs: RunSummary[]; active_run_id: string | null }>('/api/runs');
  }

  async getRunDetail(runId: string): Promise<RunDetail> {
    return requestJson<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`);
  }

  async getLlmCalls(
    runId: string,
    opts?: { agentId?: string; phase?: string; taskId?: string; sinceSeq?: number; includePrompts?: boolean }
  ): Promise<{ calls: LlmCallRecord[] }> {
    const params = new URLSearchParams();
    if (opts?.agentId) params.set('agent_id', opts.agentId);
    if (opts?.phase) params.set('phase', opts.phase);
    if (opts?.taskId) params.set('task_id', opts.taskId);
    if (opts?.sinceSeq) params.set('since_seq', String(opts.sinceSeq));
    if (opts?.includePrompts) params.set('include_prompts', '1');
    const qs = params.toString();
    return requestJson<{ calls: LlmCallRecord[] }>(
      `/api/runs/${encodeURIComponent(runId)}/llm-calls${qs ? `?${qs}` : ''}`
    );
  }

  async getLlmCallDetail(runId: string, seq: number): Promise<LlmCallRecord> {
    return requestJson<LlmCallRecord>(`/api/runs/${encodeURIComponent(runId)}/llm-calls/${seq}`);
  }

  async getWorkerLog(runId: string, attemptId: string): Promise<WorkerLogResponse> {
    return requestJson<WorkerLogResponse>(
      `/api/runs/${encodeURIComponent(runId)}/worker-logs/${encodeURIComponent(attemptId)}`
    );
  }

  async getAgentTrace(runId: string, agentId: string): Promise<AgentTraceResponse> {
    return requestJson<AgentTraceResponse>(
      `/api/runs/${encodeURIComponent(runId)}/agent-trace/${encodeURIComponent(agentId)}`
    );
  }

  async readCandidateFile(runId: string, relPath: string): Promise<CandidateFileResponse> {
    const params = new URLSearchParams({ path: relPath });
    return requestJson<CandidateFileResponse>(
      `/api/runs/${encodeURIComponent(runId)}/candidate/file?${params.toString()}`
    );
  }

  async getMemory(opts?: { journal?: string | null; replayUntil?: number | null; agentId?: string }): Promise<MemoryResponse> {
    const params = new URLSearchParams();
    if (opts?.journal) params.set('journal', opts.journal);
    if (opts?.replayUntil !== undefined && opts.replayUntil !== null) {
      params.set('replay_until', String(opts.replayUntil));
    }
    if (opts?.agentId) params.set('agent_id', opts.agentId);
    const qs = params.toString();
    return requestJson<MemoryResponse>(`/api/memory${qs ? `?${qs}` : ''}`);
  }

  async startRun(payload: LaunchRunPayload): Promise<{ run_id: string; pid: number; started_at: number }> {
    return requestJson<{ run_id: string; pid: number; started_at: number }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async stopRun(runId: string): Promise<{ run_id: string; stopped: boolean }> {
    return requestJson<{ run_id: string; stopped: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/stop`,
      { method: 'POST', body: '{}', timeoutMs: 25000 }
    );
  }
}

export interface RunStreamHandlers {
  onHouseEvent: (ev: HouseEvent) => void;
  onLlmCall: (call: LlmCallRecord) => void;
  onWorkerStep: (payload: { attempt_id: string; task_id: string | null; agent_id: string | null; step: WorkerStep }) => void;
  onConsoleLine: (payload: { index: number; line: string }) => void;
  onRunComplete: (summary: RunSummary) => void;
  onStateChange: (state: StreamConnectionState) => void;
}

export class RunEventStream {
  private source: EventSource | null = null;
  private closedExplicitly = false;

  connect(
    runId: string,
    cursors: { afterSeq?: number; afterLlm?: number; afterConsole?: number },
    handlers: RunStreamHandlers
  ): void {
    this.close();
    this.closedExplicitly = false;
    handlers.onStateChange('connecting');

    const params = new URLSearchParams();
    if (cursors.afterSeq) params.set('after_seq', String(cursors.afterSeq));
    if (cursors.afterLlm) params.set('after_llm', String(cursors.afterLlm));
    if (cursors.afterConsole) params.set('after_console', String(cursors.afterConsole));
    const qs = params.toString();
    const url = `/api/runs/${encodeURIComponent(runId)}/stream${qs ? `?${qs}` : ''}`;

    const es = new EventSource(url);
    this.source = es;

    es.onopen = () => {
      if (this.closedExplicitly || this.source !== es) return;
      handlers.onStateChange('open');
    };

    es.addEventListener('house_event', (msg) => {
      if (this.closedExplicitly) return;
      try {
        handlers.onHouseEvent(JSON.parse((msg as MessageEvent).data) as HouseEvent);
      } catch {
        // ignore malformed frame
      }
    });

    es.addEventListener('llm_call', (msg) => {
      if (this.closedExplicitly) return;
      try {
        handlers.onLlmCall(JSON.parse((msg as MessageEvent).data) as LlmCallRecord);
      } catch {
        // ignore
      }
    });

    es.addEventListener('worker_step', (msg) => {
      if (this.closedExplicitly) return;
      try {
        handlers.onWorkerStep(
          JSON.parse((msg as MessageEvent).data) as {
            attempt_id: string;
            task_id: string | null;
            agent_id: string | null;
            step: WorkerStep;
          }
        );
      } catch {
        // ignore
      }
    });

    es.addEventListener('console_line', (msg) => {
      if (this.closedExplicitly) return;
      try {
        handlers.onConsoleLine(JSON.parse((msg as MessageEvent).data) as { index: number; line: string });
      } catch {
        // ignore
      }
    });

    es.addEventListener('run_complete', (msg) => {
      if (this.closedExplicitly) return;
      this.closedExplicitly = true;
      try {
        handlers.onRunComplete(JSON.parse((msg as MessageEvent).data) as RunSummary);
      } catch {
        // ignore
      }
      es.close();
      this.source = null;
      handlers.onStateChange('closed');
    });

    es.onerror = () => {
      if (this.closedExplicitly || this.source !== es) return;
      if (es.readyState === EventSource.CLOSED) {
        this.source = null;
        handlers.onStateChange('error');
      } else {
        handlers.onStateChange('connecting');
      }
    };
  }

  close(): void {
    this.closedExplicitly = true;
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }
}
