import json
from pathlib import Path
import re

from ..events import normalize_usage
from .fs import read_file_tail, read_json_file, read_ndjson

SAFE_SEGMENT_RE = re.compile(r'^[A-Za-z0-9._-]+$')
MAX_TOOL_OUTPUT_CHARS = 16000


def _extract_tool_result_text(result: object) -> tuple[str, bool]:
    if isinstance(result, str):
        text = result
    elif isinstance(result, dict) and isinstance(result.get('content'), list):
        parts: list[str] = []
        for item in result['content']:
            if isinstance(item, dict) and item.get('type') == 'text' and isinstance(item.get('text'), str):
                parts.append(item['text'])
            else:
                parts.append(json.dumps(item, ensure_ascii=False))
        text = '\n'.join(parts)
    elif result is None:
        text = ''
    else:
        text = json.dumps(result, ensure_ascii=False, indent=2)
    if len(text) > MAX_TOOL_OUTPUT_CHARS:
        return text[:MAX_TOOL_OUTPUT_CHARS] + '\n...[truncated]', True
    return text, False


def parse_worker_step(raw: dict, index: int) -> dict:
    event_type = str(raw.get('type') or 'unknown')
    if event_type == 'message_end':
        content = raw.get('content')
        thinking_parts: list[str] = []
        text_parts: list[str] = []
        tool_calls: list[dict] = []
        if isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                ptype = part.get('type')
                if ptype == 'thinking' and isinstance(part.get('thinking'), str) and part['thinking'].strip():
                    thinking_parts.append(part['thinking'])
                elif ptype == 'text' and isinstance(part.get('text'), str) and part['text'].strip():
                    text_parts.append(part['text'])
                elif ptype == 'toolCall':
                    tool_calls.append({
                        'id': part.get('id'),
                        'name': part.get('name'),
                        'arguments': part.get('arguments'),
                    })
        return {
            'index': index,
            'type': 'assistant_turn',
            'turn': raw.get('turn'),
            'stop_reason': raw.get('stop_reason'),
            'usage': normalize_usage(raw.get('usage')),
            'durationMs': raw.get('duration_ms'),
            'generationTokensPerSecond': raw.get('generation_tokens_per_second'),
            'error': raw.get('error'),
            'thinking': '\n\n'.join(thinking_parts),
            'text': '\n\n'.join(text_parts),
            'tool_calls': tool_calls,
        }
    if event_type == 'tool_execution_start':
        return {
            'index': index,
            'type': 'tool_start',
            'toolCallId': raw.get('toolCallId'),
            'toolName': raw.get('toolName'),
            'args': raw.get('args'),
        }
    if event_type == 'tool_execution_end':
        result_text, truncated = _extract_tool_result_text(raw.get('result'))
        return {
            'index': index,
            'type': 'tool_end',
            'toolCallId': raw.get('toolCallId'),
            'toolName': raw.get('toolName'),
            'resultText': result_text,
            'isError': bool(raw.get('isError')),
            'durationMs': raw.get('durationMs'),
            'truncated': truncated,
        }
    if event_type == 'loop_redirect':
        details = {k: v for k, v in raw.items() if k not in ('type', 'turn')}
        return {
            'index': index,
            'type': 'loop_redirect',
            'turn': raw.get('turn'),
            'details': details,
        }
    if event_type == 'loop_handoff':
        return {
            'index': index,
            'type': 'loop_handoff',
            'turn': raw.get('turn'),
            'reason': raw.get('reason'),
        }
    if event_type == 'result':
        return {
            'index': index,
            'type': 'result',
            'success': bool(raw.get('success')),
            'task_id': raw.get('task_id'),
            'turns': raw.get('turns'),
            'context_tokens': raw.get('context_tokens'),
            'stop_reason': raw.get('stop_reason'),
            'loop_redirects': raw.get('loop_redirects', 0),
            'handoff': raw.get('handoff'),
            'usage': normalize_usage(raw.get('usage')),
            'error': raw.get('error'),
        }
    return {
        'index': index,
        'type': event_type,
        'raw': raw,
    }


