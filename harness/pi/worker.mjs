import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SANDBOX_UNAVAILABLE_PREFIX, boundCommandOutput, execTool } from './lib/exec-tool.mjs';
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
  toolFailed,
  toolResultText,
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

async function verifyTask(commandTool, command, status) {
  let success = false;
  let output;
  try {
    const result = await commandTool.execute('task-check', { command });
    success = result.details.exit_code === 0 && !result.details.no_tests;
    output = toolResultText(result);
    if (result.details.exit_code === 127 || /^.*\bpython[\d.]*: No module named /m.test(output)) {
      status.handoff = `Worker environment cannot start the task check:\n${output.slice(0, 1000)}`;
    }
  } catch (error) {
    output = error instanceof Error ? error.message : String(error);
    if (output.includes(SANDBOX_UNAVAILABLE_PREFIX)) {
      status.handoff = output.slice(0, 1000);
    }
  }
  output = boundCommandOutput(output, 1500);
  if (!success) status.last_failed_command = { command: command.slice(0, 400), output };
  emit({ type: 'task_check', turn: status.turns, command, success, output });
  return success;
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
      compaction: {
        enabled: true,
        reserveTokens: Math.min(
          Math.floor(request.context_window / 2),
          request.max_tokens + Math.min(4096, Math.floor(request.context_window / 8)),
        ),
        keepRecentTokens: Math.max(1, Math.min(8192, Math.floor(request.context_window / 4))),
      },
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

    const packages = request.python_packages ? await realpath(request.python_packages) : undefined;
    const commandTool = request.allow_exec
      ? execTool(cwd, execDir, request.exec_timeout_ms, emptyGit, packages)
      : null;
    const setupTool = {
      name: 'setup_dependencies',
      label: 'Set up project dependencies',
      description: 'Prepare dependencies declared in requirements.lock, requirements.txt, or pyproject.toml and resume this task.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        return { content: [{ type: 'text', text: 'Dependency setup requested.' }], details: {} };
      },
    };
    const customTools = [
      ...worktreeTools(cwd, pi, Math.max(40, Math.min(400, Math.floor(request.context_window / 100))), request.owned_files),
      ...(commandTool ? [commandTool] : []),
      ...(commandTool && request.dependency_setup === true ? [setupTool] : []),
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
    let measurement;
    session.agent.onPayload = () => {
      measurement = { started_at: Date.now() / 1000, started: performance.now() };
    };
    session.agent.onProviderStreamEvent = (chunk) => {
      if (!measurement) return;
      const { delta, usage } = chunk?.choices?.[0] ?? {};
      if (chunk?.timings) measurement.timings = chunk.timings;
      if (chunk?.usage || usage) measurement.usage = chunk.usage ?? usage;
      const hasToken = delta && (delta.content || delta.reasoning_content || delta.reasoning
        || delta.tool_calls?.some(call => call.function?.arguments || call.function?.name
          || call.custom?.input || call.custom?.name) || delta.function_call?.arguments
        || delta.function_call?.name);
      if (hasToken && measurement.ttft_ms === undefined) {
        measurement.ttft_ms = performance.now() - measurement.started;
      }
    };
    let reachedTurnLimit = false;
    const guard = new LoopGuard();
    const commands = new Map();
    session.subscribe((event) => {
      if (reachedTurnLimit || status.handoff || status.review_ready) return;
      if (event.type === 'compaction_start') {
        emit({ type: event.type, turn: status.turns, reason: event.reason });
        return;
      }
      if (event.type === 'compaction_end') {
        addUsage(status.usage, event.result?.usage);
        const contextAfter = tokenCount(event.result?.estimatedTokensAfter);
        if (contextAfter > 0) status.context_tokens = contextAfter;
        emit({
          type: event.type,
          turn: status.turns,
          reason: event.reason,
          success: Boolean(event.result),
          will_retry: event.willRetry,
          tokens_before: event.result?.tokensBefore,
          context_tokens: contextAfter || undefined,
          usage: event.result?.usage,
          error: event.errorMessage,
        });
        return;
      }
      if (event.type === 'turn_start') {
        measurement = undefined;
        guard.onTurnStart();
        return;
      }
      if (event.type === 'tool_execution_start') {
        if (event.toolName === 'run_command') commands.set(event.toolCallId, event.args?.command);
        guard.onToolStart(event);
        emit(event);
        return;
      }
      if (event.type === 'tool_execution_end') {
        if (commands.has(event.toolCallId)) {
          const command = commands.get(event.toolCallId);
          commands.delete(event.toolCallId);
          if (toolFailed(event) && typeof command === 'string') {
            status.last_failed_command = {
              command: command.slice(0, 400),
              output: boundCommandOutput(toolResultText(event.result), 1500),
            };
          }
        }
        emit(event);
        if (event.toolName === setupTool.name && !event.isError) {
          status.setup_requested = true;
          void Promise.resolve(session.abort()).catch(() => {});
          return;
        }
        if (event.toolName === 'run_command' && event.isError) {
          const text = toolResultText(event.result);
          if (text.includes(SANDBOX_UNAVAILABLE_PREFIX)) {
            status.handoff = text.slice(0, 1000);
            void Promise.resolve(session.abort()).catch(() => {});
            return;
          }
        }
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
      let requestMetrics;
      if (measurement) {
        const { started, ...fields } = measurement;
        requestMetrics = { ...fields, duration_ms: performance.now() - started };
        measurement = undefined;
      }
      addUsage(status.usage, usage);
      const ctx = tokenCount(usage?.totalTokens ?? usage?.total_tokens);
      if (ctx > 0) status.context_tokens = ctx;
      emit({
        type: 'message_end',
        role: 'assistant',
        turn: status.turns,
        usage,
        duration_ms: durationMs,
        generation_tokens_per_second: requestMetrics?.timings?.predicted_per_second,
        request: requestMetrics,
        model: request.model,
        context_window: request.context_window,
        stop_reason: stopReason,
        error: errorMessage,
        content,
      });
      if (guard.checkMaxTurns(status, request, lastMessage, session)) {
        reachedTurnLimit = true;
      }
    });

    function checkWorkerFinished() {
      if (status.handoff) throw new Error(status.handoff);
      if (reachedTurnLimit) throw new Error(`Pi reached the ${request.max_turns}-turn limit`);
      if (lastMessage?.stopReason !== 'stop') {
        throw new Error(lastMessage?.errorMessage || `Pi ended with ${lastMessage?.stopReason ?? 'no assistant response'}`);
      }
    }

    try {
      await session.prompt(buildPrompt(request, resumed));
      if (status.setup_requested) return;
      if (status.review_ready) return;
      checkWorkerFinished();
      const checkCommand = request.check_command;
      if (commandTool && checkCommand && !(await verifyTask(commandTool, checkCommand, status))) {
        if (status.handoff) throw new Error(status.handoff);
        if (status.turns < request.max_turns) {
          await session.prompt(
            `The task check failed. Fix the issue in the current worktree and hand back the task.\n`
            + `Command: ${checkCommand}\n${status.last_failed_command.output}`,
          );
          if (status.setup_requested) return;
          checkWorkerFinished();
          if (await verifyTask(commandTool, checkCommand, status)) return;
          if (status.handoff) throw new Error(status.handoff);
        }
        status.handoff = `Task check failed: ${status.last_failed_command.command}`;
        throw new Error(status.handoff);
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
    setup_requested: false,
    last_failed_command: null,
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
