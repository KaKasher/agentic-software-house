from ..llm import LLMError, chat_json
from ..memory import JournalEvent, MemoryJournal, Recollection, format_journal_event
from ..runtime import is_strict_int
from .prompts import MEMORY_UPDATE_SCHEMA, make_messages, with_persona


class LiveMemoryBridge:
    """Bridges live pipeline phases and the persistent MemoryJournal."""

    def __init__(self, memory: MemoryJournal | None, *, project_name: str, run_id: str):
        self.memory = memory
        self.project_name = project_name
        self.run_id = run_id
        self.msg_journal_ids: dict[int, int] = {}
        self.peer_journal_ids: dict[str, list[int]] = {}
        self.escalation_journal_ids: dict[str, list[int]] = {}
        self.plan_journal_id: int | None = None
        self.final_review_journal_ids: list[int] = []
        self.shared_journal_ids: list[int] = []
        self.updates: list[dict] = []

    def block(self, observer: str, *, collaborators=(), task_text: str = '') -> str:
        if self.memory is None:
            return ''
        return self.memory.build_context(
            observer, collaborators=collaborators, task_text=task_text, project=self.project_name,
        )

    def observe(self, observer: str, event_ids) -> None:
        if self.memory is None:
            return
        valid = [
            eid for eid in event_ids
            if is_strict_int(eid)
            and (ev := self.memory.events.get(eid)) is not None
            and observer in ev.audience
        ]
        if valid:
            self.memory.observe(observer, valid, run_id=self.run_id, project=self.project_name)

    def record(self, event_type: str, audience, *,
               observer: str | None = None, **kwargs) -> JournalEvent | None:
        if self.memory is None:
            return None
        ev = self.memory.record_event(
            run_id=self.run_id, project=self.project_name,
            event_type=event_type, audience=audience, **kwargs,
        )
        if observer is not None:
            self.observe(observer, [ev.id])
        return ev

    def finalize_memory(self, backend, result) -> list[dict]:
        if self.memory is None:
            return []
        outcome = {'status': result.status, 'success': result.success, 'rounds': result.rounds}
        run_ev = self.record(
            'run_finished', backend.roster.ids(),
            commit=result.commit, evidence=outcome, data=outcome,
        )
        endpoint = (
            backend.config.worker
            if backend.servers is not None and backend.servers.active == 'worker'
            else backend.config.planner
        )
        created_summaries: list[dict] = []
        try:
            for profile in backend.roster.profiles:
                owned_peer_ids = [
                    eid
                    for idx, task in enumerate(backend.tasks)
                    if backend.roster.pick_worker(task.owner, idx).id == profile.id
                    for eid in self.peer_journal_ids.get(task.id, ())
                ]
                self.observe(profile.id, [
                    self.plan_journal_id,
                    *self.final_review_journal_ids,
                    *self.shared_journal_ids,
                    run_ev.id,
                    *owned_peer_ids,
                    *(eid for ids in self.escalation_journal_ids.values() for eid in ids),
                ])
                unprocessed = self.memory.unprocessed_events(profile.id, run_id=self.run_id)
                if not unprocessed:
                    continue
                created: list[Recollection] = []
                if backend.config.memory_reflection:
                    backend.statuses.set_statuses({profile.id: 'reflecting'})
                    colleagues = [p.id for p in backend.roster.profiles if p.id != profile.id]
                    colleague_set = set(colleagues)
                    event_lines = '\n'.join(format_journal_event(ev) for ev in unprocessed)
                    messages = make_messages(
                        with_persona(
                            profile,
                            'You are updating your private work memory after a project run. '
                            'Return concise recollections grounded only in the observed event IDs below as JSON '
                            'matching the schema. Set coworker to a valid colleague ID or null, status to open '
                            'or resolved, kind to recollection (or pattern only with repeated evidence), and '
                            'technical_delta/comfort_delta independently in -1..1 (0 if coworker is null).',
                            backend.config.personas,
                        ),
                        f'Project: {self.project_name} (status: {result.status}, rounds: {result.rounds})\n'
                        f'Colleagues: {", ".join(colleagues) or "(none)"}\n\n'
                        f'Observed events:\n{event_lines}',
                    )
                    try:
                        raw = chat_json(
                            endpoint, messages, 'memory_reflection', MEMORY_UPDATE_SCHEMA,
                            on_usage=backend.usage_cb('memory_reflection', profile.id),
                            on_trace=backend.trace_cb('memory_reflection', profile.id),
                        )
                    except LLMError:
                        raw = None
                    raw_updates = (
                        raw.get('updates')
                        if isinstance(raw, dict) and isinstance(raw.get('updates'), list)
                        else []
                    )
                    proposed = []
                    for item in raw_updates:
                        if isinstance(item, dict):
                            raw_cw = item.get('coworker')
                            cw = raw_cw.strip() if isinstance(raw_cw, str) else None
                            proposed.append({**item, 'coworker': cw if cw in colleague_set else None})
                    if proposed:
                        created = self.memory.apply_updates(
                            profile.id, proposed, run_id=self.run_id, project=self.project_name,
                        )
                if not created:
                    fallback = self.memory.deterministic_updates(
                        profile.id, run_id=self.run_id, project=self.project_name,
                    )
                    if fallback:
                        created = self.memory.apply_updates(
                            profile.id, fallback, run_id=self.run_id, project=self.project_name,
                        )
                for rec in created:
                    entry = rec.to_dict()
                    self.updates.append(entry)
                    created_summaries.append(entry)
        finally:
            backend.statuses.set_idle()
        return created_summaries
