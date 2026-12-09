import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from ..runtime import read_file_tail, read_ndjson


def safe_subpath(root: Path, rel: str) -> Path:
    if not isinstance(rel, str) or not rel or '\0' in rel or '\\' in rel:
        raise ValueError('Invalid relative path')
    if rel.startswith('/'):
        raise ValueError('Absolute paths are not allowed')
    rel_path = Path(rel)
    if rel_path.is_absolute() or any(part in ('', '.', '..') for part in rel_path.parts):
        raise ValueError('Path traversal is not allowed')
    root_resolved = root.resolve()
    candidate = (root_resolved / rel_path).resolve()
    if not candidate.is_relative_to(root_resolved):
        raise ValueError('Path escapes allowed root')
    return candidate


def read_json_file(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def write_json_file(path: Path, payload: dict) -> None:
    tmp_path: str | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        text = json.dumps(payload, indent=2) + '\n'
        with NamedTemporaryFile(
            'w',
            dir=path.parent,
            prefix=f'.{path.name}.',
            suffix='.tmp',
            encoding='utf-8',
            delete=False,
        ) as handle:
            tmp_path = handle.name
            handle.write(text)
        os.replace(tmp_path, path)
        tmp_path = None
    except OSError:
        pass
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def tail_text_lines(path: Path, offset: int) -> tuple[list[str], int]:
    if not path.is_file():
        return [], offset
    try:
        size = path.stat().st_size
        if size <= offset:
            return [], offset
        with path.open('rb') as handle:
            handle.seek(offset)
            chunk = handle.read(size - offset)
    except OSError:
        return [], offset
    last_nl = chunk.rfind(b'\n')
    if last_nl < 0:
        return [], offset
    complete = chunk[:last_nl + 1]
    new_offset = offset + last_nl + 1
    return complete.decode('utf-8', errors='replace').splitlines(), new_offset


def tail_ndjson(path: Path, offset: int) -> tuple[list[dict], int]:
    lines, new_offset = tail_text_lines(path, offset)
    if not lines:
        return [], new_offset
    items: list[dict] = []
    for raw in lines:
        stripped = raw.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except ValueError:
            continue
        if isinstance(obj, dict):
            items.append(obj)
    return items, new_offset


__all__ = [
    'read_file_tail',
    'read_json_file',
    'read_ndjson',
    'safe_subpath',
    'tail_ndjson',
    'tail_text_lines',
    'write_json_file',
]
