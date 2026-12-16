import json
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
import time

from .llm import Endpoint
from .orchestrator import WorkerFailure
from .runtime import (
    REPO_ROOT,
    is_strict_int,
    read_file_tail,
    terminate_process_group,
    terminate_process_groups,
)

PI_WORKER = REPO_ROOT / 'harness' / 'pi' / 'worker.mjs'
PiConfig = Endpoint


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
    stop_reason: str | None = None
    context_tokens: int | None = None
    last_failed_command: dict[str, str] | None = None
    checkpoint: str | None = None
    setup_requested: bool = False


class PiRunner:
    def __init__(self, config: PiConfig, output: Path, *, resume: bool = True,
                 max_turns: int | None = None, allow_exec: bool = True,
                 exec_timeout: float | None = None, reviewer_tests: bool = False):
        output = Path(output)
        self.config = config
        self.resume = resume
        self.max_turns = max_turns
        self.allow_exec = allow_exec
        self.reviewer_tests = reviewer_tests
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
        terminate_process_groups(procs, timeout=2.0)

    def run(self, task, path, feedback, *, system_prompt: str | None = None,
            agent_id: str | None = None, office_url: str | None = None,
            teammates: list[str] | None = None, brief: str | None = None,
            python_packages: Path | None = None, dependency_setup: bool = False):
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
        if self.reviewer_tests:
            request['reviewer_tests'] = True
        if getattr(task, 'owned_files', ()):
            request['owned_files'] = list(task.owned_files)
        if brief is not None and brief.strip():
            request['brief'] = brief.strip()
        if self.max_turns is not None:
            request['max_turns'] = self.max_turns
        check_command = getattr(task, 'check_command', None)
        if not self.allow_exec:
            request['allow_exec'] = False
        elif check_command:
            request['check_command'] = check_command
        if self.allow_exec and dependency_setup:
            request['dependency_setup'] = True
        if self.allow_exec and python_packages is not None:
            request['python_packages'] = str(python_packages)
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
            attempt.status = 'setup_requested' if attempt.setup_requested else 'completed'
            return attempt

        attempt.status = 'failed'
        with self._lock:
            self.sessions.pop(task.id, None)
        diagnostic = read_file_tail(stderr)
        detail = f'{attempt.error}\n{diagnostic}' if diagnostic else attempt.error
        raise WorkerFailure(f'{detail}\nWorker logs: {stdout}, {stderr}', attempt=attempt)

    def _record_result(self, attempt: PiAttempt, result: dict) -> None:
        attempt.setup_requested = result.get('setup_requested') is True
        turns = result.get('turns')
        if is_strict_int(turns):
            attempt.turns = turns
        redirects = result.get('loop_redirects')
        if is_strict_int(redirects):
            attempt.loop_redirects = redirects
        handoff = result.get('handoff')
        if isinstance(handoff, str) and handoff:
            attempt.handoff = handoff
        usage = _parse_usage(result.get('usage'))
        if usage is not None:
            attempt.usage = usage
        reason = result.get('stop_reason')
        if isinstance(reason, str):
            attempt.stop_reason = reason
        last_failed_command = result.get('last_failed_command')
        if isinstance(last_failed_command, dict) and all(
            isinstance(last_failed_command.get(key), str) for key in ('command', 'output')
        ):
            attempt.last_failed_command = last_failed_command
        context_tokens = result.get('context_tokens')
        if is_strict_int(context_tokens):
            attempt.context_tokens = context_tokens
        oversized = (
            is_strict_int(context_tokens)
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

    def _run_worker(self, path: Path, request: dict, stdout: Path, stderr: Path):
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
                    terminate_process_group(process, timeout=2.0)
                    raise OSError('Pi worker aborted')
                try:
                    process.communicate(
                        json.dumps(request, ensure_ascii=False).encode('utf-8'),
                        timeout=self.config.timeout,
                    )
                except subprocess.TimeoutExpired:
                    terminate_process_group(process, timeout=0.5)
                    raise
                finally:
                    with self._proc_lock:
                        self._active_procs.discard(process)
                return process.returncode


def _parse_usage(raw):
    if not isinstance(raw, dict):
        return None
    usage = {}
    for key in ('prompt_tokens', 'completion_tokens', 'total_tokens'):
        value = raw.get(key)
        if not is_strict_int(value) or value < 0:
            return None
        usage[key] = value
    return usage


def _read_result(stdout: Path) -> dict:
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


def __getattr__(name: str):
    if name == 'PiCheckout':
        from .demo import PiCheckout
        return PiCheckout
    raise AttributeError(f'module {__name__!r} has no attribute {name!r}')
