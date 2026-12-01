from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess

from .llm import Endpoint, LLMError, chat_json
from .orchestrator import Finding, Task
from .pi import PiConfig, PiRunner
from .servers import ServerManager
from .workspace import Workspace, snapshot_tree

_PHASE_TARGET = {
    'plan': 'planner', 'review': 'planner', 'conflict': 'planner',
    'work': 'worker', 'peer_review': 'worker',
}


def _obj(**properties):
    return {
        'type': 'object', 'properties': properties,
        'required': list(properties), 'additionalProperties': False,
    }


def _messages(system: str, user: str) -> list[dict]:
    return [{'role': 'system', 'content': system}, {'role': 'user', 'content': user}]


_STR_LIST = {'type': 'array', 'items': {'type': 'string'}}
PLAN_SCHEMA = _obj(
    tasks={'type': 'array', 'minItems': 1, 'items': _obj(
        id={'type': 'string'}, description={'type': 'string'},
        depends_on=_STR_LIST, context_k={'type': 'integer', 'minimum': 1, 'maximum': 256},
    )},
    acceptance_criteria=_STR_LIST,
)
PEER_REVIEW_SCHEMA = _obj(approved={'type': 'boolean'}, comments=_STR_LIST)
ATTRIBUTE_SCHEMA = _obj(task_ids=_STR_LIST)
FINAL_REVIEW_SCHEMA = _obj(
    accepted={'type': 'boolean'},
    findings={'type': 'array', 'items': _obj(task_id={'type': 'string'}, message={'type': 'string'})},
)
CONFLICT_SCHEMA = _obj(
    resolved={'type': 'boolean'},
    files={'type': 'array', 'items': _obj(path={'type': 'string'}, content={'type': 'string'})},
    reason={'type': 'string'},
)


@dataclass(frozen=True)
class LiveConfig:
    planner: Endpoint
    worker: Endpoint
    check_command: str | None = None
    check_timeout: float = 120.0
    peer_review: bool = True
    resolve_conflicts: bool = True
    resume_sessions: bool = True
    max_turns: int | None = None
    max_workers: int = 1


@dataclass(frozen=True)
class PeerComment:
    task_id: str
    approved: bool
    comments: list[str]


