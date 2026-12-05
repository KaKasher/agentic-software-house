import json
import os
import signal
import subprocess
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
import time

from .demo import CheckoutDemo
from .orchestrator import WorkerFailure


PI_WORKER = Path(__file__).resolve().parents[1] / 'harness' / 'pi' / 'worker.mjs'


@dataclass(frozen=True)
class PiConfig:
    base_url: str
    model: str
    context_window: int
    max_tokens: int
    timeout: float | None = None


@dataclass
class PiAttempt:
    task_id: str
    worktree: str
    stdout: str
    stderr: str
    status: str = 'running'
    error: str | None = None
    session_file: str | None = None
    turns: int = 0
    loop_redirects: int = 0
    handoff: str | None = None
    agent_id: str | None = None
    usage: dict[str, int] | None = None


class PiRunner:
    def __init__(self, config: PiConfig, output: Path, *, resume: bool = True,
                 max_turns: int | None = None, allow_exec: bool = True,
                 exec_timeout: float | None = None):
        output = Path(output)
        self.config = config
        self.resume = resume
        self.max_turns = max_turns
        self.allow_exec = allow_exec
        self.exec_timeout = exec_timeout
        self.logs = output / 'worker-logs'
        self.logs.mkdir(parents=True, exist_ok=True)
        self.sessions_dir = output / 'sessions' if resume else None
        if self.sessions_dir is not None:
            self.sessions_dir.mkdir(parents=True, exist_ok=True)
        self.attempts: dict[str, PiAttempt] = {}
        self.sessions: dict[str, str] = {}
        self._counter = 0
        self._lock = Lock()
        self._proc_lock = Lock()
        self._active_procs: set[subprocess.Popen] = set()
        self._aborted = False

    def abort(self) -> None:
        with self._proc_lock:
            self._aborted = True
            procs = list(self._active_procs)
        if not procs:
            return
        for proc in procs:
            if proc.poll() is not None:
                continue
            if os.name == 'posix':
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            else:
                proc.terminate()
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and any(p.poll() is None for p in procs):
            time.sleep(0.05)
        for proc in procs:
            if proc.poll() is not None:
                continue
            if os.name == 'posix':
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                proc.kill()

    def run(self, task, path, feedback, *, system_prompt: str | None = None,
            agent_id: str | None = None, office_url: str | None = None,
            teammates: list[str] | None = None, brief: str | None = None):
        path = Path(path)
        with self._lock:
            self._counter += 1
            attempt_id = f'worker-{self._counter}'
            stdout = self.logs / f'{attempt_id}.ndjson'
            stderr = self.logs / f'{attempt_id}.stderr.log'
            attempt = PiAttempt(task.id, str(path), str(stdout), str(stderr), agent_id=agent_id)
            self.attempts[attempt_id] = attempt
            prior_session = self.sessions.get(task.id) if self.resume else None
        meta_path = self.logs / f'{attempt_id}.meta.json'
        try:
            meta_path.write_text(
                json.dumps({
                    'attempt_id': attempt_id,
                    'task_id': task.id,
                    'agent_id': agent_id,
                    'started_at': time.time(),
                }, ensure_ascii=False) + '\n',
                encoding='utf-8',
            )
        except OSError:
            pass
        request = {
            'task_id': task.id,
            'description': task.description,
            'feedback': list(feedback),
            'base_url': self.config.base_url,
            'model': self.config.model,
            'context_window': self.config.context_window,
            'max_tokens': self.config.max_tokens,
        }
        if brief is not None and brief.strip():
            request['brief'] = brief.strip()
        if self.max_turns is not None:
            request['max_turns'] = self.max_turns
        if not self.allow_exec:
            request['allow_exec'] = False
        if self.exec_timeout is not None:
            request['exec_timeout_ms'] = int(self.exec_timeout * 1000)
        if system_prompt is not None:
            request['system_prompt'] = system_prompt
        if agent_id is not None:
            request['agent_id'] = agent_id
        if office_url is not None:
            request['office_url'] = office_url
        if teammates is not None:
            request['teammates'] = list(teammates)
        if self.sessions_dir is not None:
            request['session_dir'] = str(self.sessions_dir)
            if prior_session:
                request['session_file'] = prior_session
        try:
            returncode = self._run_worker(path, request, stdout, stderr)
            try:
                result = _read_result(stdout)
            except ValueError as error:
                if returncode:
                    raise ValueError(f'Pi exited with status {returncode}: {error}') from error
                raise
            self._record_result(attempt, result)
            if not result['success'] or attempt.handoff:
                raise ValueError(result.get('error') or attempt.handoff or 'Pi reported failure')
            if returncode:
                raise ValueError(f'Pi exited with status {returncode}')
        except subprocess.TimeoutExpired:
            attempt.error = f'Pi worker timed out after {self.config.timeout:g} seconds'
        except (OSError, ValueError) as error:
            attempt.error = str(error)
        else:
            attempt.status = 'completed'
            return attempt

        attempt.status = 'failed'
        diagnostic = _stderr_tail(stderr)
        detail = f'{attempt.error}\n{diagnostic}' if diagnostic else attempt.error
        failure = WorkerFailure(f'{detail}\nWorker logs: {stdout}, {stderr}')
        failure.attempt = attempt
        raise failure

    def _record_result(self, attempt, result):
        turns = result.get('turns')
        if isinstance(turns, int) and not isinstance(turns, bool):
            attempt.turns = turns
        redirects = result.get('loop_redirects')
        if isinstance(redirects, int) and not isinstance(redirects, bool):
            attempt.loop_redirects = redirects
        handoff = result.get('handoff')
        if isinstance(handoff, str) and handoff:
            attempt.handoff = handoff
        usage = _parse_usage(result.get('usage'))
        if usage is not None:
            attempt.usage = usage
        context_tokens = result.get('context_tokens')
        oversized = (
            isinstance(context_tokens, int) and not isinstance(context_tokens, bool)
            and context_tokens >= int(self.config.context_window * 0.6)
        )
        session_file = result.get('session_file')
        if isinstance(session_file, str) and session_file:
            attempt.session_file = session_file
            if self.resume and result.get('success') and not attempt.handoff:
                with self._lock:
                    if oversized:
                        self.sessions.pop(attempt.task_id, None)
                    else:
                        self.sessions[attempt.task_id] = session_file

    def _run_worker(self, path, request, stdout, stderr):
        with self._proc_lock:
            if self._aborted:
                raise OSError('Pi worker aborted')
        with stdout.open('wb') as out, stderr.open('wb') as err:
            with subprocess.Popen(
                ['node', str(PI_WORKER)], cwd=path, stdin=subprocess.PIPE,
                stdout=out, stderr=err, start_new_session=os.name == 'posix',
            ) as process:
                aborted_at_start = False
                with self._proc_lock:
                    if self._aborted:
                        aborted_at_start = True
                    else:
                        self._active_procs.add(process)
                if aborted_at_start:
                    if os.name == 'posix':
                        try:
                            os.killpg(process.pid, signal.SIGTERM)
                        except ProcessLookupError:
                            pass
                    else:
                        process.terminate()
                    raise OSError('Pi worker aborted')
                try:
                    process.communicate(
                        json.dumps(request, ensure_ascii=False).encode('utf-8'),
                        timeout=self.config.timeout,
                    )
                except subprocess.TimeoutExpired:
                    if os.name == 'posix':
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    else:
                        process.kill()
                    process.wait()
                    raise
                finally:
                    with self._proc_lock:
                        self._active_procs.discard(process)
                return process.returncode


