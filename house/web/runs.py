import os
from pathlib import Path
import re
import time

from ..events import add_usage, normalize_usage, zero_usage
from ..roster import load_roster
from .fs import read_json_file, read_ndjson, safe_subpath
from .memory_api import get_memory_payload
from .worker_logs import (
    SAFE_SEGMENT_RE,
    parse_and_annotate_steps,
    resolve_attempts,
)

_RUN_MARKERS = ('events.jsonl', 'report.json', 'llm-calls.ndjson', 'worker-logs', 'managed.json')
_MAX_CANDIDATE_FILE_BYTES = 262144
_MAX_CANDIDATE_FILES = 200
_EXC_LINE_RE = re.compile(r'^[A-Za-z0-9_.]+(?:Error|Exception):\s*.+$')
_LLAMA_PREFIX_RE = re.compile(r'^\d+\.\d+\.\d+\.\d+\s+[IWE]\s+\S+(?:\s+\S+)?:\s*')


def _is_run_dir(path: Path) -> bool:
    return path.is_dir() and any((path / marker).exists() for marker in _RUN_MARKERS)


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

    return (msg[:259] + '…') if len(msg) > 260 else msg


def _plan_data_from_events(events: list[dict]) -> tuple[list[dict], list[str]]:
    for ev in events:
        if ev.get('type') == 'plan_created' and isinstance(ev.get('data'), dict):
            data = ev['data']
            raw_tasks = data.get('tasks')
            raw_criteria = data.get('acceptance_criteria')
            tasks = raw_tasks if isinstance(raw_tasks, list) else []
            criteria = [str(c) for c in raw_criteria] if isinstance(raw_criteria, list) else []
            return tasks, criteria
    return [], []


def _has_messages(entry: dict) -> bool:
    msgs = entry.get('messages')
    return isinstance(msgs, list) and len(msgs) > 0


def _count_nonempty_lines(path: Path) -> int:
    if not path.is_file():
        return 0
    try:
        with path.open('rb') as handle:
            return sum(1 for raw in handle if raw.strip())
    except OSError:
        return 0


def _compute_usage_from_logs(attempts: list[dict], llm_calls: list[dict]) -> dict:
    total = zero_usage()
    by_phase: dict[str, dict[str, int]] = {}
    by_agent: dict[str, dict[str, int]] = {}
    for att in attempts:
        u = att.get('usage')
        if isinstance(u, dict):
            norm = normalize_usage(u)
            add_usage(total, norm)
            add_usage(by_phase.setdefault('work', zero_usage()), norm)
            if att.get('agent_id'):
                add_usage(by_agent.setdefault(att['agent_id'], zero_usage()), norm)
    for call in llm_calls:
        raw_u = call.get('usage')
        if isinstance(raw_u, dict):
            u = normalize_usage(raw_u)
            add_usage(total, u)
            phase = str(call.get('phase') or 'llm')
            add_usage(by_phase.setdefault(phase, zero_usage()), u)
            if call.get('agent_id'):
                add_usage(by_agent.setdefault(call['agent_id'], zero_usage()), u)
    return {'total': total, 'by_phase': by_phase, 'by_agent': by_agent}


