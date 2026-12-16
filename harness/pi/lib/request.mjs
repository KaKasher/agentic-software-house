export const DEFAULT_MAX_TURNS = 128;
export const DEFAULT_LOOP_REDIRECT_AFTER = 2;
export const DEFAULT_LOOP_ABORT_AFTER = 4;
export const DEFAULT_ERROR_REDIRECT_AFTER = 3;
export const DEFAULT_ERROR_ABORT_AFTER = 6;
export const DEFAULT_STALL_REDIRECT_AFTER = 8;
export const DEFAULT_STALL_ABORT_AFTER = 14;
export const DEFAULT_EXEC_TIMEOUT_MS = 20_000;

export const SYSTEM_PROMPT = [
  'You are a coding agent completing a task in your isolated Git worktree (the current directory).',
  'Use ls to check existing files; if the directory is empty, this is a greenfield project — create new files directly here with write.',
  'Use read to inspect files, edit or write to implement changes (use write if edit fails on ambiguous matches), and verify with read.',
  'Make small, focused edits and verify each part before expanding the change.',
  'Hand the task back to the orchestrator by replying with a brief plain-text summary.',
].join(' ');

export const SYSTEM_PROMPT_WITH_EXEC = [
  'You are a coding agent completing a task in your isolated Git worktree (the current directory).',
  'Use ls to check existing files; if the directory is empty, this is a greenfield project — create new files directly here with write.',
  'Use read to inspect files, edit or write to implement changes (use write if edit fails on ambiguous matches),',
  'and verify with read or run_command (use python3 and stdlib unittest if pytest is unavailable).',
  'Make small, focused edits and run the task verification before handing it back.',
  'Hand the task back to the orchestrator by replying with a brief plain-text summary.',
].join(' ');

export function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function toolResultText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result?.content)) {
    return result.content
      .map((part) => (part?.type === 'text' ? part.text : canonicalJson(part)))
      .join('\n');
  }
  return canonicalJson(result);
}

export function toolFailed(event) {
  return event.isError || (
    event.toolName === 'run_command' && event.result?.details?.exit_code !== 0
  );
}

export function formatAction(name, canonicalArgs) {
  const action = `${name}(${canonicalArgs})`;
  return action.length > 160 ? `${action.slice(0, 157)}...` : action;
}

