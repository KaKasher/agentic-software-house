import json
import os
import signal
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .demo import CheckoutDemo
from .orchestrator import WorkerFailure


PI_WORKER = Path(__file__).resolve().parents[1] / 'harness' / 'pi' / 'worker.mjs'


@dataclass(frozen=True)
class PiConfig:
    base_url: str
    model: str
    context_window: int
    max_tokens: int
    timeout: float


@dataclass
class PiAttempt:
    task_id: str
    worktree: str
    stdout: str
    stderr: str
    status: str = 'running'
    error: str | None = None


class PiCheckout(CheckoutDemo):
    def __init__(self, config, output):
        super().__init__()
        self.config = config
        self.context_window = config.context_window
        self.logs = output / 'worker-logs'
        self.logs.mkdir()
        self.attempts = {}

    def work(self, task, path, feedback):
        stdout = self.logs / f'{path.name}.ndjson'
        stderr = self.logs / f'{path.name}.stderr.log'
        attempt = PiAttempt(task.id, str(path), str(stdout), str(stderr))
        self.attempts[path.name] = attempt
        request = {
            'task_id': task.id,
            'description': task.description,
            'feedback': feedback,
            'base_url': self.config.base_url,
            'model': self.config.model,
            'context_window': self.config.context_window,
            'max_tokens': self.config.max_tokens,
        }
        try:
            returncode = self._run_worker(path, request, stdout, stderr)
            try:
                result = _read_result(stdout)
            except ValueError as error:
                if returncode:
                    raise ValueError(f'Pi exited with status {returncode}: {error}') from error
                raise
            if not result['success']:
                raise ValueError(result.get('error') or 'Pi reported failure')
            if returncode:
                raise ValueError(f'Pi exited with status {returncode}')
        except subprocess.TimeoutExpired:
            attempt.error = f'Pi worker timed out after {self.config.timeout:g} seconds'
        except (OSError, ValueError) as error:
            attempt.error = str(error)
        else:
            attempt.status = 'completed'
            return

        attempt.status = 'failed'
        diagnostic = _stderr_tail(stderr)
        detail = f'{attempt.error}\n{diagnostic}' if diagnostic else attempt.error
        raise WorkerFailure(f'{detail}\nWorker logs: {stdout}, {stderr}')

    def _run_worker(self, path, request, stdout, stderr):
        with stdout.open('wb') as out, stderr.open('wb') as err:
            with subprocess.Popen(
                ['node', str(PI_WORKER)], cwd=path, stdin=subprocess.PIPE,
                stdout=out, stderr=err, start_new_session=os.name == 'posix',
            ) as process:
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
                return process.returncode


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
