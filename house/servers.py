from dataclasses import dataclass
import http.client
import os
from pathlib import Path
import socket
import subprocess
import threading
import time
import urllib.error
from urllib.parse import urlsplit
import urllib.request

from .llm import normalize_base_url
from .runtime import REPO_ROOT, is_loopback_url, opener_for_url, read_file_tail, terminate_process_group


class ServerError(Exception):
    pass


@dataclass(frozen=True)
class ServerSpec:
    name: str
    command: tuple[str, ...]
    base_url: str
    model: str
    env: dict[str, str] | None = None
    cwd: Path | None = None
    health_timeout: float = 120.0
    stop_timeout: float = 15.0

    def health_url(self) -> str:
        parts = urlsplit(self.base_url)
        if not parts.scheme or not parts.netloc:
            raise ValueError(f'Invalid base_url: {self.base_url!r}')
        return f'{parts.scheme}://{parts.netloc}/health'


class ServerManager:
    def __init__(self, specs: dict[str, ServerSpec], log_dir: Path, emit=print,
                 poll_interval: float = 0.25):
        self._specs = dict(specs)
        self._log_dir = Path(log_dir)
        self._emit = emit
        self._poll_interval = poll_interval
        self._lock = threading.Lock()
        self._process: subprocess.Popen | None = None
        self._log_file = None
        self.active: str | None = None
        self.transitions: list[dict] = []

    def ensure(self, name: str) -> ServerSpec:
        spec = self._specs[name]
        url = spec.health_url()
        with self._lock:
            if self.active == name and self._process is not None and self._process.poll() is None:
                return spec
            self._stop_locked()
            self._log_dir.mkdir(parents=True, exist_ok=True)
            log_path = self._log_dir / f'{name}.server.log'
            log_file = log_path.open('ab')
            offset = log_file.seek(0, os.SEEK_END)
            env = {**os.environ, **spec.env} if spec.env else None
            self._emit(f'Starting model server {name} ({spec.model})')
            process = None
            try:
                try:
                    process = subprocess.Popen(
                        spec.command, cwd=spec.cwd, env=env, stdout=log_file,
                        stderr=subprocess.STDOUT, start_new_session=os.name == 'posix',
                    )
                except OSError as error:
                    raise ServerError(f'Failed to start server {name}: {error}') from error
                self._wait_healthy(spec, url, process, log_path, offset)
            except BaseException:
                try:
                    if process is not None:
                        terminate_process_group(process, spec.stop_timeout)
                finally:
                    log_file.close()
                raise
            self._process = process
            self._log_file = log_file
            self.active = name
            self.transitions.append({'action': 'start', 'name': name, 'pid': process.pid})
            self._emit(f'Model server {name} ready at {spec.base_url}')
            return spec

    def stop(self) -> None:
        with self._lock:
            self._stop_locked()

    def __enter__(self) -> 'ServerManager':
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.stop()

    def _stop_locked(self) -> None:
        process, name, log_file = self._process, self.active, self._log_file
        self._process = self.active = self._log_file = None
        if process is None:
            return
        timeout = self._specs[name].stop_timeout if name in self._specs else 15.0
        self._emit(f'Stopping model server {name} (pid {process.pid})')
        try:
            terminate_process_group(process, timeout)
        finally:
            if log_file is not None:
                log_file.close()
        self.transitions.append({'action': 'stop', 'name': name, 'pid': process.pid})

    def _wait_healthy(self, spec: ServerSpec, url: str, process: subprocess.Popen,
                      log_path: Path, offset: int) -> None:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        deadline = time.monotonic() + spec.health_timeout
        last_error = 'no response'
        while True:
            code = process.poll()
            if code is not None:
                raise ServerError(_with_log(
                    f'Server {spec.name} exited with status {code} during startup', log_path, offset
                ))
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ServerError(_with_log(
                    f'Server {spec.name} did not become healthy at {url} '
                    f'within {spec.health_timeout:g}s ({last_error})', log_path, offset
                ))
            try:
                with opener.open(url, timeout=min(2.0, remaining)) as response:
                    if response.status == 200:
                        return
                    last_error = f'HTTP {response.status}'
            except urllib.error.HTTPError as error:
                last_error = f'HTTP {error.code}'
                error.close()
            except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as error:
                last_error = str(error)
            if process.poll() is not None:
                continue
            sleep_for = min(self._poll_interval, max(0.0, deadline - time.monotonic()))
            if sleep_for > 0:
                time.sleep(sleep_for)


