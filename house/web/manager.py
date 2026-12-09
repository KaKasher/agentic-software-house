from dataclasses import dataclass
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from uuid import uuid4

from ..cli_common import (
    DEFAULT_MAX_TOKENS,
    DEFAULT_PLANNER_CONTEXT,
    DEFAULT_PLANNER_MODEL,
    DEFAULT_PLANNER_URL,
    DEFAULT_WORKER_CONTEXT,
    DEFAULT_WORKER_MODEL,
    DEFAULT_WORKER_URL,
    default_checkout_check,
)
from ..demo import BRIEF
from ..llm import normalize_base_url
from ..runtime import is_strict_int, terminate_process_group
from ..servers import local_server_readiness, probe_health
from .fs import safe_subpath, write_json_file
from .runs import _extract_console_error

_RUN_NAME_SLUG_RE = re.compile(r'[^A-Za-z0-9_-]+')


class ConflictError(Exception):
    pass


@dataclass
class ManagedRun:
    run_id: str
    backend: str
    run_dir: Path
    console_path: Path
    process: subprocess.Popen
    log_file: object
    command: list[str]
    started_at: float
    finalized: threading.Event
    finished_at: float | None = None
    returncode: int | None = None
    stopped: bool = False
    error: str | None = None

    def to_meta(self) -> dict:
        poll_code = self.process.poll()
        return {
            'run_id': self.run_id,
            'backend': self.backend,
            'pid': self.process.pid,
            'active': poll_code is None and self.finished_at is None,
            'stopped': self.stopped,
            'returncode': self.returncode if self.returncode is not None else poll_code,
            'started_at': self.started_at,
            'finished_at': self.finished_at,
            'error': self.error,
        }


def _parse_int_opt(
    payload: dict,
    key: str,
    default: int,
    *,
    min_value: int = 1,
    max_value: int | None = None,
) -> int:
    raw = payload.get(key)
    if raw is None or raw == '':
        return default
    if isinstance(raw, bool):
        raise ValueError(f'{key} must be an integer')
    if is_strict_int(raw):
        value = raw
    elif isinstance(raw, str):
        try:
            value = int(raw.strip())
        except ValueError as error:
            raise ValueError(f'{key} must be an integer') from error
    else:
        raise ValueError(f'{key} must be an integer')
    if value < min_value or (max_value is not None and value > max_value):
        bound = f'between {min_value} and {max_value}' if max_value is not None else f'>= {min_value}'
        raise ValueError(f'{key} must be {bound}')
    return value


def _validate_endpoint_opts(
    payload: dict,
    *,
    prefix: str,
    default_url: str,
    default_model: str,
    default_context: int,
) -> list[str]:
    url = normalize_base_url(str(payload.get(f'{prefix}_url') or default_url))
    model = str(payload.get(f'{prefix}_model') or default_model).strip()
    if not model:
        raise ValueError(f'{prefix}_model must not be empty')
    context = _parse_int_opt(payload, f'{prefix}_context', default_context, max_value=2**53 - 1)
    max_tokens = _parse_int_opt(payload, f'{prefix}_max_tokens', DEFAULT_MAX_TOKENS)
    if not (0 < max_tokens < context):
        raise ValueError(f'{prefix}_max_tokens must be positive and smaller than {prefix}_context')
    return [
        f'--{prefix}-url', url,
        f'--{prefix}-model', model,
        f'--{prefix}-context', str(context),
        f'--{prefix}-max-tokens', str(max_tokens),
    ]


