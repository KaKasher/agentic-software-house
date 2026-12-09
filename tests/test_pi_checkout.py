import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from unittest.mock import patch

from house.orchestrator import Task
from house.pi import PiCheckout, PiConfig, PiRunner
from tests.helpers import ROOT, write_fake_node

FAKE_NODE = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys
    import time

    def emit(**event):
        print(json.dumps(event), flush=True)

    request = json.load(sys.stdin)
    checkout = Path.cwd()
    task = request['task_id']
    request['checkout'] = str(checkout)
    request['entrypoint'] = sys.argv[1]
    request['files_before'] = {
        path.name: path.read_text() for path in checkout.glob('*.py')
    }
    with Path(os.environ['PI_TEST_REQUESTS']).open('a') as log:
        log.write(json.dumps(request) + '\\n')

    emit(type='tool_call', name='write')
    mode = os.environ['PI_TEST_MODE']
    if mode == 'timeout':
        print('waiting for model', file=sys.stderr, flush=True)
        time.sleep(60)
    if mode == 'nonzero':
        emit(type='result', success=True)
        print('model connection reset', file=sys.stderr, flush=True)
        sys.exit(17)
    if mode == 'failed':
        emit(type='result', success=False, error='model returned no tool calls')
        sys.exit(0)
    if mode == 'handoff':
        reason = 'Repeated read({"path":"pricing.py"}) for 4 turns without progress'
        emit(type='result', success=False, turns=5, loop_redirects=1, handoff=reason, error=reason)
        sys.exit(1)

    code = {
        'pricing': 'def total(prices):\\n    return sum(prices) + 25\\n',
        'display': 'def money(cents):\\n    return "$%.2f" % (cents / 100)\\n',
        'receipt': (
            'from display import money\\nfrom pricing import total\\n\\n'
            'def receipt(prices):\\n    return "Total: " + money(total(prices))\\n'
        ),
    }[task]
    if task == 'pricing' and request['feedback']:
        code = code.replace('+ 25', '+ (25 if prices else 0)')
    (checkout / f'{task}.py').write_text(code)
    session_file = request.get('session_file')
    if not session_file and request.get('session_dir'):
        session_path = Path(request['session_dir']) / f'{task}.jsonl'
        session_path.write_text('{}\\n', encoding='utf-8')
        session_file = str(session_path)
    emit(type='result', success=True, turns=2, session_file=session_file,
         loop_redirects=0, handoff=None,
         context_tokens=int(os.environ.get('PI_TEST_CONTEXT_TOKENS', '0')),
         usage={'prompt_tokens': 120, 'completion_tokens': 30, 'total_tokens': 150})