def _with_log(message: str, path: Path, offset: int, limit: int = 2000) -> str:
    tail = read_file_tail(path, limit, offset=offset)
    return f'{message}\n{tail}' if tail else message


def _ld_library_path(*dirs: Path) -> str:
    existing = os.environ.get('LD_LIBRARY_PATH')
    return ':'.join([str(d) for d in dirs] + ([existing] if existing else []))


def is_loopback_port_available(port: int, host: str = '127.0.0.1') -> bool:
    """Return True if a loopback TCP port has no active listener and can be bound."""
    if port <= 0 or port > 65535:
        return False
    family = socket.AF_INET6 if ':' in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.15)
        try:
            if probe.connect_ex((host, port)) == 0:
                return False
        except OSError:
            pass
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
            return True
        except OSError:
            return False


def pick_available_loopback_port(preferred: int, host: str = '127.0.0.1',
                                 *, exclude: set[int] | None = None) -> int:
    """Return *preferred* if bindable and not excluded; otherwise allocate a free ephemeral port."""
    blocked = set(exclude or ())
    if preferred not in blocked and is_loopback_port_available(preferred, host):
        return preferred
    family = socket.AF_INET6 if ':' in host else socket.AF_INET
    for _ in range(20):
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.bind((host, 0))
            port = int(sock.getsockname()[1])
        if port not in blocked:
            return port
    raise OSError(f'Unable to allocate a free loopback port on {host}')


def nanbeige_spec(root: Path, *, port: int = 8080, workers: int = 1, context_per_slot: int = 32768,
                  model_alias: str = 'Nanbeige4.2-3B', kv_quant: str | None = None,
                  reasoning_budget: int = 1024, disable_thinking: bool = False) -> ServerSpec:
    if workers < 1 or context_per_slot < 1:
        raise ValueError('workers and context_per_slot must be positive')
    root = Path(root)
    runtime = root / '.tools/llama-b12110'
    bin_dir = runtime / 'llama-b12110'
    cuda = runtime / 'cudart-llama-b12110-bin-ubuntu-cuda-12.8-x64'
    server_bin = os.environ.get('HOUSE_WORKER_BIN') or str(bin_dir / 'llama-server')
    model_path = os.environ.get('HOUSE_WORKER_MODEL') or str(root / 'models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf')
    total_context = workers * context_per_slot
    kv = kv_quant if kv_quant is not None else ('q4_0' if total_context > 65536 else None)
    command = [
        server_bin, '-m', model_path,
        '--alias', model_alias, '--host', '127.0.0.1', '--port', str(port),
        '-ngl', '99', '-c', str(total_context), '-np', str(workers), '-no-kvu', '-fa', 'on',
        *(['-ctk', kv, '-ctv', kv] if kv else []),
        *(['--reasoning-budget', str(reasoning_budget)] if reasoning_budget >= 0 and not disable_thinking else []),
        *(['--jinja', '--chat-template-kwargs', '{"enable_thinking":false}',
           '--no-reasoning-preserve'] if disable_thinking else []),
        '--fit', 'off',
    ]
    return ServerSpec(
        name='nanbeige', command=tuple(command), base_url=f'http://127.0.0.1:{port}',
        model=model_alias, env={'LD_LIBRARY_PATH': _ld_library_path(bin_dir, cuda)}, cwd=root,
    )


