import json
import os
from pathlib import Path
import signal
import subprocess
import threading
import time
from typing import Any
from urllib.parse import urlsplit
import urllib.request

REPO_ROOT = Path(__file__).resolve().parents[1]

_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_LOOPBACK_HOSTS = frozenset({'127.0.0.1', 'localhost', '::1'})


def is_strict_int(value: Any) -> bool:
    """Return True for integers, excluding booleans."""
    return isinstance(value, int) and not isinstance(value, bool)


def require_nonempty_str(value: Any, name: str) -> str:
    """Validate and return a trimmed non-empty string."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'{name} must be a non-empty string')
    return value.strip()


def truncate_text(text: str, max_chars: int, suffix: str = '...') -> str:
    """Truncate *text* to at most *max_chars* characters."""
    if max_chars <= 0:
        return ''
    if len(text) <= max_chars:
        return text
    if max_chars <= len(suffix):
        return text[:max_chars]
    return text[:max_chars - len(suffix)] + suffix


def is_loopback_url(url: str) -> bool:
    """Return True if *url* targets a loopback address."""
    return urlsplit(url).hostname in _LOOPBACK_HOSTS


def opener_for_url(url: str):
    """Return an opener that bypasses HTTP proxies for loopback addresses."""
    if is_loopback_url(url):
        return _NO_PROXY_OPENER
    return None


def read_file_tail(path: Path, max_bytes: int = 2000, *, offset: int = 0) -> str:
    """Read up to the last *max_bytes* bytes from *path* (starting no earlier than *offset*)."""
    try:
        with Path(path).open('rb') as handle:
            size = handle.seek(0, os.SEEK_END)
            handle.seek(max(offset, size - max_bytes))
            return handle.read().decode('utf-8', errors='replace').strip()
    except OSError:
        return ''


def _send_process_signal(process: subprocess.Popen, sig: int) -> None:
    if os.name == 'posix':
        try:
            os.killpg(process.pid, sig)
            return
        except ProcessLookupError:
            return
        except PermissionError:
            pass
    if sig == signal.SIGTERM:
        process.terminate()
    else:
        process.kill()


def terminate_process_group(process: subprocess.Popen, timeout: float = 2.0) -> None:
    """Gracefully SIGTERM a process group, escalating to SIGKILL on timeout."""
    if process.poll() is None:
        _send_process_signal(process, signal.SIGTERM)
        try:
            process.wait(timeout=timeout)
            return
        except subprocess.TimeoutExpired:
            _send_process_signal(process, signal.SIGKILL)
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def terminate_process_groups(processes: list[subprocess.Popen], timeout: float = 2.0) -> None:
    """Terminate multiple process groups in parallel using a shared SIGTERM grace window."""
    active = [proc for proc in processes if proc.poll() is None]
    if not active:
        return
    for proc in active:
        _send_process_signal(proc, signal.SIGTERM)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and any(proc.poll() is None for proc in active):
        time.sleep(0.05)
    for proc in active:
        if proc.poll() is None:
            _send_process_signal(proc, signal.SIGKILL)
    for proc in active:
        if proc.poll() is None:
            proc.wait()


def read_ndjson(path: Path, *, tolerant: bool = True) -> list[dict]:
    """Read JSON object lines from an NDJSON file."""
    target = Path(path)
    if not target.is_file():
        return []
    items: list[dict] = []
    try:
        text = target.read_text(encoding='utf-8', errors='replace')
    except OSError:
        if tolerant:
            return []
        raise
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except ValueError:
            if tolerant:
                continue
            raise
        if isinstance(obj, dict):
            items.append(obj)
    return items


class NDJSONLog:
    """Thread-safe append-only NDJSON file writer."""

    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path is not None else None
        self._lock = threading.Lock()
        self._seq = 0

    @property
    def lock(self) -> threading.Lock:
        return self._lock

    def next_seq_locked(self) -> int:
        self._seq += 1
        return self._seq

    def set_seq(self, seq: int) -> None:
        with self._lock:
            self._seq = seq

    def append(self, record: dict) -> None:
        if self.path is None:
            return
        with self._lock:
            self.append_locked(record)

    def append_locked(self, record: dict) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + '\n')
            handle.flush()
