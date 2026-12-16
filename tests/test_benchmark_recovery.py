from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch

from house.live import LiveBackend, LiveConfig
from house.live.review import PeerComment
from house.live.planner import parse_plan
from house.llm import Endpoint, LLMError
from house.orchestrator import Task, WorkerFailure, run_project
from house.workspace import Workspace


class BenchmarkRecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        seed = root / 'seed'
        seed.mkdir()
        self.workspace = Workspace(seed, root / 'run')

    def review(self, replies):
        endpoint = Endpoint('http://127.0.0.1:8080', 'mock')
        plan = {'tasks': [dict(id='cli', description='Build CLI', context_k=32, depends_on=[])]}
        config = LiveConfig(endpoint, endpoint, fixed_plan=plan, allow_exec=False,
                            peer_review=False, office_chat=False)
        backend = LiveBackend(config, self.workspace, emit=lambda _: None)
        backend.peer_comments['cli'] = PeerComment('cli', False, [], reviewer_id='peer')

        def work(task, path, feedback):
            (path / 'test_cli.py').write_text('# test\n' * 6000)
            (path / 'warehouse_report.py').write_text('print("actual implementation")')

        with patch.object(backend, 'work', work), patch('house.live.review.chat_json', side_effect=replies) as chat:
            result = run_project('Build CLI', backend, self.workspace, emit=lambda _: None)
        return result, [c.args[1][-1]['content'] for c in chat.call_args_list], backend.events.events

    def test_retry_uses_compact_implementation_evidence(self):
        result, prompts, events = self.review([LLMError('length'), {'accepted': True, 'findings': []}])
        self.assertTrue(result.success)
        self.assertEqual(result.rounds, 1)
        self.assertEqual(len(prompts), 2)
        self.assertLess(len(prompts[1]), len(prompts[0]))
        for prompt in prompts:
            self.assertIn('test_cli.py', prompt)
            self.assertIn('actual implementation', prompt)
            self.assertNotIn('flagged by peer', prompt)
        self.assertEqual([e['data']['retry'] for e in events if e['type'] == 'review_error'], [True])

    def test_no_verdict_preserves_candidate_and_stops_without_rework(self):
        result, prompts, events = self.review([LLMError('length'), LLMError('timeout')])
        self.assertEqual(len(prompts), 2)
        self.assertFalse(result.success)
        self.assertEqual(result.status, 'review_failed')
        self.assertEqual(result.commit, self.workspace._git(result.candidate, 'rev-parse', 'HEAD').stdout.strip())
        self.assertFalse(any(e['type'] == 'final_reviewed' for e in events))

    def test_unrecoverable_failure_stops_slow_sibling_even_if_submitted_first(self):
        started, aborted = Event(), Event()

        class Backend:
            def plan(self, brief):
                return [Task('slow', 'Work'), Task('blocked', 'Fail')]

            def work(self, task, path, feedback):
                if task.id == 'slow':
                    started.set()
                    if not aborted.wait(3):
                        raise AssertionError('Scheduler waited for an unreachable integration')
                    raise WorkerFailure('Stopped')
                started.wait(2)
                raise WorkerFailure('No further retries')

            def abort(self):
                aborted.set()

        result = run_project('Project', Backend(), self.workspace, max_workers=2, emit=lambda _: None)
        self.assertEqual(result.status, 'worker_failed')
        self.assertTrue(aborted.is_set())

    def test_file_ownership_rejects_duplicate_and_unassigned_shell_writes(self):
        spec = dict(id='report', description='Write report', context_k=32, depends_on=[],
                    owned_files=['report.py', 'tests/test_report.py'])
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            parse_plan({'tasks': [spec, dict(spec, id='ledger')]})
        task = parse_plan({'tasks': [spec]})[0][0]
        path = self.workspace.start_task('report', [])
        (path / 'report.py').write_text('pass')
        self.assertEqual(self.workspace.unassigned_changes(path, task.owned_files), [])
        (path / 'reconcile.py').write_text('pass')
        self.assertEqual(self.workspace.unassigned_changes(path, task.owned_files), ['reconcile.py'])
        checkpoint = self.workspace.checkpoint_task(task.id, owned_files=task.owned_files)
        self.assertIsNotNone(checkpoint)
        restored = self.workspace.start_task(task.id, [])
        self.assertTrue((restored / 'report.py').exists())
        self.assertFalse((restored / 'reconcile.py').exists())
