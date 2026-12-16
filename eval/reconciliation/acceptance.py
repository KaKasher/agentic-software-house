"""Run from the candidate root: python3 /absolute/path/to/acceptance.py."""

import csv
import io
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


LEDGER = "order_id,currency,amount\n"
PROCESSOR = "event_id,order_id,currency,kind,state,amount_cents\n"
REPORT = "order_id,currency,ledger_cents,processor_cents,difference_cents,status"


class Acceptance(unittest.TestCase):
    def run_cli(self, ledger, processor):
        with TemporaryDirectory() as directory:
            ledger_path = Path(directory) / "expected ledger.csv"
            processor_path = Path(directory) / "processor export.csv"
            ledger_path.write_bytes(ledger.encode("utf-8"))
            processor_path.write_bytes(processor.encode("utf-8"))
            return subprocess.run(
                [sys.executable, "reconcile.py", "--ledger", str(ledger_path),
                 "--processor", str(processor_path)],
                capture_output=True,
                timeout=10,
            )

    def assert_report(self, ledger, processor, expected_rows):
        result = self.run_cli(ledger, processor)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b"")
        self.assertTrue(result.stdout.endswith(b"\n"))
        self.assertNotIn(b"\r\n", result.stdout)
        rows = list(csv.reader(io.StringIO(result.stdout.decode("utf-8"), newline="")))
        self.assertEqual(rows, [REPORT.split(","), *expected_rows])

    def test_reconciles_unsorted_events(self):
        self.assert_report(
            LEDGER + 'z,USD,3.00\n"b,2",EUR,10.00\na,USD,5.25\nb,USD,1.00\n',
            PROCESSOR
            + '5,"b,2",EUR,refund,posted,250\n'
            + "4,b,USD,capture,pending,100\n"
            + "2,a,USD,capture,posted,325\n"
            + '3,"b,2",EUR,capture,posted,1000\n'
            + "1,a,USD,capture,posted,200\n"
            + "6,c,USD,capture,posted,1\n",
            [
                ["a", "USD", "525", "525", "0", "matched"],
                ["b", "USD", "100", "", "", "ledger_only"],
                ["b,2", "EUR", "1000", "750", "-250", "amount_mismatch"],
                ["c", "USD", "", "1", "", "processor_only"],
                ["z", "USD", "300", "", "", "ledger_only"],
            ],
        )

    def test_empty_comparison(self):
        self.assert_report(LEDGER, PROCESSOR + "1,x,USD,capture,pending,12\n", [])

    def test_rejects_bad_inputs_without_report(self):
        for ledger, processor, source in (
            (LEDGER + "x,USD,1.25\nx,USD,1.25\n", PROCESSOR, "ledger"),
            (LEDGER + "x,USD,1.2\n", PROCESSOR, "ledger"),
            (LEDGER + "x,USD\n", PROCESSOR, "ledger"),
            (LEDGER, PROCESSOR + "e,x,USD,capture,posted,50\n"
             + "e,y,USD,capture,posted,50\n", "processor"),
            (LEDGER, PROCESSOR + "e,x,USD,void,posted,50\n", "processor"),
            (LEDGER, "event_id,order_id,currency,kind,state,state\n", "processor"),
        ):
            with self.subTest(ledger=ledger, processor=processor):
                result = self.run_cli(ledger, processor)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, b"")
                self.assertTrue(result.stderr.startswith(source.encode() + b":"), result.stderr)


if __name__ == "__main__":
    unittest.main()
