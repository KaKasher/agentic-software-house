from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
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
from house.memory import MemoryJournal
from house.orchestrator import Finding, Result, Task, run_project
from house.servers import ServerManager, ServerSpec
from house.workspace import GitConflict, Workspace
from tests.helpers import (
    ROOT,
    chat_reply as _chat_reply,
    free_port as _free_port,
    mock_json_server as mock_llm_server,
    text_reply as _text_reply,
    write_fake_node as _write_fake_node,
)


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
        (cwd / 'shared.py').write_text('BASE = 0\\n', encoding='utf-8')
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

FAKE_NODE_ESCALATE = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys

    req = json.load(sys.stdin)
    cwd = Path.cwd()
    length_failure_enabled = os.environ.get('LIVE_TEST_LENGTH_FAILURE') == '1'
    log_path = os.environ.get('LIVE_TEST_WORKER_LOG')
    if log_path:
        with Path(log_path).open('a', encoding='utf-8') as log:
            log.write(json.dumps({
                **req, '_cwd': str(cwd), '_had_debris': (cwd / 'debris.tmp').exists(),
                '_had_draft': (cwd / 'flaky.py').exists(),
            }) + '\\n')

    task_id = req['task_id']
    feedback = ' '.join(req.get('feedback') or []).lower()
    if task_id == 'stable':
        (cwd / 'stable.py').write_text('OK = True\\n', encoding='utf-8')
        ok, err = True, None
    elif os.environ.get('LIVE_TEST_FAIL_ALWAYS') == '1':
        ok, err = False, 'Worker stuck in loop'
    elif req.get('agent_id') == 'zaneta-zaba' or 'clarified' in feedback:
        (cwd / 'flaky.py').write_text('VAL = 7\\n', encoding='utf-8')
        ok, err = True, None
    else:
        if length_failure_enabled:
            (cwd / 'flaky.py').write_text('VAL = 0\\n', encoding='utf-8')
        else:
            (cwd / 'debris.tmp').write_text('partial\\n', encoding='utf-8')
        ok, err = False, 'Worker stalled on flaky edge case'

    length_failure = not ok and length_failure_enabled
    print(json.dumps({
        'type': 'result', 'success': ok, 'error': err, 'turns': 1,
        'stop_reason': 'length' if length_failure else None,
        'last_failed_command': {
            'command': 'python3 -m unittest test_flaky',
            'output': 'AssertionError: expected 7',
        } if length_failure else None,
        'session_file': None, 'loop_redirects': 0, 'handoff': None,
        'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15},
    }), flush=True)