''')


class PiCheckoutTests(unittest.TestCase):
    def run_checkout(self, root, mode='checkout', timeout='5', rounds='3'):
        write_fake_node(root, FAKE_NODE)
        requests = root / 'requests.ndjson'
        output = root / 'run'
        proc = subprocess.run(
            [sys.executable, '-m', 'house', '--backend', 'pi', '--out', str(output),
             '--rounds', rounds, '--pi-url', 'http://127.0.0.1:18765/v1',
             '--pi-model', 'test-model', '--pi-context', '8192',
             '--pi-max-tokens', '512', '--pi-timeout', timeout],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
            env={**os.environ, 'PATH': str(root) + os.pathsep + os.environ['PATH'],
                 'PI_TEST_REQUESTS': str(requests), 'PI_TEST_MODE': mode},
        )
        report_path = output / 'report.json'
        self.assertTrue(report_path.is_file(), msg=proc.stdout + proc.stderr)
        report = json.loads(report_path.read_text(encoding='utf-8'))
        calls = [json.loads(line) for line in requests.read_text(encoding='utf-8').splitlines()]
        return proc, report, calls

    def test_workers_edit_separate_checkouts_and_retry_acceptance_failure(self):
        with TemporaryDirectory() as temp:
            proc, report, calls = self.run_checkout(Path(temp))

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(report['success'])
            self.assertEqual((report['status'], report['rounds']), ('accepted', 2))
            self.assertEqual(report['backend'], 'pi')
            self.assertEqual(report['max_workers'], 1)
            self.assertEqual([attempt['status'] for attempt in report['attempts']],
                             ['completed'] * len(calls))
            self.assertEqual([call['task_id'] for call in calls],
                             ['pricing', 'display', 'receipt', 'pricing', 'receipt'])
            sessions_dir = (Path(temp) / 'run' / 'sessions').resolve()
            worktrees_dir = (Path(temp) / 'run' / 'worktrees').resolve()
            for call in calls:
                self.assertEqual(Path(call['entrypoint']), ROOT / 'harness/pi/worker.mjs')
                self.assertEqual(Path(call['checkout']).resolve().parent, worktrees_dir)
                self.assertEqual(call['base_url'], 'http://127.0.0.1:18765/v1')
                self.assertEqual(call['model'], 'test-model')
                self.assertEqual(call['context_window'], 8192)
                self.assertEqual(call['max_tokens'], 512)
                self.assertEqual(Path(call['session_dir']).resolve(), sessions_dir)
            self.assertTrue(all('session_file' not in calls[i] for i in (0, 1, 2)))
            self.assertEqual(calls[3]['session_file'], report['attempts'][0]['session_file'])
            self.assertEqual(calls[4]['session_file'], report['attempts'][2]['session_file'])
            for attempt in report['attempts']:
                self.assertEqual(attempt['turns'], 2)
                self.assertEqual(Path(attempt['session_file']).resolve().parent, sessions_dir)
                self.assertTrue(Path(attempt['stdout']).is_file())
                self.assertTrue(Path(attempt['stderr']).is_file())
            self.assertEqual(len({call['checkout'] for call in calls[:3]}), 3)
            self.assertEqual(calls[3]['checkout'], calls[0]['checkout'])
            self.assertEqual(calls[4]['checkout'], calls[2]['checkout'])
            self.assertEqual(len({attempt['stdout'] for attempt in report['attempts']}), len(calls))
            self.assertEqual(len({attempt['stderr'] for attempt in report['attempts']}), len(calls))
            self.assertTrue(all(not calls[i]['feedback'] for i in (0, 1, 2, 4)))
            self.assertIn('FAIL: test_pricing', calls[3]['feedback'][0])
            self.assertIn('25 != 0', calls[3]['feedback'][0])
            self.assertIn('sum(prices) + 25', calls[2]['files_before']['pricing.py'])
            self.assertIn('sum(prices) + 25', calls[3]['files_before']['pricing.py'])
            self.assertIn('if prices else 0', calls[4]['files_before']['pricing.py'])
            self.assertIn('%.2f', calls[4]['files_before']['display.py'])
            self.assertIn('"Total: " + money', calls[4]['files_before']['receipt.py'])

            events = [event['message'] for event in report['events']]
            self.assertEqual(events.count('Running acceptance tests'), 2)
            self.assertEqual(events.count('Tests passed; reviewing candidate'), 1)
            retry = events.index('Retrying: pricing, receipt')
            self.assertLess(retry, events.index('Tests passed; reviewing candidate'))
            self.assertLess(events.index('Tests passed; reviewing candidate'),
                            events.index('Project approved'))
            candidate = Path(report['candidate'])
            self.assertIn('"$%.2f"', (candidate / 'display.py').read_text())
            self.assertIn('"Total: " + money', (candidate / 'receipt.py').read_text())
            head = subprocess.check_output(['git', '-C', candidate, 'rev-parse', 'HEAD'],
                                           text=True).strip()
            self.assertEqual(report['commit'], head)

    def test_worker_success_cannot_bypass_failed_acceptance(self):
        with TemporaryDirectory() as temp:
            proc, report, _ = self.run_checkout(Path(temp), rounds='1')

            self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
            self.assertFalse(report['success'])
            self.assertEqual(report['status'], 'round_limit')
            self.assertEqual([finding['task_id'] for finding in report['findings']], ['pricing'])
            self.assertNotIn('Project approved', proc.stdout)

    def test_worker_failure_and_timeout_leave_checkout_unapproved(self):
        for mode, diagnostic in [('nonzero', 'model connection reset'),
                                 ('failed', 'model returned no tool calls'),
                                 ('handoff', 'Repeated read({"path":"pricing.py"})'),
                                 ('timeout', 'timed out')]:
            with self.subTest(mode=mode), TemporaryDirectory() as temp:
                root = Path(temp)
                proc, report, calls = self.run_checkout(root, mode=mode, timeout='0.5')

                self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                self.assertFalse(report['success'])
                self.assertEqual(report['status'], 'worker_failed')
                self.assertEqual([call['task_id'] for call in calls], ['pricing'])
                finding, = report['findings']
                self.assertEqual(finding['task_id'], 'pricing')
                self.assertIn(diagnostic, finding['message'])
                self.assertNotIn('Running acceptance tests', proc.stdout)
                self.assertNotIn('Project approved', proc.stdout)
                attempt, = report['attempts']
                self.assertEqual(attempt['status'], 'failed')
                self.assertEqual(attempt['worktree'], calls[0]['checkout'])
                stdout_log = Path(attempt['stdout'])
                entries = [json.loads(line) for line in stdout_log.read_text().splitlines()]
                self.assertEqual(entries[0]['type'], 'tool_call')
                if mode == 'handoff':
                    self.assertEqual(attempt['turns'], 5)
                    self.assertEqual(attempt['loop_redirects'], 1)
                    self.assertIn(diagnostic, attempt['handoff'])
                if mode == 'timeout':
                    stderr_log = Path(attempt['stderr'])
                    self.assertIn('waiting for model', stderr_log.read_text())

    def test_pi_runner_options_and_no_resume(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            write_fake_node(root, FAKE_NODE)
            requests = root / 'requests.ndjson'
            worktree = root / 'worker-1'
            worktree.mkdir()
            config = PiConfig('http://127.0.0.1:18765/v1', 'test-model', 8192, 512, 5.0)
            runner = PiRunner(config, root / 'out', resume=False, max_turns=6)
            self.assertIsNone(runner.sessions_dir)
            with patch.dict(os.environ, {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'PI_TEST_REQUESTS': str(requests),
                'PI_TEST_MODE': 'checkout',
            }):
                attempt = runner.run(Task('pricing', 'Implement total.'), worktree, [],
                                     system_prompt='Be concise.')
            call, = [json.loads(line) for line in requests.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(call['max_turns'], 6)
            self.assertEqual(call['system_prompt'], 'Be concise.')
            self.assertNotIn('session_dir', call)
            self.assertNotIn('session_file', call)
            self.assertNotIn('agent_id', call)
            self.assertNotIn('office_url', call)
            self.assertNotIn('teammates', call)
            self.assertNotIn('allow_exec', call)
            self.assertNotIn('exec_timeout_ms', call)
            self.assertEqual(attempt.status, 'completed')
            self.assertEqual(attempt.turns, 2)
            self.assertIsNone(attempt.agent_id)
            self.assertEqual(attempt.usage, {'prompt_tokens': 120, 'completion_tokens': 30, 'total_tokens': 150})
            self.assertEqual(runner.sessions, {})

    def test_pi_runner_forwards_exec_options_and_uses_unique_attempt_ids(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            write_fake_node(root, FAKE_NODE)
            requests = root / 'requests.ndjson'
            worktree = root / 'pricing'
            worktree.mkdir()
            config = PiConfig('http://127.0.0.1:18765/v1', 'test-model', 8192, 512, 5.0)
            checkout = PiCheckout(config, root / 'out', resume=False, allow_exec=False, exec_timeout=12.5)
            runner = checkout.runner
            with patch.dict(os.environ, {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'PI_TEST_REQUESTS': str(requests),
                'PI_TEST_MODE': 'checkout',
            }):
                first = runner.run(Task('pricing', 'Implement total.'), worktree, [])
                second = runner.run(Task('pricing', 'Implement total.'), worktree, ['Empty order must be 0.'])
            calls = [json.loads(line) for line in requests.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(len(calls), 2)
            for call in calls:
                self.assertIs(call['allow_exec'], False)
                self.assertEqual(call['exec_timeout_ms'], 12500)
            self.assertEqual(list(runner.attempts), ['worker-1', 'worker-2'])
            self.assertNotEqual(first.stdout, second.stdout)
            self.assertNotEqual(first.stderr, second.stderr)
            self.assertEqual(Path(first.stdout).name, 'worker-1.ndjson')
            self.assertEqual(Path(second.stdout).name, 'worker-2.ndjson')
            self.assertTrue(Path(first.stdout).is_file())
            self.assertTrue(Path(second.stdout).is_file())

    def test_pi_runner_forwards_office_options_and_records_usage(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            write_fake_node(root, FAKE_NODE)
            requests = root / 'requests.ndjson'
            worktree = root / 'worker-1'
            worktree.mkdir()
            config = PiConfig('http://127.0.0.1:18765/v1', 'test-model', 8192, 512, 5.0)
            runner = PiRunner(config, root / 'out', resume=False)
            with patch.dict(os.environ, {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'PI_TEST_REQUESTS': str(requests),
                'PI_TEST_MODE': 'checkout',
            }):
                attempt = runner.run(
                    Task('pricing', 'Implement total.'), worktree, [],
                    agent_id='coder-1', office_url='http://127.0.0.1:19999',
                    teammates=['architect', 'coder-2'],
                )
            call, = [json.loads(line) for line in requests.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(call['agent_id'], 'coder-1')
            self.assertEqual(call['office_url'], 'http://127.0.0.1:19999')
            self.assertEqual(call['teammates'], ['architect', 'coder-2'])
            self.assertEqual(attempt.agent_id, 'coder-1')
            self.assertEqual(attempt.usage, {'prompt_tokens': 120, 'completion_tokens': 30, 'total_tokens': 150})

    def test_pi_runner_forwards_brief_and_drops_oversized_session(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            write_fake_node(root, FAKE_NODE)
            requests = root / 'requests.ndjson'
            worktree = root / 'pricing'
            worktree.mkdir()
            config = PiConfig('http://127.0.0.1:18765/v1', 'test-model', 1000, 256, 5.0)
            runner = PiRunner(config, root / 'out', resume=True)
            with patch.dict(os.environ, {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'PI_TEST_REQUESTS': str(requests),
                'PI_TEST_MODE': 'checkout',
                'PI_TEST_CONTEXT_TOKENS': '600',
            }):
                attempt = runner.run(Task('pricing', 'Implement total.'), worktree, [], brief='Full brief text')
            call, = [json.loads(line) for line in requests.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(call['brief'], 'Full brief text')
            self.assertIsNotNone(attempt.session_file)
            self.assertNotIn('pricing', runner.sessions)

    def test_pi_runner_writes_meta_json_sidecar(self):
        with TemporaryDirectory() as temp:
            out = Path(temp) / 'run'
            runner = PiRunner(PiConfig('http://127.0.0.1:8080/v1', 'm', 4096, 512), out)
            with patch.object(runner, '_run_worker', side_effect=OSError('mocked stop')):
                with self.assertRaises(Exception):
                    runner.run(Task('T1', 'Desc'), out, [], agent_id='zaneta-zaba')
            meta_file = out / 'worker-logs' / 'worker-1.meta.json'
            self.assertTrue(meta_file.is_file())
            meta = json.loads(meta_file.read_text(encoding='utf-8'))
            self.assertEqual(meta['attempt_id'], 'worker-1')
            self.assertEqual(meta['task_id'], 'T1')
            self.assertEqual(meta['agent_id'], 'zaneta-zaba')


if __name__ == '__main__':
    unittest.main()
