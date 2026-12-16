import json
from pathlib import Path
import tempfile
import unittest

from eval import export_demo


class DemoExportTests(unittest.TestCase):
    def setUp(self):
        self.payload = json.loads(export_demo._OUTPUT.read_text(encoding='utf-8'))

    def test_artifact_contains_complete_replay(self):
        detail = self.payload['detail']
        self.assertEqual(detail['summary']['event_count'], len(detail['events']))
        self.assertEqual(detail['llm_calls_count'], len(self.payload['calls']))
        self.assertEqual(
            detail['attempts'],
            [entry['attempt'] for entry in self.payload['logs'].values()],
        )
        self.assertEqual(
            {entry['path']: entry['size'] for entry in detail['candidate_files']},
            {name: len(code.encode()) for name, code in self.payload['files'].items()},
        )
        reviews = [event for event in detail['events'] if event['type'] == 'final_reviewed']
        self.assertEqual([event['data']['accepted'] for event in reviews], [False, True])
        self.assertEqual(len(reviews[0]['data']['findings']), 3)
        self.assertEqual(self.payload['grade'], {'acceptance': True, 'heldout': True})
        self.assertGreater(self.payload['elapsed_s'], detail['events'][-1]['seconds'])

    def test_artifact_only_exposes_public_log_fields(self):
        detail = self.payload['detail']
        self.assertIsNone(detail['report'])
        self.assertFalse(detail['console_lines'])
        self.assertTrue(all(not profile['persona_prompt'] for profile in detail['roster']))
        for call in self.payload['calls']:
            self.assertFalse(call['has_messages'])
            self.assertTrue(call.keys().isdisjoint({'messages', 'reasoning', 'content', 'parsed', 'requests'}))
        paths = set()
        for log in self.payload['logs'].values():
            self.assertFalse(log['attempt']['stderr_tail'])
            for step in log['steps']:
                self.assertTrue(step.keys().isdisjoint({'thinking', 'text', 'resultText', 'raw', 'handoff'}))
                args = [step.get('args', {})]
                args.extend(call['arguments'] for call in step.get('tool_calls', []))
                for arg in args:
                    self.assertLessEqual(arg.keys(), {'path'})
                    if arg.get('path'):
                        paths.add(arg['path'])
        self.assertEqual(paths, set(self.payload['files']))
        for event in detail['events']:
            if event['type'] == 'check_finished':
                self.assertNotIn('output', event['data'])

    def test_unreviewed_prose_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'differs from the reviewed demo'):
            export_demo._reviewed('event prose', {'private': 'changed content'})

    def test_file_tool_args_drop_paths_and_unreviewed_filenames(self):
        with tempfile.TemporaryDirectory() as directory:
            workflow = Path(directory)
            good = workflow / 'worktrees/receipts-module/receipts.py'
            args = {'path': str(good), 'content': 'private'}
            self.assertEqual(export_demo._tool_args(args, workflow, 'receipts-module'), {'path': 'receipts.py'})
            args['path'] = str(workflow / 'receipts.py')
            self.assertEqual(export_demo._tool_args(args, workflow, 'receipts-module'), {})
            args['path'] = str(good.with_name('reviewer_tests.py'))
            self.assertEqual(export_demo._tool_args(args, workflow, 'receipts-module'), {})

    @unittest.skipUnless(export_demo._SOURCE.is_dir(), 'recording is a local benchmark artifact')
    def test_recording_regenerates_public_artifact(self):
        expected = export_demo._OUTPUT.read_text(encoding='utf-8')
        actual = export_demo._json(export_demo.export_demo(export_demo._SOURCE)) + '\n'
        self.assertEqual(actual, expected)
