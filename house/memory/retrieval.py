from collections.abc import Iterable
import re

from .models import JournalEvent, Recollection, Relationship

EXCHANGE_EVENTS = frozenset({'message_sent', 'peer_reviewed', 'final_reviewed'})
_STOPWORDS = frozenset(
    'about after all also and are because been before being between both but can could did does '
    'doing done down during each for from get had has have having her here his how into its just '
    'let like make may more most much need new not now old only other our out over put same see '
    'she should some such than that the their them then there these they this those through too '
    'two under until use very want was way were what when where which while who will with would '
    'you your'.split()
)


def clip_summary(text: str, limit: int) -> str:
    if limit <= 0:
        return ''
    if len(text) <= limit:
        return text
    return text[:limit] if limit <= 3 else text[:limit - 3].rstrip() + '...'


def keywords(text: str) -> set[str]:
    return {
        tok for tok in re.findall(r'[^\W_]+', text.lower())
        if len(tok) >= 3 and tok not in _STOPWORDS
    }


def _rec_line(rec: Recollection) -> str:
    return f'- [#{rec.id}] ({rec.project}) {f"{rec.coworker}: " if rec.coworker else ""}{rec.summary}'


def format_exchange(ev: JournalEvent) -> str:
    data, author = ev.data or {}, ev.author or '?'
    if ev.event_type == 'message_sent':
        text = clip_summary(str(data.get('text') or '').replace('\n', ' ').strip(), 120)
        return f'- [#{ev.id}] {author} -> {data.get("to") or "?"} ({data.get("kind") or "msg"}): {text}'
    if ev.event_type == 'peer_reviewed':
        verdict = 'approved' if data.get('approved') else 'flagged'
        notes = '; '.join(c.strip() for c in (data.get('comments') or ()) if isinstance(c, str) and c.strip())
        target = ev.task_id or data.get('owner_id') or ev.project
        return f'- [#{ev.id}] peer review by {author} on {target} ({verdict}){f": {clip_summary(notes, 120)}" if notes else ""}'
    verdict = 'accepted' if data.get('accepted') else 'rejected'
    notes = '; '.join(
        f['message'].strip() for f in (data.get('findings') or ())
        if isinstance(f, dict) and isinstance(f.get('message'), str) and f['message'].strip()
    )
    return f'- [#{ev.id}] final review by {author} on {ev.project} ({verdict}){f": {clip_summary(notes, 120)}" if notes else ""}'


def format_journal_event(ev: JournalEvent) -> str:
    """Format a journal event concisely for memory reflection prompts."""
    data = ev.data or {}
    who = f' by {ev.author}' if ev.author else ''
    task = f' ({ev.task_id})' if ev.task_id else ''
    if ev.event_type == 'message_sent':
        text = str(data.get('text') or '').replace('\n', ' ').strip()[:160]
        return f'[#{ev.id}] message_sent {ev.author or "?"} -> {data.get("to") or "?"} ({data.get("kind") or "chat"}){task}: {text}'
    if ev.event_type == 'peer_debate_turn':
        text = str(data.get('text') or '').replace('\n', ' ').strip()[:160]
        return f'[#{ev.id}] peer_debate_turn {ev.author or "?"} -> {data.get("to") or "?"}{task}: {text}'
    if ev.event_type == 'task_escalated':
        action = data.get('action') or '?'
        target = f' -> {data["new_owner"]}' if data.get('new_owner') else ''
        msg = str(data.get('message') or '').replace('\n', ' ').strip()[:160]
        return f'[#{ev.id}] task_escalated{who}{task} ({action}{target}){f": {msg}" if msg else ""}'
    if ev.event_type == 'peer_reviewed':
        verdict = 'approved' if data.get('approved') else 'flagged'
        notes = '; '.join(c.strip() for c in (data.get('comments') or ()) if isinstance(c, str) and c.strip())[:160]
        owner = f', owner={data["owner_id"]}' if data.get('owner_id') else ''
        return f'[#{ev.id}] peer_reviewed{who}{task} ({verdict}{owner}){f": {notes}" if notes else ""}'
    if ev.event_type == 'final_reviewed':
        verdict = 'accepted' if data.get('accepted') else 'rejected'
        notes = '; '.join(
            f"{f.get('task_id') or '?'}: {f['message'].strip()}"
            for f in (data.get('findings') or ())
            if isinstance(f, dict) and isinstance(f.get('message'), str) and f['message'].strip()
        )[:160]
        return f'[#{ev.id}] final_reviewed{who} ({verdict}){f": {notes}" if notes else ""}'
    if ev.event_type == 'plan_created':
        tasks = ', '.join(
            f"{t.get('id')}:{t.get('owner')}" for t in (data.get('tasks') or ()) if isinstance(t, dict)
        )[:160]
        return f'[#{ev.id}] plan_created{who}: {tasks}'
    if ev.event_type == 'run_finished':
        return f'[#{ev.id}] run_finished (status={data.get("status")}, success={data.get("success")}, rounds={data.get("rounds")})'
    if ev.event_type == 'conflict_resolved':
        paths = ', '.join(str(p) for p in (data.get('paths') or ()))[:120]
        return f'[#{ev.id}] conflict_resolved{who}{task}: {paths}'
    return f'[#{ev.id}] {ev.event_type}{who}{task}'


def build_context_sections(
    *,
    observer: str,
    collaborators: Iterable[str],
    task_text: str,
    project: str | None,
    recs: list[Recollection],
    relationships: dict[tuple[str, str], Relationship],
    observed_events: list[JournalEvent],
    max_chars: int,
) -> str:
    collab_ids = list(dict.fromkeys(
        c.strip() for c in collaborators if isinstance(c, str) and c.strip() and c.strip() != observer
    ))
    task_tokens = keywords(task_text or '')
    sections: list[tuple[str, list[str]]] = []
    shown_open: set[int] = set()

    collab_lines: list[str] = []
    for cw in collab_ids:
        if (rel := relationships.get((observer, cw))) is None:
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
    if exchanges := [ev for ev in observed_events if ev.event_type in EXCHANGE_EVENTS]:
        ranked = []
        for ev in exchanges:
            line = format_exchange(ev)
            proj_match = project is not None and ev.project == project
            kw_hits = len(task_tokens & keywords(f'{ev.project} {ev.task_id or ""} {line}'))
            ranked.append((int(proj_match or kw_hits > 0), int(proj_match) + kw_hits, ev.id, line))
        ranked.sort(key=lambda row: (row[0], row[1], row[2]), reverse=True)
        sections.append(('Recent exchanges:', [row[3] for row in ranked[:6]]))
    if task_tokens:
        resolved_hits = [
            (hits, r.id, _rec_line(r)) for r in reversed(recs)
            if r.status == 'resolved' and (hits := len(task_tokens & keywords(f'{r.project} {r.summary}')))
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
                    clipped = clip_summary(line, rem)
                    block_lines.append(clipped)
                    block_len += 1 + len(clipped)
                break
        if not block_lines:
            break
        parts.append(header + '\n' + '\n'.join(block_lines))
        used += sep + block_len
        if truncated:
            break
    return '\n\n'.join(parts) if parts else clip_summary(sections[0][1][0], max_chars)
