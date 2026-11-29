import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_TURNS = 16;
const SYSTEM_PROMPT = [
  'You are a coding agent completing a task in the current Git worktree.',
  'Use ls to locate files and read to inspect the assigned source files.',
  'Use edit or write to implement the task, then verify your changes with read.',
  'Hand the task back to the orchestrator by replying with a brief plain-text summary.',
].join(' ');

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function normalizeBaseUrl(value) {
  const url = new URL(value);
  const path = url.pathname.replace(/\/+$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || (path && !path.endsWith('/v1'))) {
    throw new Error('base_url must be an HTTP(S) origin or an HTTP(S) URL ending in /v1');
  }
  return url.origin + (path || '/v1');
}

async function readRequest() {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const request = JSON.parse(input);
  for (const field of ['task_id', 'description', 'base_url', 'model']) {
    if (typeof request?.[field] !== 'string' || !request[field].trim()) {
      throw new Error(`${field} must be a nonempty string`);
    }
  }
  if (!Array.isArray(request.feedback) || request.feedback.some((item) => typeof item !== 'string')) {
    throw new Error('feedback must be an array of strings');
  }
  for (const field of ['context_window', 'max_tokens']) {
    if (!Number.isSafeInteger(request[field]) || request[field] <= 0) {
      throw new Error(`${field} must be a positive integer`);
    }
  }
  if (request.max_tokens >= request.context_window) {
    throw new Error('max_tokens must be smaller than context_window');
  }
  return { ...request, base_url: normalizeBaseUrl(request.base_url) };
}

async function loadPi() {
  try {
    return await import('@earendil-works/pi-coding-agent');
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('Pi dependency unavailable. Run npm ci --prefix harness/pi from the repository root.', { cause: error });
    }
    throw error;
  }
}

