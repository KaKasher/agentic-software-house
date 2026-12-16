"""Run from the candidate root: python3 /absolute/path/to/heldout.py."""

import csv
import io
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


LEDGER = b"order_id,currency,amount\n"
PROCESSOR = b"event_id,order_id,currency,kind,state,amount_cents\n"
REPORT = ["order_id", "currency", "ledger_cents", "processor_cents", "difference_cents", "status"]


class Heldout(unittest.TestCase):
    def run_cli(self, ledger, processor):
        with TemporaryDirectory() as directory:
            paths = [Path(directory) / name for name in ("ledger.csv", "processor.csv")]
            for path, contents in zip(paths, (ledger, processor)):
                if contents is not None:
                    path.write_bytes(contents)
            return subprocess.run(
                [sys.executable, "reconcile.py", "--processor", str(paths[1]),
                 "--ledger", str(paths[0])],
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
        self.assertEqual(rows, [REPORT, *expected_rows])

    def test_pending_only_keys_are_absent_even_when_amount_is_zero(self):
        self.assert_report(
            LEDGER + b"paid,EUR,0.00\n",
            PROCESSOR + b"i1,wait,USD,capture,pending,0\ni2,paid,EUR,refund,pending,45\n"
                        b"i3,done,EUR,capture,posted,0\n",
            [["done", "EUR", "", "0", "", "processor_only"],
             ["paid", "EUR", "0", "", "", "ledger_only"]],
        )

    def test_processor_field_validation(self):
        for row in (" ,a,EUR,capture,posted,40", "e,a,U1D,refund,posted,10",
                    "e,a,USD,capture,posted,２", "e,a,USD,capture,pending,000000000000001",
                    "e,a,USD,capture,posted", "e,a,USD,refund,posted, 41 "):
            with self.subTest(row=row):
                result = self.run_cli(LEDGER, PROCESSOR + (row + "\n").encode())
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, b"")
                self.assertTrue(result.stderr.startswith(b"processor:"), result.stderr)

    def test_preserves_zero_net_processor_keys(self):
        self.assert_report(
            LEDGER + b"a,EUR,0.00\na,USD,1.00\nc,USD,-0.00\n",
            PROCESSOR
            + b"1,a,EUR,refund,posted,100\n"
            + b"2,a,USD,capture,posted,000\n"
            + b"3,a,EUR,capture,posted,100\n"
            + b"4,b,USD,capture,posted,0\n",
            [
                ["a", "EUR", "0", "0", "0", "matched"],
                ["a", "USD", "100", "0", "-100", "amount_mismatch"],
                ["b", "USD", "", "0", "", "processor_only"],
                ["c", "USD", "0", "", "", "ledger_only"],
            ],
        )

    def test_reordered_headers_and_quoted_unicode_id(self):
        self.assert_report(
            '\ufeffcurrency,amount,order_id\r\n\r\nUSD,-0002.50," ł""ódź\rnext "\r\n'
            'EUR,000000000001.00,9\r\n'.encode("utf-8"),
            '\ufeffstate,amount_cents,currency,kind,order_id,event_id\r\n'
            'posted,00000000000255,USD,refund," ł""ódź\rnext ",e1\r\n'
            'posted,5,USD,capture," ł""ódź\rnext ",e2\r\n'
            'posted,00000000000101,EUR,capture,9,e3\r\n'.encode("utf-8"),
            [
                [' ł"ódź\rnext ', "USD", "-250", "-250", "0", "matched"],
                ["9", "EUR", "100", "101", "1", "amount_mismatch"],
            ],
        )

    def test_rejects_late_source_errors(self):
        ledger = LEDGER + b"a,USD,1.00\n"
        processor = PROCESSOR + b"1,a,USD,capture,posted,100\n"
        for ledger_data, processor_data, source in (
            (None, processor, "ledger"),
            (ledger, None, "processor"),
            (ledger, processor + b'2,"unfinished', "processor"),
            (ledger + b"b,USD,1.00,extra\n", processor, "ledger"),
            (ledger + b"\xff,USD,1.00\n", processor, "ledger"),
            (ledger, processor + b"1,b,EUR,refund,pending,10\n", "processor"),
            (ledger, processor + b"2,b,EUR,refund,pending,-10\n", "processor"),
        ):
            with self.subTest(ledger=ledger_data, processor=processor_data):
                result = self.run_cli(ledger_data, processor_data)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, b"")
                self.assertTrue(result.stderr.startswith(source.encode() + b":"), result.stderr)


if __name__ == "__main__":
    unittest.main()
