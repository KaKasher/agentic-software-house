from dataclasses import dataclass, field
from http import HTTPStatus
import json
from pathlib import Path
import time

from .fs import read_json_file, tail_ndjson, tail_text_lines
from .worker_logs import attempt_sort_key, parse_worker_step

_SSE_POLL_SEC = 0.2
_SSE_HEARTBEAT_SEC = 15.0


@dataclass
class SSECursor:
    after_ev_seq: int = 0
    after_llm_seq: int = 0
    after_con_idx: int = 0
    after_workers: dict[str, int] = field(default_factory=dict)

    @classmethod
    def parse(cls, header: str | None, query: dict[str, list[str]]) -> 'SSECursor':
        ev_seq = llm_seq = con_idx = 0
        worker_counts: dict[str, int] = {}
        if header:
            text = header.strip()
            if text.isdigit():
                ev_seq = int(text)
            else:
                for part in text.split('|'):
                    if '=' not in part:
                        continue
                    k, v = part.split('=', 1)
                    if k == 'w':
                        for item in v.split(','):
                            if ':' not in item:
                                continue
                            aid, cnt = item.split(':', 1)
                            if aid and cnt.isdigit():
                                worker_counts[aid] = int(cnt)
                        continue
                    if not v.isdigit():
                        continue
                    num = int(v)
                    if k == 'ev':
                        ev_seq = num
                    elif k == 'llm':
                        llm_seq = num
                    elif k == 'con':
                        con_idx = num

        if 'after_seq' in query and query['after_seq'][0].isdigit():
            ev_seq = max(ev_seq, int(query['after_seq'][0]))
        if 'after_llm' in query and query['after_llm'][0].isdigit():
            llm_seq = max(llm_seq, int(query['after_llm'][0]))
        if 'after_console' in query and query['after_console'][0].isdigit():
            con_idx = max(con_idx, int(query['after_console'][0]))
        return cls(ev_seq, llm_seq, con_idx, worker_counts)

    def format(self, last_ev_seq: int, last_llm_seq: int, last_con_sent: int,
               worker_states: dict[str, dict]) -> str:
        counts = {aid: cnt for aid, cnt in self.after_workers.items() if cnt > 0}
        for aid, st in worker_states.items():
            sent = st.get('sent_count', 0)
            if sent > 0:
                counts[aid] = max(counts.get(aid, 0), sent)
        w_str = ','.join(f'{aid}:{cnt}' for aid, cnt in sorted(counts.items()))
        base = f'ev={last_ev_seq}|llm={last_llm_seq}|con={last_con_sent}'
        return f'{base}|w={w_str}' if w_str else base


