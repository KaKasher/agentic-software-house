from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
SEED = 'def total(prices):\n    return sum(prices)\n'
BUGGY = 'def total(prices):\n    return sum(prices) + 25\n'
UPDATED = 'def total(prices):\n    return sum(prices) + (25 if prices else 0)\n'


class FakeCompletions(BaseHTTPRequestHandler):
    def log_message(self, _format, *args):
        pass

    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.requests.append(request)
        turn = len(self.server.requests)
        handler = getattr(self.server, 'handler', None)
        if handler is not None:
            reply = handler(turn, request)
        else:
            tools = {
                1: ('tool', 'read', {'path': '../outside.txt'}),
                2: ('tool', 'read', {'path': 'pricing.py'}),
                3: ('tool', 'write', {'path': 'pricing.py', 'content': UPDATED}),
            }
            reply = tools.get(turn, ('text', 'Implemented the fee for nonempty orders.'))
        if reply[0] == 'tool':
            _, name, arguments = reply
            delta = {'tool_calls': [{'index': 0, 'id': f'call_{turn}', 'type': 'function',
                                     'function': {'name': name, 'arguments': json.dumps(arguments)}}]}
            reason = 'tool_calls'
        else:
            delta = {'content': reply[1]}
            reason = 'length' if reply[0] == 'length' else 'stop'
        chunks = []
        for data, finish in [({'role': 'assistant'}, None), (delta, None), ({}, reason)]:
            chunks.append({'id': f'reply_{turn}', 'object': 'chat.completion.chunk',
                           'created': 1, 'model': request['model'],
                           'choices': [{'index': 0, 'delta': data, 'finish_reason': finish}]})
        chunks.append({
            'id': f'reply_{turn}', 'object': 'chat.completion.chunk',
            'created': 1, 'model': request['model'], 'choices': [],
            'usage': {
                'prompt_tokens': 100,
                'completion_tokens': 15,
                'total_tokens': 115,
                'prompt_tokens_details': {'cached_tokens': 25},
            },
        })
        if turn == 1:
            chunks[-1]['timings'] = {'predicted_per_second': 42.5}
        sse = ''.join(f'data: {json.dumps(chunk)}\n\n' for chunk in chunks) + 'data: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        self.wfile.write(sse.encode('utf-8'))


class FakeOffice(BaseHTTPRequestHandler):
    def log_message(self, _format, *args):
        pass

    def _send_json(self, payload):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != '/messages':
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.posts.append(payload)
        self._send_json(self.server.post_reply)

    def do_GET(self):
        if not self.path.startswith('/messages?'):
            self.send_error(404)
            return
        self.server.gets.append(self.path)
        messages = self.server.inbox.pop(0) if self.server.inbox else []
        self._send_json({'messages': messages})


def run_worker(worktree, payload, *, env=None):
    return subprocess.run(
        ['node', str(ROOT / 'harness/pi/worker.mjs')], cwd=worktree,
        input=json.dumps(payload), capture_output=True, text=True, timeout=30,
        env=env,
    )


@unittest.skipUnless(os.environ.get('HOUSE_TEST_PI_HTTP') == '1',
                     'set HOUSE_TEST_PI_HTTP=1 after installing the Pi harness dependencies')
