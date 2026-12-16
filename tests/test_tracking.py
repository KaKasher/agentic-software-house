from contextlib import nullcontext, redirect_stderr, redirect_stdout
import importlib.util
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from eval import run
from eval.tracking import DEFAULT_EXPERIMENT, Tracker, _directories, _metrics, _outcome, _params


class TrackingTest(unittest.TestCase):
    def test_only_allowlisted_data_is_exported(self):
        result = {
            'case': 'warehouse', 'workers': 4, 'planned': False, 'budget_s': 2700,
            'revision': 'invalid secret', 'fingerprint': 'a' * 64, 'command': ['secret'],
            'runtime': {'worker': ['secret', '-m', '/secret/Nanbeige4.2-3B-Q4_K_M.gguf', '-np', '4'],
                        'planner': ['secret', '-m', '/secret/custom.gguf', '-np', 'secret']},
            'approved': False, 'elapsed_s': 0, 'remaining_s': float('nan'), 'exit_code': 1,
            'workflow_error': 'secret', 'first_visible_pass_s': None,
            'tokens': {'total_tokens': 123, 'secret': 456},
            'retries': {'task-name': 2, 'secret': 1},
            'grade': {'acceptance': {'passed': True, 'output': 'secret'}},
            'telemetry': {'gpu': {'sampled_energy_wh': 0, 'devices': {'secret': {'energy_wh': 0}}},
                          'inference': {'cache': {'hit_fraction': 0.125, 'unknown': 1}},
                          'tasks': {'by_agent': {'secret': {'total_tokens': 9}}}},
        }
        self.assertEqual(_params(result), {'case': 'warehouse', 'workers': '4', 'plan': 'fixed',
                                           'budget_s': '2700', 'fingerprint': 'a' * 64,
                                           'worker.model': 'Nanbeige4.2-3B-Q4_K_M.gguf', 'worker.slots': '4'})
        self.assertEqual(_metrics(result), {'approved': 0, 'elapsed_s': 0, 'exit_code': 1,
                                           'tokens.total_tokens': 123, 'grade.acceptance.passed': 1,
                                           'retries_total': 3,
                                           'telemetry.gpu.sampled_energy_wh': 0,
                                           'telemetry.inference.cache.hit_fraction': 0.125})

    def test_outcomes_keep_incomplete_timed_out_and_failed_attempts(self):
        self.assertEqual(_outcome({}), ('incomplete', 'KILLED'))
        self.assertEqual(_outcome({'timed_out': True, 'exit_code': -15}), ('timed_out', 'FAILED'))
        self.assertEqual(_outcome({'exit_code': 1}), ('workflow_failed', 'FAILED'))
        self.assertEqual(_outcome({'exit_code': 0, 'approved': True, 'grade': {'passed': False}}),
                         ('not_delivered', 'FAILED'))
        self.assertEqual(_outcome({'exit_code': 0, 'approved': True, 'grade': {'passed': True}}),
                         ('delivered', 'FINISHED'))

    def test_directory_discovery_deduplicates_files_and_skips_candidate_workflows(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            run = root / 'warehouse-1'
            (run / 'workflow').mkdir(parents=True)
            (run / 'workflow' / 'result.json').touch()
            (run / 'result.json').touch()
            (run / 'manifest.json').touch()
            self.assertEqual(list(_directories([root, run, run / 'manifest.json'])), [run])

    def test_failed_live_workflow_saves_result_before_attempting_tracking(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'live'
            argv = ['eval.run', 'warehouse', '--workers', '1', '--out', str(root), '--track']

            def unavailable(directory):
                result = json.loads((directory / 'result.json').read_text())
                self.assertEqual(result['workflow_error'], 'launch failed')
                self.assertFalse(result['approved'])
                raise ConnectionError('tracking endpoint unavailable')

            stderr = StringIO()
            with (patch('sys.argv', argv),
                  patch.object(run, 'runtime_info', return_value={}),
                  patch.object(run, 'git', return_value=''),
                  patch.object(run, 'fingerprint', return_value=''),
                  patch.object(run, 'sample_gpu', return_value=nullcontext()),
                  patch.object(run.subprocess, 'Popen', side_effect=OSError('launch failed')),
                  patch.object(Tracker, '__init__', return_value=None),
                  patch.object(Tracker, 'publish', side_effect=unavailable) as publish,
                  redirect_stdout(StringIO()), redirect_stderr(stderr)):
                self.assertEqual(run.main(), 1)
            publish.assert_called_once_with(root)
            self.assertIn('MLflow tracking failed (ConnectionError)', stderr.getvalue())

    @unittest.skipUnless(importlib.util.find_spec('mlflow'), 'optional tracking dependency unavailable')
    def test_mlflow_round_trip_recovers_incomplete_run_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = root / 'tracking'
            with patch('eval.tracking.DEFAULT_STORE', store), patch.dict(
                'os.environ', {'MLFLOW_TRACKING_URI': '', 'MLFLOW_EXPERIMENT_NAME': ''}
            ):
                tracker = Tracker()
            run = root / 'run'
            run.mkdir()
            manifest = {'case': 'warehouse', 'workers': 1, 'planned': False, 'benchmark_run_id': 'a' * 32}
            (run / 'manifest.json').write_text(json.dumps(manifest))
            run_id = tracker.publish(run)
            self.assertEqual(tracker.client.get_run(run_id).info.status, 'KILLED')
            result = manifest | {'exit_code': 0, 'approved': True, 'grade': {'passed': True}, 'elapsed_s': 12}
            (run / 'result.json').write_text(json.dumps(result))
            self.assertEqual(tracker.publish(run), run_id)
            moved = run.rename(root / 'moved')
            self.assertEqual(tracker.publish(moved), run_id)
            experiment = tracker.client.get_experiment_by_name(DEFAULT_EXPERIMENT)
            self.assertEqual(len(tracker.client.search_runs([experiment.experiment_id])), 1)
            saved = tracker.client.get_run(run_id)
            self.assertEqual(saved.info.status, 'FINISHED')
            self.assertEqual(saved.data.metrics['elapsed_s'], 12)
            self.assertEqual(len(tracker.client.get_metric_history(run_id, 'elapsed_s')), 1)
            self.assertEqual(tracker.client.list_artifacts(run_id), [])
