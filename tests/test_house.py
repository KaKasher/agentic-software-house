from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest

from house.demo import BRIEF, EXAMPLE, CheckoutDemo
from house.orchestrator import Finding, Task, WorkerFailure, run_project
from house.workspace import GitConflict, Workspace


class ParallelCheckout(CheckoutDemo):
    def __init__(self):
        super().__init__(rework=True)
        self.first_pair = Barrier(2)
        self.calls = []

    def work(self, task, path, feedback):
        self.calls.append(task.id)
        if task.id in ('pricing', 'display') and not feedback:
            self.first_pair.wait(timeout=5)
        if task.id == 'receipt':
            assert 'return sum(prices)' in (path / 'pricing.py').read_text()
            assert 'divmod(cents, 100)' in (path / 'display.py').read_text()
        super().work(task, path, feedback)


class HouseTests(unittest.TestCase):
    def test_worker_failure_preserves_completed_sibling_commit(self):
        class Backend:
            def plan(self, brief):
                return [Task('blocked', 'Unavailable'), Task('finished', 'Independent result')]

            def work(self, task, path, feedback):
                if task.id == 'blocked':
                    raise WorkerFailure('Cannot finish this task')
                (path / 'finished.txt').write_text('verified', encoding='utf-8')

            def on_task_committed(self, task_id, commit):
                committed[task_id] = commit

        committed = {}
        with TemporaryDirectory() as root:
            workspace = Workspace(EXAMPLE / 'seed', Path(root) / 'run')
            result = run_project(BRIEF, Backend(), workspace, max_workers=2, emit=lambda _: None)
            self.assertEqual(result.status, 'worker_failed')
            self.assertEqual(list(committed), ['finished'])
            self.assertEqual(workspace._git(workspace.repo, 'show', committed['finished'] + ':finished.txt').stdout,
                             'verified')

    def test_parallel_workers_and_targeted_rework(self):
        with TemporaryDirectory() as root:
            workspace = Workspace(EXAMPLE / 'seed', Path(root) / 'run')
            backend = ParallelCheckout()
            events = []
            result = run_project(BRIEF, backend, workspace, emit=events.append)
            self.assertTrue(result.success)
            self.assertEqual(result.rounds, 2)
            self.assertCountEqual(backend.calls, ['pricing', 'display', 'receipt', 'pricing', 'receipt'])
            self.assertIn('Worker layout: 2 x 128K', events)
            head = workspace._git(result.candidate, 'rev-parse', 'HEAD').stdout.strip()
            self.assertEqual(result.commit, head)

    def test_round_limit_does_not_approve_failing_tests(self):
        with TemporaryDirectory() as root:
            workspace = Workspace(EXAMPLE / 'seed', Path(root) / 'run')
            result = run_project(BRIEF, CheckoutDemo(rework=True), workspace, max_rounds=1, emit=lambda _: None)
            self.assertFalse(result.success)
            self.assertEqual(result.status, 'round_limit')
            self.assertEqual([finding.task_id for finding in result.findings], ['pricing'])

    def test_review_can_request_one_task_again(self):
        class Backend(CheckoutDemo):
            def __init__(self):
                super().__init__()
                self.reviews = 0

            def review(self, brief, path):
                self.reviews += 1
                if self.reviews == 1:
                    return [Finding('receipt', 'Check how empty receipts are formatted.')]
                return []

        with TemporaryDirectory() as root:
            workspace = Workspace(EXAMPLE / 'seed', Path(root) / 'run')
            events = []
            result = run_project(BRIEF, Backend(), workspace, emit=events.append)
            self.assertTrue(result.success)
            self.assertEqual(result.rounds, 2)
            self.assertIn('Retrying: receipt', events)
            self.assertEqual(events.count('Tests passed; reviewing candidate'), 2)

    def test_mixed_context_requirements_fit_uniform_slots(self):
        class Backend:
            def plan(self, brief):
                return [Task('small', 'A small task'), Task('wide', 'A wide task', context_k=160)]

            def work(self, task, path, feedback):
                (path / task.id).write_text(task.description)

            def check(self, path):
                return []

            def review(self, brief, path):
                return []

        with TemporaryDirectory() as root:
            workspace = Workspace(EXAMPLE / 'seed', Path(root) / 'run')
            events = []
            result = run_project(BRIEF, Backend(), workspace, emit=events.append)
            self.assertTrue(result.success)
            self.assertEqual(events.count('Worker layout: 1 x 256K'), 2)
            self.assertTrue((result.candidate / 'small').is_file())
            self.assertTrue((result.candidate / 'wide').is_file())

    def test_conflict_is_reported_and_can_be_resolved(self):
        with TemporaryDirectory() as root:
            workspace = Workspace(EXAMPLE / 'seed', Path(root) / 'run')
            commits = []
            for owner, value in [('left', 1), ('right', 2)]:
                path = workspace.start_task(owner, [])
                (path / 'pricing.py').write_text(f'def total(prices):\n    return {value}\n')
                commits.append((owner, workspace.commit_task(owner)))
            with self.assertRaises(GitConflict) as failure:
                workspace.integrate(commits)
            self.assertEqual(failure.exception.task_id, 'right')
            self.assertEqual(failure.exception.paths, ['pricing.py'])

            def resolve(owner, path, paths):
                self.assertEqual(owner, 'right')
                self.assertEqual(paths, ['pricing.py'])
                (path / 'pricing.py').write_text('def total(prices):\n    return sum(prices)\n')
                return True

            workspace.integrate(commits, resolve=resolve)
            self.assertIn('return sum(prices)', (workspace.candidate / 'pricing.py').read_text())
            self.assertEqual(workspace._git(workspace.candidate, 'status', '--porcelain').stdout, '')


if __name__ == '__main__':
    unittest.main()
