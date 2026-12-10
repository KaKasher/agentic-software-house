import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execTool } from './lib/exec-tool.mjs';
import { LoopGuard } from './lib/loop-guard.mjs';
import { officeTools } from './lib/office-tools.mjs';
import {
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_WITH_EXEC,
  addUsage,
  buildPrompt,
  emit,
  readRequest,
  tokenCount,
} from './lib/request.mjs';
import { worktreeTools } from './lib/worktree-tools.mjs';

async function loadPi() {
  try {
    return await import('@earendil-works/pi-coding-agent');
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(
        'Pi dependency unavailable. Run npm ci --prefix harness/pi from the repository root.',
        { cause: error },
      );
    }
    throw error;
  }
}

async function runTask(request, status) {
  const pi = await loadPi();
  const cwd = await realpath(process.cwd());
  const agentDir = await mkdtemp(join(tmpdir(), 'house-pi-'));
  try {
    const runtime = await pi.ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    runtime.registerProvider('house-llama-cpp', {
      baseUrl: request.base_url,
      api: 'openai-completions',
      apiKey: 'local',
      models: [{
        id: request.model,
        name: request.model,
        contextWindow: request.context_window,
        maxTokens: request.max_tokens,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    });
    const model = runtime.getModel('house-llama-cpp', request.model);
    if (!model) throw new Error(`Pi could not configure model ${request.model}`);

    const settingsManager = pi.SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    // Pi's default loader discovers disk resources even when their loading is disabled.
    const extensions = { extensions: [], errors: [], runtime: pi.createExtensionRuntime() };
    const resourceLoader = {
      getExtensions: () => extensions,
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => request.system_prompt || (request.allow_exec ? SYSTEM_PROMPT_WITH_EXEC : SYSTEM_PROMPT),
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources() {},
      async reload() {},
    };

    if (request.session_dir) await mkdir(request.session_dir, { recursive: true });
    let sessionManager;
    let resumed = false;
    if (request.session_file && existsSync(request.session_file)) {
      sessionManager = pi.SessionManager.open(request.session_file, request.session_dir, cwd);
      resumed = sessionManager.buildSessionContext().messages.length > 0;
    } else if (request.session_dir) {
      sessionManager = pi.SessionManager.create(cwd, request.session_dir);
    } else {
      sessionManager = pi.SessionManager.inMemory();
    }

    const execDir = join(agentDir, 'tmp');
    const emptyGit = join(agentDir, 'empty-git');
    if (request.allow_exec) {
      await mkdir(execDir);
      await writeFile(emptyGit, '');
    }

    const customTools = [
      ...worktreeTools(cwd, pi),
      ...(request.allow_exec ? [execTool(cwd, execDir, request.exec_timeout_ms, emptyGit)] : []),
      ...(request.office_url && request.agent_id ? officeTools(request) : []),
    ];
    const { session } = await pi.createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader,
      modelRuntime: runtime,
      model,
      thinkingLevel: 'off',
      sessionManager,
      noTools: 'builtin',
      tools: customTools.map((tool) => tool.name),
      customTools,
    });

    let lastMessage;
    let generationTokensPerSecond;
    session.agent.onProviderStreamEvent = (chunk) => {
      const rate = chunk?.timings?.predicted_per_second;
      if (Number.isFinite(rate) && rate > 0) generationTokensPerSecond = rate;
    };
    let reachedTurnLimit = false;
    const guard = new LoopGuard();
    session.subscribe((event) => {
      if (reachedTurnLimit || status.handoff) return;
      if (event.type === 'turn_start') {
        generationTokensPerSecond = undefined;
        guard.onTurnStart();
        return;
      }
      if (event.type === 'tool_execution_start') {
        guard.onToolStart(event);
        emit(event);
        return;
      }
      if (event.type === 'tool_execution_end') {
        emit(event);
        guard.onToolEnd(event);
        return;
      }
      if (event.type === 'turn_end') {
        guard.onTurnEnd(status, request, session, emit);
        return;
      }
      if (event.type !== 'message_end' || event.message?.role !== 'assistant') return;

      lastMessage = event.message;
      status.turns += 1;
      status.stop_reason = lastMessage.stopReason;
      const { usage, stopReason, errorMessage, content, durationMs } = lastMessage;
      addUsage(status.usage, usage);
      const ctx = tokenCount(usage?.totalTokens ?? usage?.total_tokens);
      if (ctx > 0) status.context_tokens = ctx;
      emit({
        type: 'message_end',
        role: 'assistant',
        turn: status.turns,
        usage,
        duration_ms: durationMs,
        generation_tokens_per_second: generationTokensPerSecond,
        stop_reason: stopReason,
        error: errorMessage,
        content,
      });
      if (guard.checkMaxTurns(status, request, lastMessage, session)) {
        reachedTurnLimit = true;
      }
    });

    try {
      await session.prompt(buildPrompt(request, resumed));
      if (status.handoff) throw new Error(status.handoff);
      if (reachedTurnLimit) throw new Error(`Pi reached the ${request.max_turns}-turn limit`);
      if (lastMessage?.stopReason !== 'stop') {
        throw new Error(lastMessage?.errorMessage || `Pi ended with ${lastMessage?.stopReason ?? 'no assistant response'}`);
      }
    } finally {
      status.session_file = session.sessionFile && existsSync(session.sessionFile) ? session.sessionFile : null;
      session.dispose();
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

async function main() {
  const status = {
    task_id: null,
    turns: 0,
    context_tokens: 0,
    stop_reason: null,
    session_file: null,
    loop_redirects: 0,
    handoff: null,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
  try {
    const request = await readRequest();
    status.task_id = request.task_id;
    await runTask(request, status);
    emit({ type: 'result', success: true, ...status });
  } catch (error) {
    emit({
      type: 'result',
      success: false,
      ...status,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  }
}

await main();
