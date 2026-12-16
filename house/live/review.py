from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
import json
from pathlib import Path

from ..llm import LLMError, chat_json, chat_text
from ..orchestrator import Finding, ReviewFailure
from ..roster import AgentProfile
from ..runtime import truncate_text
from .prompts import (
    CONFLICT_SCHEMA,
    FINAL_REVIEW_SCHEMA,
    PEER_DEBATE_SCHEMA,
    PEER_REVIEW_SCHEMA,
    make_messages,
    with_persona,
)


@dataclass(frozen=True)
class PeerComment:
    task_id: str
    approved: bool
    comments: list[str]
    reviewer_id: str | None = None
    thread: list[dict] = field(default_factory=list)


def _format_peer_line(task_id: str, comment: PeerComment) -> str:
    status = 'approved' if comment.approved else 'flagged'
    who = f' by {comment.reviewer_id}' if comment.reviewer_id else ''
    notes = '; '.join(comment.comments) or 'no comments'
    line = f'- {task_id} [{status}{who}]: {notes}'
    if comment.thread:
        turns = ' -> '.join(
            f'{t["author"]}: {t["text"].replace(chr(10), " ")[:100]}'
            for t in comment.thread
        )
        line += f' (debate: {turns})'
    return line


def _run_peer_debate(backend, task_id: str, brief: str, desc: str, diff: str,
                     reviewer: AgentProfile, owner_id: str,
                     comments: list[str]) -> tuple[PeerComment, list[int]]:
    owner = backend.roster.get(owner_id)
    critique = '; '.join(comments)
    audience = tuple(dict.fromkeys(
        aid for aid in (reviewer.id, owner_id, backend.roster.final_reviewer.id) if aid
    ))
    thread: list[dict] = []
    debate_jids: list[int] = []

    def post_turn(author_id: str, to_id: str, text: str) -> None:
        clean = text.strip()
        if not clean:
            return
        thread.append({'author': author_id, 'text': clean})
        backend.events.record(
            'peer_debate_turn', agent_id=author_id, audience=audience,
            task_id=task_id, round_number=backend._round,
            data={'to': to_id, 'text': clean},
        )
        if backend.office is not None:
            backend.office.post(author_id, to_id, 'chat', clean, task_id=task_id)
        elif ev := backend.memory_bridge.record(
            'peer_debate_turn', audience, observer=author_id,
            author=author_id, task_id=task_id, data={'to': to_id, 'text': clean},
        ):
            debate_jids.append(ev.id)

    post_turn(reviewer.id, owner_id, critique)
    owner_prompt = (
        f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\n'
        f'Your diff:\n{diff}\n\nPeer review critique from {reviewer.id}:\n{critique}'
    )
    if mem := backend.memory_bridge.block(owner_id, collaborators=[reviewer.id], task_text=desc):
        owner_prompt += f'\n\nPrivate memory:\n{mem}'
    owner_msgs = make_messages(
        with_persona(
            owner,
            'You are replying briefly to a peer review comment on your code. Explain your '
            'rationale, acknowledge any real bug, or clarify how it satisfies the task in 1-4 sentences.',
            backend.config.personas,
        ),
        owner_prompt,
    )
    try:
        with backend.statuses.using(owner_id, 'talking'):
            owner_reply = chat_text(
                backend.config.worker, owner_msgs,
                on_usage=backend.usage_cb('peer_debate', owner_id),
                on_trace=backend.trace_cb('peer_debate', owner_id, task_id=task_id),
            )
        post_turn(owner_id, reviewer.id, owner_reply)
        exchange = '\n'.join(f'- {turn["author"]}: {turn["text"]}' for turn in thread)
        rev_prompt = (
            f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\n'
            f'Diff:\n{diff}\n\nPeer review exchange:\n{exchange}'
        )
        if mem := backend.memory_bridge.block(reviewer.id, collaborators=[owner_id], task_text=desc):
            rev_prompt += f'\n\nPrivate memory:\n{mem}'
        rev_msgs = make_messages(
            with_persona(
                reviewer,
                'You are concluding a brief peer-review exchange. Decide whether the author '
                'resolved your concern (resolved=true) or if an issue remains (resolved=false). '
                'Reply briefly and, if unresolved, include a concise finding as JSON matching the schema.',
                backend.config.personas,
            ),
            rev_prompt,
        )
        with backend.statuses.using(reviewer.id, 'talking'):
            decision = chat_json(
                backend.config.worker, rev_msgs, 'peer_debate_decision', PEER_DEBATE_SCHEMA,
                on_usage=backend.usage_cb('peer_debate', reviewer.id),
                on_trace=backend.trace_cb('peer_debate', reviewer.id, task_id=task_id),
            )
    except LLMError:
        return PeerComment(task_id, False, comments, reviewer_id=reviewer.id, thread=thread), debate_jids

    rev_reply = decision.get('reply')
    if isinstance(rev_reply, str) and rev_reply.strip():
        post_turn(reviewer.id, owner_id, rev_reply)
    if bool(decision.get('resolved')):
        return PeerComment(task_id, True, comments, reviewer_id=reviewer.id, thread=thread), debate_jids
    raw_finding = decision.get('finding')
    finding_text = raw_finding.strip() if isinstance(raw_finding, str) else ''
    final_comments = [finding_text] if finding_text else comments
    return PeerComment(task_id, False, final_comments, reviewer_id=reviewer.id, thread=thread), debate_jids


