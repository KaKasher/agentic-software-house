import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


class WarehouseAcceptance(unittest.TestCase):
    empty = {section: [] for section in ('receipts', 'shipments', 'damage', 'counts')}

    def invoke(self, day):
        with TemporaryDirectory() as temp:
            source = Path(temp, 'day.json')
            source.write_text(json.dumps(day), encoding='utf-8')
            return subprocess.run(
                [sys.executable, 'warehouse_report.py', str(source)],
                capture_output=True, text=True, timeout=10,
            )

    def test_aggregate_all_sections(self):
        day = {
            'receipts': [{'sku': 'A', 'quantity': 7}, {'sku': 'A', 'quantity': 5}],
            'shipments': [{'sku': 'A', 'ordered': 8, 'shipped': 5}, {'sku': 'A', 'ordered': 1, 'shipped': 1}],
            'damage': [{'sku': 'B', 'reason': 'wet', 'quantity': n} for n in (1, 2)]
                      + [{'sku': 'B', 'reason': 'crushed', 'quantity': 1}],
            'counts': [
                {'sku': 'A', 'expected': 4, 'counted': 3},
                {'sku': 'A', 'expected': 10, 'counted': 8},
                {'sku': 'B', 'expected': 5, 'counted': 7},
                {'sku': 'B', 'expected': 5, 'counted': 3},
            ],
        }
        result = self.invoke(day)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            'receipts': {'A': 12},
            'shipments': {'A': {'shipped': 6, 'backordered': 3}},
            'damage': {'B': {'wet': 3, 'crushed': 1}},
            'counts': {'A': -3},
        })

    def test_empty_sections(self):
        result = self.invoke(self.empty)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {section: {} for section in self.empty})

    def test_invalid_records_are_reported_by_section(self):
        invalid = {
            'receipts': {'sku': 'A', 'quantity': True},
            'shipments': {'sku': 'A', 'ordered': 2, 'shipped': 3},
            'damage': {'sku': 'A', 'quantity': 1},
            'counts': {'sku': 'A', 'expected': 0, 'counted': -1},
        }
        for section, record in invalid.items():
            with self.subTest(section=section):
                result = self.invoke({**self.empty, section: [record]})
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertIn(section, result.stderr.lower())


if __name__ == '__main__':
    unittest.main(verbosity=2)
