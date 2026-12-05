from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field, replace
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import threading
import time

from .events import EventLog
from .llm import Endpoint, LLMError, chat_json, chat_text
from .memory import JournalEvent, MemoryJournal, Recollection
from .office import OfficeMessage, OfficeServer
from .orchestrator import Finding, Task, WorkerFailure
from .pi import PiConfig, PiRunner
from .roster import AgentProfile, Roster, load_roster
from .servers import ServerManager
from .workspace import Workspace, snapshot_tree

_PHASE_TARGET = {
    'plan': 'planner', 'review': 'planner', 'conflict': 'planner', 'escalate': 'planner',
    'work': 'worker', 'peer_review': 'worker',
}
_PI_TOOL_INSTRUCTION = (
    'Complete the task in your isolated Git worktree (the current directory). '
    'Use ls first; if the directory is empty, create new files directly here with write. '
    'Use read to inspect files, edit or write to implement changes (use write if edit fails on '
    'ambiguous matches), verify with read, and reply with a brief plain-text summary.'
)
_PI_TOOL_INSTRUCTION_EXEC = (
    'Complete the task in your isolated Git worktree (the current directory). '
    'Use ls first; if the directory is empty, create new files directly here with write. '
    'Use read to inspect files, edit or write to implement changes (use write if edit fails on '
    'ambiguous matches), verify with read or run_command (use python3 and stdlib unittest if '
    'pytest is unavailable), and reply with a brief plain-text summary.'
)
_ENV_FAILURE_MARKERS = ('Pi dependency unavailable', 'No such file or directory', 'Permission denied')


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
PEER_DEBATE_SCHEMA = _obj(reply={'type': 'string'}, resolved={'type': 'boolean'}, finding={'type': 'string'})
ESCALATE_SCHEMA = _obj(
    action={'type': 'string', 'enum': ['clarify', 'reassign', 'abort']},
    new_owner={'type': ['string', 'null']},
    message={'type': 'string'},
)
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
MEMORY_UPDATE_SCHEMA = _obj(
    updates={'type': 'array', 'items': _obj(
        event_ids={'type': 'array', 'items': {'type': 'integer'}},
        coworker={'type': ['string', 'null']},
        kind={'type': 'string', 'enum': ['recollection', 'pattern']},
        status={'type': 'string', 'enum': ['open', 'resolved']},
        summary={'type': 'string'},
        technical_delta={'type': 'integer', 'minimum': -1, 'maximum': 1},
        comfort_delta={'type': 'integer', 'minimum': -1, 'maximum': 1},
    )},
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
    memory_reflection: bool = True
    allow_exec: bool = True
    exec_timeout: float | None = None
    peer_debate: bool = True
    escalate_with_planner: bool = False


@dataclass(frozen=True)
class PeerComment:
    task_id: str
    approved: bool
    comments: list[str]
    reviewer_id: str | None = None
    thread: list[dict] = field(default_factory=list)


class LiveBackend:
    def __init__(self, config: LiveConfig, workspace: Workspace, *,
                 servers: ServerManager | None = None,
                 roster: Roster | None = None,
                 events: EventLog | None = None,
                 office: OfficeServer | None = None,
                 memory: MemoryJournal | None = None,
                 project_name: str | None = None,
                 run_id: str | None = None,
                 emit=print):
        self.config = config
        self.workspace = workspace
        self.servers = servers
        self.roster = roster if roster is not None else load_roster()
        self.events = events if events is not None else EventLog(workspace.output / 'events.jsonl')
        self.llm_log_path = workspace.output / 'llm-calls.ndjson'
        self._llm_log_lock = threading.Lock()
        self._llm_call_seq = 0
        self.memory = memory
        self.project_name = (project_name or '').strip() or workspace.output.name.strip() or 'project'
        self.run_id = (run_id or '').strip() or workspace.output.name.strip() or 'run'
        self._msg_journal_ids: dict[int, int] = {}
        self._peer_journal_ids: dict[str, list[int]] = {}
        self._escalation_journal_ids: dict[str, list[int]] = {}
        self._plan_journal_id: int | None = None
        self._final_review_journal_ids: list[int] = []
        self.memory_updates: list[dict] = []
        self._external_office = office
        self.office: OfficeServer | None = office
        self._office_history: list[OfficeMessage] = []
        self._status_lock = threading.Lock()
        self._base_statuses: dict[str, str] = {p.id: 'idle' for p in self.roster.profiles}
        self._status_overrides: dict[str, list[tuple[object, str]]] = {}
        self._waiting_owners: set[str] = set()
        self._active_tasks: dict[str, set[str]] = {}
        self._last_statuses: dict[str, str] | None = None
        self._round: int | None = None
        self._brief: str = ''
        self.emit = emit
        w = config.worker
        self.context_window = w.context_window
        self.runner = PiRunner(
            PiConfig(w.base_url, w.model, w.context_window, w.max_tokens, w.timeout),
            workspace.output, resume=config.resume_sessions, max_turns=config.max_turns,
            allow_exec=config.allow_exec, exec_timeout=config.exec_timeout,
        )
        self.attempts = self.runner.attempts
        self.sessions = self.runner.sessions
        self.tasks: list[Task] = []
        self.acceptance_criteria: list[str] = []
        self.peer_comments: dict[str, PeerComment] = {}
        self.escalations: list[dict] = []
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
        if self._last_statuses is not None:
            self.set_idle()
        office = self.office
        if office is None:
            return
        if self._external_office is None:
            office.stop()
            self.office = None
        self._office_history = list(office.messages)

    def on_round(self, round_number: int) -> None:
        self._round = round_number

    def abort(self) -> None:
        self.runner.abort()

    def _emit_statuses_locked(self) -> None:
        statuses = {
            p.id: (
                self._status_overrides[p.id][-1][1]
                if self._status_overrides.get(p.id)
                else self._base_statuses.get(p.id, 'idle')
            )
            for p in self.roster.profiles
        }
        if statuses == self._last_statuses:
            return
        self._last_statuses = statuses
        self.events.record('colleague_status', round_number=self._round, data={'statuses': dict(statuses)})

    def _set_statuses(self, active: dict[str, str]) -> None:
        with self._status_lock:
            self._waiting_owners.clear()
            self._active_tasks.clear()
            self._base_statuses = {p.id: active.get(p.id, 'idle') for p in self.roster.profiles}
            self._emit_statuses_locked()

    def set_idle(self) -> None:
        self._set_statuses({})

    @contextmanager
    def _using_status(self, agent_id: str, status: str):
        token = object()
        with self._status_lock:
            self._status_overrides.setdefault(agent_id, []).append((token, status))
            self._emit_statuses_locked()
        try:
            yield
        finally:
            with self._status_lock:
                stack = self._status_overrides.get(agent_id)
                if stack:
                    self._status_overrides[agent_id] = [item for item in stack if item[0] is not token]
                self._emit_statuses_locked()

    def on_batch(self, batch: list[str], remaining: list[str]) -> None:
        with self._status_lock:
            self._waiting_owners = {self._task_worker(tid).id for tid in remaining}
            self._active_tasks = {}
            for tid in batch:
                self._active_tasks.setdefault(self._task_worker(tid).id, set()).add(tid)
            active = {oid: 'waiting_on_dep' for oid in self._waiting_owners}
            for oid in self._active_tasks:
                active[oid] = 'coding'
            self._base_statuses = {p.id: active.get(p.id, 'idle') for p in self.roster.profiles}
            self._emit_statuses_locked()

    def before_phase(self, phase: str) -> None:
        self.events.record('phase_changed', round_number=self._round, data={'phase': phase})
        if self.servers is not None:
            self.servers.ensure(_PHASE_TARGET[phase])

    def _usage(self, phase: str, agent_id: str | None = None):
        return lambda usage: self.events.record_usage(usage, phase=phase, agent_id=agent_id)

    def _trace(self, phase: str, agent_id: str | None = None, *, task_id: str | None = None):
        def record(entry: dict) -> None:
            with self._llm_log_lock:
                self._llm_call_seq += 1
                row = {
                    'seq': self._llm_call_seq,
                    'seconds': round(time.perf_counter() - self.events.started, 3),
                    'phase': phase,
                    **({'agent_id': agent_id} if agent_id is not None else {}),
                    **({'task_id': task_id} if task_id is not None else {}),
                    **({'round': self._round} if self._round is not None else {}),
                    **entry,
                }
                self.llm_log_path.parent.mkdir(parents=True, exist_ok=True)
                with self.llm_log_path.open('a', encoding='utf-8') as handle:
                    handle.write(json.dumps(row, ensure_ascii=False) + '\n')
                    handle.flush()
        return record

    def _task_worker(self, task: Task | str) -> AgentProfile:
        task_id, owner = (task.id, task.owner) if isinstance(task, Task) else (task, None)
        for idx, item in enumerate(self.tasks):
            if item.id == task_id:
                return self.roster.pick_worker(owner or item.owner, idx)
        return self.roster.pick_worker(owner, 0)

    def _memory_block(self, observer: str, *, collaborators=(), task_text: str = '') -> str:
        if self.memory is None:
            return ''
        return self.memory.build_context(
            observer, collaborators=collaborators, task_text=task_text, project=self.project_name,
        )

    def _observe(self, observer: str, event_ids) -> None:
        if self.memory is None:
            return
        valid = [
            eid for eid in event_ids
            if isinstance(eid, int) and not isinstance(eid, bool)
            and (ev := self.memory.events.get(eid)) is not None
            and observer in ev.audience
        ]
        if valid:
            self.memory.observe(observer, valid, run_id=self.run_id, project=self.project_name)

    def _record_memory(self, event_type: str, audience, *,
                       observer: str | None = None, **kwargs) -> JournalEvent | None:
        if self.memory is None:
            return None
        ev = self.memory.record_event(
            run_id=self.run_id, project=self.project_name,
            event_type=event_type, audience=audience, **kwargs,
        )
        if observer is not None:
            self._observe(observer, [ev.id])
        return ev

    def _on_message_sent(self, msg: OfficeMessage) -> None:
        self.events.record(
            'message_sent', agent_id=msg.author, audience=msg.audience,
            task_id=msg.task_id, round_number=self._round, data=msg.to_dict(),
        )
        if ev := self._record_memory(
            'message_sent', msg.audience, observer=msg.author,
            author=msg.author, task_id=msg.task_id, data=msg.to_dict(),
        ):
            self._msg_journal_ids[msg.id] = ev.id

    def _on_messages_observed(self, agent_id: str, messages: list[OfficeMessage]) -> None:
        self.events.record(
            'message_observed', agent_id=agent_id, round_number=self._round,
            data={'message_ids': [m.id for m in messages]},
        )
        self._observe(agent_id, [self._msg_journal_ids[m.id] for m in messages if m.id in self._msg_journal_ids])

    def _office_reply(self, recipient_id: str, msg: OfficeMessage,
                      recent: list[OfficeMessage]) -> str | None:
        profile = self.roster.get(recipient_id)
        brief_excerpt = self._brief[:800] if self._brief else '(not available)'
        history = '\n'.join(f'- {m.author} -> {m.to} ({m.kind}): {m.text}' for m in recent) or '- (none)'
        task_note = f' (task: {msg.task_id})' if msg.task_id else ''
        user_prompt = (
            f'Project brief excerpt:\n{brief_excerpt}\n\n'
            f'Recent messages visible to you:\n{history}\n\n'
            f'New {msg.kind} from {msg.author}{task_note}:\n{msg.text}'
        )
        if mem := self._memory_block(recipient_id, collaborators=[msg.author], task_text=msg.text):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = _messages(
            _with_persona(
                profile,
                'You are replying briefly in team chat to a colleague who asked for help. '
                'Give a direct, practical answer in 1-4 sentences.',
                self.config.personas,
            ),
            user_prompt,
        )
        try:
            with self._using_status(recipient_id, 'talking'):
                return chat_text(
                    self.config.worker, messages,
                    max_tokens=self.config.worker.max_tokens,
                    on_usage=self._usage('office_chat', recipient_id),
                    on_trace=self._trace('office_chat', recipient_id, task_id=msg.task_id),
                )
        except LLMError:
            return None

    def plan(self, brief: str) -> list[Task]:
        self._brief = brief
        lead = self.roster.team_lead
        self._set_statuses({lead.id: 'planning'})
        try:
            repo = snapshot_tree(self.workspace.candidate)
            check_hint = f'\nAcceptance command: {self.config.check_command}' if self.config.check_command else ''
            user_prompt = (
                f'Project brief:\n{brief}{check_hint}\n\n'
                f'Available workers:\n{self.roster.summary_lines("worker")}\n\nStarting repository:\n{repo}'
            )
            if mem := self._memory_block(lead.id, collaborators=[w.id for w in self.roster.workers], task_text=brief):
                user_prompt += f'\n\nPrivate memory:\n{mem}'
            messages = _messages(
                _with_persona(
                    lead,
                    'You are a software architect decomposing a project brief into a small DAG of coding '
                    'tasks for parallel workers. Assign non-overlapping files to independent tasks whenever '
                    'possible, specify concrete file paths and interfaces, pick an owner from the worker '
                    'roster for each task, and return JSON matching the schema.',
                    self.config.personas,
                ),
                user_prompt,
            )
            for attempt in range(2):
                raw = chat_json(self.config.planner, messages, 'project_plan', PLAN_SCHEMA,
                                on_usage=self._usage('plan', lead.id),
                                on_trace=self._trace('plan', lead.id))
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
            plan_data = {
                'tasks': [
                    {'id': t.id, 'description': t.description, 'depends_on': list(t.depends_on),
                     'context_k': t.context_k, 'owner': t.owner}
                    for t in self.tasks
                ],
                'acceptance_criteria': list(criteria),
            }
            self.events.record('plan_created', agent_id=lead.id, audience=self.roster.ids(), data=plan_data)
            if ev := self._record_memory('plan_created', self.roster.ids(), observer=lead.id,
                                         author=lead.id, data=plan_data):
                self._plan_journal_id = ev.id
            return list(self.tasks)
        finally:
            self._set_statuses({})

    def work(self, task, path, feedback):
        worker = self._task_worker(task)
        self.events.record('task_started', agent_id=worker.id, task_id=task.id, round_number=self._round)
        if self.servers is not None:
            self.servers.ensure('worker')
        tool_instruction = _PI_TOOL_INSTRUCTION_EXEC if self.config.allow_exec else _PI_TOOL_INSTRUCTION
        persona = worker.prompt_text(enabled=self.config.personas)
        system_prompt = f'{persona}\n\n{tool_instruction}' if persona else None
        if self.memory is not None:
            self._observe(worker.id, [
                self._plan_journal_id,
                *self._peer_journal_ids.get(task.id, ()),
                *self._escalation_journal_ids.get(task.id, ()),
                *self._final_review_journal_ids,
            ])
            prereq = set(task.depends_on)
            collaborators = [
                *(self._task_worker(t).id for t in self.tasks if t.id in prereq or task.id in t.depends_on),
                self.roster.team_lead.id,
            ]
            if mem := self._memory_block(worker.id, collaborators=collaborators, task_text=task.description):
                system_prompt = f'{system_prompt or tool_instruction}\n\nPrivate memory:\n{mem}'
        office_active = self.office is not None and self.office.url is not None
        office_url = self.office.url if office_active else None
        teammates = [p.id for p in self.roster.profiles if p.id != worker.id] if office_active else None
        attempt = None
        with self._status_lock:
            self._active_tasks.setdefault(worker.id, set()).add(task.id)
            self._base_statuses[worker.id] = 'coding'
            self._emit_statuses_locked()
        try:
            with self.office.busy(worker.id) if office_active else nullcontext():
                attempt = self.runner.run(
                    task, path, feedback, system_prompt=system_prompt,
                    agent_id=worker.id, office_url=office_url, teammates=teammates,
                    brief=self._brief[:2000] if self._brief else None,
                )
        except WorkerFailure as error:
            attempt = getattr(error, 'attempt', None)
            self.events.record('task_failed', agent_id=worker.id, task_id=task.id,
                               round_number=self._round, data={'error': str(error)[:1000]})
            raise
        finally:
            if attempt is not None and attempt.usage:
                self.events.record_usage(attempt.usage, phase='work', agent_id=worker.id)
            with self._status_lock:
                tasks = self._active_tasks.get(worker.id)
                if tasks is not None:
                    tasks.discard(task.id)
                if not tasks:
                    self._base_statuses[worker.id] = (
                        'waiting_on_dep' if worker.id in self._waiting_owners else 'idle'
                    )
                    self._emit_statuses_locked()

    def escalate(self, brief: str, task: Task, error_msg: str, round_number: int) -> dict:
        if any(marker in error_msg for marker in _ENV_FAILURE_MARKERS):
            self.set_idle()
            return {'action': 'abort', 'message': error_msg, 'new_owner': None}
        lead = self.roster.team_lead
        current_owner = self._task_worker(task).id
        if self.config.escalate_with_planner:
            self.before_phase('escalate')
            endpoint = self.config.planner
        else:
            endpoint = (
                self.config.planner
                if self.servers is not None and self.servers.active == 'planner'
                else self.config.worker
            )
        other_workers = [w for w in self.roster.workers if w.id != current_owner]
        other_lines = '\n'.join(
            f'- {w.id} ({w.name}): {", ".join(w.specialties)}' if w.specialties else f'- {w.id} ({w.name})'
            for w in other_workers
        ) or '- (none)'
        user_prompt = (
            f'Project brief:\n{brief}\n\n'
            f'Round: {round_number}\n'
            f'Task {task.id}: {task.description}\n'
            f'Current owner: {current_owner}\n\n'
            f'Other available workers:\n{other_lines}\n\n'
            f'Worker failure:\n{error_msg[:3000]}'
        )
        if mem := self._memory_block(lead.id, collaborators=[w.id for w in self.roster.workers],
                                     task_text=task.description):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = _messages(
            _with_persona(
                lead,
                'A coding worker stalled or failed on a task. Decide whether to clarify the task '
                'for the current owner ("clarify"), reassign it to another available worker ("reassign"), '
                'or stop the run ("abort") if recovery is impossible. Return JSON matching the schema.',
                self.config.personas,
            ),
            user_prompt,
        )
        try:
            with self._using_status(lead.id, 'planning'):
                data = chat_json(endpoint, messages, 'task_escalation', ESCALATE_SCHEMA,
                                 on_usage=self._usage('escalate', lead.id),
                                 on_trace=self._trace('escalate', lead.id, task_id=task.id))
        except LLMError:
            self.set_idle()
            return {'action': 'abort', 'message': error_msg, 'new_owner': None}

        action = data.get('action') if data.get('action') in ('clarify', 'reassign', 'abort') else 'abort'
        raw_msg = data.get('message')
        message = raw_msg.strip() if isinstance(raw_msg, str) else ''
        new_owner: str | None = None
        if action == 'reassign':
            if len(self.roster.workers) <= 1:
                action = 'clarify'
            else:
                raw_owner = data.get('new_owner')
                candidate = raw_owner.strip() if isinstance(raw_owner, str) else ''
                worker_ids = {w.id for w in self.roster.workers}
                new_owner = (
                    candidate if candidate in worker_ids and candidate != current_owner
                    else self.roster.pick_peer_reviewer(current_owner).id
                )
                self.tasks = [replace(t, owner=new_owner) if t.id == task.id else t for t in self.tasks]
                self.sessions.pop(task.id, None)

        if action in ('clarify', 'reassign'):
            target_owner = new_owner or current_owner
            if not message:
                message = (
                    f'Reassigned {task.id} from {current_owner} to {target_owner} after failure: {error_msg[:300]}'
                    if action == 'reassign'
                    else f'Retry {task.id} cleanly and address prior failure: {error_msg[:300]}'
                )
            if self.office is not None:
                self.office.post(lead.id, target_owner, 'handoff', message, task_id=task.id)
        else:
            message = message or error_msg

        record = {
            'task_id': task.id,
            'round': round_number,
            'action': action,
            'previous_owner': current_owner,
            'new_owner': new_owner,
            'message': message,
        }
        self.escalations.append(record)
        audience = tuple(dict.fromkeys(aid for aid in (lead.id, current_owner, new_owner) if aid))
        self.events.record(
            'task_escalated', agent_id=lead.id, audience=audience,
            task_id=task.id, round_number=round_number, data=record,
        )
        if ev := self._record_memory(
            'task_escalated', audience, observer=lead.id,
            author=lead.id, task_id=task.id, data=record,
        ):
            self._escalation_journal_ids.setdefault(task.id, []).append(ev.id)
        if action == 'abort':
            self.set_idle()
        return {'action': action, 'message': message, 'new_owner': new_owner}

    def on_task_committed(self, task_id: str, commit: str) -> None:
        owner_id = self._task_worker(task_id).id
        self.events.record('task_completed', agent_id=owner_id,
                           task_id=task_id, round_number=self._round, data={'commit': commit})
        self._record_memory(
            'task_completed', self.roster.ids(), observer=owner_id,
            author=owner_id, task_id=task_id, commit=commit,
        )

    def _run_peer_debate(self, task_id: str, brief: str, desc: str, diff: str,
                         reviewer: AgentProfile, owner_id: str,
                         comments: list[str]) -> tuple[PeerComment, list[int]]:
        owner = self.roster.get(owner_id)
        critique = '; '.join(comments)
        audience = tuple(dict.fromkeys(
            aid for aid in (reviewer.id, owner_id, self.roster.final_reviewer.id) if aid
        ))
        thread: list[dict] = []
        debate_jids: list[int] = []

        def post_turn(author_id: str, to_id: str, text: str) -> None:
            clean = text.strip()
            if not clean:
                return
            thread.append({'author': author_id, 'text': clean})
            self.events.record(
                'peer_debate_turn', agent_id=author_id, audience=audience,
                task_id=task_id, round_number=self._round,
                data={'to': to_id, 'text': clean},
            )
            if self.office is not None:
                self.office.post(author_id, to_id, 'chat', clean, task_id=task_id)
            elif ev := self._record_memory(
                'peer_debate_turn', audience, observer=author_id,
                author=author_id, task_id=task_id, data={'to': to_id, 'text': clean},
            ):
                debate_jids.append(ev.id)

        post_turn(reviewer.id, owner_id, critique)
        owner_prompt = (
            f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\n'
            f'Your diff:\n{diff}\n\nPeer review critique from {reviewer.id}:\n{critique}'
        )
        if mem := self._memory_block(owner_id, collaborators=[reviewer.id], task_text=desc):
            owner_prompt += f'\n\nPrivate memory:\n{mem}'
        owner_msgs = _messages(
            _with_persona(
                owner,
                'You are replying briefly to a peer review comment on your code. Explain your '
                'rationale, acknowledge any real bug, or clarify how it satisfies the task in 1-4 sentences.',
                self.config.personas,
            ),
            owner_prompt,
        )
        try:
            with self._using_status(owner_id, 'talking'):
                owner_reply = chat_text(
                    self.config.worker, owner_msgs,
                    max_tokens=self.config.worker.max_tokens,
                    on_usage=self._usage('peer_debate', owner_id),
                    on_trace=self._trace('peer_debate', owner_id, task_id=task_id),
                )
            post_turn(owner_id, reviewer.id, owner_reply)
            exchange = '\n'.join(f'- {turn["author"]}: {turn["text"]}' for turn in thread)
            rev_prompt = (
                f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\n'
                f'Diff:\n{diff}\n\nPeer review exchange:\n{exchange}'
            )
            if mem := self._memory_block(reviewer.id, collaborators=[owner_id], task_text=desc):
                rev_prompt += f'\n\nPrivate memory:\n{mem}'
            rev_msgs = _messages(
                _with_persona(
                    reviewer,
                    'You are concluding a brief peer-review exchange. Decide whether the author '
                    'resolved your concern (resolved=true) or if an issue remains (resolved=false). '
                    'Reply briefly and, if unresolved, include a concise finding as JSON matching the schema.',
                    self.config.personas,
                ),
                rev_prompt,
            )
            with self._using_status(reviewer.id, 'talking'):
                decision = chat_json(
                    self.config.worker, rev_msgs, 'peer_debate_decision', PEER_DEBATE_SCHEMA,
                    on_usage=self._usage('peer_debate', reviewer.id),
                    on_trace=self._trace('peer_debate', reviewer.id, task_id=task_id),
                )
        except LLMError:
            return PeerComment(task_id, False, comments, reviewer_id=reviewer.id, thread=thread), debate_jids

        rev_reply = decision.get('reply')
        if isinstance(rev_reply, str) and rev_reply.strip():
            post_turn(reviewer.id, owner_id, rev_reply)
        if bool(decision.get('resolved')):
            return PeerComment(task_id, True, comments, reviewer_id=reviewer.id, thread=thread), debate_jids
        raw_finding = decision.get('finding')
        finding_text = raw_finding.strip() if isinstance(raw_finding, str) else ''
        final_comments = [finding_text] if finding_text else comments
        return PeerComment(task_id, False, final_comments, reviewer_id=reviewer.id, thread=thread), debate_jids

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
        reviewers_by_task: dict[str, AgentProfile] = {}
        for task_id in round_tasks:
            owner_id, task = owners_by_task.get(task_id), tasks_by_id.get(task_id)
            related_ids = list(dependents.get(task_id, ())) + (list(task.depends_on) if task else [])
            related_owners = [owners_by_task[rid] for rid in related_ids if rid in owners_by_task]
            reviewers_by_task[task_id] = self.roster.pick_peer_reviewer(owner_id, related_owners)
        self._set_statuses({})

        def review_one(task_id: str) -> tuple[PeerComment, list[int]]:
            owner_id, task = owners_by_task.get(task_id), tasks_by_id.get(task_id)
            reviewer = reviewers_by_task[task_id]
            diff = self.workspace.task_cumulative_diff(task_id, commits[task_id])
            if not diff.strip():
                diff = self.workspace.task_diff(task_id, commits[task_id])
            if not diff.strip():
                return PeerComment(task_id, False, ['Task produced no file changes.'], reviewer_id=reviewer.id), []
            desc = task.description if task is not None else task_id
            user_prompt = f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\nDiff:\n{diff}'
            if mem := self._memory_block(reviewer.id, collaborators=[owner_id] if owner_id else (), task_text=desc):
                user_prompt += f'\n\nPrivate memory:\n{mem}'
            messages = _messages(
                _with_persona(
                    reviewer,
                    'You are a concise code reviewer checking one task diff against its specification. '
                    'Flag bugs, missing requirements, or edge cases and return JSON matching the schema.',
                    self.config.personas,
                ),
                user_prompt,
            )
            try:
                with self._using_status(reviewer.id, 'reviewing'):
                    data = chat_json(self.config.worker, messages, 'peer_review', PEER_REVIEW_SCHEMA,
                                     on_usage=self._usage('peer_review', reviewer.id),
                                     on_trace=self._trace('peer_review', reviewer.id, task_id=task_id))
            except LLMError as error:
                return PeerComment(task_id, False, [f'Peer review error: {error}'], reviewer_id=reviewer.id), []
            raw_comments = data.get('comments')
            comments = [c.strip() for c in raw_comments if isinstance(c, str) and c.strip()] \
                if isinstance(raw_comments, list) else []
            approved = bool(data.get('approved'))
            if not approved and self.config.peer_debate and owner_id and owner_id != reviewer.id and comments:
                return self._run_peer_debate(task_id, brief, desc, diff, reviewer, owner_id, comments)
            return PeerComment(task_id, approved, comments, reviewer_id=reviewer.id), []

        workers = max(1, min(len(round_tasks), self.config.max_workers))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {task_id: pool.submit(review_one, task_id) for task_id in round_tasks}
            for task_id in round_tasks:
                comment, debate_jids = futures[task_id].result()
                if debate_jids:
                    self._peer_journal_ids.setdefault(task_id, []).extend(debate_jids)
                prev = self.peer_comments.get(task_id)
                stored = (
                    replace(comment, thread=[*prev.thread, *comment.thread])
                    if prev is not None and prev.thread else comment
                )
                self.peer_comments[task_id] = stored
                owner_id = owners_by_task.get(task_id)
                audience = tuple(dict.fromkeys(
                    aid for aid in (comment.reviewer_id, owner_id, self.roster.final_reviewer.id) if aid
                ))
                peer_data = {'approved': comment.approved, 'comments': list(comment.comments), 'owner_id': owner_id}
                if comment.thread:
                    peer_data['thread'] = list(comment.thread)
                self.events.record(
                    'peer_reviewed', agent_id=comment.reviewer_id, audience=audience,
                    task_id=task_id, round_number=self._round, data=peer_data,
                )
                if ev := self._record_memory(
                    'peer_reviewed', audience, observer=comment.reviewer_id,
                    author=comment.reviewer_id, task_id=task_id, commit=commits.get(task_id), data=peer_data,
                ):
                    self._peer_journal_ids.setdefault(task_id, []).append(ev.id)
        return []

    def check(self, path: Path) -> list[Finding]:
        self._set_statuses({})
        cmd = self.config.check_command
        if not cmd:
            returncode, bounded = 0, 'No external check command configured.'
            self.last_check = {'command': None, 'returncode': 0, 'output': bounded}
        else:
            if '{candidate}' in cmd:
                cmd = cmd.replace('{candidate}', shlex.quote(str(path)))
            returncode, output = _run_check(cmd, path, self.config.check_timeout)
            bounded = output[:8000]
            self.last_check = {'command': cmd, 'returncode': returncode, 'output': bounded}
        passed = returncode == 0
        self.events.record(
            'check_finished', audience=self.roster.ids(), round_number=self._round,
            data={'returncode': returncode, 'passed': passed, 'output': bounded[:1000]},
        )
        self._record_memory(
            'check_finished', self.roster.ids(),
            evidence={'returncode': returncode, 'passed': passed},
            data={'returncode': returncode, 'passed': passed, 'output': bounded[:500]},
        )
        if passed:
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
                             on_usage=self._usage('check_attribution'),
                             on_trace=self._trace('check_attribution'))
        except LLMError:
            return [self.tasks[-1].id]
        raw_ids = data.get('task_ids')
        picked = list(dict.fromkeys(
            tid for tid in raw_ids if isinstance(tid, str) and tid in valid_ids
        )) if isinstance(raw_ids, list) else []
        return picked or [self.tasks[-1].id]

    def review(self, brief: str, path: Path) -> list[Finding]:
        reviewer = self.roster.final_reviewer
        self._set_statuses({reviewer.id: 'reviewing'})
        try:
            self._observe(reviewer.id, [
                self._plan_journal_id,
                *(eid for ids in self._peer_journal_ids.values() for eid in ids),
            ])
            criteria = '\n'.join(f'- {item}' for item in self.acceptance_criteria) or '- (none)'
            task_lines = '\n'.join(f'- {task.id}: {task.description}' for task in self.tasks)
            check_info = json.dumps(self.last_check, indent=2) if self.last_check else 'Not run.'
            peer_lines = [
                _format_peer_line(t.id, c)
                for t in self.tasks if (c := self.peer_comments.get(t.id)) is not None
            ]
            user_prompt = (
                f'Project brief:\n{brief}\n\nAcceptance criteria:\n{criteria}\n\nTasks:\n{task_lines}\n\n'
                f'Check result:\n{check_info}\n\nPeer review:\n{chr(10).join(peer_lines) or "- (none)"}\n\n'
                f'Candidate diff:\n{self.workspace.candidate_diff()}'
            )
            if mem := self._memory_block(reviewer.id, collaborators=[t.owner for t in self.tasks if t.owner], task_text=brief):
                user_prompt += f'\n\nPrivate memory:\n{mem}'
            messages = _messages(
                _with_persona(
                    reviewer,
                    'You are the final reviewer deciding whether the integrated candidate satisfies the '
                    'project brief and acceptance criteria. Accept if requirements are met; otherwise '
                    'return actionable findings mapped to task IDs as JSON matching the schema.',
                    self.config.personas,
                ),
                user_prompt,
            )
            data = chat_json(self.config.planner, messages, 'final_review', FINAL_REVIEW_SCHEMA,
                             on_usage=self._usage('review', reviewer.id),
                             on_trace=self._trace('review', reviewer.id))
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
            if ev := self._record_memory(
                'final_reviewed', self.roster.ids(), observer=reviewer.id,
                author=reviewer.id, data=entry,
            ):
                self._final_review_journal_ids.append(ev.id)
            return [] if approved else findings
        finally:
            self._set_statuses({})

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
        with self._using_status(lead.id, 'coding'):
            try:
                data = chat_json(self.config.planner, messages, 'conflict_resolution', CONFLICT_SCHEMA,
                                 on_usage=self._usage('conflict', lead.id),
                                 on_trace=self._trace('conflict', lead.id, task_id=task_id))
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
        self._record_memory(
            'conflict_resolved', self.roster.ids(), observer=lead.id,
            author=lead.id, task_id=task_id, data=record,
        )
        self.emit(f'Resolved conflict in {task_id}')
        return True

    def finalize_memory(self, result) -> list[dict]:
        if self.memory is None:
            return []
        outcome = {'status': result.status, 'success': result.success, 'rounds': result.rounds}
        run_ev = self._record_memory(
            'run_finished', self.roster.ids(),
            commit=result.commit, evidence=outcome, data=outcome,
        )
        endpoint = (
            self.config.worker
            if self.servers is not None and self.servers.active == 'worker'
            else self.config.planner
        )
        created_summaries: list[dict] = []
        try:
            for profile in self.roster.profiles:
                owned_peer_ids = [
                    eid
                    for idx, task in enumerate(self.tasks)
                    if self.roster.pick_worker(task.owner, idx).id == profile.id
                    for eid in self._peer_journal_ids.get(task.id, ())
                ]
                self._observe(profile.id, [
                    self._plan_journal_id,
                    *self._final_review_journal_ids,
                    run_ev.id,
                    *owned_peer_ids,
                    *(eid for ids in self._escalation_journal_ids.values() for eid in ids),
                ])
                unprocessed = self.memory.unprocessed_events(profile.id, run_id=self.run_id)
                if not unprocessed:
                    continue
                created: list[Recollection] = []
                if self.config.memory_reflection:
                    self._set_statuses({profile.id: 'reflecting'})
                    colleagues = [p.id for p in self.roster.profiles if p.id != profile.id]
                    colleague_set = set(colleagues)
                    event_lines = '\n'.join(_format_memory_event(ev) for ev in unprocessed)
                    messages = _messages(
                        _with_persona(
                            profile,
                            'You are updating your private work memory after a project run. '
                            'Return concise recollections grounded only in the observed event IDs below as JSON '
                            'matching the schema. Set coworker to a valid colleague ID or null, status to open '
                            'or resolved, kind to recollection (or pattern only with repeated evidence), and '
                            'technical_delta/comfort_delta independently in -1..1 (0 if coworker is null).',
                            self.config.personas,
                        ),
                        f'Project: {self.project_name} (status: {result.status}, rounds: {result.rounds})\n'
                        f'Colleagues: {", ".join(colleagues) or "(none)"}\n\n'
                        f'Observed events:\n{event_lines}',
                    )
                    try:
                        raw = chat_json(
                            endpoint, messages, 'memory_reflection', MEMORY_UPDATE_SCHEMA,
                            on_usage=self._usage('memory_reflection', profile.id),
                            on_trace=self._trace('memory_reflection', profile.id),
                        )
                    except LLMError:
                        raw = None
                    raw_updates = raw.get('updates') if isinstance(raw, dict) and isinstance(raw.get('updates'), list) else []
                    proposed = []
                    for item in raw_updates:
                        if isinstance(item, dict):
                            raw_cw = item.get('coworker')
                            cw = raw_cw.strip() if isinstance(raw_cw, str) else None
                            proposed.append({**item, 'coworker': cw if cw in colleague_set else None})
                    if proposed:
                        created = self.memory.apply_updates(
                            profile.id, proposed, run_id=self.run_id, project=self.project_name,
                        )
                if not created:
                    fallback = self.memory.deterministic_updates(
                        profile.id, run_id=self.run_id, project=self.project_name,
                    )
                    if fallback:
                        created = self.memory.apply_updates(
                            profile.id, fallback, run_id=self.run_id, project=self.project_name,
                        )
                for rec in created:
                    entry = _recollection_dict(rec)
                    self.memory_updates.append(entry)
                    created_summaries.append(entry)
        finally:
            self.set_idle()
        return created_summaries


