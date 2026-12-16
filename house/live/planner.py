from copy import deepcopy
from dataclasses import replace
import json
from pathlib import PurePosixPath
import shlex

from ..llm import chat_json
from ..orchestrator import Task, validate_and_order_tasks
from ..runtime import is_strict_int
from ..workspace import is_test_path, snapshot_tree
from .prompts import PLAN_SCHEMA, make_messages, with_persona


def parse_plan(data: dict) -> tuple[list[Task], list[str]]:
    """Parse and topologically validate an LLM-proposed project plan."""
    raw_tasks = data.get('tasks')
    if not isinstance(raw_tasks, list) or not raw_tasks:
        raise ValueError('plan must contain a non-empty tasks list')
    raw_criteria = data.get('acceptance_criteria', [])
    if not isinstance(raw_criteria, list) or not all(isinstance(c, str) for c in raw_criteria):
        raise ValueError('acceptance_criteria must be a list of strings')
    criteria = [c.strip() for c in raw_criteria if c.strip()]

    tasks: list[Task] = []
    assigned: set[str] = set()
    for item in raw_tasks:
        if not isinstance(item, dict):
            raise ValueError('each task must be an object')
        task_id = item.get('id')
        if not isinstance(task_id, str) or not task_id.strip():
            raise ValueError(f'invalid task id: {task_id!r}')
        task_id = task_id.strip()
        desc = item.get('description')
        if not isinstance(desc, str) or not desc.strip():
            raise ValueError(f'empty description for task {task_id!r}')
        deps = item.get('depends_on')
        if not isinstance(deps, list) or not all(isinstance(d, str) and d.strip() for d in deps):
            raise ValueError(f'invalid depends_on for task {task_id!r}')
        context_k = item.get('context_k')
        if not is_strict_int(context_k) or not 1 <= context_k <= 256:
            raise ValueError(f'invalid context_k for task {task_id!r}: {context_k!r}')
        raw_owner = item.get('owner')
        if raw_owner is not None and not isinstance(raw_owner, str):
            raise ValueError(f'invalid owner for task {task_id!r}: {raw_owner!r}')
        owner = raw_owner.strip() or None if isinstance(raw_owner, str) else None
        raw_check = item.get('check_command')
        if raw_check is not None and (not isinstance(raw_check, str) or not raw_check.strip()):
            raise ValueError(f'invalid check_command for task {task_id!r}')
        owned = item.get('owned_files', [])
        if not isinstance(owned, list):
            raise ValueError(f'{task_id} owned_files must be a list')
        for name in owned:
            if (not isinstance(name, str) or not name or name == '.' or name.startswith('/')
                    or str(PurePosixPath(name)) != name or '..' in PurePosixPath(name).parts
                    or '.git' in PurePosixPath(name).parts or '\0' in name or name in assigned):
                raise ValueError(f'{task_id} invalid or duplicate owned file: {name!r}')
            assigned.add(name)
        tasks.append(Task(task_id, desc.strip(), tuple(dict.fromkeys(d.strip() for d in deps)),
                          context_k, owner, check_command=raw_check.strip() if raw_check else None,
                          owned_files=tuple(owned)))

    by_id, order, _ancestors = validate_and_order_tasks(tasks)
    return [by_id[tid] for tid in order], criteria


