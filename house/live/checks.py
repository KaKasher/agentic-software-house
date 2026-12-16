from dataclasses import replace
import os
from pathlib import Path
import re
import shlex
import subprocess

from ..environment import EnvironmentSetupError
from ..llm import LLMError, chat_json
from ..orchestrator import Finding, Task
from ..runtime import terminate_process_group
from .prompts import (
    ATTRIBUTE_SCHEMA,
    ENV_FAILURE_MARKERS,
    ESCALATE_SCHEMA,
    make_messages,
    with_persona,
)


def _combine_output(stdout, stderr) -> str:
    parts = []
    for stream in (stdout, stderr):
        if isinstance(stream, bytes):
            stream = stream.decode('utf-8', errors='replace')
        if stream and stream.strip():
            parts.append(stream.strip())
    return '\n'.join(parts)


def run_check_command(cmd: str, path: Path, timeout: float, env: dict[str, str] | None = None) -> tuple[int, str]:
    with subprocess.Popen(
        cmd, shell=True, cwd=path, env={**os.environ, 'CANDIDATE_DIR': str(path), **(env or {})},
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        encoding='utf-8', errors='replace',
        start_new_session=os.name == 'posix',
    ) as proc:
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
            output = _combine_output(stdout, stderr) or f'Check exited with status {proc.returncode}.'
            return proc.returncode, output
        except subprocess.TimeoutExpired as error:
            terminate_process_group(proc, timeout=0.5)
            stdout, stderr = proc.communicate()
            partial = _combine_output(stdout or error.stdout, stderr or error.stderr)
            header = f'Check command timed out after {timeout:g}s.'
            return -1, f'{header}\n{partial}' if partial else header


def _mentions_path(output: str, needle: str) -> bool:
    return bool(re.search(rf'(?<![A-Za-z0-9_-]){re.escape(needle)}(?![A-Za-z0-9_.-])', output))


def attribute_failure(backend, output: str) -> list[str]:
    if len(backend.tasks) == 1:
        return [backend.tasks[0].id]
    files_by_task = {}
    for task in backend.tasks:
        try:
            files_by_task[task.id] = backend.workspace.task_files(task.id)
        except KeyError:
            pass
    basename_owners: dict[str, set[str]] = {}
    for task_id, paths in files_by_task.items():
        for rel in paths:
            basename_owners.setdefault(Path(rel).name, set()).add(task_id)
    matched = []
    for task in backend.tasks:
        for rel in files_by_task.get(task.id, ()):
            name = Path(rel).name
            if _mentions_path(output, rel) or (
                len(basename_owners.get(name, ())) == 1 and _mentions_path(output, name)
            ):
                matched.append(task.id)
                break
    if matched:
        return matched

    if backend.servers is not None:
        backend.servers.ensure('worker')
    valid_ids = {task.id for task in backend.tasks}
    summary = '\n'.join(
        f'- {t.id}: {t.description} (files: {", ".join(files_by_task.get(t.id, ())) or "none"})'
        for t in backend.tasks
    )
    messages = make_messages(
        'Pick the task ID(s) responsible for the failing acceptance check. '
        'Only return IDs from the provided list as JSON matching the schema.',
        f'Tasks:\n{summary}\n\nFailure output:\n{output}',
    )
    try:
        data = chat_json(
            backend.config.worker, messages, 'attribute_failure', ATTRIBUTE_SCHEMA,
            on_usage=backend.usage_cb('check_attribution'),
            on_trace=backend.trace_cb('check_attribution'),
        )
    except LLMError:
        return [backend.tasks[-1].id]
    raw_ids = data.get('task_ids')
    picked = list(dict.fromkeys(
        tid for tid in raw_ids if isinstance(tid, str) and tid in valid_ids
    )) if isinstance(raw_ids, list) else []
    return picked or [backend.tasks[-1].id]


def run_acceptance_check(backend, path: Path) -> list[Finding]:
    backend.statuses.set_idle()
    cmd = backend.config.check_command
    if not cmd:
        returncode, bounded = 0, 'No external check command configured.'
        backend.last_check = {'command': None, 'returncode': 0, 'output': bounded}
    else:
        if '{candidate}' in cmd:
            cmd = cmd.replace('{candidate}', shlex.quote(str(path)))
        try:
            packages = backend.environment.prepare(path) if backend.config.allow_exec else None
        except EnvironmentSetupError as error:
            returncode, output = 125, f'Worker environment setup blocked: {error}'
        else:
            returncode, output = run_check_command(
                cmd, path, backend.config.check_timeout, backend.environment.check_env(path, packages),
            )
        bounded = output[:8000]
        backend.last_check = {'command': cmd, 'returncode': returncode, 'output': bounded}
    passed = returncode == 0
    backend.events.record(
        'check_finished', audience=backend.roster.ids(), round_number=backend._round,
        data={'returncode': returncode, 'passed': passed, 'output': bounded[:1000]},
    )
    if ev := backend.memory_bridge.record(
        'check_finished', backend.roster.ids(),
        evidence={'returncode': returncode, 'passed': passed},
        data={'returncode': returncode, 'passed': passed, 'output': bounded[:500]},
    ):
        backend.memory_bridge.shared_journal_ids.append(ev.id)
    if passed:
        return []
    return [Finding(task_id, bounded) for task_id in attribute_failure(backend, bounded)]