class LiveBackend:
    def __init__(self, config: LiveConfig, workspace: Workspace, *,
                 servers: ServerManager | None = None, emit=print):
        self.config = config
        self.workspace = workspace
        self.servers = servers
        self.emit = emit
        w = config.worker
        self.context_window = w.context_window
        self.runner = PiRunner(
            PiConfig(w.base_url, w.model, w.context_window, w.max_tokens, w.timeout),
            workspace.output, resume=config.resume_sessions, max_turns=config.max_turns,
        )
        self.attempts = self.runner.attempts
        self.sessions = self.runner.sessions
        self.tasks: list[Task] = []
        self.acceptance_criteria: list[str] = []
        self.peer_comments: dict[str, PeerComment] = {}
        self.last_check: dict | None = None
        self.conflicts_resolved: list[dict] = []
        self.review_history: list[dict] = []
        if not config.peer_review:
            self.peer_review = None
        if not config.resolve_conflicts:
            self.resolve_conflict = None

    def before_phase(self, phase: str) -> None:
        if self.servers is not None:
            self.servers.ensure(_PHASE_TARGET[phase])

    def plan(self, brief: str) -> list[Task]:
        repo = snapshot_tree(self.workspace.candidate)
        check_hint = f'\nAcceptance command: {self.config.check_command}' if self.config.check_command else ''
        messages = _messages(
            'You are a software architect decomposing a project brief into a small DAG of coding '
            'tasks for parallel workers. Assign non-overlapping files to independent tasks whenever '
            'possible, specify concrete file paths and interfaces, and return JSON matching the schema.',
            f'Project brief:\n{brief}{check_hint}\n\nStarting repository:\n{repo}',
        )
        for attempt in range(2):
            raw = chat_json(self.config.planner, messages, 'project_plan', PLAN_SCHEMA)
            try:
                tasks, criteria = _parse_plan(raw)
                break
            except ValueError as error:
                if attempt == 1:
                    raise
                self.emit(f'Invalid plan ({error}); retrying')
                messages.append({'role': 'assistant', 'content': json.dumps(raw, ensure_ascii=False)})
                messages.append({'role': 'user', 'content': f'Invalid plan: {error}. Fix and return valid JSON.'})
        self.tasks = tasks
        self.acceptance_criteria = criteria
        return list(self.tasks)

    def work(self, task, path, feedback):
        if self.servers is not None:
            self.servers.ensure('worker')
        self.runner.run(task, path, feedback)

    def peer_review(self, brief: str, round_tasks: list[str], commits: dict[str, str]) -> list[Finding]:
        if not round_tasks:
            return []
        tasks_by_id = {task.id: task for task in self.tasks}

        def review_one(task_id: str) -> PeerComment:
            diff = self.workspace.task_diff(task_id, commits[task_id])
            if not diff.strip():
                return PeerComment(task_id, False, ['Task produced no file changes.'])
            desc = tasks_by_id[task_id].description if task_id in tasks_by_id else task_id
            messages = _messages(
                'You are a concise code reviewer checking one task diff against its specification. '
                'Flag bugs, missing requirements, or edge cases and return JSON matching the schema.',
                f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\nDiff:\n{diff}',
            )
            try:
                data = chat_json(self.config.worker, messages, 'peer_review', PEER_REVIEW_SCHEMA)
            except LLMError as error:
                return PeerComment(task_id, False, [f'Peer review error: {error}'])
            raw_comments = data.get('comments')
            comments = [c.strip() for c in raw_comments if isinstance(c, str) and c.strip()] \
                if isinstance(raw_comments, list) else []
            return PeerComment(task_id, bool(data.get('approved')), comments)

        workers = max(1, min(len(round_tasks), self.config.max_workers))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {task_id: pool.submit(review_one, task_id) for task_id in round_tasks}
            for task_id in round_tasks:
                self.peer_comments[task_id] = futures[task_id].result()
        return []

    def check(self, path: Path) -> list[Finding]:
        cmd = self.config.check_command
        if not cmd:
            self.last_check = {'command': None, 'returncode': 0, 'output': 'No external check command configured.'}
            return []
        if '{candidate}' in cmd:
            cmd = cmd.replace('{candidate}', shlex.quote(str(path)))
        returncode, output = _run_check(cmd, path, self.config.check_timeout)
        bounded = output[:8000]
        self.last_check = {'command': cmd, 'returncode': returncode, 'output': bounded}
        if returncode == 0:
            return []
        return [Finding(task_id, bounded) for task_id in self._attribute_failure(bounded)]

    def _attribute_failure(self, output: str) -> list[str]:
        if len(self.tasks) == 1:
            return [self.tasks[0].id]
        files_by_task = {}
        for task in self.tasks:
            try:
                files_by_task[task.id] = self.workspace.task_files(task.id)
            except KeyError:
                pass
        basename_owners: dict[str, set[str]] = {}
        for task_id, paths in files_by_task.items():
            for rel in paths:
                basename_owners.setdefault(Path(rel).name, set()).add(task_id)
        matched = []
        for task in self.tasks:
            for rel in files_by_task.get(task.id, ()):
                name = Path(rel).name
                if _mentions_path(output, rel) or (
                    len(basename_owners.get(name, ())) == 1 and _mentions_path(output, name)
                ):
                    matched.append(task.id)
                    break
        if matched:
            return matched

        if self.servers is not None:
            self.servers.ensure('worker')
        valid_ids = {task.id for task in self.tasks}
        summary = '\n'.join(
            f'- {t.id}: {t.description} (files: {", ".join(files_by_task.get(t.id, ())) or "none"})'
            for t in self.tasks
        )
        messages = _messages(
            'Pick the task ID(s) responsible for the failing acceptance check. '
            'Only return IDs from the provided list as JSON matching the schema.',
            f'Tasks:\n{summary}\n\nFailure output:\n{output}',
        )
        try:
            data = chat_json(self.config.worker, messages, 'attribute_failure', ATTRIBUTE_SCHEMA)
        except LLMError:
            return [self.tasks[-1].id]
        raw_ids = data.get('task_ids')
        picked = list(dict.fromkeys(
            tid for tid in raw_ids if isinstance(tid, str) and tid in valid_ids
        )) if isinstance(raw_ids, list) else []
        return picked or [self.tasks[-1].id]

    def review(self, brief: str, path: Path) -> list[Finding]:
        criteria = '\n'.join(f'- {item}' for item in self.acceptance_criteria) or '- (none)'
        task_lines = '\n'.join(f'- {task.id}: {task.description}' for task in self.tasks)
        check_info = json.dumps(self.last_check, indent=2) if self.last_check else 'Not run.'
        peer_lines = [
            f'- {t.id} [{"approved" if c.approved else "flagged"}]: {"; ".join(c.comments) or "no comments"}'
            for t in self.tasks if (c := self.peer_comments.get(t.id)) is not None
        ]
        messages = _messages(
            'You are the final reviewer deciding whether the integrated candidate satisfies the '
            'project brief and acceptance criteria. Accept if requirements are met; otherwise '
            'return actionable findings mapped to task IDs as JSON matching the schema.',
            f'Project brief:\n{brief}\n\nAcceptance criteria:\n{criteria}\n\nTasks:\n{task_lines}\n\n'
            f'Check result:\n{check_info}\n\nPeer review:\n{chr(10).join(peer_lines) or "- (none)"}\n\n'
            f'Candidate diff:\n{self.workspace.candidate_diff()}',
        )
        data = chat_json(self.config.planner, messages, 'final_review', FINAL_REVIEW_SCHEMA)
        accepted = bool(data.get('accepted'))
        valid_ids, fallback_id = {task.id for task in self.tasks}, self.tasks[-1].id
        findings = []
        for item in data.get('findings') or []:
            if isinstance(item, dict) and isinstance(item.get('message'), str) and (msg := item['message'].strip()):
                raw_id = item.get('task_id')
                tid = raw_id if isinstance(raw_id, str) and raw_id in valid_ids else fallback_id
                findings.append(Finding(tid, msg))
        if not accepted and not findings:
            findings.append(Finding(fallback_id, 'Final reviewer rejected candidate without specific findings.'))
        approved = accepted and not findings
        self.review_history.append({
            'accepted': approved,
            'findings': [{'task_id': f.task_id, 'message': f.message} for f in findings],
        })
        return [] if approved else findings

    def resolve_conflict(self, task_id: str, directory: Path, paths: list[str]) -> bool:
        self.before_phase('conflict')
        root = Path(directory).resolve()
        snippets = [
            f'--- {rel} ---\n'
            + ((root / rel).read_text(encoding='utf-8', errors='replace') if (root / rel).is_file() else '(deleted)')
            for rel in paths
        ]
        messages = _messages(
            'You are resolving a Git merge conflict. Combine the intended changes cleanly with no '
            'conflict markers or trailing whitespace, and return complete file contents for every '
            'conflicted path as JSON matching the schema.',
            f'Conflicting task: {task_id}\nConflicted paths: {", ".join(paths)}\n\n' + '\n\n'.join(snippets),
        )
        try:
            data = chat_json(self.config.planner, messages, 'conflict_resolution', CONFLICT_SCHEMA)
        except LLMError:
            return False
        if not data.get('resolved') or not isinstance(data.get('files'), list):
            return False
        expected, updates = set(paths), {}
        for entry in data['files']:
            if not isinstance(entry, dict):
                return False
            rel, content = entry.get('path'), entry.get('content')
            if not isinstance(rel, str) or not isinstance(content, str) or rel in updates or rel not in expected:
                return False
            if not (root / rel).resolve().is_relative_to(root):
                return False
            updates[rel] = content
        if set(updates) != expected:
            return False
        for rel, content in updates.items():
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding='utf-8')
        reason = data.get('reason')
        self.conflicts_resolved.append({
            'task_id': task_id, 'paths': list(paths),
            'reason': reason.strip() if isinstance(reason, str) else '',
        })
        self.emit(f'Resolved conflict in {task_id}')
        return True


