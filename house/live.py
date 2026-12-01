from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess

from .events import EventLog
from .llm import Endpoint, LLMError, chat_json, chat_text
from .office import OfficeMessage, OfficeServer
from .orchestrator import Finding, Task, WorkerFailure
from .pi import PiConfig, PiRunner
from .roster import AgentProfile, Roster, load_roster
from .servers import ServerManager
from .workspace import Workspace, snapshot_tree

_PHASE_TARGET = {
    'plan': 'planner', 'review': 'planner', 'conflict': 'planner',
    'work': 'worker', 'peer_review': 'worker',
}
_PI_TOOL_INSTRUCTION = (
    'Complete the task in the current Git worktree using ls, read, edit, and write, '
    'verify your changes with read, and reply with a brief plain-text summary.'
)


def _obj(**properties):
    return {
        'type': 'object', 'properties': properties,
        'required': list(properties), 'additionalProperties': False,
    }


def _messages(system: str, user: str) -> list[dict]:
    return [{'role': 'system', 'content': system}, {'role': 'user', 'content': user}]


def _with_persona(profile: AgentProfile, instruction: str, enabled: bool) -> str:
    persona = profile.prompt_text(enabled=enabled)
    return f'{persona}\n\n{instruction}' if persona else instruction


_STR_LIST = {'type': 'array', 'items': {'type': 'string'}}
PLAN_SCHEMA = _obj(
    tasks={'type': 'array', 'minItems': 1, 'items': _obj(
        id={'type': 'string'}, description={'type': 'string'},
        depends_on=_STR_LIST, context_k={'type': 'integer', 'minimum': 1, 'maximum': 256},
        owner={'type': 'string'},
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
    personas: bool = True
    office_chat: bool = True


@dataclass(frozen=True)
class PeerComment:
    task_id: str
    approved: bool
    comments: list[str]
    reviewer_id: str | None = None


class LiveBackend:
    def __init__(self, config: LiveConfig, workspace: Workspace, *,
                 servers: ServerManager | None = None,
                 roster: Roster | None = None,
                 events: EventLog | None = None,
                 office: OfficeServer | None = None,
                 emit=print):
        self.config = config
        self.workspace = workspace
        self.servers = servers
        self.roster = roster if roster is not None else load_roster()
        self.events = events if events is not None else EventLog(workspace.output / 'events.jsonl')
        self._external_office = office
        self.office: OfficeServer | None = office
        self._office_history: list[OfficeMessage] = []
        self._round: int | None = None
        self._brief: str = ''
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

    @property
    def office_messages(self) -> list[OfficeMessage]:
        if self.office is not None:
            return list(self.office.messages)
        return list(self._office_history)

    def __enter__(self) -> 'LiveBackend':
        if self.office is None and self.config.office_chat:
            office = OfficeServer(
                self.roster.ids(),
                on_sent=self._on_message_sent,
                on_observed=self._on_messages_observed,
                reply_fn=self._office_reply,
            )
            office.start()
            self.office = office
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        office = self.office
        if office is None:
            return
        if self._external_office is None:
            office.stop()
            self.office = None
        self._office_history = list(office.messages)

    def on_round(self, round_number: int) -> None:
        self._round = round_number

    def before_phase(self, phase: str) -> None:
        self.events.record('phase_changed', round_number=self._round, data={'phase': phase})
        if self.servers is not None:
            self.servers.ensure(_PHASE_TARGET[phase])

    def _usage(self, phase: str, agent_id: str | None = None):
        return lambda usage: self.events.record_usage(usage, phase=phase, agent_id=agent_id)

    def _task_worker(self, task: Task | str) -> AgentProfile:
        task_id, owner = (task.id, task.owner) if isinstance(task, Task) else (task, None)
        for idx, item in enumerate(self.tasks):
            if item.id == task_id:
                return self.roster.pick_worker(owner or item.owner, idx)
        return self.roster.pick_worker(owner, 0)

    def _on_message_sent(self, msg: OfficeMessage) -> None:
        self.events.record(
            'message_sent', agent_id=msg.author, audience=msg.audience,
            task_id=msg.task_id, round_number=self._round, data=msg.to_dict(),
        )

    def _on_messages_observed(self, agent_id: str, messages: list[OfficeMessage]) -> None:
        self.events.record(
            'message_observed', agent_id=agent_id, round_number=self._round,
            data={'message_ids': [m.id for m in messages]},
        )

    def _office_reply(self, recipient_id: str, msg: OfficeMessage,
                      recent: list[OfficeMessage]) -> str | None:
        profile = self.roster.get(recipient_id)
        brief_excerpt = self._brief[:800] if self._brief else '(not available)'
        history = '\n'.join(f'- {m.author} -> {m.to} ({m.kind}): {m.text}' for m in recent) or '- (none)'
        task_note = f' (task: {msg.task_id})' if msg.task_id else ''
        messages = _messages(
            _with_persona(
                profile,
                'You are replying briefly in team chat to a colleague who asked for help. '
                'Give a direct, practical answer in 1-4 sentences.',
                self.config.personas,
            ),
            f'Project brief excerpt:\n{brief_excerpt}\n\n'
            f'Recent messages visible to you:\n{history}\n\n'
            f'New {msg.kind} from {msg.author}{task_note}:\n{msg.text}',
        )
        try:
            return chat_text(
                self.config.worker, messages,
                max_tokens=min(256, self.config.worker.max_tokens),
                on_usage=self._usage('office_chat', recipient_id),
            )
        except LLMError:
            return None

    def plan(self, brief: str) -> list[Task]:
        self._brief = brief
        lead = self.roster.team_lead
        repo = snapshot_tree(self.workspace.candidate)
        check_hint = f'\nAcceptance command: {self.config.check_command}' if self.config.check_command else ''
        messages = _messages(
            _with_persona(
                lead,
                'You are a software architect decomposing a project brief into a small DAG of coding '
                'tasks for parallel workers. Assign non-overlapping files to independent tasks whenever '
                'possible, specify concrete file paths and interfaces, pick an owner from the worker '
                'roster for each task, and return JSON matching the schema.',
                self.config.personas,
            ),
            f'Project brief:\n{brief}{check_hint}\n\n'
            f'Available workers:\n{self.roster.summary_lines("worker")}\n\nStarting repository:\n{repo}',
        )
        for attempt in range(2):
            raw = chat_json(self.config.planner, messages, 'project_plan', PLAN_SCHEMA,
                            on_usage=self._usage('plan', lead.id))
            try:
                tasks, criteria = _parse_plan(raw)
                break
            except ValueError as error:
                if attempt == 1:
                    raise
                self.emit(f'Invalid plan ({error}); retrying')
                messages.append({'role': 'assistant', 'content': json.dumps(raw, ensure_ascii=False)})
                messages.append({'role': 'user', 'content': f'Invalid plan: {error}. Fix and return valid JSON.'})
        self.tasks = [
            replace(task, owner=self.roster.pick_worker(task.owner, idx).id)
            for idx, task in enumerate(tasks)
        ]
        self.acceptance_criteria = criteria
        self.events.record(
            'plan_created', agent_id=lead.id, audience=self.roster.ids(),
            data={
                'tasks': [
                    {'id': t.id, 'description': t.description, 'depends_on': list(t.depends_on),
                     'context_k': t.context_k, 'owner': t.owner}
                    for t in self.tasks
                ],
                'acceptance_criteria': list(criteria),
            },
        )
        return list(self.tasks)

    def work(self, task, path, feedback):
        worker = self._task_worker(task)
        self.events.record('task_started', agent_id=worker.id, task_id=task.id, round_number=self._round)
        if self.servers is not None:
            self.servers.ensure('worker')
        persona = worker.prompt_text(enabled=self.config.personas)
        system_prompt = f'{persona}\n\n{_PI_TOOL_INSTRUCTION}' if persona else None
        office_active = self.office is not None and self.office.url is not None
        office_url = self.office.url if office_active else None
        teammates = [p.id for p in self.roster.profiles if p.id != worker.id] if office_active else None
        try:
            with self.office.busy(worker.id) if office_active else nullcontext():
                self.runner.run(
                    task, path, feedback, system_prompt=system_prompt,
                    agent_id=worker.id, office_url=office_url, teammates=teammates,
                )
        except WorkerFailure as error:
            self.events.record('task_failed', agent_id=worker.id, task_id=task.id,
                               round_number=self._round, data={'error': str(error)[:1000]})
            raise
        finally:
            attempt = self.runner.attempts.get(Path(path).name)
            if attempt is not None and attempt.usage:
                self.events.record_usage(attempt.usage, phase='work', agent_id=worker.id)

    def on_task_committed(self, task_id: str, commit: str) -> None:
        self.events.record('task_completed', agent_id=self._task_worker(task_id).id,
                           task_id=task_id, round_number=self._round, data={'commit': commit})

    def peer_review(self, brief: str, round_tasks: list[str], commits: dict[str, str]) -> list[Finding]:
        if not round_tasks:
            return []
        tasks_by_id = {task.id: task for task in self.tasks}
        owners_by_task = {
            task.id: self.roster.pick_worker(task.owner, idx).id
            for idx, task in enumerate(self.tasks)
        }
        dependents: dict[str, list[str]] = {}
        for task in self.tasks:
            for dep in task.depends_on:
                dependents.setdefault(dep, []).append(task.id)

        def review_one(task_id: str) -> PeerComment:
            owner_id, task = owners_by_task.get(task_id), tasks_by_id.get(task_id)
            related_ids = list(dependents.get(task_id, ())) + (list(task.depends_on) if task else [])
            related_owners = [owners_by_task[rid] for rid in related_ids if rid in owners_by_task]
            reviewer = self.roster.pick_peer_reviewer(owner_id, related_owners)
            diff = self.workspace.task_diff(task_id, commits[task_id])
            if not diff.strip():
                return PeerComment(task_id, False, ['Task produced no file changes.'], reviewer_id=reviewer.id)
            desc = task.description if task is not None else task_id
            messages = _messages(
                _with_persona(
                    reviewer,
                    'You are a concise code reviewer checking one task diff against its specification. '
                    'Flag bugs, missing requirements, or edge cases and return JSON matching the schema.',
                    self.config.personas,
                ),
                f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\nDiff:\n{diff}',
            )
            try:
                data = chat_json(self.config.worker, messages, 'peer_review', PEER_REVIEW_SCHEMA,
                                 on_usage=self._usage('peer_review', reviewer.id))
            except LLMError as error:
                return PeerComment(task_id, False, [f'Peer review error: {error}'], reviewer_id=reviewer.id)
            raw_comments = data.get('comments')
            comments = [c.strip() for c in raw_comments if isinstance(c, str) and c.strip()] \
                if isinstance(raw_comments, list) else []
            return PeerComment(task_id, bool(data.get('approved')), comments, reviewer_id=reviewer.id)

        workers = max(1, min(len(round_tasks), self.config.max_workers))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {task_id: pool.submit(review_one, task_id) for task_id in round_tasks}
            for task_id in round_tasks:
                comment = futures[task_id].result()
                self.peer_comments[task_id] = comment
                owner_id = owners_by_task.get(task_id)
                audience = tuple(dict.fromkeys(
                    aid for aid in (comment.reviewer_id, owner_id, self.roster.final_reviewer.id) if aid
                ))
                self.events.record(
                    'peer_reviewed', agent_id=comment.reviewer_id, audience=audience,
                    task_id=task_id, round_number=self._round,
                    data={'approved': comment.approved, 'comments': list(comment.comments), 'owner_id': owner_id},
                )
        return []

    def check(self, path: Path) -> list[Finding]:
        cmd = self.config.check_command
        if not cmd:
            output = 'No external check command configured.'
            self.last_check = {'command': None, 'returncode': 0, 'output': output}
            self.events.record(
                'check_finished', audience=self.roster.ids(), round_number=self._round,
                data={'returncode': 0, 'passed': True, 'output': output},
            )
            return []
        if '{candidate}' in cmd:
            cmd = cmd.replace('{candidate}', shlex.quote(str(path)))
        returncode, output = _run_check(cmd, path, self.config.check_timeout)
        bounded = output[:8000]
        self.last_check = {'command': cmd, 'returncode': returncode, 'output': bounded}
        self.events.record(
            'check_finished', audience=self.roster.ids(), round_number=self._round,
            data={'returncode': returncode, 'passed': returncode == 0, 'output': bounded[:1000]},
        )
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
            data = chat_json(self.config.worker, messages, 'attribute_failure', ATTRIBUTE_SCHEMA,
                             on_usage=self._usage('check_attribution'))
        except LLMError:
            return [self.tasks[-1].id]
        raw_ids = data.get('task_ids')
        picked = list(dict.fromkeys(
            tid for tid in raw_ids if isinstance(tid, str) and tid in valid_ids
        )) if isinstance(raw_ids, list) else []
        return picked or [self.tasks[-1].id]

    def review(self, brief: str, path: Path) -> list[Finding]:
        reviewer = self.roster.final_reviewer
        criteria = '\n'.join(f'- {item}' for item in self.acceptance_criteria) or '- (none)'
        task_lines = '\n'.join(f'- {task.id}: {task.description}' for task in self.tasks)
        check_info = json.dumps(self.last_check, indent=2) if self.last_check else 'Not run.'
        peer_lines = [
            f'- {t.id} [{"approved" if c.approved else "flagged"}'
            f'{f" by {c.reviewer_id}" if c.reviewer_id else ""}]: '
            f'{"; ".join(c.comments) or "no comments"}'
            for t in self.tasks if (c := self.peer_comments.get(t.id)) is not None
        ]
        messages = _messages(
            _with_persona(
                reviewer,
                'You are the final reviewer deciding whether the integrated candidate satisfies the '
                'project brief and acceptance criteria. Accept if requirements are met; otherwise '
                'return actionable findings mapped to task IDs as JSON matching the schema.',
                self.config.personas,
            ),
            f'Project brief:\n{brief}\n\nAcceptance criteria:\n{criteria}\n\nTasks:\n{task_lines}\n\n'
            f'Check result:\n{check_info}\n\nPeer review:\n{chr(10).join(peer_lines) or "- (none)"}\n\n'
            f'Candidate diff:\n{self.workspace.candidate_diff()}',
        )
        data = chat_json(self.config.planner, messages, 'final_review', FINAL_REVIEW_SCHEMA,
                         on_usage=self._usage('review', reviewer.id))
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
        entry = {
            'accepted': approved,
            'findings': [{'task_id': f.task_id, 'message': f.message} for f in findings],
        }
        self.review_history.append(entry)
        self.events.record(
            'final_reviewed', agent_id=reviewer.id, audience=self.roster.ids(),
            round_number=self._round, data=entry,
        )
        return [] if approved else findings

    def resolve_conflict(self, task_id: str, directory: Path, paths: list[str]) -> bool:
        self.before_phase('conflict')
        lead = self.roster.team_lead

        def fail(reason: str) -> bool:
            self.events.record(
                'conflict_failed', agent_id=lead.id, task_id=task_id,
                round_number=self._round, data={'paths': list(paths), 'reason': reason},
            )
            return False

        root = Path(directory).resolve()
        snippets = [
            f'--- {rel} ---\n'
            + ((root / rel).read_text(encoding='utf-8', errors='replace') if (root / rel).is_file() else '(deleted)')
            for rel in paths
        ]
        messages = _messages(
            _with_persona(
                lead,
                'You are resolving a Git merge conflict. Combine the intended changes cleanly with no '
                'conflict markers or trailing whitespace, and return complete file contents for every '
                'conflicted path as JSON matching the schema.',
                self.config.personas,
            ),
            f'Conflicting task: {task_id}\nConflicted paths: {", ".join(paths)}\n\n' + '\n\n'.join(snippets),
        )
        try:
            data = chat_json(self.config.planner, messages, 'conflict_resolution', CONFLICT_SCHEMA,
                             on_usage=self._usage('conflict', lead.id))
        except LLMError as error:
            return fail(str(error))
        if not data.get('resolved') or not isinstance(data.get('files'), list):
            return fail('not resolved')
        expected, updates = set(paths), {}
        for entry in data['files']:
            if not isinstance(entry, dict):
                return fail('invalid file entry')
            rel, content = entry.get('path'), entry.get('content')
            if not isinstance(rel, str) or not isinstance(content, str) or rel in updates or rel not in expected:
                return fail('unexpected or duplicate path')
            if not (root / rel).resolve().is_relative_to(root):
                return fail('path escapes worktree')
            updates[rel] = content
        if set(updates) != expected:
            return fail('missing conflicted paths')
        for rel, content in updates.items():
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding='utf-8')
        reason = data.get('reason')
        record = {
            'task_id': task_id, 'paths': list(paths),
            'reason': reason.strip() if isinstance(reason, str) else '',
        }
        self.conflicts_resolved.append(record)
        self.events.record(
            'conflict_resolved', agent_id=lead.id, task_id=task_id,
            round_number=self._round, data=record,
        )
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
        raw_owner = item.get('owner')
        if raw_owner is not None and not isinstance(raw_owner, str):
            raise ValueError(f'invalid owner for task {task_id!r}: {raw_owner!r}')
        owner = raw_owner.strip() or None if isinstance(raw_owner, str) else None
        seen.add(task_id)
        tasks.append(Task(task_id, desc.strip(), tuple(dict.fromkeys(d.strip() for d in deps)), context_k, owner))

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