class PiWorkerHTTPTests(unittest.TestCase):
    def test_default_read_pages_large_files_and_accepts_explicit_offsets(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            path = Path(temp)
            (path / 'source.txt').write_text(''.join(f'line-{index:03d}\n' for index in range(1, 200)))
            server.requests = []
            turns = {
                1: ('tool', 'read', {'path': 'source.txt'}),
                2: ('tool', 'read', {'path': 'source.txt', 'offset': 82, 'limit': 2}),
            }
            server.handler = lambda turn, request: turns.get(turn, ('text', 'Read both sections.'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(path, {
                    'task_id': 'inspect', 'description': 'Inspect two parts of the source file.',
                    'feedback': [], 'allow_exec': False,
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            first = server.requests[1]['messages'][-1]['content']
            second = server.requests[2]['messages'][-1]['content']
            self.assertIn('line-081', first)
            self.assertIn('offset=82', first)
            self.assertNotIn('line-082', first)
            self.assertIn('line-082\nline-083', second)
            self.assertNotIn('line-084', second)

    def test_reading_distinct_source_files_does_not_trigger_edit_stall(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            path = Path(temp)
            for index in range(1, 7):
                (path / f'interface-{index}.py').write_text(f'VALUE = {index}\n')
            server.requests = []

            def reply(turn, request):
                if turn <= 6:
                    return 'tool', 'read', {'path': f'interface-{turn}.py'}
                if turn == 7:
                    return 'tool', 'write', {'path': 'result.py', 'content': 'VALUE = 21\n'}
                return 'text', 'Implemented the result.'

            server.handler = reply
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(path, {
                    'task_id': 'interfaces', 'description': 'Read the interfaces and write the result.',
                    'feedback': [], 'allow_exec': False, 'stall_redirect_after': 2, 'stall_abort_after': 4,
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual((path / 'result.py').read_text(), 'VALUE = 21\n')
            self.assertFalse(any(json.loads(line)['type'] == 'loop_handoff' for line in proc.stdout.splitlines()))

    def test_dependency_request_pauses_with_the_manifest_preserved(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp)
            server.requests = []
            turns = {
                1: ('tool', 'write', {'path': 'requirements.lock', 'content': 'pytest==8.3.5\n'}),
                2: ('tool', 'setup_dependencies', {}),
            }
            server.handler = lambda turn, request: turns.get(turn, ('text', 'Finished.'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(worktree, {
                    'task_id': 'dependencies', 'description': 'Declare pytest and request setup.',
                    'feedback': [], 'dependency_setup': True,
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(len(server.requests), 2)
            events = [json.loads(line) for line in proc.stdout.splitlines()]
            self.assertTrue(events[-1]['setup_requested'])
            self.assertEqual((worktree / 'requirements.lock').read_text(), 'pytest==8.3.5\n')

    def test_reviewer_handoff_requires_all_assigned_files_and_repeated_verification(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp)
            server.requests = []
            paths = ['one.py', '_sanity_check.py', 'verify.py', 'two.py', 'other_module.py',
                     'verify.py', 'DAY.json']
            server.handler = lambda turn, request: (
                ('tool', 'write', {'path': paths[turn - 1], 'content': 'pass'})
                if turn <= len(paths) else ('text', 'Unexpected extra request'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(worktree, {
                    'task_id': 'report', 'description': 'Implement report.', 'feedback': [],
                    'owned_files': ['one.py', 'two.py'], 'allow_exec': False, 'reviewer_tests': True,
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(len(server.requests), len(paths))
            self.assertNotIn('focused checks pass', str(server.requests[0]))
            self.assertIn('The reviewer runs all checks', str(server.requests[-1]))
            self.assertTrue(json.loads(proc.stdout.splitlines()[-1])['review_ready'])
            self.assertEqual({p.name for p in worktree.iterdir()}, {'one.py', 'two.py'})

    def test_fixed_assignment_blocks_another_tasks_file(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp)
            server.requests = []
            server.handler = lambda turn, request: {
                1: ('tool', 'write', {'path': 'reconcile.py', 'content': 'pass'}),
                2: ('tool', 'write', {'path': 'report.py', 'content': 'pass'}),
            }.get(turn, ('text', 'Report complete.'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(worktree, {
                    'task_id': 'report', 'description': 'Implement report.', 'feedback': [],
                    'owned_files': ['report.py'], 'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn('Outside your assignment', proc.stdout)
            self.assertFalse((worktree / 'reconcile.py').exists())
            self.assertTrue((worktree / 'report.py').exists())

    def test_zero_discovery_guides_worker_to_unittest_testcase(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp)
            server.requests = []
            plain = 'class TestProcessor:\n    def test_one(self): pass\n'
            (worktree / 'test_processor.py').write_text(plain)
            fixed = 'import unittest\n' + plain.replace('TestProcessor:', 'TestProcessor(unittest.TestCase):')
            server.handler = lambda turn, request: (
                ('tool', 'write', {'path': 'test_processor.py', 'content': fixed})
                if turn == 2 else ('text', 'Finished tests.'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(worktree, {
                    'task_id': 'processor', 'description': 'Test the processor.', 'feedback': [],
                    'check_command': 'python3 -m unittest discover -s . -p test_processor.py -v',
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            checks = [e for e in map(json.loads, proc.stdout.splitlines()) if e['type'] == 'task_check']
            self.assertEqual([e['success'] for e in checks], [False, True])
            self.assertIn('unittest.TestCase', checks[0]['output'])
            self.assertIn('Ran 1 test', checks[1]['output'])

    def test_worker_repairs_a_failed_task_check_before_handoff(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp)
            server.requests = []
            turns = {
                1: ('tool', 'write', {'path': 'src/pricing.py', 'content': BUGGY}),
                3: ('tool', 'write', {'path': 'src/pricing.py', 'content': UPDATED}),
            }
            server.handler = lambda turn, request: turns.get(turn, ('text', 'Finished pricing.py.'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(worktree, {
                    'task_id': 'pricing', 'description': 'Implement the fee for nonempty orders.',
                    'feedback': [],
                    'check_command': 'python3 -c "from pricing import total; print(\'x\' * 20000); assert total([]) == 0"',
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            events = [json.loads(line) for line in proc.stdout.splitlines()]
            checks = [event for event in events if event['type'] == 'task_check']
            self.assertEqual([check['success'] for check in checks], [False, True])
            self.assertIn('AssertionError', checks[0]['output'])
            self.assertIn('The task check failed.', json.dumps(server.requests[2]['messages'][-1]['content']))
            self.assertTrue(events[-1]['success'])

    def test_compaction_retries_a_short_length_stop_in_the_same_worktree(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp)
            server.requests = []
            draft = BUGGY + '# Pricing notes.\n' * 700

            def reply(turn, request):
                if turn == 1:
                    return 'tool', 'write', {'path': 'pricing.py', 'content': draft}
                if turn == 2:
                    return 'length', 'I'
                if turn == 3:
                    return 'text', 'The pricing task has a partial draft in pricing.py.'
                if turn == 4:
                    return 'tool', 'edit', {
                        'path': 'pricing.py', 'oldText': draft, 'newText': UPDATED,
                    }
                return 'text', 'Finished pricing.py.'

            server.handler = reply
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(worktree, {
                    'task_id': 'pricing', 'description': 'Finish the existing pricing draft.',
                    'brief': 'Preserve the quoted total. ' * 500, 'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join(timeout=3)

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual((worktree / 'pricing.py').read_text(encoding='utf-8'), UPDATED)
            events = [json.loads(line) for line in proc.stdout.splitlines()]
            compactions = [event for event in events if event['type'] == 'compaction_end']
            self.assertEqual(len(compactions), 1)
            self.assertEqual(compactions[0]['reason'], 'overflow')
            self.assertTrue(compactions[0]['success'])
            self.assertTrue(compactions[0]['will_retry'])
            self.assertTrue(events[-1]['success'])

    def test_worker_executes_tools_from_streaming_completions(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            server.requests = []
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                root = Path(temp)
                worktree = root / 'worktree'
                worktree.mkdir()
                (root / 'outside.txt').write_text('outside file contents', encoding='utf-8')
                path = worktree / 'pricing.py'
                path.write_text(SEED, encoding='utf-8')
                proc = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Read pricing.py and add a 25-cent fee to nonempty orders.',
                    'feedback': ['An empty order must cost zero.'],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(path.read_text(encoding='utf-8'), UPDATED)
                self.assertEqual(len(server.requests), 4)
                first, second, third, fourth = server.requests
                self.assertTrue(first['stream'])
                self.assertEqual(first['model'], 'test-model')
                tool_names = {tool['function']['name'] for tool in first['tools']}
                self.assertNotIn('send_message', tool_names)
                self.assertNotIn('read_messages', tool_names)
                self.assertIn('An empty order must cost zero.', json.dumps(first['messages']))
                self.assertEqual(second['messages'][-1]['role'], 'tool')
                self.assertIn('outside the allowed worktree', second['messages'][-1]['content'])
                self.assertNotIn('outside file contents', json.dumps(server.requests))
                self.assertEqual(third['messages'][-1]['role'], 'tool')
                self.assertIn('return sum(prices)', third['messages'][-1]['content'])
                self.assertEqual(fourth['messages'][-1]['role'], 'tool')
                events = [json.loads(line) for line in proc.stdout.splitlines()]
                turns = [event for event in events if event['type'] == 'message_end']
                self.assertEqual(len(turns), 4)
                self.assertTrue(all(turn['duration_ms'] > 0 for turn in turns))
                self.assertEqual(turns[0]['generation_tokens_per_second'], 42.5)
                self.assertNotIn('generation_tokens_per_second', turns[1])
                result = events[-1]
                self.assertEqual(result['type'], 'result')
                self.assertTrue(result['success'])
                self.assertIsNone(result['session_file'])
                self.assertEqual(result['loop_redirects'], 0)
                self.assertIsNone(result['handoff'])
                self.assertEqual(result['usage'], {'prompt_tokens': 400, 'completion_tokens': 60, 'total_tokens': 460})
            finally:
                server.shutdown()
                thread.join(timeout=5.0)

    def test_session_persistence_and_resumption_across_worktrees(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            server.requests = []
            round1_turns = {
                1: ('tool', 'read', {'path': 'pricing.py'}),
                2: ('tool', 'write', {'path': 'pricing.py', 'content': BUGGY}),
            }
            server.handler = lambda turn, _req: round1_turns.get(
                turn, ('text', 'Added the 25-cent fee in round 1.'),
            )
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                root = Path(temp)
                sessions_dir = root / 'sessions'
                worktree1 = root / 'worktree-1'
                worktree1.mkdir()
                (worktree1 / 'pricing.py').write_text(SEED, encoding='utf-8')
                base_payload = {
                    'task_id': 'pricing',
                    'description': 'Read pricing.py and add a 25-cent fee to nonempty orders.',
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    'session_dir': str(sessions_dir),
                }
                proc1 = run_worker(worktree1, {**base_payload, 'feedback': []})
                self.assertEqual(proc1.returncode, 0, proc1.stdout + proc1.stderr)
                self.assertEqual((worktree1 / 'pricing.py').read_text(encoding='utf-8'), BUGGY)
                result1 = json.loads(proc1.stdout.splitlines()[-1])
                self.assertTrue(result1['success'])
                self.assertEqual(result1['turns'], 3)
                self.assertEqual(result1['usage'], {'prompt_tokens': 300, 'completion_tokens': 45, 'total_tokens': 345})
                session_file = result1['session_file']
                self.assertIsInstance(session_file, str)
                self.assertTrue(Path(session_file).is_file())
                self.assertEqual(Path(session_file).parent.resolve(), sessions_dir.resolve())

                worktree2 = root / 'worktree-2'
                worktree2.mkdir()
                (worktree2 / 'pricing.py').write_text(BUGGY, encoding='utf-8')
                server.requests = []
                round2_turns = {
                    1: ('tool', 'edit', {
                        'path': 'pricing.py',
                        'edits': [{
                            'oldText': 'return sum(prices) + 25',
                            'newText': 'return sum(prices) + (25 if prices else 0)',
                        }],
                    }),
                }
                server.handler = lambda turn, _req: round2_turns.get(
                    turn, ('text', 'Fixed empty orders to return 0.'),
                )
                proc2 = run_worker(worktree2, {
                    **base_payload,
                    'session_file': session_file,
                    'feedback': ['An empty order must cost zero.'],
                })
                self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
                self.assertEqual((worktree2 / 'pricing.py').read_text(encoding='utf-8'), UPDATED)
                self.assertEqual((worktree1 / 'pricing.py').read_text(encoding='utf-8'), BUGGY)
                self.assertEqual(len(server.requests), 2)
                resumed_messages = server.requests[0]['messages']
                serialized = json.dumps(resumed_messages)
                self.assertIn('Added the 25-cent fee in round 1.', serialized)
                self.assertIn('An empty order must cost zero.', serialized)
                last_user = [m for m in resumed_messages if m['role'] == 'user'][-1]
                last_user_text = json.dumps(last_user['content'])
                self.assertIn('refreshed worktree', last_user_text)
                self.assertIn('An empty order must cost zero.', last_user_text)
                self.assertNotIn(base_payload['description'], last_user_text)
                result2 = json.loads(proc2.stdout.splitlines()[-1])
                self.assertTrue(result2['success'])
                self.assertEqual(result2['turns'], 2)
                self.assertEqual(result2['session_file'], session_file)
                self.assertEqual(result2['usage'], {'prompt_tokens': 200, 'completion_tokens': 30, 'total_tokens': 230})
            finally:
                server.shutdown()
                thread.join(timeout=5.0)

    def test_loop_redirect_and_handoff_before_max_turns(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            server.requests = []
            server.handler = lambda _turn, _req: ('tool', 'read', {'path': 'pricing.py'})
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                root = Path(temp)
                worktree = root / 'worktree'
                worktree.mkdir()
                (worktree / 'pricing.py').write_text(SEED, encoding='utf-8')
                proc = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Update pricing.py.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    'max_turns': 10, 'loop_redirect_after': 2, 'loop_abort_after': 4,
                })
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertEqual(len(server.requests), 5)
                events = [json.loads(line) for line in proc.stdout.splitlines()]
                redirects = [event for event in events if event['type'] == 'loop_redirect']
                handoffs = [event for event in events if event['type'] == 'loop_handoff']
                self.assertEqual(redirects, [{'type': 'loop_redirect', 'turn': 3, 'no_progress_turns': 2}])
                self.assertEqual(len(handoffs), 1)
                self.assertEqual(handoffs[0]['turn'], 5)
                self.assertIn('read', handoffs[0]['reason'])
                self.assertIn('pricing.py', handoffs[0]['reason'])

                self.assertNotIn('Stop repeating identical tool calls', json.dumps(server.requests[2]['messages']))
                self.assertIn('Stop repeating identical tool calls', json.dumps(server.requests[3]['messages']))

                result = events[-1]
                self.assertEqual(result['type'], 'result')
                self.assertFalse(result['success'])
                self.assertEqual(result['turns'], 5)
                self.assertEqual(result['loop_redirects'], 1)
                self.assertEqual(result['handoff'], handoffs[0]['reason'])
                self.assertEqual(result['error'], handoffs[0]['reason'])
                self.assertEqual(result['usage'], {'prompt_tokens': 500, 'completion_tokens': 75, 'total_tokens': 575})
            finally:
                server.shutdown()
                thread.join(timeout=5.0)

    def test_office_tools_send_and_read_messages(self):
        with (
            TemporaryDirectory() as temp,
            HTTPServer(('127.0.0.1', 0), FakeCompletions) as server,
            HTTPServer(('127.0.0.1', 0), FakeOffice) as office,
        ):
            server.requests = []
            turns = {
                1: ('tool', 'send_message', {
                    'to': 'architect', 'kind': 'question', 'text': 'What should empty orders cost?',
                }),
                2: ('tool', 'read_messages', {}),
                3: ('tool', 'read_messages', {}),
                4: ('tool', 'write', {'path': 'pricing.py', 'content': UPDATED}),
            }
            server.handler = lambda turn, _req: turns.get(turn, ('text', 'Updated pricing.py after checking with the team.'))
            office.posts = []
            office.gets = []
            office.post_reply = {
                'ok': True,
                'reply': {'author': 'architect', 'kind': 'chat', 'text': 'Empty orders must return 0.'},
                'unread': [],
            }
            office.inbox = [[{'author': 'reviewer', 'kind': 'chat', 'text': 'Keep total() pure.'}]]
            server_thread = Thread(target=server.serve_forever, daemon=True)
            office_thread = Thread(target=office.serve_forever, daemon=True)
            server_thread.start()
            office_thread.start()
            try:
                worktree = Path(temp) / 'worktree'
                worktree.mkdir()
                path = worktree / 'pricing.py'
                path.write_text(SEED, encoding='utf-8')
                proc = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Update pricing.py for empty orders.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    'agent_id': 'coder-1',
                    'office_url': f'http://127.0.0.1:{office.server_port}',
                    'teammates': ['architect', 'reviewer'],
                })
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(path.read_text(encoding='utf-8'), UPDATED)
                self.assertEqual(len(server.requests), 5)
                tool_names = {tool['function']['name'] for tool in server.requests[0]['tools']}
                self.assertIn('send_message', tool_names)
                self.assertIn('read_messages', tool_names)
                first_prompt = json.dumps(server.requests[0]['messages'])
                self.assertIn('coder-1', first_prompt)
                self.assertIn('architect, reviewer', first_prompt)

                self.assertEqual(office.posts, [{
                    'author': 'coder-1',
                    'to': 'architect',
                    'kind': 'question',
                    'text': 'What should empty orders cost?',
                    'task_id': 'pricing',
                }])
                self.assertEqual(office.gets, ['/messages?agent=coder-1', '/messages?agent=coder-1'])

                self.assertEqual(server.requests[1]['messages'][-1]['role'], 'tool')
                self.assertIn('Sent question message to architect.', server.requests[1]['messages'][-1]['content'])
                self.assertIn('Empty orders must return 0.', server.requests[1]['messages'][-1]['content'])
                self.assertEqual(server.requests[2]['messages'][-1]['role'], 'tool')
                self.assertIn('[reviewer (chat)]: Keep total() pure.', server.requests[2]['messages'][-1]['content'])
                self.assertEqual(server.requests[3]['messages'][-1]['role'], 'tool')
                self.assertIn('No unread messages.', server.requests[3]['messages'][-1]['content'])

                result = json.loads(proc.stdout.splitlines()[-1])
                self.assertTrue(result['success'])
                self.assertEqual(result['turns'], 5)
                self.assertEqual(result['usage'], {'prompt_tokens': 500, 'completion_tokens': 75, 'total_tokens': 575})

                bad = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Update pricing.py.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    'agent_id': 'coder-1',
                    'office_url': 'http://example.com:8080',
                })
                self.assertEqual(bad.returncode, 1)
                bad_result = json.loads(bad.stdout.splitlines()[-1])
                self.assertFalse(bad_result['success'])
                self.assertIn('loopback', bad_result['error'])
                self.assertEqual(bad_result['usage'], {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0})
            finally:
                server.shutdown()
                office.shutdown()
                server_thread.join(timeout=5.0)
                office_thread.join(timeout=5.0)

    def test_run_command_executes_in_worktree_times_out_and_respects_allow_exec(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            server.requests = []
            turns = {
                1: ('tool', 'run_command', {
                    'command': 'python3 -c "import pricing; print(pricing.total([100, 250]))"',
                }),
                2: ('tool', 'run_command', {
                    'command': "python3 -c \"assert False, 'bad total'\"",
                }),
                3: ('tool', 'run_command', {
                    'command': 'python3 -c "import os, time; f = open(\'hang.pid\', \'w\'); f.write(str(os.getpid())); f.close(); time.sleep(10)"',
                }),
                4: ('tool', 'run_command', {
                    'command': 'python3 -c "print(\'x\' * 20000)"',
                }),
            }
            server.handler = lambda turn, _req: turns.get(turn, ('text', 'Ran checks in worktree.'))
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                worktree = Path(temp) / 'worktree'
                worktree.mkdir()
                (worktree / 'pricing.py').write_text(SEED, encoding='utf-8')
                base_payload = {
                    'task_id': 'pricing',
                    'description': 'Verify pricing.py with run_command.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                }
                started = time.monotonic()
                proc = run_worker(worktree, {**base_payload, 'exec_timeout_ms': 300})
                elapsed = time.monotonic() - started
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertLess(elapsed, 5.0)
                self.assertFalse((worktree / '__pycache__').exists())

                self.assertEqual(len(server.requests), 5)
                tool_names = {tool['function']['name'] for tool in server.requests[0]['tools']}
                self.assertIn('run_command', tool_names)
                self.assertIn('run_command', json.dumps(server.requests[0]['messages'][0]))

                ok_msg = server.requests[1]['messages'][-1]
                self.assertEqual(ok_msg['role'], 'tool')
                self.assertIn('Exit code: 0', ok_msg['content'])
                self.assertIn('350', ok_msg['content'])

                fail_msg = server.requests[2]['messages'][-1]
                self.assertEqual(fail_msg['role'], 'tool')
                self.assertIn('Exit code: 1', fail_msg['content'])
                self.assertIn('bad total', fail_msg['content'])

                timeout_msg = server.requests[3]['messages'][-1]
                self.assertEqual(timeout_msg['role'], 'tool')
                self.assertIn('Command timed out after 0.3s.', timeout_msg['content'])
                pid_file = worktree / 'hang.pid'
                self.assertTrue(pid_file.is_file())
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(pid_file.read_text(encoding='utf-8')), 0)

                big_msg = server.requests[4]['messages'][-1]
                self.assertEqual(big_msg['role'], 'tool')
                self.assertLessEqual(len(big_msg['content']), 8000)
                self.assertTrue(big_msg['content'].endswith('\n...[truncated]'))

                events = [json.loads(line) for line in proc.stdout.splitlines()]
                tool_ends = [e for e in events if e['type'] == 'tool_execution_end']
                self.assertEqual([e['result']['details'] for e in tool_ends], [
                    {'exit_code': 0, 'timed_out': False},
                    {'exit_code': 1, 'timed_out': False},
                    {'exit_code': None, 'timed_out': True},
                    {'exit_code': 0, 'timed_out': False},
                ])
                self.assertTrue(events[-1]['success'])

                server.requests = []
                server.handler = lambda _turn, _req: ('text', 'Done without exec.')
                no_exec = run_worker(worktree, {**base_payload, 'allow_exec': False})
                self.assertEqual(no_exec.returncode, 0, no_exec.stdout + no_exec.stderr)
                no_exec_tools = {tool['function']['name'] for tool in server.requests[0]['tools']}
                self.assertNotIn('run_command', no_exec_tools)
                self.assertNotIn('run_command', json.dumps(server.requests[0]['messages'][0]))

                bad_exec = run_worker(worktree, {**base_payload, 'allow_exec': 'yes'})
                self.assertEqual(bad_exec.returncode, 1)
                self.assertIn('allow_exec', json.loads(bad_exec.stdout.splitlines()[-1])['error'])

                bad_timeout = run_worker(worktree, {**base_payload, 'exec_timeout_ms': 0})
                self.assertEqual(bad_timeout.returncode, 1)
                self.assertIn('exec_timeout_ms', json.loads(bad_timeout.stdout.splitlines()[-1])['error'])
            finally:
                server.shutdown()
                thread.join(timeout=5.0)

    def test_bwrap_isolation_brief_and_stuck_detection(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            root = Path(temp)
            worktree = root / 'worktree'
            worktree.mkdir()
            (worktree / 'pricing.py').write_text(SEED, encoding='utf-8')
            (worktree / '.git').write_text('gitdir: /host/repo/.git/worktrees/pricing\n', encoding='utf-8')
            outside = root / 'outside-secret.txt'
            outside.write_text('TOP_SECRET', encoding='utf-8')

            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                # 1. Brief forwarding + context_tokens reporting + bwrap worktree isolation + persistent /tmp
                server.requests = []
                bwrap_cmd = f'python3 -c "import os; open(\'/tmp/persist.txt\', \'w\').write(\'ok\'); print(os.path.exists({str(outside)!r}), repr(open(\'.git\').read()))"'
                bwrap_cmd_2 = 'python3 -c "print(\'TMP=\' + open(\'/tmp/persist.txt\').read())"'
                server.handler = lambda turn, _req: (
                    ('tool', 'run_command', {'command': bwrap_cmd})
                    if turn == 1 else ('tool', 'run_command', {'command': bwrap_cmd_2})
                    if turn == 2 else ('text', 'Checked environment.')
                )
                proc = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Check environment.',
                    'brief': 'Build pricing module cleanly.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn('Build pricing module cleanly.', json.dumps(server.requests[0]['messages']))
                res = json.loads(proc.stdout.splitlines()[-1])
                self.assertGreater(res['context_tokens'], 0)
                tool_out = server.requests[1]['messages'][-1]['content']
                tmp_out = server.requests[2]['messages'][-1]['content']
                self.assertIn('TMP=ok', tmp_out)
                if shutil.which('bwrap'):
                    probe = subprocess.run(
                        ['bwrap', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
                         '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--', '/bin/true'],
                        capture_output=True,
                    )
                    if probe.returncode == 0:
                        self.assertIn("False ''", tool_out)

                # 2. Consecutive all-error turns on edit steer to write/read then abort
                server.requests = []
                server.handler = lambda turn, _req: (
                    'tool', 'edit',
                    {'path': 'pricing.py', 'edits': [{'oldText': f'MISSING_{turn}', 'newText': 'x'}]},
                )
                err_proc = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Edit pricing.py.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    'max_turns': 10, 'error_redirect_after': 2, 'error_abort_after': 4,
                })
                self.assertEqual(err_proc.returncode, 1)
                err_events = [json.loads(line) for line in err_proc.stdout.splitlines()]
                self.assertEqual([e for e in err_events if e['type'] == 'loop_redirect'],
                                 [{'type': 'loop_redirect', 'turn': 2, 'consecutive_error_turns': 2}])
                self.assertIn('use write to rewrite the file cleanly', json.dumps(server.requests[2]['messages']))
                self.assertEqual(err_events[-1]['turns'], 4)
                self.assertIn('4 consecutive turns of failing tool calls (edit)', err_events[-1]['handoff'])

                # 3. Prolonged turns without edit/write steer then abort even when outputs differ
                server.requests = []
                server.handler = lambda turn, _req: (
                    'tool', 'run_command', {'command': f'python3 -c "print(\'probe-{turn}\')"'}
                )
                stall_proc = run_worker(worktree, {
                    'task_id': 'pricing',
                    'description': 'Implement pricing.py.',
                    'feedback': [],
                    'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    'max_turns': 10, 'stall_redirect_after': 2, 'stall_abort_after': 4,
                })
                self.assertEqual(stall_proc.returncode, 1)
                stall_events = [json.loads(line) for line in stall_proc.stdout.splitlines()]
                self.assertEqual([e for e in stall_events if e['type'] == 'loop_redirect'],
                                 [{'type': 'loop_redirect', 'turn': 2, 'turns_without_edit': 2}])
                self.assertIn('without editing any files', json.dumps(server.requests[2]['messages']))
                self.assertEqual(stall_events[-1]['turns'], 4)
                self.assertIn('4 consecutive turns without editing any files', stall_events[-1]['handoff'])
            finally:
                server.shutdown()
                thread.join(timeout=5.0)

    def test_run_command_fails_closed_without_bwrap_unless_opted_in(self):
        with TemporaryDirectory() as temp, HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            worktree = Path(temp) / 'worktree'
            worktree.mkdir()
            (worktree / 'pricing.py').write_text(SEED, encoding='utf-8')
            base_payload = {
                'task_id': 'pricing',
                'description': 'Run a check in the worktree.',
                'feedback': [],
                'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
            }
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                server.requests = []
                server.handler = lambda turn, _req: (
                    ('tool', 'run_command', {'command': 'python3 -c "print(123)"'})
                    if turn == 1 else ('text', 'Done.')
                )
                no_bwrap_env = {**os.environ, 'HOUSE_BWRAP_BIN': '/nonexistent/bwrap'}
                no_bwrap_env.pop('HOUSE_ALLOW_UNSANDBOXED_EXEC', None)
                blocked = run_worker(worktree, base_payload, env=no_bwrap_env)
                self.assertEqual(blocked.returncode, 1)
                self.assertEqual(len(server.requests), 1)
                blocked_res = json.loads(blocked.stdout.splitlines()[-1])
                self.assertFalse(blocked_res['success'])
                self.assertIn('Worker environment cannot start:', blocked_res['error'])
                self.assertIn('HOUSE_ALLOW_UNSANDBOXED_EXEC=1', blocked_res['error'])

                server.requests = []
                opted_in_env = {**no_bwrap_env, 'HOUSE_ALLOW_UNSANDBOXED_EXEC': '1'}
                allowed = run_worker(worktree, base_payload, env=opted_in_env)
                self.assertEqual(allowed.returncode, 0, allowed.stdout + allowed.stderr)
                self.assertIn('123', server.requests[1]['messages'][-1]['content'])
                self.assertIn('HOUSE_ALLOW_UNSANDBOXED_EXEC=1', allowed.stderr)
            finally:
                server.shutdown()
                thread.join(timeout=5.0)