def inkling_spec(root: Path, *, port: int = 8082, context: int = 32768,
                 model_alias: str = 'inkling-2-mini', dspark: bool = True,
                 kv_cache: str = 'f16', reasoning_budget: int = 1536) -> ServerSpec:
    if context < 1:
        raise ValueError('context must be positive')
    root = Path(root)
    runtime = root / '.tools/llama-unsloth-b12588'
    cuda = root / '.tools/llama-b12110/cudart-llama-b12110-bin-ubuntu-cuda-12.8-x64'
    models = root / 'models/inkling'
    server_bin = os.environ.get('HOUSE_PLANNER_BIN') or str(runtime / 'llama-server')
    model_path = os.environ.get('HOUSE_PLANNER_MODEL') or str(models / 'Inkling-2-Mini-UD-Q4_K_XL.gguf')
    draft_path = os.environ.get('HOUSE_PLANNER_DSPARK') or str(models / 'dspark-Inkling-2-Mini-Q8_0.gguf')
    draft = (
        ['--model-draft', draft_path,
         '--spec-type', 'draft-dspark', '--spec-draft-n-max', '3', '--n-gpu-layers-draft', '99']
        if dspark else []
    )
    command = (
        server_bin, '-m', model_path,
        *draft, '--jinja', '-ngl', '99', '-c', str(context), '-np', '1',
        '-fa', 'on', '-ctk', kv_cache, '-ctv', kv_cache, '--fit', 'off',
        '--temp', '1.0', '--top-p', '1.0', '--top-k', '0', '--min-p', '0.0',
        *(['--reasoning-budget', str(reasoning_budget)] if reasoning_budget >= 0 else []),
        '--host', '127.0.0.1', '--port', str(port), '--alias', model_alias,
    )
    return ServerSpec(
        name='inkling', command=command, base_url=f'http://127.0.0.1:{port}',
        model=model_alias, env={'LD_LIBRARY_PATH': _ld_library_path(runtime, cuda)}, cwd=root,
    )


def probe_health(url: str, timeout: float = 0.5) -> dict:
    """Probe an OpenAI-compatible server's /health endpoint and detect loopback port use."""
    try:
        normalized = normalize_base_url(url)
    except ValueError as error:
        return {'url': url, 'healthy': False, 'port_in_use': False, 'error': str(error)}
    parts = urlsplit(normalized)
    health_url = f'{parts.scheme}://{parts.netloc}/health'
    port = parts.port or (443 if parts.scheme == 'https' else 80)
    host = parts.hostname or ''
    opener = opener_for_url(normalized) or urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(health_url, timeout=timeout) as resp:
            return {
                'url': normalized,
                'health_url': health_url,
                'healthy': resp.status == 200,
                'port_in_use': True,
                'status': resp.status,
            }
    except urllib.error.HTTPError as error:
        code = error.code
        error.close()
        return {'url': normalized, 'health_url': health_url, 'healthy': False, 'port_in_use': True, 'status': code}
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as error:
        port_in_use = False
        if is_loopback_url(normalized):
            bind_host = '127.0.0.1' if host == 'localhost' else host
            port_in_use = not is_loopback_port_available(port, bind_host)
        return {
            'url': normalized,
            'health_url': health_url,
            'healthy': False,
            'port_in_use': port_in_use,
            'error': str(error),
        }


def local_server_readiness(repo_root: Path = REPO_ROOT) -> dict[str, bool]:
    """Check whether local worker/planner binaries and GGUF weights exist for --manage-servers."""
    worker_spec = nanbeige_spec(repo_root)
    planner_spec = inkling_spec(repo_root, dspark=True)
    worker_bin = Path(worker_spec.command[0])
    worker_model = Path(worker_spec.command[2])
    planner_bin = Path(planner_spec.command[0])
    planner_model = Path(planner_spec.command[2])
    dspark_idx = planner_spec.command.index('--model-draft')
    dspark_model = Path(planner_spec.command[dspark_idx + 1])
    worker_ready = worker_bin.is_file() and worker_model.is_file()
    planner_ready = planner_bin.is_file() and planner_model.is_file()
    dspark_ready = dspark_model.is_file()
    return {
        'worker_ready': worker_ready,
        'planner_ready': planner_ready,
        'dspark_ready': dspark_ready,
        'can_manage_servers': worker_ready and planner_ready,
    }
