from dataclasses import dataclass, field


@dataclass(frozen=True)
class JournalEvent:
    id: int
    ts: str
    run_id: str
    project: str
    event_type: str
    audience: tuple[str, ...]
    author: str | None = None
    task_id: str | None = None
    commit: str | None = None
    evidence: dict | None = None
    data: dict | None = None


@dataclass(frozen=True)
class Recollection:
    id: int
    observer: str
    coworker: str | None
    project: str
    run_id: str
    event_ids: tuple[int, ...]
    kind: str
    status: str
    summary: str
    technical_delta: int = 0
    comfort_delta: int = 0

    def to_dict(self, *, include_run_id: bool = False) -> dict:
        payload = {
            'id': self.id,
            'observer': self.observer,
            'coworker': self.coworker,
            'project': self.project,
            'event_ids': list(self.event_ids),
            'kind': self.kind,
            'status': self.status,
            'summary': self.summary,
            'technical_delta': self.technical_delta,
            'comfort_delta': self.comfort_delta,
        }
        if include_run_id:
            payload['run_id'] = self.run_id
        return payload


@dataclass
class Relationship:
    observer: str
    coworker: str
    technical_score: int = 0
    comfort_score: int = 0
    evidence_events: set[int] = field(default_factory=set)
    evidence_runs: set[str] = field(default_factory=set)
    recollections: list[Recollection] = field(default_factory=list)
    patterns: list[Recollection] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            'coworker': self.coworker,
            'technical_score': self.technical_score,
            'comfort_score': self.comfort_score,
            'evidence_runs': sorted(self.evidence_runs),
            'evidence_events': sorted(self.evidence_events),
            'patterns': [p.to_dict(include_run_id=True) for p in self.patterns],
            'recollections': [r.to_dict(include_run_id=True) for r in self.recollections],
        }