export function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function addUsage(total, usage) {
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

export function buildPrompt(request, resumed) {
  let prompt;
  if (!resumed) {
    prompt = request.brief
      ? `Project brief:\n${request.brief}\n\nTask ${request.task_id}\n\n${request.description}`
      : `Task ${request.task_id}\n\n${request.description}`;
    if (request.feedback.length) {
      prompt += `\n\nFeedback from the previous attempt:\n${request.feedback.map((item) => `- ${item}`).join('\n')}`;
    }
  } else {
    prompt = `Continue task ${request.task_id} in the refreshed worktree. Re-read files before editing because prior edits or dependencies may have changed.`;
    if (request.feedback.length) {
      prompt += `\n\nFeedback to address:\n${request.feedback.map((item) => `- ${item}`).join('\n')}`;
    } else {
      prompt += '\n\nCheck the refreshed worktree and update your changes if needed.';
    }
  }
  if (request.office_url && request.agent_id) {
    const team = request.teammates.length ? ` (${request.teammates.join(', ')})` : '';
    prompt += `\n\nYou are ${request.agent_id}. Coordinate with teammates${team} using send_message and read_messages when needed.`;
  }
  if (request.owned_files?.length) {
    prompt += `\n\nOnly create or modify these files: ${request.owned_files.join(', ')}. `
      + (request.reviewer_tests
        ? 'The reviewer handles verification. Do not create tests, verification scripts or sample inputs. '
          + 'After implementing the assigned files, hand off immediately with a short summary.'
        : 'Other tasks own the remaining deliverables. Stop after your focused checks pass.');
  }
  if (request.allow_exec && request.check_command) {
    if (/(?:^|\s)-m\s+unittest\b/.test(request.check_command)) {
      prompt += '\n\nUse unittest.TestCase subclasses with test_ methods. Plain classes and free functions are not collected by unittest.';
    }
    prompt += `\n\nBefore handoff, your work must pass this task check from the worktree root:\n${request.check_command}`;
  }
  return prompt;
}

export function normalizeBaseUrl(value) {
  const url = new URL(value);
  const path = url.pathname.replace(/\/+$/, '');
  if (
    !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash
    || (path && !path.endsWith('/v1'))
  ) {
    throw new Error('base_url must be an HTTP(S) origin or an HTTP(S) URL ending in /v1');
  }
  return url.origin + (path || '/v1');
}

export function normalizeOfficeUrl(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (
    !['http:', 'https:'].includes(url.protocol)
    || !loopback
    || url.username || url.password || url.search || url.hash
  ) {
    throw new Error('office_url must be a loopback HTTP(S) URL without credentials, query, or fragment');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

const POSITIVE_INT_DEFAULTS = [
  ['max_turns', DEFAULT_MAX_TURNS],
  ['loop_redirect_after', DEFAULT_LOOP_REDIRECT_AFTER],
  ['loop_abort_after', DEFAULT_LOOP_ABORT_AFTER],
  ['error_redirect_after', DEFAULT_ERROR_REDIRECT_AFTER],
  ['error_abort_after', DEFAULT_ERROR_ABORT_AFTER],
  ['stall_redirect_after', DEFAULT_STALL_REDIRECT_AFTER],
  ['stall_abort_after', DEFAULT_STALL_ABORT_AFTER],
  ['exec_timeout_ms', DEFAULT_EXEC_TIMEOUT_MS],
];

export async function readRequest() {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const request = JSON.parse(input);
  for (const field of ['task_id', 'description', 'base_url', 'model']) {
    if (typeof request?.[field] !== 'string' || !request[field].trim()) {
      throw new Error(`${field} must be a nonempty string`);
    }
  }
  for (const field of ['session_dir', 'session_file', 'system_prompt', 'agent_id', 'office_url', 'brief', 'check_command', 'python_packages']) {
    if (request[field] != null && (typeof request[field] !== 'string' || !request[field].trim())) {
      throw new Error(`${field} must be a nonempty string`);
    }
  }
  if (request.owned_files != null && (!Array.isArray(request.owned_files)
      || request.owned_files.some(name => typeof name !== 'string' || !name.trim()))) {
    throw new Error('owned_files must be an array of nonempty paths');
  }
  if (!Array.isArray(request.feedback) || request.feedback.some((item) => typeof item !== 'string')) {
    throw new Error('feedback must be an array of strings');
  }
  if (
    request.teammates != null
    && (!Array.isArray(request.teammates) || request.teammates.some((item) => typeof item !== 'string' || !item.trim()))
  ) {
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

  if (request.reviewer_tests && (request.allow_exec !== false || request.check_command || !request.owned_files?.length)) {
    throw new Error('Reviewer testing requires assigned files, no shell and no task check');
  }
  const parsedInts = {};
  for (const [field, fallback] of POSITIVE_INT_DEFAULTS) {
    const value = request[field] ?? fallback;
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${field} must be a positive integer`);
    }
    parsedInts[field] = value;
  }
  if (parsedInts.loop_abort_after <= parsedInts.loop_redirect_after) {
    throw new Error('loop_abort_after must be greater than loop_redirect_after');
  }
  if (parsedInts.error_abort_after <= parsedInts.error_redirect_after) {
    throw new Error('error_abort_after must be greater than error_redirect_after');
  }
  if (parsedInts.stall_abort_after <= parsedInts.stall_redirect_after) {
    throw new Error('stall_abort_after must be greater than stall_redirect_after');
  }

  return {
    ...request,
    base_url: normalizeBaseUrl(request.base_url),
    agent_id: request.agent_id?.trim() ?? null,
    office_url: request.office_url != null ? normalizeOfficeUrl(request.office_url) : null,
    brief: request.brief?.trim() ?? null,
    owned_files: request.owned_files ?? [],
    check_command: request.check_command?.trim() ?? null,
    teammates: request.teammates ? request.teammates.map((item) => item.trim()) : [],
    allow_exec: request.allow_exec ?? true,
    ...parsedInts,
  };
}