def _format_peer_line(task_id: str, comment: PeerComment) -> str:
    status = 'approved' if comment.approved else 'flagged'
    who = f' by {comment.reviewer_id}' if comment.reviewer_id else ''
    notes = '; '.join(comment.comments) or 'no comments'
    line = f'- {task_id} [{status}{who}]: {notes}'
    if comment.thread:
        turns = ' -> '.join(
            f'{t["author"]}: {t["text"].replace(chr(10), " ")[:100]}'
            for t in comment.thread
        )
        line += f' (debate: {turns})'
    return line


def _recollection_dict(rec: Recollection) -> dict:
    return {
        'id': rec.id, 'observer': rec.observer, 'coworker': rec.coworker,
        'project': rec.project, 'event_ids': list(rec.event_ids),
        'kind': rec.kind, 'status': rec.status, 'summary': rec.summary,
        'technical_delta': rec.technical_delta, 'comfort_delta': rec.comfort_delta,
    }


def _format_memory_event(ev: JournalEvent) -> str:
    data = ev.data or {}
    who = f' by {ev.author}' if ev.author else ''
    task = f' ({ev.task_id})' if ev.task_id else ''
    if ev.event_type == 'message_sent':
        text = str(data.get('text') or '').replace('\n', ' ').strip()[:160]
        return f'[#{ev.id}] message_sent {ev.author or "?"} -> {data.get("to") or "?"} ({data.get("kind") or "chat"}){task}: {text}'
    if ev.event_type == 'peer_debate_turn':
        text = str(data.get('text') or '').replace('\n', ' ').strip()[:160]
        return f'[#{ev.id}] peer_debate_turn {ev.author or "?"} -> {data.get("to") or "?"}{task}: {text}'
    if ev.event_type == 'task_escalated':
        action = data.get('action') or '?'
        target = f' -> {data["new_owner"]}' if data.get('new_owner') else ''
        msg = str(data.get('message') or '').replace('\n', ' ').strip()[:160]
        return f'[#{ev.id}] task_escalated{who}{task} ({action}{target}){f": {msg}" if msg else ""}'
    if ev.event_type == 'peer_reviewed':
        verdict = 'approved' if data.get('approved') else 'flagged'
        notes = '; '.join(c.strip() for c in (data.get('comments') or ()) if isinstance(c, str) and c.strip())[:160]
        owner = f', owner={data["owner_id"]}' if data.get('owner_id') else ''
        return f'[#{ev.id}] peer_reviewed{who}{task} ({verdict}{owner}){f": {notes}" if notes else ""}'
    if ev.event_type == 'final_reviewed':
        verdict = 'accepted' if data.get('accepted') else 'rejected'
        notes = '; '.join(
            f"{f.get('task_id') or '?'}: {f['message'].strip()}"
            for f in (data.get('findings') or ())
            if isinstance(f, dict) and isinstance(f.get('message'), str) and f['message'].strip()
        )[:160]
        return f'[#{ev.id}] final_reviewed{who} ({verdict}){f": {notes}" if notes else ""}'
    if ev.event_type == 'plan_created':
        tasks = ', '.join(
            f"{t.get('id')}:{t.get('owner')}" for t in (data.get('tasks') or ()) if isinstance(t, dict)
        )[:160]
        return f'[#{ev.id}] plan_created{who}: {tasks}'
    if ev.event_type == 'run_finished':
        return f'[#{ev.id}] run_finished (status={data.get("status")}, success={data.get("success")}, rounds={data.get("rounds")})'
    if ev.event_type == 'conflict_resolved':
        paths = ', '.join(str(p) for p in (data.get('paths') or ()))[:120]
        return f'[#{ev.id}] conflict_resolved{who}{task}: {paths}'
    return f'[#{ev.id}] {ev.event_type}{who}{task}'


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
