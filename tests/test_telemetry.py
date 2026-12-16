from contextlib import nullcontext
from http.server import HTTPServer
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from eval.compare import compare
from eval.run import main, summarize
from eval.telemetry import collect, sample_gpu
from house.llm import Endpoint, chat_json
from tests.test_pi_worker_http import FakeCompletions, run_worker


def event(kind, seconds, **fields):
    return {'type': kind, 'seconds': seconds, **fields}


class TelemetryTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def write(self, name, data):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data)
        return path

    def ndjson(self, name, *rows):
        return self.write(name, ''.join(json.dumps(row) + '\n' for row in rows))

    def test_partial_run_uses_observed_intervals_usage_and_dependency_wait(self):
        self.ndjson(
            'events.jsonl',
            event('plan_created', 1, data={'tasks': [{'id': 'a'}, {'id': 'b', 'depends_on': ['a']},
                                                    {'id': 'c', 'depends_on': ['b']}]}),
            event('task_started', 3, task_id='a', agent_id='dev', round=1),
            event('task_completed', 11, task_id='a', agent_id='dev', round=1),
            event('task_started', 13, task_id='b', agent_id='dev', round=1),
            event('task_started', 17, task_id='a', agent_id='dev', round=2),
        )
        self.write('report.json', '{"incomplete":')
        for n in (1, 2):
            self.write(f'worker-logs/worker-{n}.meta.json', json.dumps({'agent_id': 'dev', 'task_id': 'a'}))
        self.ndjson(
            'worker-logs/worker-1.ndjson',
            dict(type='message_end', role='assistant', context_window=100, turn=1,
                 request=dict(started_at=103, duration_ms=7000, ttft_ms=80,
                              usage=dict(prompt_tokens=20, completion_tokens=10,
                                         prompt_tokens_details={'cached_tokens': 5}),
                              timings=dict(prompt_per_second=100, predicted_per_second=42))),
            dict(type='result', success=True),
        )
        self.ndjson(
            'worker-logs/worker-2.ndjson',
            dict(type='message_end', role='assistant', turn=1,
                 usage=dict(input=30, cacheRead=10, output=15, totalTokens=55),
                 request=dict(started_at=117, duration_ms=3000, ttft_ms=100)),
            dict(type='task_check', success=False),
            dict(type='message_end', role='assistant', turn=2,
                 request=dict(started_at=121, duration_ms=1000), stop_reason='error'),
        )
        calls = self.ndjson(
            'llm-calls.ndjson',
            dict(agent_id='lead', phase='plan',
                 requests=[dict(started_at=102, duration_ms=4000, http_status=400),
                           dict(started_at=104, duration_ms=7000, http_status=200,
                                usage=dict(prompt_tokens=10, completion_tokens=20))]),
        )
        with calls.open('a') as stream:
            stream.write('{"truncated":')
        summary = collect(self.root, elapsed_s=25)['summary']
        inference = summary['inference']
        self.assertEqual(inference['client_by_source']['pi']['ttft_ms'], dict(n=2, p50=90, p95=99))
        self.assertEqual(inference['client_by_source']['python']['ttft_ms']['n'], 0)
        aggregate = inference['aggregate_output_per_request_active_s']
        self.assertEqual(aggregate, dict(tokens=45, seconds=11, tps=45 / 11,
                                         requests_with_interval=5, requests_with_interval_and_usage=3))
        self.assertEqual(inference['cache']['uncached_prompt_tokens'], 45)
        self.assertEqual(inference['cache']['hit_fraction'], .25)
        self.assertEqual(inference['client_by_source']['pi']['total_context_fraction']['p50'], .3)
        tasks = summary['tasks']
        self.assertEqual(tasks['rework']['total_tokens'], 55)
        self.assertEqual(tasks['by_phase']['work']['total_tokens'], 85)
        self.assertEqual(tasks['by_agent']['lead']['total_tokens'], 30)
        self.assertEqual(tasks['tokens_per_completed_task']['total_tokens'], 115)
        self.assertEqual(tasks['dependency_wait']['blocked_s_by_task'], {'b': 10})
        self.assertEqual(tasks['dependency_wait']['ready_to_start_s_by_task'], {'b': 2})
        self.assertEqual(tasks['dependency_wait']['planned_tasks_with_dependencies'], 2)

    def test_server_boots_do_not_overwrite_repeated_task_ids(self):
        timing = 'slot print_timing: id 0 | task 1 | {} time = 20.00 ms / {} tokens (1.0 ms per token, {} tokens per second)\n'
        boot = 'srv load_model: initializing, n_slots = 4\n'
        self.write('server-logs/worker.server.log',
                   boot + timing.format('prompt eval', 20, 1000) + timing.format('eval', 2, 100)
                   + boot + timing.format('eval', 4, 200))
        stats = collect(self.root, elapsed_s=3)
        self.assertEqual(len(stats['server_requests']), 2)
        inference = stats['summary']['inference']
        self.assertEqual(inference['server_by_role']['worker']['decode_tps']['p50'], 150)
        self.assertEqual(inference['aggregate_output_per_workflow_s']['tps'], 2)

    def test_gpu_integrates_adjacent_samples_without_filling_gaps(self):
        gpu = self.write('gpu.csv', (
            'sampled_at_epoch,gpu_uuid,gpu_util_percent,memory_used_mib,memory_total_mib,power_w\n'
            '100,A,0,500,1000,100\n101,A,100,800,1000,200\n'
            '110,A,0,900,1000,N/A\n111,A,0,700,1000,90\n'
            '101,B,N/A,30,200,N/A\n'
        ))
        summary = collect(self.root, elapsed_s=11, gpu_csv=gpu)['summary']['gpu']
        a, b = [summary['devices'][key] for key in ('A', 'B')]
        self.assertEqual(a['utilization_covered_s'], 2)
        self.assertEqual(a['idle_s'], 1.5)
        self.assertEqual(a['average_util_percent'], 25)
        self.assertEqual(a['peak_memory_used_mib'], 900)
        self.assertAlmostEqual(a['energy_wh'], 150 / 3600)
        self.assertIsNone(b['energy_wh'])
        self.assertIsNone(summary['sampled_energy_wh'])

    def test_missing_nvidia_smi_preserves_other_sources(self):
        gpu = self.root / 'gpu-samples.csv'
        queried = Event()

        def missing(*_args, **_kwargs):
            queried.set()
            raise FileNotFoundError('nvidia-smi')

        with patch('eval.telemetry.subprocess.run', side_effect=missing):
            with sample_gpu(gpu):
                self.assertTrue(queried.wait(2))
        self.assertEqual(collect(self.root, gpu_csv=gpu)['summary']['gpu']['devices'], {})
        self.assertIn('nvidia-smi', gpu.with_suffix('.log').read_text())

    def test_model_switch_overhead_counts_only_ready_changes(self):
        messages = [
            'Starting model server worker (worker-model)',
            'Model server worker ready at endpoint',
            'Stopping model server worker (pid 42)',
            'Starting model server planner (planner-model)',
            'Model server planner ready at endpoint',
            'Stopping model server planner (pid 43)',
            'Starting model server worker (worker-model)',
        ]
        console = self.write('console.log', '\n'.join(messages))
        switches = collect(self.root, console=console)['summary']['model_switches']
        self.assertEqual(switches['completed_switches'], 1)
        self.assertIsNone(switches['total_s'])
        self.write('report.json', json.dumps({'events': [
            dict(message=message, seconds=i) for i, message in enumerate(messages)
        ]}))
        switches = collect(self.root, console=console)['summary']['model_switches']
        self.assertEqual(switches['completed_switches'], 1)
        self.assertEqual(switches['total_s'], 2)

    def test_runner_writes_telemetry_after_timeout_without_report(self):
        out = self.root / 'run'
        proc = Mock()
        proc.wait.side_effect = subprocess.TimeoutExpired('house', 1)
        proc.poll.return_value = None
        proc.returncode = -15
        with (patch.object(sys, 'argv', ['eval.run', 'warehouse', '--workers', '1', '--out', str(out)]),
              patch('eval.run.runtime_info', return_value={}),
              patch('eval.run.git', return_value='test'),
              patch('eval.run.fingerprint', return_value='test'),
              patch('eval.run.sample_gpu', return_value=nullcontext()),
              patch('eval.run.subprocess.Popen', return_value=proc),
              patch('eval.run.terminate_process_group') as terminate):
            self.assertEqual(main(), 1)
        terminate.assert_called_once_with(proc, timeout=15)
        result = json.loads((out / 'result.json').read_text())
        self.assertTrue(result['timed_out'])
        self.assertTrue(result['partial_usage'])
        self.assertIsNone(result['tokens'])
        self.assertEqual(result['telemetry'], json.loads((out / 'telemetry.json').read_text())['summary'])
        self.assertIsNone(result['telemetry']['tasks']['tokens'])

    def test_external_grader_error_does_not_discard_workflow_summary(self):
        self.write('report.json', json.dumps({'success': True, 'commit': 'abc'}))
        with patch('eval.run.grade', side_effect=RuntimeError('grader unavailable')):
            result = summarize(self.root, 'warehouse')
        self.assertTrue(result['approved'])
        self.assertIsNone(result['grade'])
        self.assertEqual(result['grade_error'], 'grader unavailable')

    def test_compare_keeps_failed_run_telemetry_and_requires_passing_pair_for_efficiency(self):
        serial = dict(workers=1, elapsed_s=40, runtime={}, case='warehouse', fingerprint='test',
                      planned=False, budget_s=90, approved=True, timed_out=False, exit_code=0,
                      grade={'passed': True}, peak_active_tasks=1, first_visible_pass_s=30,
                      tokens={}, partial_usage=False)
        parallel = dict(serial, workers=4, elapsed_s=20, telemetry={'gpu': {'sampled_energy_wh': 5}})
        self.assertEqual(compare([serial, parallel])[1]['parallel_efficiency'], .5)
        failed = compare([serial, dict(parallel, exit_code=1)])[1]
        self.assertIsNone(failed['parallel_efficiency'])
        self.assertIsNone(failed['sampled_energy_wh_per_completed_project'])
        self.assertEqual(failed['telemetry'], parallel['telemetry'])

    def test_python_records_both_http_attempts_and_keeps_nonstreaming_ttft_missing(self):
        endpoint = Endpoint('http://127.0.0.1:8080', 'local', context_window=1024)
        error = HTTPError(endpoint.base_url, 400, 'Unsupported response format', {}, io.BytesIO())
        response = Mock(status=200)
        response.read.return_value = json.dumps({
            'choices': [{'message': {'content': '{"ok": true}'}}],
            'usage': {'prompt_tokens': 10, 'completion_tokens': 4},
            'timings': {'predicted_per_second': 20, 'prompt_per_second': 100},
        }).encode()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock()
        traces = []
        usages = []
        with (patch('house.llm.opener_for_url', return_value=None),
              patch('house.llm.urlopen', side_effect=[error, response])):
            self.assertEqual(chat_json(endpoint, [], 'test', {}, on_trace=traces.append,
                                       on_usage=usages.append), {'ok': True})
        self.assertEqual(usages, [{'prompt_tokens': 10, 'completion_tokens': 4}])
        self.assertEqual([attempt['http_status'] for attempt in traces[0]['requests']], [400, 200])
        self.ndjson('llm-calls.ndjson', dict(traces[0], phase='plan'))
        attempts = collect(self.root)['client_requests']
        self.assertEqual(attempts[1]['decode_tps'], 20)
        self.assertEqual(attempts[1]['prefill_tps'], 100)
        self.assertTrue(all(attempt['latency_ms'] >= 0 for attempt in attempts))
        self.assertTrue(all(attempt['ttft_ms'] is None for attempt in attempts))

    @unittest.skipUnless(os.environ.get('HOUSE_TEST_PI_HTTP') == '1',
                         'set HOUSE_TEST_PI_HTTP=1 after installing the Pi harness dependencies')
    def test_pi_records_streamed_ttft_and_raw_usage(self):
        with HTTPServer(('127.0.0.1', 0), FakeCompletions) as server:
            server.requests = []
            server.handler = lambda _turn, _request: ('text', 'Finished.')
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                proc = run_worker(self.root, {
                    'task_id': 'telemetry', 'description': 'Return plain text.',
                    'feedback': [], 'allow_exec': False,
                    'base_url': f'http://127.0.0.1:{server.server_port}',
                    'model': 'test-model', 'context_window': 8192, 'max_tokens': 512,
                })
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.write('worker-logs/worker-1.ndjson', proc.stdout)
        request, = collect(self.root)['client_requests']
        self.assertGreaterEqual(request['ttft_ms'], 0)
        self.assertLessEqual(request['ttft_ms'], request['latency_ms'])
        self.assertEqual(request['decode_tps'], 42.5)
        self.assertEqual(request['cached_prompt_tokens'], 25)
        self.assertEqual(request['usage']['prompt_tokens'], 100)


if __name__ == '__main__':
    unittest.main()
