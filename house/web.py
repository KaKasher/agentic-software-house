import argparse
from dataclasses import asdict
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
from urllib.parse import parse_qs, unquote, urlsplit
import urllib.request
from uuid import uuid4

from .demo import BRIEF, EXAMPLE
from .events import normalize_usage
from .llm import normalize_base_url
from .memory import DEFAULT_MEMORY_PATH, MemoryJournal
from .roster import DEFAULT_ROSTER, Roster, load_roster, save_roster, validate_roster_data
from .servers import is_loopback_port_available

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_RUNS_DIR = REPO_ROOT / 'runs'
DEFAULT_PROJECTS_DIR = REPO_ROOT / 'projects'
DEFAULT_STATIC_DIR = REPO_ROOT / 'web' / 'dist'
FALLBACK_ASSETS_DIR = REPO_ROOT / 'web' / 'assets'

_RUN_MARKERS = ('events.jsonl', 'report.json', 'llm-calls.ndjson', 'worker-logs', 'managed.json')
_MEMORY_RECORD_TYPES = frozenset({'event', 'observation', 'memory_update'})
_SAFE_SEGMENT_RE = re.compile(r'^[A-Za-z0-9._-]+$')
_RUN_NAME_SLUG_RE = re.compile(r'[^A-Za-z0-9_-]+')
_MAX_TOOL_OUTPUT_CHARS = 16000
_MAX_CANDIDATE_FILE_BYTES = 262144
_MAX_CANDIDATE_FILES = 200
_MAX_BODY_BYTES = 1024 * 1024
_SSE_POLL_SEC = 0.2
_SSE_HEARTBEAT_SEC = 15.0


class ConflictError(Exception):
    pass


def _safe_subpath(root: Path, rel: str) -> Path:
    if not isinstance(rel, str) or not rel or '\0' in rel or '\\' in rel:
        raise ValueError('Invalid relative path')
    if rel.startswith('/'):
        raise ValueError('Absolute paths are not allowed')
    rel_path = Path(rel)
    if rel_path.is_absolute() or any(part in ('', '.', '..') for part in rel_path.parts):
        raise ValueError('Path traversal is not allowed')
    root_resolved = root.resolve()
    candidate = (root_resolved / rel_path).resolve()
    if not candidate.is_relative_to(root_resolved):
        raise ValueError('Path escapes allowed root')
    return candidate


def _read_json_file(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _write_json_file(path: Path, payload: dict) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, indent=2) + '\n', encoding='utf-8')
    except OSError:
        pass


_EXC_LINE_RE = re.compile(r'^[A-Za-z0-9_.]+(?:Error|Exception):\s*.+$')
_LLAMA_PREFIX_RE = re.compile(r'^\d+\.\d+\.\d+\.\d+\s+[IWE]\s+\S+(?:\s+\S+)?:\s*')


def _extract_console_error(lines: list[str]) -> str | None:
    tail = [ln.strip() for ln in lines[-100:] if ln and ln.strip()]
    if not tail:
        return None

    exc_line: str | None = None
    detail_line: str | None = None
    saw_traceback = False

    for line in tail:
        if line.startswith('Traceback (most recent call last):'):
            saw_traceback = True
            continue
        if _EXC_LINE_RE.match(line):
            exc_line = line
            continue
        lower = line.lower()
        if (
            "couldn't bind" in lower
            or 'out of memory' in lower
            or 'exiting due to' in lower
            or line.startswith('[Duck Studio] Error:')
            or ' E srv' in line
        ):
            cleaned = _LLAMA_PREFIX_RE.sub('', line).strip()
            if cleaned and 'exiting due to' not in cleaned.lower():
                detail_line = cleaned
            elif detail_line is None:
                detail_line = cleaned

    if exc_line and detail_line and detail_line not in exc_line:
        msg = f'{exc_line} — {detail_line}'
    elif exc_line:
        msg = exc_line
    elif saw_traceback:
        msg = detail_line or tail[-1]
    elif detail_line:
        msg = detail_line
    else:
        return None

    if len(msg) > 260:
        return msg[:259] + '…'
    return msg