def run_escalation(backend, brief: str, task: Task, error_msg: str, round_number: int) -> dict:
    if any(marker in error_msg for marker in ENV_FAILURE_MARKERS):
        backend.statuses.set_idle()
        return {'action': 'abort', 'message': error_msg, 'new_owner': None}
    lead = backend.roster.team_lead
    current_owner = backend._task_worker(task).id
    if backend.config.escalate_with_planner:
        backend.before_phase('escalate')
        endpoint = backend.config.planner
    else:
        endpoint = (
            backend.config.planner
            if backend.servers is not None and backend.servers.active == 'planner'
            else backend.config.worker
        )
    other_workers = [w for w in backend.roster.workers if w.id != current_owner]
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
    recovery_notes = []
    attempt = next((att for att in reversed(backend.attempts.values()) if att.task_id == task.id), None)
    if attempt is not None:
        if attempt.checkpoint:
            files = backend.workspace.task_files(task.id, attempt.checkpoint)
            recovery_notes.append(
                f'The unfinished edits are checkpointed and will be restored if the dependencies '
                f'are unchanged. Changed files: {", ".join(files)[:600]}.'
            )
        if attempt.last_failed_command:
            check = attempt.last_failed_command
            recovery_notes.append(f'Last failed command: {check["command"]}\n{check["output"]}')
    if recovery_notes:
        user_prompt += '\n\n' + '\n'.join(recovery_notes)
    if mem := backend.memory_bridge.block(
        lead.id, collaborators=[w.id for w in backend.roster.workers], task_text=task.description,
    ):
        user_prompt += f'\n\nPrivate memory:\n{mem}'
    messages = make_messages(
        with_persona(
            lead,
            'A coding worker stalled or failed on a task. Decide whether to clarify the task '
            'for the current owner ("clarify"), reassign it to another available worker ("reassign"), '
            'or stop the run ("abort") if recovery is impossible. Use any checkpoint and failed check '
            'to give the next worker a small, concrete first step and a verification step. '
            'Return JSON matching the schema.',
            backend.config.personas,
        ),
        user_prompt,
    )
    try:
        with backend.statuses.using(lead.id, 'planning'):
            data = chat_json(
                endpoint, messages, 'task_escalation', ESCALATE_SCHEMA,
                on_usage=backend.usage_cb('escalate', lead.id),
                on_trace=backend.trace_cb('escalate', lead.id, task_id=task.id),
            )
    except LLMError:
        backend.statuses.set_idle()
        return {'action': 'abort', 'message': error_msg, 'new_owner': None}

    action = data.get('action') if data.get('action') in ('clarify', 'reassign', 'abort') else 'abort'
    raw_msg = data.get('message')
    message = raw_msg.strip() if isinstance(raw_msg, str) else ''
    new_owner: str | None = None
    if action == 'reassign':
        if len(backend.roster.workers) <= 1:
            action = 'clarify'
        else:
            raw_owner = data.get('new_owner')
            candidate = raw_owner.strip() if isinstance(raw_owner, str) else ''
            worker_ids = {w.id for w in backend.roster.workers}
            new_owner = (
                candidate if candidate in worker_ids and candidate != current_owner
                else backend.roster.pick_peer_reviewer(current_owner).id
            )
            backend.tasks = [replace(t, owner=new_owner) if t.id == task.id else t for t in backend.tasks]
            backend.sessions.pop(task.id, None)

    if action in ('clarify', 'reassign'):
        target_owner = new_owner or current_owner
        if not message:
            message = (
                f'Reassigned {task.id} from {current_owner} to {target_owner} after failure: {error_msg[:300]}'
                if action == 'reassign'
                else f'Retry {task.id} cleanly and address prior failure: {error_msg[:300]}'
            )
        if recovery_notes:
            message += '\n\n' + '\n'.join(recovery_notes)
        if backend.office is not None:
            backend.office.post(lead.id, target_owner, 'handoff', message, task_id=task.id)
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
    backend.escalations.append(record)
    audience = tuple(dict.fromkeys(aid for aid in (lead.id, current_owner, new_owner) if aid))
    backend.events.record(
        'task_escalated', agent_id=lead.id, audience=audience,
        task_id=task.id, round_number=round_number, data=record,
    )
    if ev := backend.memory_bridge.record(
        'task_escalated', audience, observer=lead.id,
        author=lead.id, task_id=task.id, data=record,
    ):
        backend.memory_bridge.escalation_journal_ids.setdefault(task.id, []).append(ev.id)
    if action == 'abort':
        backend.statuses.set_idle()
    return {'action': action, 'message': message, 'new_owner': new_owner}
