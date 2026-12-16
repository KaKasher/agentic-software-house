"""Export the reviewed warehouse recording as a static Duck Studio replay."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re

from house.web.runs import RunStore

_ROOT = Path(__file__).resolve().parents[1]
_SOURCE = _ROOT / 'runs/warehouse-fixed-20261215-114806/warehouse-4'
_OUTPUT = _ROOT / 'web/public/demo.json'
_CANDIDATE_FILES = frozenset({
    'counts.py', 'damage.py', 'receipts.py', 'shipments.py', 'warehouse_report.py',
})
_TOOL_NAMES = frozenset({'ls', 'read', 'write', 'edit', 'send_message', 'read_messages'})
_STEP_TYPES = frozenset({
    'assistant_turn', 'tool_start', 'tool_end', 'verification_redirect', 'review_handoff', 'result',
})

# Pin the reviewed prose and candidate sources to this recording. A new source record
# needs review before its free-form text is eligible for publication.
_REVIEWED = {
    'project and roster': 'ca38d6194f0bd8c2109c733bb9e157a23ae1b183cebfa27e827f07bec5eae4b5',
    'event prose': 'f3a51e56c6b9ca25cd8f5e993b0b64f3e79ef3f4ace7fdf69bcabae1574c4203',
    'candidate files': 'ed81031dcf71e53f7427e24fc592ad2314a726d902d685a8c74a3448e99ebdd0',
}


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def _reviewed(name: str, value):
    if hashlib.sha256(_json(value).encode()).hexdigest() != _REVIEWED[name]:
        raise ValueError(f'The recorded {name} differs from the reviewed demo')
    return value


def _fields(record: dict, *names: str) -> dict:
    return {name: record[name] for name in names if name in record}


def _usage(record: dict | None) -> dict | None:
    if record is None:
        return None
    return {
        key: int(record.get(key, 0))
        for key in ('prompt_tokens', 'completion_tokens', 'total_tokens')
    }


def _project(raw: dict) -> dict:
    return {
        'brief': raw['summary']['brief'],
        'tasks': [
            _fields(task, 'id', 'description', 'depends_on', 'context_k', 'owner')
            for task in raw['tasks']
        ],
        'acceptance_criteria': raw['acceptance_criteria'],
        'roster': [
            {**_fields(agent, 'id', 'name', 'role', 'model', 'specialties'), 'persona_prompt': []}
            for agent in raw['roster']
        ],
    }


def _event_prose(events: list[dict]) -> dict:
    prose = {}
    for event in events:
        kind = event['type']
        data = event.get('data', {})
        if kind in ('message_sent', 'peer_debate_turn'):
            prose[event['seq']] = _fields(data, 'text')
        elif kind == 'peer_reviewed':
            prose[event['seq']] = _fields(data, 'comments')
        elif kind == 'final_reviewed':
            prose[event['seq']] = {
                'findings': [_fields(finding, 'task_id', 'message') for finding in data['findings']],
            }
    return prose


def _selected(value: str, allowed) -> str:
    if value not in allowed:
        raise ValueError('Unexpected identifier in the warehouse recording')
    return value


def _identity(record: dict, agents: set[str], tasks: set[str]) -> dict:
    safe = {}
    for key, allowed in (('agent_id', agents), ('task_id', tasks)):
        if key in record:
            value = record[key]
            safe[key] = None if value is None else _selected(value, allowed)
    return safe


def _commit(data: dict) -> dict:
    value = data.get('commit')
    return {'commit': value} if isinstance(value, str) and re.fullmatch('[a-f0-9]{40}', value) else {}


def _events(raw: list[dict], project: dict, agents: set[str], tasks: set[str]) -> list[dict]:
    prose = _reviewed('event prose', _event_prose(raw))
    result = []
    for event in raw:
        kind = event['type']
        data = event.get('data', {})
        public_data = prose.get(event['seq'], {}).copy()
        if kind == 'phase_changed':
            public_data['phase'] = _selected(
                data['phase'], {'plan', 'work', 'peer_review', 'review_tests', 'review'},
            )
        elif kind == 'colleague_status':
            public_data['statuses'] = {
                _selected(agent, agents): _selected(status, {
                    'waiting_on_dep', 'idle', 'planning', 'coding', 'talking', 'reviewing',
                })
                for agent, status in data['statuses'].items()
            }
        elif kind == 'plan_created':
            public_data.update(_fields(project, 'tasks', 'acceptance_criteria'))
        elif kind in ('message_sent', 'peer_debate_turn'):
            public_data['to'] = _selected(data['to'], agents | {'team'})
            if kind == 'message_sent':
                public_data['kind'] = _selected(data['kind'], {'chat', 'handoff'})
        elif kind == 'peer_reviewed':
            public_data['approved'] = bool(data['approved'])
        elif kind == 'check_finished':
            public_data.update(passed=bool(data['passed']), returncode=int(data['returncode']))
        elif kind == 'final_reviewed':
            public_data['accepted'] = bool(data['accepted'])
        elif kind == 'run_finished':
            public_data.update(
                status=_selected(data['status'], {'accepted'}), success=bool(data['success']),
                rounds=int(data['rounds']), usage=_usage(data['usage']),
            )
        elif kind not in ('task_started', 'task_completed'):
            continue
        result.append({
            'type': kind, 'seq': int(event['seq']), 'seconds': float(event['seconds']),
            **({'round': int(event['round'])} if 'round' in event else {}),
            **_identity(event, agents, tasks), 'data': {**public_data, **_commit(data)},
        })
    return result


def _tool_args(args: object, workflow: Path, task: str) -> dict:
    if not isinstance(args, dict) or not isinstance(args.get('path'), str):
        return {}
    path = Path(args['path'])
    if path.name not in _CANDIDATE_FILES:
        return {}
    if path.parent in (Path('.'), workflow / 'candidate', workflow / 'worktrees' / task):
        return {'path': path.name}
    return {}


def _steps(raw: list[dict], workflow: Path, task: str) -> list[dict]:
    steps = []
    tool_ids = {}

    def tool_id(value: str) -> str:
        return tool_ids.setdefault(value, f'tool-{len(tool_ids) + 1}')

    for step in raw:
        kind = step['type']
        if kind not in _STEP_TYPES:
            continue
        safe = {
            'index': int(step['index']), 'type': kind,
            **{name: float(step[name]) for name in ('seconds', 'durationMs', 'generationTokensPerSecond')
               if step.get(name) is not None},
            **{name: int(step[name]) for name in ('turn', 'turns', 'loop_redirects')
               if step.get(name) is not None},
            **{name: bool(step[name]) for name in ('isError', 'success') if name in step},
        }
        if step.get('usage') is not None:
            safe['usage'] = _usage(step['usage'])
        if step.get('stop_reason') in ('stop', 'toolUse'):
            safe['stop_reason'] = step['stop_reason']
        if kind == 'assistant_turn':
            safe['tool_calls'] = [
                {
                    'id': tool_id(call['id']), 'name': call['name'],
                    'arguments': _tool_args(call.get('arguments'), workflow, task),
                }
                for call in step.get('tool_calls', []) if call.get('name') in _TOOL_NAMES
            ]
        elif kind in ('tool_start', 'tool_end'):
            if step.get('toolName') not in _TOOL_NAMES:
                continue
            safe.update(toolName=step['toolName'], toolCallId=tool_id(step['toolCallId']))
            args = _tool_args(step.get('args'), workflow, task)
            if args:
                safe['args'] = args
        steps.append(safe)
    return steps


def _attempt(raw: dict, agents: set[str], tasks: set[str]) -> dict:
    identifier = raw['attempt_id']
    if not re.fullmatch(r'worker-[1-9][0-9]*', identifier):
        raise ValueError('Unexpected worker attempt identifier')
    return {
        'attempt_id': identifier, **_identity(raw, agents, tasks),
        'status': _selected(raw['status'], {'completed'}),
        'usage': _usage(raw['usage']), 'error': None, 'handoff': None, 'stderr_tail': '',
        **{name: int(raw[name]) for name in ('round', 'turns', 'step_count')},
        **{name: float(raw[name]) for name in ('started_seconds', 'ended_seconds')},
        'log_available': bool(raw['log_available']),
    }


def _call(raw: dict, agents: set[str], tasks: set[str], models: set[str]) -> dict:
    labels = {
        'schema': {'peer_review', 'peer_debate_decision', 'final_review'},
        'fallback': {'tool_call'},
        'finish_reason': {'stop', 'tool_calls'},
    }
    return {
        'seq': int(raw['seq']), 'seconds': float(raw['seconds']), 'round': int(raw['round']),
        'phase': _selected(raw['phase'], {'peer_review', 'peer_debate', 'review'}),
        'model': _selected(raw['model'], models), 'has_messages': False,
        'usage': _usage(raw['usage']), **_identity(raw, agents, tasks),
        **{key: _selected(raw[key], allowed) for key, allowed in labels.items() if key in raw},
    }


def export_demo(run_dir: Path) -> dict:
    run_dir = run_dir.resolve()
    store = RunStore(run_dir, _ROOT / 'config/agents.json', run_dir / 'memory.json')
    raw = store.get_run_detail('workflow')
    project = _reviewed('project and roster', _project(raw))
    agents = {agent['id'] for agent in project['roster']}
    tasks = {task['id'] for task in project['tasks']}
    models = {agent['model'] for agent in project['roster']}
    events = _events(raw['events'], project, agents, tasks)
    log_responses = {}
    attempts = []
    for raw_attempt in raw['attempts']:
        attempt = _attempt(raw_attempt, agents, tasks)
        identifier = attempt['attempt_id']
        log = store.get_worker_log_detail('workflow', identifier)
        steps = _steps(log['steps'], run_dir / 'workflow', attempt['task_id'])
        attempt['step_count'] = len(steps)
        log_responses[identifier] = {'attempt': attempt, 'steps': steps}
        attempts.append(attempt)
    calls = [
        _call(call, agents, tasks, models) for call in store.get_llm_calls('workflow')
    ]
    candidate_entries = [
        {'path': entry['path'], 'size': int(entry['size'])}
        for entry in raw['candidate_files'] if entry['path'] in _CANDIDATE_FILES
    ]
    files = _reviewed('candidate files', {
        entry['path']: store.read_candidate_file('workflow', entry['path'])['content']
        for entry in candidate_entries
    })
    summary = raw['summary']
    usage = summary['usage']
    grade = json.loads((run_dir / 'result.json').read_text(encoding='utf-8'))
    return {
        'detail': {
            **_fields(project, 'tasks', 'acceptance_criteria', 'roster'),
            'summary': {
                'id': 'demo', 'name': 'Warehouse end-of-day report',
                'status': _selected(summary['status'], {'accepted'}),
                'success': bool(summary['success']), 'error': None,
                'backend': _selected(summary['backend'], {'live'}),
                'brief': project['brief'], 'rounds': int(summary['rounds']),
                'seconds': float(summary['seconds']), 'event_count': len(events),
                'has_events': bool(events), 'has_llm_calls': bool(calls),
                'has_worker_logs': bool(log_responses), 'has_report': False,
                'has_memory': False, 'memory_journal': None,
                'tasks_total': len(tasks), 'tasks_completed': int(summary['tasks_completed']),
                'usage': {
                    'total': _usage(usage['total']),
                    'by_phase': {
                        _selected(key, {'work', 'peer_review', 'peer_debate', 'review'}): _usage(value)
                        for key, value in usage['by_phase'].items()
                    },
                    'by_agent': {
                        _selected(key, agents): _usage(value) for key, value in usage['by_agent'].items()
                    },
                },
                'personas': bool(summary['personas']), 'mtime': 0, 'is_live_managed': False,
            },
            'events': events, 'attempts': attempts, 'llm_calls_count': len(calls),
            'console_lines': [], 'candidate_files': candidate_entries, 'is_live': False,
            'managed': None, 'report': None,
        },
        'calls': calls, 'logs': log_responses, 'files': files,
        'grade': {suite: grade['grade'][suite]['passed'] is True for suite in ('acceptance', 'heldout')},
        'elapsed_s': float(grade['elapsed_s']),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run_dir', type=Path, nargs='?', default=_SOURCE)
    parser.add_argument('--output', type=Path, default=_OUTPUT)
    args = parser.parse_args()
    args.output.write_text(_json(export_demo(args.run_dir)) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