def attempt_sort_key(path: Path) -> tuple[int, str]:
    stem = path.stem
    if stem.startswith('worker-'):
        suffix = stem.removeprefix('worker-')
        if suffix.isdigit():
            return (0, f'{int(suffix):08d}')
    return (1, stem)


def annotate_step_timestamps(steps: list[dict], attempt: dict) -> list[dict]:
    start = attempt.get('started_seconds')
    end = attempt.get('ended_seconds')
    if not isinstance(start, (int, float)):
        return steps
    if not isinstance(end, (int, float)) or end < start:
        end = start
    n = len(steps)
    annotated: list[dict] = []
    for idx, step in enumerate(steps):
        copy = dict(step)
        frac = ((idx + 1) / n) if n > 0 else 1.0
        copy['seconds'] = round(start + (end - start) * frac, 3)
        annotated.append(copy)
    return annotated


def parse_and_annotate_steps(raw_steps: list[dict], attempt: dict) -> list[dict]:
    steps = [parse_worker_step(raw, idx) for idx, raw in enumerate(raw_steps)]
    return annotate_step_timestamps(steps, attempt)


def _match_end_event(
    t_starts: list[dict],
    t_ends: list[dict],
    occ_idx: int,
) -> dict | None:
    if occ_idx >= len(t_starts):
        return t_ends[occ_idx] if occ_idx < len(t_ends) else None
    start_ev = t_starts[occ_idx]
    start_seq = start_ev.get('seq')
    next_seq = t_starts[occ_idx + 1].get('seq') if occ_idx + 1 < len(t_starts) else None
    if isinstance(start_seq, int):
        for ev in t_ends:
            ev_seq = ev.get('seq')
            if isinstance(ev_seq, int) and ev_seq > start_seq:
                if next_seq is None or not isinstance(next_seq, int) or ev_seq < next_seq:
                    return ev
                return None
        return None
    return t_ends[occ_idx] if occ_idx < len(t_ends) else None