class RunManager:
    def __init__(
        self,
        repo_root: Path,
        runs_dir: Path,
        projects_dir: Path,
        roster_path: Path,
        default_memory_path: Path,
    ):
        self.repo_root = Path(repo_root).resolve()
        self.runs_dir = Path(runs_dir).resolve()
        self.projects_dir = Path(projects_dir).resolve()
        self.roster_path = Path(roster_path).resolve()
        self.default_memory_path = Path(default_memory_path).resolve()
        self._lock = threading.Lock()
        self._active: ManagedRun | None = None
        self._history: dict[str, dict] = {}

    def active_run_id(self) -> str | None:
        with self._lock:
            if self._active is not None and self._active.process.poll() is None:
                return self._active.run_id
            return None

    def is_managed_active(self, run_id: str) -> bool:
        return self.active_run_id() == run_id

    def get_managed_state(self, run_id: str) -> dict | None:
        with self._lock:
            if self._active is not None and self._active.run_id == run_id:
                return self._active.to_meta()
            return self._history.get(run_id)

    def _write_meta(self, run_id: str, run_dir: Path, payload: dict) -> None:
        write_json_file(self.runs_dir / '.managed' / run_id / 'meta.json', payload)
        if run_dir.is_dir():
            write_json_file(run_dir / 'managed.json', payload)

    def list_projects(self) -> list[dict]:
        projects: list[dict] = [
            {
                'id': 'checkout',
                'path': 'examples/checkout',
                'title': 'Checkout Demo',
                'brief': BRIEF,
                'default_check': default_checkout_check(),
                'has_seed': True,
            }
        ]
        if self.projects_dir.is_dir():
            for md_path in sorted(self.projects_dir.glob('*.md')):
                try:
                    content = md_path.read_text(encoding='utf-8').strip()
                except OSError:
                    continue
                if not content:
                    continue
                title = md_path.stem.replace('-', ' ').title()
                for line in content.splitlines():
                    stripped = line.strip()
                    if stripped.startswith('# '):
                        title = stripped[2:].strip() or title
                        break
                projects.append({
                    'id': md_path.stem,
                    'path': f'projects/{md_path.name}',
                    'title': title,
                    'brief': content,
                    'default_check': None,
                    'has_seed': False,
                })
        return projects

    def check_servers(self, pi_url: str = DEFAULT_WORKER_URL,
                      planner_url: str = DEFAULT_PLANNER_URL) -> dict:
        return {
            'worker': probe_health(pi_url),
            'planner': probe_health(planner_url),
            'local_binaries': local_server_readiness(self.repo_root),
            'active_run_id': self.active_run_id(),
        }

    def _prepare_launch(self, payload: dict, run_id: str, run_dir: Path,
                        managed_dir: Path) -> tuple[str, list[str], str | None]:
        backend = str(payload.get('backend') or 'live').strip()
        if backend not in ('live', 'pi', 'scripted'):
            raise ValueError("backend must be one of 'live', 'pi', 'scripted'")
        workers = _parse_int_opt(payload, 'workers', 4 if backend == 'scripted' else 1, max_value=4)
        rounds = _parse_int_opt(payload, 'rounds', 3, max_value=10)

        cmd = [
            sys.executable, '-u', '-m', 'house',
            '--backend', backend,
            '--out', str(run_dir),
            '--workers', str(workers),
            '--rounds', str(rounds),
        ]
        brief_file_content: str | None = None

        if backend == 'scripted':
            if payload.get('rework'):
                cmd.append('--rework')
        else:
            cmd.extend(_validate_endpoint_opts(
                payload, prefix='pi', default_url=DEFAULT_WORKER_URL,
                default_model=DEFAULT_WORKER_MODEL, default_context=DEFAULT_WORKER_CONTEXT,
            ))
            if payload.get('pi_max_turns') is not None:
                max_turns = _parse_int_opt(payload, 'pi_max_turns', 1)
                cmd.extend(['--pi-max-turns', str(max_turns)])
            if payload.get('resume_sessions') is False:
                cmd.append('--no-resume')
            if payload.get('allow_exec') is False:
                cmd.append('--no-worker-exec')

        if backend == 'live':
            cmd.extend(_validate_endpoint_opts(
                payload, prefix='planner', default_url=DEFAULT_PLANNER_URL,
                default_model=DEFAULT_PLANNER_MODEL, default_context=DEFAULT_PLANNER_CONTEXT,
            ))
            if self.roster_path.is_file():
                cmd.extend(['--roster', str(self.roster_path)])

            brief_text = payload.get('brief')
            if isinstance(brief_text, str) and brief_text.strip():
                brief_file_content = brief_text.strip() + '\n'
                cmd.extend(['--brief', str(managed_dir / 'brief.md')])

            seed_rel = payload.get('seed')
            if isinstance(seed_rel, str) and seed_rel.strip():
                seed_path = safe_subpath(self.repo_root, seed_rel.strip())
                if not seed_path.is_dir():
                    raise ValueError(f'Seed directory not found: {seed_rel}')
                cmd.extend(['--seed', str(seed_path)])

            check_cmd = payload.get('check_command')
            if isinstance(check_cmd, str) and check_cmd.strip():
                cmd.extend(['--check', check_cmd.strip()])

            for opt_key, flag, expected in (
                ('manage_servers', '--manage-servers', True),
                ('dspark', '--no-dspark', False),
                ('personas', '--no-personas', False),
                ('office_chat', '--no-office-chat', False),
                ('peer_review', '--no-peer-review', False),
                ('peer_debate', '--no-peer-debate', False),
                ('resolve_conflicts', '--no-resolve-conflicts', False),
                ('escalate_with_planner', '--escalate-with-planner', True),
                ('memory_reflection', '--no-memory-reflection', False),
            ):
                if (bool(payload.get(opt_key)) if expected else payload.get(opt_key) is False):
                    cmd.append(flag)

            if payload.get('use_memory', True):
                memory_journal = payload.get('memory_journal')
                if isinstance(memory_journal, str) and memory_journal.strip():
                    mem_path = safe_subpath(self.runs_dir, memory_journal.strip())
                else:
                    mem_path = self.default_memory_path
                cmd.extend(['--memory', str(mem_path)])

            project_name = payload.get('project_name')
            if isinstance(project_name, str) and project_name.strip():
                cmd.extend(['--project', project_name.strip()])

        return backend, cmd, brief_file_content

    def start_run(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('Request body must be a JSON object')

        raw_name = str(payload.get('run_name') or '').strip()
        if raw_name:
            slug = _RUN_NAME_SLUG_RE.sub('-', raw_name).strip('-').lower()[:40]
            if not slug:
                raise ValueError('run_name must contain alphanumeric characters')
        else:
            backend_preview = str(payload.get('backend') or 'live').strip() or 'live'
            slug = f'{backend_preview}-{uuid4().hex[:8]}'

        # Validate entire payload BEFORE allocating .managed/<run_id>/ or writing brief.md.
        with self._lock:
            if self._active is not None and self._active.process.poll() is None:
                raise ConflictError(f'Run {self._active.run_id!r} is already active')
            run_id = slug
            run_dir = self.runs_dir / run_id
            if run_dir.exists() or (self.runs_dir / '.managed' / run_id).exists():
                run_id = f'{slug}-{uuid4().hex[:4]}'
                run_dir = self.runs_dir / run_id
            managed_dir = self.runs_dir / '.managed' / run_id
            backend, cmd, brief_content = self._prepare_launch(payload, run_id, run_dir, managed_dir)

        self.runs_dir.mkdir(parents=True, exist_ok=True)
        managed_dir.mkdir(parents=True, exist_ok=True)
        if brief_content is not None:
            (managed_dir / 'brief.md').write_text(brief_content, encoding='utf-8')

        console_path = managed_dir / 'console.log'
        log_file = console_path.open('wb')
        env = {**os.environ, 'PYTHONUNBUFFERED': '1'}
        started_at = time.time()

        with self._lock:
            if self._active is not None and self._active.process.poll() is None:
                log_file.close()
                raise ConflictError(f'Run {self._active.run_id!r} is already active')
            try:
                process = subprocess.Popen(
                    cmd,
                    cwd=self.repo_root,
                    env=env,
                    stdout=log_file,
                    stderr=subprocess.STDOUT,
                    start_new_session=(os.name == 'posix'),
                )
            except OSError as error:
                log_file.close()
                raise RuntimeError(f'Failed to start run: {error}') from error

            entry = ManagedRun(
                run_id=run_id,
                backend=backend,
                run_dir=run_dir,
                console_path=console_path,
                process=process,
                log_file=log_file,
                command=cmd,
                started_at=started_at,
                finalized=threading.Event(),
            )
            self._active = entry

        self._write_meta(run_id, run_dir, entry.to_meta())
        threading.Thread(
            target=self._wait_for_process,
            args=(entry,),
            name=f'run-waiter-{run_id}',
            daemon=True,
        ).start()

        return {
            'run_id': run_id,
            'pid': process.pid,
            'started_at': started_at,
            'command': cmd,
        }

    def _wait_for_process(self, entry: ManagedRun) -> None:
        try:
            code = entry.process.wait()
        finally:
            try:
                entry.log_file.close()
            except OSError:
                pass
        with self._lock:
            stopped = entry.stopped

        if stopped:
            try:
                with entry.console_path.open('ab') as handle:
                    handle.write(b'\n[Duck Studio] Run stopped by user.\n')
                    handle.flush()
            except OSError:
                pass

        err: str | None = None
        if stopped:
            err = 'Run stopped by user.'
        elif code != 0:
            try:
                lines = entry.console_path.read_text(encoding='utf-8', errors='replace').splitlines()
            except OSError:
                lines = []
            err = _extract_console_error(lines) or f'Process exited with status {code}'

        if entry.run_dir.is_dir() and entry.console_path.is_file():
            tmp_console = entry.run_dir / '.console.log.tmp'
            try:
                tmp_console.write_bytes(entry.console_path.read_bytes())
                os.replace(tmp_console, entry.run_dir / 'console.log')
            except OSError:
                try:
                    tmp_console.unlink()
                except OSError:
                    pass

        finished_at = time.time()
        with self._lock:
            entry.returncode = code
            entry.finished_at = finished_at
            entry.error = err
            meta = entry.to_meta()
            self._history[entry.run_id] = meta
            if self._active is entry:
                self._active = None
        self._write_meta(entry.run_id, entry.run_dir, meta)
        entry.finalized.set()

    def stop_run(self, run_id: str) -> dict:
        with self._lock:
            entry = self._active if self._active and self._active.run_id == run_id else None
            if entry is not None:
                entry.stopped = True
                entry.error = 'Run stopped by user.'
        if entry is None:
            raise FileNotFoundError(f'Run {run_id!r} is not currently active')
        terminate_process_group(entry.process, timeout=10.0)
        entry.finalized.wait(timeout=2.0)
        with self._lock:
            code = entry.returncode if entry.returncode is not None else entry.process.poll()
        return {'run_id': run_id, 'stopped': True, 'returncode': code}

    def stop_active(self) -> None:
        run_id = self.active_run_id()
        if run_id is not None:
            try:
                self.stop_run(run_id)
            except FileNotFoundError:
                pass