def run_peer_review(backend, brief: str, round_tasks: list[str], commits: dict[str, str]) -> list[Finding]:
    if not round_tasks:
        return []
    tasks_by_id = {task.id: task for task in backend.tasks}
    owners_by_task = {
        task.id: backend.roster.pick_worker(task.owner, idx).id
        for idx, task in enumerate(backend.tasks)
    }
    dependents: dict[str, list[str]] = {}
    for task in backend.tasks:
        for dep in task.depends_on:
            dependents.setdefault(dep, []).append(task.id)
    reviewers_by_task: dict[str, AgentProfile] = {}
    for task_id in round_tasks:
        owner_id, task = owners_by_task.get(task_id), tasks_by_id.get(task_id)
        related_ids = list(dependents.get(task_id, ())) + (list(task.depends_on) if task else [])
        related_owners = [owners_by_task[rid] for rid in related_ids if rid in owners_by_task]
        reviewers_by_task[task_id] = backend.roster.pick_peer_reviewer(owner_id, related_owners)
    backend.statuses.set_idle()

    def review_one(task_id: str) -> tuple[PeerComment, list[int]]:
        owner_id, task = owners_by_task.get(task_id), tasks_by_id.get(task_id)
        reviewer = reviewers_by_task[task_id]
        diff = backend.workspace.task_cumulative_diff(task_id, commits[task_id])
        if not diff.strip():
            diff = backend.workspace.task_diff(task_id, commits[task_id])
        if not diff.strip():
            return PeerComment(task_id, False, ['Task produced no file changes.'], reviewer_id=reviewer.id), []
        desc = task.description if task is not None else task_id
        if backend.config.reviewer_tests:
            desc += ' The final reviewer owns tests. Review production behavior only.'
        user_prompt = f'Project brief:\n{brief}\n\nTask {task_id}:\n{desc}\n\nDiff:\n{diff}'
        if mem := backend.memory_bridge.block(
            reviewer.id, collaborators=[owner_id] if owner_id else (), task_text=desc,
        ):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = make_messages(
            with_persona(
                reviewer,
                'You are a concise code reviewer checking one task diff against its specification. '
                'Flag bugs, missing requirements, or edge cases and return JSON matching the schema.',
                backend.config.personas,
            ),
            user_prompt,
        )
        try:
            with backend.statuses.using(reviewer.id, 'reviewing'):
                data = chat_json(
                    backend.config.worker, messages, 'peer_review', PEER_REVIEW_SCHEMA,
                    on_usage=backend.usage_cb('peer_review', reviewer.id),
                    on_trace=backend.trace_cb('peer_review', reviewer.id, task_id=task_id),
                )
        except LLMError as error:
            return PeerComment(task_id, False, [f'Peer review error: {error}'], reviewer_id=reviewer.id), []
        raw_comments = data.get('comments')
        comments = [c.strip() for c in raw_comments if isinstance(c, str) and c.strip()] \
            if isinstance(raw_comments, list) else []
        approved = bool(data.get('approved'))
        if not approved and backend.config.peer_debate and owner_id and owner_id != reviewer.id and comments:
            return _run_peer_debate(backend, task_id, brief, desc, diff, reviewer, owner_id, comments)
        return PeerComment(task_id, approved, comments, reviewer_id=reviewer.id), []

    workers = max(1, min(len(round_tasks), backend.config.max_workers))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {task_id: pool.submit(review_one, task_id) for task_id in round_tasks}
        for task_id in round_tasks:
            comment, debate_jids = futures[task_id].result()
            if debate_jids:
                backend.memory_bridge.peer_journal_ids.setdefault(task_id, []).extend(debate_jids)
            prev = backend.peer_comments.get(task_id)
            stored = (
                replace(comment, thread=[*prev.thread, *comment.thread])
                if prev is not None and prev.thread else comment
            )
            backend.peer_comments[task_id] = stored
            owner_id = owners_by_task.get(task_id)
            audience = tuple(dict.fromkeys(
                aid for aid in (comment.reviewer_id, owner_id, backend.roster.final_reviewer.id) if aid
            ))
            peer_data = {'approved': comment.approved, 'comments': list(comment.comments), 'owner_id': owner_id}
            if comment.thread:
                peer_data['thread'] = list(comment.thread)
            backend.events.record(
                'peer_reviewed', agent_id=comment.reviewer_id, audience=audience,
                task_id=task_id, round_number=backend._round, data=peer_data,
            )
            if ev := backend.memory_bridge.record(
                'peer_reviewed', audience, observer=comment.reviewer_id,
                author=comment.reviewer_id, task_id=task_id, commit=commits.get(task_id), data=peer_data,
            ):
                backend.memory_bridge.peer_journal_ids.setdefault(task_id, []).append(ev.id)
    return []