class PiCheckout(CheckoutDemo):
    def __init__(self, config, output, *, resume=True, max_turns=None,
                 allow_exec=True, exec_timeout=None):
        super().__init__()
        self.runner = PiRunner(config, output, resume=resume, max_turns=max_turns,
                               allow_exec=allow_exec, exec_timeout=exec_timeout)
        self.config = config
        self.context_window = config.context_window
        self.logs = self.runner.logs
        self.attempts = self.runner.attempts
        self.sessions = self.runner.sessions

    def abort(self) -> None:
        self.runner.abort()

    def work(self, task, path, feedback):
        self.runner.run(task, path, feedback)


def _parse_usage(raw):
    if not isinstance(raw, dict):
        return None
    usage = {}
    for key in ('prompt_tokens', 'completion_tokens', 'total_tokens'):
        value = raw.get(key)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            return None
        usage[key] = value
    return usage


def _read_result(stdout):
    result = None
    with stdout.open(encoding='utf-8') as lines:
        for line_number, line in enumerate(lines, 1):
            try:
                event = json.loads(line)
            except ValueError as error:
                raise ValueError(f'Invalid Pi JSON on line {line_number}: {error}') from error
            if not isinstance(event, dict) or not isinstance(event.get('type'), str):
                raise ValueError(f'Invalid Pi event on line {line_number}')
            if result is not None:
                raise ValueError('Pi emitted events after its result')
            if event['type'] == 'result':
                result = event
    if result is None or not isinstance(result.get('success'), bool):
        raise ValueError('Pi did not emit a valid result')
    return result


def _stderr_tail(stderr):
    try:
        with stderr.open('rb') as log:
            size = log.seek(0, os.SEEK_END)
            log.seek(max(0, size - 2000))
            return log.read().decode('utf-8', errors='replace').strip()
    except OSError:
        return ''
