from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from urllib.parse import parse_qs, unquote, urlsplit

from ..cli_common import DEFAULT_PLANNER_URL, DEFAULT_WORKER_URL
from ..memory import DEFAULT_MEMORY_PATH
from ..roster import DEFAULT_ROSTER, Roster, load_roster, save_roster, validate_roster_data
from ..runtime import REPO_ROOT, is_loopback_url
from .manager import ConflictError, RunManager
from .runs import RunStore
from .sse import stream_run_sse
from .static import serve_static
from .system import read_system_metrics

DEFAULT_RUNS_DIR = REPO_ROOT / 'runs'
DEFAULT_PROJECTS_DIR = REPO_ROOT / 'briefs'
DEFAULT_STATIC_DIR = REPO_ROOT / 'web' / 'dist'
FALLBACK_ASSETS_DIR = REPO_ROOT / 'web' / 'assets'

_MAX_BODY_BYTES = 1024 * 1024
_LOOPBACK_HOSTS = frozenset({'127.0.0.1', 'localhost', '::1'})


def _parse_host_header(raw_host: str) -> str | None:
    try:
        parsed = urlsplit(f'http://{raw_host.strip()}')
    except ValueError:
        return None
    if (not parsed.hostname or parsed.path or parsed.query or parsed.fragment
            or parsed.username is not None or parsed.password is not None):
        return None
    return parsed.hostname.lower()


def _is_allowed_host(raw_host: str | None, bound_host: str) -> bool:
    if raw_host is None:
        return True
    hostname = _parse_host_header(raw_host)
    if hostname is None:
        return False
    if bound_host in _LOOPBACK_HOSTS:
        return hostname in _LOOPBACK_HOSTS
    if bound_host in ('0.0.0.0', '::', ''):
        return True
    return hostname in _LOOPBACK_HOSTS or hostname == bound_host


def _is_allowed_origin(origin: str, bound_host: str, req_host: str | None) -> bool:
    try:
        parsed = urlsplit(origin.strip())
    except ValueError:
        return False
    if (parsed.scheme not in ('http', 'https') or not parsed.hostname
            or parsed.path not in ('', '/') or parsed.query or parsed.fragment
            or parsed.username is not None or parsed.password is not None):
        return False
    if bound_host in _LOOPBACK_HOSTS:
        return is_loopback_url(origin.strip())
    hostname = parsed.hostname.lower()
    if hostname in _LOOPBACK_HOSTS or hostname == bound_host:
        return True
    return req_host is not None and hostname == _parse_host_header(req_host)

_RUN_ROUTE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r'^([^/]+)/stop$'), 'stop'),
    (re.compile(r'^([^/]+)/stream$'), 'stream'),
    (re.compile(r'^([^/]+)/llm-calls$'), 'llm-calls'),
    (re.compile(r'^([^/]+)/llm-calls/([^/]+)$'), 'llm-call-detail'),
    (re.compile(r'^([^/]+)/worker-logs$'), 'worker-logs'),
    (re.compile(r'^([^/]+)/worker-logs/([^/]+)$'), 'worker-log-detail'),
    (re.compile(r'^([^/]+)/agent-trace/([^/]+)$'), 'agent-trace'),
    (re.compile(r'^([^/]+)/candidate/file$'), 'candidate-file'),
    (re.compile(r'^([^/]+)/console$'), 'console'),
    (re.compile(r'^([^/]+)$'), 'detail'),
)


def parse_run_route(path: str) -> tuple[str, str, str | None] | None:
    if not path.startswith('/api/runs/'):
        return None
    rest = path.removeprefix('/api/runs/')
    if not rest:
        return None
    for pattern, action in _RUN_ROUTE_PATTERNS:
        if m := pattern.fullmatch(rest):
            run_id = unquote(m.group(1))
            arg = unquote(m.group(2)) if m.lastindex and m.lastindex >= 2 else None
            return run_id, action, arg
    return None


