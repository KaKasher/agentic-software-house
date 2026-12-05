import { spawn, spawnSync } from 'node:child_process';
import { constants, createReadStream, existsSync, lstatSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const DEFAULT_MAX_TURNS = 128;
const DEFAULT_LOOP_REDIRECT_AFTER = 2;
const DEFAULT_LOOP_ABORT_AFTER = 4;
const DEFAULT_ERROR_REDIRECT_AFTER = 3;
const DEFAULT_ERROR_ABORT_AFTER = 6;
const DEFAULT_STALL_REDIRECT_AFTER = 8;
const DEFAULT_STALL_ABORT_AFTER = 14;
const DEFAULT_EXEC_TIMEOUT_MS = 20_000;
const EXEC_STREAM_MAX_BYTES = 16 * 1024;
const EXEC_OUTPUT_MAX_CHARS = 8_000;
const OFFICE_TIMEOUT_MS = 30_000;
const SYSTEM_PROMPT = [
  'You are a coding agent completing a task in your isolated Git worktree (the current directory).',
  'Use ls to check existing files; if the directory is empty, this is a greenfield project — create new files directly here with write.',
  'Use read to inspect files, edit or write to implement changes (use write if edit fails on ambiguous matches), and verify with read.',
  'Hand the task back to the orchestrator by replying with a brief plain-text summary.',
].join(' ');
const SYSTEM_PROMPT_WITH_EXEC = [
  'You are a coding agent completing a task in your isolated Git worktree (the current directory).',
  'Use ls to check existing files; if the directory is empty, this is a greenfield project — create new files directly here with write.',
  'Use read to inspect files, edit or write to implement changes (use write if edit fails on ambiguous matches),',
  'and verify with read or run_command (use python3 and stdlib unittest if pytest is unavailable).',
  'Hand the task back to the orchestrator by replying with a brief plain-text summary.',
].join(' ');

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function toolResultText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result?.content)) {
    return result.content
      .map((part) => (part?.type === 'text' ? part.text : canonicalJson(part)))
      .join('\n');
  }
  return canonicalJson(result);
}

function formatAction(name, canonicalArgs) {
  const action = `${name}(${canonicalArgs})`;
  return action.length > 160 ? `${action.slice(0, 157)}...` : action;
}

function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  const prompt = usage.input != null
    ? tokenCount(usage.input) + tokenCount(usage.cacheRead) + tokenCount(usage.cacheWrite)
    : tokenCount(usage.prompt_tokens);
  const completion = tokenCount(usage.output ?? usage.completion_tokens);
  const combined = tokenCount(usage.totalTokens ?? usage.total_tokens) || (prompt + completion);
  total.prompt_tokens += prompt;
  total.completion_tokens += completion;
  total.total_tokens += combined;
}

