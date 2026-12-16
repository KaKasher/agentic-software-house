from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Iterable, Protocol, runtime_checkable

from .environment import EnvironmentSetupError
from .runtime import is_strict_int
from .workspace import GitConflict, Workspace


class ReviewFailure(Exception):
    """The reviewer could not return a verdict for an integrated candidate."""


class WorkerFailure(Exception):
    def __init__(self, message: str = '', *, attempt=None):
        self.attempt = attempt
        super().__init__(message)


@dataclass(frozen=True)
class Task:
    id: str
    description: str
    depends_on: tuple[str, ...] = ()
    context_k: int = 64
    owner: str | None = None
    check_command: str | None = None
    owned_files: tuple[str, ...] = ()


@dataclass(frozen=True)
class Finding:
    task_id: str
    message: str


@dataclass(frozen=True)
class EscalationDecision:
    action: str
    new_owner: str | None = None
    message: str | None = None


@dataclass
class Result:
    success: bool
    status: str
    rounds: int
    candidate: Path
    commit: str | None = None
    findings: list[Finding] = field(default_factory=list)


@runtime_checkable
class TaskBackend(Protocol):
    def plan(self, brief: str) -> Iterable[Task]: ...
    def work(self, task: Task, path: Path, feedback: list[str]) -> object: ...
    def check(self, candidate: Path) -> Iterable[Finding]: ...
    def review(self, brief: str, candidate: Path) -> Iterable[Finding]: ...


def validate_and_order_tasks(
    tasks: Iterable[Task],
) -> tuple[dict[str, Task], list[str], dict[str, set[str]]]:
    """Validate task IDs/dependencies and return (by_id, topological_order, ancestors)."""
    task_list = list(tasks)
    if not task_list:
        raise ValueError('plan must contain at least one task')
    by_id: dict[str, Task] = {}
    for task in task_list:
        if not isinstance(task.id, str) or not task.id.strip() or task.id in by_id:
            raise ValueError(f'invalid or duplicate task ID: {task.id!r}')
        if not is_strict_int(task.context_k) or not 0 < task.context_k <= 256:
            raise ValueError(f'invalid context size for {task.id}')
        by_id[task.id] = task
    for task in task_list:
        for dep in task.depends_on:
            if dep not in by_id:
                raise ValueError(f'task {task.id!r} depends on unknown task {dep!r}')

    order: list[str] = []
    remaining = set(by_id)
    while remaining:
        ready = [
            task.id for task in task_list
            if task.id in remaining and all(dep in order for dep in task.depends_on)
        ]
        if not ready:
            raise ValueError('task dependencies contain a cycle')
        order.extend(ready)
        remaining.difference_update(ready)

    ancestors: dict[str, set[str]] = {}
    for task_id in order:
        deps = set(by_id[task_id].depends_on)
        for dep in by_id[task_id].depends_on:
            deps.update(ancestors[dep])
        ancestors[task_id] = deps
    return by_id, order, ancestors


def _select_batch(
    order: list[str],
    pending: set[str],
    done: set[str],
    by_id: dict[str, Task],
    workers: int,
    live_context: int | None,
    emit,
) -> list[str]:
    ready = [
        task_id for task_id in order
        if task_id in pending and all(dep in done for dep in by_id[task_id].depends_on)
    ]
    batch: list[str] = []
    busy_owners: set[str] = set()
    waiting_for_owner: list[str] = []
    largest = 0
    for task_id in ready:
        if len(batch) == workers:
            break
        task = by_id[task_id]
        if task.owner and task.owner in busy_owners:
            waiting_for_owner.append(task_id)
            continue
        size = max(largest, task.context_k)
        if live_context is None and (len(batch) + 1) * size > 256:
            continue
        batch.append(task_id)
        largest = size
        if task.owner:
            busy_owners.add(task.owner)
    if not batch:
        raise RuntimeError('no runnable tasks')
    if live_context is None:
        emit(f'Worker layout: {len(batch)} x {256 // len(batch)}K')
    else:
        emit(f'Pi worker batch: {len(batch)} x {live_context} tokens')
        if len(batch) < workers and pending - set(batch):
            if waiting_for_owner:
                emit('Ready tasks waiting for their assigned colleagues: ' + ', '.join(waiting_for_owner))
            else:
                emit('Remaining tasks are waiting for dependencies')
    return batch