def make_handler_class(
    store: RunStore,
    manager: RunManager,
    static_dir: Path,
    fallback_assets_dir: Path,
):
    static_root = Path(static_dir).resolve()
    assets_root = Path(fallback_assets_dir).resolve()

    class StudioRequestHandler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, _format, *args):
            pass

        def _send_json(self, status: int, payload: object) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                return

        def _send_error_json(self, status: int, message: str) -> None:
            self._send_json(status, {'error': message})

        def _drain_request_body(self) -> None:
            raw_len = self.headers.get('Content-Length')
            if not raw_len:
                return
            try:
                length = int(raw_len)
            except ValueError:
                self.close_connection = True
                return
            if not 0 <= length <= _MAX_BODY_BYTES:
                self.close_connection = True
                return
            if length > 0:
                self.rfile.read(length)

        def _read_json_body(self) -> dict:
            try:
                length = int(self.headers.get('Content-Length', '0'))
            except ValueError as error:
                self.close_connection = True
                raise ValueError('Invalid Content-Length') from error
            if not 0 <= length <= _MAX_BODY_BYTES:
                self.close_connection = True
                raise ValueError('Request body size out of range')
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode('utf-8'))
            except (UnicodeDecodeError, ValueError) as error:
                raise ValueError(f'Malformed JSON body: {error}') from error
            if not isinstance(data, dict):
                raise ValueError('Request body must be a JSON object')
            return data

        def _dispatch_api(self, fn) -> None:
            try:
                fn()
            except ConflictError as error:
                self._send_error_json(HTTPStatus.CONFLICT, str(error))
            except FileNotFoundError as error:
                self._send_error_json(HTTPStatus.NOT_FOUND, str(error))
            except ValueError as error:
                self._send_error_json(HTTPStatus.BAD_REQUEST, str(error))
            except (RuntimeError, OSError) as error:
                self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(error))

        def _check_host_header(self, *, drain: bool = False) -> bool:
            bound_host = str(self.server.server_address[0]).lower()
            if not _is_allowed_host(self.headers.get('Host'), bound_host):
                if drain:
                    self._drain_request_body()
                self._send_error_json(HTTPStatus.FORBIDDEN, 'Forbidden Host header')
                return False
            return True

        def _check_mutation_request(self) -> bool:
            if not self._check_host_header(drain=True):
                return False
            sec_fetch_site = (self.headers.get('Sec-Fetch-Site') or '').strip().lower()
            if sec_fetch_site == 'cross-site':
                self._drain_request_body()
                self._send_error_json(HTTPStatus.FORBIDDEN, 'Cross-site requests are not allowed')
                return False
            origin = self.headers.get('Origin')
            bound_host = str(self.server.server_address[0]).lower()
            if origin is not None and not _is_allowed_origin(origin, bound_host, self.headers.get('Host')):
                self._drain_request_body()
                self._send_error_json(HTTPStatus.FORBIDDEN, 'Cross-origin requests are not allowed')
                return False
            content_type = (self.headers.get('Content-Type') or '').split(';', 1)[0].strip().lower()
            if content_type != 'application/json':
                self._drain_request_body()
                self._send_error_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, 'Content-Type must be application/json')
                return False
            return True

        def do_GET(self) -> None:
            if not self._check_host_header():
                return
            parsed = urlsplit(self.path)
            path = parsed.path
            query = parse_qs(parsed.query, keep_blank_values=False)

            if not path.startswith('/api/'):
                serve_static(self, static_root, assets_root, path)
                return

            def handle() -> None:
                if path == '/api/health':
                    self._send_json(HTTPStatus.OK, {
                        'ok': True,
                        'active_run_id': manager.active_run_id(),
                        'runs_count': len(store.discover_run_ids()),
                    })
                    return

                if path == '/api/roster':
                    roster = load_roster(store.roster_path)
                    self._send_json(HTTPStatus.OK, {
                        'path': str(store.roster_path),
                        'profiles': roster.to_dict(),
                    })
                    return

                if path == '/api/projects':
                    self._send_json(HTTPStatus.OK, {'projects': manager.list_projects()})
                    return

                if path == '/api/servers/status':
                    pi_url = query.get('pi_url', [DEFAULT_WORKER_URL])[0]
                    planner_url = query.get('planner_url', [DEFAULT_PLANNER_URL])[0]
                    self._send_json(HTTPStatus.OK, manager.check_servers(pi_url, planner_url))
                    return

                if path == '/api/system':
                    self._send_json(HTTPStatus.OK, read_system_metrics())
                    return

                if path == '/api/memory':
                    journal_ref = query.get('journal', [None])[0]
                    agent_id = query.get('agent_id', [None])[0]
                    replay_until = None
                    if 'replay_until' in query and query['replay_until'][0]:
                        replay_until = int(query['replay_until'][0])
                    self._send_json(HTTPStatus.OK, store.get_memory(
                        journal_ref, replay_until=replay_until, agent_id=agent_id,
                    ))
                    return

                if path == '/api/runs':
                    self._send_json(HTTPStatus.OK, {
                        'runs': store.list_runs(),
                        'active_run_id': manager.active_run_id(),
                    })
                    return

                route = parse_run_route(path)
                if route is None:
                    self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
                    return

                run_id, action, arg = route
                if action == 'stream':
                    stream_run_sse(self, store, manager, run_id, query)
                    return
                if action == 'detail':
                    self._send_json(HTTPStatus.OK, store.get_run_detail(run_id))
                    return
                if action == 'llm-calls':
                    since_seq = int(query['since_seq'][0]) if 'since_seq' in query and query['since_seq'][0] else 0
                    include_prompts = query.get('include_prompts', ['0'])[0] in ('1', 'true', 'yes')
                    calls = store.get_llm_calls(
                        run_id,
                        agent_id=query.get('agent_id', [None])[0],
                        phase=query.get('phase', [None])[0],
                        task_id=query.get('task_id', [None])[0],
                        since_seq=since_seq,
                        include_prompts=include_prompts,
                    )
                    self._send_json(HTTPStatus.OK, {'calls': calls})
                    return
                if action == 'llm-call-detail':
                    if arg is None or not arg.isdigit():
                        raise ValueError('Invalid LLM call seq')
                    self._send_json(HTTPStatus.OK, store.get_llm_call_detail(run_id, int(arg)))
                    return
                if action == 'worker-logs':
                    self._send_json(HTTPStatus.OK, {'attempts': store.get_worker_logs(run_id)})
                    return
                if action == 'worker-log-detail':
                    if not arg:
                        raise ValueError('Missing attempt_id')
                    self._send_json(HTTPStatus.OK, store.get_worker_log_detail(run_id, arg))
                    return
                if action == 'agent-trace':
                    if not arg:
                        raise ValueError('Missing agent_id')
                    self._send_json(HTTPStatus.OK, store.get_agent_trace(run_id, arg))
                    return
                if action == 'candidate-file':
                    rel_path = query.get('path', [''])[0]
                    if not rel_path:
                        raise ValueError('Missing path query parameter')
                    self._send_json(HTTPStatus.OK, store.read_candidate_file(run_id, rel_path))
                    return
                if action == 'console':
                    self._send_json(HTTPStatus.OK, {'lines': store.get_console_lines(run_id)})
                    return
                self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')

            self._dispatch_api(handle)

        def do_PUT(self) -> None:
            if not self._check_mutation_request():
                return
            path = urlsplit(self.path).path
            if path != '/api/roster':
                self._drain_request_body()
                self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
                return

            def handle() -> None:
                body = self._read_json_body()
                roster: Roster = validate_roster_data(body)
                saved_path = save_roster(roster, store.roster_path)
                self._send_json(HTTPStatus.OK, {'path': str(saved_path), 'profiles': roster.to_dict()})

            self._dispatch_api(handle)

        def do_POST(self) -> None:
            if not self._check_mutation_request():
                return
            path = urlsplit(self.path).path
            if path == '/api/runs':
                self._dispatch_api(lambda: self._send_json(HTTPStatus.CREATED, manager.start_run(self._read_json_body())))
                return

            route = parse_run_route(path)
            if route is not None and route[1] == 'stop':
                self._drain_request_body()
                self._dispatch_api(lambda: self._send_json(HTTPStatus.OK, manager.stop_run(route[0])))
                return

            self._drain_request_body()
            self._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')

    return StudioRequestHandler


class StudioWebServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_server(
    *,
    host: str = '127.0.0.1',
    port: int = 8765,
    runs_dir: Path = DEFAULT_RUNS_DIR,
    roster_path: Path = DEFAULT_ROSTER,
    memory_path: Path = DEFAULT_MEMORY_PATH,
    projects_dir: Path = DEFAULT_PROJECTS_DIR,
    static_dir: Path = DEFAULT_STATIC_DIR,
    repo_root: Path = REPO_ROOT,
) -> StudioWebServer:
    resolved_root = Path(repo_root).resolve()
    resolved_runs = Path(runs_dir).resolve()
    resolved_roster = Path(roster_path).resolve()
    resolved_memory = Path(memory_path) if Path(memory_path).is_absolute() else (resolved_root / memory_path).resolve()
    resolved_projects = Path(projects_dir).resolve()
    resolved_static = Path(static_dir).resolve()
    fallback_assets = resolved_root / 'web' / 'assets'

    manager = RunManager(
        repo_root=resolved_root,
        runs_dir=resolved_runs,
        projects_dir=resolved_projects,
        roster_path=resolved_roster,
        default_memory_path=resolved_memory,
    )
    store = RunStore(
        runs_dir=resolved_runs,
        roster_path=resolved_roster,
        default_memory_path=resolved_memory,
        run_manager=manager,
    )
    handler = make_handler_class(store, manager, resolved_static, fallback_assets)
    server = StudioWebServer((host, port), handler)
    server.store = store
    server.manager = manager
    return server