def run_planning(backend, brief: str, worker_slots: int) -> list[Task]:
    lead = backend.roster.team_lead
    backend.statuses.set_statuses({lead.id: 'planning'})
    try:
        repo = snapshot_tree(backend.workspace.candidate)
        capabilities = backend.environment.capabilities
        check_hint = f'\nAcceptance command: {backend.config.check_command}' if backend.config.check_command else ''
        task_check_hint = (
            'For executable checks, provide one focused non-interactive check_command that can '
            'run with the available project tooling after this task and its declared prerequisites. '
            'Use the exact interpreter shown by the environment probe. For Python, prefer '
            'the standard-library unittest when pytest is absent. Declare new dependencies '
            'in the project manifest and tell the owner to call setup_dependencies. Use null for manual checks.'
            if backend.config.allow_exec else 'Workers cannot run shell commands. Use null for check_command.'
        )
        schema = PLAN_SCHEMA
        if backend.config.reviewer_tests:
            schema = deepcopy(PLAN_SCHEMA)
            item = schema['properties']['tasks']['items']
            item['properties']['owned_files'] = {'type': 'array', 'minItems': 1, 'items': {'type': 'string'}}
            item['required'].append('owned_files')
            task_check_hint = (
                'Assign production code only. Give each task exclusive relative source paths in owned_files. '
                'Leave check_command null. The final reviewer alone handles testing. '
                'Never assign tests, test files, or test commands to workers.'
            )
        user_prompt = (
            f'Project brief:\n{brief}{check_hint}\n\n'
            f'Maximum concurrent coding tasks: {worker_slots}\n'
            f'Worker context: {backend.config.worker.context_window} tokens per slot. '
            f'Worker output limit: {backend.config.worker.max_tokens} tokens per response.\n\n'
            f'Worker environment probe: {json.dumps(capabilities) if capabilities else "unavailable"}\n\n'
            f'Available workers:\n{backend.roster.summary_lines("worker")}\n\nStarting repository:\n{repo}'
        )
        if mem := backend.memory_bridge.block(
            lead.id, collaborators=[w.id for w in backend.roster.workers], task_text=brief,
        ):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = make_messages(
            with_persona(
                lead,
                'You are a software architect decomposing a project brief into a DAG of small, '
                'independently verifiable coding tasks. Give each task one concrete deliverable, '
                'the files or interfaces it owns, and a focused verification step in its description. '
                'Size tasks for the supplied worker context and output limits. Separate work that '
                'can start independently and assign it to distinct colleagues up to the supplied '
                'concurrency limit. Each colleague can work on one task at a time. '
                'Use dependencies for actual prerequisites. Define a small shared interface first '
                'when it unlocks independent implementation. Reuse verified seed code and plan only '
                'unfinished requirements. Put shared invariants, such as time boundaries and state transitions, '
                'in the relevant task descriptions and their checks. '
                f'{task_check_hint} Return JSON matching the schema.',
                backend.config.personas,
            ),
            user_prompt,
        )
        for attempt in range(2):
            raw = backend.config.fixed_plan if backend.config.fixed_plan is not None else chat_json(
                backend.config.planner, messages, 'project_plan', schema,
                on_usage=backend.usage_cb('plan', lead.id),
                on_trace=backend.trace_cb('plan', lead.id),
            )
            try:
                tasks, criteria = parse_plan(raw)
                tools = capabilities.get('tools', {})
                for task in tasks:
                    if backend.config.reviewer_tests:
                        if task.check_command or not task.owned_files or any(
                            is_test_path(name) for name in task.owned_files
                        ):
                            raise ValueError(f'{task.id} requires production files only and no check command')
                    if not task.check_command or not tools:
                        continue
                    executable = shlex.split(task.check_command)[0]
                    if executable in ('python', 'python3') and executable not in tools:
                        raise ValueError(f'{task.id} check uses {executable}, which is absent from the worker environment')
                break
            except ValueError as error:
                if backend.config.fixed_plan is not None or attempt == 1:
                    raise
                backend.emit(f'Invalid plan ({error}); retrying')
                messages.append({'role': 'assistant', 'content': json.dumps(raw, ensure_ascii=False)})
                messages.append({'role': 'user', 'content': f'Invalid plan: {error}. Fix and return valid JSON.'})
        backend.tasks = [
            replace(task, owner=backend.roster.pick_worker(task.owner, idx).id)
            for idx, task in enumerate(tasks)
        ]
        backend.acceptance_criteria = criteria
        plan_data = {
            'tasks': [
                {'id': t.id, 'description': t.description, 'depends_on': list(t.depends_on),
                 'context_k': t.context_k, 'owner': t.owner,
                 **({'owned_files': list(t.owned_files)} if t.owned_files else {}),
                 **({'check_command': t.check_command} if t.check_command else {})}
                for t in backend.tasks
            ],
            'acceptance_criteria': list(criteria),
        }
        backend.events.record('plan_created', agent_id=lead.id, audience=backend.roster.ids(), data=plan_data)
        if ev := backend.memory_bridge.record(
            'plan_created', backend.roster.ids(), observer=lead.id, author=lead.id, data=plan_data,
        ):
            backend.memory_bridge.plan_journal_id = ev.id
        return list(backend.tasks)
    finally:
        backend.statuses.set_idle()
