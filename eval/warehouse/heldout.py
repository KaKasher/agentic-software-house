"""Private CLI probes including the post-pilot input regressions."""

from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


class WarehouseHeldout(unittest.TestCase):
    def assert_rejected(self, payload=None, *, directory=False):
        script = Path('warehouse_report.py')
        self.assertTrue(script.is_file(), f'missing candidate script: {script}')
        with TemporaryDirectory() as temp:
            source = Path(temp, 'day.json')
            if directory:
                source.mkdir()
            elif payload is not None:
                source.write_bytes(payload if isinstance(payload, bytes) else payload.encode('utf-8'))
            result = subprocess.run(
                [sys.executable, str(script), str(source)],
                capture_output=True, text=True, timeout=10,
            )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertTrue(result.stderr.strip(), 'expected an error diagnostic')

    def test_missing_file(self):
        self.assert_rejected(None)

    def test_directory_as_input(self):
        self.assert_rejected(directory=True)

    def test_malformed_json(self):
        self.assert_rejected('{')

    def test_non_object_document(self):
        for payload in ('[]', 'null', '42', '["receipts","shipments","damage","counts"]'):
            with self.subTest(payload=payload):
                self.assert_rejected(payload)

    def test_invalid_utf8(self):
        self.assert_rejected(bytes([255]))

    def test_missing_sections(self):
        self.assert_rejected('{}')


if __name__ == '__main__':
    unittest.main(verbosity=2)
