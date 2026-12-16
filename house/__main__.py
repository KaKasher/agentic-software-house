import argparse
from contextlib import ExitStack
from dataclasses import asdict
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from uuid import uuid4

from .cli_common import (
    add_live_args,
    build_live_report,
    default_checkout_check,
    install_sigterm_handler,
    load_brief,
    record_run_finished,
    resolve_project_name,
    sorted_attempts,
    start_managed_servers,
    validate_endpoint,
    validate_live_args,
)
from .demo import BRIEF, EXAMPLE, CheckoutDemo, PiCheckout
from .live import LiveBackend, LiveConfig
from .memory import DEFAULT_MEMORY_PATH, MemoryJournal
from .orchestrator import run_project
from .workspace import Workspace

_install_sigterm_handler = install_sigterm_handler


def main(argv=None):
    parser = argparse.ArgumentParser(description='Run the agentic software house.')
    parser.add_argument('--backend', choices=('scripted', 'pi', 'live'), default='scripted')
    parser.add_argument('--out', type=Path, help='New directory for the run and its worktrees')
    parser.add_argument('--workers', type=int, choices=range(1, 5),
                        help='Worker limit (default: 4 scripted, 1 Pi/live)')
    parser.add_argument('--reviewer-tests', action='store_true',
                        help='Live Python projects: reviewer owns tests, workers only edit assigned source files')
    parser.add_argument('--reviewer-suite', type=Path,
                        help='Use a fixed Python unittest module instead of generating reviewer tests')
    parser.add_argument('--plan-file', type=Path, help='Replay a trusted project plan JSON in live mode')
    parser.add_argument('--server-slots', type=int, choices=range(1, 5),
                        help='Reserve this many managed live worker slots (default: --workers)')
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
    add_live_args(parser)
    args = parser.parse_args(argv)

    if args.reviewer_suite is not None:
        args.reviewer_tests = True
        if not args.reviewer_suite.is_file():
            parser.error('--reviewer-suite requires an existing test module')
    if args.reviewer_tests:
        if args.backend != 'live' or not args.brief or args.check is not None:
            parser.error('--reviewer-tests requires --backend live and --brief, without --check')
        args.no_worker_exec = True
    if args.rounds < 1:
        parser.error('--rounds must be positive')
    if args.pi_max_turns is not None and args.pi_max_turns < 1:
        parser.error('--pi-max-turns must be positive')
    if args.rework and args.backend != 'scripted':
        parser.error('--rework is only available with the scripted backend')
    if args.no_worker_exec and args.backend == 'scripted':
        parser.error('--no-worker-exec is only available with the pi or live backend')
    if (args.pi_kv_cache or args.pi_no_thinking) and (args.backend != 'live' or not args.manage_servers):
        parser.error('--pi-kv-cache and --pi-no-thinking require --backend live --manage-servers')
    if args.backend != 'live':
        for flag, active in (('--brief', args.brief is not None), ('--seed', args.seed is not None),
                             ('--check', args.check is not None), ('--manage-servers', args.manage_servers),
                             ('--roster', args.roster is not None), ('--no-personas', args.no_personas),
                             ('--no-office-chat', args.no_office_chat),
                             ('--no-peer-review', args.no_peer_review),
                             ('--no-peer-debate', args.no_peer_debate),
                             ('--escalate-with-planner', args.escalate_with_planner),
                             ('--no-resolve-conflicts', args.no_resolve_conflicts),
                             ('--memory', args.memory is not None), ('--project', args.project is not None),
                             ('--no-memory-reflection', args.no_memory_reflection)):
            if active:
                parser.error(f'{flag} is only available with the live backend')
    if args.project is not None and not args.project.strip():
        parser.error('--project must not be empty')
    if args.memory is not None and args.memory.is_dir():
        parser.error('--memory must be a file path, not a directory')

    worker_ep = planner_ep = roster = None
    if args.backend in ('pi', 'live'):
        worker_ep = validate_endpoint(
            parser, 'pi', args.pi_url, args.pi_model,
            args.pi_context, args.pi_max_tokens, args.pi_timeout,
        )
    if args.backend == 'live':
        planner_ep, roster = validate_live_args(parser, args, worker_ep)

    brief = load_brief(args.brief) if args.backend == 'live' else BRIEF
    if not brief:
        parser.error('--brief must not be empty')

    workers = args.workers or (4 if args.backend == 'scripted' else 1)
    if args.plan_file and args.backend != 'live':
        parser.error('--plan-file requires live mode')
    if args.server_slots and (args.backend != 'live' or not args.manage_servers or args.server_slots < workers):
        parser.error('--server-slots requires managed live servers and at least --workers slots')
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
            backend = PiCheckout(worker_ep, workspace.output,
                                 resume=not args.no_resume, max_turns=args.pi_max_turns,
                                 allow_exec=not args.no_worker_exec)
        else:
            if args.check is not None:
                check_cmd = args.check.strip() or None
            elif args.brief is None and args.seed is None:
                check_cmd = default_checkout_check()
            else:
                check_cmd = None

            if args.manage_servers:
                servers, worker_ep, planner_ep = start_managed_servers(
                    stack, worker_ep, planner_ep, args.server_slots or workers,
                    dspark=not args.no_dspark, log_dir=workspace.output / 'server-logs', emit=emit,
                    worker_kv_cache=args.pi_kv_cache, worker_disable_thinking=args.pi_no_thinking,
                )

            memory = MemoryJournal(args.memory) if args.memory is not None else None
            project_name = resolve_project_name(args.project, args.brief, output)
            live_config = LiveConfig(
                planner=planner_ep, worker=worker_ep, check_command=check_cmd,
                reviewer_tests=args.reviewer_tests,
                reviewer_suite=args.reviewer_suite.read_text(encoding='utf-8') if args.reviewer_suite else None,
                fixed_plan=json.loads(args.plan_file.read_text()) if args.plan_file else None,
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
            record_run_finished(backend, result)

    seconds = round(perf_counter() - started, 3)
    if args.backend == 'live':
        report = build_live_report(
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
            report['pi'] = asdict(worker_ep)
            report['attempts'] = sorted_attempts(backend.attempts)
    report_file = workspace.output / 'report.json'
    report_file.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(f'Report: {report_file}')
    if result.success:
        print(f'Finished project: {result.candidate}')
    return 0 if result.success else 2


if __name__ == '__main__':
    raise SystemExit(main())