def _execute_batch(
    backend,
    batch: list[str],
    by_id: dict[str, Task],
    paths: dict[str, Path],
    feedback: dict[str, list[str]],
    emit,
    exhausted: set[str],
) -> list[Finding]:
    failures: list[Finding] = []
    pool = ThreadPoolExecutor(max_workers=len(batch))
    try:
        futures = {
            pool.submit(backend.work, by_id[task_id], paths[task_id], feedback[task_id]): task_id
            for task_id in batch
        }
        abort_remaining = getattr(backend, 'abort', None)
        for future in as_completed(futures):
            task_id = futures[future]
            try:
                future.result()
            except WorkerFailure as error:
                failures.append(Finding(task_id, str(error)))
                emit(f'Worker failed for {task_id}: {error}')
                if (task_id in exhausted and abort_remaining is not None
                        and any(not item.done() for item in futures)):
                    emit(f'No recovery left for {task_id}. Stopping remaining workers.')
                    abort_remaining()
                    abort_remaining = None
    except BaseException:
        abort = getattr(backend, 'abort', None)
        if abort is not None:
            abort()
        pool.shutdown(wait=True, cancel_futures=True)
        raise
    else:
        pool.shutdown(wait=True)
    return failures


def _commit_tasks(
    task_ids: Iterable[str],
    workspace: Workspace,
    commits: dict[str, str],
    pending: set[str],
    done: set[str],
    on_task_committed,
    emit,
) -> None:
    for task_id in task_ids:
        commits[task_id] = workspace.commit_task(task_id)
        if on_task_committed is not None:
            on_task_committed(task_id, commits[task_id])
        emit(f'Completed {task_id}')
        pending.discard(task_id)
        done.add(task_id)


def _normalize_decision(raw) -> EscalationDecision | None:
    if isinstance(raw, EscalationDecision):
        return raw if raw.action in ('clarify', 'reassign') else None
    if isinstance(raw, dict) and raw.get('action') in ('clarify', 'reassign'):
        return EscalationDecision(
            action=raw['action'],
            new_owner=raw.get('new_owner'),
            message=raw.get('message'),
        )
    return None


def _handle_batch_failures(
    *,
    brief: str,
    round_number: int,
    max_rounds: int,
    failures: list[Finding],
    escalate,
    escalated: set[str],
    by_id: dict[str, Task],
    emit,
) -> list[Finding] | None:
    decisions: list[tuple[Finding, EscalationDecision]] = []
    if (escalate is not None and round_number < max_rounds
            and all(f.task_id not in escalated for f in failures)):
        raw_decisions = [
            (f, _normalize_decision(escalate(brief, by_id[f.task_id], f.message, round_number)))
            for f in failures
        ]
        if all(d is not None for _, d in raw_decisions):
            decisions = [(f, d) for f, d in raw_decisions if d is not None]
    if not decisions:
        return None
    escalation_findings: list[Finding] = []
    for failure, decision in decisions:
        new_owner = decision.new_owner
        if decision.action == 'reassign' and isinstance(new_owner, str) and new_owner.strip():
            by_id[failure.task_id] = replace(by_id[failure.task_id], owner=new_owner.strip())
        escalated.add(failure.task_id)
        msg = decision.message
        text = msg.strip() if isinstance(msg, str) and msg.strip() else failure.message
        escalation_findings.append(Finding(failure.task_id, text))
        emit(f'Escalated {failure.task_id}: {decision.action}')
    return escalation_findings


