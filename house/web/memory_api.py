import json
from pathlib import Path

from ..memory import MemoryJournal
from .fs import safe_subpath

_MEMORY_RECORD_TYPES = frozenset({'event', 'observation', 'memory_update'})


def is_memory_journal_file(path: Path) -> bool:
    if not path.is_file() or path.suffix != '.jsonl':
        return False
    try:
        with path.open('r', encoding='utf-8', errors='replace') as handle:
            for _ in range(10):
                line = handle.readline()
                if not line:
                    break
                stripped = line.strip()
                if not stripped:
                    continue
                obj = json.loads(stripped)
                return isinstance(obj, dict) and obj.get('record_type') in _MEMORY_RECORD_TYPES
    except (OSError, ValueError):
        return False
    return False


def discover_memory_journals(runs_dir: Path, default_memory_path: Path) -> list[dict]:
    journals: list[dict] = []
    seen_resolved: set[Path] = set()
    candidates: list[tuple[str, Path]] = []

    if default_memory_path.is_file():
        try:
            rel_id = default_memory_path.resolve().relative_to(runs_dir).as_posix()
        except ValueError:
            rel_id = default_memory_path.name
        candidates.append((rel_id, default_memory_path))

    if runs_dir.is_dir():
        for p in sorted(runs_dir.glob('*.jsonl')):
            if is_memory_journal_file(p):
                candidates.append((p.name, p))
        for sub in sorted(runs_dir.iterdir()):
            if sub.is_dir() and not sub.name.startswith('.'):
                for p in sorted(sub.glob('*.jsonl')):
                    if is_memory_journal_file(p):
                        candidates.append((f'{sub.name}/{p.name}', p))

    for jid, path in candidates:
        resolved = path.resolve()
        if resolved in seen_resolved:
            continue
        seen_resolved.add(resolved)
        st = path.stat()
        journals.append({
            'id': jid,
            'name': path.name,
            'path': str(path),
            'size': st.st_size,
            'mtime': st.st_mtime,
        })
    return journals


def resolve_memory_path(runs_dir: Path, default_memory_path: Path, journal_ref: str | None) -> Path:
    if not journal_ref:
        if default_memory_path.is_file():
            return default_memory_path
        discovered = discover_memory_journals(runs_dir, default_memory_path)
        if discovered:
            return Path(discovered[0]['path'])
        return default_memory_path

    cleaned = journal_ref.strip()
    if cleaned == str(default_memory_path) or cleaned == default_memory_path.name:
        if default_memory_path.is_file() or cleaned == str(default_memory_path):
            return default_memory_path
    if Path(cleaned).is_absolute():
        candidate = Path(cleaned).resolve()
        if candidate.is_relative_to(runs_dir):
            cleaned = candidate.relative_to(runs_dir).as_posix()
        else:
            raise ValueError('Memory journal path escapes allowed directory')
    runs_prefix = f'{runs_dir.name}/'
    if cleaned.startswith(runs_prefix):
        cleaned = cleaned.removeprefix(runs_prefix)
    elif cleaned.startswith('runs/'):
        cleaned = cleaned.removeprefix('runs/')
    return safe_subpath(runs_dir, cleaned)


def get_memory_payload(
    runs_dir: Path,
    default_memory_path: Path,
    journal_ref: str | None = None,
    *,
    replay_until: int | None = None,
    agent_id: str | None = None,
) -> dict:
    available = discover_memory_journals(runs_dir, default_memory_path)
    target = resolve_memory_path(runs_dir, default_memory_path, journal_ref)
    if not target.is_file():
        return {
            'path': str(target),
            'name': target.name,
            'exists': False,
            'available_journals': available,
            'max_record_id': 0,
            'replay_until': replay_until,
            'stats': {'events': 0, 'observers': 0, 'relationships': 0, 'recollections': 0, 'open': 0, 'resolved': 0},
            'by_agent': {},
        }

    journal = MemoryJournal(target)
    if replay_until is not None:
        journal.rebuild(replay_until=replay_until)
    snap = journal.snapshot(agent_id=agent_id)
    return {
        'path': str(target),
        'name': target.name,
        'exists': True,
        'available_journals': available,
        'replay_until': replay_until,
        **snap,
    }