function worktreeTools(cwd, { createEditTool, createLsTool, createReadTool, createWriteTool }) {
  // Check path components individually. A missing suffix is valid for a new file,
  // while an existing symlink (including a dangling one) must never be followed.
  async function inspectPath(path) {
    const absolute = resolve(cwd, path);
    const fromRoot = relative(cwd, absolute);
    const parts = fromRoot ? fromRoot.split(sep) : [];
    if (isAbsolute(fromRoot) || parts[0] === '..' || parts.some((part) => part.toLowerCase() === '.git')) {
      throw new Error(`Path is outside the allowed worktree: ${path}`);
    }
    let current = cwd;
    let stats = await lstat(current);
    for (const part of parts) {
      current = join(current, part);
      try {
        stats = await lstat(current);
      } catch (error) {
        if (error.code === 'ENOENT') return { absolute };
        throw error;
      }
      if (!stats.isDirectory() && (!stats.isFile() || stats.nlink !== 1)) {
        throw new Error(`Path must use regular files and directories in the worktree: ${path}`);
      }
    }
    return { absolute, stats };
  }

  function scope(tool) {
    return {
      ...tool,
      async execute(id, args, ...rest) {
        const path = args.path ?? (tool.name === 'ls' ? '.' : undefined);
        if (typeof path !== 'string' || !path || path.includes('\0')) {
          throw new Error('A valid worktree path is required');
        }
        const { absolute, stats } = await inspectPath(path);
        if (tool.name !== 'ls' && tool.name !== 'write' && !stats?.isFile()) {
          throw new Error(`File not found in the worktree: ${path}`);
        }
        return tool.execute(id, { ...args, path: absolute }, ...rest);
      },
    };
  }

  // Recheck the SDK's resolved path at the filesystem boundary, including its
  // alternate read spellings. O_NOFOLLOW also covers replacement of a final component.
  async function checkedPath(path) {
    return (await inspectPath(path)).absolute;
  }
  const readOperations = {
    access: checkedPath,
    async readFile(path) {
      return readFile(await checkedPath(path), { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    },
  };
  async function writeText(path, content) {
    const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
    await writeFile(await checkedPath(path), content, { flag });
  }

  return [
    scope(createLsTool(cwd, { operations: {
      async exists(path) {
        return Boolean((await inspectPath(path)).stats);
      },
      async stat(path) {
        return (await inspectPath(path)).stats;
      },
      async readdir(path) {
        const entries = await readdir(await checkedPath(path), { withFileTypes: true });
        return entries
          .filter((entry) => entry.name.toLowerCase() !== '.git' && (entry.isDirectory() || entry.isFile()))
          .map((entry) => entry.name);
      },
    } })),
    scope(createReadTool(cwd, { operations: {
      ...readOperations,
      async *createReadStream(path, { signal }) {
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
        yield* createReadStream(await checkedPath(path), { flags, signal });
      },
    } })),
    scope(createEditTool(cwd, { operations: { ...readOperations, writeFile: writeText } })),
    scope(createWriteTool(cwd, { operations: {
      async mkdir(path) {
        await mkdir(await checkedPath(path), { recursive: true });
      },
      writeFile: writeText,
    } })),
  ];
}

async function runTask(request, status) {
  const pi = await loadPi();
  const cwd = await realpath(process.cwd());
  const agentDir = await mkdtemp(join(tmpdir(), 'house-pi-'));
  try {
    const runtime = await pi.ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false,
    });
    runtime.registerProvider('house-llama-cpp', {
      baseUrl: request.base_url,
      api: 'openai-completions',
      apiKey: 'local',
      models: [{
        id: request.model, name: request.model, contextWindow: request.context_window,
        maxTokens: request.max_tokens, reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    });
    const model = runtime.getModel('house-llama-cpp', request.model);
    if (!model) throw new Error(`Pi could not configure model ${request.model}`);

    const settingsManager = pi.SettingsManager.inMemory({
      compaction: { enabled: false }, retry: { enabled: false },
    });
    // Pi's default loader discovers disk resources even when their loading is disabled.
    const extensions = { extensions: [], errors: [], runtime: pi.createExtensionRuntime() };
    const resourceLoader = {
      getExtensions: () => extensions,
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => SYSTEM_PROMPT,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources() {},
      async reload() {},
    };
    const customTools = worktreeTools(cwd, pi);
    const { session } = await pi.createAgentSession({
      cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime, model,
      thinkingLevel: 'off', sessionManager: pi.SessionManager.inMemory(), noTools: 'builtin',
      tools: customTools.map((tool) => tool.name), customTools,
    });

    let lastMessage;
    let reachedTurnLimit = false;
    session.subscribe((event) => {
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') emit(event);
      if (reachedTurnLimit || event.type !== 'message_end' || event.message.role !== 'assistant') return;
      lastMessage = event.message;
      status.turns += 1;
      status.stop_reason = lastMessage.stopReason;
      const { usage, stopReason, errorMessage, content } = lastMessage;
      emit({ type: 'message_end', role: 'assistant', turn: status.turns,
        usage, stop_reason: stopReason, error: errorMessage, content });
      if (status.turns >= MAX_TURNS && (stopReason === 'toolUse' || content.some((part) => part.type === 'toolCall'))) {
        reachedTurnLimit = true;
        void session.abort();
      }
    });

    try {
      let prompt = `Task ${request.task_id}\n\n${request.description}`;
      if (request.feedback.length) {
        prompt += '\n\nFeedback from the previous attempt:\n' + request.feedback.map((item) => `- ${item}`).join('\n');
      }
      await session.prompt(prompt);
      if (reachedTurnLimit) throw new Error(`Pi reached the ${MAX_TURNS}-turn limit`);
      if (lastMessage?.stopReason !== 'stop') {
        throw new Error(lastMessage?.errorMessage || `Pi ended with ${lastMessage?.stopReason ?? 'no assistant response'}`);
      }
    } finally {
      session.dispose();
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

const status = { task_id: null, turns: 0, stop_reason: null };
try {
  const request = await readRequest();
  status.task_id = request.task_id;
  await runTask(request, status);
  emit({ type: 'result', success: true, ...status });
} catch (error) {
  emit({ type: 'result', success: false, ...status, error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