def run_project(brief: str, backend, workspace: Workspace, max_rounds: int = 3,
                max_workers: int = 4, emit=print) -> Result:
    if max_rounds < 1 or max_workers < 1:
        raise ValueError('max_rounds and max_workers must be positive')
    if not brief.strip():
        raise ValueError('project description must not be empty')
    workers = min(max_workers, 4)
    before_phase = getattr(backend, 'before_phase', None)
    if before_phase is not None:
        before_phase('plan')
    plan_for_workers = getattr(backend, 'plan_for_workers', None)
    try:
        tasks = plan_for_workers(brief, workers) if plan_for_workers is not None else backend.plan(brief)
    except EnvironmentSetupError as error:
        return Result(False, 'environment_blocked', 0, workspace.candidate,
                      findings=[Finding('environment', str(error))])
    by_id, order, ancestors = validate_and_order_tasks(tasks)

    commits: dict[str, str] = {}
    pending = set(order)
    feedback: dict[str, list[str]] = {task_id: [] for task_id in order}
    findings: list[Finding] = []
    candidate_commit: str | None = None
    live_context = getattr(backend, 'context_window', None)
    if live_context is not None:
        emit(f'Pi configuration: up to {workers} worker(s), {live_context} tokens per worker')
    resolver = getattr(backend, 'resolve_conflict', None)
    peer_review = getattr(backend, 'peer_review', None)
    on_round = getattr(backend, 'on_round', None)
    on_task_committed = getattr(backend, 'on_task_committed', None)
    escalate = getattr(backend, 'escalate', None)
    on_batch = getattr(backend, 'on_batch', None)
    escalated: set[str] = set()

    for round_number in range(1, max_rounds + 1):
        if on_round is not None:
            on_round(round_number)
        emit(f'Round {round_number}: working on {len(pending)} task(s)')
        round_tasks = [task_id for task_id in order if task_id in pending]
        done = set(order) - pending
        dependency_conflict: GitConflict | None = None
        escalation_findings: list[Finding] = []
        if before_phase is not None:
            before_phase('work')

        while pending:
            batch = _select_batch(order, pending, done, by_id, workers, live_context, emit)
            paths: dict[str, Path] = {}
            for task_id in batch:
                deps = [(dep, commits[dep]) for dep in order if dep in ancestors[task_id]]
                try:
                    paths[task_id] = workspace.start_task(task_id, deps, resolve=resolver)
                except GitConflict as conflict:
                    dependency_conflict = conflict
                    break
                emit(f'Started {task_id}')
            if dependency_conflict is not None:
                break
            if on_batch is not None:
                on_batch(list(batch), [tid for tid in order if tid in pending and tid not in batch])

            exhausted = escalated if escalate is not None and round_number < max_rounds else set(batch)
            failures = _execute_batch(backend, batch, by_id, paths, feedback, emit, exhausted)
            failed_ids = {failure.task_id for failure in failures}
            _commit_tasks(
                (task_id for task_id in batch if task_id not in failed_ids),
                workspace, commits, pending, done, on_task_committed, emit,
            )
            if failures:
                escalation_findings = _handle_batch_failures(
                    brief=brief, round_number=round_number, max_rounds=max_rounds,
                    failures=failures, escalate=escalate, escalated=escalated,
                    by_id=by_id, emit=emit,
                ) or []
                if escalation_findings:
                    break
                return Result(False, 'worker_failed', round_number, workspace.candidate,
                              candidate_commit, failures)

        if escalation_findings:
            findings = escalation_findings
        else:
            peer_findings: list[Finding] = []
            if dependency_conflict is None and peer_review is not None:
                emit(f'Running peer review on {len(round_tasks)} task(s)')
                if before_phase is not None:
                    before_phase('peer_review')
                peer_findings = list(peer_review(brief, round_tasks, dict(commits)))

            if peer_findings:
                findings = peer_findings
                emit(f'Found {len(findings)} issue(s)')
            else:
                try:
                    if dependency_conflict is not None:
                        raise dependency_conflict
                    emit('Merging worker commits')
                    candidate_commit = workspace.integrate(
                        [(task_id, commits[task_id]) for task_id in order], resolve=resolver,
                    )
                except GitConflict as conflict:
                    candidate_commit = None
                    findings = [Finding(conflict.task_id, str(conflict) + '\n' + conflict.diff)]
                    emit(f'Integration conflict in {conflict.task_id}')
                else:
                    try:
                        emit('Running acceptance tests')
                        findings = list(backend.check(workspace.candidate))
                        if not findings:
                            emit('Tests passed; reviewing candidate')
                            if before_phase is not None:
                                before_phase('review')
                            findings = list(backend.review(brief, workspace.candidate))
                    except ReviewFailure as error:
                        emit(f'Final review failed: {error}')
                        return Result(False, 'review_failed', round_number, workspace.candidate,
                                      candidate_commit, [Finding('review', str(error))])
                    if not findings:
                        emit('Project approved')
                        return Result(True, 'accepted', round_number, workspace.candidate,
                                      candidate_commit, [])
                    emit(f'Found {len(findings)} issue(s)')

        unknown = [finding.task_id for finding in findings if finding.task_id not in by_id]
        if unknown:
            raise ValueError(f'finding refers to unknown task: {unknown[0]!r}')
        if round_number == max_rounds:
            break
        affected = {finding.task_id for finding in findings} | pending
        for task_id in order:
            if ancestors[task_id] & affected:
                affected.add(task_id)
        pending = affected
        feedback = {
            task_id: [finding.message for finding in findings if finding.task_id == task_id]
            for task_id in order
        }
        emit('Retrying: ' + ', '.join(task_id for task_id in order if task_id in pending))

    emit('Project stopped after maximum rounds')
    return Result(False, 'round_limit', max_rounds, workspace.candidate,
                  candidate_commit, findings)