def _parse_plan(data: dict) -> tuple[list[Task], list[str]]:
    raw_tasks = data.get('tasks')
    if not isinstance(raw_tasks, list) or not raw_tasks:
        raise ValueError('plan must contain a non-empty tasks list')
    raw_criteria = data.get('acceptance_criteria', [])
    if not isinstance(raw_criteria, list) or not all(isinstance(c, str) for c in raw_criteria):
        raise ValueError('acceptance_criteria must be a list of strings')
    criteria = [c.strip() for c in raw_criteria if c.strip()]

    tasks, seen = [], set()
    for item in raw_tasks:
        if not isinstance(item, dict):
            raise ValueError('each task must be an object')
        task_id = item.get('id')
        if not isinstance(task_id, str) or not task_id.strip():
            raise ValueError(f'invalid task id: {task_id!r}')
        task_id = task_id.strip()
        if task_id in seen:
            raise ValueError(f'duplicate task id: {task_id!r}')
        desc = item.get('description')
        if not isinstance(desc, str) or not desc.strip():
            raise ValueError(f'empty description for task {task_id!r}')
        deps = item.get('depends_on')
        if not isinstance(deps, list) or not all(isinstance(d, str) and d.strip() for d in deps):
            raise ValueError(f'invalid depends_on for task {task_id!r}')
        context_k = item.get('context_k')
        if isinstance(context_k, bool) or not isinstance(context_k, int) or not 1 <= context_k <= 256:
            raise ValueError(f'invalid context_k for task {task_id!r}: {context_k!r}')
        seen.add(task_id)
        tasks.append(Task(task_id, desc.strip(), tuple(dict.fromkeys(d.strip() for d in deps)), context_k))

    for task in tasks:
        for dep in task.depends_on:
            if dep not in seen:
                raise ValueError(f'task {task.id!r} depends on unknown task {dep!r}')

    by_id = {t.id: t for t in tasks}
    ordered, done, remaining = [], set(), set(by_id)
    while remaining:
        ready = [t.id for t in tasks if t.id in remaining and all(d in done for d in t.depends_on)]
        if not ready:
            raise ValueError('task dependencies contain a cycle')
        ordered.extend(by_id[tid] for tid in ready)
        done.update(ready)
        remaining.difference_update(ready)
    return ordered, criteria


def _run_check(cmd: str, path: Path, timeout: float) -> tuple[int, str]:
    with subprocess.Popen(
        cmd, shell=True, cwd=path, env={**os.environ, 'CANDIDATE_DIR': str(path)},
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        start_new_session=os.name == 'posix',
    ) as proc:
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
            output = _combine_output(stdout, stderr) or f'Check exited with status {proc.returncode}.'
            return proc.returncode, output
        except subprocess.TimeoutExpired as error:
            if os.name == 'posix':
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                proc.kill()
            stdout, stderr = proc.communicate()
            partial = _combine_output(stdout or error.stdout, stderr or error.stderr)
            header = f'Check command timed out after {timeout:g}s.'
            return -1, f'{header}\n{partial}' if partial else header


def _combine_output(stdout, stderr) -> str:
    parts = []
    for stream in (stdout, stderr):
        if isinstance(stream, bytes):
            stream = stream.decode('utf-8', errors='replace')
        if stream and stream.strip():
            parts.append(stream.strip())
    return '\n'.join(parts)


def _mentions_path(output: str, needle: str) -> bool:
    return bool(re.search(rf'(?<![A-Za-z0-9_-]){re.escape(needle)}(?![A-Za-z0-9_.-])', output))
