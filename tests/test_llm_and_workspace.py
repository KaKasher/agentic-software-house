from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
import threading
import unittest

from house.llm import Endpoint, LLMError, chat_json, normalize_base_url
from house.workspace import Workspace, snapshot_tree


@contextmanager
def mock_server(responder):
    captured = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', 0))
            body = self.rfile.read(length)
            captured.append({
                'path': self.path,
                'headers': dict(self.headers.items()),
                'body': json.loads(body.decode('utf-8')),
            })
            status, payload = responder(captured[-1])
            raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode('utf-8')
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except OSError:
                pass

        def log_message(self, format, *args):
            pass

    server = HTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = server.server_address
        yield f'http://{host}:{port}', captured
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class LLMTests(unittest.TestCase):
    def test_normalize_base_url_valid(self):
        cases = [
            ('http://127.0.0.1:8080', 'http://127.0.0.1:8080/v1'),
            ('http://127.0.0.1:8080/', 'http://127.0.0.1:8080/v1'),
            ('http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/v1'),
            ('http://127.0.0.1:8080/v1/', 'http://127.0.0.1:8080/v1'),
            ('https://api.example.com', 'https://api.example.com/v1'),
            ('https://api.example.com/proxy/v1/', 'https://api.example.com/proxy/v1'),
            ('http://[::1]:8080/v1', 'http://[::1]:8080/v1'),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(normalize_base_url(raw), expected)

    def test_normalize_base_url_invalid(self):
        cases = [
            '',
            'http://127.0.0.1:8080 ',
            ' http://127.0.0.1:8080',
            'http://127.0.0.1:8080\n',
            'ftp://127.0.0.1:8080',
            'http:///v1',
            'http://127.0.0.1:0',
            'http://127.0.0.1:99999',
            'http://127.0.0.1:abc',
            'http://127.0.0.1:',
            'http://user:pass@127.0.0.1:8080',
            'http://user@127.0.0.1:8080',
            'http://:pass@127.0.0.1:8080',
            'http://127.0.0.1:8080?x=1',
            'http://127.0.0.1:8080?',
            'http://127.0.0.1:8080#frag',
            'http://127.0.0.1:8080#',
            'http://127.0.0.1:8080/v2',
            'http://127.0.0.1:8080/av1',
            'http://127.0.0.1:8080/v1/chat/completions',
        ]
        for raw in cases:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    normalize_base_url(raw)

    def test_chat_json_valid_response_and_request_shape(self):
        schema = {
            'type': 'object',
            'properties': {'ok': {'type': 'boolean'}},
            'required': ['ok'],
            'additionalProperties': False,
        }
        messages = [{'role': 'user', 'content': 'ping'}]

        def responder(_req):
            return 200, {
                'choices': [{
                    'finish_reason': 'stop',
                    'message': {'role': 'assistant', 'content': '{"ok": true}'},
                }],
            }

        with mock_server(responder) as (base_url, captured):
            endpoint = Endpoint(base_url=base_url, model='local-model', max_tokens=512, timeout=5.0)
            result = chat_json(endpoint, messages, 'ping_schema', schema, temperature=0.2)

        self.assertEqual(result, {'ok': True})
        self.assertEqual(len(captured), 1)
        req = captured[0]
        self.assertEqual(req['path'], '/v1/chat/completions')
        self.assertEqual(req['headers']['Authorization'], 'Bearer local')
        self.assertEqual(req['headers']['Content-Type'], 'application/json')
        self.assertEqual(req['body'], {
            'model': 'local-model',
            'messages': messages,
            'max_tokens': 512,
            'temperature': 0.2,
            'stream': False,
            'response_format': {
                'type': 'json_schema',
                'json_schema': {'name': 'ping_schema', 'strict': True, 'schema': schema},
            },
        })

    def test_chat_json_http_500_includes_bounded_body(self):
        huge_error = ('boom ' * 500).encode('utf-8')
        with mock_server(lambda _req: (500, huge_error)) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError) as ctx:
                chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})
        message = str(ctx.exception)
        self.assertIn('500', message)
        self.assertIn('boom', message)
        self.assertLess(len(message), 1300)

    def test_chat_json_malformed_response_and_content_json(self):
        with mock_server(lambda _req: (200, b'not json at all')) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError) as ctx:
                chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})
        self.assertIn('Malformed JSON', str(ctx.exception))

        bad_content = {
            'choices': [{
                'finish_reason': 'length',
                'message': {'role': 'assistant', 'content': '{"truncated": '},
            }],
        }
        with mock_server(lambda _req: (200, bad_content)) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError) as ctx:
                chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})
        self.assertIn('length', str(ctx.exception))

    def test_chat_json_empty_content_mentions_finish_reason(self):
        for content in ('', '   ', None):
            payload = {
                'choices': [{
                    'finish_reason': 'length',
                    'message': {'role': 'assistant', 'content': content},
                }],
            }
            with self.subTest(content=content):
                with mock_server(lambda _req, p=payload: (200, p)) as (base_url, _):
                    endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
                    with self.assertRaises(LLMError) as ctx:
                        chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})
                self.assertIn('length', str(ctx.exception))

    def test_chat_json_rejects_non_object_json(self):
        for content in ('[1, 2, 3]', '"text"', '42', 'null'):
            payload = {
                'choices': [{
                    'finish_reason': 'stop',
                    'message': {'role': 'assistant', 'content': content},
                }],
            }
            with self.subTest(content=content):
                with mock_server(lambda _req, p=payload: (200, p)) as (base_url, _):
                    endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
                    with self.assertRaises(LLMError) as ctx:
                        chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})
                self.assertIn('JSON object', str(ctx.exception))

    def test_chat_json_connection_and_timeout_errors(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            unused_port = sock.getsockname()[1]
        endpoint = Endpoint(base_url=f'http://127.0.0.1:{unused_port}', model='m', timeout=2.0)
        with self.assertRaises(LLMError):
            chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})

        release = threading.Event()

        def slow(_req):
            release.wait(timeout=2.0)
            return 200, {'choices': [{'finish_reason': 'stop', 'message': {'content': '{}'}}]}

        with mock_server(slow) as (base_url, _):
            try:
                slow_endpoint = Endpoint(base_url=base_url, model='m', timeout=0.1)
                with self.assertRaises(LLMError):
                    chat_json(slow_endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'})
            finally:
                release.set()


class WorkspaceHelperTests(unittest.TestCase):
    def test_task_diff_files_and_candidate_diff(self):
        with TemporaryDirectory() as root:
            source = Path(root) / 'seed'
            source.mkdir()
            (source / 'base.txt').write_text('seed\n', encoding='utf-8')
            workspace = Workspace(source, Path(root) / 'run')

            self.assertEqual(workspace.candidate_diff(), '')

            # First task creates a file and edits base.txt
            p1 = workspace.start_task('t1', [])
            (p1 / 'base.txt').write_text('updated by t1\n', encoding='utf-8')
            (p1 / 'sub').mkdir()
            (p1 / 'sub' / 'with space.txt').write_text('hello\n', encoding='utf-8')
            c1 = workspace.commit_task('t1')

            self.assertEqual(workspace.task_files('t1', c1), ['base.txt', 'sub/with space.txt'])
            diff1 = workspace.task_diff('t1', c1)
            self.assertIn('updated by t1', diff1)
            self.assertIn('with space.txt', diff1)

            # Dependent task should only report its own changes, not t1's
            p2 = workspace.start_task('t2', [('t1', c1)])
            self.assertEqual((p2 / 'base.txt').read_text(encoding='utf-8'), 'updated by t1\n')
            (p2 / 'dep_out.txt').write_text('from t2\n' * 30, encoding='utf-8')
            c2 = workspace.commit_task('t2')

            self.assertEqual(workspace.task_files('t2', c2), ['dep_out.txt'])
            diff2 = workspace.task_diff('t2', c2)
            self.assertIn('dep_out.txt', diff2)
            self.assertNotIn('with space.txt', diff2)

            bounded_diff2 = workspace.task_diff('t2', c2, max_chars=80)
            self.assertLessEqual(len(bounded_diff2), 80)
            self.assertTrue(bounded_diff2.endswith('\n...[truncated]'))

            # No-op task with dependency reports empty diff and no files
            workspace.start_task('noop', [('t1', c1)])
            c_noop = workspace.commit_task('noop')
            self.assertEqual(workspace.task_files('noop', c_noop), [])
            self.assertEqual(workspace.task_diff('noop', c_noop), '')

            # Candidate diff reflects all integrated tasks and supports truncation
            workspace.integrate([('t1', c1), ('t2', c2), ('noop', c_noop)])
            full_candidate = workspace.candidate_diff()
            self.assertIn('updated by t1', full_candidate)
            self.assertIn('dep_out.txt', full_candidate)
            bounded_candidate = workspace.candidate_diff(max_chars=100)
            self.assertLessEqual(len(bounded_candidate), 100)
            self.assertTrue(bounded_candidate.endswith('\n...[truncated]'))

    def test_snapshot_tree_empty_and_skipped_only(self):
        with TemporaryDirectory() as root:
            empty = Path(root) / 'empty'
            empty.mkdir()
            self.assertEqual(snapshot_tree(empty), '(empty repository)')

            (empty / '.git').mkdir()
            (empty / '.git' / 'HEAD').write_text('ref: refs/heads/main\n', encoding='utf-8')
            (empty / '__pycache__').mkdir()
            (empty / '__pycache__' / 'mod.pyc').write_bytes(b'\x00\x01')
            (empty / 'dangling').symlink_to(empty / 'missing')
            self.assertEqual(snapshot_tree(empty), '(empty repository)')

    def test_snapshot_tree_sorting_filtering_and_binary(self):
        with TemporaryDirectory() as root:
            base = Path(root) / 'tree'
            base.mkdir()
            (base / 'z.txt').write_text('last', encoding='utf-8')
            (base / 'a').mkdir()
            (base / 'a' / 'inner.py').write_text('x = 1\n', encoding='utf-8')
            (base / 'a.py').write_text('y = 2\n', encoding='utf-8')
            (base / 'raw.bin').write_bytes(b'\xff\xfe\xfd\x00\x01')
            (base / 'nul.bin').write_bytes(b'abc\x00def')

            # Entries that must be skipped (including worktree-style .git file)
            (base / '.git').write_text('gitdir: /somewhere\n', encoding='utf-8')
            (base / '__pycache__').mkdir()
            (base / '__pycache__' / 'a.pyc').write_bytes(b'compiled')
            (base / 'link.py').symlink_to(base / 'a.py')
            outside = Path(root) / 'outside'
            outside.mkdir()
            (outside / 'secret.txt').write_text('secret', encoding='utf-8')
            (base / 'dir_link').symlink_to(outside)
            if hasattr(os, 'mkfifo'):
                os.mkfifo(base / 'named_pipe')

            snap = snapshot_tree(base)
            self.assertNotIn('.git', snap)
            self.assertNotIn('__pycache__', snap)
            self.assertNotIn('link.py', snap)
            self.assertNotIn('secret.txt', snap)
            self.assertNotIn('named_pipe', snap)

            self.assertIn('(binary, 5 bytes)', snap)
            self.assertIn('(binary, 7 bytes)', snap)

            # Verify strict sorted relative-path order: a.py < a/inner.py < nul.bin < raw.bin < z.txt
            positions = [snap.index(f'--- {name} ---') for name in (
                'a.py', 'a/inner.py', 'nul.bin', 'raw.bin', 'z.txt',
            )]
            self.assertEqual(positions, sorted(positions))

    def test_snapshot_tree_bounds(self):
        with TemporaryDirectory() as root:
            base = Path(root) / 'bounded'
            base.mkdir()
            for index in range(5):
                (base / f'f{index}.txt').write_text(f'line {index}\n' * 10, encoding='utf-8')

            by_files = snapshot_tree(base, max_files=2, max_bytes=32000)
            self.assertIn('f0.txt', by_files)
            self.assertIn('f1.txt', by_files)
            self.assertNotIn('f2.txt', by_files)
            self.assertTrue(by_files.endswith('\n...[truncated]'))

            by_bytes = snapshot_tree(base, max_files=40, max_bytes=120)
            self.assertLessEqual(len(by_bytes.encode('utf-8')), 120)
            self.assertTrue(by_bytes.endswith('\n...[truncated]'))

            # Multibyte UTF-8 file larger than budget stays valid UTF-8 and bounded
            utf8_dir = Path(root) / 'utf8'
            utf8_dir.mkdir()
            (utf8_dir / 'unicode.txt').write_text('é' * 5000, encoding='utf-8')
            utf8_snap = snapshot_tree(utf8_dir, max_bytes=99)
            self.assertLessEqual(len(utf8_snap.encode('utf-8')), 99)
            self.assertIn('unicode.txt', utf8_snap)
            self.assertNotIn('(binary', utf8_snap)
            self.assertTrue(utf8_snap.endswith('\n...[truncated]'))


if __name__ == '__main__':
    unittest.main()