def _read_ndjson(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    items: list[dict] = []
    try:
        text = path.read_text(encoding='utf-8', errors='replace')
    except OSError:
        return []
    lines = text.splitlines()
    for idx, raw in enumerate(lines):
        stripped = raw.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except ValueError:
            # Safely skip an incomplete trailing line written concurrently.
            if idx == len(lines) - 1:
                break
            continue
        if isinstance(obj, dict):
            items.append(obj)
    return items


def _tail_ndjson(path: Path, offset: int) -> tuple[list[dict], int]:
    if not path.is_file():
        return [], offset
    try:
        size = path.stat().st_size
        if size <= offset:
            return [], offset
        with path.open('rb') as handle:
            handle.seek(offset)
            chunk = handle.read(size - offset)
    except OSError:
        return [], offset
    last_nl = chunk.rfind(b'\n')
    if last_nl < 0:
        return [], offset
    complete = chunk[:last_nl + 1]
    new_offset = offset + last_nl + 1
    items: list[dict] = []
    for raw in complete.decode('utf-8', errors='replace').splitlines():
        stripped = raw.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except ValueError:
            continue
        if isinstance(obj, dict):
            items.append(obj)
    return items, new_offset


def _tail_text_lines(path: Path, offset: int) -> tuple[list[str], int]:
    if not path.is_file():
        return [], offset
    try:
        size = path.stat().st_size
        if size <= offset:
            return [], offset
        with path.open('rb') as handle:
            handle.seek(offset)
            chunk = handle.read(size - offset)
    except OSError:
        return [], offset
    last_nl = chunk.rfind(b'\n')
    if last_nl < 0:
        return [], offset
    complete = chunk[:last_nl + 1]
    new_offset = offset + last_nl + 1
    lines = [line for line in complete.decode('utf-8', errors='replace').splitlines()]
    return lines, new_offset


def _tail_stderr(path: Path, limit: int = 4000) -> str:
    if not path.is_file():
        return ''
    try:
        with path.open('rb') as handle:
            size = handle.seek(0, os.SEEK_END)
            handle.seek(max(0, size - limit))
            return handle.read().decode('utf-8', errors='replace').strip()
    except OSError:
        return ''


def _extract_tool_result_text(result: object) -> tuple[str, bool]:
    if isinstance(result, str):
        text = result
    elif isinstance(result, dict) and isinstance(result.get('content'), list):
        parts: list[str] = []
        for item in result['content']:
            if isinstance(item, dict) and item.get('type') == 'text' and isinstance(item.get('text'), str):
                parts.append(item['text'])
            else:
                parts.append(json.dumps(item, ensure_ascii=False))
        text = '\n'.join(parts)
    elif result is None:
        text = ''
    else:
        text = json.dumps(result, ensure_ascii=False, indent=2)
    if len(text) > _MAX_TOOL_OUTPUT_CHARS:
        return text[:_MAX_TOOL_OUTPUT_CHARS] + '\n...[truncated]', True
    return text, False


def parse_worker_step(raw: dict, index: int) -> dict:
    event_type = str(raw.get('type') or 'unknown')
    if event_type == 'message_end':
        content = raw.get('content')
        thinking_parts: list[str] = []
        text_parts: list[str] = []
        tool_calls: list[dict] = []
        if isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                ptype = part.get('type')
                if ptype == 'thinking' and isinstance(part.get('thinking'), str) and part['thinking'].strip():
                    thinking_parts.append(part['thinking'])
                elif ptype == 'text' and isinstance(part.get('text'), str) and part['text'].strip():
                    text_parts.append(part['text'])
                elif ptype == 'toolCall':
                    tool_calls.append({
                        'id': part.get('id'),
                        'name': part.get('name'),
                        'arguments': part.get('arguments'),
                    })
        return {
            'index': index,
            'type': 'assistant_turn',
            'turn': raw.get('turn'),
            'stop_reason': raw.get('stop_reason'),
            'usage': normalize_usage(raw.get('usage')),
            'error': raw.get('error'),
            'thinking': '\n\n'.join(thinking_parts),
            'text': '\n\n'.join(text_parts),
            'tool_calls': tool_calls,
        }
    if event_type == 'tool_execution_start':
        return {
            'index': index,
            'type': 'tool_start',
            'toolCallId': raw.get('toolCallId'),
            'toolName': raw.get('toolName'),
            'args': raw.get('args'),
        }
    if event_type == 'tool_execution_end':
        result_text, truncated = _extract_tool_result_text(raw.get('result'))
        return {
            'index': index,
            'type': 'tool_end',
            'toolCallId': raw.get('toolCallId'),
            'toolName': raw.get('toolName'),
            'resultText': result_text,
            'isError': bool(raw.get('isError')),
            'durationMs': raw.get('durationMs'),
            'truncated': truncated,
        }
    if event_type == 'loop_redirect':
        details = {k: v for k, v in raw.items() if k not in ('type', 'turn')}
        return {
            'index': index,
            'type': 'loop_redirect',
            'turn': raw.get('turn'),
            'details': details,
        }
    if event_type == 'loop_handoff':
        return {
            'index': index,
            'type': 'loop_handoff',
            'turn': raw.get('turn'),
            'reason': raw.get('reason'),
        }
    if event_type == 'result':
        return {
            'index': index,
            'type': 'result',
            'success': bool(raw.get('success')),
            'task_id': raw.get('task_id'),
            'turns': raw.get('turns'),
            'context_tokens': raw.get('context_tokens'),
            'stop_reason': raw.get('stop_reason'),
            'loop_redirects': raw.get('loop_redirects', 0),
            'handoff': raw.get('handoff'),
            'usage': normalize_usage(raw.get('usage')),
            'error': raw.get('error'),
        }
    return {
        'index': index,
        'type': event_type,
        'raw': raw,
    }


def _attempt_sort_key(path: Path) -> tuple[int, str]:
    stem = path.stem
    if stem.startswith('worker-'):
        suffix = stem.removeprefix('worker-')
        if suffix.isdigit():
            return (0, f'{int(suffix):08d}')
    return (1, stem)


def _is_run_dir(path: Path) -> bool:
    if not path.is_dir():
        return False
    return any((path / marker).exists() for marker in _RUN_MARKERS)


def _is_memory_journal_file(path: Path) -> bool:
    if not path.is_file() or path.suffix != '.jsonl':
        return False
    try:
        with path.open('r', encoding='utf-8', errors='replace') as handle:
            for _ in range(10):
                line = handle.readline()
                if not line:
                    break
                stripped = line.strip()
                if not stripped:
                    continue
                obj = json.loads(stripped)
                return isinstance(obj, dict) and obj.get('record_type') in _MEMORY_RECORD_TYPES
    except (OSError, ValueError):
        return False
    return False


def _zero_usage_dict() -> dict[str, int]:
    return {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0}


def _add_usage_dict(target: dict[str, int], delta: dict[str, int]) -> None:
    for key in ('prompt_tokens', 'completion_tokens', 'total_tokens'):
        target[key] += int(delta.get(key, 0) or 0)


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
        self._active: dict | None = None
        self._history: dict[str, dict] = {}

    def active_run_id(self) -> str | None:
        with self._lock:
            if self._active is not None and self._active['process'].poll() is None:
                return self._active['run_id']
            return None

    def is_managed_active(self, run_id: str) -> bool:
        return self.active_run_id() == run_id

    def get_managed_state(self, run_id: str) -> dict | None:
        with self._lock:
            if self._active is not None and self._active['run_id'] == run_id:
                proc = self._active['process']
                return {
                    'run_id': run_id,
                    'backend': self._active.get('backend'),
                    'pid': proc.pid,
                    'active': proc.poll() is None,
                    'stopped': bool(self._active.get('stopped')),
                    'returncode': proc.poll(),
                    'started_at': self._active['started_at'],
                    'finished_at': self._active.get('finished_at'),
                    'error': self._active.get('error'),
                }
            return self._history.get(run_id)

    def _write_meta(self, run_id: str, run_dir: Path, payload: dict) -> None:
        _write_json_file(self.runs_dir / '.managed' / run_id / 'meta.json', payload)
        if run_dir.is_dir():
            _write_json_file(run_dir / 'managed.json', payload)

    def list_projects(self) -> list[dict]:
        projects: list[dict] = [
            {
                'id': 'checkout',
                'path': 'examples/checkout',
                'title': 'Checkout Demo',
                'brief': BRIEF,
                'default_check': f'{sys.executable} -I -B {EXAMPLE / "acceptance.py"} {{candidate}} -v',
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

    def _probe_health(self, url: str) -> dict:
        try:
            normalized = normalize_base_url(url)
        except ValueError as error:
            return {'url': url, 'healthy': False, 'port_in_use': False, 'error': str(error)}
        parts = urlsplit(normalized)
        health_url = f'{parts.scheme}://{parts.netloc}/health'
        port = parts.port or (443 if parts.scheme == 'https' else 80)
        host = parts.hostname or ''
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(health_url, timeout=0.5) as resp:
                return {
                    'url': normalized,
                    'health_url': health_url,
                    'healthy': resp.status == 200,
                    'port_in_use': True,
                    'status': resp.status,
                }
        except urllib.error.HTTPError as error:
            code = error.code
            error.close()
            return {'url': normalized, 'health_url': health_url, 'healthy': False, 'port_in_use': True, 'status': code}
        except (urllib.error.URLError, OSError, ValueError) as error:
            port_in_use = False
            if host in ('127.0.0.1', 'localhost', '::1'):
                bind_host = '127.0.0.1' if host == 'localhost' else host
                port_in_use = not is_loopback_port_available(port, bind_host)
            return {
                'url': normalized,
                'health_url': health_url,
                'healthy': False,
                'port_in_use': port_in_use,
                'error': str(error),
            }

    def check_servers(self, pi_url: str = 'http://127.0.0.1:8080',
                      planner_url: str = 'http://127.0.0.1:8082') -> dict:
        worker_model = self.repo_root / 'models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf'
        worker_bin = self.repo_root / '.tools/llama-b12110/llama-b12110/llama-server'
        planner_model = self.repo_root / 'models/inkling/Inkling-2-Mini-UD-Q4_K_XL.gguf'
        planner_bin = self.repo_root / '.tools/llama-unsloth-b12588/llama-server'
        local_worker_ready = worker_model.is_file() and worker_bin.is_file()
        local_planner_ready = planner_model.is_file() and planner_bin.is_file()
        return {
            'worker': self._probe_health(pi_url),
            'planner': self._probe_health(planner_url),
            'local_binaries': {
                'worker_ready': local_worker_ready,
                'planner_ready': local_planner_ready,
                'can_manage_servers': local_worker_ready and local_planner_ready,
            },
            'active_run_id': self.active_run_id(),
        }

    def start_run(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('Request body must be a JSON object')
        backend = str(payload.get('backend') or 'live').strip()
        if backend not in ('live', 'pi', 'scripted'):
            raise ValueError("backend must be one of 'live', 'pi', 'scripted'")

        workers = payload.get('workers', 4 if backend == 'scripted' else 1)
        if isinstance(workers, bool) or not isinstance(workers, int) or not 1 <= workers <= 4:
            raise ValueError('workers must be an integer between 1 and 4')

        rounds = payload.get('rounds', 3)
        if isinstance(rounds, bool) or not isinstance(rounds, int) or not 1 <= rounds <= 10:
            raise ValueError('rounds must be an integer between 1 and 10')

        raw_name = str(payload.get('run_name') or '').strip()
        if raw_name:
            slug = _RUN_NAME_SLUG_RE.sub('-', raw_name).strip('-').lower()[:40]
            if not slug:
                raise ValueError('run_name must contain alphanumeric characters')
        else:
            slug = f'{backend}-{uuid4().hex[:8]}'

        with self._lock:
            if self._active is not None and self._active['process'].poll() is None:
                raise ConflictError(f'Run {self._active["run_id"]!r} is already active')

            self.runs_dir.mkdir(parents=True, exist_ok=True)
            run_id = slug
            run_dir = self.runs_dir / run_id
            if run_dir.exists():
                run_id = f'{slug}-{uuid4().hex[:4]}'
                run_dir = self.runs_dir / run_id

            # Workspace.__init__ requires --out not to exist yet, so store
            # launcher brief & console log in .managed/<run_id>/ while running.
            managed_dir = self.runs_dir / '.managed' / run_id
            managed_dir.mkdir(parents=True, exist_ok=True)

            cmd = [
                sys.executable, '-u', '-m', 'house',
                '--backend', backend,
                '--out', str(run_dir),
                '--workers', str(workers),
                '--rounds', str(rounds),
            ]

            if backend == 'scripted':
                if payload.get('rework'):
                    cmd.append('--rework')
            else:
                pi_url = normalize_base_url(str(payload.get('pi_url') or 'http://127.0.0.1:8080'))
                pi_model = str(payload.get('pi_model') or 'Nanbeige4.2-3B').strip()
                if not pi_model:
                    raise ValueError('pi_model must not be empty')
                pi_context = int(payload.get('pi_context') or 32768)
                pi_max_tokens = int(payload.get('pi_max_tokens') or 8192)
                if not (0 < pi_max_tokens < pi_context):
                    raise ValueError('pi_max_tokens must be positive and smaller than pi_context')
                cmd.extend([
                    '--pi-url', pi_url,
                    '--pi-model', pi_model,
                    '--pi-context', str(pi_context),
                    '--pi-max-tokens', str(pi_max_tokens),
                ])
                if payload.get('pi_max_turns') is not None:
                    max_turns = int(payload['pi_max_turns'])
                    if max_turns < 1:
                        raise ValueError('pi_max_turns must be positive')
                    cmd.extend(['--pi-max-turns', str(max_turns)])
                if payload.get('resume_sessions') is False:
                    cmd.append('--no-resume')
                if payload.get('allow_exec') is False:
                    cmd.append('--no-worker-exec')

            if backend == 'live':
                planner_url = normalize_base_url(str(payload.get('planner_url') or 'http://127.0.0.1:8082'))
                planner_model = str(payload.get('planner_model') or 'inkling-2-mini').strip()
                if not planner_model:
                    raise ValueError('planner_model must not be empty')
                planner_context = int(payload.get('planner_context') or 32768)
                planner_max_tokens = int(payload.get('planner_max_tokens') or 8192)
                if not (0 < planner_max_tokens < planner_context):
                    raise ValueError('planner_max_tokens must be positive and smaller than planner_context')
                cmd.extend([
                    '--planner-url', planner_url,
                    '--planner-model', planner_model,
                    '--planner-context', str(planner_context),
                    '--planner-max-tokens', str(planner_max_tokens),
                ])
                if self.roster_path.is_file():
                    cmd.extend(['--roster', str(self.roster_path)])

                brief_text = payload.get('brief')
                if isinstance(brief_text, str) and brief_text.strip():
                    brief_file = managed_dir / 'brief.md'
                    brief_file.write_text(brief_text.strip() + '\n', encoding='utf-8')
                    cmd.extend(['--brief', str(brief_file)])

                seed_rel = payload.get('seed')
                if isinstance(seed_rel, str) and seed_rel.strip():
                    seed_path = _safe_subpath(self.repo_root, seed_rel.strip())
                    if not seed_path.is_dir():
                        raise ValueError(f'Seed directory not found: {seed_rel}')
                    cmd.extend(['--seed', str(seed_path)])

                check_cmd = payload.get('check_command')
                if isinstance(check_cmd, str) and check_cmd.strip():
                    cmd.extend(['--check', check_cmd.strip()])

                if payload.get('manage_servers'):
                    cmd.append('--manage-servers')
                if payload.get('dspark') is False:
                    cmd.append('--no-dspark')
                if payload.get('personas') is False:
                    cmd.append('--no-personas')
                if payload.get('office_chat') is False:
                    cmd.append('--no-office-chat')
                if payload.get('peer_review') is False:
                    cmd.append('--no-peer-review')
                if payload.get('peer_debate') is False:
                    cmd.append('--no-peer-debate')
                if payload.get('resolve_conflicts') is False:
                    cmd.append('--no-resolve-conflicts')
                if payload.get('escalate_with_planner'):
                    cmd.append('--escalate-with-planner')

                use_memory = payload.get('use_memory', True)
                if use_memory:
                    memory_journal = payload.get('memory_journal')
                    if isinstance(memory_journal, str) and memory_journal.strip():
                        mem_path = _safe_subpath(self.runs_dir, memory_journal.strip())
                    else:
                        mem_path = self.default_memory_path
                    cmd.extend(['--memory', str(mem_path)])
                project_name = payload.get('project_name')
                if isinstance(project_name, str) and project_name.strip():
                    cmd.extend(['--project', project_name.strip()])
                if payload.get('memory_reflection') is False:
                    cmd.append('--no-memory-reflection')

            console_path = managed_dir / 'console.log'
            log_file = console_path.open('wb')
            env = {**os.environ, 'PYTHONUNBUFFERED': '1'}
            started_at = time.time()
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

            entry = {
                'run_id': run_id,
                'backend': backend,
                'run_dir': run_dir,
                'console_path': console_path,
                'process': process,
                'log_file': log_file,
                'command': cmd,
                'started_at': started_at,
                'finished_at': None,
                'returncode': None,
                'stopped': False,
                'error': None,
                'finalized': threading.Event(),
            }
            self._write_meta(run_id, run_dir, {
                'run_id': run_id,
                'backend': backend,
                'pid': process.pid,
                'active': True,
                'stopped': False,
                'returncode': None,
                'started_at': started_at,
                'finished_at': None,
                'error': None,
            })
            self._active = entry

            waiter = threading.Thread(
                target=self._wait_for_process,
                args=(entry,),
                name=f'run-waiter-{run_id}',
                daemon=True,
            )
            waiter.start()

            return {
                'run_id': run_id,
                'pid': process.pid,
                'started_at': started_at,
                'command': cmd,
            }

    def _wait_for_process(self, entry: dict) -> None:
        proc: subprocess.Popen = entry['process']
        try:
            code = proc.wait()
        finally:
            try:
                entry['log_file'].close()
            except OSError:
                pass
        with self._lock:
            stopped = bool(entry.get('stopped'))
        run_id: str = entry['run_id']
        run_dir: Path = entry['run_dir']
        console_path: Path = entry['console_path']
        if stopped:
            try:
                with console_path.open('ab') as handle:
                    handle.write(b'\n[Duck Studio] Run stopped by user.\n')
                    handle.flush()
            except OSError:
                pass
        err: str | None = None
        if stopped:
            err = 'Run stopped by user.'
        elif code != 0:
            try:
                lines = console_path.read_text(encoding='utf-8', errors='replace').splitlines()
            except OSError:
                lines = []
            err = _extract_console_error(lines) or f'Process exited with status {code}'

        if run_dir.is_dir() and console_path.is_file():
            try:
                (run_dir / 'console.log').write_bytes(console_path.read_bytes())
            except OSError:
                pass

        finished_at = time.time()
        meta = {
            'run_id': run_id,
            'backend': entry.get('backend'),
            'pid': proc.pid,
            'active': False,
            'stopped': stopped,
            'returncode': code,
            'started_at': entry['started_at'],
            'finished_at': finished_at,
            'error': err,
        }
        self._write_meta(run_id, run_dir, meta)

        with self._lock:
            entry['returncode'] = code
            entry['finished_at'] = finished_at
            entry['error'] = err
            self._history[run_id] = meta
            if self._active is entry:
                self._active = None
        entry['finalized'].set()

    def stop_run(self, run_id: str) -> dict:
        with self._lock:
            entry = self._active if self._active and self._active['run_id'] == run_id else None
            if entry is not None:
                entry['stopped'] = True
                entry['error'] = 'Run stopped by user.'
        if entry is None:
            raise FileNotFoundError(f'Run {run_id!r} is not currently active')
        proc: subprocess.Popen = entry['process']
        if proc.poll() is None:
            try:
                if os.name == 'posix':
                    os.killpg(proc.pid, signal.SIGTERM)
                else:
                    proc.terminate()
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=10.0)
            except subprocess.TimeoutExpired:
                try:
                    if os.name == 'posix':
                        os.killpg(proc.pid, signal.SIGKILL)
                    else:
                        proc.kill()
                except ProcessLookupError:
                    pass
                proc.wait(timeout=2.0)
        entry['finalized'].wait(timeout=2.0)
        code = entry.get('returncode') if entry.get('returncode') is not None else proc.poll()
        return {'run_id': run_id, 'stopped': True, 'returncode': code}


class RunStore:
    def __init__(
        self,
        runs_dir: Path,
        roster_path: Path,
        default_memory_path: Path,
        run_manager: RunManager | None = None,
    ):
        self.runs_dir = Path(runs_dir).resolve()
        self.roster_path = Path(roster_path).resolve()
        self.default_memory_path = Path(default_memory_path).resolve()
        self.run_manager = run_manager

    def resolve_run_dir(self, run_id: str) -> Path:
        run_dir = _safe_subpath(self.runs_dir, run_id)
        active = self.run_manager is not None and self.run_manager.is_managed_active(run_id)
        if active:
            return run_dir
        if not run_dir.is_dir() or not _is_run_dir(run_dir):
            raise FileNotFoundError(f'Run not found: {run_id}')
        return run_dir

    def discover_run_ids(self) -> list[str]:
        if not self.runs_dir.is_dir():
            return []
        found: list[str] = []
        seen: set[str] = set()
        active_id = self.run_manager.active_run_id() if self.run_manager else None
        for entry in sorted(self.runs_dir.iterdir()):
            if not entry.is_dir() or entry.name.startswith('.'):
                continue
            rel = entry.name
            if _is_run_dir(entry) or rel == active_id:
                found.append(rel)
                seen.add(rel)
                continue
            # Support nested compare arms (e.g. runs/eval-v2-compare/with-personas)
            for child in sorted(entry.iterdir()):
                if child.is_dir() and not child.name.startswith('.') and _is_run_dir(child):
                    cid = f'{rel}/{child.name}'
                    found.append(cid)
                    seen.add(cid)
        if active_id and active_id not in seen:
            found.append(active_id)
        return found

    def _compute_run_mtime(self, run_dir: Path, run_id: str) -> float:
        mtimes = [time.time()] if not run_dir.exists() else [run_dir.stat().st_mtime]
        for rel in ('report.json', 'events.jsonl', 'llm-calls.ndjson', 'console.log'):
            p = run_dir / rel
            if p.exists():
                mtimes.append(p.stat().st_mtime)
        managed_console = self.runs_dir / '.managed' / run_id / 'console.log'
        if managed_console.exists():
            mtimes.append(managed_console.stat().st_mtime)
        worker_logs = run_dir / 'worker-logs'
        if worker_logs.is_dir():
            for wf in worker_logs.glob('worker-*.ndjson'):
                mtimes.append(wf.stat().st_mtime)
        return max(mtimes)

    def _extract_tasks_from_events(self, events: list[dict]) -> list[dict]:
        for ev in events:
            if ev.get('type') == 'plan_created' and isinstance(ev.get('data'), dict):
                tasks = ev['data'].get('tasks')
                if isinstance(tasks, list):
                    return tasks
        return []

    def _extract_criteria_from_events(self, events: list[dict]) -> list[str]:
        for ev in events:
            if ev.get('type') == 'plan_created' and isinstance(ev.get('data'), dict):
                criteria = ev['data'].get('acceptance_criteria')
                if isinstance(criteria, list):
                    return [str(c) for c in criteria]
        return []

    def _resolve_attempts(self, run_dir: Path, report: dict | None, events: list[dict]) -> list[dict]:
        logs_dir = run_dir / 'worker-logs'
        report_attempts_by_stem: dict[str, dict] = {}
        if report and isinstance(report.get('attempts'), list):
            for att in report['attempts']:
                if isinstance(att, dict) and isinstance(att.get('stdout'), str):
                    report_attempts_by_stem[Path(att['stdout']).stem] = att

        tasks = report.get('tasks') if report and isinstance(report.get('tasks'), list) else self._extract_tasks_from_events(events)
        owner_by_task: dict[str, str] = {}
        for t in tasks:
            if isinstance(t, dict) and isinstance(t.get('id'), str) and isinstance(t.get('owner'), str):
                owner_by_task[t['id']] = t['owner']

        # Match chronological task_started / task_completed / task_failed events
        started_events = [ev for ev in events if ev.get('type') == 'task_started']
        ended_events = [ev for ev in events if ev.get('type') in ('task_completed', 'task_failed')]
        started_by_task: dict[str, list[dict]] = {}
        ended_by_task: dict[str, list[dict]] = {}
        for ev in started_events:
            if isinstance(ev.get('task_id'), str):
                started_by_task.setdefault(ev['task_id'], []).append(ev)
        for ev in ended_events:
            if isinstance(ev.get('task_id'), str):
                ended_by_task.setdefault(ev['task_id'], []).append(ev)
        task_occ_cursor: dict[str, int] = {}

        ndjson_files = sorted(logs_dir.glob('worker-*.ndjson'), key=_attempt_sort_key) if logs_dir.is_dir() else []
        attempts: list[dict] = []
        for idx, log_path in enumerate(ndjson_files):
            attempt_id = log_path.stem
            meta = _read_json_file(logs_dir / f'{attempt_id}.meta.json') or {}
            rep_att = report_attempts_by_stem.get(attempt_id) or {}

            raw_steps = _read_ndjson(log_path)
            result_step = next((s for s in reversed(raw_steps) if s.get('type') == 'result'), None)

            task_id = (
                meta.get('task_id')
                or rep_att.get('task_id')
                or (result_step.get('task_id') if result_step else None)
                or (started_events[idx].get('task_id') if idx < len(started_events) else None)
            )
            agent_id = meta.get('agent_id') or rep_att.get('agent_id')
            if not agent_id and isinstance(task_id, str):
                occ_idx = task_occ_cursor.get(task_id, 0)
                t_starts = started_by_task.get(task_id, [])
                if occ_idx < len(t_starts):
                    agent_id = t_starts[occ_idx].get('agent_id')
                if not agent_id:
                    agent_id = owner_by_task.get(task_id)

            started_sec = None
            ended_sec = None
            round_num = None
            if isinstance(task_id, str):
                occ_idx = task_occ_cursor.get(task_id, 0)
                task_occ_cursor[task_id] = occ_idx + 1
                t_starts = started_by_task.get(task_id, [])
                t_ends = ended_by_task.get(task_id, [])
                if occ_idx < len(t_starts):
                    started_sec = t_starts[occ_idx].get('seconds')
                    round_num = t_starts[occ_idx].get('round')
                if occ_idx < len(t_ends):
                    ended_sec = t_ends[occ_idx].get('seconds')

            status = rep_att.get('status')
            if not status:
                if result_step is not None:
                    status = 'completed' if result_step.get('success') and not result_step.get('handoff') else 'failed'
                else:
                    status = 'running'

            turns = rep_att.get('turns')
            if turns is None and result_step is not None:
                turns = result_step.get('turns')
            if turns is None:
                turns = sum(1 for s in raw_steps if s.get('type') == 'message_end')

            usage = rep_att.get('usage')
            if usage is None and result_step is not None and isinstance(result_step.get('usage'), dict):
                usage = normalize_usage(result_step['usage'])

            error = rep_att.get('error')
            if error is None and result_step is not None:
                error = result_step.get('error')

            handoff = rep_att.get('handoff')
            if handoff is None and result_step is not None:
                handoff = result_step.get('handoff')

            stderr_path = logs_dir / f'{attempt_id}.stderr.log'
            attempts.append({
                'attempt_id': attempt_id,
                'task_id': task_id,
                'agent_id': agent_id,
                'round': round_num,
                'started_seconds': started_sec,
                'ended_seconds': ended_sec,
                'status': status,
                'turns': turns,
                'usage': normalize_usage(usage) if usage is not None else None,
                'error': error,
                'handoff': handoff,
                'step_count': len(raw_steps),
                'log_available': True,
                'stderr_tail': _tail_stderr(stderr_path),
            })

        # Fallback if report.json mentions attempts without ndjson files on disk
        if not attempts and report and isinstance(report.get('attempts'), list):
            for idx, att in enumerate(report['attempts']):
                if not isinstance(att, dict):
                    continue
                stdout_str = att.get('stdout') or ''
                attempt_id = Path(stdout_str).stem if stdout_str else f'worker-{idx + 1}'
                attempts.append({
                    'attempt_id': attempt_id,
                    'task_id': att.get('task_id'),
                    'agent_id': att.get('agent_id'),
                    'round': None,
                    'started_seconds': None,
                    'ended_seconds': None,
                    'status': att.get('status') or 'unknown',
                    'turns': att.get('turns', 0),
                    'usage': normalize_usage(att.get('usage')) if att.get('usage') else None,
                    'error': att.get('error'),
                    'handoff': att.get('handoff'),
                    'step_count': 0,
                    'log_available': False,
                    'stderr_tail': '',
                })
        return attempts

    def _compute_usage_from_logs(self, attempts: list[dict], llm_calls: list[dict]) -> dict:
        total = _zero_usage_dict()
        by_phase: dict[str, dict[str, int]] = {}
        by_agent: dict[str, dict[str, int]] = {}
        for att in attempts:
            u = att.get('usage')
            if isinstance(u, dict):
                _add_usage_dict(total, u)
                _add_usage_dict(by_phase.setdefault('work', _zero_usage_dict()), u)
                if att.get('agent_id'):
                    _add_usage_dict(by_agent.setdefault(att['agent_id'], _zero_usage_dict()), u)
        for call in llm_calls:
            raw_u = call.get('usage')
            if isinstance(raw_u, dict):
                u = normalize_usage(raw_u)
                _add_usage_dict(total, u)
                phase = str(call.get('phase') or 'llm')
                _add_usage_dict(by_phase.setdefault(phase, _zero_usage_dict()), u)
                if call.get('agent_id'):
                    _add_usage_dict(by_agent.setdefault(call['agent_id'], _zero_usage_dict()), u)
        return {'total': total, 'by_phase': by_phase, 'by_agent': by_agent}

    def get_managed_meta(self, run_id: str, run_dir: Path) -> dict | None:
        if self.run_manager is not None:
            live_meta = self.run_manager.get_managed_state(run_id)
            if live_meta is not None:
                return live_meta
        direct = _read_json_file(run_dir / 'managed.json')
        if direct is not None:
            return direct
        return _read_json_file(self.runs_dir / '.managed' / run_id / 'meta.json')

    def get_run_summary(self, run_id: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        report = _read_json_file(run_dir / 'report.json')
        events = _read_ndjson(run_dir / 'events.jsonl')
        llm_path = run_dir / 'llm-calls.ndjson'
        has_llm_calls = llm_path.is_file()
        has_events = (run_dir / 'events.jsonl').is_file()
        worker_logs_dir = run_dir / 'worker-logs'
        has_worker_logs = worker_logs_dir.is_dir() and any(worker_logs_dir.glob('worker-*.ndjson'))
        is_live_managed = self.run_manager is not None and self.run_manager.is_managed_active(run_id)
        managed = self.get_managed_meta(run_id, run_dir)
        mtime = self._compute_run_mtime(run_dir, run_id)

        finished_ev = next((ev for ev in reversed(events) if ev.get('type') == 'run_finished'), None)
        error: str | None = None
        if is_live_managed:
            status = 'running'
            success = None
        elif report is not None:
            status = str(report.get('status') or ('accepted' if report.get('success') else 'finished'))
            success = report.get('success')
            err_val = report.get('error')
            error = str(err_val) if isinstance(err_val, str) and err_val.strip() else None
        elif finished_ev is not None and isinstance(finished_ev.get('data'), dict):
            status = str(finished_ev['data'].get('status') or 'finished')
            success = finished_ev['data'].get('success')
        else:
            console_lines = self.get_console_lines(run_id, limit=120)
            console_err = _extract_console_error(console_lines)
            if managed and managed.get('stopped'):
                status = 'stopped'
                success = False
                error = managed.get('error') or 'Run stopped by user.'
            elif any('[Duck Studio] Run stopped by user.' in ln for ln in console_lines):
                status = 'stopped'
                success = False
                error = 'Run stopped by user.'
            elif managed and managed.get('active') is False and managed.get('returncode') is not None:
                status = 'crashed'
                success = False
                error = managed.get('error') or console_err or f"Process exited with status {managed['returncode']}"
            elif console_err:
                status = 'crashed'
                success = False
                error = console_err
            elif (time.time() - mtime) > 60.0:
                status = 'interrupted'
                success = False
                error = 'Run ended before completing (no report.json).'
            else:
                status = 'in_progress'
                success = None

        brief = ''
        if report and isinstance(report.get('brief'), str):
            brief = report['brief']
        else:
            for bpath in (run_dir / 'brief.md', self.runs_dir / '.managed' / run_id / 'brief.md'):
                if bpath.is_file():
                    try:
                        brief = bpath.read_text(encoding='utf-8', errors='replace').strip()
                        break
                    except OSError:
                        pass

        backend = (
            (report.get('backend') if report else None)
            or (managed.get('backend') if managed else None)
            or ('live' if (has_events or has_llm_calls) else ('pi' if has_worker_logs else 'scripted'))
        )

        rounds = report.get('rounds') if report else None
        if rounds is None:
            event_rounds = [ev.get('round') for ev in events if isinstance(ev.get('round'), int)]
            rounds = max(event_rounds) if event_rounds else 0

        seconds = report.get('seconds') if report else None
        if seconds is None and events:
            seconds = events[-1].get('seconds')

        tasks = (report.get('tasks') if report and isinstance(report.get('tasks'), list)
                 else self._extract_tasks_from_events(events))
        completed_tasks = {
            ev.get('task_id') for ev in events
            if ev.get('type') == 'task_completed' and isinstance(ev.get('task_id'), str)
        }
        tasks_completed = len(tasks) if success is True and tasks else len(completed_tasks)

        memory_journal = report.get('memory_journal') if report and isinstance(report.get('memory_journal'), str) else None
        has_memory = bool(memory_journal)

        usage = report.get('usage') if report and isinstance(report.get('usage'), dict) else None
        if usage is None and finished_ev and isinstance(finished_ev.get('data'), dict) and isinstance(finished_ev['data'].get('usage'), dict):
            usage = {'total': normalize_usage(finished_ev['data']['usage']), 'by_phase': {}, 'by_agent': {}}

        return {
            'id': run_id,
            'name': run_id,
            'status': status,
            'success': success,
            'error': error,
            'backend': backend,
            'brief': brief,
            'rounds': rounds,
            'seconds': seconds,
            'event_count': len(events),
            'has_events': has_events,
            'has_llm_calls': has_llm_calls,
            'has_worker_logs': has_worker_logs,
            'has_report': report is not None,
            'has_memory': has_memory,
            'memory_journal': memory_journal,
            'tasks_total': len(tasks),
            'tasks_completed': tasks_completed,
            'usage': usage,
            'personas': report.get('personas') if report else None,
            'mtime': mtime,
            'is_live_managed': is_live_managed,
        }

    def list_runs(self) -> list[dict]:
        summaries: list[dict] = []
        for run_id in self.discover_run_ids():
            try:
                summaries.append(self.get_run_summary(run_id))
            except (OSError, ValueError, FileNotFoundError):
                continue
        summaries.sort(key=lambda item: (1 if item['is_live_managed'] else 0, item['mtime']), reverse=True)
        return summaries

    def list_candidate_files(self, run_id: str) -> list[dict]:
        run_dir = self.resolve_run_dir(run_id)
        candidate_dir = run_dir / 'candidate'
        if not candidate_dir.is_dir():
            return []
        files: list[dict] = []
        for root_dir, dirnames, filenames in os.walk(candidate_dir):
            dirnames[:] = sorted(d for d in dirnames if d not in ('.git', '__pycache__', 'node_modules'))
            for fname in sorted(filenames):
                if fname == '.git' or fname.endswith('.pyc'):
                    continue
                full = Path(root_dir) / fname
                if not full.is_file():
                    continue
                rel = full.relative_to(candidate_dir).as_posix()
                try:
                    size = full.stat().st_size
                except OSError:
                    size = 0
                files.append({'path': rel, 'size': size})
                if len(files) >= _MAX_CANDIDATE_FILES:
                    return files
        return files

    def read_candidate_file(self, run_id: str, rel_path: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        candidate_dir = run_dir / 'candidate'
        if not candidate_dir.is_dir():
            raise FileNotFoundError('Candidate directory not found')
        file_path = _safe_subpath(candidate_dir, rel_path)
        if '.git' in Path(rel_path).parts:
            raise ValueError('Cannot inspect .git directory')
        if not file_path.is_file():
            raise FileNotFoundError(f'File not found: {rel_path}')
        size = file_path.stat().st_size
        with file_path.open('rb') as handle:
            raw = handle.read(_MAX_CANDIDATE_FILE_BYTES)
        truncated = size > _MAX_CANDIDATE_FILE_BYTES
        content = raw.decode('utf-8', errors='replace')
        return {
            'path': rel_path,
            'size': size,
            'truncated': truncated,
            'content': content,
        }

    def console_log_path(self, run_id: str, run_dir: Path) -> Path:
        direct = run_dir / 'console.log'
        if direct.is_file():
            return direct
        managed = self.runs_dir / '.managed' / run_id / 'console.log'
        return managed

    def get_console_lines(self, run_id: str, limit: int = 500) -> list[str]:
        run_dir = self.resolve_run_dir(run_id)
        console_path = self.console_log_path(run_id, run_dir)
        if not console_path.is_file():
            return []
        try:
            lines = console_path.read_text(encoding='utf-8', errors='replace').splitlines()
        except OSError:
            return []
        return lines[-limit:] if limit > 0 else lines

    def get_run_detail(self, run_id: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        summary = self.get_run_summary(run_id)
        report = _read_json_file(run_dir / 'report.json')
        events = _read_ndjson(run_dir / 'events.jsonl')
        attempts = self._resolve_attempts(run_dir, report, events)
        llm_calls = _read_ndjson(run_dir / 'llm-calls.ndjson')
        if summary.get('usage') is None and (attempts or llm_calls):
            summary['usage'] = self._compute_usage_from_logs(attempts, llm_calls)

        roster_list = report.get('roster') if report and isinstance(report.get('roster'), list) else None
        if roster_list is None:
            try:
                roster_list = load_roster(self.roster_path).to_dict()
            except (OSError, ValueError):
                roster_list = []

        tasks = (report.get('tasks') if report and isinstance(report.get('tasks'), list)
                 else self._extract_tasks_from_events(events))
        criteria = (report.get('acceptance_criteria') if report and isinstance(report.get('acceptance_criteria'), list)
                    else self._extract_criteria_from_events(events))

        return {
            'summary': summary,
            'report': report,
            'roster': roster_list,
            'tasks': tasks,
            'acceptance_criteria': criteria,
            'events': events,
            'attempts': attempts,
            'llm_calls_count': len(llm_calls),
            'console_lines': self.get_console_lines(run_id),
            'candidate_files': self.list_candidate_files(run_id),
            'is_live': summary['is_live_managed'] or summary['status'] in ('running', 'in_progress'),
            'managed': self.run_manager.get_managed_state(run_id) if self.run_manager else None,
        }

    def get_llm_calls(
        self,
        run_id: str,
        *,
        agent_id: str | None = None,
        phase: str | None = None,
        task_id: str | None = None,
        since_seq: int = 0,
        include_prompts: bool = False,
    ) -> list[dict]:
        run_dir = self.resolve_run_dir(run_id)
        entries = _read_ndjson(run_dir / 'llm-calls.ndjson')
        filtered: list[dict] = []
        for entry in entries:
            seq = entry.get('seq')
            if isinstance(seq, int) and seq <= since_seq:
                continue
            if agent_id and entry.get('agent_id') != agent_id:
                continue
            if phase and entry.get('phase') != phase:
                continue
            if task_id and entry.get('task_id') != task_id:
                continue
            item = dict(entry)
            item['has_messages'] = isinstance(item.get('messages'), list) and len(item['messages']) > 0
            if not include_prompts:
                item.pop('messages', None)
            filtered.append(item)
        return filtered

    def get_llm_call_detail(self, run_id: str, seq: int) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        for entry in _read_ndjson(run_dir / 'llm-calls.ndjson'):
            if entry.get('seq') == seq:
                item = dict(entry)
                item['has_messages'] = isinstance(item.get('messages'), list) and len(item['messages']) > 0
                return item
        raise FileNotFoundError(f'LLM call seq={seq} not found')

    def _annotate_step_timestamps(self, steps: list[dict], attempt: dict) -> list[dict]:
        start = attempt.get('started_seconds')
        end = attempt.get('ended_seconds')
        if not isinstance(start, (int, float)):
            return steps
        if not isinstance(end, (int, float)) or end < start:
            end = start
        n = len(steps)
        annotated: list[dict] = []
        for idx, step in enumerate(steps):
            copy = dict(step)
            frac = ((idx + 1) / n) if n > 0 else 1.0
            copy['seconds'] = round(start + (end - start) * frac, 3)
            annotated.append(copy)
        return annotated

    def get_worker_logs(self, run_id: str) -> list[dict]:
        run_dir = self.resolve_run_dir(run_id)
        report = _read_json_file(run_dir / 'report.json')
        events = _read_ndjson(run_dir / 'events.jsonl')
        return self._resolve_attempts(run_dir, report, events)

    def get_worker_log_detail(self, run_id: str, attempt_id: str) -> dict:
        if not _SAFE_SEGMENT_RE.fullmatch(attempt_id):
            raise ValueError('Invalid attempt_id')
        run_dir = self.resolve_run_dir(run_id)
        log_path = _safe_subpath(run_dir, f'worker-logs/{attempt_id}.ndjson')
        if not log_path.is_file():
            raise FileNotFoundError(f'Worker log not found: {attempt_id}')
        report = _read_json_file(run_dir / 'report.json')
        events = _read_ndjson(run_dir / 'events.jsonl')
        attempts = self._resolve_attempts(run_dir, report, events)
        attempt = next((a for a in attempts if a['attempt_id'] == attempt_id), None)
        if attempt is None:
            attempt = {'attempt_id': attempt_id, 'task_id': None, 'agent_id': None, 'status': 'unknown'}
        raw_steps = _read_ndjson(log_path)
        steps = [parse_worker_step(raw, idx) for idx, raw in enumerate(raw_steps)]
        steps = self._annotate_step_timestamps(steps, attempt)
        return {
            'attempt': attempt,
            'steps': steps,
        }

    def get_agent_trace(self, run_id: str, agent_id: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        report = _read_json_file(run_dir / 'report.json')
        events = _read_ndjson(run_dir / 'events.jsonl')
        attempts = [
            att for att in self._resolve_attempts(run_dir, report, events)
            if att.get('agent_id') == agent_id
        ]
        detailed_attempts: list[dict] = []
        for att in attempts:
            log_path = run_dir / 'worker-logs' / f'{att["attempt_id"]}.ndjson'
            steps: list[dict] = []
            if log_path.is_file():
                raw_steps = _read_ndjson(log_path)
                steps = [parse_worker_step(raw, idx) for idx, raw in enumerate(raw_steps)]
                steps = self._annotate_step_timestamps(steps, att)
            detailed_attempts.append({**att, 'steps': steps})

        llm_calls = self.get_llm_calls(run_id, agent_id=agent_id, include_prompts=False)
        agent_events = [
            ev for ev in events
            if ev.get('type') not in ('colleague_status', 'message_observed')
            and (ev.get('agent_id') == agent_id or agent_id in (ev.get('audience') or ()))
        ]
        return {
            'agent_id': agent_id,
            'attempts': detailed_attempts,
            'llm_calls': llm_calls,
            'events': agent_events,
        }

    def discover_memory_journals(self) -> list[dict]:
        journals: list[dict] = []
        seen_resolved: set[Path] = set()
        candidates: list[tuple[str, Path]] = []

        if self.default_memory_path.is_file():
            try:
                rel_id = self.default_memory_path.resolve().relative_to(self.runs_dir).as_posix()
            except ValueError:
                rel_id = self.default_memory_path.name
            candidates.append((rel_id, self.default_memory_path))

        if self.runs_dir.is_dir():
            for p in sorted(self.runs_dir.glob('*.jsonl')):
                if _is_memory_journal_file(p):
                    candidates.append((p.name, p))
            for sub in sorted(self.runs_dir.iterdir()):
                if sub.is_dir() and not sub.name.startswith('.'):
                    for p in sorted(sub.glob('*.jsonl')):
                        if _is_memory_journal_file(p):
                            candidates.append((f'{sub.name}/{p.name}', p))

        for jid, path in candidates:
            resolved = path.resolve()
            if resolved in seen_resolved:
                continue
            seen_resolved.add(resolved)
            st = path.stat()
            journals.append({
                'id': jid,
                'name': path.name,
                'path': str(path),
                'size': st.st_size,
                'mtime': st.st_mtime,
            })
        return journals

    def _resolve_memory_path(self, journal_ref: str | None) -> Path:
        if not journal_ref:
            if self.default_memory_path.is_file():
                return self.default_memory_path
            discovered = self.discover_memory_journals()
            if discovered:
                return Path(discovered[0]['path'])
            return self.default_memory_path

        cleaned = journal_ref.strip()
        if cleaned == str(self.default_memory_path) or cleaned == self.default_memory_path.name:
            if self.default_memory_path.is_file() or cleaned == str(self.default_memory_path):
                return self.default_memory_path
        if Path(cleaned).is_absolute():
            candidate = Path(cleaned).resolve()
            if candidate.is_relative_to(self.runs_dir):
                cleaned = candidate.relative_to(self.runs_dir).as_posix()
            else:
                raise ValueError('Memory journal path escapes allowed directory')
        # Accept repo-relative "runs/foo.jsonl" or runs-relative "foo.jsonl"
        if cleaned.startswith('runs/'):
            cleaned = cleaned.removeprefix('runs/')
        return _safe_subpath(self.runs_dir, cleaned)

    def get_memory(
        self,
        journal_ref: str | None = None,
        *,
        replay_until: int | None = None,
        agent_id: str | None = None,
    ) -> dict:
        available = self.discover_memory_journals()
        target = self._resolve_memory_path(journal_ref)
        if not target.is_file():
            return {
                'path': str(target),
                'name': target.name,
                'exists': False,
                'available_journals': available,
                'max_record_id': 0,
                'replay_until': replay_until,
                'stats': {'events': 0, 'observers': 0, 'relationships': 0, 'recollections': 0, 'open': 0, 'resolved': 0},
                'by_agent': {},
            }

        max_record_id = 0
        try:
            with target.open('r', encoding='utf-8', errors='replace') as handle:
                for raw in handle:
                    stripped = raw.strip()
                    if not stripped:
                        continue
                    try:
                        obj = json.loads(stripped)
                        if isinstance(obj, dict) and isinstance(obj.get('id'), int):
                            max_record_id = max(max_record_id, obj['id'])
                    except ValueError:
                        continue
        except OSError:
            pass

        journal = MemoryJournal(target)
        if replay_until is not None:
            journal.rebuild(replay_until=replay_until)

        observers = sorted(
            set(journal._observed) | set(journal.recollections) | {obs for obs, _ in journal.relationships}
        )
        if agent_id:
            observers = [obs for obs in observers if obs == agent_id] or [agent_id]

        def rec_dict(rec) -> dict:
            return {
                'id': rec.id,
                'observer': rec.observer,
                'coworker': rec.coworker,
                'project': rec.project,
                'run_id': rec.run_id,
                'event_ids': list(rec.event_ids),
                'kind': rec.kind,
                'status': rec.status,
                'summary': rec.summary,
                'technical_delta': rec.technical_delta,
                'comfort_delta': rec.comfort_delta,
            }

        by_agent: dict[str, dict] = {}
        total_recs = 0
        open_recs = 0
        total_rels = 0
        for obs in observers:
            obs_ids = journal._observed.get(obs, set())
            proc_ids = journal._processed.get(obs, set())
            recs = [rec_dict(r) for r in journal.recollections.get(obs, ())]
            rels = []
            for (o, _cw), rel in sorted(journal.relationships.items(), key=lambda item: item[0][1]):
                if o != obs:
                    continue
                rels.append({
                    'coworker': rel.coworker,
                    'technical_score': rel.technical_score,
                    'comfort_score': rel.comfort_score,
                    'evidence_runs': sorted(rel.evidence_runs),
                    'evidence_events': sorted(rel.evidence_events),
                    'patterns': [rec_dict(p) for p in rel.patterns],
                    'recollections': [rec_dict(r) for r in rel.recollections],
                })
            total_rels += len(rels)
            total_recs += len(recs)
            open_recs += sum(1 for r in recs if r['status'] == 'open')
            by_agent[obs] = {
                'observed_count': len(obs_ids),
                'unprocessed_count': len(obs_ids - proc_ids),
                'relationships': rels,
                'recollections': recs,
            }

        return {
            'path': str(target),
            'name': target.name,
            'exists': True,
            'available_journals': available,
            'max_record_id': max_record_id,
            'replay_until': replay_until,
            'stats': {
                'events': len(journal.events),
                'observers': len(observers),
                'relationships': total_rels,
                'recollections': total_recs,
                'open': open_recs,
                'resolved': total_recs - open_recs,
            },
            'by_agent': by_agent,
        }


def _parse_sse_cursor(raw_cursor: str | None) -> tuple[int, int, int, dict[str, int]]:
    if not raw_cursor:
        return 0, 0, 0, {}
    text = raw_cursor.strip()
    if text.isdigit():
        return int(text), 0, 0, {}
    ev_seq = llm_seq = con_idx = 0
    worker_counts: dict[str, int] = {}
    for part in text.split('|'):
        if '=' not in part:
            continue
        k, v = part.split('=', 1)
        if k == 'w':
            for item in v.split(','):
                if ':' not in item:
                    continue
                aid, cnt = item.split(':', 1)
                if aid and cnt.isdigit():
                    worker_counts[aid] = int(cnt)
            continue
        if not v.isdigit():
            continue
        num = int(v)
        if k == 'ev':
            ev_seq = num
        elif k == 'llm':
            llm_seq = num
        elif k == 'con':
            con_idx = num
    return ev_seq, llm_seq, con_idx, worker_counts


def make_handler_class(
    store: RunStore,
    manager: RunManager,
    static_dir: Path,
    fallback_assets_dir: Path,
):
    static_root = Path(static_dir).resolve()
    assets_root = Path(fallback_assets_dir).resolve()

    class StudioRequestHandler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, _format, *args):
            pass

        def _send_json(self, status: int, payload: object) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                return

        def _send_error_json(self, status: int, message: str) -> None:
            self._send_json(status, {'error': message})

        def _drain_request_body(self) -> None:
            raw_len = self.headers.get('Content-Length')
            if not raw_len:
                return
            try:
                length = int(raw_len)
            except ValueError:
                self.close_connection = True
                return
            if length < 0 or length > _MAX_BODY_BYTES:
                self.close_connection = True
                return
            if length > 0:
                self.rfile.read(length)

        def _read_json_body(self) -> dict:
            try:
                length = int(self.headers.get('Content-Length', '0'))
            except ValueError as error:
                raise ValueError('Invalid Content-Length') from error
            if not 0 <= length <= _MAX_BODY_BYTES:
                raise ValueError('Request body size out of range')
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode('utf-8'))
            except (UnicodeDecodeError, ValueError) as error:
                raise ValueError(f'Malformed JSON body: {error}') from error
            if not isinstance(data, dict):
                raise ValueError('Request body must be a JSON object')
            return data

        def _serve_static(self, req_path: str) -> None:
            rel = 'index.html' if req_path in ('', '/') else req_path.lstrip('/')
            target: Path | None = None
            try:
                cand = _safe_subpath(static_root, rel)
                if cand.is_file():
                    target = cand
            except ValueError:
                self._send_error_json(HTTPStatus.FORBIDDEN, 'Forbidden')
                return

            if target is None and rel.startswith('assets/'):
                try:
                    asset_cand = _safe_subpath(assets_root, rel.removeprefix('assets/'))
                    if asset_cand.is_file():
                        target = asset_cand
                except ValueError:
                    self._send_error_json(HTTPStatus.FORBIDDEN, 'Forbidden')
                    return

            if target is None:
                # SPA fallback for top-level routes without extension
                if '.' not in Path(rel).name and (static_root / 'index.html').is_file():
                    target = static_root / 'index.html'
                else:
                    self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
                    return

            data = target.read_bytes()
            mime, _ = mimetypes.guess_type(target.name)
            if target.suffix == '.js':
                mime = 'application/javascript'
            elif target.suffix == '.css':
                mime = 'text/css'
            elif target.suffix == '.json':
                mime = 'application/json'
            content_type = mime or 'application/octet-stream'
            if content_type.startswith('text/') or content_type in ('application/javascript', 'application/json'):
                content_type = f'{content_type}; charset=utf-8'

            self.send_response(HTTPStatus.OK)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-cache')
            self.end_headers()
            self.wfile.write(data)

        def _stream_run_sse(self, run_id: str, query: dict[str, list[str]]) -> None:
            try:
                run_dir = store.resolve_run_dir(run_id)
            except ValueError as error:
                self._send_error_json(HTTPStatus.BAD_REQUEST, str(error))
                return
            except FileNotFoundError as error:
                self._send_error_json(HTTPStatus.NOT_FOUND, str(error))
                return

            after_ev_seq, after_llm_seq, after_con_idx, after_workers = _parse_sse_cursor(
                self.headers.get('Last-Event-ID')
            )
            if 'after_seq' in query and query['after_seq'][0].isdigit():
                after_ev_seq = max(after_ev_seq, int(query['after_seq'][0]))
            if 'after_llm' in query and query['after_llm'][0].isdigit():
                after_llm_seq = max(after_llm_seq, int(query['after_llm'][0]))
            if 'after_console' in query and query['after_console'][0].isdigit():
                after_con_idx = max(after_con_idx, int(query['after_console'][0]))

            self.send_response(HTTPStatus.OK)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('Connection', 'keep-alive')
            self.send_header('X-Accel-Buffering', 'no')
            self.end_headers()

            events_path = run_dir / 'events.jsonl'
            llm_path = run_dir / 'llm-calls.ndjson'
            console_path = store.console_log_path(run_id, run_dir)
            logs_dir = run_dir / 'worker-logs'
            report_path = run_dir / 'report.json'

            ev_offset = 0
            llm_offset = 0
            con_offset = 0
            con_index = 0
            worker_states: dict[str, dict] = {}
            saw_run_finished = False
            last_ev_seq = after_ev_seq
            last_llm_seq = after_llm_seq
            last_con_sent = after_con_idx
            last_emit_time = time.monotonic()

            def write_frame(event_name: str, data: object, event_id: str | None = None) -> None:
                nonlocal last_emit_time
                lines = []
                if event_id:
                    lines.append(f'id: {event_id}')
                lines.append(f'event: {event_name}')
                lines.append(f'data: {json.dumps(data, ensure_ascii=False)}')
                payload = ('\n'.join(lines) + '\n\n').encode('utf-8')
                self.wfile.write(payload)
                self.wfile.flush()
                last_emit_time = time.monotonic()

            def cursor_id() -> str:
                w_str = ','.join(
                    f'{aid}:{st["sent_count"]}'
                    for aid, st in sorted(worker_states.items())
                    if st.get('sent_count', 0) > 0
                )
                base = f'ev={last_ev_seq}|llm={last_llm_seq}|con={last_con_sent}'
                return f'{base}|w={w_str}' if w_str else base

            def poll_once() -> bool:
                nonlocal ev_offset, llm_offset, con_offset, con_index
                nonlocal saw_run_finished, last_ev_seq, last_llm_seq, last_con_sent
                emitted = False

                ev_items, ev_offset = _tail_ndjson(events_path, ev_offset)
                for ev in ev_items:
                    seq = ev.get('seq')
                    if ev.get('type') == 'run_finished':
                        saw_run_finished = True
                    if isinstance(seq, int):
                        if seq <= after_ev_seq:
                            continue
                        last_ev_seq = max(last_ev_seq, seq)
                    write_frame('house_event', ev, event_id=cursor_id())
                    emitted = True

                llm_items, llm_offset = _tail_ndjson(llm_path, llm_offset)
                for call in llm_items:
                    seq = call.get('seq')
                    if isinstance(seq, int):
                        if seq <= after_llm_seq:
                            continue
                        last_llm_seq = max(last_llm_seq, seq)
                    clean = dict(call)
                    clean['has_messages'] = isinstance(clean.get('messages'), list) and len(clean['messages']) > 0
                    clean.pop('messages', None)
                    write_frame('llm_call', clean, event_id=cursor_id())
                    emitted = True

                if logs_dir.is_dir():
                    for wf in sorted(logs_dir.glob('worker-*.ndjson'), key=_attempt_sort_key):
                        attempt_id = wf.stem
                        st = worker_states.setdefault(
                            attempt_id,
                            {
                                'offset': 0,
                                'step_idx': 0,
                                'sent_count': after_workers.get(attempt_id, 0),
                                'meta': None,
                            },
                        )
                        if st['meta'] is None:
                            st['meta'] = _read_json_file(logs_dir / f'{attempt_id}.meta.json')
                        raw_steps, st['offset'] = _tail_ndjson(wf, st['offset'])
                        meta = st['meta'] or {}
                        skip_count = after_workers.get(attempt_id, 0)
                        for raw_step in raw_steps:
                            step_idx = st['step_idx']
                            st['step_idx'] += 1
                            if step_idx < skip_count:
                                continue
                            st['sent_count'] = step_idx + 1
                            parsed = parse_worker_step(raw_step, step_idx)
                            write_frame('worker_step', {
                                'attempt_id': attempt_id,
                                'task_id': meta.get('task_id') or parsed.get('task_id'),
                                'agent_id': meta.get('agent_id'),
                                'step': parsed,
                            }, event_id=cursor_id())
                            emitted = True

                con_path_now = store.console_log_path(run_id, run_dir)
                con_lines, con_offset = _tail_text_lines(con_path_now, con_offset)
                for line in con_lines:
                    idx = con_index
                    con_index += 1
                    if idx < after_con_idx:
                        continue
                    last_con_sent = con_index
                    write_frame('console_line', {'index': idx, 'line': line}, event_id=cursor_id())
                    emitted = True

                return emitted

            try:
                initial_summary = store.get_run_summary(run_id)
                if initial_summary['status'] not in ('running', 'in_progress'):
                    while poll_once():
                        pass
                    write_frame('run_complete', store.get_run_summary(run_id), event_id=cursor_id())
                    return

                while True:
                    emitted = poll_once()
                    managed_state = manager.get_managed_state(run_id)
                    managed_exited = managed_state is not None and not managed_state.get('active', False)
                    report_ready = report_path.is_file()
                    if (saw_run_finished and report_ready) or (report_ready and managed_state is None) or managed_exited:
                        # Final drain so trailing writes right at exit are delivered immediately.
                        while poll_once():
                            pass
                        summary = store.get_run_summary(run_id)
                        write_frame('run_complete', summary, event_id=cursor_id())
                        return
                    if not emitted and (time.monotonic() - last_emit_time) >= _SSE_HEARTBEAT_SEC:
                        self.wfile.write(b': heartbeat\n\n')
                        self.wfile.flush()
                        last_emit_time = time.monotonic()
                    time.sleep(_SSE_POLL_SEC)
            except (BrokenPipeError, ConnectionResetError, OSError):
                return

        def _parse_run_route(self, path: str) -> tuple[str, str, str | None] | None:
            if not path.startswith('/api/runs/'):
                return None
            rest = path.removeprefix('/api/runs/')
            if not rest:
                return None
            if rest.endswith('/stop'):
                return unquote(rest.removesuffix('/stop')), 'stop', None
            if rest.endswith('/stream'):
                return unquote(rest.removesuffix('/stream')), 'stream', None
            if rest.endswith('/llm-calls'):
                return unquote(rest.removesuffix('/llm-calls')), 'llm-calls', None
            if '/llm-calls/' in rest:
                run_part, seq_part = rest.rsplit('/llm-calls/', 1)
                return unquote(run_part), 'llm-call-detail', unquote(seq_part)
            if rest.endswith('/worker-logs'):
                return unquote(rest.removesuffix('/worker-logs')), 'worker-logs', None
            if '/worker-logs/' in rest:
                run_part, att_part = rest.rsplit('/worker-logs/', 1)
                return unquote(run_part), 'worker-log-detail', unquote(att_part)
            if '/agent-trace/' in rest:
                run_part, agent_part = rest.rsplit('/agent-trace/', 1)
                return unquote(run_part), 'agent-trace', unquote(agent_part)
            if rest.endswith('/candidate/file'):
                return unquote(rest.removesuffix('/candidate/file')), 'candidate-file', None
            if rest.endswith('/console'):
                return unquote(rest.removesuffix('/console')), 'console', None
            return unquote(rest), 'detail', None

        def do_GET(self) -> None:
            parsed = urlsplit(self.path)
            path = parsed.path
            query = parse_qs(parsed.query, keep_blank_values=False)

            if not path.startswith('/api/'):
                self._serve_static(path)
                return

            try:
                if path == '/api/health':
                    self._send_json(HTTPStatus.OK, {
                        'ok': True,
                        'active_run_id': manager.active_run_id(),
                        'runs_count': len(store.discover_run_ids()),
                    })
                    return

                if path == '/api/roster':
                    roster = load_roster(store.roster_path)
                    self._send_json(HTTPStatus.OK, {
                        'path': str(store.roster_path),
                        'profiles': roster.to_dict(),
                    })
                    return

                if path == '/api/projects':
                    self._send_json(HTTPStatus.OK, {'projects': manager.list_projects()})
                    return

                if path == '/api/servers/status':
                    pi_url = query.get('pi_url', ['http://127.0.0.1:8080'])[0]
                    planner_url = query.get('planner_url', ['http://127.0.0.1:8082'])[0]
                    self._send_json(HTTPStatus.OK, manager.check_servers(pi_url, planner_url))
                    return

                if path == '/api/memory':
                    journal_ref = query.get('journal', [None])[0]
                    agent_id = query.get('agent_id', [None])[0]
                    replay_until = None
                    if 'replay_until' in query and query['replay_until'][0]:
                        try:
                            replay_until = int(query['replay_until'][0])
                        except ValueError:
                            self._send_error_json(HTTPStatus.BAD_REQUEST, 'replay_until must be an integer')
                            return
                    self._send_json(HTTPStatus.OK, store.get_memory(
                        journal_ref, replay_until=replay_until, agent_id=agent_id,
                    ))
                    return

                if path == '/api/runs':
                    self._send_json(HTTPStatus.OK, {
                        'runs': store.list_runs(),
                        'active_run_id': manager.active_run_id(),
                    })
                    return

                route = self._parse_run_route(path)
                if route is None:
                    self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
                    return

                run_id, action, arg = route
                if action == 'stream':
                    self._stream_run_sse(run_id, query)
                    return
                if action == 'detail':
                    self._send_json(HTTPStatus.OK, store.get_run_detail(run_id))
                    return
                if action == 'llm-calls':
                    since_seq = 0
                    if 'since_seq' in query and query['since_seq'][0]:
                        since_seq = int(query['since_seq'][0])
                    include_prompts = query.get('include_prompts', ['0'])[0] in ('1', 'true', 'yes')
                    calls = store.get_llm_calls(
                        run_id,
                        agent_id=query.get('agent_id', [None])[0],
                        phase=query.get('phase', [None])[0],
                        task_id=query.get('task_id', [None])[0],
                        since_seq=since_seq,
                        include_prompts=include_prompts,
                    )
                    self._send_json(HTTPStatus.OK, {'calls': calls})
                    return
                if action == 'llm-call-detail':
                    if arg is None or not arg.isdigit():
                        self._send_error_json(HTTPStatus.BAD_REQUEST, 'Invalid LLM call seq')
                        return
                    self._send_json(HTTPStatus.OK, store.get_llm_call_detail(run_id, int(arg)))
                    return
                if action == 'worker-logs':
                    self._send_json(HTTPStatus.OK, {'attempts': store.get_worker_logs(run_id)})
                    return
                if action == 'worker-log-detail':
                    if not arg:
                        self._send_error_json(HTTPStatus.BAD_REQUEST, 'Missing attempt_id')
                        return
                    self._send_json(HTTPStatus.OK, store.get_worker_log_detail(run_id, arg))
                    return
                if action == 'agent-trace':
                    if not arg:
                        self._send_error_json(HTTPStatus.BAD_REQUEST, 'Missing agent_id')
                        return
                    self._send_json(HTTPStatus.OK, store.get_agent_trace(run_id, arg))
                    return
                if action == 'candidate-file':
                    rel_path = query.get('path', [''])[0]
                    if not rel_path:
                        self._send_error_json(HTTPStatus.BAD_REQUEST, 'Missing path query parameter')
                        return
                    self._send_json(HTTPStatus.OK, store.read_candidate_file(run_id, rel_path))
                    return
                if action == 'console':
                    self._send_json(HTTPStatus.OK, {'lines': store.get_console_lines(run_id)})
                    return

                self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
            except FileNotFoundError as error:
                self._send_error_json(HTTPStatus.NOT_FOUND, str(error))
            except ValueError as error:
                self._send_error_json(HTTPStatus.BAD_REQUEST, str(error))
            except OSError as error:
                self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(error))

        def do_PUT(self) -> None:
            path = urlsplit(self.path).path
            if path != '/api/roster':
                self._drain_request_body()
                self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
                return
            try:
                body = self._read_json_body()
                roster: Roster = validate_roster_data(body)
                saved_path = save_roster(roster, store.roster_path)
            except ValueError as error:
                self._send_error_json(HTTPStatus.BAD_REQUEST, str(error))
                return
            except OSError as error:
                self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(error))
                return
            self._send_json(HTTPStatus.OK, {
                'path': str(saved_path),
                'profiles': roster.to_dict(),
            })

        def do_POST(self) -> None:
            path = urlsplit(self.path).path
            if path == '/api/runs':
                try:
                    body = self._read_json_body()
                    launched = manager.start_run(body)
                except ConflictError as error:
                    self._send_error_json(HTTPStatus.CONFLICT, str(error))
                    return
                except ValueError as error:
                    self._send_error_json(HTTPStatus.BAD_REQUEST, str(error))
                    return
                except RuntimeError as error:
                    self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(error))
                    return
                self._send_json(HTTPStatus.CREATED, launched)
                return

            route = self._parse_run_route(path)
            if route is not None and route[1] == 'stop':
                self._drain_request_body()
                try:
                    result = manager.stop_run(route[0])
                except FileNotFoundError as error:
                    self._send_error_json(HTTPStatus.NOT_FOUND, str(error))
                    return
                self._send_json(HTTPStatus.OK, result)
                return

            self._drain_request_body()
            self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')

    return StudioRequestHandler


class StudioWebServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_server(
    *,
    host: str = '127.0.0.1',
    port: int = 8765,
    runs_dir: Path = DEFAULT_RUNS_DIR,
    roster_path: Path = DEFAULT_ROSTER,
    memory_path: Path = DEFAULT_MEMORY_PATH,
    projects_dir: Path = DEFAULT_PROJECTS_DIR,
    static_dir: Path = DEFAULT_STATIC_DIR,
    repo_root: Path = REPO_ROOT,
) -> StudioWebServer:
    resolved_runs = Path(runs_dir).resolve()
    resolved_roster = Path(roster_path).resolve()
    resolved_memory = Path(memory_path) if Path(memory_path).is_absolute() else (Path(repo_root).resolve() / memory_path).resolve()
    resolved_projects = Path(projects_dir).resolve()
    resolved_static = Path(static_dir).resolve()

    manager = RunManager(
        repo_root=repo_root,
        runs_dir=resolved_runs,
        projects_dir=resolved_projects,
        roster_path=resolved_roster,
        default_memory_path=resolved_memory,
    )
    store = RunStore(
        runs_dir=resolved_runs,
        roster_path=resolved_roster,
        default_memory_path=resolved_memory,
        run_manager=manager,
    )
    handler = make_handler_class(store, manager, resolved_static, FALLBACK_ASSETS_DIR)
    server = StudioWebServer((host, port), handler)
    server.store = store
    server.manager = manager
    return server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Duck Software House Studio web server.')
    parser.add_argument('--host', default='127.0.0.1', help='Bind host (default: 127.0.0.1)')
    parser.add_argument('--port', type=int, default=8765, help='Bind port (default: 8765)')
    parser.add_argument('--runs', type=Path, default=DEFAULT_RUNS_DIR, help='Runs directory (default: runs)')
    parser.add_argument('--roster', type=Path, default=DEFAULT_ROSTER, help='Roster JSON file (default: config/agents.json)')
    parser.add_argument('--memory', type=Path, default=DEFAULT_MEMORY_PATH, help='Default memory journal path')
    parser.add_argument('--projects', type=Path, default=DEFAULT_PROJECTS_DIR, help='Projects briefs directory')
    parser.add_argument('--static', type=Path, default=DEFAULT_STATIC_DIR, help='Static web bundle directory')
    args = parser.parse_args(argv)

    server = create_server(
        host=args.host,
        port=args.port,
        runs_dir=args.runs,
        roster_path=args.roster,
        memory_path=args.memory,
        projects_dir=args.projects,
        static_dir=args.static,
    )
    actual_host, actual_port = server.server_address[:2]
    print(f'Duck Studio server listening on http://{actual_host}:{actual_port}', flush=True)
    if not Path(args.static).is_dir():
        print(f'Note: static bundle not found at {args.static}. Run `npm run build --prefix web` or use Vite dev server.', flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
