import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest


ROOT = Path(__file__).resolve().parents[1]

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
    emit(type='result', success=True)
''')


class PiCheckoutTests(unittest.TestCase):
    def run_checkout(self, root, mode='checkout', timeout='5', rounds='3'):
        fake_node = root / 'node'
        fake_node.write_text(f'#!{sys.executable}\n{FAKE_NODE}', encoding='utf-8')
        fake_node.chmod(0o755)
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
            for call in calls:
                self.assertEqual(Path(call['entrypoint']), ROOT / 'harness/pi/worker.mjs')
                self.assertEqual(Path(call['checkout']).parent, Path(temp) / 'run')
                self.assertEqual(call['base_url'], 'http://127.0.0.1:18765/v1')
                self.assertEqual(call['model'], 'test-model')
                self.assertEqual(call['context_window'], 8192)
                self.assertEqual(call['max_tokens'], 512)
            self.assertEqual(len({call['checkout'] for call in calls}), len(calls))
            self.assertTrue(all(not calls[i]['feedback'] for i in (0, 1, 2, 4)))
            self.assertIn('FAIL: test_pricing', calls[3]['feedback'][0])
            self.assertIn('25 != 0', calls[3]['feedback'][0])
            self.assertIn('sum(prices) + 25', calls[2]['files_before']['pricing.py'])
            self.assertIn('if prices else 0', calls[4]['files_before']['pricing.py'])
            self.assertIn('%.2f', calls[4]['files_before']['display.py'])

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
                if mode == 'timeout':
                    stderr_log = Path(attempt['stderr'])
                    self.assertIn('waiting for model', stderr_log.read_text())


if __name__ == '__main__':
    unittest.main()