def stream_run_sse(handler, store, manager, run_id: str, query: dict[str, list[str]]) -> None:
    try:
        run_dir = store.resolve_run_dir(run_id)
    except ValueError as error:
        handler._send_error_json(HTTPStatus.BAD_REQUEST, str(error))
        return
    except FileNotFoundError as error:
        handler._send_error_json(HTTPStatus.NOT_FOUND, str(error))
        return

    cursor = SSECursor.parse(handler.headers.get('Last-Event-ID'), query)
    handler.close_connection = True
    handler.send_response(HTTPStatus.OK)
    handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
    handler.send_header('Cache-Control', 'no-cache')
    handler.send_header('Connection', 'close')
    handler.send_header('X-Accel-Buffering', 'no')
    handler.end_headers()

    events_path = run_dir / 'events.jsonl'
    llm_path = run_dir / 'llm-calls.ndjson'
    logs_dir = run_dir / 'worker-logs'
    report_path = run_dir / 'report.json'

    ev_offset = llm_offset = con_offset = con_index = 0
    worker_states: dict[str, dict] = {
        attempt_id: {'offset': 0, 'step_idx': 0, 'sent_count': count, 'meta': None}
        for attempt_id, count in cursor.after_workers.items()
    }
    saw_run_finished = False
    last_ev_seq = cursor.after_ev_seq
    last_llm_seq = cursor.after_llm_seq
    last_con_sent = cursor.after_con_idx
    last_emit_time = time.monotonic()
    last_stale_check = time.monotonic()

    def write_frame(event_name: str, data: object, event_id: str | None = None) -> None:
        nonlocal last_emit_time
        lines = []
        if event_id:
            lines.append(f'id: {event_id}')
        lines.append(f'event: {event_name}')
        lines.append(f'data: {json.dumps(data, ensure_ascii=False)}')
        payload = ('\n'.join(lines) + '\n\n').encode('utf-8')
        handler.wfile.write(payload)
        handler.wfile.flush()
        last_emit_time = time.monotonic()

    def cur_id() -> str:
        return cursor.format(last_ev_seq, last_llm_seq, last_con_sent, worker_states)

    def poll_once() -> bool:
        nonlocal ev_offset, llm_offset, con_offset, con_index
        nonlocal saw_run_finished, last_ev_seq, last_llm_seq, last_con_sent
        emitted = False

        ev_items, ev_offset = tail_ndjson(events_path, ev_offset)
        for ev in ev_items:
            seq = ev.get('seq')
            if ev.get('type') == 'run_finished':
                saw_run_finished = True
            if isinstance(seq, int):
                if seq <= cursor.after_ev_seq:
                    continue
                last_ev_seq = max(last_ev_seq, seq)
            write_frame('house_event', ev, event_id=cur_id())
            emitted = True

        llm_items, llm_offset = tail_ndjson(llm_path, llm_offset)
        for call in llm_items:
            seq = call.get('seq')
            if isinstance(seq, int):
                if seq <= cursor.after_llm_seq:
                    continue
                last_llm_seq = max(last_llm_seq, seq)
            clean = dict(call)
            clean['has_messages'] = isinstance(clean.get('messages'), list) and len(clean['messages']) > 0
            clean.pop('messages', None)
            write_frame('llm_call', clean, event_id=cur_id())
            emitted = True

        if logs_dir.is_dir():
            for wf in sorted(logs_dir.glob('worker-*.ndjson'), key=attempt_sort_key):
                attempt_id = wf.stem
                st = worker_states.setdefault(
                    attempt_id,
                    {
                        'offset': 0,
                        'step_idx': 0,
                        'sent_count': cursor.after_workers.get(attempt_id, 0),
                        'meta': None,
                    },
                )
                if st['meta'] is None:
                    st['meta'] = read_json_file(logs_dir / f'{attempt_id}.meta.json')
                raw_steps, st['offset'] = tail_ndjson(wf, st['offset'])
                meta = st['meta'] or {}
                skip_count = cursor.after_workers.get(attempt_id, 0)
                for raw_step in raw_steps:
                    step_idx = st['step_idx']
                    st['step_idx'] += 1
                    if step_idx < skip_count:
                        continue
                    st['sent_count'] = step_idx + 1
                    parsed = parse_worker_step(raw_step, step_idx)
                    write_frame('worker_step', {
                        'attempt_id': attempt_id,
                        'task_id': meta.get('task_id') or parsed.get('task_id'),
                        'agent_id': meta.get('agent_id'),
                        'step': parsed,
                    }, event_id=cur_id())
                    emitted = True

        con_path_now = store.console_log_path(run_id, run_dir)
        con_lines, con_offset = tail_text_lines(con_path_now, con_offset)
        for line in con_lines:
            idx = con_index
            con_index += 1
            if idx < cursor.after_con_idx:
                continue
            last_con_sent = con_index
            write_frame('console_line', {'index': idx, 'line': line}, event_id=cur_id())
            emitted = True

        return emitted

    try:
        initial_summary = store.get_run_summary(run_id)
        if initial_summary['status'] not in ('running', 'in_progress'):
            while poll_once():
                pass
            write_frame('run_complete', store.get_run_summary(run_id), event_id=cur_id())
            return

        while True:
            emitted = poll_once()
            managed_state = manager.get_managed_state(run_id)
            managed_exited = managed_state is not None and not managed_state.get('active', False)
            report_ready = report_path.is_file()
            stale_unmanaged = False
            if not report_ready and managed_state is None and (time.monotonic() - last_stale_check) >= 1.0:
                last_stale_check = time.monotonic()
                stale_unmanaged = (time.time() - store.compute_run_mtime(run_dir, run_id)) > 60.0
            if (
                (saw_run_finished and report_ready)
                or (report_ready and managed_state is None)
                or managed_exited
                or stale_unmanaged
            ):
                while poll_once():
                    pass
                write_frame('run_complete', store.get_run_summary(run_id), event_id=cur_id())
                return
            if not emitted and (time.monotonic() - last_emit_time) >= _SSE_HEARTBEAT_SEC:
                handler.wfile.write(b': heartbeat\n\n')
                handler.wfile.flush()
                last_emit_time = time.monotonic()
            time.sleep(_SSE_POLL_SEC)
    except (BrokenPipeError, ConnectionResetError, OSError):
        return