def run_final_review(backend, brief: str, path: Path) -> list[Finding]:
    reviewer = backend.roster.final_reviewer
    backend.statuses.set_statuses({reviewer.id: 'reviewing'})
    try:
        backend.memory_bridge.observe(reviewer.id, [
            backend.memory_bridge.plan_journal_id,
            *(eid for ids in backend.memory_bridge.peer_journal_ids.values() for eid in ids),
        ])
        criteria = '\n'.join(f'- {item}' for item in backend.acceptance_criteria) or '- (none)'
        task_lines = '\n'.join(f'- {task.id}: {task.description}' for task in backend.tasks)
        check_info = json.dumps(backend.last_check, indent=2) if backend.last_check else 'Not run.'
        if backend.config.reviewer_tests:
            check_info += ('\nYou own tests. Never ask workers to write tests. Attribute a failed assertion '
                           'to a worker only if it follows from the brief. If your test is wrong, '
                           'do not ask workers to change correct code to match it. Return no findings for that test.')
        peer_lines = [
            _format_peer_line(t.id, c)
            for t in backend.tasks if (c := backend.peer_comments.get(t.id)) is not None
            and (c.approved or c.comments)
        ]
        user_prompt = (
            f'Project brief:\n{brief}\n\nAcceptance criteria:\n{criteria}\n\nTasks:\n{task_lines}\n\n'
            f'Check result:\n{check_info}\n\nPeer review:\n{chr(10).join(peer_lines) or "- (none)"}\n\n'
            f'Candidate diff:\n{backend.workspace.review_evidence()}'
        )
        if mem := backend.memory_bridge.block(
            reviewer.id, collaborators=[t.owner for t in backend.tasks if t.owner], task_text=brief,
        ):
            user_prompt += f'\n\nPrivate memory:\n{mem}'
        messages = make_messages(
            with_persona(
                reviewer,
                'You are the final reviewer deciding whether the integrated candidate satisfies the '
                'project brief and acceptance criteria. Only flag concrete requirement violations supported '
                'by code or check evidence. Excerpt omissions, cosmetic issues and unsupported peer flags '
                'are not defects. Accept if requirements are met; otherwise '
                'return actionable findings mapped to task IDs as JSON matching the schema.',
                backend.config.personas,
            ),
            user_prompt,
        )
        for attempt in (1, 2):
            try:
                data = chat_json(
                    backend.config.planner, messages, 'final_review', FINAL_REVIEW_SCHEMA,
                    on_usage=backend.usage_cb('review', reviewer.id),
                    on_trace=backend.trace_cb('review', reviewer.id),
                )
                if type(data.get('accepted')) is not bool or not isinstance(data.get('findings'), list):
                    raise LLMError('Final review did not supply a verdict and findings')
                break
            except LLMError as error:
                backend.events.record('review_error', agent_id=reviewer.id, round_number=backend._round,
                                      data={'attempt': attempt, 'error': str(error), 'retry': attempt == 1})
                if attempt == 2:
                    raise ReviewFailure(str(error)) from error
                backend.emit('Final review unavailable. Retrying once with shorter evidence.')
                messages = make_messages(
                    messages[0]['content'],
                    f'Return a concise verdict with at most three concrete defects.\nBrief:\n{brief}\n'
                    f'Criteria:\n{criteria}\nTask IDs: {", ".join(t.id for t in backend.tasks)}\n'
                    f'Check result:\n{check_info[:1500]}\n{backend.workspace.review_evidence(max_chars=12000)}',
                )
        accepted = bool(data.get('accepted'))
        valid_ids, fallback_id = {task.id for task in backend.tasks}, backend.tasks[-1].id
        findings = []
        for item in data.get('findings') or []:
            if isinstance(item, dict) and isinstance(item.get('message'), str) and (msg := item['message'].strip()):
                raw_id = item.get('task_id')
                tid = raw_id if isinstance(raw_id, str) and raw_id in valid_ids else fallback_id
                findings.append(Finding(tid, msg))
        if backend.config.reviewer_tests and backend.last_check['returncode'] and not findings:
            raise ReviewFailure('Reviewer tests failed without a supported implementation finding')
        if not accepted and not findings:
            findings.append(Finding(fallback_id, 'Final reviewer rejected candidate without specific findings.'))
        approved = accepted and not findings
        entry = {
            'accepted': approved,
            'findings': [{'task_id': f.task_id, 'message': f.message} for f in findings],
        }
        backend.review_history.append(entry)
        backend.events.record(
            'final_reviewed', agent_id=reviewer.id, audience=backend.roster.ids(),
            round_number=backend._round, data=entry,
        )
        if ev := backend.memory_bridge.record(
            'final_reviewed', backend.roster.ids(), observer=reviewer.id,
            author=reviewer.id, data=entry,
        ):
            backend.memory_bridge.final_review_journal_ids.append(ev.id)
        return [] if approved else findings
    finally:
        backend.statuses.set_idle()