''')


class LivePipelineTests(unittest.TestCase):
    def test_planner_receives_selected_slots_and_batches_use_distinct_colleagues(self):
        tasks = [
            {'id': task_id, 'description': f'Write {task_id}.py', 'owner': owner,
             'depends_on': [], 'context_k': 8}
            for task_id, owner in (
                ('first', 'jan-pieprzyca'),
                ('also_jan', 'jan-pieprzyca'),
                ('second', 'michal-taczka'),
                ('third', 'zaneta-zaba'),
            )
        ]
        first_batch = {'first', 'second', 'third'}
        ready = threading.Barrier(len(first_batch))
        finished: set[str] = set()
        lock = threading.Lock()

        def fake_run(task, path, feedback, **kwargs):
            if task.id in first_batch:
                ready.wait(timeout=5)
            else:
                with lock:
                    self.assertEqual(finished, first_batch)
            (path / f'{task.id}.py').write_text('OK = True\n', encoding='utf-8')
            with lock:
                finished.add(task.id)

        with TemporaryDirectory() as temp:
            root = Path(temp)
            seed = root / 'seed'
            seed.mkdir()
            workspace = Workspace(seed, root / 'run')
            endpoint = Endpoint('http://127.0.0.1:8080', 'mock')
            backend = LiveBackend(
                LiveConfig(planner=endpoint, worker=endpoint, peer_review=False, office_chat=False),
                workspace, emit=lambda _: None,
            )
            with patch('house.live.planner.chat_json', return_value={'tasks': tasks}) as plan, \
                    patch.object(backend.runner, 'run', side_effect=fake_run), \
                    patch.object(backend, 'review', return_value=[]):
                result = run_project('Build four files', backend, workspace, max_workers=3, emit=lambda _: None)
            self.assertTrue(result.success)
            self.assertEqual(finished, first_batch | {'also_jan'})
            self.assertIn('Maximum concurrent coding tasks: 3', plan.call_args.args[1][-1]['content'])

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
                if 'Task calc:' in prompt and '+    return a + b + 1' in prompt:
                    return 200, _chat_reply({'approved': False, 'comments': ['Off-by-one in add()']})
                return 200, _chat_reply({'approved': True, 'comments': ['Looks clean']})
            if req['schema'] is None:
                return 200, _text_reply('Good catch, I left + 1 in add() by mistake.')
            if req['schema'] == 'peer_debate_decision':
                return 200, _chat_reply({
                    'reply': 'Thanks for confirming, please remove the + 1.',
                    'resolved': False,
                    'finding': 'Off-by-one in add()',
                })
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

            # Final reviewer saw test evidence + peer comments + debate summary, then approved on second
            self.assertEqual(len(review_calls), 2)
            first_review_prompt = review_calls[0][-1]['content']
            self.assertIn('ALL CHECKS PASSED', first_review_prompt)
            self.assertIn('Looks clean', first_review_prompt)
            self.assertIn('add returns sum', first_review_prompt)
            self.assertIn('debate:', first_review_prompt)
            self.assertIn('Good catch, I left + 1 in add() by mistake.', first_review_prompt)
            self.assertIn('Thanks for confirming, please remove the + 1.', first_review_prompt)
            self.assertIn('Sum: ', review_calls[1][-1]['content'])

            # Peer review + 2-turn debate on Round 1 calc (4) + Round 2 (2) + Round 3 formatter (1) = 7
            self.assertEqual(len(worker_reqs), 7)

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
            calc_thread = report['peer_comments']['calc']['thread']
            self.assertEqual([t['text'] for t in calc_thread], [
                'Off-by-one in add()',
                'Good catch, I left + 1 in add() by mistake.',
                'Thanks for confirming, please remove the + 1.',
            ])
            self.assertEqual(len(report['office_messages']), 3)
            self.assertEqual([m['text'] for m in report['office_messages']], [t['text'] for t in calc_thread])
            self.assertEqual(report['escalations'], [])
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
            conflict_events = [json.loads(line) for line in (workspace.output / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            conflict_statuses = [e['data']['statuses'] for e in conflict_events if e['type'] == 'colleague_status']
            self.assertTrue(any(s['ewa-borsuk'] == 'coding' for s in conflict_statuses))
            self.assertTrue(all(v == 'idle' for v in conflict_statuses[-1].values()))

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
            ['--backend', 'live', '--pi-timeout', '0'],
            ['--backend', 'live', '--planner-timeout', '-1'],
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
                    reasoning='Break work into core and cli.',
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
            self.assertIn('Build core.py and cli.py greeting helper.', by_task['core']['brief'])
            self.assertIn('Żaneta Żaba', by_task['core']['system_prompt'])
            self.assertIn('Michał Taczka', by_task['cli']['system_prompt'])
            self.assertTrue(by_task['core']['office_url'].startswith('http://127.0.0.1:'))
            self.assertIn('marek-marucha', by_task['core']['teammates'])
            self.assertNotIn('zaneta-zaba', by_task['core']['teammates'])

            # Idle colleague replied via chat_text with Marek's persona
            self.assertEqual(len(office_msgs), 1)
            self.assertEqual(office_msgs[0]['max_tokens'], 8192)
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
            self.assertEqual(report['llm_calls_file'], str(out_on / 'llm-calls.ndjson'))

            llm_calls = [json.loads(line) for line in (out_on / 'llm-calls.ndjson').read_text(encoding='utf-8').splitlines()]
            self.assertEqual([c['seq'] for c in llm_calls], list(range(1, len(llm_calls) + 1)))
            self.assertEqual([c['phase'] for c in llm_calls], ['plan', 'office_chat', 'peer_review', 'peer_review', 'review'])
            self.assertEqual(llm_calls[0]['reasoning'], 'Break work into core and cli.')
            self.assertTrue(all('messages' in c and 'content' in c for c in llm_calls))
            self.assertEqual(llm_calls[1]['agent_id'], 'marek-marucha')
            self.assertEqual(llm_calls[1]['task_id'], 'core')

            events = [json.loads(line) for line in (out_on / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            self.assertEqual([e['seq'] for e in events], list(range(1, len(events) + 1)))
            event_types = {e['type'] for e in events}
            for expected in (
                'phase_changed', 'plan_created', 'task_started', 'message_sent',
                'message_observed', 'task_completed', 'peer_reviewed',
                'check_finished', 'final_reviewed', 'run_finished',
            ):
                self.assertIn(expected, event_types)
            office_statuses = [e['data']['statuses'] for e in events if e['type'] == 'colleague_status']
            self.assertTrue(any(
                s['marek-marucha'] == 'talking' and s['zaneta-zaba'] == 'coding'
                for s in office_statuses
            ))
            self.assertTrue(all(v == 'idle' for v in office_statuses[-1].values()))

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

    def test_peer_debate_outcomes_and_disable_flag(self):
        mode = {'kind': 'resolved'}
        review_prompts = []

        def planner_handler(req):
            if req['schema'] == 'final_review':
                review_prompts.append(req['body']['messages'][-1]['content'])
                return 200, _chat_reply({'accepted': True, 'findings': []})
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'peer_review':
                return 200, _chat_reply({'approved': False, 'comments': ['Missing None guard in parse()']})
            if req['schema'] is None:
                if mode['kind'] == 'error':
                    return 500, {'error': 'debate failed'}
                return 200, _text_reply('Callers validate input at the boundary before calling parse().')
            if req['schema'] == 'peer_debate_decision':
                if mode['kind'] == 'resolved':
                    return 200, _chat_reply({
                        'reply': 'Fair point, boundary check covers it.',
                        'resolved': True,
                        'finding': '',
                    })
                return 200, _chat_reply({
                    'reply': 'parse() is public so it still needs a None guard.',
                    'resolved': False,
                    'finding': 'Public parse() still needs None guard.',
                })
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(worker_handler) as (worker_url, worker_reqs):
            root = Path(temp)
            seed = root / 'seed'
            seed.mkdir()

            # 1. Reviewer convinced (resolved=True) with office disabled -> flips approved=True,
            #    records peer_debate_turn in events.jsonl + MemoryJournal, surfaces thread in final review
            ws1 = Workspace(seed, root / 'run-resolved')
            wt1 = ws1.start_task('parser', [])
            (wt1 / 'parser.py').write_text('def parse(x): return x.strip()\n', encoding='utf-8')
            c1 = ws1.commit_task('parser')
            mem = MemoryJournal(root / 'mem.jsonl')
            b1 = LiveBackend(
                LiveConfig(
                    planner=Endpoint(planner_url, 'p', timeout=5.0),
                    worker=Endpoint(worker_url, 'w', timeout=5.0),
                    office_chat=False,
                ),
                ws1, memory=mem, project_name='debate-proj', run_id='r1', emit=lambda _: None,
            )
            b1.tasks = [Task('parser', 'Implement parse()', owner='michal-taczka')]
            b1.peer_review('Parse input', ['parser'], {'parser': c1})
            debate_chat_reqs = [r for r in worker_reqs if r['schema'] is None]
            self.assertEqual(debate_chat_reqs[-1]['body']['max_tokens'], 8192)
            pc1 = b1.peer_comments['parser']
            self.assertTrue(pc1.approved)
            self.assertEqual(len(pc1.thread), 3)
            self.assertEqual(pc1.thread[1]['author'], 'michal-taczka')
            self.assertEqual(pc1.thread[2]['text'], 'Fair point, boundary check covers it.')
            events1 = [json.loads(line) for line in (ws1.output / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            debate_events = [e for e in events1 if e['type'] == 'peer_debate_turn']
            self.assertEqual(len(debate_events), 3)
            debate_statuses = [e['data']['statuses'] for e in events1 if e['type'] == 'colleague_status']
            self.assertTrue(any(s[pc1.reviewer_id] == 'reviewing' for s in debate_statuses))
            self.assertTrue(any(s['michal-taczka'] == 'talking' for s in debate_statuses))
            self.assertTrue(any(s[pc1.reviewer_id] == 'talking' for s in debate_statuses))
            self.assertTrue(all(v == 'idle' for v in debate_statuses[-1].values()))
            mem_debate = [ev for ev in mem.events.values() if ev.event_type == 'peer_debate_turn']
            self.assertEqual(len(mem_debate), 3)
            self.assertIn('tomek-wrobel', mem_debate[0].audience)
            b1.review('Parse input', ws1.candidate)
            self.assertIn('Fair point, boundary check covers it.', review_prompts[-1])

            # 2. Reviewer stands firm (resolved=False) -> stays approved=False with refined finding
            mode['kind'] = 'unresolved'
            ws2 = Workspace(seed, root / 'run-unresolved')
            wt2 = ws2.start_task('parser', [])
            (wt2 / 'parser.py').write_text('def parse(x): return x.strip()\n', encoding='utf-8')
            c2 = ws2.commit_task('parser')
            b2 = LiveBackend(
                LiveConfig(planner=Endpoint(planner_url, 'p', timeout=5.0),
                           worker=Endpoint(worker_url, 'w', timeout=5.0)),
                ws2, emit=lambda _: None,
            )
            b2.tasks = [Task('parser', 'Implement parse()', owner='michal-taczka')]
            b2.peer_review('Parse input', ['parser'], {'parser': c2})
            pc2 = b2.peer_comments['parser']
            self.assertFalse(pc2.approved)
            self.assertEqual(pc2.comments, ['Public parse() still needs None guard.'])
            self.assertEqual(len(pc2.thread), 3)

            # 3. LLMError during debate degrades gracefully to initial critique
            mode['kind'] = 'error'
            b2.peer_comments.clear()
            b2.peer_review('Parse input', ['parser'], {'parser': c2})
            self.assertFalse(b2.peer_comments['parser'].approved)
            self.assertEqual(b2.peer_comments['parser'].comments, ['Missing None guard in parse()'])

            # 4. peer_debate=False skips debate calls completely
            before_count = len(worker_reqs)
            ws3 = Workspace(seed, root / 'run-no-debate')
            wt3 = ws3.start_task('parser', [])
            (wt3 / 'parser.py').write_text('def parse(x): return x.strip()\n', encoding='utf-8')
            c3 = ws3.commit_task('parser')
            b3 = LiveBackend(
                LiveConfig(planner=Endpoint(planner_url, 'p', timeout=5.0),
                           worker=Endpoint(worker_url, 'w', timeout=5.0),
                           peer_debate=False),
                ws3, emit=lambda _: None,
            )
            b3.tasks = [Task('parser', 'Implement parse()', owner='michal-taczka')]
            b3.peer_review('Parse input', ['parser'], {'parser': c3})
            self.assertEqual(len(worker_reqs) - before_count, 1)
            self.assertEqual(b3.peer_comments['parser'].thread, [])

            # 5. Rework peer review receives cumulative diff (Round 1 import + Round 2 fix)
            ws4 = Workspace(seed, root / 'run-cumul')
            wt4 = ws4.start_task('parser', [])
            (wt4 / 'parser.py').write_text('import re\ndef parse(x):\n    return x.strip()\n', encoding='utf-8')
            ws4.commit_task('parser')
            wt4 = ws4.start_task('parser', [])
            (wt4 / 'parser.py').write_text('import re\ndef parse(x):\n    return re.sub(r"\\s+", " ", x.strip())\n', encoding='utf-8')
            c4_r2 = ws4.commit_task('parser')
            b4 = LiveBackend(
                LiveConfig(planner=Endpoint(planner_url, 'p', timeout=5.0),
                           worker=Endpoint(worker_url, 'w', timeout=5.0),
                           peer_debate=False),
                ws4, emit=lambda _: None,
            )
            b4.tasks = [Task('parser', 'Implement parse()', owner='michal-taczka')]
            b4.peer_review('Parse input', ['parser'], {'parser': c4_r2})
            cumul_prompt = worker_reqs[-1]['body']['messages'][-1]['content']
            self.assertIn('import re', cumul_prompt)
            self.assertIn('re.sub', cumul_prompt)

    def test_team_lead_escalation_reassign_clarify_cap_and_abort(self):
        esc_decision = {'payload': None}

        def planner_handler(req):
            if req['schema'] == 'project_plan':
                return 200, _chat_reply({
                    'tasks': [
                        {'id': 'stable', 'description': 'Write OK = True in stable.py',
                         'depends_on': [], 'context_k': 32, 'owner': 'jan-pieprzyca'},
                        {'id': 'flaky', 'description': 'Write VAL = 7 in flaky.py',
                         'depends_on': [], 'context_k': 32, 'owner': 'michal-taczka'},
                    ],
                    'acceptance_criteria': ['stable.OK and flaky.VAL == 7'],
                })
            if req['schema'] == 'final_review':
                return 200, _chat_reply({'accepted': True, 'findings': []})
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'task_escalation':
                return 200, _chat_reply(esc_decision['payload'])
            if req['schema'] == 'peer_review':
                return 200, _chat_reply({'approved': True, 'comments': ['ok']})
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, planner_reqs), \
                mock_llm_server(worker_handler) as (worker_url, worker_reqs):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_ESCALATE)
            seed = root / 'seed'
            seed.mkdir()
            check_cmd = f'{sys.executable} -c "import stable, flaky; assert stable.OK and flaky.VAL == 7"'

            # 1. Reassign preserves independent committed task, reuses persistent worktree, posts handoff
            esc_decision['payload'] = {
                'action': 'reassign', 'new_owner': 'zaneta-zaba',
                'message': 'Take over flaky.py and set VAL = 7.',
            }
            log1 = root / 'log-reassign.ndjson'
            ws1 = Workspace(seed, root / 'run-reassign')
            cfg = LiveConfig(
                planner=Endpoint(planner_url, 'p', timeout=10.0),
                worker=Endpoint(worker_url, 'w', timeout=10.0),
                check_command=check_cmd, max_workers=2,
            )
            env1 = {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'LIVE_TEST_WORKER_LOG': str(log1), 'LIVE_TEST_LENGTH_FAILURE': '1',
            }
            with patch.dict(os.environ, env1), LiveBackend(cfg, ws1, emit=lambda _: None) as b1:
                res1 = run_project('Build stable and flaky', b1, ws1, max_rounds=3, max_workers=2, emit=lambda _: None)
            self.assertTrue(res1.success)
            self.assertEqual(res1.rounds, 2)
            self.assertEqual(len(b1.escalations), 1)
            self.assertEqual((b1.escalations[0]['action'], b1.escalations[0]['new_owner']), ('reassign', 'zaneta-zaba'))
            calls1 = [json.loads(line) for line in log1.read_text(encoding='utf-8').splitlines()]
            self.assertEqual([c['task_id'] for c in calls1].count('stable'), 1)
            flaky_calls = [c for c in calls1 if c['task_id'] == 'flaky']
            self.assertEqual([c['agent_id'] for c in flaky_calls], ['michal-taczka', 'zaneta-zaba'])
            self.assertEqual(flaky_calls[0]['_cwd'], flaky_calls[1]['_cwd'])
            self.assertTrue(flaky_calls[1]['_had_draft'])
            self.assertIn('AssertionError: expected 7', '\n'.join(flaky_calls[1]['feedback']))
            self.assertTrue(any(
                m.kind == 'handoff' and m.author == 'ewa-borsuk' and m.to == 'zaneta-zaba'
                for m in b1.office_messages
            ))
            events1 = [json.loads(line) for line in (ws1.output / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            failure = next(e for e in events1 if e['type'] == 'task_failed')
            checkpoint = failure['data']['checkpoint']
            self.assertEqual(ws1._git(ws1.repo, 'show', f'{checkpoint}:flaky.py').stdout, 'VAL = 0\n')
            self.assertEqual((res1.candidate / 'flaky.py').read_text(encoding='utf-8'), 'VAL = 7\n')
            self.assertEqual(failure['data']['stop_reason'], 'length')
            self.assertTrue(any(e['type'] == 'task_escalated' and e['data']['action'] == 'reassign' for e in events1))
            esc_seq = next(e['seq'] for e in events1 if e['type'] == 'task_escalated')
            plan_seq = next(e['seq'] for e in events1 if e['type'] == 'plan_created')
            self.assertTrue(any(
                e['type'] == 'colleague_status' and plan_seq < e['seq'] < esc_seq
                and e['data']['statuses']['ewa-borsuk'] == 'planning'
                for e in events1
            ))
            # Default escalate_with_planner=False must not hit planner endpoint for escalation
            self.assertFalse(any(r['schema'] == 'task_escalation' for r in planner_reqs))

            # 2. Clarify unblocks the same worker on the next round
            esc_decision['payload'] = {
                'action': 'clarify', 'new_owner': None,
                'message': 'Clarified spec: write VAL = 7 in flaky.py.',
            }
            log2 = root / 'log-clarify.ndjson'
            ws2 = Workspace(seed, root / 'run-clarify')
            env2 = {'PATH': str(root) + os.pathsep + os.environ['PATH'], 'LIVE_TEST_WORKER_LOG': str(log2)}
            with patch.dict(os.environ, env2), LiveBackend(cfg, ws2, emit=lambda _: None) as b2:
                res2 = run_project('Build stable and flaky', b2, ws2, max_rounds=3, max_workers=2, emit=lambda _: None)
            self.assertTrue(res2.success)
            self.assertEqual(res2.rounds, 2)
            flaky2 = [json.loads(line) for line in log2.read_text(encoding='utf-8').splitlines() if '"flaky"' in line]
            self.assertEqual([c['agent_id'] for c in flaky2], ['michal-taczka', 'michal-taczka'])
            self.assertFalse(flaky2[1]['_had_debris'])

            # 3. Max-1 escalation cap: second failure on already-escalated task aborts with worker_failed
            ws3 = Workspace(seed, root / 'run-cap')
            env3 = {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'LIVE_TEST_FAIL_ALWAYS': '1',
            }
            with patch.dict(os.environ, env3), LiveBackend(cfg, ws3, emit=lambda _: None) as b3:
                res3 = run_project('Build stable and flaky', b3, ws3, max_rounds=3, max_workers=2, emit=lambda _: None)
            self.assertFalse(res3.success)
            self.assertEqual((res3.status, res3.rounds), ('worker_failed', 2))
            self.assertEqual(len(b3.escalations), 1)

            # 4. Abort decision returns worker_failed immediately; env errors skip LLM escalation
            esc_decision['payload'] = {'action': 'abort', 'new_owner': None, 'message': 'Spec impossible'}
            ws4 = Workspace(seed, root / 'run-abort')
            env4 = {'PATH': str(root) + os.pathsep + os.environ['PATH']}
            with patch.dict(os.environ, env4), LiveBackend(cfg, ws4, emit=lambda _: None) as b4:
                res4 = run_project('Build stable and flaky', b4, ws4, max_rounds=3, max_workers=2, emit=lambda _: None)
            self.assertFalse(res4.success)
            self.assertEqual((res4.status, res4.rounds), ('worker_failed', 1))
            self.assertEqual(b4.escalations[0]['action'], 'abort')
            events4 = [json.loads(line) for line in (ws4.output / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            abort_statuses = [e['data']['statuses'] for e in events4 if e['type'] == 'colleague_status']
            self.assertTrue(all(v == 'idle' for v in abort_statuses[-1].values()))

            before_worker = len(worker_reqs)
            env_decision = b4.escalate('brief', Task('flaky', 'desc', owner='michal-taczka'),
                                       'Pi dependency unavailable: missing node_modules', 1)
            self.assertEqual(env_decision['action'], 'abort')
            self.assertEqual(len(worker_reqs), before_worker)

    def test_zero_compute_colleague_status_events(self):
        def planner_handler(req):
            if req['schema'] == 'project_plan':
                return 200, _chat_reply(
                    {
                        'tasks': [
                            {'id': 'core', 'description': 'Write core.py',
                             'depends_on': [], 'context_k': 32, 'owner': 'zaneta-zaba'},
                            {'id': 'cli', 'description': 'Write cli.py',
                             'depends_on': ['core'], 'context_k': 32, 'owner': 'michal-taczka'},
                        ],
                        'acceptance_criteria': ['core and cli exist'],
                    },
                    usage={'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15},
                )
            if req['schema'] == 'final_review':
                return 200, _chat_reply(
                    {'accepted': True, 'findings': []},
                    usage={'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15},
                )
            if req['schema'] == 'memory_reflection':
                return 200, _chat_reply(
                    {'updates': []},
                    usage={'prompt_tokens': 5, 'completion_tokens': 3, 'total_tokens': 8},
                )
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'peer_review':
                return 200, _chat_reply(
                    {'approved': True, 'comments': ['ok']},
                    usage={'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15},
                )
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(worker_handler) as (worker_url, _):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_OFFICE)
            seed = root / 'seed'
            seed.mkdir()
            ws = Workspace(seed, root / 'run-status')
            log_path = root / 'workers.ndjson'
            mem = MemoryJournal(root / 'mem.jsonl')
            cfg = LiveConfig(
                planner=Endpoint(planner_url, 'p', timeout=10.0),
                worker=Endpoint(worker_url, 'w', timeout=10.0),
                office_chat=False, max_workers=2,
            )
            env = {'PATH': str(root) + os.pathsep + os.environ['PATH'], 'LIVE_TEST_WORKER_LOG': str(log_path)}
            with patch.dict(os.environ, env):
                backend = LiveBackend(cfg, ws, memory=mem, project_name='status-proj', run_id='r1', emit=lambda _: None)
                result = run_project('Build core and cli', backend, ws, max_rounds=2, max_workers=2, emit=lambda _: None)
                backend.finalize_memory(result)
            self.assertTrue(result.success)

            events = [json.loads(line) for line in (ws.output / 'events.jsonl').read_text(encoding='utf-8').splitlines()]
            status_events = [e for e in events if e['type'] == 'colleague_status']
            status_snapshots = [e['data']['statuses'] for e in status_events]
            # No consecutive duplicate snapshots
            for prev, curr in zip(status_snapshots, status_snapshots[1:]):
                self.assertNotEqual(prev, curr)
            # 1. plan: Ewa planning, then all idle on exit
            self.assertEqual(status_snapshots[0]['ewa-borsuk'], 'planning')
            self.assertEqual(status_snapshots[0]['zaneta-zaba'], 'idle')
            self.assertTrue(all(v == 'idle' for v in status_snapshots[1].values()))
            # 2. batch 1: core running, cli waiting_on_dep; then core finishes while cli still waiting_on_dep
            self.assertEqual(status_snapshots[2]['zaneta-zaba'], 'coding')
            self.assertEqual(status_snapshots[2]['michal-taczka'], 'waiting_on_dep')
            self.assertEqual(status_snapshots[3]['zaneta-zaba'], 'idle')
            self.assertEqual(status_snapshots[3]['michal-taczka'], 'waiting_on_dep')
            # 3. batch 2: cli running, then all idle on exit
            self.assertEqual(status_snapshots[4]['michal-taczka'], 'coding')
            self.assertEqual(status_snapshots[4]['zaneta-zaba'], 'idle')
            self.assertTrue(all(v == 'idle' for v in status_snapshots[5].values()))
            # 4. peer_review: each reviewer enters reviewing, everyone idle before check_finished
            check_seq = next(e['seq'] for e in events if e['type'] == 'check_finished')
            before_check = [e['data']['statuses'] for e in status_events if e['seq'] < check_seq]
            self.assertTrue(any(s['michal-taczka'] == 'reviewing' for s in before_check))
            self.assertTrue(any(s['zaneta-zaba'] == 'reviewing' for s in before_check))
            self.assertTrue(all(v == 'idle' for v in before_check[-1].values()))
            # 5. final review: Tomek reviewing, then returns to idle; reflection shows 'reflecting', ends all idle
            after_check = [e['data']['statuses'] for e in status_events if e['seq'] > check_seq]
            self.assertEqual(after_check[0]['tomek-wrobel'], 'reviewing')
            self.assertTrue(all(v == 'idle' for v in after_check[1].values()))
            self.assertTrue(any('reflecting' in s.values() for s in after_check[2:]))
            self.assertTrue(all(v == 'idle' for v in status_snapshots[-1].values()))
            # Zero LLM tokens attributed to status tracking
            self.assertNotIn('colleague_status', backend.events.usage_summary()['by_phase'])

            # 6. Parallel batch early finish: faster worker flips to idle while slower worker is still coding
            ws_par = Workspace(seed, root / 'run-parallel-status')
            b_par = LiveBackend(cfg, ws_par, emit=lambda _: None)
            b_par.tasks = [
                Task('fast', 'Fast task', owner='zaneta-zaba'),
                Task('slow', 'Slow task', owner='michal-taczka'),
            ]
            both_started = threading.Barrier(2)
            early_idle_seen = threading.Event()
            orig_record = b_par.events.record

            def spy_record(event_type, **kwargs):
                ev = orig_record(event_type, **kwargs)
                if event_type == 'colleague_status':
                    st = (kwargs.get('data') or {}).get('statuses') or {}
                    if st.get('zaneta-zaba') == 'idle' and st.get('michal-taczka') == 'coding':
                        early_idle_seen.set()
                return ev

            def fake_run(task, path, feedback, **_kwargs):
                both_started.wait(timeout=5.0)
                if task.id == 'slow':
                    self.assertTrue(early_idle_seen.wait(timeout=5.0), 'fast worker did not flip to idle early')
                (Path(path) / f'{task.id}.py').write_text('OK = True\n', encoding='utf-8')
                return None

            b_par.events.record = spy_record
            b_par.runner.run = fake_run
            wt_fast = ws_par.start_task('fast', [])
            wt_slow = ws_par.start_task('slow', [])
            b_par.on_batch(['fast', 'slow'], [])
            t1 = threading.Thread(target=b_par.work, args=(b_par.tasks[0], wt_fast, []))
            t2 = threading.Thread(target=b_par.work, args=(b_par.tasks[1], wt_slow, []))
            t1.start()
            t2.start()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)
            self.assertTrue(early_idle_seen.is_set())
            par_statuses = [
                e['data']['statuses'] for e in b_par.events.events if e['type'] == 'colleague_status'
            ]
            self.assertEqual(
                [(s['zaneta-zaba'], s['michal-taczka']) for s in par_statuses],
                [('coding', 'coding'), ('idle', 'coding'), ('idle', 'idle')],
            )

    def test_cli_new_flags_validation_and_forwarding(self):
        for argv in (
            ['--backend', 'scripted', '--no-peer-debate'],
            ['--backend', 'pi', '--no-peer-debate'],
            ['--backend', 'scripted', '--escalate-with-planner'],
            ['--backend', 'pi', '--escalate-with-planner'],
            ['--backend', 'scripted', '--no-worker-exec'],
        ):
            with self.subTest(argv=argv), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
                cli_main(argv)
            self.assertNotEqual(ctx.exception.code, 0)

        def planner_handler(req):
            if req['schema'] == 'project_plan':
                return 200, _chat_reply({
                    'tasks': [{'id': 'flaky', 'description': 'Write VAL = 7 in flaky.py',
                               'depends_on': [], 'context_k': 32, 'owner': 'michal-taczka'}],
                    'acceptance_criteria': ['flaky.VAL == 7'],
                })
            if req['schema'] == 'task_escalation':
                return 200, _chat_reply({
                    'action': 'clarify', 'new_owner': None, 'message': 'Clarified: write VAL = 7',
                })
            if req['schema'] == 'final_review':
                return 200, _chat_reply({'accepted': True, 'findings': []})
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'peer_review':
                return 200, _chat_reply({'approved': False, 'comments': ['Minor nit']})
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, planner_reqs), \
                mock_llm_server(worker_handler) as (worker_url, worker_reqs):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_ESCALATE)
            worker_log = root / 'workers.ndjson'
            output = root / 'run-flags'
            proc = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Write VAL = 7 in flaky.py',
                    '--check', f'{sys.executable} -c "import flaky; assert flaky.VAL == 7"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--no-peer-debate', '--no-worker-exec', '--escalate-with-planner',
                    '--rounds', '3', '--out', str(output),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
                env={
                    **os.environ,
                    'PATH': str(root) + os.pathsep + os.environ['PATH'],
                    'LIVE_TEST_WORKER_LOG': str(worker_log),
                },
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            calls = [json.loads(line) for line in worker_log.read_text(encoding='utf-8').splitlines()]
            self.assertTrue(all(call.get('allow_exec') is False for call in calls))
            self.assertTrue(all('run_command' not in call.get('system_prompt', '') for call in calls))
            self.assertEqual([r['schema'] for r in worker_reqs], ['peer_review'])
            self.assertIn('task_escalation', [r['schema'] for r in planner_reqs])
            report = json.loads((output / 'report.json').read_text(encoding='utf-8'))
            self.assertEqual(len(report['escalations']), 1)
            self.assertEqual(report['peer_comments']['flaky']['thread'], [])

            # --no-worker-exec is also accepted by --backend pi and forwarded to PiCheckout
            with patch('house.__main__.PiCheckout') as mock_pi, \
                    patch('house.__main__.run_project') as mock_run, \
                    redirect_stdout(io.StringIO()):
                mock_pi.return_value.attempts = {}
                mock_run.return_value = Result(True, 'accepted', 1, root / 'cand', 'abc', [])
                rc = cli_main([
                    '--backend', 'pi', '--no-worker-exec',
                    '--pi-url', worker_url, '--out', str(root / 'pi-no-exec'),
                ])
                self.assertEqual(rc, 0)
                self.assertFalse(mock_pi.call_args.kwargs['allow_exec'])


if __name__ == '__main__':
    unittest.main()
