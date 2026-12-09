from dataclasses import replace
import json

from ..llm import chat_json
from ..orchestrator import Task, validate_and_order_tasks
from ..runtime import is_strict_int
from ..workspace import snapshot_tree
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
        tasks.append(Task(task_id, desc.strip(), tuple(dict.fromkeys(d.strip() for d in deps)), context_k, owner))

    by_id, order, _ancestors = validate_and_order_tasks(tasks)
    return [by_id[tid] for tid in order], criteria


def run_planning(backend, brief: str) -> list[Task]:
    lead = backend.roster.team_lead
    backend.statuses.set_statuses({lead.id: 'planning'})
    try:
        repo = snapshot_tree(backend.workspace.candidate)
        check_hint = f'\nAcceptance command: {backend.config.check_command}' if backend.config.check_command else ''
        user_prompt = (
            f'Project brief:\n{brief}{check_hint}\n\n'
            f'Available workers:\n{backend.roster.summary_lines("worker")}\n\nStarting repository:\n{repo}'
        )
        if mem := backend.memory_bridge.block(
            lead.id, collaborators=[w.id for w in backend.roster.workers], task_text=brief,
        ):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = make_messages(
            with_persona(
                lead,
                'You are a software architect decomposing a project brief into a small DAG of coding '
                'tasks for parallel workers. Assign non-overlapping files to independent tasks whenever '
                'possible, specify concrete file paths and interfaces, pick an owner from the worker '
                'roster for each task, and return JSON matching the schema.',
                backend.config.personas,
            ),
            user_prompt,
        )
        for attempt in range(2):
            raw = chat_json(
                backend.config.planner, messages, 'project_plan', PLAN_SCHEMA,
                on_usage=backend.usage_cb('plan', lead.id),
                on_trace=backend.trace_cb('plan', lead.id),
            )
            try:
                tasks, criteria = parse_plan(raw)
                break
            except ValueError as error:
                if attempt == 1:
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
                 'context_k': t.context_k, 'owner': t.owner}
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
