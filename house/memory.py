import argparse
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import threading

DEFAULT_MEMORY_PATH = Path('runs/memory.jsonl')

_SCORE_LIMIT = 5
_MAX_SUMMARY_LEN = 300
_EXCHANGE_EVENTS = frozenset({'message_sent', 'peer_reviewed', 'final_reviewed'})
_STOPWORDS = frozenset(
    'about after also because been before being between both could does doing done down during '
    'each from have having here into just like make more most much need only other over same '
    'should some such than that their them then there these they this those through under until '
    'very want were what when where which while will with would your'.split()
)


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


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def _require_str(value: object, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'{label} must be a non-empty string')
    return value.strip()


def _optional_str(value: object, label: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f'{label} must be a string or None')
    return value.strip() or None


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _clip(text: str, limit: int) -> str:
    if limit <= 0:
        return ''
    if len(text) <= limit:
        return text
    return text[:limit] if limit <= 3 else text[:limit - 3].rstrip() + '...'


def _keywords(text: str) -> set[str]:
    return {tok for tok in re.findall(r'[a-z0-9]+', text.lower()) if len(tok) >= 4 and tok not in _STOPWORDS}


def _mark_resolved(items: list[Recollection], ids: set[int]) -> list[Recollection]:
    return [replace(r, status='resolved') if r.id in ids and r.status != 'resolved' else r for r in items]


def _rec_line(rec: Recollection) -> str:
    return f'- [#{rec.id}] ({rec.project}) {f"{rec.coworker}: " if rec.coworker else ""}{rec.summary}'


def _format_exchange(ev: JournalEvent) -> str:
    data, author = ev.data or {}, ev.author or '?'
    if ev.event_type == 'message_sent':
        text = _clip(str(data.get('text') or '').replace('\n', ' ').strip(), 120)
        return f'- [#{ev.id}] {author} -> {data.get("to") or "?"} ({data.get("kind") or "msg"}): {text}'
    if ev.event_type == 'peer_reviewed':
        verdict = 'approved' if data.get('approved') else 'flagged'
        notes = '; '.join(c.strip() for c in (data.get('comments') or ()) if isinstance(c, str) and c.strip())
        target = ev.task_id or data.get('owner_id') or ev.project
        return f'- [#{ev.id}] peer review by {author} on {target} ({verdict}){f": {_clip(notes, 120)}" if notes else ""}'
    verdict = 'accepted' if data.get('accepted') else 'rejected'
    notes = '; '.join(
        f['message'].strip() for f in (data.get('findings') or ())
        if isinstance(f, dict) and isinstance(f.get('message'), str) and f['message'].strip()
    )
    return f'- [#{ev.id}] final review by {author} on {ev.project} ({verdict}){f": {_clip(notes, 120)}" if notes else ""}'


