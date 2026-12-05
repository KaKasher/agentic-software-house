import argparse
from contextlib import ExitStack
from dataclasses import asdict, replace
import json
from math import isfinite
from pathlib import Path
import shlex
import signal
import sys
from tempfile import TemporaryDirectory
import threading
from time import perf_counter
from urllib.parse import urlsplit
from uuid import uuid4

from .demo import BRIEF, EXAMPLE, CheckoutDemo
from .live import LiveBackend, LiveConfig
from .llm import Endpoint, normalize_base_url
from .memory import DEFAULT_MEMORY_PATH, MemoryJournal
from .orchestrator import run_project
from .pi import PiCheckout, PiConfig
from .roster import load_roster
from .servers import ServerManager, inkling_spec, nanbeige_spec, pick_available_loopback_port
from .workspace import Workspace

REPO_ROOT = Path(__file__).resolve().parents[1]


def _validate_endpoint(parser, prefix: str, url: str, model: str,
                       context: int, max_tokens: int, timeout: float | None) -> Endpoint:
    try:
        normalized = normalize_base_url(url)
    except ValueError as error:
        parser.error(f'--{prefix}-url: {error}')
    if not model.strip():
        parser.error(f'--{prefix}-model must not be empty')
    if not 0 < context <= 2**53 - 1:
        parser.error(f'--{prefix}-context must be a positive integer representable by Node.js')
    if not 0 < max_tokens < context:
        parser.error(f'--{prefix}-max-tokens must be positive and smaller than --{prefix}-context')
    if timeout is not None and (not isfinite(timeout) or timeout <= 0):
        parser.error(f'--{prefix}-timeout must be finite and positive')
    return Endpoint(normalized, model, context, max_tokens, timeout)


def _load_brief(value: str | None) -> str:
    if value is None:
        return BRIEF
    try:
        path = Path(value)
        if path.is_file():
            return path.read_text(encoding='utf-8').strip()
    except OSError:
        pass
    return value.strip()


def _resolve_project_name(project_arg: str | None, brief_arg: str | None, output: Path) -> str:
    if project_arg is not None and project_arg.strip():
        return project_arg.strip()
    if brief_arg is None:
        return 'checkout'
    try:
        path = Path(brief_arg)
        if path.is_file() and path.stem and not path.stem.startswith('.'):
            return path.stem
    except OSError:
        pass
    return output.name


def _install_sigterm_handler(stack: ExitStack) -> None:
    if not hasattr(signal, 'SIGTERM') or threading.current_thread() is not threading.main_thread():
        return

    def _handle_sigterm(signum, _frame):
        raise SystemExit(128 + signum)

    prev = signal.signal(signal.SIGTERM, _handle_sigterm)
    stack.callback(signal.signal, signal.SIGTERM, prev)


def _local_port(url: str, default: int) -> int:
    parsed = urlsplit(url)
    return parsed.port if parsed.port is not None else default


def _is_loopback(url: str) -> bool:
    return urlsplit(url).hostname in ('127.0.0.1', 'localhost', '::1')


def _sorted_attempts(attempts: dict) -> list[dict]:
    return [
        asdict(attempts[name])
        for name in sorted(attempts, key=lambda name: int(name.removeprefix('worker-')))
    ]


def _start_managed_servers(stack: ExitStack, worker_ep: Endpoint, planner_ep: Endpoint,
                           workers: int, *, dspark: bool, log_dir: Path, emit):
    req_worker_port = _local_port(worker_ep.base_url, 8080)
    req_planner_port = _local_port(planner_ep.base_url, 8082)
    worker_port = pick_available_loopback_port(req_worker_port)
    planner_port = pick_available_loopback_port(req_planner_port, exclude={worker_port})
    if worker_port != req_worker_port:
        emit(f'Port {req_worker_port} is already in use; using free port {worker_port} for managed worker server')
    if planner_port != req_planner_port:
        emit(f'Port {req_planner_port} is already in use; using free port {planner_port} for managed planner server')
    specs = {
        'worker': nanbeige_spec(
            REPO_ROOT, port=worker_port,
            workers=workers, context_per_slot=worker_ep.context_window,
            model_alias=worker_ep.model,
        ),
        'planner': inkling_spec(
            REPO_ROOT, port=planner_port,
            context=planner_ep.context_window, model_alias=planner_ep.model,
            dspark=dspark,
        ),
    }
    worker_ep = replace(worker_ep, base_url=normalize_base_url(specs['worker'].base_url))
    planner_ep = replace(planner_ep, base_url=normalize_base_url(specs['planner'].base_url))
    servers = stack.enter_context(ServerManager(specs, log_dir, emit=emit))
    return servers, worker_ep, planner_ep


