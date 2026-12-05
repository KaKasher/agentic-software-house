from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from pathlib import Path

from .workspace import GitConflict


class WorkerFailure(Exception):
    pass


@dataclass(frozen=True)
class Task:
    id: str
    description: str
    depends_on: tuple[str, ...] = ()
    context_k: int = 64
    owner: str | None = None


@dataclass(frozen=True)
class Finding:
    task_id: str
    message: str


@dataclass
class Result:
    success: bool
    status: str
    rounds: int
    candidate: Path
    commit: str | None = None
    findings: list[Finding] = field(default_factory=list)


def run_project(brief, backend, workspace, max_rounds=3, max_workers=4, emit=print):
    if max_rounds < 1 or max_workers < 1:
        raise ValueError('max_rounds and max_workers must be positive')
    if not brief.strip():
        raise ValueError('project description must not be empty')
    before_phase = getattr(backend, 'before_phase', None)
    if before_phase is not None:
        before_phase('plan')
    tasks = list(backend.plan(brief))
    if not tasks:
        raise ValueError('plan must contain at least one task')
    by_id = {}
    for task in tasks:
        if not isinstance(task.id, str) or not task.id.strip() or task.id in by_id:
            raise ValueError(f'invalid or duplicate task ID: {task.id!r}')
        if not isinstance(task.context_k, int) or not 0 < task.context_k <= 256:
            raise ValueError(f'invalid context size for {task.id}')
        by_id[task.id] = task
    for task in tasks:
        if any(dep not in by_id for dep in task.depends_on):
            raise ValueError(f'unknown dependency for {task.id}')

    order = []
    remaining = set(by_id)
    while remaining:
        ready = [task.id for task in tasks if task.id in remaining and
                 all(dep in order for dep in task.depends_on)]
        if not ready:
            raise ValueError('task dependencies contain a cycle')
        order.extend(ready)
        remaining.difference_update(ready)

    ancestors = {}
    for task_id in order:
        deps = set(by_id[task_id].depends_on)
        for dep in by_id[task_id].depends_on:
            deps.update(ancestors[dep])
        ancestors[task_id] = deps

    commits = {}
    pending = set(order)
    feedback = {task_id: [] for task_id in order}
    findings = []
    candidate_commit = None
    workers = min(max_workers, 4)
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
        dependency_conflict = None
        escalation_findings = []
        if before_phase is not None:
            before_phase('work')
        while pending:
            ready = [task_id for task_id in order if task_id in pending and
                     all(dep in done for dep in by_id[task_id].depends_on)]
            if live_context is None:
                batch = []
                largest = 0
                for task_id in ready:
                    size = max(largest, by_id[task_id].context_k)
                    if len(batch) < workers and (len(batch) + 1) * size <= 256:
                        batch.append(task_id)
                        largest = size
                if batch:
                    emit(f'Worker layout: {len(batch)} x {256 // len(batch)}K')
            else:
                batch = ready[:workers]
                emit(f'Pi worker batch: {len(batch)} x {live_context} tokens')
            if not batch:
                raise RuntimeError('no runnable tasks')
            paths = {}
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
            failures = []
            pool = ThreadPoolExecutor(max_workers=len(batch))
            try:
                futures = {task_id: pool.submit(backend.work, by_id[task_id],
                                                paths[task_id], feedback[task_id])
                           for task_id in batch}
                for task_id in batch:
                    try:
                        futures[task_id].result()
                    except WorkerFailure as error:
                        failures.append(Finding(task_id, str(error)))
                        emit(f'Worker failed for {task_id}: {error}')
            except BaseException:
                abort = getattr(backend, 'abort', None)
                if abort is not None:
                    abort()
                pool.shutdown(wait=True, cancel_futures=True)
                raise
            else:
                pool.shutdown(wait=True)
            if failures:
                decisions = []
                if (escalate is not None and round_number < max_rounds
                        and all(f.task_id not in escalated for f in failures)):
                    decisions = [
                        (f, escalate(brief, by_id[f.task_id], f.message, round_number))
                        for f in failures
                    ]
                if decisions and all(
                    isinstance(d, dict) and d.get('action') in ('clarify', 'reassign')
                    for _, d in decisions
                ):
                    failed_ids = {f.task_id for f in failures}
                    for task_id in batch:
                        if task_id not in failed_ids:
                            commits[task_id] = workspace.commit_task(task_id)
                            if on_task_committed is not None:
                                on_task_committed(task_id, commits[task_id])
                            emit(f'Completed {task_id}')
                            pending.discard(task_id)
                            done.add(task_id)
                    for failure, decision in decisions:
                        action = decision['action']
                        new_owner = decision.get('new_owner')
                        if action == 'reassign' and isinstance(new_owner, str) and new_owner.strip():
                            by_id[failure.task_id] = replace(by_id[failure.task_id], owner=new_owner.strip())
                        escalated.add(failure.task_id)
                        msg = decision.get('message')
                        text = msg.strip() if isinstance(msg, str) and msg.strip() else failure.message
                        escalation_findings.append(Finding(failure.task_id, text))
                        emit(f'Escalated {failure.task_id}: {action}')
                    break
                return Result(False, 'worker_failed', round_number, workspace.candidate,
                              candidate_commit, failures)
            for task_id in batch:
                commits[task_id] = workspace.commit_task(task_id)
                if on_task_committed is not None:
                    on_task_committed(task_id, commits[task_id])
                emit(f'Completed {task_id}')
            pending.difference_update(batch)
            done.update(batch)

        if escalation_findings:
            findings = escalation_findings
        else:
            peer_findings = []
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
                    candidate_commit = workspace.integrate([(task_id, commits[task_id])
                                                             for task_id in order], resolve=resolver)
                except GitConflict as conflict:
                    candidate_commit = None
                    findings = [Finding(conflict.task_id,
                                        str(conflict) + '\n' + conflict.diff)]
                    emit(f'Integration conflict in {conflict.task_id}')
                else:
                    emit('Running acceptance tests')
                    findings = list(backend.check(workspace.candidate))
                    if not findings:
                        emit('Tests passed; reviewing candidate')
                        if before_phase is not None:
                            before_phase('review')
                        findings = list(backend.review(brief, workspace.candidate))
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
        feedback = {task_id: [finding.message for finding in findings
                              if finding.task_id == task_id]
                    for task_id in order}
        emit('Retrying: ' + ', '.join(task_id for task_id in order if task_id in pending))

    emit('Project stopped after maximum rounds')
    return Result(False, 'round_limit', max_rounds, workspace.candidate,
                  candidate_commit, findings)
