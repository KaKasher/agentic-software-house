from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path
import time

from ..events import EventLog
from ..environment import EnvironmentSetupError, RunEnvironment
from ..llm import Endpoint, LLMError, chat_text
from ..memory import MemoryJournal
from ..office import OfficeMessage, OfficeServer
from ..orchestrator import Finding, Task, WorkerFailure
from ..pi import PiRunner
from ..roster import AgentProfile, Roster, load_roster
from ..runtime import NDJSONLog
from ..servers import ServerManager
from ..workspace import Workspace
from .checks import run_acceptance_check, run_escalation
from .memory_bridge import LiveMemoryBridge
from .planner import run_planning
from .prompts import (
    PHASE_TARGET,
    PI_TOOL_INSTRUCTION,
    PI_TOOL_INSTRUCTION_EXEC,
    make_messages,
    with_persona,
)
from .review import PeerComment, resolve_merge_conflict, run_final_review, run_peer_review
from .reviewer_tests import run_reviewer_tests
from .status import ColleagueStatusTracker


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
    fixed_plan: dict | None = None
    reviewer_tests: bool = False
    reviewer_suite: str | None = None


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
        if config.reviewer_suite is not None and not config.reviewer_tests:
            raise ValueError('A fixed suite requires reviewer testing')
        if config.reviewer_tests and (config.allow_exec or config.check_command):
            raise ValueError('Reviewer testing requires worker execution and external checks disabled')
        self.config = config
        self.workspace = workspace
        self.servers = servers
        self.roster = roster if roster is not None else load_roster()
        self.events = events if events is not None else EventLog(workspace.output / 'events.jsonl')
        self.llm_log_path = workspace.output / 'llm-calls.ndjson'
        self._llm_log = NDJSONLog(self.llm_log_path)
        self.memory = memory
        self.project_name = (project_name or '').strip() or workspace.output.name.strip() or 'project'
        self.run_id = (run_id or '').strip() or workspace.output.name.strip() or 'run'
        self.memory_bridge = LiveMemoryBridge(memory, project_name=self.project_name, run_id=self.run_id)
        self.memory_updates = self.memory_bridge.updates
        self._external_office = office
        self.office: OfficeServer | None = office
        self._office_history: list[OfficeMessage] = []
        self.statuses = ColleagueStatusTracker(self.roster, self.events)
        self._round: int | None = None
        self._aborting = False
        self._brief: str = ''
        self.emit = emit
        self.environment = RunEnvironment(workspace.output, emit)
        w = config.worker
        self.context_window = w.context_window
        self.runner = PiRunner(
            w, workspace.output, resume=config.resume_sessions, max_turns=config.max_turns,
            allow_exec=config.allow_exec, exec_timeout=config.exec_timeout, reviewer_tests=config.reviewer_tests,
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
        if self.statuses.has_emitted:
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
        self.statuses.round_number = round_number

    def abort(self) -> None:
        self._aborting = True
        self.runner.abort()

    def set_idle(self) -> None:
        self.statuses.set_idle()

    def on_batch(self, batch: list[str], remaining: list[str]) -> None:
        active_pairs = [(self._task_worker(tid).id, tid) for tid in batch]
        waiting_owners = {self._task_worker(tid).id for tid in remaining}
        self.statuses.on_batch(active_pairs, waiting_owners)

    def before_phase(self, phase: str) -> None:
        self.events.record('phase_changed', round_number=self._round, data={'phase': phase})
        if phase == 'plan' and self.config.fixed_plan is not None:
            return
        if self.servers is not None:
            self.servers.ensure(PHASE_TARGET[phase])

    def usage_cb(self, phase: str, agent_id: str | None = None):
        return lambda usage: self.events.record_usage(usage, phase=phase, agent_id=agent_id)

    def trace_cb(self, phase: str, agent_id: str | None = None, *, task_id: str | None = None):
        def record(entry: dict) -> None:
            with self._llm_log.lock:
                seq = self._llm_log.next_seq_locked()
                row = {
                    'seq': seq,
                    'seconds': round(time.perf_counter() - self.events.started, 3),
                    'phase': phase,
                    **({'agent_id': agent_id} if agent_id is not None else {}),
                    **({'task_id': task_id} if task_id is not None else {}),
                    **({'round': self._round} if self._round is not None else {}),
                    **entry,
                }
                self._llm_log.append_locked(row)
        return record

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
        if ev := self.memory_bridge.record(
            'message_sent', msg.audience, observer=msg.author,
            author=msg.author, task_id=msg.task_id, data=msg.to_dict(),
        ):
            self.memory_bridge.msg_journal_ids[msg.id] = ev.id

    def _on_messages_observed(self, agent_id: str, messages: list[OfficeMessage]) -> None:
        self.events.record(
            'message_observed', agent_id=agent_id, round_number=self._round,
            data={'message_ids': [m.id for m in messages]},
        )
        ids = self.memory_bridge.msg_journal_ids
        self.memory_bridge.observe(agent_id, [ids[m.id] for m in messages if m.id in ids])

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
        if mem := self.memory_bridge.block(recipient_id, collaborators=[msg.author], task_text=msg.text):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = make_messages(
            with_persona(
                profile,
                'You are replying briefly in team chat to a colleague who asked for help. '
                'Give a direct, practical answer in 1-4 sentences.',
                self.config.personas,
            ),
            user_prompt,
        )
        try:
            with self.statuses.using(recipient_id, 'talking'):
                return chat_text(
                    self.config.worker, messages,
                    on_usage=self.usage_cb('office_chat', recipient_id),
                    on_trace=self.trace_cb('office_chat', recipient_id, task_id=msg.task_id),
                )
        except LLMError:
            return None

    def plan(self, brief: str) -> list[Task]:
        return self.plan_for_workers(brief, self.config.max_workers)

    def plan_for_workers(self, brief: str, worker_slots: int) -> list[Task]:
        self._brief = brief
        if self.config.allow_exec:
            path = self.workspace.candidate
            self.environment.capabilities = self.environment.probe(path)
            packages = self.environment.prepare(path)
            if packages is not None:
                self.environment.capabilities = self.environment.probe(path, packages)
            self.events.record('environment_probed', data=self.environment.capabilities)
        return run_planning(self, brief, worker_slots)

    def work(self, task, path, feedback):
        worker = self._task_worker(task)
        self.events.record('task_started', agent_id=worker.id, task_id=task.id, round_number=self._round)
        if self.servers is not None:
            self.servers.ensure('worker')
        tool_instruction = PI_TOOL_INSTRUCTION_EXEC if self.config.allow_exec else PI_TOOL_INSTRUCTION
        persona = worker.prompt_text(enabled=self.config.personas)
        if self.config.reviewer_tests:
            # General personas ask for checks even when the worker cannot execute them.
            persona = f'You are {worker.name}.' if self.config.personas else ''
            tool_instruction = (
                'Implement only the assigned production files. Use ls and read to inspect code, '
                'then write or edit. You may read back your changes. The final reviewer handles '
                'all testing. Never create tests, verification scripts, sample data or scratch files. '
                'Once implementation is complete, stop using tools and summarize the changes.'
            )
        system_prompt = f'{persona}\n\n{tool_instruction}' if persona else None
        if self.config.reviewer_tests and not persona:
            system_prompt = tool_instruction
        if self.memory is not None:
            self.memory_bridge.observe(worker.id, [
                self.memory_bridge.plan_journal_id,
                *self.memory_bridge.peer_journal_ids.get(task.id, ()),
                *self.memory_bridge.escalation_journal_ids.get(task.id, ()),
                *self.memory_bridge.final_review_journal_ids,
            ])
            prereq = set(task.depends_on)
            collaborators = [
                *(self._task_worker(t).id for t in self.tasks if t.id in prereq or task.id in t.depends_on),
                self.roster.team_lead.id,
            ]
            if mem := self.memory_bridge.block(worker.id, collaborators=collaborators, task_text=task.description):
                system_prompt = f'{system_prompt or tool_instruction}\n\nPrivate memory:\n{mem}'
        office_active = self.office is not None and self.office.url is not None
        office_url = self.office.url if office_active else None
        teammates = [p.id for p in self.roster.profiles if p.id != worker.id] if office_active else None
        attempt = None
        self.statuses.start_task(worker.id, task.id)
        try:
            packages = self.environment.prepare(path) if self.config.allow_exec else None
            setup_enabled = self.config.allow_exec
            prepared = {packages}
            with self.office.busy(worker.id) if office_active else nullcontext():
                while True:
                    attempt = self.runner.run(
                        task, path, feedback, system_prompt=system_prompt,
                        agent_id=worker.id, office_url=office_url, teammates=teammates,
                        brief=self._brief[:4000] if self._brief else None,
                        python_packages=packages, dependency_setup=setup_enabled,
                    )
                    if attempt is None or not attempt.setup_requested:
                        break
                    if attempt.usage:
                        self.events.record_usage(attempt.usage, phase='work', agent_id=worker.id)
                    attempt = None
                    packages = self.environment.prepare(path)
                    setup_enabled = packages not in prepared
                    prepared.add(packages)
                    self.events.record('dependencies_prepared', agent_id=worker.id, task_id=task.id,
                                       round_number=self._round,
                                       data={'environment': packages.name if packages else None})
                    setup_result = (
                        'Declared Python dependencies are ready. Continue from the existing files.'
                        if setup_enabled else
                        'The manifest resolves to the current environment. Continue with the available tools.'
                    )
                    feedback = [*feedback, setup_result]
            if task.owned_files:
                outside = self.workspace.unassigned_changes(path, task.owned_files)
                if outside:
                    message = (f'Changes outside task ownership: {outside[:10]}. '
                               f'Only edit {list(task.owned_files)}.')
                    if attempt is not None:
                        attempt.status = 'failed'
                        attempt.error = attempt.handoff = message
                    raise WorkerFailure(message, attempt=attempt)
        except EnvironmentSetupError as error:
            checkpoint = self.workspace.checkpoint_task(task.id, owned_files=task.owned_files)
            message = f'Worker environment setup blocked: {error}'
            self.events.record('task_failed', agent_id=worker.id, task_id=task.id,
                               round_number=self._round, data={'error': message, 'checkpoint': checkpoint})
            raise WorkerFailure(message) from error
        except WorkerFailure as error:
            attempt = error.attempt
            if attempt is not None and (
                self._aborting or attempt.stop_reason == 'length' or attempt.handoff
                or (attempt.error or '').startswith(('Pi reached the ', 'Pi worker timed out'))
            ):
                attempt.checkpoint = self.workspace.checkpoint_task(task.id, owned_files=task.owned_files)
            self.events.record(
                'task_failed', agent_id=worker.id, task_id=task.id,
                round_number=self._round, data={
                    'error': str(error)[:1000],
                    **({'stop_reason': attempt.stop_reason} if attempt and attempt.stop_reason else {}),
                    **({'checkpoint': attempt.checkpoint} if attempt and attempt.checkpoint else {}),
                },
            )
            raise
        finally:
            if attempt is not None and attempt.usage:
                self.events.record_usage(attempt.usage, phase='work', agent_id=worker.id)
            self.statuses.finish_task(worker.id, task.id)

    def escalate(self, brief: str, task: Task, error_msg: str, round_number: int) -> dict:
        return run_escalation(self, brief, task, error_msg, round_number)

    def on_task_committed(self, task_id: str, commit: str) -> None:
        owner_id = self._task_worker(task_id).id
        self.events.record(
            'task_completed', agent_id=owner_id,
            task_id=task_id, round_number=self._round, data={'commit': commit},
        )
        if ev := self.memory_bridge.record(
            'task_completed', self.roster.ids(), observer=owner_id,
            author=owner_id, task_id=task_id, commit=commit,
        ):
            self.memory_bridge.shared_journal_ids.append(ev.id)

    def peer_review(self, brief: str, round_tasks: list[str], commits: dict[str, str]) -> list[Finding]:
        return run_peer_review(self, brief, round_tasks, commits)

    def check(self, path: Path) -> list[Finding]:
        if self.config.reviewer_tests:
            return run_reviewer_tests(self, path)
        return run_acceptance_check(self, path)

    def review(self, brief: str, path: Path) -> list[Finding]:
        return run_final_review(self, brief, path)

    def resolve_conflict(self, task_id: str, directory: Path, paths: list[str]) -> bool:
        return resolve_merge_conflict(self, task_id, directory, paths)

    def finalize_memory(self, result) -> list[dict]:
        return self.memory_bridge.finalize_memory(self, result)