def _record_run_finished(backend: LiveBackend, result) -> None:
    backend.set_idle()
    backend.events.record(
        'run_finished',
        audience=backend.roster.ids(),
        data={
            'status': result.status,
            'success': result.success,
            'rounds': result.rounds,
            'commit': result.commit,
            'usage': backend.events.usage_summary()['total'],
        },
    )


def _build_live_report(result, brief: str, workspace: Workspace, backend: LiveBackend, *,
                       max_workers: int, seconds: float, events: list[dict],
                       servers: ServerManager | None = None) -> dict:
    report = asdict(result)
    report.update(
        brief=brief,
        candidate=str(result.candidate),
        base=workspace.seed,
        backend='live',
        max_workers=max_workers,
        seconds=seconds,
        events=events,
        planner=asdict(backend.config.planner),
        worker=asdict(backend.config.worker),
        personas=backend.config.personas,
        roster=backend.roster.to_dict(),
        usage=backend.events.usage_summary(),
        office_messages=[m.to_dict() for m in backend.office_messages],
        events_file=str(backend.events.path),
        llm_calls_file=str(backend.llm_log_path),
        tasks=[asdict(task) for task in backend.tasks],
        acceptance_criteria=backend.acceptance_criteria,
        peer_comments={tid: asdict(c) for tid, c in backend.peer_comments.items()},
        escalations=list(backend.escalations),
        last_check=backend.last_check,
        conflicts_resolved=backend.conflicts_resolved,
        review_history=backend.review_history,
        attempts=_sorted_attempts(backend.attempts),
    )
    if servers is not None:
        report['server_transitions'] = list(servers.transitions)
    if backend.memory is not None:
        report['memory_journal'] = str(backend.memory.path)
        report['memory_updates'] = list(backend.memory_updates)
    return report


def _add_live_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument('--seed', type=Path, help='Seed directory path')
    parser.add_argument('--check', help='Shell acceptance command')
    parser.add_argument('--check-timeout', type=float, default=120,
                        help='Acceptance check timeout in seconds (default: 120)')
    parser.add_argument('--pi-url', default='http://127.0.0.1:8080',
                        help='Base URL of the worker llama.cpp server')
    parser.add_argument('--pi-model', default='Nanbeige4.2-3B',
                        help='Worker model alias (default: Nanbeige4.2-3B)')
    parser.add_argument('--pi-context', type=int, default=32768,
                        help='Context size in tokens per worker slot (default: 32768)')
    parser.add_argument('--pi-max-tokens', type=int, default=8192,
                        help='Maximum output tokens per worker response (default: 8192)')
    parser.add_argument('--pi-timeout', type=float, default=None,
                        help='Optional wall time limit per Pi worker attempt in seconds (default: none)')
    parser.add_argument('--pi-max-turns', type=int,
                        help='Maximum agent turns per Pi worker attempt')
    parser.add_argument('--planner-url', default='http://127.0.0.1:8082',
                        help='Base URL of the planner/reviewer server')
    parser.add_argument('--planner-model', default='inkling-2-mini',
                        help='Planner/reviewer model alias (default: inkling-2-mini)')
    parser.add_argument('--planner-context', type=int, default=32768,
                        help='Context size in tokens for planner/reviewer (default: 32768)')
    parser.add_argument('--planner-max-tokens', type=int, default=8192,
                        help='Maximum output tokens for planner/reviewer (default: 8192)')
    parser.add_argument('--planner-timeout', type=float, default=None,
                        help='Optional request timeout in seconds for planner/reviewer (default: none)')
    parser.add_argument('--manage-servers', action='store_true',
                        help='Launch and swap local Nanbeige/Inkling servers')
    parser.add_argument('--no-dspark', action='store_true',
                        help='Disable DSpark draft model for Inkling when --manage-servers is set')
    parser.add_argument('--roster', type=Path, help='Agent roster JSON file')
    parser.add_argument('--no-office-chat', action='store_true',
                        help='Disable teammate office chat')
    parser.add_argument('--no-peer-review', action='store_true',
                        help='Disable worker peer review')
    parser.add_argument('--no-peer-debate', action='store_true',
                        help='Disable 2-turn peer-review debate on flagged tasks')
    parser.add_argument('--no-worker-exec', action='store_true',
                        help='Disable run_command execution in Pi workers')
    parser.add_argument('--escalate-with-planner', action='store_true',
                        help='Use the planner model for team-lead task escalations')
    parser.add_argument('--no-resolve-conflicts', action='store_true',
                        help='Disable LLM merge-conflict resolution')
    parser.add_argument('--no-resume', action='store_true',
                        help='Disable Pi session resumption across rounds')


