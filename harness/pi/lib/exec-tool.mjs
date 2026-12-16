import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

export const EXEC_STREAM_MAX_BYTES = 16 * 1024;
export const EXEC_OUTPUT_MAX_CHARS = 8_000;
export const SANDBOX_UNAVAILABLE_PREFIX = 'Worker environment cannot start:';

function sandboxUnavailableError(reason) {
  return new Error(
    `${SANDBOX_UNAVAILABLE_PREFIX} Bubblewrap (bwrap) sandbox is unavailable (${reason}). `
    + 'Install bubblewrap with user namespaces enabled, pass --no-worker-exec, or set '
    + 'HOUSE_ALLOW_UNSANDBOXED_EXEC=1 to explicitly allow unsandboxed execution.',
  );
}

const OMITTED = '\n...[middle omitted]...\n';
const TRUNCATED = '\n...[truncated]';

export function boundCommandOutput(text, limit, incomplete = false) {
  const marker = incomplete ? TRUNCATED : '';
  if (text.length + marker.length <= limit) return text + marker;
  const prefix = Math.floor(limit / 4);
  const suffixLength = limit - prefix - OMITTED.length - TRUNCATED.length;
  return text.slice(0, prefix) + OMITTED + text.slice(-suffixLength) + TRUNCATED;
}

export function captureStream(stream, maxBytes) {
  const headLimit = Math.floor(maxBytes / 2);
  const tailLimit = maxBytes - headLimit;
  const head = [];
  let headBytes = 0;
  let tail = Buffer.alloc(0);
  let totalBytes = 0;
  stream.on('data', (chunk) => {
    totalBytes += chunk.length;
    const needed = Math.min(headLimit - headBytes, chunk.length);
    if (needed > 0) {
      head.push(chunk.subarray(0, needed));
      headBytes += needed;
    }
    const remainder = chunk.subarray(needed);
    if (remainder.length >= tailLimit) {
      tail = Buffer.from(remainder.subarray(-tailLimit));
    } else if (remainder.length > 0) {
      tail = Buffer.concat([tail.subarray(Math.max(0, tail.length + remainder.length - tailLimit)), remainder]);
    }
  });
  return () => {
    const truncated = totalBytes > maxBytes;
    return {
      text: Buffer.concat([...head, ...(truncated ? [Buffer.from(OMITTED)] : []), tail]).toString('utf8'),
      truncated,
    };
  };
}

export function killProcessGroup(child, isWin) {
  if (!child.pid) return;
  try {
    if (isWin) child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

export function formatExecOutput(header, out, err) {
  const sections = [header];
  const stdout = out.text.trimEnd();
  const stderr = err.text.trimEnd();
  if (stdout) sections.push(stderr ? `stdout:\n${stdout}` : stdout);
  if (stderr) sections.push(`stderr:\n${stderr}`);
  return boundCommandOutput(sections.join('\n'), EXEC_OUTPUT_MAX_CHARS, out.truncated || err.truncated);
}

export function bwrapArgsFor(cwd, execDir, emptyGit, command, packages) {
  const args = ['--die-with-parent', '--unshare-net'];
  for (const dir of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']) {
    if (existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--bind', execDir, '/tmp', '--bind', cwd, cwd);
  if (packages) args.push('--ro-bind', packages, packages);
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

function buildExecEnv(useBwrap, cwd, execDir, packages) {
  const separator = process.platform === 'win32' ? ';' : ':';
  const pythonPath = [join(cwd, 'src'), packages].filter(Boolean).join(separator);
  const projectEnv = packages ? {
    PATH: [join(packages, 'bin'), process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(separator),
  } : {};
  if (useBwrap) {
    return {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG || 'C.UTF-8',
      HOME: '/tmp',
      TMPDIR: '/tmp',
      TEMP: '/tmp',
      TMP: '/tmp',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
      PYTHONPATH: pythonPath,
      ...projectEnv,
    };
  }
  return {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    TMPDIR: execDir,
    TEMP: execDir,
    TMP: execDir,
    PYTHONPATH: [pythonPath, process.env.PYTHONPATH].filter(Boolean).join(separator),
    ...projectEnv,
  };
}

export function execTool(cwd, execDir, timeoutMs, emptyGit, packages) {
  const isWin = process.platform === 'win32';
  const shell = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  const bwrapBin = process.env.HOUSE_BWRAP_BIN || 'bwrap';
  const allowUnsandboxed = process.env.HOUSE_ALLOW_UNSANDBOXED_EXEC === '1';
  let cachedUseBwrap;
  let cachedEnv;

  function resolveSandbox() {
    if (cachedUseBwrap !== undefined) return { useBwrap: cachedUseBwrap, env: cachedEnv };
    if (isWin) {
      if (!allowUnsandboxed) throw sandboxUnavailableError('not supported on Windows');
      cachedUseBwrap = false;
      process.stderr.write('[pi-worker] HOUSE_ALLOW_UNSANDBOXED_EXEC=1 set; running run_command without sandbox\n');
    } else {
      const probe = spawnSync(bwrapBin, bwrapArgsFor(cwd, execDir, emptyGit, 'true', packages), {
        stdio: ['ignore', 'ignore', 'pipe'],
        encoding: 'utf8',
      });
      cachedUseBwrap = probe.status === 0;
      if (!cachedUseBwrap) {
        const detail = probe.error?.message || (probe.stderr || '').trim().split('\n')[0] || `exit ${probe.status}`;
        if (!allowUnsandboxed) throw sandboxUnavailableError(detail);
        process.stderr.write(
          `[pi-worker] bwrap unavailable (${detail}); HOUSE_ALLOW_UNSANDBOXED_EXEC=1 set, running run_command without sandbox\n`,
        );
      }
    }
    cachedEnv = buildExecEnv(cachedUseBwrap, cwd, execDir, packages);
    return { useBwrap: cachedUseBwrap, env: cachedEnv };
  }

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
      const { useBwrap, env } = resolveSandbox();
      const bin = useBwrap ? bwrapBin : shell;
      const binArgs = useBwrap
        ? bwrapArgsFor(cwd, execDir, emptyGit, command, packages)
        : (isWin ? ['/d', '/s', '/c', command] : ['-c', command]);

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
          let text = formatExecOutput(header, readStdout(), readStderr());
          const noTests = /(?:^|\s)-m\s+unittest\b/.test(command) && /^Ran 0 tests? in /m.test(text);
          if (noTests) {
            text += '\nNo tests discovered. Inspect the test file now. Use import unittest and '
              + 'class TestExample(unittest.TestCase): with def test_example(self): methods. '
              + 'Check the filename against the discovery pattern. Fix the tests before rerunning.';
          }
          resolvePromise({
            content: [{ type: 'text', text }],
            details: { exit_code: timedOut ? null : code, timed_out: timedOut, ...(noTests && { no_tests: true }) },
          });
        });
      });
    },
  };
}
