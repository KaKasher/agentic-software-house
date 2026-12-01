import json
from pathlib import Path
import threading
import time

_USAGE_KEYS = ('prompt_tokens', 'completion_tokens', 'total_tokens')


def _zero_usage() -> dict[str, int]:
    return {key: 0 for key in _USAGE_KEYS}


def _add_usage(target: dict[str, int], delta: dict[str, int]) -> None:
    for key in _USAGE_KEYS:
        target[key] += delta[key]


def _pick_int(raw: dict, *keys: str) -> int:
    for key in keys:
        value = raw.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            return value
    return 0


def normalize_usage(raw: dict | None) -> dict[str, int]:
    if not isinstance(raw, dict):
        return _zero_usage()
    prompt = _pick_int(raw, 'prompt_tokens', 'input')
    completion = _pick_int(raw, 'completion_tokens', 'output')
    total = _pick_int(raw, 'total_tokens', 'totalTokens', 'total')
    if total == 0 and (prompt or completion):
        total = prompt + completion
    return {
        'prompt_tokens': prompt,
        'completion_tokens': completion,
        'total_tokens': total,
    }


class EventLog:
    def __init__(self, path: Path | None = None, *, started: float | None = None):
        self.path = Path(path) if path is not None else None
        self.started = time.perf_counter() if started is None else started
        self._lock = threading.Lock()
        self._seq = 0
        self.events: list[dict] = []
        self._total = _zero_usage()
        self._by_phase: dict[str, dict[str, int]] = {}
        self._by_agent: dict[str, dict[str, int]] = {}

    def record(
        self,
        event_type: str,
        *,
        agent_id: str | None = None,
        audience: list[str] | tuple[str, ...] | None = None,
        task_id: str | None = None,
        round_number: int | None = None,
        data: dict | None = None,
    ) -> dict:
        with self._lock:
            self._seq += 1
            event: dict = {
                'seq': self._seq,
                'seconds': round(time.perf_counter() - self.started, 3),
                'type': event_type,
            }
            if agent_id is not None:
                event['agent_id'] = agent_id
            if audience is not None:
                event['audience'] = [str(item) for item in audience]
            if task_id is not None:
                event['task_id'] = task_id
            if round_number is not None:
                event['round'] = round_number
            if data is not None:
                event['data'] = data
            self.events.append(event)
            if self.path is not None:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                with self.path.open('a', encoding='utf-8') as handle:
                    handle.write(json.dumps(event, ensure_ascii=False) + '\n')
                    handle.flush()
            return event

    def record_usage(
        self,
        usage: dict | None,
        *,
        phase: str,
        agent_id: str | None = None,
    ) -> dict[str, int]:
        norm = normalize_usage(usage)
        with self._lock:
            _add_usage(self._total, norm)
            _add_usage(self._by_phase.setdefault(phase, _zero_usage()), norm)
            if agent_id:
                _add_usage(self._by_agent.setdefault(agent_id, _zero_usage()), norm)
        return norm

    def usage_summary(self) -> dict:
        with self._lock:
            return {
                'total': dict(self._total),
                'by_phase': {key: dict(val) for key, val in self._by_phase.items()},
                'by_agent': {key: dict(val) for key, val in self._by_agent.items()},
            }
