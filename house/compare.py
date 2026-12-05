import argparse
from collections import Counter
from contextlib import ExitStack
from dataclasses import replace
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from uuid import uuid4

from .__main__ import (
    _add_live_args, _build_live_report, _load_brief, _record_run_finished,
    _start_managed_servers, _validate_endpoint, _validate_live_args,
)
from .live import LiveBackend, LiveConfig
from .orchestrator import run_project
from .roster import Roster
from .servers import ServerManager
from .workspace import Workspace


def _peer_flagged_tasks(report: dict) -> set[str]:
    flagged = {
        tid for tid, comment in (report.get('peer_comments') or {}).items()
        if isinstance(comment, dict) and not comment.get('approved', True)
    }
    events_file = report.get('events_file')
    if isinstance(events_file, str) and events_file and Path(events_file).is_file():
        try:
            for line in Path(events_file).read_text(encoding='utf-8').splitlines():
                ev = json.loads(line)
                if (ev.get('type') == 'peer_reviewed' and isinstance(ev.get('data'), dict)
                        and ev['data'].get('approved') is False and isinstance(ev.get('task_id'), str)):
                    flagged.add(ev['task_id'])
        except (OSError, ValueError):
            pass
    return flagged


def summarize_report(report: dict) -> dict:
    tasks = len(report.get('tasks') or ())
    raw_attempts = report.get('attempts') or ()
    attempts = len(raw_attempts)
    usage_total = (report.get('usage') or {}).get('total') or {}
    tokens = {k: int(usage_total.get(k, 0)) for k in ('prompt_tokens', 'completion_tokens', 'total_tokens')}
    flagged = _peer_flagged_tasks(report)
    rejected = {
        f['task_id'] for entry in (report.get('review_history') or ()) if isinstance(entry, dict)
        for f in (entry.get('findings') or ()) if isinstance(f, dict) and isinstance(f.get('task_id'), str)
    }
    counts = Counter(a['task_id'] for a in raw_attempts if isinstance(a, dict) and isinstance(a.get('task_id'), str))
    reattempted = {tid for tid, n in counts.items() if n > 1}
    return {
        'accepted': bool(report.get('success')),
        'status': str(report.get('status') or 'unknown'),
        'rounds': int(report.get('rounds') or 0),
        'tasks': tasks,
        'attempts': attempts,
        'rework_attempts': max(0, attempts - tasks),
        'seconds': round(float(report.get('seconds') or 0.0), 3),
        'tokens': tokens,
        'office_messages': len(report.get('office_messages') or ()),
        'peer_flagged': len(flagged),
        'peer_influenced': len(flagged & (rejected | reattempted)),
    }


def _as_summary(entry: dict) -> dict:
    return entry if 'rework_attempts' in entry and 'tokens' in entry else summarize_report(entry)


def _token_total(entry: dict) -> int:
    tokens = entry['tokens']
    return tokens['total_tokens'] if isinstance(tokens, dict) else int(tokens)


def _aggregate(entries: list[dict]) -> dict:
    runs = len(entries)
    accepted = sum(1 for item in entries if item['accepted'])
    return {
        'runs': runs,
        'accepted': accepted,
        'acceptance_rate': round(accepted / runs, 3) if runs else 0.0,
        'avg_seconds': round(sum(item['seconds'] for item in entries) / runs, 3) if runs else 0.0,
        'total_tokens': sum(_token_total(item) for item in entries),
        'total_rework_attempts': sum(item['rework_attempts'] for item in entries),
        'total_office_messages': sum(item['office_messages'] for item in entries),
        'peer_flagged': sum(item['peer_flagged'] for item in entries),
        'peer_influenced': sum(item['peer_influenced'] for item in entries),
    }


def compare_runs(pairs: list[dict]) -> dict:
    normalized = [
        {
            'name': pair.get('name', f'brief-{idx + 1}'),
            'with_personas': _as_summary(pair['with_personas']),
            'without_personas': _as_summary(pair['without_personas']),
        }
        for idx, pair in enumerate(pairs)
    ]
    return {
        'with_personas': _aggregate([item['with_personas'] for item in normalized]),
        'without_personas': _aggregate([item['without_personas'] for item in normalized]),
        'pairs': normalized,
    }


def run_pair(
    name: str, brief: str, seed: Path | None, check_command: str | None,
    base_config: LiveConfig, output: Path, *, roster: Roster,
    max_rounds: int, max_workers: int, servers: ServerManager | None = None,
    emit=print,
) -> dict:
    output = Path(output)
    pair: dict = {'name': name}
    for key, subdir, personas in (('with_personas', 'with-personas', True),
                                  ('without_personas', 'without-personas', False)):
        started, events = perf_counter(), []

        def variant_emit(message, _started=started, _events=events, _subdir=subdir):
            _events.append({'seconds': round(perf_counter() - _started, 3), 'message': message})
            emit(f'[{name}/{_subdir}] {message}')

        config = replace(base_config, check_command=check_command, personas=personas, max_workers=max_workers)
        with ExitStack() as stack:
            actual_seed = seed if seed is not None else Path(stack.enter_context(TemporaryDirectory()))
            workspace = Workspace(actual_seed, output / subdir)
            backend = stack.enter_context(
                LiveBackend(config, workspace, servers=servers, roster=roster, emit=variant_emit)
            )
            result = run_project(brief, backend, workspace, max_rounds=max_rounds,
                                 max_workers=max_workers, emit=variant_emit)
            _record_run_finished(backend, result)
        report = _build_live_report(result, brief, workspace, backend, max_workers=max_workers,
                                    seconds=round(perf_counter() - started, 3), events=events, servers=servers)
        report_file = workspace.output / 'report.json'
        report_file.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
        pair[key] = {**summarize_report(report), 'report': str(report_file)}
    return pair


