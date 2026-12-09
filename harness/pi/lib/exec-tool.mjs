import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

export const EXEC_STREAM_MAX_BYTES = 16 * 1024;
export const EXEC_OUTPUT_MAX_CHARS = 8_000;

export function captureStream(stream, maxBytes) {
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

export function bwrapArgsFor(cwd, execDir, emptyGit, command) {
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

function buildExecEnv(useBwrap, execDir) {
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
    };
  }
  return {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    TMPDIR: execDir,
    TEMP: execDir,
    TMP: execDir,
  };
}

export function execTool(cwd, execDir, timeoutMs, emptyGit) {
  const isWin = process.platform === 'win32';
  const shell = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  let cachedUseBwrap;
  let cachedEnv;

  function resolveSandbox() {
    if (cachedUseBwrap !== undefined) return { useBwrap: cachedUseBwrap, env: cachedEnv };
    if (isWin) {
      cachedUseBwrap = false;
    } else {
      cachedUseBwrap = spawnSync('bwrap', bwrapArgsFor(cwd, execDir, emptyGit, 'true'), { stdio: 'ignore' }).status === 0;
      if (!cachedUseBwrap) {
        process.stderr.write('[pi-worker] bwrap unavailable; running run_command without bubblewrap isolation\n');
      }
    }
    cachedEnv = buildExecEnv(cachedUseBwrap, execDir);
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
      const bin = useBwrap ? 'bwrap' : shell;
      const binArgs = useBwrap
        ? bwrapArgsFor(cwd, execDir, emptyGit, command)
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
