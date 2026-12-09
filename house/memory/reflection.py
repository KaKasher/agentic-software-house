from .models import JournalEvent, Recollection
from .retrieval import clip_summary

MAX_SUMMARY_LEN = 300


def compute_deterministic_updates(
    observer: str,
    *,
    project: str,
    observed: list[JournalEvent],
    unprocessed: list[JournalEvent],
    existing_recs: list[Recollection],
) -> list[dict]:
    owned: set[str] = set()
    for ev in observed:
        data = ev.data or {}
        if ev.event_type == 'plan_created':
            owned.update(
                t['id'] for t in (data.get('tasks') or ())
                if isinstance(t, dict) and t.get('owner') == observer and isinstance(t.get('id'), str)
            )
        elif (ev.event_type == 'peer_reviewed' and data.get('owner_id') == observer and ev.task_id) or (
            ev.event_type in ('task_started', 'task_completed', 'task_failed')
            and ev.author == observer and ev.task_id
        ):
            owned.add(ev.task_id)

    updates: list[dict] = []

    def add(ev_id: int, coworker: str | None, status: str, summary: str, *,
            tech: int = 0, resolves: list[int] | None = None, resolve_project: bool = False) -> None:
        entry = {
            'event_ids': [ev_id], 'coworker': coworker, 'kind': 'recollection',
            'status': status, 'summary': clip_summary(summary, MAX_SUMMARY_LEN),
            'technical_delta': tech, 'comfort_delta': 0,
        }
        if resolves is not None:
            entry['resolves_ids'] = resolves
        if resolve_project:
            entry['resolve_project'] = True
        updates.append(entry)

    for ev in unprocessed:
        data = ev.data or {}
        if ev.event_type == 'peer_reviewed' and data.get('owner_id') == observer and ev.author and ev.author != observer:
            approved = bool(data.get('approved'))
            comments = [c.strip() for c in (data.get('comments') or ()) if isinstance(c, str) and c.strip()]
            helpful = bool(comments) and not all(c.startswith('Peer review error:') for c in comments)
            detail = f': {"; ".join(comments)}' if comments else '.'
            add(
                ev.id, ev.author, 'resolved' if approved else 'open',
                f'{ev.author} {"approved" if approved else "flagged"} {ev.task_id or ev.project}{detail}',
                tech=1 if helpful else 0,
            )
        elif ev.event_type == 'message_sent' and ev.author and ev.author != observer and len(ev.audience) == 2:
            msg_kind = str(data.get('kind') or 'chat')
            text = str(data.get('text') or '').replace('\n', ' ').strip()
            task_note = f' ({ev.task_id})' if ev.task_id else ''
            body = f'{ev.author} sent {msg_kind}{task_note}: {text}' if text else f'{ev.author} sent {msg_kind}{task_note}.'
            add(ev.id, ev.author, 'open' if msg_kind in ('question', 'help') else 'resolved', body)
        elif ev.event_type == 'final_reviewed':
            coworker = ev.author if ev.author and ev.author != observer else None
            if data.get('accepted'):
                add(
                    ev.id, coworker, 'resolved',
                    f'Final review accepted {ev.project}{f" by {ev.author}" if ev.author else ""}.',
                )
            else:
                findings = [f for f in (data.get('findings') or ()) if isinstance(f, dict)]
                mine = [f for f in findings if f.get('owner_id') == observer or f.get('task_id') in owned]
                if not mine and data.get('owner_id') == observer:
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
                open_ids = [r.id for r in existing_recs if r.status == 'open' and r.project in (project, ev.project)]
                add(ev.id, None, 'resolved', f'Project {ev.project} finished ({label}).',
                    resolves=open_ids, resolve_project=True)
            else:
                add(ev.id, None, 'open', f'Project {ev.project} did not pass ({label}).')
    return updates