def format_summary(comparison: dict) -> str:
    w, wo = comparison['with_personas'], comparison['without_personas']
    rows = [
        ('Runs', str(w['runs']), str(wo['runs'])),
        ('Accepted', f"{w['accepted']} ({w['acceptance_rate'] * 100:.0f}%)",
         f"{wo['accepted']} ({wo['acceptance_rate'] * 100:.0f}%)"),
        ('Avg seconds', f"{w['avg_seconds']:.3f}", f"{wo['avg_seconds']:.3f}"),
        ('Total tokens', str(w['total_tokens']), str(wo['total_tokens'])),
        ('Rework attempts', str(w['total_rework_attempts']), str(wo['total_rework_attempts'])),
        ('Office messages', str(w['total_office_messages']), str(wo['total_office_messages'])),
        ('Peer flagged', str(w['peer_flagged']), str(wo['peer_flagged'])),
        ('Peer influenced', str(w['peer_influenced']), str(wo['peer_influenced'])),
    ]
    lines = [
        f"{'Metric':<18} | {'With Personas':>14} | {'Without Personas':>16}",
        f"{'-' * 18}-+-{'-' * 14}-+-{'-' * 16}",
        *(f'{label:<18} | {left:>14} | {right:>16}' for label, left, right in rows),
    ]
    if comparison.get('pairs'):
        lines.extend(('', 'Pairs:'))
        for item in comparison['pairs']:
            a, b = item['with_personas'], item['without_personas']
            lines.append(
                f"- {item['name']}: with={a['status']} ({a['rounds']}r, {a['rework_attempts']} rework, "
                f"{_token_total(a)} tok) | without={b['status']} ({b['rounds']}r, "
                f"{b['rework_attempts']} rework, {_token_total(b)} tok)"
            )
    return '\n'.join(lines)


def _brief_name(raw: str, index: int, used: set[str]) -> str:
    base = f'brief-{index}'
    try:
        path = Path(raw)
        if path.is_file() and path.stem and not path.stem.startswith('.'):
            base = path.stem
    except OSError:
        pass
    name, suffix = base, 2
    while name in used:
        name, suffix = f'{base}-{suffix}', suffix + 1
    used.add(name)
    return name


def main(argv=None):
    parser = argparse.ArgumentParser(description='Run paired with/without-personas evaluations.')
    parser.add_argument('--brief', required=True, action='append', help='Brief text or file path (repeatable)')
    parser.add_argument('--out', type=Path, help='Output directory for comparison artifacts')
    parser.add_argument('--workers', type=int, choices=range(1, 5), default=1, help='Worker limit (default: 1)')
    parser.add_argument('--rounds', type=int, default=3, help='Maximum rounds (default: 3)')
    _add_live_args(parser)
    args = parser.parse_args(argv)

    if args.rounds < 1:
        parser.error('--rounds must be positive')
    if args.pi_max_turns is not None and args.pi_max_turns < 1:
        parser.error('--pi-max-turns must be positive')
    worker_ep = _validate_endpoint(parser, 'pi', args.pi_url, args.pi_model,
                                   args.pi_context, args.pi_max_tokens, args.pi_timeout)
    planner_ep, roster = _validate_live_args(parser, args, worker_ep)

    briefs, used_names = [], set()
    for idx, raw in enumerate(args.brief, 1):
        text = _load_brief(raw)
        if not text:
            parser.error('--brief must not be empty')
        briefs.append((_brief_name(raw, idx, used_names), text))

    output = args.out or Path('runs') / f'compare-{uuid4().hex[:8]}'
    check_cmd = args.check.strip() or None if args.check is not None else None
    pairs, emit = [], lambda msg: print(msg, flush=True)
    with ExitStack() as stack:
        servers = None
        if args.manage_servers:
            servers, worker_ep, planner_ep = _start_managed_servers(
                stack, worker_ep, planner_ep, args.workers,
                dspark=not args.no_dspark, log_dir=output / 'server-logs', emit=emit,
            )
        base_config = LiveConfig(
            planner=planner_ep, worker=worker_ep, check_command=check_cmd,
            check_timeout=args.check_timeout, peer_review=not args.no_peer_review,
            peer_debate=not args.no_peer_debate,
            resolve_conflicts=not args.no_resolve_conflicts, resume_sessions=not args.no_resume,
            max_turns=args.pi_max_turns, max_workers=args.workers, office_chat=not args.no_office_chat,
            allow_exec=not args.no_worker_exec, escalate_with_planner=args.escalate_with_planner,
        )
        for name, brief_text in briefs:
            pairs.append(run_pair(
                name, brief_text, args.seed, check_cmd, base_config,
                output if len(briefs) == 1 else output / name,
                roster=roster, max_rounds=args.rounds, max_workers=args.workers,
                servers=servers, emit=emit,
            ))

    comparison = compare_runs(pairs)
    output.mkdir(parents=True, exist_ok=True)
    comparison_file = output / 'comparison.json'
    comparison_file.write_text(json.dumps(comparison, indent=2) + '\n', encoding='utf-8')
    print(format_summary(comparison), flush=True)
    print(f'Comparison: {comparison_file}', flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
