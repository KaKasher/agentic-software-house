from collections.abc import Iterable
from dataclasses import replace
from datetime import datetime, timezone
import json
from pathlib import Path

from ..runtime import NDJSONLog, is_strict_int, require_nonempty_str
from .models import JournalEvent, Recollection, Relationship
from .reflection import MAX_SUMMARY_LEN, compute_deterministic_updates
from .retrieval import build_context_sections

DEFAULT_MEMORY_PATH = Path('runs/memory.jsonl')
_SCORE_LIMIT = 5


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def _optional_str(value: object, label: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f'{label} must be a string or None')
    return value.strip() or None


def _mark_resolved(items: list[Recollection], ids: set[int]) -> list[Recollection]:
    return [replace(r, status='resolved') if r.id in ids and r.status != 'resolved' else r for r in items]


class MemoryJournal:
    def __init__(self, path: Path = DEFAULT_MEMORY_PATH):
        self.path = Path(path)
        self._log = NDJSONLog(self.path)
        self._lock = self._log.lock
        self.events: dict[int, JournalEvent] = {}
        self._observed: dict[str, set[int]] = {}
        self._processed: dict[str, set[int]] = {}
        self.recollections: dict[str, list[Recollection]] = {}
        self.relationships: dict[tuple[str, str], Relationship] = {}
        self._next_id = 1
        self._max_record_id = 0
        self.rebuild()

    @property
    def max_record_id(self) -> int:
        with self._lock:
            return self._max_record_id

    def observers(self) -> list[str]:
        with self._lock:
            return self._observers_locked()

    def _observers_locked(self) -> list[str]:
        return sorted(
            set(self._observed) | set(self.recollections) | {obs for obs, _ in self.relationships}
        )

    def rebuild(self, *, replay_until: int | None = None) -> None:
        with self._lock:
            self.events, self._observed, self._processed = {}, {}, {}
            self.recollections, self.relationships, self._next_id = {}, {}, 1
            self._max_record_id = 0
            if not self.path.is_file():
                return
            handlers = {
                'event': self._fold_event,
                'observation': self._fold_observation,
                'memory_update': self._fold_update,
            }
            with self.path.open('r', encoding='utf-8') as handle:
                for raw in handle:
                    if not (line := raw.strip()):
                        continue
                    record = json.loads(line)
                    rec_id = record.get('id')
                    if is_strict_int(rec_id):
                        self._max_record_id = max(self._max_record_id, rec_id)
                        if replay_until is not None and rec_id > replay_until:
                            continue
                    if handler := handlers.get(record.get('record_type')):
                        handler(record)

    def _write(self, record_type: str, run_id: str, project: str, **fields) -> dict:
        record = {
            'id': self._next_id, 'ts': _utc_now(), 'record_type': record_type,
            'run_id': run_id, 'project': project, **fields,
        }
        self._log.append_locked(record)
        self._max_record_id = max(self._max_record_id, record['id'])
        return record

    def _fold_event(self, record: dict) -> JournalEvent:
        ev = JournalEvent(
            id=record['id'], ts=record['ts'], run_id=record['run_id'], project=record['project'],
            event_type=record['event_type'], audience=tuple(record['audience']),
            author=record.get('author'), task_id=record.get('task_id'), commit=record.get('commit'),
            evidence=dict(record['evidence']) if isinstance(record.get('evidence'), dict) else None,
            data=dict(record['data']) if isinstance(record.get('data'), dict) else None,
        )
        self.events[ev.id] = ev
        self._next_id = max(self._next_id, ev.id + 1)
        return ev

    def _fold_observation(self, record: dict) -> None:
        self._observed.setdefault(record['observer'], set()).update(record['event_ids'])
        self._next_id = max(self._next_id, record['id'] + 1)

    def _resolve_recollections(self, observer: str, target_ids: set[int]) -> None:
        recs = self.recollections.get(observer)
        if not target_ids or not recs:
            return
        coworkers = {r.coworker for r in recs if r.id in target_ids and r.status != 'resolved' and r.coworker}
        self.recollections[observer] = _mark_resolved(recs, target_ids)
        for cw in coworkers:
            if (rel := self.relationships.get((observer, cw))) is not None:
                rel.recollections = _mark_resolved(rel.recollections, target_ids)
                rel.patterns = _mark_resolved(rel.patterns, target_ids)

    def _fold_update(self, record: dict) -> Recollection:
        rec = Recollection(
            id=record['id'], observer=record['observer'], coworker=record.get('coworker'),
            project=record['project'], run_id=record['run_id'], event_ids=tuple(record['event_ids']),
            kind=record['kind'], status=record['status'], summary=record['summary'],
            technical_delta=record.get('technical_delta', 0), comfort_delta=record.get('comfort_delta', 0),
        )
        self._next_id = max(self._next_id, rec.id + 1)
        self._processed.setdefault(rec.observer, set()).update(rec.event_ids)
        if rec.status == 'resolved':
            target_ids = (
                {rid for rid in record['resolves_ids'] if is_strict_int(rid)} if 'resolves_ids' in record else
                {r.id for r in self.recollections.get(rec.observer, ())
                 if r.status == 'open' and r.project == rec.project and r.coworker == rec.coworker}
            )
            self._resolve_recollections(rec.observer, target_ids)
        self.recollections.setdefault(rec.observer, []).append(rec)
        if rec.coworker is not None:
            rel = self.relationships.setdefault((rec.observer, rec.coworker), Relationship(rec.observer, rec.coworker))
            rel.technical_score = max(-_SCORE_LIMIT, min(_SCORE_LIMIT, rel.technical_score + rec.technical_delta))
            rel.comfort_score = max(-_SCORE_LIMIT, min(_SCORE_LIMIT, rel.comfort_score + rec.comfort_delta))
            rel.evidence_events.update(rec.event_ids)
            rel.evidence_runs.add(rec.run_id)
            (rel.patterns if rec.kind == 'pattern' else rel.recollections).append(rec)
        return rec

    def record_event(self, *, run_id: str, project: str, event_type: str, audience: Iterable[str],
                     author: str | None = None, task_id: str | None = None, commit: str | None = None,
                     evidence: dict | None = None, data: dict | None = None) -> JournalEvent:
        clean_run = require_nonempty_str(run_id, 'run_id')
        clean_project = require_nonempty_str(project, 'project')
        clean_type = require_nonempty_str(event_type, 'event_type')
        if isinstance(audience, (str, bytes)):
            raise ValueError('audience must be a non-empty iterable of non-empty strings')
        clean_audience = tuple(dict.fromkeys(require_nonempty_str(a, 'audience member') for a in audience))
        if not clean_audience:
            raise ValueError('audience must not be empty')
        opts = {
            'author': _optional_str(author, 'author'),
            'task_id': _optional_str(task_id, 'task_id'),
            'commit': _optional_str(commit, 'commit'),
        }
        for key, val in (('evidence', evidence), ('data', data)):
            if val is not None and not isinstance(val, dict):
                raise ValueError(f'{key} must be a dict or None')
            opts[key] = dict(val) if val is not None else None
        with self._lock:
            record = self._write(
                'event', clean_run, clean_project, event_type=clean_type,
                audience=list(clean_audience), **{k: v for k, v in opts.items() if v is not None},
            )
            return self._fold_event(record)

    def observe(self, observer: str, event_ids: Iterable[int], *, run_id: str, project: str) -> list[int]:
        clean_obs = require_nonempty_str(observer, 'observer')
        clean_run = require_nonempty_str(run_id, 'run_id')
        clean_project = require_nonempty_str(project, 'project')
        if isinstance(event_ids, (str, bytes)):
            raise ValueError('event_ids must be an iterable of ints')
        ids = list(event_ids)
        with self._lock:
            unique_ids: list[int] = []
            for eid in ids:
                if not is_strict_int(eid) or eid not in self.events:
                    raise ValueError(f'unknown event id: {eid!r}')
                if clean_obs not in self.events[eid].audience:
                    raise ValueError(f'{clean_obs!r} is not in audience of event {eid}')
                if eid not in unique_ids:
                    unique_ids.append(eid)
            new_ids = [eid for eid in unique_ids if eid not in self._observed.get(clean_obs, set())]
            if not new_ids:
                return []
            self._fold_observation(self._write(
                'observation', clean_run, clean_project, observer=clean_obs, event_ids=new_ids,
            ))
            return new_ids

    def _events_for_locked(self, observer: str, *, unprocessed_only: bool = False,
                           run_id: str | None = None) -> list[JournalEvent]:
        ids = self._observed.get(observer, set())
        if unprocessed_only:
            ids = ids - self._processed.get(observer, set())
        return [
            self.events[eid] for eid in sorted(ids)
            if eid in self.events and (run_id is None or self.events[eid].run_id == run_id)
        ]

    def observed_events(self, observer: str) -> list[JournalEvent]:
        clean_obs = require_nonempty_str(observer, 'observer')
        with self._lock:
            return self._events_for_locked(clean_obs)

    def unprocessed_events(self, observer: str, *, run_id: str | None = None) -> list[JournalEvent]:
        clean_obs = require_nonempty_str(observer, 'observer')
        with self._lock:
            return self._events_for_locked(clean_obs, unprocessed_only=True, run_id=run_id)

    def apply_updates(self, observer: str, updates: list[dict], *, run_id: str, project: str) -> list[Recollection]:
        clean_obs = require_nonempty_str(observer, 'observer')
        clean_run = require_nonempty_str(run_id, 'run_id')
        clean_project = require_nonempty_str(project, 'project')
        if not updates:
            return []
        created: list[Recollection] = []
        with self._lock:
            for item in updates:
                if not isinstance(item, dict) or not isinstance(raw_ids := item.get('event_ids'), (list, tuple)):
                    continue
                obs, proc = self._observed.get(clean_obs, set()), self._processed.get(clean_obs, set())
                valid_ids = list(dict.fromkeys(
                    eid for eid in raw_ids if is_strict_int(eid) and eid in obs and eid not in proc
                ))
                raw_summary = item.get('summary')
                if not valid_ids or not isinstance(raw_summary, str):
                    continue
                summary = raw_summary.replace('\n', ' ').strip()[:MAX_SUMMARY_LEN]
                if not summary:
                    continue
                raw_cw = item.get('coworker')
                coworker = raw_cw.strip() or None if isinstance(raw_cw, str) else None
                if coworker == clean_obs:
                    coworker = None
                status = item.get('status') if item.get('status') in ('open', 'resolved') else 'open'
                tech_raw, comfort_raw = item.get('technical_delta', 0), item.get('comfort_delta', 0)
                tech_delta = max(-1, min(1, tech_raw)) if coworker and is_strict_int(tech_raw) else 0
                comfort_delta = max(-1, min(1, comfort_raw)) if coworker and is_strict_int(comfort_raw) else 0
                kind = item.get('kind') if item.get('kind') in ('recollection', 'pattern') else 'recollection'
                if kind == 'pattern':
                    rel = self.relationships.get((clean_obs, coworker)) if coworker else None
                    has_evidence = (
                        coworker is not None
                        and (bool(rel and rel.recollections) or len((rel.evidence_runs if rel else set()) | {clean_run}) >= 2)
                        and len((rel.evidence_events if rel else set()) | set(valid_ids)) >= 2
                    )
                    if not has_evidence:
                        kind = 'recollection'
                resolves_ids: list[int] = []
                if status == 'resolved':
                    open_recs = {r.id: r for r in self.recollections.get(clean_obs, ()) if r.status == 'open'}
                    matched = {
                        rid for rid, r in open_recs.items()
                        if r.project == clean_project and (item.get('resolve_project') or r.coworker == coworker)
                    }
                    if isinstance(raw_res := item.get('resolves_ids'), (list, tuple, set)):
                        matched.update(rid for rid in raw_res if is_strict_int(rid) and rid in open_recs)
                    resolves_ids = sorted(matched)
                record = self._write(
                    'memory_update', clean_run, clean_project, observer=clean_obs, coworker=coworker,
                    event_ids=valid_ids, kind=kind, status=status, summary=summary,
                    technical_delta=tech_delta, comfort_delta=comfort_delta, resolves_ids=resolves_ids,
                )
                created.append(self._fold_update(record))
        return created

    def deterministic_updates(self, observer: str, *, run_id: str, project: str) -> list[dict]:
        clean_obs = require_nonempty_str(observer, 'observer')
        clean_run = require_nonempty_str(run_id, 'run_id')
        clean_project = require_nonempty_str(project, 'project')
        with self._lock:
            observed = self._events_for_locked(clean_obs)
            unprocessed = self._events_for_locked(clean_obs, unprocessed_only=True, run_id=clean_run)
            existing_recs = list(self.recollections.get(clean_obs, ()))
        return compute_deterministic_updates(
            clean_obs, project=clean_project, observed=observed,
            unprocessed=unprocessed, existing_recs=existing_recs,
        )

    def build_context(self, observer: str, *, collaborators: Iterable[str] = (), task_text: str = '',
                      project: str | None = None, max_chars: int = 1800) -> str:
        if max_chars <= 0 or not isinstance(observer, str) or not observer.strip():
            return ''
        clean_obs = observer.strip()
        if isinstance(collaborators, (str, bytes)):
            raise ValueError('collaborators must be an iterable of agent IDs')
        with self._lock:
            recs = list(self.recollections.get(clean_obs, ()))
            relationships = {k: v for k, v in self.relationships.items() if k[0] == clean_obs}
            observed_events = self._events_for_locked(clean_obs)
        return build_context_sections(
            observer=clean_obs, collaborators=collaborators, task_text=task_text,
            project=project, recs=recs, relationships=relationships,
            observed_events=observed_events, max_chars=max_chars,
        )

    def snapshot(self, agent_id: str | None = None) -> dict:
        """Return a JSON-ready summary snapshot for the studio API without exposing internal sets."""
        with self._lock:
            observers = self._observers_locked()
            if agent_id:
                observers = [obs for obs in observers if obs == agent_id] or [agent_id]
            by_agent: dict[str, dict] = {}
            total_recs = 0
            open_recs = 0
            total_rels = 0
            for obs in observers:
                obs_ids = self._observed.get(obs, set())
                proc_ids = self._processed.get(obs, set())
                recs = [r.to_dict(include_run_id=True) for r in self.recollections.get(obs, ())]
                rels = [
                    rel.to_dict()
                    for (_o, _cw), rel in sorted(self.relationships.items(), key=lambda item: item[0][1])
                    if _o == obs
                ]
                total_rels += len(rels)
                total_recs += len(recs)
                open_recs += sum(1 for r in recs if r['status'] == 'open')
                by_agent[obs] = {
                    'observed_count': len(obs_ids),
                    'unprocessed_count': len(obs_ids - proc_ids),
                    'relationships': rels,
                    'recollections': recs,
                }
            return {
                'max_record_id': self._max_record_id,
                'stats': {
                    'events': len(self.events),
                    'observers': len(observers),
                    'relationships': total_rels,
                    'recollections': total_recs,
                    'open': open_recs,
                    'resolved': total_recs - open_recs,
                },
                'by_agent': by_agent,
            }

    def format_summary(self) -> str:
        with self._lock:
            observers = self._observers_locked()
            all_recs = [r for items in self.recollections.values() for r in items]
            open_n = sum(1 for r in all_recs if r.status == 'open')
            lines = [
                f'Memory journal: {self.path}',
                f'Events: {len(self.events)} | Observers: {len(observers)} | '
                f'Relationships: {len(self.relationships)} | '
                f'Recollections: {len(all_recs)} (open: {open_n}, resolved: {len(all_recs) - open_n})',
            ]
            for obs in observers:
                obs_n = len(self._observed.get(obs, ()))
                unproc_n = len(self._observed.get(obs, set()) - self._processed.get(obs, set()))
                lines.append(f'\nColleague: {obs} (observed: {obs_n}, unprocessed: {unproc_n})')
                for rel in sorted((r for (o, _), r in self.relationships.items() if o == obs), key=lambda r: r.coworker):
                    lines.append(
                        f'  -> {rel.coworker}: technical {rel.technical_score:+d}, comfort {rel.comfort_score:+d} '
                        f'(runs: {len(rel.evidence_runs)}, events: {len(rel.evidence_events)})'
                    )
                    lines.extend(f'     pattern [#{p.id}] ({p.status}): {p.summary}' for p in rel.patterns)
                for label in ('open', 'resolved'):
                    for rec in self.recollections.get(obs, ()):
                        if rec.status == label:
                            who = f', {rec.coworker}' if rec.coworker else ''
                            lines.append(f'  {label} [#{rec.id}] ({rec.project}{who}): {rec.summary}')
            return '\n'.join(lines)