def _validate_live_args(parser: argparse.ArgumentParser, args, worker_ep: Endpoint):
    planner_ep = _validate_endpoint(
        parser, 'planner', args.planner_url, args.planner_model,
        args.planner_context, args.planner_max_tokens, args.planner_timeout,
    )
    if not isfinite(args.check_timeout) or args.check_timeout <= 0:
        parser.error('--check-timeout must be finite and positive')
    if args.seed is not None and not args.seed.is_dir():
        parser.error('--seed must be an existing directory')
    if args.manage_servers:
        for flag, ep in (('--pi-url', worker_ep), ('--planner-url', planner_ep)):
            if not _is_loopback(ep.base_url):
                parser.error(f'{flag} must use a loopback host when --manage-servers is set')
    try:
        roster = load_roster(args.roster)
    except (OSError, ValueError) as error:
        parser.error(f'--roster: {error}')
    return planner_ep, roster


def main(argv=None):
    parser = argparse.ArgumentParser(description='Run the agentic software house.')
    parser.add_argument('--backend', choices=('scripted', 'pi', 'live'), default='scripted')
    parser.add_argument('--out', type=Path, help='New directory for the run and its worktrees')
    parser.add_argument('--workers', type=int, choices=range(1, 5),
                        help='Worker limit (default: 4 scripted, 1 Pi/live)')
    parser.add_argument('--rounds', type=int, default=3)
    parser.add_argument('--rework', action='store_true',
                        help='Start the scripted backend with a pricing bug to exercise rework')
    parser.add_argument('--brief', help='Brief text or file path (live backend only)')
    parser.add_argument('--no-personas', action='store_true',
                        help='Disable persona prompts in live mode')
    parser.add_argument('--memory', nargs='?', const=DEFAULT_MEMORY_PATH, default=None, type=Path,
                        help=f'Enable persistent memory journal (default: {DEFAULT_MEMORY_PATH})')
    parser.add_argument('--project', help='Project name stored in memory journal (live backend only)')
    parser.add_argument('--no-memory-reflection', action='store_true',
                        help='Use deterministic memory updates instead of LLM reflection (live backend only)')
    _add_live_args(parser)
    args = parser.parse_args(argv)

    if args.rounds < 1:
        parser.error('--rounds must be positive')
    if args.pi_max_turns is not None and args.pi_max_turns < 1:
        parser.error('--pi-max-turns must be positive')
    if args.rework and args.backend != 'scripted':
        parser.error('--rework is only available with the scripted backend')
    if args.no_worker_exec and args.backend == 'scripted':
        parser.error('--no-worker-exec is only available with the pi or live backend')
    if args.backend != 'live':
        for flag, active in (('--brief', args.brief is not None), ('--seed', args.seed is not None),
                             ('--check', args.check is not None), ('--manage-servers', args.manage_servers),
                             ('--roster', args.roster is not None), ('--no-personas', args.no_personas),
                             ('--no-office-chat', args.no_office_chat),
                             ('--no-peer-debate', args.no_peer_debate),
                             ('--escalate-with-planner', args.escalate_with_planner),
                             ('--memory', args.memory is not None), ('--project', args.project is not None),
                             ('--no-memory-reflection', args.no_memory_reflection)):
            if active:
                parser.error(f'{flag} is only available with the live backend')
    if args.project is not None and not args.project.strip():
        parser.error('--project must not be empty')
    if args.memory is not None and args.memory.is_dir():
        parser.error('--memory must be a file path, not a directory')

    pi_config = worker_ep = planner_ep = roster = None
    if args.backend in ('pi', 'live'):
        worker_ep = _validate_endpoint(
            parser, 'pi', args.pi_url, args.pi_model,
            args.pi_context, args.pi_max_tokens, args.pi_timeout,
        )
        pi_config = PiConfig(worker_ep.base_url, worker_ep.model, worker_ep.context_window,
                             worker_ep.max_tokens, worker_ep.timeout)
    if args.backend == 'live':
        planner_ep, roster = _validate_live_args(parser, args, worker_ep)

    brief = _load_brief(args.brief) if args.backend == 'live' else BRIEF
    if not brief:
        parser.error('--brief must not be empty')

    workers = args.workers or (4 if args.backend == 'scripted' else 1)
    prefix = 'live' if args.backend == 'live' and args.brief else 'checkout'
    output = args.out or Path('runs') / f'{prefix}-{uuid4().hex[:8]}'
    started = perf_counter()
    events = []

    def emit(message):
        events.append({'seconds': round(perf_counter() - started, 3), 'message': message})
        print(message, flush=True)

    servers = None
    with ExitStack() as stack:
        _install_sigterm_handler(stack)
        if args.backend == 'live':
            if args.seed is not None:
                seed = args.seed
            elif args.brief is None:
                seed = EXAMPLE / 'seed'
            else:
                seed = Path(stack.enter_context(TemporaryDirectory()))
        else:
            seed = EXAMPLE / 'seed'

        workspace = Workspace(seed, output)
        if args.backend == 'scripted':
            backend = CheckoutDemo(args.rework)
        elif args.backend == 'pi':
            backend = PiCheckout(pi_config, workspace.output,
                                 resume=not args.no_resume, max_turns=args.pi_max_turns,
                                 allow_exec=not args.no_worker_exec)
        else:
            if args.check is not None:
                check_cmd = args.check.strip() or None
            elif args.brief is None and args.seed is None:
                check_cmd = (f'{shlex.quote(sys.executable)} -I -B '
                             f'{shlex.quote(str(EXAMPLE / "acceptance.py"))} {{candidate}} -v')
            else:
                check_cmd = None

            if args.manage_servers:
                servers, worker_ep, planner_ep = _start_managed_servers(
                    stack, worker_ep, planner_ep, workers,
                    dspark=not args.no_dspark, log_dir=workspace.output / 'server-logs', emit=emit,
                )

            memory = MemoryJournal(args.memory) if args.memory is not None else None
            project_name = _resolve_project_name(args.project, args.brief, output)
            live_config = LiveConfig(
                planner=planner_ep, worker=worker_ep, check_command=check_cmd,
                check_timeout=args.check_timeout, peer_review=not args.no_peer_review,
                peer_debate=not args.no_peer_debate,
                resolve_conflicts=not args.no_resolve_conflicts,
                resume_sessions=not args.no_resume, max_turns=args.pi_max_turns,
                max_workers=workers, personas=not args.no_personas,
                office_chat=not args.no_office_chat,
                memory_reflection=not args.no_memory_reflection,
                allow_exec=not args.no_worker_exec,
                escalate_with_planner=args.escalate_with_planner,
            )
            backend = stack.enter_context(
                LiveBackend(
                    live_config, workspace, servers=servers, roster=roster,
                    memory=memory, project_name=project_name, run_id=output.name, emit=emit,
                )
            )

        result = run_project(brief, backend, workspace,
                             max_rounds=args.rounds, max_workers=workers, emit=emit)
        if args.backend == 'live':
            backend.finalize_memory(result)
            _record_run_finished(backend, result)

    seconds = round(perf_counter() - started, 3)
    if args.backend == 'live':
        report = _build_live_report(
            result, brief, workspace, backend,
            max_workers=workers, seconds=seconds, events=events, servers=servers,
        )
    else:
        report = asdict(result)
        report.update(
            brief=brief, candidate=str(result.candidate), base=workspace.seed,
            backend=args.backend, max_workers=workers, seconds=seconds, events=events,
        )
        if args.backend == 'pi':
            report['pi'] = asdict(pi_config)
            report['attempts'] = _sorted_attempts(backend.attempts)
    report_file = workspace.output / 'report.json'
    report_file.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(f'Report: {report_file}')
    if result.success:
        print(f'Finished project: {result.candidate}')
    return 0 if result.success else 2


if __name__ == '__main__':
    raise SystemExit(main())
