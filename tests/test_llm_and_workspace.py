import os
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest

from house.llm import Endpoint, LLMError, chat_json, chat_text, normalize_base_url
from house.workspace import Workspace, snapshot_tree
from tests.helpers import free_port, mock_json_server as mock_server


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
                    'message': {
                        'role': 'assistant',
                        'reasoning_content': 'Checking ok flag.',
                        'content': '{"ok": true}',
                    },
                }],
            }

        traces = []
        with mock_server(responder) as (base_url, captured):
            endpoint = Endpoint(base_url=base_url, model='local-model', max_tokens=512, timeout=5.0)
            result = chat_json(endpoint, messages, 'ping_schema', schema, temperature=0.2,
                               on_trace=traces.append)
            no_timeout_ep = Endpoint(base_url=base_url, model='local-model', timeout=None)
            self.assertEqual(chat_json(no_timeout_ep, messages, 'ping_schema', schema), {'ok': True})

        self.assertEqual(result, {'ok': True})
        self.assertEqual(len(traces), 1)
        self.assertEqual(traces[0]['reasoning'], 'Checking ok flag.')
        self.assertEqual(traces[0]['parsed'], {'ok': True})
        self.assertEqual(traces[0]['finish_reason'], 'stop')
        self.assertEqual(traces[0]['messages'], messages)
        self.assertEqual(len(captured), 2)
        self.assertEqual(captured[1]['body']['max_tokens'], 8192)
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

    def test_chat_json_http_400_falls_back_to_tool_call(self):
        schema = {
            'type': 'object',
            'properties': {'approved': {'type': 'boolean'}},
            'required': ['approved'],
            'additionalProperties': False,
        }

        def responder(req):
            if 'response_format' in req['body']:
                return 400, {'error': {'message': 'Failed to initialize samplers: std::exception'}}
            return 200, {
                'choices': [{
                    'finish_reason': 'tool_calls',
                    'message': {
                        'role': 'assistant', 'content': '',
                        'reasoning_content': 'Approving diff.',
                        'tool_calls': [{'type': 'function', 'function': {
                            'name': 'peer_review', 'arguments': '{"approved": true}',
                        }}],
                    },
                }],
            }

        fallback_traces = []
        with mock_server(responder) as (base_url, captured):
            endpoint = Endpoint(base_url=base_url, model='nanbeige', timeout=5.0)
            result = chat_json(endpoint, [{'role': 'user', 'content': 'review'}],
                               'peer_review', schema, on_trace=fallback_traces.append)
        self.assertEqual(result, {'approved': True})
        self.assertEqual(len(captured), 2)
        self.assertEqual(len(fallback_traces), 1)
        self.assertEqual(fallback_traces[0]['fallback'], 'tool_call')
        self.assertEqual(fallback_traces[0]['reasoning'], 'Approving diff.')
        self.assertEqual(fallback_traces[0]['parsed'], {'approved': True})
        self.assertIn('response_format', captured[0]['body'])
        self.assertEqual(captured[1]['body']['tool_choice'],
                         {'type': 'function', 'function': {'name': 'peer_review'}})

        # Also handles fallback reply emitted as fenced JSON in message.content instead of tool_calls
        def content_responder(req):
            if 'response_format' in req['body']:
                return 400, {'error': {'message': 'Failed to initialize samplers'}}
            return 200, {
                'choices': [{
                    'finish_reason': 'stop',
                    'message': {'role': 'assistant', 'content': 'Here is my review:\n```json\n{"approved": false}\n```'},
                }],
            }

        with mock_server(content_responder) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='nanbeige', timeout=5.0)
            result2 = chat_json(endpoint, [{'role': 'user', 'content': 'review'}], 'peer_review', schema)
        self.assertEqual(result2, {'approved': False})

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
                'message': {'role': 'assistant', 'reasoning_content': 'ran out', 'content': '{"truncated": '},
            }],
        }
        err_traces = []
        with mock_server(lambda _req: (200, bad_content)) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError) as ctx:
                chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 's', {'type': 'object'},
                          on_trace=err_traces.append)
        self.assertIn('length', str(ctx.exception))
        self.assertEqual(len(err_traces), 1)
        self.assertEqual(err_traces[0]['reasoning'], 'ran out')
        self.assertEqual(err_traces[0]['finish_reason'], 'length')
        self.assertIn('Malformed JSON', err_traces[0]['error'])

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
        unused_port = free_port()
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

    def test_persistent_worktree_preserves_round_one_code_and_sanitizes_paths(self):
        with TemporaryDirectory() as root:
            source = Path(root) / 'seed'
            source.mkdir()
            (source / 'base.txt').write_text('seed\n', encoding='utf-8')
            workspace = Workspace(source, Path(root) / 'run')

            p1 = workspace.start_task('pricing', [])
            self.assertEqual(p1.parent, (workspace.output / 'worktrees').resolve())
            self.assertEqual(p1.name, 'pricing')
            (p1 / 'pricing.py').write_text('def total():\n    return 1\n', encoding='utf-8')
            workspace.commit_task('pricing')

            p2 = workspace.start_task('pricing', [])
            self.assertEqual(p2, p1)
            self.assertEqual((p2 / 'pricing.py').read_text(encoding='utf-8'),
                             'def total():\n    return 1\n')
            (p2 / 'pricing.py').write_text('def total():\n    return 2\n', encoding='utf-8')
            c2 = workspace.commit_task('pricing')
            diff = workspace.task_diff('pricing', c2)
            self.assertIn('-    return 1', diff)
            self.assertIn('+    return 2', diff)

            # Colliding and traversal-like task IDs stay isolated under worktrees/
            paths = [workspace.start_task(tid, []) for tid in ('a/b', 'a:b', '../../escape', '...')]
            self.assertEqual(len(set(paths)), len(paths))
            for wt in paths:
                self.assertEqual(wt.parent, (workspace.output / 'worktrees').resolve())

    def test_dependent_task_merges_updated_dep_without_remerging_unchanged_dep(self):
        with TemporaryDirectory() as root:
            source = Path(root) / 'seed'
            source.mkdir()
            (source / 'seed.txt').write_text('seed\n', encoding='utf-8')
            workspace = Workspace(source, Path(root) / 'run')

            # Round 1: two independent deps and one dependent task
            pa = workspace.start_task('dep_a', [])
            (pa / 'a.py').write_text('A = 1\n', encoding='utf-8')
            c_a1 = workspace.commit_task('dep_a')

            pb = workspace.start_task('dep_b', [])
            (pb / 'b.py').write_text('B = 1\n', encoding='utf-8')
            c_b1 = workspace.commit_task('dep_b')

            pc1 = workspace.start_task('child', [('dep_a', c_a1), ('dep_b', c_b1)])
            (pc1 / 'child.py').write_text('C = 1\n', encoding='utf-8')
            c_child1 = workspace.commit_task('child')

            # Round 2: dep_a changes, dep_b stays at c_b1
            pa2 = workspace.start_task('dep_a', [])
            self.assertEqual(pa2, pa)
            (pa2 / 'a.py').write_text('A = 2\n', encoding='utf-8')
            c_a2 = workspace.commit_task('dep_a')

            pc2 = workspace.start_task('child', [('dep_a', c_a2), ('dep_b', c_b1)])
            self.assertEqual(pc2, pc1)
            self.assertEqual((pc2 / 'child.py').read_text(encoding='utf-8'), 'C = 1\n')
            self.assertEqual((pc2 / 'a.py').read_text(encoding='utf-8'), 'A = 2\n')
            self.assertEqual((pc2 / 'b.py').read_text(encoding='utf-8'), 'B = 1\n')

            # Exactly one 3-way merge occurred (c_child1 + c_a2); unchanged c_b1 was skipped
            parents = workspace._git(pc2, 'rev-list', '--parents', '-n', '1', 'HEAD').stdout.strip().split()[1:]
            self.assertEqual(parents, [c_child1, c_a2])

            c_child2 = workspace.commit_task('child')
            # Starting again with no new dependency commits creates zero new merges
            workspace.start_task('child', [('dep_a', c_a2), ('dep_b', c_b1)])
            self.assertEqual(workspace._git(pc2, 'rev-parse', 'HEAD').stdout.strip(), c_child2)

            workspace.integrate([('dep_a', c_a2), ('dep_b', c_b1), ('child', c_child2)])
            self.assertEqual((workspace.candidate / 'a.py').read_text(encoding='utf-8'), 'A = 2\n')
            self.assertEqual((workspace.candidate / 'b.py').read_text(encoding='utf-8'), 'B = 1\n')
            self.assertEqual((workspace.candidate / 'child.py').read_text(encoding='utf-8'), 'C = 1\n')

    def test_reused_worktree_cleans_uncommitted_crash_debris(self):
        with TemporaryDirectory() as root:
            source = Path(root) / 'seed'
            source.mkdir()
            (source / 'seed.txt').write_text('seed\n', encoding='utf-8')
            workspace = Workspace(source, Path(root) / 'run')

            p1 = workspace.start_task('worker', [])
            (p1 / 'good.py').write_text('OK = True\n', encoding='utf-8')
            workspace.commit_task('worker')

            # Simulate crashed attempt with staged edits, deleted tracked file, and untracked files
            (p1 / 'good.py').write_text('CORRUPTED\n', encoding='utf-8')
            workspace._git(p1, 'add', 'good.py')
            (p1 / 'seed.txt').unlink()
            (p1 / 'crash.tmp').write_text('partial\n', encoding='utf-8')
            (p1 / 'junk').mkdir()
            (p1 / 'junk' / 'leftover.txt').write_text('trash\n', encoding='utf-8')

            p2 = workspace.start_task('worker', [])
            self.assertEqual(p2, p1)
            self.assertEqual((p2 / 'good.py').read_text(encoding='utf-8'), 'OK = True\n')
            self.assertEqual((p2 / 'seed.txt').read_text(encoding='utf-8'), 'seed\n')
            self.assertFalse((p2 / 'crash.tmp').exists())
            self.assertFalse((p2 / 'junk').exists())
            self.assertEqual(workspace._git(p2, 'status', '--porcelain').stdout, '')

    def test_task_files_remembers_round_one_files_after_noop_round(self):
        with TemporaryDirectory() as root:
            source = Path(root) / 'seed'
            source.mkdir()
            (source / 'seed.txt').write_text('seed\n', encoding='utf-8')
            workspace = Workspace(source, Path(root) / 'run')

            p1 = workspace.start_task('feat', [])
            (p1 / 'beta.py').write_text('B = 1\n', encoding='utf-8')
            (p1 / 'alpha.py').write_text('A = 1\n', encoding='utf-8')
            c1 = workspace.commit_task('feat')
            self.assertEqual(workspace.task_files('feat'), ['alpha.py', 'beta.py'])
            self.assertEqual(workspace.task_files('feat', c1), ['alpha.py', 'beta.py'])

            # Round 2 makes no edits
            workspace.start_task('feat', [])
            c2 = workspace.commit_task('feat')
            self.assertEqual(workspace.task_files('feat'), ['alpha.py', 'beta.py'])
            self.assertEqual(workspace.task_files('feat', c2), [])

            # Round 3 adds one more file; cumulative list unions all rounds
            p3 = workspace.start_task('feat', [])
            (p3 / 'gamma.py').write_text('G = 1\n', encoding='utf-8')
            c3 = workspace.commit_task('feat')
            self.assertEqual(workspace.task_files('feat'), ['alpha.py', 'beta.py', 'gamma.py'])
            self.assertEqual(workspace.task_files('feat', c3), ['gamma.py'])

    def test_cache_artifacts_ignored_and_not_committed(self):
        with TemporaryDirectory() as root:
            source = Path(root) / 'seed'
            source.mkdir()
            (source / 'seed.txt').write_text('seed\n', encoding='utf-8')
            workspace = Workspace(source, Path(root) / 'run')

            p1 = workspace.start_task('t1', [])
            (p1 / 'mod1.py').write_text('X = 1\n', encoding='utf-8')
            (p1 / '__pycache__').mkdir()
            (p1 / '__pycache__' / 'foo.pyc').write_bytes(b'\x00\x01\x02')
            (p1 / 'sub' / '__pycache__').mkdir(parents=True)
            (p1 / 'sub' / '__pycache__' / 'bar.pyo').write_bytes(b'\x03\x04')
            (p1 / 'extra.pyd').write_bytes(b'\x05')
            (p1 / '.pytest_cache' / 'v' / 'cache').mkdir(parents=True)
            (p1 / '.pytest_cache' / 'v' / 'cache' / 'nodeids').write_text('[]\n', encoding='utf-8')
            (p1 / '.mypy_cache').mkdir()
            (p1 / '.mypy_cache' / 'meta.json').write_text('{}', encoding='utf-8')
            c1 = workspace.commit_task('t1')

            self.assertEqual(workspace.task_files('t1'), ['mod1.py'])
            self.assertEqual(workspace.task_files('t1', c1), ['mod1.py'])
            committed = workspace._git(workspace.repo, 'ls-tree', '-r', '--name-only', c1).stdout.splitlines()
            self.assertEqual(sorted(committed), ['mod1.py', 'seed.txt'])

            # Second task generating conflicting cache bytes still integrates cleanly
            p2 = workspace.start_task('t2', [])
            (p2 / 'mod2.py').write_text('Y = 2\n', encoding='utf-8')
            (p2 / '__pycache__').mkdir()
            (p2 / '__pycache__' / 'foo.pyc').write_bytes(b'\xff\xfe\xfd')
            (p2 / '.pytest_cache').mkdir()
            (p2 / '.pytest_cache' / 'README.md').write_text('cache\n', encoding='utf-8')
            c2 = workspace.commit_task('t2')

            workspace.integrate([('t1', c1), ('t2', c2)])
            self.assertTrue((workspace.candidate / 'mod1.py').is_file())
            self.assertTrue((workspace.candidate / 'mod2.py').is_file())
            self.assertFalse((workspace.candidate / '__pycache__').exists())
            self.assertFalse((workspace.candidate / '.pytest_cache').exists())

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


