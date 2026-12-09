from contextlib import contextmanager
import threading

from ..events import EventLog
from ..roster import Roster


class ColleagueStatusTracker:
    """Thread-safe tracker emitting deduplicated colleague_status events."""

    def __init__(self, roster: Roster, events: EventLog):
        self._roster = roster
        self._events = events
        self._lock = threading.Lock()
        self._base: dict[str, str] = {p.id: 'idle' for p in roster.profiles}
        self._overrides: dict[str, list[tuple[object, str]]] = {}
        self._waiting_owners: set[str] = set()
        self._active_tasks: dict[str, set[str]] = {}
        self._last_emitted: dict[str, str] | None = None
        self.round_number: int | None = None

    @property
    def has_emitted(self) -> bool:
        return self._last_emitted is not None

    def _emit_locked(self) -> None:
        statuses = {
            p.id: (
                self._overrides[p.id][-1][1]
                if self._overrides.get(p.id)
                else self._base.get(p.id, 'idle')
            )
            for p in self._roster.profiles
        }
        if statuses == self._last_emitted:
            return
        self._last_emitted = statuses
        self._events.record('colleague_status', round_number=self.round_number, data={'statuses': dict(statuses)})

    def set_statuses(self, active: dict[str, str]) -> None:
        with self._lock:
            self._waiting_owners.clear()
            self._active_tasks.clear()
            self._base = {p.id: active.get(p.id, 'idle') for p in self._roster.profiles}
            self._emit_locked()

    def set_idle(self) -> None:
        self.set_statuses({})

    @contextmanager
    def using(self, agent_id: str, status: str):
        token = object()
        with self._lock:
            self._overrides.setdefault(agent_id, []).append((token, status))
            self._emit_locked()
        try:
            yield
        finally:
            with self._lock:
                stack = self._overrides.get(agent_id)
                if stack:
                    self._overrides[agent_id] = [item for item in stack if item[0] is not token]
                self._emit_locked()

    def on_batch(self, active_pairs: list[tuple[str, str]], waiting_owners: set[str]) -> None:
        with self._lock:
            self._waiting_owners = set(waiting_owners)
            self._active_tasks = {}
            for owner_id, task_id in active_pairs:
                self._active_tasks.setdefault(owner_id, set()).add(task_id)
            active = {oid: 'waiting_on_dep' for oid in self._waiting_owners}
            for oid in self._active_tasks:
                active[oid] = 'coding'
            self._base = {p.id: active.get(p.id, 'idle') for p in self._roster.profiles}
            self._emit_locked()

    def start_task(self, agent_id: str, task_id: str) -> None:
        with self._lock:
            self._active_tasks.setdefault(agent_id, set()).add(task_id)
            self._base[agent_id] = 'coding'
            self._emit_locked()

    def finish_task(self, agent_id: str, task_id: str) -> None:
        with self._lock:
            tasks = self._active_tasks.get(agent_id)
            if tasks is not None:
                tasks.discard(task_id)
            if not tasks:
                self._base[agent_id] = (
                    'waiting_on_dep' if agent_id in self._waiting_owners else 'idle'
                )
                self._emit_locked()