def resolve_attempts(
    run_dir: Path,
    report: dict | None,
    events: list[dict],
    *,
    plan_tasks: list[dict] | None = None,
    target_attempt_id: str | None = None,
    include_raw_steps: bool = False,
) -> list[dict]:
    logs_dir = run_dir / 'worker-logs'
    report_attempts_by_stem: dict[str, dict] = {}
    if report and isinstance(report.get('attempts'), list):
        for att in report['attempts']:
            if isinstance(att, dict) and isinstance(att.get('stdout'), str):
                report_attempts_by_stem[Path(att['stdout']).stem] = att

    tasks = (
        report['tasks']
        if report and isinstance(report.get('tasks'), list)
        else (plan_tasks or [])
    )
    owner_by_task: dict[str, str] = {}
    for t in tasks:
        if isinstance(t, dict) and isinstance(t.get('id'), str) and isinstance(t.get('owner'), str):
            owner_by_task[t['id']] = t['owner']

    started_events = [ev for ev in events if ev.get('type') == 'task_started']
    ended_events = [ev for ev in events if ev.get('type') in ('task_completed', 'task_failed')]
    started_by_task: dict[str, list[dict]] = {}
    ended_by_task: dict[str, list[dict]] = {}
    for ev in started_events:
        if isinstance(ev.get('task_id'), str):
            started_by_task.setdefault(ev['task_id'], []).append(ev)
    for ev in ended_events:
        if isinstance(ev.get('task_id'), str):
            ended_by_task.setdefault(ev['task_id'], []).append(ev)
    task_occ_cursor: dict[str, int] = {}

    ndjson_files = sorted(logs_dir.glob('worker-*.ndjson'), key=attempt_sort_key) if logs_dir.is_dir() else []
    attempts: list[dict] = []
    for idx, log_path in enumerate(ndjson_files):
        attempt_id = log_path.stem
        meta = read_json_file(logs_dir / f'{attempt_id}.meta.json') or {}
        rep_att = report_attempts_by_stem.get(attempt_id) or {}

        need_steps = target_attempt_id is None or attempt_id == target_attempt_id
        raw_steps = read_ndjson(log_path, tolerant=True) if need_steps else []
        result_step = next((s for s in reversed(raw_steps) if s.get('type') == 'result'), None)

        task_id = (
            meta.get('task_id')
            or rep_att.get('task_id')
            or (result_step.get('task_id') if result_step else None)
            or (started_events[idx].get('task_id') if idx < len(started_events) else None)
        )
        agent_id = meta.get('agent_id') or rep_att.get('agent_id')
        started_sec = None
        ended_sec = None
        round_num = None
        if isinstance(task_id, str):
            occ_idx = task_occ_cursor.get(task_id, 0)
            task_occ_cursor[task_id] = occ_idx + 1
            t_starts = started_by_task.get(task_id, [])
            t_ends = ended_by_task.get(task_id, [])
            if occ_idx < len(t_starts):
                if not agent_id:
                    agent_id = t_starts[occ_idx].get('agent_id')
                started_sec = t_starts[occ_idx].get('seconds')
                round_num = t_starts[occ_idx].get('round')
            if not agent_id:
                agent_id = owner_by_task.get(task_id)
            end_ev = _match_end_event(t_starts, t_ends, occ_idx)
            if end_ev is not None:
                ended_sec = end_ev.get('seconds')

        if target_attempt_id is not None and attempt_id != target_attempt_id:
            continue

        status = rep_att.get('status')
        if not status:
            if result_step is not None:
                status = 'completed' if result_step.get('success') and not result_step.get('handoff') else 'failed'
            else:
                status = 'running'

        turns = rep_att.get('turns')
        if turns is None and result_step is not None:
            turns = result_step.get('turns')
        if turns is None:
            turns = sum(1 for s in raw_steps if s.get('type') == 'message_end')

        usage = rep_att.get('usage')
        if usage is None and result_step is not None and isinstance(result_step.get('usage'), dict):
            usage = normalize_usage(result_step['usage'])

        error = rep_att.get('error')
        if error is None and result_step is not None:
            error = result_step.get('error')

        handoff = rep_att.get('handoff')
        if handoff is None and result_step is not None:
            handoff = result_step.get('handoff')

        stderr_path = logs_dir / f'{attempt_id}.stderr.log'
        entry = {
            'attempt_id': attempt_id,
            'task_id': task_id,
            'agent_id': agent_id,
            'round': round_num,
            'started_seconds': started_sec,
            'ended_seconds': ended_sec,
            'status': status,
            'turns': turns,
            'usage': normalize_usage(usage) if usage is not None else None,
            'error': error,
            'handoff': handoff,
            'step_count': len(raw_steps),
            'log_available': True,
            'stderr_tail': read_file_tail(stderr_path, max_bytes=4000),
        }
        if include_raw_steps:
            entry['_raw_steps'] = raw_steps
        attempts.append(entry)

    if target_attempt_id is None and not attempts and report and isinstance(report.get('attempts'), list):
        for idx, att in enumerate(report['attempts']):
            if not isinstance(att, dict):
                continue
            stdout_str = att.get('stdout') or ''
            attempt_id = Path(stdout_str).stem if stdout_str else f'worker-{idx + 1}'
            attempts.append({
                'attempt_id': attempt_id,
                'task_id': att.get('task_id'),
                'agent_id': att.get('agent_id'),
                'round': None,
                'started_seconds': None,
                'ended_seconds': None,
                'status': att.get('status') or 'unknown',
                'turns': att.get('turns', 0),
                'usage': normalize_usage(att.get('usage')) if att.get('usage') else None,
                'error': att.get('error'),
                'handoff': att.get('handoff'),
                'step_count': 0,
                'log_available': False,
                'stderr_tail': '',
            })
    return attempts