class LLMUsageAndChatTextTests(unittest.TestCase):
    def test_chat_json_captures_usage(self):
        usages = []
        schema = {'type': 'object', 'properties': {'ok': {'type': 'boolean'}}, 'required': ['ok']}

        def responder(_req):
            return 200, {
                'choices': [{'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': '{"ok": true}'}}],
                'usage': {'prompt_tokens': 40, 'completion_tokens': 12, 'total_tokens': 52},
            }

        with mock_server(responder) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='local-model', timeout=5.0)
            result = chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 'ok_schema', schema,
                               on_usage=usages.append)

        self.assertEqual(result, {'ok': True})
        self.assertEqual(usages, [{'prompt_tokens': 40, 'completion_tokens': 12, 'total_tokens': 52}])

    def test_chat_text_request_shape_max_tokens_and_usage(self):
        usages, traces = [], []

        def responder(_req):
            return 200, {
                'choices': [{'finish_reason': 'stop', 'message': {
                    'role': 'assistant',
                    'reasoning_content': 'Everything passes.',
                    'content': '  Ready to ship. \n',
                }}],
                'usage': {'prompt_tokens': 30, 'completion_tokens': 8, 'total_tokens': 38},
            }

        with mock_server(responder) as (base_url, captured):
            endpoint = Endpoint(base_url=base_url, model='local-model', max_tokens=512, timeout=5.0)
            text = chat_text(endpoint, [{'role': 'user', 'content': 'status?'}],
                             temperature=0.4, max_tokens=96, on_usage=usages.append,
                             on_trace=traces.append)
            default_max = chat_text(endpoint, [{'role': 'user', 'content': 'again?'}])

        self.assertEqual(text, 'Ready to ship.')
        self.assertEqual(default_max, 'Ready to ship.')
        self.assertEqual(usages, [{'prompt_tokens': 30, 'completion_tokens': 8, 'total_tokens': 38}])
        self.assertEqual(len(traces), 1)
        self.assertEqual(traces[0]['reasoning'], 'Everything passes.')
        self.assertEqual(traces[0]['content'], 'Ready to ship.')
        self.assertEqual(traces[0]['finish_reason'], 'stop')
        self.assertEqual(captured[0]['path'], '/v1/chat/completions')
        self.assertNotIn('response_format', captured[0]['body'])
        self.assertEqual(captured[0]['body']['max_tokens'], 96)
        self.assertEqual(captured[0]['body']['temperature'], 0.4)
        self.assertEqual(captured[1]['body']['max_tokens'], 512)

    def test_chat_text_errors_and_ignores_non_dict_usage(self):
        usages = []
        payload = {
            'choices': [{'finish_reason': 'length', 'message': {'role': 'assistant', 'content': '   '}}],
            'usage': 'invalid',
        }
        err_traces = []
        with mock_server(lambda _req: (200, payload)) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError):
                chat_text(endpoint, [{'role': 'user', 'content': 'hi'}],
                          on_usage=usages.append, on_trace=err_traces.append)
        self.assertEqual(usages, [])
        self.assertEqual(err_traces[0]['finish_reason'], 'length')
        self.assertIn('Empty model content', err_traces[0]['error'])

        with mock_server(lambda _req: (502, b'bad gateway')) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError) as ctx:
                chat_text(endpoint, [{'role': 'user', 'content': 'hi'}])
        self.assertIn('502', str(ctx.exception))


if __name__ == '__main__':
    unittest.main()