def resolve_merge_conflict(backend, task_id: str, directory: Path, paths: list[str]) -> bool:
    backend.before_phase('conflict')
    lead = backend.roster.team_lead

    def fail(reason: str) -> bool:
        backend.events.record(
            'conflict_failed', agent_id=lead.id, task_id=task_id,
            round_number=backend._round, data={'paths': list(paths), 'reason': reason},
        )
        return False

    root = Path(directory).resolve()
    snippets = []
    for rel in paths:
        target = root / rel
        if target.is_file():
            content = truncate_text(
                target.read_text(encoding='utf-8', errors='replace'),
                8000, suffix='\n...[truncated]',
            )
        else:
            content = '(deleted)'
        snippets.append(f'--- {rel} ---\n{content}')

    messages = make_messages(
        with_persona(
            lead,
            'You are resolving a Git merge conflict. Combine the intended changes cleanly with no '
            'conflict markers or trailing whitespace, and return complete file contents for every '
            'conflicted path as JSON matching the schema.',
            backend.config.personas,
        ),
        f'Conflicting task: {task_id}\nConflicted paths: {", ".join(paths)}\n\n' + '\n\n'.join(snippets),
    )
    with backend.statuses.using(lead.id, 'coding'):
        try:
            data = chat_json(
                backend.config.planner, messages, 'conflict_resolution', CONFLICT_SCHEMA,
                on_usage=backend.usage_cb('conflict', lead.id),
                on_trace=backend.trace_cb('conflict', lead.id, task_id=task_id),
            )
        except LLMError as error:
            return fail(str(error))
        if not data.get('resolved') or not isinstance(data.get('files'), list):
            return fail('not resolved')
        expected, updates = set(paths), {}
        for entry in data['files']:
            if not isinstance(entry, dict):
                return fail('invalid file entry')
            rel, content = entry.get('path'), entry.get('content')
            if not isinstance(rel, str) or not isinstance(content, str) or rel in updates or rel not in expected:
                return fail('unexpected or duplicate path')
            if not (root / rel).resolve().is_relative_to(root):
                return fail('path escapes worktree')
            updates[rel] = content
        if set(updates) != expected:
            return fail('missing conflicted paths')
        for rel, content in updates.items():
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding='utf-8')
    reason = data.get('reason')
    record = {
        'task_id': task_id, 'paths': list(paths),
        'reason': reason.strip() if isinstance(reason, str) else '',
    }
    backend.conflicts_resolved.append(record)
    backend.events.record(
        'conflict_resolved', agent_id=lead.id, task_id=task_id,
        round_number=backend._round, data=record,
    )
    if ev := backend.memory_bridge.record(
        'conflict_resolved', backend.roster.ids(), observer=lead.id,
        author=lead.id, task_id=task_id, data=record,
    ):
        backend.memory_bridge.shared_journal_ids.append(ev.id)
    backend.emit(f'Resolved conflict in {task_id}')
    return True
