from contextlib import contextmanager, redirect_stderr
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import threading
import unittest
from unittest.mock import patch

from house.__main__ import main as cli_main
from house.live import LiveBackend, LiveConfig, _parse_plan
from house.llm import Endpoint
from house.orchestrator import Finding, Task, run_project
from house.servers import ServerManager, ServerSpec
from house.workspace import GitConflict, Workspace

ROOT = Path(__file__).resolve().parents[1]


def _chat_reply(obj: dict, usage: dict | None = None) -> dict:
    payload = {
        'choices': [{
            'finish_reason': 'stop',
            'message': {'role': 'assistant', 'content': json.dumps(obj)},
        }],
    }
    if usage is not None:
        payload['usage'] = usage
    return payload


def _text_reply(text: str, usage: dict | None = None) -> dict:
    payload = {
        'choices': [{
            'finish_reason': 'stop',
            'message': {'role': 'assistant', 'content': text},
        }],
    }
    if usage is not None:
        payload['usage'] = usage
    return payload


@contextmanager
def mock_llm_server(handler_fn):
    captured = []
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length).decode('utf-8'))
            schema_name = body.get('response_format', {}).get('json_schema', {}).get('name')
            with lock:
                index = len(captured)
                req = {'index': index, 'path': self.path, 'schema': schema_name, 'body': body}
                captured.append(req)
                status, payload = handler_fn(req)
            raw = json.dumps(payload).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, _format, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}', captured
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _write_fake_node(directory: Path, body: str) -> Path:
    node = directory / 'node'
    node.write_text(f'#!{sys.executable}\n{body}', encoding='utf-8')
    node.chmod(0o755)
    return node


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


FAKE_NODE_E2E = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys

    req = json.load(sys.stdin)
    with Path(os.environ['LIVE_TEST_WORKER_LOG']).open('a', encoding='utf-8') as log:
        log.write(json.dumps(req) + '\\n')

    cwd = Path.cwd()
    task_id = req['task_id']
    feedback = '\\n'.join(req['feedback'])
    if task_id == 'calc':
        if 'calc.py' in feedback:
            code = 'def add(a, b):\\n    return a + b\\n'
        else:
            code = 'def add(a, b):\\n    return a + b + 1\\n'
        (cwd / 'calc.py').write_text(code, encoding='utf-8')
    elif task_id == 'formatter':
        prefix = 'Sum: ' if 'use Sum prefix' in feedback else 'Result: '
        code = (
            'from calc import add\\n\\n'
            f'def format_sum(a, b):\\n    return f"{prefix}{{add(a, b)}}"\\n'
        )
        (cwd / 'formatter.py').write_text(code, encoding='utf-8')

    session_file = req.get('session_file')
    if not session_file and req.get('session_dir'):
        session_path = Path(req['session_dir']) / f'{task_id}.jsonl'
        session_path.write_text('{}\\n', encoding='utf-8')
        session_file = str(session_path)
    print(json.dumps({
        'type': 'result', 'success': True, 'turns': 2,
        'session_file': session_file, 'loop_redirects': 0, 'handoff': None,
    }), flush=True)
''')

CHECK_SCRIPT_E2E = dedent('''\
    from pathlib import Path
    import sys

    sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
    import calc
    import formatter

    got = calc.add(2, 3)
    if got != 5:
        print(f'FAIL in calc.py: expected add(2, 3) == 5, got {got}', file=sys.stderr)
        sys.exit(1)
    text = formatter.format_sum(2, 3)
    if '5' not in text:
        print(f'FAIL in formatter.py: missing 5 in {text!r}', file=sys.stderr)
        sys.exit(1)
    print('ALL CHECKS PASSED')
''')

FAKE_NODE_CONFLICT = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys

    req = json.load(sys.stdin)
    cwd = Path.cwd()
    task_id = req['task_id']
    if req['feedback']:
        (cwd / 'right_only.py').write_text('B = 2\\n', encoding='utf-8')
    elif task_id == 'left':
        (cwd / 'shared.py').write_text('A = 1\\n', encoding='utf-8')
    elif task_id == 'right':
        (cwd / 'shared.py').write_text('B = 2\\n', encoding='utf-8')
    print(json.dumps({
        'type': 'result', 'success': True, 'turns': 1,
        'session_file': None, 'loop_redirects': 0, 'handoff': None,
    }), flush=True)
''')

