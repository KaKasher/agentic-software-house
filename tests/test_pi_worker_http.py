from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import unittest


ROOT = Path(__file__).resolve().parents[1]
SEED = 'def total(prices):\n    return sum(prices)\n'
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
        tools = {
            1: ('read', {'path': '../outside.txt'}),
            2: ('read', {'path': 'pricing.py'}),
            3: ('write', {'path': 'pricing.py', 'content': UPDATED}),
        }
        if turn in tools:
            name, arguments = tools[turn]
            delta = {'tool_calls': [{'index': 0, 'id': f'call_{turn}', 'type': 'function',
                                     'function': {'name': name, 'arguments': json.dumps(arguments)}}]}
            reason = 'tool_calls'
        else:
            delta = {'content': 'Implemented the fee for nonempty orders.'}
            reason = 'stop'
        chunks = []
        for data, finish in [({'role': 'assistant'}, None), (delta, None), ({}, reason)]:
            chunks.append({'id': f'reply_{turn}', 'object': 'chat.completion.chunk',
                           'created': 1, 'model': request['model'],
                           'choices': [{'index': 0, 'delta': data, 'finish_reason': finish}]})
        sse = ''.join(f'data: {json.dumps(chunk)}\n\n' for chunk in chunks) + 'data: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        self.wfile.write(sse.encode('utf-8'))


@unittest.skipUnless(os.environ.get('HOUSE_TEST_PI_HTTP') == '1',
                     'set HOUSE_TEST_PI_HTTP=1 after installing the Pi harness dependencies')
class PiWorkerHTTPTests(unittest.TestCase):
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
                proc = subprocess.run(
                    ['node', str(ROOT / 'harness/pi/worker.mjs')], cwd=worktree,
                    input=json.dumps({
                        'task_id': 'pricing',
                        'description': 'Read pricing.py and add a 25-cent fee to nonempty orders.',
                        'feedback': ['An empty order must cost zero.'],
                        'base_url': f'http://127.0.0.1:{server.server_port}/v1',
                        'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                    }), capture_output=True, text=True, timeout=30,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(path.read_text(encoding='utf-8'), UPDATED)
                self.assertEqual(len(server.requests), 4)
                first, second, third, fourth = server.requests
                self.assertTrue(first['stream'])
                self.assertEqual(first['model'], 'test-model')
                self.assertIn('An empty order must cost zero.', json.dumps(first['messages']))
                self.assertEqual(second['messages'][-1]['role'], 'tool')
                self.assertIn('outside the allowed worktree', second['messages'][-1]['content'])
                self.assertNotIn('outside file contents', json.dumps(server.requests))
                self.assertEqual(third['messages'][-1]['role'], 'tool')
                self.assertIn('return sum(prices)', third['messages'][-1]['content'])
                self.assertEqual(fourth['messages'][-1]['role'], 'tool')
                result = json.loads(proc.stdout.splitlines()[-1])
                self.assertEqual(result['type'], 'result')
                self.assertTrue(result['success'])
            finally:
                server.shutdown()
                thread.join()
