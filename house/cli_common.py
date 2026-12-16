import argparse
from contextlib import ExitStack
from dataclasses import asdict, replace
from math import isfinite
from pathlib import Path
import shlex
import signal
import threading
import sys
from urllib.parse import urlsplit

from .demo import BRIEF, EXAMPLE
from .live import LiveBackend
from .llm import Endpoint, normalize_base_url
from .roster import load_roster
from .runtime import REPO_ROOT, is_loopback_url
from .servers import ServerManager, inkling_spec, nanbeige_spec, pick_available_loopback_port
from .workspace import Workspace

DEFAULT_WORKER_URL = 'http://127.0.0.1:8080'
DEFAULT_WORKER_MODEL = 'Nanbeige4.2-3B'
DEFAULT_WORKER_CONTEXT = 32768
DEFAULT_PLANNER_URL = 'http://127.0.0.1:8082'
DEFAULT_PLANNER_MODEL = 'inkling-2-mini'
DEFAULT_PLANNER_CONTEXT = 32768
DEFAULT_MAX_TOKENS = 8192
DEFAULT_CHECK_TIMEOUT = 120.0

is_loopback = is_loopback_url


def validate_endpoint(parser: argparse.ArgumentParser, prefix: str, url: str, model: str,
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


def load_brief(value: str | None) -> str:
    if value is None:
        return BRIEF
    try:
        path = Path(value)
        if path.is_file():
            return path.read_text(encoding='utf-8').strip()
    except OSError:
        pass
    return value.strip()


def resolve_project_name(project_arg: str | None, brief_arg: str | None, output: Path) -> str:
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


def default_checkout_check() -> str:
    return (
        f'{shlex.quote(sys.executable)} -I -B '
        f'{shlex.quote(str(EXAMPLE / "acceptance.py"))} {{candidate}} -v'
    )


def install_sigterm_handler(stack: ExitStack) -> None:
    if not hasattr(signal, 'SIGTERM') or threading.current_thread() is not threading.main_thread():
        return

    def _handle_sigterm(signum, _frame):
        raise SystemExit(128 + signum)

    prev = signal.signal(signal.SIGTERM, _handle_sigterm)
    stack.callback(signal.signal, signal.SIGTERM, prev)


def _local_port(url: str, default: int) -> int:
    parsed = urlsplit(url)
    return parsed.port if parsed.port is not None else default


def sorted_attempts(attempts: dict) -> list[dict]:
    return [
        asdict(attempts[name])
        for name in sorted(attempts, key=lambda name: int(name.removeprefix('worker-')))
    ]


def start_managed_servers(stack: ExitStack, worker_ep: Endpoint, planner_ep: Endpoint,
                          workers: int, *, dspark: bool, log_dir: Path, emit,
                          worker_kv_cache: str | None = None, worker_disable_thinking: bool = False):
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
            kv_quant=worker_kv_cache, disable_thinking=worker_disable_thinking,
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


def record_run_finished(backend: LiveBackend, result) -> None:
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


def build_live_report(result, brief: str, workspace: Workspace, backend: LiveBackend, *,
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
        attempts=sorted_attempts(backend.attempts),
    )
    if servers is not None:
        report['server_transitions'] = list(servers.transitions)
    if backend.memory is not None:
        report['memory_journal'] = str(backend.memory.path)
        report['memory_updates'] = list(backend.memory_updates)
    return report


def add_worker_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument('--pi-url', default=DEFAULT_WORKER_URL,
                        help='Base URL of the worker llama.cpp server')
    parser.add_argument('--pi-model', default=DEFAULT_WORKER_MODEL,
                        help=f'Worker model alias (default: {DEFAULT_WORKER_MODEL})')
    parser.add_argument('--pi-context', type=int, default=DEFAULT_WORKER_CONTEXT,
                        help=f'Context size in tokens per worker slot (default: {DEFAULT_WORKER_CONTEXT})')
    parser.add_argument('--pi-max-tokens', type=int, default=DEFAULT_MAX_TOKENS,
                        help=f'Maximum output tokens per worker response (default: {DEFAULT_MAX_TOKENS})')
    parser.add_argument('--pi-timeout', type=float, default=None,
                        help='Optional wall time limit per Pi worker attempt in seconds (default: none)')
    parser.add_argument('--pi-max-turns', type=int,
                        help='Maximum agent turns per Pi worker attempt')
    parser.add_argument('--no-worker-exec', action='store_true',
                        help='Disable run_command execution in Pi workers')
    parser.add_argument('--no-resume', action='store_true',
                        help='Disable Pi session resumption across rounds')


def add_live_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument('--seed', type=Path, help='Seed directory path')
    parser.add_argument('--check', help='Shell acceptance command')
    parser.add_argument('--check-timeout', type=float, default=DEFAULT_CHECK_TIMEOUT,
                        help=f'Acceptance check timeout in seconds (default: {int(DEFAULT_CHECK_TIMEOUT)})')
    add_worker_args(parser)
    parser.add_argument('--pi-kv-cache', choices=('f16', 'q8_0', 'q4_0'),
                        help='KV cache format for the managed worker server')
    parser.add_argument('--pi-no-thinking', action='store_true',
                        help='Disable thinking in templates that support it on the managed worker server')
    parser.add_argument('--planner-url', default=DEFAULT_PLANNER_URL,
                        help='Base URL of the planner/reviewer server')
    parser.add_argument('--planner-model', default=DEFAULT_PLANNER_MODEL,
                        help=f'Planner/reviewer model alias (default: {DEFAULT_PLANNER_MODEL})')
    parser.add_argument('--planner-context', type=int, default=DEFAULT_PLANNER_CONTEXT,
                        help=f'Context size in tokens for planner/reviewer (default: {DEFAULT_PLANNER_CONTEXT})')
    parser.add_argument('--planner-max-tokens', type=int, default=DEFAULT_MAX_TOKENS,
                        help=f'Maximum output tokens for planner/reviewer (default: {DEFAULT_MAX_TOKENS})')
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
    parser.add_argument('--escalate-with-planner', action='store_true',
                        help='Use the planner model for team-lead task escalations')
    parser.add_argument('--no-resolve-conflicts', action='store_true',
                        help='Disable LLM merge-conflict resolution')


def validate_live_args(parser: argparse.ArgumentParser, args, worker_ep: Endpoint):
    planner_ep = validate_endpoint(
        parser, 'planner', args.planner_url, args.planner_model,
        args.planner_context, args.planner_max_tokens, args.planner_timeout,
    )
    if not isfinite(args.check_timeout) or args.check_timeout <= 0:
        parser.error('--check-timeout must be finite and positive')
    if args.seed is not None and not args.seed.is_dir():
        parser.error('--seed must be an existing directory')
    if args.manage_servers:
        for flag, ep in (('--pi-url', worker_ep), ('--planner-url', planner_ep)):
            if not is_loopback(ep.base_url):
                parser.error(f'{flag} must use a loopback host when --manage-servers is set')
    try:
        roster = load_roster(args.roster)
    except (OSError, ValueError) as error:
        parser.error(f'--roster: {error}')
    return planner_ep, roster