FAKE_NODE_HANDOFF = dedent('''\
    import json
    from pathlib import Path
    import sys

    req = json.load(sys.stdin)
    cwd = Path.cwd()
    if req['feedback']:
        (cwd / 'app.py').write_text('VALUE = 42\\n', encoding='utf-8')
    else:
        (cwd / 'app.py').write_text('VALUE = 0\\n', encoding='utf-8')
    print(json.dumps({
        'type': 'result', 'success': True, 'turns': 1,
        'session_file': None, 'loop_redirects': 0, 'handoff': None,
    }), flush=True)
''')

MANAGED_MODEL_SERVER = dedent('''\
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import json
    import os
    import signal
    import sys

    role, port = sys.argv[1], int(sys.argv[2])

    def handle_term(_sig, _frame):
        os._exit(0)

    signal.signal(signal.SIGTERM, handle_term)

    class ReusableServer(ThreadingHTTPServer):
        allow_reuse_address = True

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == '/health':
                body = b'{"status":"ok"}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)

        def do_POST(self):
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length).decode('utf-8'))
            schema = body.get('response_format', {}).get('json_schema', {}).get('name')
            if role == 'planner' and schema == 'project_plan':
                reply = {
                    'tasks': [{
                        'id': 'app', 'description': 'Write VALUE = 42 in app.py',
                        'depends_on': [], 'context_k': 32,
                    }],
                    'acceptance_criteria': ['VALUE is 42'],
                }
            elif role == 'planner' and schema == 'final_review':
                reply = {'accepted': True, 'findings': []}
            elif role == 'worker' and schema == 'peer_review':
                reply = {'approved': True, 'comments': ['ok']}
            else:
                self.send_error(500)
                return
            payload = {
                'choices': [{
                    'finish_reason': 'stop',
                    'message': {'role': 'assistant', 'content': json.dumps(reply)},
                }],
            }
            raw = json.dumps(payload).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, _format, *args):
            pass

    server = ReusableServer(('127.0.0.1', port), Handler)
    server.serve_forever()
''')


FAKE_NODE_OFFICE = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys
    from urllib.request import Request, urlopen

    req = json.load(sys.stdin)
    with Path(os.environ['LIVE_TEST_WORKER_LOG']).open('a', encoding='utf-8') as log:
        log.write(json.dumps(req) + '\\n')

    cwd = Path.cwd()
    task_id = req['task_id']
    if task_id == 'core':
        prefix = 'hi '
        if req.get('office_url'):
            payload = json.dumps({
                'author': req['agent_id'],
                'to': 'marek-marucha',
                'kind': 'question',
                'text': 'Should greet return uppercase?',
                'task_id': task_id,
            }).encode('utf-8')
            post = Request(
                f"{req['office_url']}/messages",
                data=payload,
                headers={'Content-Type': 'application/json'},
                method='POST',
            )
            with urlopen(post, timeout=5) as resp:
                data = json.loads(resp.read().decode('utf-8'))
            if data.get('reply') and 'HI' in data['reply']['text']:
                prefix = 'HI '
        (cwd / 'core.py').write_text(f'def greet(name):\\n    return f"{prefix}{{name}}"\\n', encoding='utf-8')
    elif task_id == 'cli':
        (cwd / 'cli.py').write_text(
            'from core import greet\\n\\ndef run(name):\\n    return greet(name)\\n',
            encoding='utf-8',
        )

    print(json.dumps({
        'type': 'result', 'success': True, 'turns': 1,
        'session_file': None, 'loop_redirects': 0, 'handoff': None,
        'usage': {'prompt_tokens': 30, 'completion_tokens': 10, 'total_tokens': 40},
    }), flush=True)
