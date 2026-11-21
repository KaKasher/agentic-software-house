import argparse
from dataclasses import asdict
import json
from pathlib import Path
from time import perf_counter
from uuid import uuid4

from .demo import BRIEF, EXAMPLE, CheckoutDemo
from .orchestrator import run_project
from .workspace import Workspace


def main():
    parser = argparse.ArgumentParser(description='Run the scripted checkout software house.')
    parser.add_argument('--out', type=Path, help='New directory for the run and its worktrees')
    parser.add_argument('--workers', type=int, choices=range(1, 5), default=4)
    parser.add_argument('--rounds', type=int, default=3)
    parser.add_argument('--rework', action='store_true', help='Start with a pricing bug to exercise rework')
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error('--rounds must be positive')

    output = args.out or Path('runs') / f'checkout-{uuid4().hex[:8]}'
    started = perf_counter()
    events = []

    def emit(message):
        events.append({'seconds': round(perf_counter() - started, 3), 'message': message})
        print(message)

    workspace = Workspace(EXAMPLE / 'seed', output)
    result = run_project(BRIEF, CheckoutDemo(args.rework), workspace,
                         max_rounds=args.rounds, max_workers=args.workers, emit=emit)
    report = asdict(result)
    report.update(brief=BRIEF, candidate=str(result.candidate), base=workspace.seed,
                  max_workers=args.workers, seconds=round(perf_counter() - started, 3), events=events)
    report_file = workspace.output / 'report.json'
    report_file.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(f'Report: {report_file}')
    if result.success:
        print(f'Finished project: {result.candidate}')
    return 0 if result.success else 2


if __name__ == '__main__':
    raise SystemExit(main())
