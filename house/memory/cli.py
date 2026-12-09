import argparse
from pathlib import Path

from .journal import DEFAULT_MEMORY_PATH, MemoryJournal


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Inspect the software house memory journal.')
    parser.add_argument(
        'path',
        nargs='?',
        type=Path,
        default=DEFAULT_MEMORY_PATH,
        help=f'Path to memory JSONL journal (default: {DEFAULT_MEMORY_PATH})',
    )
    parser.add_argument(
        '--replay-until',
        type=int,
        default=None,
        help='Replay journal only up to this record ID',
    )
    args = parser.parse_args(argv)
    journal = MemoryJournal(args.path)
    if args.replay_until is not None:
        journal.rebuild(replay_until=args.replay_until)
    print(journal.format_summary())
    return 0