''')


class LivePipelineTests(unittest.TestCase):
    def test_e2e_cli_greenfield_retry_peer_review_and_final_review(self):
        plan_calls = []
        review_calls = []

        def planner_handler(req):
            if req['schema'] == 'project_plan':
                plan_calls.append(req['body']['messages'])
                if len(plan_calls) == 1:
                    return 200, _chat_reply({
                        'tasks': [{
                            'id': 'calc', 'description': 'Implement add(a, b) in calc.py',
                            'depends_on': ['nonexistent'], 'context_k': 32,
                        }],
                        'acceptance_criteria': ['add works'],
                    })
                return 200, _chat_reply({
                    'tasks': [
                        {
                            'id': 'calc', 'description': 'Implement add(a, b) in calc.py',
                            'depends_on': [], 'context_k': 32,
                        },
                        {
                            'id': 'formatter', 'description': 'Implement format_sum(a, b) in formatter.py',
                            'depends_on': ['calc'], 'context_k': 32,
                        },
                    ],
                    'acceptance_criteria': ['add returns sum', 'format_sum uses Sum: prefix'],
                })
            if req['schema'] == 'final_review':
                review_calls.append(req['body']['messages'])
                if len(review_calls) == 1:
                    return 200, _chat_reply({
                        'accepted': False,
                        'findings': [{'task_id': 'formatter', 'message': 'Please use Sum prefix'}],
                    })
                return 200, _chat_reply({'accepted': True, 'findings': []})
            return 400, {'error': f"unexpected schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'peer_review':
                prompt = req['body']['messages'][-1]['content']
                if 'Task calc:' in prompt and 'a + b + 1' in prompt:
                    return 200, _chat_reply({'approved': False, 'comments': ['Off-by-one in add()']})
                return 200, _chat_reply({'approved': True, 'comments': ['Looks clean']})
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(worker_handler) as (worker_url, worker_reqs):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_E2E)
            brief_file = root / 'brief.md'
            brief_file.write_text('Build calc.py and formatter.py for summing two numbers.\n', encoding='utf-8')
            check_script = root / 'check.py'
            check_script.write_text(CHECK_SCRIPT_E2E, encoding='utf-8')
            worker_log = root / 'worker_calls.ndjson'
            output = root / 'run'

            proc = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', str(brief_file),
                    '--check', f'{sys.executable} {check_script} {{candidate}}',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--workers', '2', '--rounds', '4', '--out', str(output),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
                env={
                    **os.environ,
                    'PATH': str(root) + os.pathsep + os.environ['PATH'],
                    'LIVE_TEST_WORKER_LOG': str(worker_log),
                },
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

            # Plan validation failed once on unknown dependency, then retried with error feedback
            self.assertEqual(len(plan_calls), 2)
            self.assertIn('(empty repository)', plan_calls[0][-1]['content'])
            self.assertIn("unknown task 'nonexistent'", plan_calls[1][-1]['content'])

            # Final reviewer saw test evidence + peer comments on first review, then approved on second
            self.assertEqual(len(review_calls), 2)
            first_review_prompt = review_calls[0][-1]['content']
            self.assertIn('ALL CHECKS PASSED', first_review_prompt)
            self.assertIn('Looks clean', first_review_prompt)
            self.assertIn('add returns sum', first_review_prompt)
            self.assertIn('Sum: ', review_calls[1][-1]['content'])

            # Peer review ran across rounds (round 1: calc+formatter, round 2: calc+formatter, round 3: formatter)
            self.assertEqual(len(worker_reqs), 5)

            worker_calls = [json.loads(line) for line in worker_log.read_text(encoding='utf-8').splitlines()]
            self.assertEqual([c['task_id'] for c in worker_calls],
                             ['calc', 'formatter', 'calc', 'formatter', 'formatter'])
            # Session resumption across rework rounds
            self.assertNotIn('session_file', worker_calls[0])
            self.assertNotIn('session_file', worker_calls[1])
            self.assertIn('calc.py', worker_calls[2]['feedback'][0])
            self.assertTrue(worker_calls[2]['session_file'].endswith('calc.jsonl'))
            self.assertTrue(worker_calls[3]['session_file'].endswith('formatter.jsonl'))
            self.assertIn('Please use Sum prefix', worker_calls[4]['feedback'][0])
            self.assertEqual(worker_calls[4]['session_file'], worker_calls[3]['session_file'])

            report = json.loads((output / 'report.json').read_text(encoding='utf-8'))
            self.assertTrue(report['success'])
            self.assertEqual((report['status'], report['rounds']), ('accepted', 3))
            self.assertEqual(report['backend'], 'live')
            self.assertEqual([t['id'] for t in report['tasks']], ['calc', 'formatter'])
            self.assertEqual(report['acceptance_criteria'], ['add returns sum', 'format_sum uses Sum: prefix'])
            self.assertTrue(report['peer_comments']['calc']['approved'])
            self.assertTrue(report['peer_comments']['formatter']['approved'])
            self.assertEqual(report['last_check']['returncode'], 0)
            self.assertEqual(report['conflicts_resolved'], [])
            self.assertEqual([entry['accepted'] for entry in report['review_history']], [False, True])
            self.assertEqual(len(report['attempts']), 5)
            self.assertEqual(report['planner']['model'], 'mock-inkling')
            self.assertEqual(report['worker']['model'], 'mock-nanbeige')

            candidate = Path(report['candidate'])
            self.assertIn('return a + b\n', (candidate / 'calc.py').read_text(encoding='utf-8'))
            self.assertIn('Sum: ', (candidate / 'formatter.py').read_text(encoding='utf-8'))

    def test_merge_conflict_resolution_and_lazy_handoff(self):
        phases = []

        def planner_handler(req):
            if req['schema'] == 'project_plan':
                return 200, _chat_reply({
                    'tasks': [
                        {'id': 'left', 'description': 'Write A in shared.py', 'depends_on': [], 'context_k': 32},
                        {'id': 'right', 'description': 'Write B in shared.py', 'depends_on': [], 'context_k': 32},
                    ],
                    'acceptance_criteria': ['shared.py defines both A and B'],
                })
            if req['schema'] == 'conflict_resolution':
                prompt = req['body']['messages'][-1]['content']
                self.assertIn('<<<<<<<', prompt)
                return 200, _chat_reply({
                    'resolved': True,
                    'files': [{'path': 'shared.py', 'content': 'A = 1\nB = 2\n'}],
                    'reason': 'Combined constants A and B.',
                })
            if req['schema'] == 'final_review':
                return 200, _chat_reply({'accepted': True, 'findings': []})
            return 400, {'error': 'unexpected'}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(lambda _req: (200, _chat_reply({'approved': True, 'comments': []}))) as (worker_url, _):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_CONFLICT)
            seed = root / 'seed'
            seed.mkdir()
            (seed / 'shared.py').write_text('BASE = 0\n', encoding='utf-8')
            workspace = Workspace(seed, root / 'run')

            config = LiveConfig(
                planner=Endpoint(planner_url, 'planner', timeout=10.0),
                worker=Endpoint(worker_url, 'worker', timeout=10.0),
                check_command=f'{sys.executable} -c "import shared; assert (shared.A, shared.B) == (1, 2)"',
                max_workers=2,
            )

            class TrackingLiveBackend(LiveBackend):
                def before_phase(self, phase: str) -> None:
                    phases.append(phase)
                    super().before_phase(phase)

            backend = TrackingLiveBackend(config, workspace, emit=lambda _: None)
            with patch.dict(os.environ, {'PATH': str(root) + os.pathsep + os.environ['PATH']}):
                result = run_project('Define A and B in shared.py', backend, workspace,
                                     max_rounds=2, max_workers=2, emit=lambda _: None)

            self.assertTrue(result.success)
            self.assertEqual(result.rounds, 1)
            self.assertEqual(phases, ['plan', 'work', 'peer_review', 'conflict', 'review'])
            merged = (result.candidate / 'shared.py').read_text(encoding='utf-8')
            self.assertEqual(merged, 'A = 1\nB = 2\n')
            self.assertNotIn('<<<<<<<', merged)
            self.assertEqual(len(backend.conflicts_resolved), 1)
            self.assertEqual(backend.conflicts_resolved[0]['paths'], ['shared.py'])

    def test_conflict_resolver_rejects_unsafe_paths_and_falls_back_to_rework(self):
        bad_payloads = [
            {'resolved': True, 'files': [{'path': '../escape.py', 'content': 'pwned\n'}], 'reason': 'escape'},
            {'resolved': True, 'files': [
                {'path': 'shared.py', 'content': 'A = 1\n'},
                {'path': 'extra.py', 'content': 'X = 9\n'},
            ], 'reason': 'extra'},
            {'resolved': True, 'files': [
                {'path': 'shared.py', 'content': 'A = 1\n'},
                {'path': 'shared.py', 'content': 'B = 2\n'},
            ], 'reason': 'dup'},
            {'resolved': True, 'files': [], 'reason': 'missing'},
        ]
        response_iter = iter(bad_payloads)

        def planner_handler(req):
            if req['schema'] == 'conflict_resolution':
                return 200, _chat_reply(next(response_iter))
            if req['schema'] == 'project_plan':
                return 200, _chat_reply({
                    'tasks': [
                        {'id': 'left', 'description': 'Write A', 'depends_on': [], 'context_k': 32},
                        {'id': 'right', 'description': 'Write B', 'depends_on': [], 'context_k': 32},
                    ],
                    'acceptance_criteria': [],
                })
            if req['schema'] == 'final_review':
                return 200, _chat_reply({'accepted': True, 'findings': []})
            return 400, {'error': 'unexpected'}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(lambda _req: (200, _chat_reply({'approved': True, 'comments': []}))) as (worker_url, _):
            root = Path(temp)
            seed = root / 'seed'
            seed.mkdir()
            (seed / 'shared.py').write_text('BASE = 0\n', encoding='utf-8')
            workspace = Workspace(seed, root / 'run-direct')
            commits = []
            for owner, text in (('left', 'A = 1\n'), ('right', 'B = 2\n')):
                wt = workspace.start_task(owner, [])
                (wt / 'shared.py').write_text(text, encoding='utf-8')
                commits.append((owner, workspace.commit_task(owner)))

            config = LiveConfig(
                planner=Endpoint(planner_url, 'planner', timeout=10.0),
                worker=Endpoint(worker_url, 'worker', timeout=10.0),
            )
            backend = LiveBackend(config, workspace, emit=lambda _: None)

            for case in ('escape', 'extra', 'dup', 'missing'):
                with self.subTest(case=case):
                    with self.assertRaises(GitConflict):
                        workspace.integrate(commits, resolve=backend.resolve_conflict)
                    self.assertFalse((workspace.candidate.parent / 'escape.py').exists())
                    self.assertFalse((workspace.candidate / 'extra.py').exists())
            self.assertEqual(backend.conflicts_resolved, [])

            # End-to-end fallback to rework when conflict resolution rejects an unsafe path
            _write_fake_node(root, FAKE_NODE_CONFLICT)
            response_iter = iter([
                {'resolved': True, 'files': [{'path': '../escape.py', 'content': 'bad\n'}], 'reason': 'escape'},
            ])
            workspace2 = Workspace(seed, root / 'run-fallback')
            backend2 = LiveBackend(
                LiveConfig(
                    planner=Endpoint(planner_url, 'planner', timeout=10.0),
                    worker=Endpoint(worker_url, 'worker', timeout=10.0),
                    peer_review=False,
                    max_workers=2,
                ),
                workspace2, emit=lambda _: None,
            )
            with patch.dict(os.environ, {'PATH': str(root) + os.pathsep + os.environ['PATH']}):
                result = run_project('Combine A and B', backend2, workspace2,
                                     max_rounds=2, max_workers=2, emit=lambda _: None)
            self.assertTrue(result.success)
            self.assertEqual(result.rounds, 2)
            self.assertFalse((workspace2.candidate.parent / 'escape.py').exists())
            self.assertEqual((result.candidate / 'shared.py').read_text(encoding='utf-8'), 'A = 1\n')
            self.assertEqual((result.candidate / 'right_only.py').read_text(encoding='utf-8'), 'B = 2\n')

    def test_server_lifecycle_phase_handoff_avoids_redundant_swaps(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_HANDOFF)
            server_script = root / 'fake_server.py'
            server_script.write_text(MANAGED_MODEL_SERVER, encoding='utf-8')
            planner_port, worker_port = _free_port(), _free_port()
            specs = {
                'planner': ServerSpec(
                    name='planner',
                    command=(sys.executable, str(server_script), 'planner', str(planner_port)),
                    base_url=f'http://127.0.0.1:{planner_port}',
                    model='mock-inkling', health_timeout=10.0,
                ),
                'worker': ServerSpec(
                    name='worker',
                    command=(sys.executable, str(server_script), 'worker', str(worker_port)),
                    base_url=f'http://127.0.0.1:{worker_port}',
                    model='mock-nanbeige', health_timeout=10.0,
                ),
            }
            seed = root / 'seed'
            seed.mkdir()
            workspace = Workspace(seed, root / 'run')
            phases = []

            class TrackingLiveBackend(LiveBackend):
                def before_phase(self, phase: str) -> None:
                    phases.append(phase)
                    super().before_phase(phase)

            config = LiveConfig(
                planner=Endpoint(specs['planner'].base_url, 'mock-inkling', timeout=10.0),
                worker=Endpoint(specs['worker'].base_url, 'mock-nanbeige', timeout=10.0),
                check_command=f'{sys.executable} -c "import app; assert app.VALUE == 42"',
            )
            with ServerManager(specs, workspace.output / 'server-logs',
                               emit=lambda _: None, poll_interval=0.05) as servers:
                backend = TrackingLiveBackend(config, workspace, servers=servers, emit=lambda _: None)
                with patch.dict(os.environ, {'PATH': str(root) + os.pathsep + os.environ['PATH']}):
                    result = run_project('Write VALUE = 42 in app.py', backend, workspace,
                                         max_rounds=2, max_workers=1, emit=lambda _: None)
                transitions_before_exit = [(t['action'], t['name']) for t in servers.transitions]

            self.assertTrue(result.success)
            self.assertEqual(result.rounds, 2)
            self.assertEqual(phases, ['plan', 'work', 'peer_review', 'work', 'peer_review', 'review'])
            self.assertEqual(transitions_before_exit, [
                ('start', 'planner'),
                ('stop', 'planner'),
                ('start', 'worker'),
                ('stop', 'worker'),
                ('start', 'planner'),
            ])
            self.assertEqual(servers.transitions[-1]['action'], 'stop')
            self.assertEqual(servers.transitions[-1]['name'], 'planner')

    def test_blocking_peer_review_check_timeout_empty_diff_and_cli_validation(self):
        # 1. Orchestrator routes non-empty peer_review findings straight to rework
        class BlockingPeerBackend:
            def __init__(self):
                self.peer_calls = 0
                self.check_calls = 0

            def plan(self, brief):
                return [Task('a', 'Write a'), Task('b', 'Write b', ('a',))]

            def work(self, task, path, feedback):
                (path / f'{task.id}.txt').write_text('fixed' if feedback else 'draft', encoding='utf-8')

            def peer_review(self, brief, round_tasks, commits):
                self.peer_calls += 1
                if self.peer_calls == 1:
                    self.assertEqual(round_tasks, ['a', 'b'])
                    return [Finding('a', 'Needs fix before integrate')]
                return []

            def check(self, path):
                self.check_calls += 1
                return []

            def review(self, brief, path):
                return []

        with TemporaryDirectory() as temp:
            root = Path(temp)
            seed = root / 'seed'
            seed.mkdir()
            ws = Workspace(seed, root / 'run-peer')
            b = BlockingPeerBackend()
            b.assertEqual = self.assertEqual
            events = []
            res = run_project('test blocking peer review', b, ws, max_rounds=2, emit=events.append)
            self.assertTrue(res.success)
            self.assertEqual(res.rounds, 2)
            self.assertEqual(b.peer_calls, 2)
            self.assertEqual(b.check_calls, 1)
            self.assertIn('Running peer review on 2 task(s)', events)
            self.assertIn('Retrying: a, b', events)

            # 2. Empty diff skips peer_review LLM call, check timeout & LLM attribution fallback work
            with mock_llm_server(lambda _req: (500, {'error': 'boom'})) as (bad_url, captured):
                ws2 = Workspace(seed, root / 'run-edge')
                backend = LiveBackend(
                    LiveConfig(
                        planner=Endpoint(bad_url, 'p', timeout=5.0),
                        worker=Endpoint(bad_url, 'w', timeout=5.0),
                        check_command=f'{sys.executable} -c "import time; time.sleep(5)"',
                        check_timeout=0.1,
                    ),
                    ws2, emit=lambda _: None,
                )
                backend.tasks = [Task('first', 'First'), Task('second', 'Second')]
                wt = ws2.start_task('first', [])
                commit_first = ws2.commit_task('first')
                wt2 = ws2.start_task('second', [])
                (wt2 / 'second.py').write_text('x = 1\n', encoding='utf-8')
                commit_second = ws2.commit_task('second')

                # Empty diff on 'first' must NOT hit the LLM server
                self.assertEqual(backend.peer_review('brief', ['first'], {'first': commit_first, 'second': commit_second}), [])
                self.assertEqual(len(captured), 0)
                self.assertFalse(backend.peer_comments['first'].approved)
                self.assertIn('no file changes', backend.peer_comments['first'].comments[0])

                # Check timeout records returncode -1 and falls back cleanly when LLM attribution fails
                findings = backend.check(ws2.candidate)
                self.assertEqual(backend.last_check['returncode'], -1)
                self.assertIn('timed out', backend.last_check['output'])
                self.assertEqual([f.task_id for f in findings], ['second'])

            # LLM attribution picks valid task IDs and ignores invented ones; resolve_conflicts=False disables hook
            with mock_llm_server(lambda _req: (200, _chat_reply({'task_ids': ['ghost', 'first']}))) as (attr_url, _):
                ws3 = Workspace(seed, root / 'run-attr')
                backend3 = LiveBackend(
                    LiveConfig(
                        planner=Endpoint(attr_url, 'p', timeout=5.0),
                        worker=Endpoint(attr_url, 'w', timeout=5.0),
                        check_command=f'{sys.executable} -c "import sys; sys.exit(1)"',
                        peer_review=False,
                        resolve_conflicts=False,
                    ),
                    ws3, emit=lambda _: None,
                )
                self.assertIsNone(backend3.peer_review)
                self.assertIsNone(backend3.resolve_conflict)
                backend3.tasks = [Task('first', 'First'), Task('second', 'Second')]
                findings = backend3.check(ws3.candidate)
                self.assertEqual([f.task_id for f in findings], ['first'])

            # _parse_plan returns tasks topologically ordered (leaf task last)
            ordered, _ = _parse_plan({
                'tasks': [
                    {'id': 'leaf', 'description': 'Final', 'depends_on': ['root'], 'context_k': 32},
                    {'id': 'root', 'description': 'Base', 'depends_on': [], 'context_k': 32},
                ],
                'acceptance_criteria': [],
            })
            self.assertEqual([t.id for t in ordered], ['root', 'leaf'])

        # 3. CLI flag validation rejects incompatible flag combinations
        for argv in (
            ['--backend', 'scripted', '--brief', 'hi'],
            ['--backend', 'scripted', '--no-personas'],
            ['--backend', 'pi', '--seed', '.'],
            ['--backend', 'pi', '--check', 'true'],
            ['--backend', 'pi', '--manage-servers'],
            ['--backend', 'pi', '--no-office-chat'],
            ['--backend', 'pi', '--roster', 'config/agents.json'],
            ['--backend', 'live', '--rework'],
            ['--backend', 'live', '--check-timeout', '0'],
            ['--backend', 'live', '--pi-max-turns', '0'],
            ['--backend', 'live', '--manage-servers', '--pi-url', 'https://example.com'],
            ['--backend', 'live', '--roster', 'nonexistent-roster.json'],
        ):
            with self.subTest(argv=argv), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
                cli_main(argv)
            self.assertNotEqual(ctx.exception.code, 0)

    def test_roster_personas_office_chat_events_and_usage(self):
        plan_msgs, review_msgs, peer_msgs, office_msgs = [], [], [], []

        def planner_handler(req):
            if req['schema'] == 'project_plan':
                plan_msgs.append(req['body']['messages'])
                return 200, _chat_reply(
                    {
                        'tasks': [
                            {'id': 'core', 'description': 'Implement greet in core.py',
                             'depends_on': [], 'context_k': 32, 'owner': 'zaneta-zaba'},
                            {'id': 'cli', 'description': 'Call greet in cli.py',
                             'depends_on': ['core'], 'context_k': 32, 'owner': 'michal-taczka'},
                        ],
                        'acceptance_criteria': ['cli.run calls core.greet'],
                    },
                    usage={'prompt_tokens': 100, 'completion_tokens': 25, 'total_tokens': 125},
                )
            if req['schema'] == 'final_review':
                review_msgs.append(req['body']['messages'])
                return 200, _chat_reply(
                    {'accepted': True, 'findings': []},
                    usage={'prompt_tokens': 80, 'completion_tokens': 15, 'total_tokens': 95},
                )
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'peer_review':
                peer_msgs.append(req['body']['messages'])
                return 200, _chat_reply(
                    {'approved': True, 'comments': ['Clean diff']},
                    usage={'prompt_tokens': 40, 'completion_tokens': 10, 'total_tokens': 50},
                )
            if req['schema'] is None:
                office_msgs.append(req['body'])
                return 200, _text_reply(
                    'Use HI prefix in greet().',
                    usage={'prompt_tokens': 20, 'completion_tokens': 8, 'total_tokens': 28},
                )
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(worker_handler) as (worker_url, _):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_OFFICE)
            env_base = {**os.environ, 'PATH': str(root) + os.pathsep + os.environ['PATH']}

            # 1. Default live run: personas + office chat + events + usage
            log_on = root / 'workers-on.ndjson'
            out_on = root / 'run-on'
            proc = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Build core.py and cli.py greeting helper.',
                    '--check', f'{sys.executable} -c "import cli; assert cli.run(\'Ada\') == \'HI Ada\'"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--workers', '2', '--rounds', '2', '--out', str(out_on),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
                env={**env_base, 'LIVE_TEST_WORKER_LOG': str(log_on)},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

            self.assertIn('Ewa Borsuk', plan_msgs[0][0]['content'])
            self.assertIn('zaneta-zaba', plan_msgs[0][1]['content'])
            self.assertIn('michal-taczka', plan_msgs[0][1]['content'])

            worker_calls = [json.loads(line) for line in log_on.read_text(encoding='utf-8').splitlines()]
            by_task = {call['task_id']: call for call in worker_calls}
            self.assertEqual(by_task['core']['agent_id'], 'zaneta-zaba')
            self.assertEqual(by_task['cli']['agent_id'], 'michal-taczka')
            self.assertIn('Żaneta Żaba', by_task['core']['system_prompt'])
            self.assertIn('Michał Taczka', by_task['cli']['system_prompt'])
            self.assertTrue(by_task['core']['office_url'].startswith('http://127.0.0.1:'))
            self.assertIn('marek-marucha', by_task['core']['teammates'])
            self.assertNotIn('zaneta-zaba', by_task['core']['teammates'])

            # Idle colleague replied via chat_text with Marek's persona
            self.assertEqual(len(office_msgs), 1)
            self.assertEqual(office_msgs[0]['max_tokens'], 256)
            self.assertIn('Marek Marucha', office_msgs[0]['messages'][0]['content'])
            self.assertIn('Should greet return uppercase?', office_msgs[0]['messages'][1]['content'])

            # Peer review selected collaborator on dependent/prerequisite task, never the owner
            report = json.loads((out_on / 'report.json').read_text(encoding='utf-8'))
            self.assertTrue(report['personas'])
            self.assertEqual(len(report['roster']), 6)
            self.assertEqual(report['peer_comments']['core']['reviewer_id'], 'michal-taczka')
            self.assertEqual(report['peer_comments']['cli']['reviewer_id'], 'zaneta-zaba')
            peer_systems = [m[0]['content'] for m in peer_msgs]
            self.assertTrue(any('Michał Taczka' in s for s in peer_systems))
            self.assertTrue(any('Żaneta Żaba' in s for s in peer_systems))

            # Final reviewer got Tomek's persona and reviewer IDs in peer summary
            self.assertIn('Tomek Wróbel', review_msgs[0][0]['content'])
            self.assertIn('by michal-taczka', review_msgs[0][1]['content'])
            self.assertIn('by zaneta-zaba', review_msgs[0][1]['content'])

            # Office messages, events.jsonl, and aggregated usage tokens
            self.assertEqual(len(report['office_messages']), 2)
            self.assertEqual(report['office_messages'][0]['author'], 'zaneta-zaba')
            self.assertEqual(report['office_messages'][1]['author'], 'marek-marucha')
            self.assertEqual(report['events_file'], str(out_on / 'events.jsonl'))

            events = [json.loads(line) for line in (out_on / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            self.assertEqual([e['seq'] for e in events], list(range(1, len(events) + 1)))
            event_types = {e['type'] for e in events}
            for expected in (
                'phase_changed', 'plan_created', 'task_started', 'message_sent',
                'message_observed', 'task_completed', 'peer_reviewed',
                'check_finished', 'final_reviewed', 'run_finished',
            ):
                self.assertIn(expected, event_types)

            usage = report['usage']
            self.assertEqual(usage['total'], {'prompt_tokens': 340, 'completion_tokens': 88, 'total_tokens': 428})
            self.assertEqual(usage['by_phase']['plan']['total_tokens'], 125)
            self.assertEqual(usage['by_phase']['work']['total_tokens'], 80)
            self.assertEqual(usage['by_phase']['office_chat']['total_tokens'], 28)
            self.assertEqual(usage['by_phase']['peer_review']['total_tokens'], 100)
            self.assertEqual(usage['by_phase']['review']['total_tokens'], 95)
            self.assertEqual(usage['by_agent']['marek-marucha']['total_tokens'], 28)
            self.assertEqual(usage['by_agent']['ewa-borsuk']['total_tokens'], 125)
            self.assertEqual(usage['by_agent']['tomek-wrobel']['total_tokens'], 95)

            # 2. --no-personas --no-office-chat omits persona prompts and office server
            plan_msgs.clear()
            review_msgs.clear()
            peer_msgs.clear()
            office_msgs.clear()
            log_off = root / 'workers-off.ndjson'
            out_off = root / 'run-off'
            proc_off = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Build core.py and cli.py greeting helper.',
                    '--check', f'{sys.executable} -c "import cli; assert cli.run(\'Ada\') == \'hi Ada\'"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--no-personas', '--no-office-chat', '--out', str(out_off),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
                env={**env_base, 'LIVE_TEST_WORKER_LOG': str(log_off)},
            )
            self.assertEqual(proc_off.returncode, 0, proc_off.stdout + proc_off.stderr)
            self.assertNotIn('Ewa Borsuk', plan_msgs[0][0]['content'])
            self.assertNotIn('Tomek Wróbel', review_msgs[0][0]['content'])
            self.assertFalse(any('Michał Taczka' in m[0]['content'] or 'Żaneta Żaba' in m[0]['content'] for m in peer_msgs))
            self.assertEqual(office_msgs, [])
            calls_off = [json.loads(line) for line in log_off.read_text(encoding='utf-8').splitlines()]
            for call in calls_off:
                self.assertNotIn('system_prompt', call)
                self.assertNotIn('office_url', call)
            report_off = json.loads((out_off / 'report.json').read_text(encoding='utf-8'))
            self.assertFalse(report_off['personas'])
            self.assertEqual(report_off['office_messages'], [])


if __name__ == '__main__':
    unittest.main()