class RunStore:
    def __init__(
        self,
        runs_dir: Path,
        roster_path: Path,
        default_memory_path: Path,
        run_manager=None,
    ):
        self.runs_dir = Path(runs_dir).resolve()
        self.roster_path = Path(roster_path).resolve()
        self.default_memory_path = Path(default_memory_path).resolve()
        self.run_manager = run_manager

    def resolve_run_dir(self, run_id: str) -> Path:
        run_dir = safe_subpath(self.runs_dir, run_id)
        if self.run_manager is not None and self.run_manager.is_managed_active(run_id):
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
            for child in sorted(entry.iterdir()):
                if child.is_dir() and not child.name.startswith('.') and _is_run_dir(child):
                    cid = f'{rel}/{child.name}'
                    found.append(cid)
                    seen.add(cid)
        if active_id and active_id not in seen:
            found.append(active_id)
        return found

    def compute_run_mtime(self, run_dir: Path, run_id: str) -> float:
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

    def get_managed_meta(self, run_id: str, run_dir: Path) -> dict | None:
        if self.run_manager is not None:
            live_meta = self.run_manager.get_managed_state(run_id)
            if live_meta is not None:
                return live_meta
        direct = read_json_file(run_dir / 'managed.json')
        if direct is not None:
            return direct
        return read_json_file(self.runs_dir / '.managed' / run_id / 'meta.json')

    def console_log_path(self, run_id: str, run_dir: Path) -> Path:
        direct = run_dir / 'console.log'
        if direct.is_file():
            return direct
        return self.runs_dir / '.managed' / run_id / 'console.log'

    def _read_console_lines(self, run_id: str, run_dir: Path, limit: int = 500) -> list[str]:
        console_path = self.console_log_path(run_id, run_dir)
        if not console_path.is_file():
            return []
        try:
            lines = console_path.read_text(encoding='utf-8', errors='replace').splitlines()
        except OSError:
            return []
        return lines[-limit:] if limit > 0 else lines

    def get_console_lines(self, run_id: str, limit: int = 500) -> list[str]:
        return self._read_console_lines(run_id, self.resolve_run_dir(run_id), limit=limit)

    def _build_summary(
        self,
        run_id: str,
        run_dir: Path,
        report: dict | None,
        events: list[dict] | None,
        *,
        console_lines: list[str] | None = None,
    ) -> dict:
        events_path = run_dir / 'events.jsonl'
        has_events = events_path.is_file()
        has_llm_calls = (run_dir / 'llm-calls.ndjson').is_file()
        worker_logs_dir = run_dir / 'worker-logs'
        has_worker_logs = worker_logs_dir.is_dir() and any(worker_logs_dir.glob('worker-*.ndjson'))
        is_live_managed = self.run_manager is not None and self.run_manager.is_managed_active(run_id)
        managed = self.get_managed_meta(run_id, run_dir)
        mtime = self.compute_run_mtime(run_dir, run_id)

        if events is None:
            can_skip_events = (
                report is not None
                and report.get('success') is True
                and isinstance(report.get('tasks'), list)
            )
            event_count = _count_nonempty_lines(events_path) if can_skip_events else None
            if event_count is None:
                events = read_ndjson(events_path, tolerant=True)
                event_count = len(events)
        else:
            event_count = len(events)

        ev_list = events or []
        finished_ev = next((ev for ev in reversed(ev_list) if ev.get('type') == 'run_finished'), None)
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
            lines = console_lines if console_lines is not None else self._read_console_lines(run_id, run_dir, limit=120)
            console_err = _extract_console_error(lines)
            if managed and managed.get('stopped'):
                status, success = 'stopped', False
                error = managed.get('error') or 'Run stopped by user.'
            elif any('[Duck Studio] Run stopped by user.' in ln for ln in lines):
                status, success, error = 'stopped', False, 'Run stopped by user.'
            elif managed and managed.get('active') is False and managed.get('returncode') is not None:
                status, success = 'crashed', False
                error = managed.get('error') or console_err or f"Process exited with status {managed['returncode']}"
            elif console_err:
                status, success, error = 'crashed', False, console_err
            elif (time.time() - mtime) > 60.0:
                status, success = 'interrupted', False
                error = 'Run ended before completing (no report.json).'
            else:
                status, success = 'in_progress', None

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
            event_rounds = [ev.get('round') for ev in ev_list if isinstance(ev.get('round'), int)]
            rounds = max(event_rounds) if event_rounds else 0

        seconds = report.get('seconds') if report else None
        if seconds is None and ev_list:
            seconds = ev_list[-1].get('seconds')

        plan_tasks, _ = _plan_data_from_events(ev_list)
        tasks = report['tasks'] if report and isinstance(report.get('tasks'), list) else plan_tasks
        completed_tasks = {
            ev.get('task_id') for ev in ev_list
            if ev.get('type') == 'task_completed' and isinstance(ev.get('task_id'), str)
        }
        tasks_completed = len(tasks) if success is True and tasks else len(completed_tasks)

        memory_journal = report.get('memory_journal') if report and isinstance(report.get('memory_journal'), str) else None
        usage = report.get('usage') if report and isinstance(report.get('usage'), dict) else None
        if (
            usage is None
            and finished_ev is not None
            and isinstance(finished_ev.get('data'), dict)
            and isinstance(finished_ev['data'].get('usage'), dict)
        ):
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
            'event_count': event_count,
            'has_events': has_events,
            'has_llm_calls': has_llm_calls,
            'has_worker_logs': has_worker_logs,
            'has_report': report is not None,
            'has_memory': bool(memory_journal),
            'memory_journal': memory_journal,
            'tasks_total': len(tasks),
            'tasks_completed': tasks_completed,
            'usage': usage,
            'personas': report.get('personas') if report else None,
            'mtime': mtime,
            'is_live_managed': is_live_managed,
        }

    def get_run_summary(self, run_id: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        report = read_json_file(run_dir / 'report.json')
        return self._build_summary(run_id, run_dir, report, events=None)

    def list_runs(self) -> list[dict]:
        summaries: list[dict] = []
        for run_id in self.discover_run_ids():
            try:
                summaries.append(self.get_run_summary(run_id))
            except (OSError, ValueError, FileNotFoundError):
                continue
        summaries.sort(key=lambda item: (1 if item['is_live_managed'] else 0, item['mtime']), reverse=True)
        return summaries

    def _list_candidate_files_for_dir(self, run_dir: Path) -> list[dict]:
        candidate_dir = run_dir / 'candidate'
        if not candidate_dir.is_dir():
            return []
        files: list[dict] = []
        for root_dir, dirnames, filenames in os.walk(candidate_dir, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in ('.git', '__pycache__', 'node_modules'))
            for fname in sorted(filenames):
                if fname == '.git' or fname.endswith('.pyc'):
                    continue
                full = Path(root_dir) / fname
                if full.is_symlink() or not full.is_file():
                    continue
                rel = full.relative_to(candidate_dir).as_posix()
                try:
                    safe_subpath(candidate_dir, rel)
                    size = full.stat().st_size
                except (OSError, ValueError):
                    continue
                files.append({'path': rel, 'size': size})
                if len(files) >= _MAX_CANDIDATE_FILES:
                    return files
        return files

    def list_candidate_files(self, run_id: str) -> list[dict]:
        return self._list_candidate_files_for_dir(self.resolve_run_dir(run_id))

    def read_candidate_file(self, run_id: str, rel_path: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        candidate_dir = run_dir / 'candidate'
        if not candidate_dir.is_dir():
            raise FileNotFoundError('Candidate directory not found')
        file_path = safe_subpath(candidate_dir, rel_path)
        if '.git' in Path(rel_path).parts:
            raise ValueError('Cannot inspect .git directory')
        if not file_path.is_file():
            raise FileNotFoundError(f'File not found: {rel_path}')
        size = file_path.stat().st_size
        with file_path.open('rb') as handle:
            raw = handle.read(_MAX_CANDIDATE_FILE_BYTES)
        return {
            'path': rel_path,
            'size': size,
            'truncated': size > _MAX_CANDIDATE_FILE_BYTES,
            'content': raw.decode('utf-8', errors='replace'),
        }

    def get_run_detail(self, run_id: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        report = read_json_file(run_dir / 'report.json')
        events = read_ndjson(run_dir / 'events.jsonl', tolerant=True)
        console_lines = self._read_console_lines(run_id, run_dir)
        summary = self._build_summary(run_id, run_dir, report, events, console_lines=console_lines)
        plan_tasks, plan_criteria = _plan_data_from_events(events)
        attempts = resolve_attempts(run_dir, report, events, plan_tasks=plan_tasks)
        llm_calls = read_ndjson(run_dir / 'llm-calls.ndjson', tolerant=True)
        if summary.get('usage') is None and (attempts or llm_calls):
            summary['usage'] = _compute_usage_from_logs(attempts, llm_calls)

        roster_list = report.get('roster') if report and isinstance(report.get('roster'), list) else None
        if roster_list is None:
            try:
                roster_list = load_roster(self.roster_path).to_dict()
            except (OSError, ValueError):
                roster_list = []

        tasks = report['tasks'] if report and isinstance(report.get('tasks'), list) else plan_tasks
        criteria = (
            report['acceptance_criteria']
            if report and isinstance(report.get('acceptance_criteria'), list)
            else plan_criteria
        )

        return {
            'summary': summary,
            'report': report,
            'roster': roster_list,
            'tasks': tasks,
            'acceptance_criteria': criteria,
            'events': events,
            'attempts': attempts,
            'llm_calls_count': len(llm_calls),
            'console_lines': console_lines,
            'candidate_files': self._list_candidate_files_for_dir(run_dir),
            'is_live': summary['is_live_managed'] or summary['status'] in ('running', 'in_progress'),
            'managed': self.get_managed_meta(run_id, run_dir),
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
        entries = read_ndjson(run_dir / 'llm-calls.ndjson', tolerant=True)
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
            item['has_messages'] = _has_messages(item)
            if not include_prompts:
                item.pop('messages', None)
            filtered.append(item)
        return filtered

    def get_llm_call_detail(self, run_id: str, seq: int) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        for entry in read_ndjson(run_dir / 'llm-calls.ndjson', tolerant=True):
            if entry.get('seq') == seq:
                item = dict(entry)
                item['has_messages'] = _has_messages(item)
                return item
        raise FileNotFoundError(f'LLM call seq={seq} not found')

    def get_worker_logs(self, run_id: str) -> list[dict]:
        run_dir = self.resolve_run_dir(run_id)
        report = read_json_file(run_dir / 'report.json')
        events = read_ndjson(run_dir / 'events.jsonl', tolerant=True)
        plan_tasks, _ = _plan_data_from_events(events)
        return resolve_attempts(run_dir, report, events, plan_tasks=plan_tasks)

    def get_worker_log_detail(self, run_id: str, attempt_id: str) -> dict:
        if not SAFE_SEGMENT_RE.fullmatch(attempt_id):
            raise ValueError('Invalid attempt_id')
        run_dir = self.resolve_run_dir(run_id)
        log_path = safe_subpath(run_dir, f'worker-logs/{attempt_id}.ndjson')
        if not log_path.is_file():
            raise FileNotFoundError(f'Worker log not found: {attempt_id}')
        report = read_json_file(run_dir / 'report.json')
        events = read_ndjson(run_dir / 'events.jsonl', tolerant=True)
        plan_tasks, _ = _plan_data_from_events(events)
        matched = resolve_attempts(
            run_dir, report, events, plan_tasks=plan_tasks,
            target_attempt_id=attempt_id, include_raw_steps=True,
        )
        if matched:
            attempt = matched[0]
            raw_steps = attempt.pop('_raw_steps', [])
        else:
            attempt = {'attempt_id': attempt_id, 'task_id': None, 'agent_id': None, 'status': 'unknown'}
            raw_steps = read_ndjson(log_path, tolerant=True)
        steps = parse_and_annotate_steps(raw_steps, attempt)
        return {'attempt': attempt, 'steps': steps}

    def get_agent_trace(self, run_id: str, agent_id: str) -> dict:
        run_dir = self.resolve_run_dir(run_id)
        report = read_json_file(run_dir / 'report.json')
        events = read_ndjson(run_dir / 'events.jsonl', tolerant=True)
        plan_tasks, _ = _plan_data_from_events(events)
        attempts = [
            att for att in resolve_attempts(
                run_dir, report, events, plan_tasks=plan_tasks, include_raw_steps=True,
            )
            if att.get('agent_id') == agent_id
        ]
        detailed_attempts: list[dict] = []
        for att in attempts:
            raw_steps = att.pop('_raw_steps', [])
            steps = parse_and_annotate_steps(raw_steps, att)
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

    def get_memory(
        self,
        journal_ref: str | None = None,
        *,
        replay_until: int | None = None,
        agent_id: str | None = None,
    ) -> dict:
        return get_memory_payload(
            self.runs_dir, self.default_memory_path, journal_ref,
            replay_until=replay_until, agent_id=agent_id,
        )
