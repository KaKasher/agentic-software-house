import argparse
from dataclasses import asdict
import json
from math import isfinite
from pathlib import Path
from time import perf_counter
from urllib.parse import urlsplit
from uuid import uuid4

from .demo import BRIEF, EXAMPLE, CheckoutDemo
from .orchestrator import run_project
from .pi import PiCheckout, PiConfig
from .workspace import Workspace


def main():
    parser = argparse.ArgumentParser(description='Run the checkout software house.')
    parser.add_argument('--backend', choices=('scripted', 'pi'), default='scripted')
    parser.add_argument('--out', type=Path, help='New directory for the run and its worktrees')
    parser.add_argument('--workers', type=int, choices=range(1, 5),
                        help='Worker limit (default: 4 scripted, 1 Pi)')
    parser.add_argument('--rounds', type=int, default=3)
    parser.add_argument('--rework', action='store_true',
                        help='Start the scripted backend with a pricing bug to exercise rework')
    parser.add_argument('--pi-url', default='http://127.0.0.1:8080',
                        help='Base URL of a running llama.cpp server')
    parser.add_argument('--pi-model', default='Nanbeige4.2-3B',
                        help='Model alias served by llama.cpp (default: Nanbeige4.2-3B)')
    parser.add_argument('--pi-context', type=int, default=32768,
                        help='Context size in tokens for each llama.cpp slot (default: 32768)')
    parser.add_argument('--pi-max-tokens', type=int, default=2048,
                        help='Maximum output tokens per model response (default: 2048)')
    parser.add_argument('--pi-timeout', type=float, default=180,
                        help='Wall time limit per Pi worker attempt in seconds (default: 180)')
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error('--rounds must be positive')
    config = None
    if args.backend == 'pi':
        if args.rework:
            parser.error('--rework is only available with the scripted backend')
        try:
            url = urlsplit(args.pi_url)
            path = url.path.rstrip('/')
            valid_url = (
                url.scheme in ('http', 'https') and url.hostname and
                url.port != 0 and url.username is None and not url.query and not url.fragment
                and (not path or path.endswith('/v1'))
                and not any(character.isspace() for character in args.pi_url)
            )
        except ValueError:
            valid_url = False
        if not valid_url:
            parser.error('--pi-url must be an HTTP(S) origin or URL ending in /v1 without credentials, a query, or a fragment')
        if not args.pi_model.strip():
            parser.error('--pi-model must not be empty')
        if not 0 < args.pi_context <= 2**53 - 1:
            parser.error('--pi-context must be a positive integer representable by Node.js')
        if not 0 < args.pi_max_tokens < args.pi_context:
            parser.error('--pi-max-tokens must be positive and smaller than --pi-context')
        if not isfinite(args.pi_timeout) or args.pi_timeout <= 0:
            parser.error('--pi-timeout must be finite and positive')
        config = PiConfig(args.pi_url, args.pi_model, args.pi_context, args.pi_max_tokens,
                          args.pi_timeout)
    workers = args.workers or (1 if config is not None else 4)

    output = args.out or Path('runs') / f'checkout-{uuid4().hex[:8]}'
    started = perf_counter()
    events = []

    def emit(message):
        events.append({'seconds': round(perf_counter() - started, 3), 'message': message})
        print(message, flush=True)

    workspace = Workspace(EXAMPLE / 'seed', output)
    backend = PiCheckout(config, workspace.output) if config is not None else CheckoutDemo(args.rework)
    result = run_project(BRIEF, backend, workspace,
                         max_rounds=args.rounds, max_workers=workers, emit=emit)
    report = asdict(result)
    report.update(brief=BRIEF, candidate=str(result.candidate), base=workspace.seed,
                  backend=args.backend, max_workers=workers,
                  seconds=round(perf_counter() - started, 3), events=events)
    if config is not None:
        report['pi'] = asdict(config)
        report['attempts'] = [
            asdict(backend.attempts[name])
            for name in sorted(backend.attempts, key=lambda name: int(name.removeprefix('worker-')))
        ]
    report_file = workspace.output / 'report.json'
    report_file.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(f'Report: {report_file}')
    if result.success:
        print(f'Finished project: {result.candidate}')
    return 0 if result.success else 2


if __name__ == '__main__':
    raise SystemExit(main())
