import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from eval.compare import compare, dashboard
from eval.grade import CASES, ROOT, controls
from eval.run import command, summarize
from house.live import LiveBackend, LiveConfig
from house.llm import Endpoint, LLMError
from house.workspace import Workspace
from house.orchestrator import ReviewFailure, Task, run_project


class BenchmarkTests(unittest.TestCase):
    def test_fixed_plans_preserve_owners_and_dependencies(self):
        endpoint = Endpoint('http://127.0.0.1:8080', 'mock')
        for case in CASES:
            with self.subTest(case=case), TemporaryDirectory() as temp:
                root = Path(temp)
                seed = root / 'seed'
                seed.mkdir()
                plan = json.loads((ROOT / case / 'plan.json').read_text())
                config = LiveConfig(endpoint, endpoint, fixed_plan=plan, allow_exec=False, office_chat=False, reviewer_tests=True)
                backend = LiveBackend(config, Workspace(seed, root / 'workflow'), emit=lambda _: None)
                with patch('house.live.planner.chat_json', side_effect=AssertionError):
                    tasks = backend.plan_for_workers((ROOT / case / 'brief.md').read_text(), 1)
                    self.assertEqual(tasks, backend.plan_for_workers('same plan', 4))
                self.assertEqual({t.id: t.owner for t in tasks}, {t['id']: t['owner'] for t in plan['tasks']})
                self.assertGreater(len({t.owner for t in tasks if not t.depends_on}), 1)
                for workers in (1, 2, 4):
                    cmd = command(case, workers, root, False)
                    self.assertEqual(cmd[cmd.index('--server-slots') + 1], '4')
                    self.assertEqual(cmd[cmd.index('--workers') + 1], str(workers))
                    self.assertIn('--reviewer-tests', cmd)
                    self.assertNotIn('--check', cmd)
                    self.assertTrue(all(t.owned_files and not t.check_command for t in tasks))
                    self.assertEqual(cmd[cmd.index('--reviewer-suite') + 1], str(ROOT / case / 'acceptance.py'))
                    for private in ('heldout', 'grade.py', 'reference'):
                        self.assertNotIn(private, ' '.join(cmd))

    @unittest.skipUnless(shutil.which('bwrap'), 'requires Linux bubblewrap')
    def test_fixed_review_is_repeatable_and_private_grader_catches_mutants(self):
        ep = Endpoint('http://127.0.0.1:8080', 'mock')
        for case in CASES:
            with self.subTest(case=case), TemporaryDirectory() as temp:
                fixture = ROOT / case
                seed = Path(temp) / 'seed'
                seed.mkdir()
                for file in (fixture / 'reference').glob('*.py'):
                    shutil.copy(file, seed)
                if (fixture / 'seed/tests').exists():
                    shutil.copytree(fixture / 'seed/tests', seed / 'tests')
                ws = Workspace(seed, Path(temp) / 'workflow')
                source = (fixture / 'acceptance.py').read_text()
                config = LiveConfig(ep, ep, reviewer_tests=True, reviewer_suite=source,
                                    allow_exec=False, office_chat=False)
                backend = LiveBackend(config, ws, emit=lambda _: None)
                with patch('house.live.reviewer_tests._write_suite', side_effect=AssertionError):
                    self.assertEqual(backend.check(ws.candidate), [])
                    saved = ws.output / 'reviewer_tests.py'
                    saved.write_text('raise RuntimeError')
                    subprocess.run(['git', 'apply', fixture / 'defect.patch'], cwd=ws.candidate, check=True)
                    ws._git(ws.candidate, 'commit', '-qam', 'Introduce held-out defect')
                    self.assertEqual(backend.check(ws.candidate), [])
                    self.assertEqual(saved.read_text(), source)
                summary = summarize(ws.output, case)
                self.assertTrue(summary['first_visible_grade']['passed'])
                self.assertTrue(summary['grade']['acceptance']['passed'])
                self.assertFalse(summary['grade']['heldout']['passed'])

    def test_planner_cannot_delegate_test_writing_or_execution(self):
        ep = Endpoint('http://127.0.0.1:8080', 'mock')
        with TemporaryDirectory() as temp:
            root = Path(temp)
            seed = root / 'empty'
            seed.mkdir()
            ws = Workspace(seed, root / 'workflow')
            config = LiveConfig(ep, ep, reviewer_tests=True, allow_exec=False, office_chat=False)
            backend = LiveBackend(config, ws, emit=lambda _: None)
            task = dict(id='cli', description='Build cli', context_k=32, depends_on=[],
                        owned_files=['cli.py'], check_command=None)
            for change in ({'owned_files': ['tests/test_cli.py']}, {'owned_files': []},
                           {'check_command': 'python3 -m unittest'}):
                with self.subTest(change=change), patch('house.live.planner.chat_json', side_effect=[
                    {'tasks': [{**task, **change}]}, {'tasks': [task]},
                ]) as plan:
                    tasks = backend.plan_for_workers('Project', 2)
                    self.assertEqual(plan.call_count, 2)
                    self.assertEqual(tasks[0].owned_files, ('cli.py',))
                    self.assertIsNone(tasks[0].check_command)

    @unittest.skipUnless(shutil.which('bwrap'), 'requires Linux bubblewrap')
    def test_controls(self):
        for case in CASES:
            with self.subTest(case=case):
                controls(case)

    @unittest.skipUnless(shutil.which('bwrap'), 'requires Linux bubblewrap')
    def test_interrupted_run_regrades_last_integration_without_local_edits(self):
        with TemporaryDirectory() as temp:
            out = Path(temp) / 'workflow'
            workspace = Workspace(ROOT / 'warehouse/reference', out)
            endpoint = Endpoint('http://127.0.0.1:8080', 'mock')
            config = LiveConfig(endpoint, endpoint, reviewer_tests=True, allow_exec=False, office_chat=False)
            backend = LiveBackend(config, workspace, emit=lambda _: None)
            suite = """import unittest, subprocess, sys
class TestReport(unittest.TestCase):
    def test_cli(self):
        r = subprocess.run([sys.executable, 'warehouse_report.py', 'missing.json'])
        self.assertEqual(r.returncode, 2)
"""
            with patch('house.live.reviewer_tests.chat_text', return_value=suite) as generate:
                self.assertEqual(backend.check(workspace.candidate), [])
                self.assertNotIn('Heldout', backend.last_check['output'])
                (workspace.candidate / 'warehouse_report.py').write_text('raise RuntimeError')
                summary = summarize(out, 'warehouse')
                self.assertFalse(summary['approved'])
                self.assertEqual(summary['grade']['commit'], workspace.seed)
                self.assertTrue(summary['grade']['passed'])
                self.assertEqual(summary['first_visible_grade']['commit'], workspace.seed)
                workspace._git(workspace.candidate, 'commit', '-qam', 'Break CLI')
                with patch.object(backend, 'review', return_value=['fix CLI']):
                    self.assertEqual(backend.check(workspace.candidate), ['fix CLI'])
                self.assertEqual(generate.call_count, 1)
            changed = summarize(out, 'warehouse')
            self.assertFalse(changed['grade']['passed'])
            self.assertTrue(changed['first_visible_grade']['passed'])

    @unittest.skipUnless(shutil.which('bwrap'), 'requires Linux bubblewrap')
    def test_reviewer_is_blind_to_benchmark_and_can_approve_a_defective_candidate(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            seed = root / 'empty'
            seed.mkdir()
            ws = Workspace(seed, root / 'workflow')
            ep = Endpoint('http://127.0.0.1:8080', 'mock')
            plan = {'tasks': [dict(id='cli', description='Implement CLI', context_k=32,
                                   depends_on=[], owned_files=['warehouse_report.py'])]}
            config = LiveConfig(ep, ep, fixed_plan=plan, reviewer_tests=True, allow_exec=False,
                                office_chat=False, peer_review=False)
            backend = LiveBackend(config, ws, emit=lambda _: None)
            suite = f"""import unittest
from pathlib import Path
class Check(unittest.TestCase):
    def test_isolated(self):
        self.assertTrue((Path(__file__).resolve().parent / 'warehouse_report.py').exists())
        self.assertFalse(Path({str(ROOT)!r}).exists())
        self.assertFalse(Path('.git').exists())
"""
            def worker(task, path, feedback, **kwargs):
                (path / 'warehouse_report.py').write_text('print("incorrect")')
            with patch.object(backend.runner, 'run', side_effect=worker), \
                    patch('house.live.reviewer_tests.chat_text', side_effect=LLMError('Empty content')) as generate, \
                    patch('house.live.reviewer_tests.chat_json', return_value={'source': suite}) as retry, \
                    patch('house.live.review.chat_json', return_value={'accepted': True, 'findings': []}), \
                    patch('eval.run.grade', side_effect=AssertionError):
                result = run_project('Build a report CLI', backend, ws, emit=lambda _: None)
            self.assertTrue(result.success)
            retry.assert_called_once()
            self.assertNotIn('incorrect', str(generate.call_args.args[1]))
            self.assertNotIn('reviewer_tests.py', ws._git(ws.candidate, 'ls-files').stdout)
            self.assertFalse(summarize(ws.output, 'warehouse')['grade']['passed'])

    @unittest.skipUnless(shutil.which('bwrap'), 'requires Linux bubblewrap')
    def test_reviewer_cannot_approve_failing_or_empty_suite(self):
        with TemporaryDirectory() as temp:
            ws = Workspace(ROOT / 'inventory/seed', Path(temp) / 'workflow')
            ep = Endpoint('http://127.0.0.1:8080', 'mock')
            config = LiveConfig(ep, ep, reviewer_tests=True, allow_exec=False, office_chat=False)
            backend = LiveBackend(config, ws, emit=lambda _: None)
            backend.tasks = [Task('inventory', 'Maintain inventory')]
            with patch('house.live.reviewer_tests.chat_text', return_value='def test_plain(): pass'):
                with self.assertRaisesRegex(ReviewFailure, 'no tests'):
                    backend.check(ws.candidate)
            (ws.output / 'reviewer_tests.py').write_text(
                'import unittest\nclass Fail(unittest.TestCase):\n    def test_fail(self): self.fail()')
            with patch('house.live.review.chat_json', return_value={'accepted': True, 'findings': []}):
                with self.assertRaisesRegex(ReviewFailure, 'without a supported'):
                    backend.check(ws.candidate)
            self.assertIn('test_receive_and_sell', backend.last_check['output'])

    def test_speedup_requires_a_valid_pair(self):
        serial = dict(runtime={}, peak_active_tasks=1, case='warehouse', workers=1, elapsed_s=100, fingerprint='same', planned=False,
                      approved=True, timed_out=False, exit_code=0, budget_s=2700, grade={'passed': True},
                      tokens={}, partial_usage=False, first_visible_pass_s=50)
        parallel = dict(serial, workers=4, elapsed_s=40)
        self.assertEqual(compare([serial, parallel])[1]['speedup'], 2.5)
        for change in ({'timed_out': True}, {'approved': False}, {'grade': {'passed': False}}):
            self.assertIsNone(compare([serial, {**parallel, **change}])[1]['speedup'])
        with self.assertRaises(ValueError):
            compare([serial, dict(parallel, planned=True)])

    def test_dashboard_preserves_failures_and_excludes_private_data(self):
        serial = dict(runtime={'gpu': 'private UUID'}, peak_active_tasks=1, case='warehouse',
                      workers=1, elapsed_s=100, fingerprint='same', planned=False,
                      approved=True, timed_out=False, exit_code=0, budget_s=2700,
                      grade={'passed': False, 'output': 'private probe'}, tokens={}, partial_usage=True,
                      first_visible_pass_s=50, retries={'task': 2}, command='private path')
        parallel = dict(serial, workers=4, timed_out=True, approved=False, grade=None)
        export = dashboard([parallel, serial])
        self.assertNotIn('private', json.dumps(export))
        first, second = export['runs']
        self.assertTrue(first['approved'])
        self.assertFalse(first['graded_pass'])
        self.assertFalse(first['passed'])
        self.assertEqual(first['retries'], 2)
        self.assertIsNone(first['output_tps'])
        self.assertIsNone(second['graded_pass'])
        self.assertTrue(second['timed_out'])
        with self.assertRaisesRegex(ValueError, 'Mismatched'):
            dashboard([serial, dict(parallel, fingerprint='another')])