function buildPrompt(request, resumed) {
  let prompt;
  if (!resumed) {
    prompt = request.brief
      ? `Project brief:\n${request.brief}\n\nTask ${request.task_id}\n\n${request.description}`
      : `Task ${request.task_id}\n\n${request.description}`;
    if (request.feedback.length) {
      prompt += '\n\nFeedback from the previous attempt:\n' + request.feedback.map((item) => `- ${item}`).join('\n');
    }
  } else {
    prompt = `Continue task ${request.task_id} in the refreshed worktree. Re-read files before editing because prior edits or dependencies may have changed.`;
    if (request.feedback.length) {
      prompt += '\n\nFeedback to address:\n' + request.feedback.map((item) => `- ${item}`).join('\n');
    } else {
      prompt += '\n\nCheck the refreshed worktree and update your changes if needed.';
    }
  }
  if (request.office_url && request.agent_id) {
    const team = request.teammates.length ? ` (${request.teammates.join(', ')})` : '';
    prompt += `\n\nYou are ${request.agent_id}. Coordinate with teammates${team} using send_message and read_messages when needed.`;
  }
  return prompt;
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

function normalizeOfficeUrl(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (!['http:', 'https:'].includes(url.protocol) || !loopback
      || url.username || url.password || url.search || url.hash) {
    throw new Error('office_url must be a loopback HTTP(S) URL without credentials, query, or fragment');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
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
  for (const field of ['session_dir', 'session_file', 'system_prompt', 'agent_id', 'office_url', 'brief']) {
    if (request[field] != null && (typeof request[field] !== 'string' || !request[field].trim())) {
      throw new Error(`${field} must be a nonempty string`);
    }
  }
  if (!Array.isArray(request.feedback) || request.feedback.some((item) => typeof item !== 'string')) {
    throw new Error('feedback must be an array of strings');
  }
  if (request.teammates != null && (!Array.isArray(request.teammates)
      || request.teammates.some((item) => typeof item !== 'string' || !item.trim()))) {
    throw new Error('teammates must be an array of nonempty strings');
  }
  for (const field of ['context_window', 'max_tokens']) {
    if (!Number.isSafeInteger(request[field]) || request[field] <= 0) {
      throw new Error(`${field} must be a positive integer`);
    }
  }
  if (request.max_tokens >= request.context_window) {
    throw new Error('max_tokens must be smaller than context_window');
  }
  if (request.allow_exec != null && typeof request.allow_exec !== 'boolean') {
    throw new Error('allow_exec must be a boolean');
  }
  const allowExec = request.allow_exec ?? true;
  const maxTurns = request.max_turns ?? DEFAULT_MAX_TURNS;
  const loopRedirectAfter = request.loop_redirect_after ?? DEFAULT_LOOP_REDIRECT_AFTER;
  const loopAbortAfter = request.loop_abort_after ?? DEFAULT_LOOP_ABORT_AFTER;
  const errorRedirectAfter = request.error_redirect_after ?? DEFAULT_ERROR_REDIRECT_AFTER;
  const errorAbortAfter = request.error_abort_after ?? DEFAULT_ERROR_ABORT_AFTER;
  const stallRedirectAfter = request.stall_redirect_after ?? DEFAULT_STALL_REDIRECT_AFTER;
  const stallAbortAfter = request.stall_abort_after ?? DEFAULT_STALL_ABORT_AFTER;
  const execTimeoutMs = request.exec_timeout_ms ?? DEFAULT_EXEC_TIMEOUT_MS;
  for (const [field, value] of [
    ['max_turns', maxTurns],
    ['loop_redirect_after', loopRedirectAfter],
    ['loop_abort_after', loopAbortAfter],
    ['error_redirect_after', errorRedirectAfter],
    ['error_abort_after', errorAbortAfter],
    ['stall_redirect_after', stallRedirectAfter],
    ['stall_abort_after', stallAbortAfter],
    ['exec_timeout_ms', execTimeoutMs],
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${field} must be a positive integer`);
    }
  }
  if (loopAbortAfter <= loopRedirectAfter) {
    throw new Error('loop_abort_after must be greater than loop_redirect_after');
  }
  if (errorAbortAfter <= errorRedirectAfter) {
    throw new Error('error_abort_after must be greater than error_redirect_after');
  }
  if (stallAbortAfter <= stallRedirectAfter) {
    throw new Error('stall_abort_after must be greater than stall_redirect_after');
  }
  return {
    ...request,
    base_url: normalizeBaseUrl(request.base_url),
    agent_id: request.agent_id?.trim() ?? null,
    office_url: request.office_url != null ? normalizeOfficeUrl(request.office_url) : null,
    brief: request.brief?.trim() ?? null,
    teammates: request.teammates ? request.teammates.map((item) => item.trim()) : [],
    allow_exec: allowExec,
    exec_timeout_ms: execTimeoutMs,
    max_turns: maxTurns,
    loop_redirect_after: loopRedirectAfter,
    loop_abort_after: loopAbortAfter,
    error_redirect_after: errorRedirectAfter,
    error_abort_after: errorAbortAfter,
    stall_redirect_after: stallRedirectAfter,
    stall_abort_after: stallAbortAfter,
  };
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

function captureStream(stream, maxBytes) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  stream.on('data', (chunk) => {
    if (bytes >= maxBytes) {
      truncated = true;
      return;
    }
    const remaining = maxBytes - bytes;
    if (chunk.length > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      bytes = maxBytes;
      truncated = true;
    } else {
      chunks.push(chunk);
      bytes += chunk.length;
    }
  });
  return () => ({ text: Buffer.concat(chunks).toString('utf8'), truncated });
}

function killProcessGroup(child, isWin) {
  if (!child.pid) return;
  try {
    if (isWin) child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

function formatExecOutput(header, out, err) {
  const sections = [header];
  const stdout = out.text.trimEnd();
  const stderr = err.text.trimEnd();
  if (stdout) sections.push(stderr ? `stdout:\n${stdout}` : stdout);
  if (stderr) sections.push(`stderr:\n${stderr}`);
  const text = sections.join('\n');
  const marker = '\n...[truncated]';
  const limit = EXEC_OUTPUT_MAX_CHARS - marker.length;
  if (text.length > EXEC_OUTPUT_MAX_CHARS) {
    return text.slice(0, limit) + marker;
  }
  if (out.truncated || err.truncated) {
    return (text.length > limit ? text.slice(0, limit) : text) + marker;
  }
  return text;
}

function bwrapArgsFor(cwd, execDir, emptyGit, command) {
  const args = ['--die-with-parent', '--unshare-net'];
  for (const dir of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']) {
    if (existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--bind', execDir, '/tmp', '--bind', cwd, cwd);
  const gitPath = join(cwd, '.git');
  try {
    const st = lstatSync(gitPath);
    if (st.isDirectory()) args.push('--tmpfs', gitPath);
    else args.push('--ro-bind', emptyGit, gitPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  args.push('--chdir', cwd, '--', '/bin/sh', '-c', command);
  return args;
}

function execTool(cwd, execDir, timeoutMs, emptyGit) {
  const isWin = process.platform === 'win32';
  const useBwrap = !isWin && spawnSync('bwrap', bwrapArgsFor(cwd, execDir, emptyGit, 'true'), { stdio: 'ignore' }).status === 0;
  const shell = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  const env = useBwrap
    ? {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG || 'C.UTF-8',
        HOME: '/tmp',
        TMPDIR: '/tmp',
        TEMP: '/tmp',
        TMP: '/tmp',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1',
      }
    : {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1',
        TMPDIR: execDir,
        TEMP: execDir,
        TMP: execDir,
      };
  return {
    name: 'run_command',
    label: 'run_command',
    description: 'Run a non-interactive shell command in your isolated Git worktree to run code or tests.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          minLength: 1,
          description: 'Shell command to execute inside the worktree.',
        },
      },
      required: ['command'],
    },
    async execute(_id, args, signal) {
      const command = typeof args?.command === 'string' ? args.command : '';
      if (!command.trim()) throw new Error('command must be a nonempty string');
      if (signal?.aborted) throw new Error('Command aborted');
      const bin = useBwrap ? 'bwrap' : shell;
      const binArgs = useBwrap ? bwrapArgsFor(cwd, execDir, emptyGit, command) : (isWin ? ['/d', '/s', '/c', command] : ['-c', command]);
      return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(bin, binArgs, {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: !isWin,
        });
        const readStdout = captureStream(child.stdout, EXEC_STREAM_MAX_BYTES);
        const readStderr = captureStream(child.stderr, EXEC_STREAM_MAX_BYTES);
        let settled = false;
        let timedOut = false;
        let aborted = false;
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          aborted = true;
          killProcessGroup(child, isWin);
        };
        const timer = setTimeout(() => {
          timedOut = true;
          killProcessGroup(child, isWin);
        }, timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        child.on('error', (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(error);
        });
        child.on('close', (code, exitSignal) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (aborted && !timedOut) {
            rejectPromise(new Error('Command aborted'));
            return;
          }
          const header = timedOut
            ? `Command timed out after ${timeoutMs / 1000}s.`
            : code != null
              ? `Exit code: ${code}`
              : `Exit code: null (signal: ${exitSignal ?? 'unknown'})`;
          const text = formatExecOutput(header, readStdout(), readStderr());
          resolvePromise({
            content: [{ type: 'text', text }],
            details: { exit_code: timedOut ? null : code, timed_out: timedOut },
          });
        });
      });
    },
  };
}

function formatOfficeMessage(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return String(message);
  const author = message.author ?? message.from ?? 'unknown';
  const kind = message.kind ? ` (${message.kind})` : '';
  const text = message.text ?? message.content ?? message.body ?? canonicalJson(message);
  return `[${author}${kind}]: ${text}`;
}

async function officeRequest(url, options, signal) {
  const timeout = AbortSignal.timeout(OFFICE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(url, { ...options, signal: combined });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Office request failed (${response.status}): ${body.slice(0, 200) || response.statusText}`);
  }
  return body ? JSON.parse(body) : {};
}

function officeTools(request) {
  const recipients = request.teammates.length
    ? `Colleague ID (${request.teammates.join(', ')}) or 'team'.`
    : "Colleague ID or 'team'.";
  const messagesUrl = `${request.office_url}/messages`;
  const inboxUrl = `${messagesUrl}?agent=${encodeURIComponent(request.agent_id)}`;
  return [
    {
      name: 'send_message',
      label: 'send_message',
      description: `Send a message to a teammate or 'team'. ${recipients}`,
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', minLength: 1, description: recipients },
          kind: { type: 'string', enum: ['question', 'help', 'handoff', 'chat'], description: 'Message kind.' },
          text: { type: 'string', minLength: 1, description: 'Message content.' },
        },
        required: ['to', 'kind', 'text'],
      },
      async execute(_id, args, signal) {
        const to = args.to.trim();
        const text = args.text.trim();
        if (!to || !text) throw new Error('to and text must be nonempty strings');
        const data = await officeRequest(messagesUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            author: request.agent_id,
            to,
            kind: args.kind,
            text,
            task_id: request.task_id,
          }),
        }, signal);
        const parts = [`Sent ${args.kind} message to ${to}.`];
        if (data?.reply) parts.push(`Reply:\n${formatOfficeMessage(data.reply)}`);
        const unread = Array.isArray(data?.unread) ? data.unread : [];
        if (unread.length) parts.push(`Unread messages:\n${unread.map(formatOfficeMessage).join('\n')}`);
        return { content: [{ type: 'text', text: parts.join('\n\n') }], details: data };
      },
    },
    {
      name: 'read_messages',
      label: 'read_messages',
      description: 'Read unread messages addressed to you or the team.',
      parameters: { type: 'object', properties: {} },
      async execute(_id, _args, signal) {
        const data = await officeRequest(inboxUrl, { method: 'GET' }, signal);
        const messages = Array.isArray(data)
          ? data
          : Array.isArray(data?.messages)
            ? data.messages
            : Array.isArray(data?.unread)
              ? data.unread
              : [];
        const text = messages.length ? messages.map(formatOfficeMessage).join('\n') : 'No unread messages.';
        return { content: [{ type: 'text', text }], details: { count: messages.length, messages } };
      },
    },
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
      cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime, model,
      thinkingLevel: 'off', sessionManager, noTools: 'builtin',
      tools: customTools.map((tool) => tool.name), customTools,
    });

    let lastMessage;
    let reachedTurnLimit = false;
    const seenObservations = new Set();
    const pendingArgs = new Map();
    let noProgressTurns = 0;
    let consecutiveErrorTurns = 0;
    let turnsWithoutEdit = 0;
    let turnTools = 0;
    let turnProgress = false;
    let turnMutated = false;
    let turnSucceeded = false;
    let turnRepeated = null;
    let turnLastErrorTool = null;
    session.subscribe((event) => {
      if (reachedTurnLimit || status.handoff) return;
      if (event.type === 'turn_start') {
        turnTools = 0;
        turnProgress = false;
        turnMutated = false;
        turnSucceeded = false;
        turnRepeated = null;
        turnLastErrorTool = null;
        return;
      }
      if (event.type === 'tool_execution_start') {
        pendingArgs.set(event.toolCallId, event.args);
        emit(event);
        return;
      }
      if (event.type === 'tool_execution_end') {
        emit(event);
        turnTools += 1;
        const canonicalArgs = canonicalJson(pendingArgs.get(event.toolCallId));
        pendingArgs.delete(event.toolCallId);
        if (!event.isError) {
          turnSucceeded = true;
          if (event.toolName === 'edit' || event.toolName === 'write') turnMutated = true;
        } else {
          turnLastErrorTool = event.toolName;
        }
        if (!event.isError && (event.toolName === 'edit' || event.toolName === 'write')) {
          seenObservations.clear();
          turnProgress = true;
        } else {
          const key = JSON.stringify([event.toolName, canonicalArgs, Boolean(event.isError), toolResultText(event.result)]);
          if (!seenObservations.has(key)) {
            seenObservations.add(key);
            turnProgress = true;
          } else {
            turnRepeated = formatAction(event.toolName, canonicalArgs);
          }
        }
        return;
      }
      if (event.type === 'turn_end') {
        if (turnTools > 0) {
          noProgressTurns = turnProgress ? 0 : noProgressTurns + 1;
          consecutiveErrorTurns = turnSucceeded ? 0 : consecutiveErrorTurns + 1;
          turnsWithoutEdit = turnMutated ? 0 : turnsWithoutEdit + 1;
          if (noProgressTurns >= request.loop_abort_after) {
            status.handoff = `Repeated ${turnRepeated ?? 'identical tool calls'} for ${noProgressTurns} turns without progress`;
            emit({ type: 'loop_handoff', turn: status.turns, reason: status.handoff });
            void session.abort();
          } else if (consecutiveErrorTurns >= request.error_abort_after) {
            status.handoff = `Stuck: ${consecutiveErrorTurns} consecutive turns of failing tool calls (${turnLastErrorTool ?? 'tool'})`;
            emit({ type: 'loop_handoff', turn: status.turns, reason: status.handoff });
            void session.abort();
          } else if (turnsWithoutEdit >= request.stall_abort_after) {
            status.handoff = `Stuck: ${turnsWithoutEdit} consecutive turns without editing any files`;
            emit({ type: 'loop_handoff', turn: status.turns, reason: status.handoff });
            void session.abort();
          } else if (noProgressTurns === request.loop_redirect_after) {
            status.loop_redirects += 1;
            emit({ type: 'loop_redirect', turn: status.turns, no_progress_turns: noProgressTurns });
            void session.steer(
              `You repeated ${turnRepeated ?? 'the same tool call'} for ${noProgressTurns} turns without new observations or edits. `
              + 'Stop repeating identical tool calls; either make a concrete edit/write or reply with a concise blocker handoff.',
            );
          } else if (consecutiveErrorTurns === request.error_redirect_after) {
            status.loop_redirects += 1;
            emit({ type: 'loop_redirect', turn: status.turns, consecutive_error_turns: consecutiveErrorTurns });
            void session.steer(
              turnLastErrorTool === 'edit'
                ? 'Your edit calls failed repeatedly. Use read to check the exact file contents or use write to rewrite the file cleanly, or reply with a concise blocker handoff.'
                : `Tool calls failed for ${consecutiveErrorTurns} consecutive turns. Stop retrying invalid paths or arguments; work only inside the current worktree or reply with a concise blocker handoff.`,
            );
          } else if (turnsWithoutEdit === request.stall_redirect_after) {
            status.loop_redirects += 1;
            emit({ type: 'loop_redirect', turn: status.turns, turns_without_edit: turnsWithoutEdit });
            void session.steer(
              `You have spent ${turnsWithoutEdit} turns exploring or running commands without editing any files. `
              + 'Start implementing your changes with write or edit in the current directory, or reply with a concise blocker handoff.',
            );
          }
        }
        turnTools = 0;
        turnProgress = false;
        turnMutated = false;
        turnSucceeded = false;
        turnRepeated = null;
        turnLastErrorTool = null;
        return;
      }
      if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
      lastMessage = event.message;
      status.turns += 1;
      status.stop_reason = lastMessage.stopReason;
      const { usage, stopReason, errorMessage, content } = lastMessage;
      addUsage(status.usage, usage);
      const ctx = tokenCount(usage?.totalTokens ?? usage?.total_tokens);
      if (ctx > 0) status.context_tokens = ctx;
      emit({ type: 'message_end', role: 'assistant', turn: status.turns,
        usage, stop_reason: stopReason, error: errorMessage, content });
      if (status.turns >= request.max_turns && (stopReason === 'toolUse' || content.some((part) => part.type === 'toolCall'))) {
        reachedTurnLimit = true;
        void session.abort();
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
  emit({ type: 'result', success: false, ...status, error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
