import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from eval.batch import batch, schedule


class BatchTests(unittest.TestCase):
    def test_batch_rotation_and_resume(self):
        order = list(schedule())
        self.assertEqual([counts for _, counts in order], [(1, 2, 4), (2, 4, 1), (4, 1, 2)])
        launched = []
        runtime = {'command': ('model', '--flag')}

        def launch(args, cwd):
            target = Path(args[-1])
            case, workers = args[3], int(args[5])
            launched.append((case, workers))
            target.mkdir()
            result = dict(case=case, workers=workers, runtime=runtime, fingerprint=case,
                          planned=False, elapsed_s=2701, timed_out=True, approved=False, grade=None)
            (target / 'result.json').write_text(json.dumps(result))

        with TemporaryDirectory() as temp, patch('eval.batch.runtime_info', return_value=runtime), \
                patch('eval.batch.fingerprint', side_effect=str), patch('eval.batch.log'), \
                patch('eval.batch.subprocess.run', side_effect=launch), \
                patch('eval.batch.compare', return_value=[]):
            root = Path(temp)
            batch(root)
            batch(root)
            self.assertEqual(launched, [(case, n) for case, counts in order for n in counts])
            (root / 'warehouse-1/result.json').unlink()
            with self.assertRaisesRegex(RuntimeError, 'Incomplete run'):
                batch(root)