class MemoryJournal:
    def __init__(self, path: Path = DEFAULT_MEMORY_PATH):
        self.path = Path(path)
        self._lock = threading.Lock()
        self.events: dict[int, JournalEvent] = {}
        self._observed: dict[str, set[int]] = {}
        self._processed: dict[str, set[int]] = {}
        self.recollections: dict[str, list[Recollection]] = {}
        self.relationships: dict[tuple[str, str], Relationship] = {}
        self._next_id = 1
        self.rebuild()

    def rebuild(self, *, replay_until: int | None = None) -> None:
        with self._lock:
            self.events, self._observed, self._processed = {}, {}, {}
            self.recollections, self.relationships, self._next_id = {}, {}, 1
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
                    if replay_until is not None and _is_int(record.get('id')) and record['id'] > replay_until:
                        break
                    if handler := handlers.get(record.get('record_type')):
                        handler(record)

    def _write(self, record_type: str, run_id: str, project: str, **fields) -> dict:
        record = {'id': self._next_id, 'ts': _utc_now(), 'record_type': record_type,
                  'run_id': run_id, 'project': project, **fields}
        line = json.dumps(record, ensure_ascii=False) + '\n'
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open('a', encoding='utf-8') as handle:
            handle.write(line)
            handle.flush()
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
                {rid for rid in record['resolves_ids'] if _is_int(rid)} if 'resolves_ids' in record else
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
        clean_run, clean_project = _require_str(run_id, 'run_id'), _require_str(project, 'project')
        clean_type = _require_str(event_type, 'event_type')
        if isinstance(audience, (str, bytes)):
            raise ValueError('audience must be a non-empty iterable of non-empty strings')
        clean_audience = tuple(dict.fromkeys(_require_str(a, 'audience member') for a in audience))
        if not clean_audience:
            raise ValueError('audience must not be empty')
        opts = {
            'author': _optional_str(author, 'author'), 'task_id': _optional_str(task_id, 'task_id'),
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
        clean_obs = _require_str(observer, 'observer')
        clean_run, clean_project = _require_str(run_id, 'run_id'), _require_str(project, 'project')
        if isinstance(event_ids, (str, bytes)):
            raise ValueError('event_ids must be an iterable of ints')
        ids = list(event_ids)
        with self._lock:
            unique_ids: list[int] = []
            for eid in ids:
                if not _is_int(eid) or eid not in self.events:
                    raise ValueError(f'unknown event id: {eid!r}')
                if clean_obs not in self.events[eid].audience:
                    raise ValueError(f'{clean_obs!r} is not in audience of event {eid}')
                if eid not in unique_ids:
                    unique_ids.append(eid)
            new_ids = [eid for eid in unique_ids if eid not in self._observed.get(clean_obs, set())]
            if not new_ids:
                return []
            self._fold_observation(self._write('observation', clean_run, clean_project,
                                               observer=clean_obs, event_ids=new_ids))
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
        clean_obs = _require_str(observer, 'observer')
        with self._lock:
            return self._events_for_locked(clean_obs)

    def unprocessed_events(self, observer: str, *, run_id: str | None = None) -> list[JournalEvent]:
        clean_obs = _require_str(observer, 'observer')
        with self._lock:
            return self._events_for_locked(clean_obs, unprocessed_only=True, run_id=run_id)

    def apply_updates(self, observer: str, updates: list[dict], *, run_id: str, project: str) -> list[Recollection]:
        clean_obs = _require_str(observer, 'observer')
        clean_run, clean_project = _require_str(run_id, 'run_id'), _require_str(project, 'project')
        if not updates:
            return []
        created: list[Recollection] = []
        with self._lock:
            for item in updates:
                if not isinstance(item, dict) or not isinstance(raw_ids := item.get('event_ids'), (list, tuple)):
                    continue
                obs, proc = self._observed.get(clean_obs, set()), self._processed.get(clean_obs, set())
                valid_ids = list(dict.fromkeys(eid for eid in raw_ids if _is_int(eid) and eid in obs and eid not in proc))
                raw_summary = item.get('summary')
                if not valid_ids or not isinstance(raw_summary, str):
                    continue
                summary = raw_summary.replace('\n', ' ').strip()[:_MAX_SUMMARY_LEN]
                if not summary:
                    continue
                raw_cw = item.get('coworker')
                coworker = raw_cw.strip() or None if isinstance(raw_cw, str) else None
                if coworker == clean_obs:
                    coworker = None
                status = item.get('status') if item.get('status') in ('open', 'resolved') else 'open'
                tech_raw, comfort_raw = item.get('technical_delta', 0), item.get('comfort_delta', 0)
                tech_delta = max(-1, min(1, tech_raw)) if coworker and _is_int(tech_raw) else 0
                comfort_delta = max(-1, min(1, comfort_raw)) if coworker and _is_int(comfort_raw) else 0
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
                        matched.update(rid for rid in raw_res if _is_int(rid) and rid in open_recs)
                    resolves_ids = sorted(matched)
                record = self._write(
                    'memory_update', clean_run, clean_project, observer=clean_obs, coworker=coworker,
                    event_ids=valid_ids, kind=kind, status=status, summary=summary,
                    technical_delta=tech_delta, comfort_delta=comfort_delta, resolves_ids=resolves_ids,
                )
                created.append(self._fold_update(record))
        return created

    def deterministic_updates(self, observer: str, *, run_id: str, project: str) -> list[dict]:
        clean_obs = _require_str(observer, 'observer')
        _require_str(run_id, 'run_id')
        clean_project = _require_str(project, 'project')
        with self._lock:
            observed = self._events_for_locked(clean_obs)
            unprocessed = self._events_for_locked(clean_obs, unprocessed_only=True)
            existing_recs = list(self.recollections.get(clean_obs, ()))

        owned: set[str] = set()
        for ev in observed:
            data = ev.data or {}
            if ev.event_type == 'plan_created':
                owned.update(t['id'] for t in (data.get('tasks') or ())
                             if isinstance(t, dict) and t.get('owner') == clean_obs and isinstance(t.get('id'), str))
            elif (ev.event_type == 'peer_reviewed' and data.get('owner_id') == clean_obs and ev.task_id) or (
                ev.event_type in ('task_started', 'task_completed', 'task_failed') and ev.author == clean_obs and ev.task_id
            ):
                owned.add(ev.task_id)

        updates: list[dict] = []

        def add(ev_id: int, coworker: str | None, status: str, summary: str, *,
                tech: int = 0, resolves: list[int] | None = None, resolve_project: bool = False) -> None:
            entry = {
                'event_ids': [ev_id], 'coworker': coworker, 'kind': 'recollection',
                'status': status, 'summary': _clip(summary, _MAX_SUMMARY_LEN),
                'technical_delta': tech, 'comfort_delta': 0,
            }
            if resolves is not None:
                entry['resolves_ids'] = resolves
            if resolve_project:
                entry['resolve_project'] = True
            updates.append(entry)

        for ev in unprocessed:
            data = ev.data or {}
            if ev.event_type == 'peer_reviewed' and data.get('owner_id') == clean_obs and ev.author and ev.author != clean_obs:
                approved = bool(data.get('approved'))
                comments = [c.strip() for c in (data.get('comments') or ()) if isinstance(c, str) and c.strip()]
                helpful = bool(comments) and not all(c.startswith('Peer review error:') for c in comments)
                detail = f': {"; ".join(comments)}' if comments else '.'
                add(ev.id, ev.author, 'resolved' if approved else 'open',
                    f'{ev.author} {"approved" if approved else "flagged"} {ev.task_id or ev.project}{detail}',
                    tech=1 if helpful else 0)
            elif ev.event_type == 'message_sent' and ev.author and ev.author != clean_obs and len(ev.audience) == 2:
                msg_kind = str(data.get('kind') or 'chat')
                text = str(data.get('text') or '').replace('\n', ' ').strip()
                task_note = f' ({ev.task_id})' if ev.task_id else ''
                body = f'{ev.author} sent {msg_kind}{task_note}: {text}' if text else f'{ev.author} sent {msg_kind}{task_note}.'
                add(ev.id, ev.author, 'open' if msg_kind in ('question', 'help') else 'resolved', body)
            elif ev.event_type == 'final_reviewed':
                coworker = ev.author if ev.author and ev.author != clean_obs else None
                if data.get('accepted'):
                    add(ev.id, coworker, 'resolved',
                        f'Final review accepted {ev.project}{f" by {ev.author}" if ev.author else ""}.')
                else:
                    findings = [f for f in (data.get('findings') or ()) if isinstance(f, dict)]
                    mine = [f for f in findings if f.get('owner_id') == clean_obs or f.get('task_id') in owned]
                    if not mine and data.get('owner_id') == clean_obs:
                        mine = findings
                    if mine:
                        notes = '; '.join(
                            f"{f.get('task_id') or ev.project}: {f['message'].strip()}"
                            for f in mine if isinstance(f.get('message'), str) and f['message'].strip()
                        )
                        add(ev.id, coworker, 'open', f'Final review flagged {ev.project}: {notes or "changes requested"}')
            elif ev.event_type == 'run_finished':
                success = bool(data.get('success'))
                label = str(data.get('status') or ('accepted' if success else 'failed'))
                if success:
                    open_ids = [r.id for r in existing_recs if r.status == 'open' and r.project in (clean_project, ev.project)]
                    add(ev.id, None, 'resolved', f'Project {ev.project} finished ({label}).',
                        resolves=open_ids, resolve_project=True)
                else:
                    add(ev.id, None, 'open', f'Project {ev.project} did not pass ({label}).')
        return updates

    def build_context(self, observer: str, *, collaborators: Iterable[str] = (), task_text: str = '',
                      project: str | None = None, max_chars: int = 1800) -> str:
        if max_chars <= 0 or not isinstance(observer, str) or not observer.strip():
            return ''
        clean_obs = observer.strip()
        if isinstance(collaborators, (str, bytes)):
            raise ValueError('collaborators must be an iterable of agent IDs')
        collab_ids = list(dict.fromkeys(
            c.strip() for c in collaborators if isinstance(c, str) and c.strip() and c.strip() != clean_obs
        ))
        task_tokens = _keywords(task_text or '')
        sections: list[tuple[str, list[str]]] = []
        shown_open: set[int] = set()

        with self._lock:
            recs = list(self.recollections.get(clean_obs, ()))
            collab_lines: list[str] = []
            for cw in collab_ids:
                if (rel := self.relationships.get((clean_obs, cw))) is None:
                    continue
                bits = [f'technical {rel.technical_score:+d}, comfort {rel.comfort_score:+d}']
                if rel.patterns:
                    recent_pats = list(reversed(rel.patterns[-2:]))
                    shown_open.update(p.id for p in recent_pats if p.status == 'open')
                    bits.append('patterns: ' + '; '.join(p.summary for p in recent_pats))
                open_notes = sorted(
                    (r for r in (*rel.recollections, *rel.patterns) if r.status == 'open' and r.id not in shown_open),
                    key=lambda r: r.id, reverse=True,
                )[:2]
                if open_notes:
                    shown_open.update(r.id for r in open_notes)
                    bits.append('open: ' + '; '.join(r.summary for r in open_notes))
                collab_lines.append(f'- {cw}: {"; ".join(bits)}')
            if collab_lines:
                sections.append(('Collaborators:', collab_lines))
            if open_lines := [_rec_line(r) for r in reversed(recs) if r.status == 'open' and r.id not in shown_open]:
                sections.append(('Open commitments:', open_lines))
            if exchanges := [ev for ev in self._events_for_locked(clean_obs) if ev.event_type in _EXCHANGE_EVENTS]:
                ranked = []
                for ev in exchanges:
                    line = _format_exchange(ev)
                    proj_match = project is not None and ev.project == project
                    kw_hits = len(task_tokens & _keywords(f'{ev.project} {ev.task_id or ""} {line}'))
                    ranked.append((int(proj_match or kw_hits > 0), int(proj_match) + kw_hits, ev.id, line))
                ranked.sort(key=lambda row: (row[0], row[1], row[2]), reverse=True)
                sections.append(('Recent exchanges:', [row[3] for row in ranked[:6]]))
            if task_tokens:
                resolved_hits = [
                    (hits, r.id, _rec_line(r)) for r in reversed(recs)
                    if r.status == 'resolved' and (hits := len(task_tokens & _keywords(f'{r.project} {r.summary}')))
                ]
                if resolved_hits:
                    resolved_hits.sort(key=lambda row: (row[0], row[1]), reverse=True)
                    sections.append(('Relevant resolved history:', [row[2] for row in resolved_hits[:4]]))

        if not sections:
            return ''
        parts: list[str] = []
        used = 0
        for header, lines in sections:
            sep, block_lines, block_len, truncated = (2 if parts else 0), [], len(header), False
            for line in lines:
                if used + sep + block_len + 1 + len(line) <= max_chars:
                    block_lines.append(line)
                    block_len += 1 + len(line)
                else:
                    truncated = True
                    if (rem := max_chars - used - sep - block_len - 1) >= 16:
                        clipped = _clip(line, rem)
                        block_lines.append(clipped)
                        block_len += 1 + len(clipped)
                    break
            if not block_lines:
                break
            parts.append(header + '\n' + '\n'.join(block_lines))
            used += sep + block_len
            if truncated:
                break
        return '\n\n'.join(parts) if parts else _clip(sections[0][1][0], max_chars)

    def format_summary(self) -> str:
        with self._lock:
            observers = sorted(set(self._observed) | set(self.recollections) | {o for o, _ in self.relationships})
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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Inspect the software house memory journal.')
    parser.add_argument('path', nargs='?', type=Path, default=DEFAULT_MEMORY_PATH,
                        help=f'Path to memory JSONL journal (default: {DEFAULT_MEMORY_PATH})')
    parser.add_argument('--replay-until', type=int, default=None, help='Replay journal only up to this record ID')
    args = parser.parse_args(argv)
    journal = MemoryJournal(args.path)
    if args.replay_until is not None:
        journal.rebuild(replay_until=args.replay_until)
    print(journal.format_summary())
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
