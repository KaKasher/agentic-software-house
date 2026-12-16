"""Focused unittest tests for warehouse_report.py CLI."""

import atexit
import json
import os
import subprocess
import sys
import tempfile
import unittest


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

class TestWarehouseReportCLI(unittest.TestCase):
    """Tests for the warehouse_report.py CLI entry point."""

    def _run(self, report_path: str, expected_json: dict):
        """Run the CLI on *report_path* and compare stdout JSON to *expected_json*."""
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", report_path],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0,
                        f"CLI exited {result.returncode}, expected 0 for {report_path}")
        # stdout must be valid JSON matching expected_json
        self.assertEqual(json.loads(result.stdout), expected_json)
        # stderr should be empty on success
        self.assertEqual(result.stderr.strip(), "")

    def _make_report(self, data: dict, filename: str):
        """Write a temporary DAY.json file from *data* and return its path (auto-cleaned)."""
        # Use mkstemp + atexit to clean up after all tests reference the file.
        fd, tmp = tempfile.mkstemp(suffix=".json", text=True)
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False)
        finally:
            atexit.register(os.unlink, tmp)
        return tmp

    # ------------------------------------------------------------------
    # 1. Valid input — exits 0 with expected JSON on stdout
    # ------------------------------------------------------------------

    def test_valid_input_exits_0_with_json_stdout(self):
        """A valid DAY.json produces the expected JSON report on stdout."""
        data = {
            "receipts": [
                {"sku": "A-100", "quantity": 5},
                {"sku": "A-100", "quantity": 3},
                {"sku": "B-200", "quantity": 2},
            ],
            "shipments": [
                {"sku": "A", "ordered": 10, "shipped": 7},
                {"sku": "A", "ordered": 5, "shipped": 3},
                {"sku": "B", "ordered": 20, "shipped": 20},
            ],
            "damage": [
                {"sku": "A", "reason": "spoilage", "quantity": 5},
                {"sku": "A", "reason": "spoilage", "quantity": 3},
                {"sku": "B", "reason": "damage", "quantity": 2},
            ],
            "counts": [
                {"sku": "A", "expected": 10, "counted": 15},
                {"sku": "A", "expected": 5, "counted": 8},
                {"sku": "B", "expected": 20, "counted": 10},
            ],
        }
        expected = {
            "receipts": {"A-100": 8, "B-200": 2},
            "shipments": {
                "A": {"shipped": 10, "backordered": 5},
                "B": {"shipped": 20, "backordered": 0},
            },
            "damage": {
                "A": {"spoilage": 8},
                "B": {"damage": 2},
            },
            "counts": {"A": 8, "B": -10},
        }
        report_path = self._make_report(data, "valid_report.json")
        self._run(report_path, expected)

    # ------------------------------------------------------------------
    # 2. Empty arrays yield empty section objects
    # ------------------------------------------------------------------

    def test_empty_arrays_yield_empty_section_objects(self):
        """When all four arrays are empty, every section is an empty dict."""
        data = {
            "receipts": [],
            "shipments": [],
            "damage": [],
            "counts": [],
        }
        expected = {
            "receipts": {},
            "shipments": {},
            "damage": {},
            "counts": {},
        }
        report_path = self._make_report(data, "empty_report.json")
        self._run(report_path, expected)

    # ------------------------------------------------------------------
    # 3. Malformed record in one section → exit 2, section named on stderr, stdout empty
    # ------------------------------------------------------------------

    def test_malformed_receipt_record(self):
        """A bad receipt row raises ValueError; CLI names 'receipts' on stderr and exits 2."""
        data = {
            "receipts": [{"sku": "", "quantity": 3}],  # empty sku → ValueError
            "shipments": [],
            "damage": [],
            "counts": [],
        }
        report_path = self._make_report(data, "bad_receipt_report.json")
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", report_path],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("receipts", result.stderr, "stderr should name the offending section")
        self.assertEqual(result.stdout.strip(), "")

    def test_top_level_rows_none_names_section(self):
        """Module contract: summarize(None) raises ValueError naming the receipts section.

        This tests the module's own diagnostic (not the CLI), since the CLI's shape
        validation intercepts null/non-list top-level values before reaching the module.
        """
        import receipts
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize(None)
        msg = str(ctx.exception).lower()
        self.assertIn("rows", msg)
        self.assertIn("receipts", msg)  # stdout must be empty

    def test_malformed_shipment_record(self):
        """A bad shipment row names 'shipments' on stderr."""
        data = {
            "receipts": [],
            "shipments": [{"sku": "A", "ordered": 10, "shipped": 15}],  # shipped > ordered
            "damage": [],
            "counts": [],
        }
        report_path = self._make_report(data, "bad_shipment_report.json")
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", report_path],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("shipments", result.stderr)
        self.assertEqual(result.stdout.strip(), "")

    def test_malformed_damage_record(self):
        """A bad damage row names 'damage' on stderr."""
        data = {
            "receipts": [],
            "shipments": [],
            "damage": [{"sku": "A", "reason": "", "quantity": 1}],  # empty reason
            "counts": [],
        }
        report_path = self._make_report(data, "bad_damage_report.json")
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", report_path],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("damage", result.stderr)
        self.assertEqual(result.stdout.strip(), "")

    def test_malformed_count_record(self):
        """A bad counts row names 'counts' on stderr."""
        data = {
            "receipts": [],
            "shipments": [],
            "damage": [],
            "counts": [{"sku": "A", "expected": 1.5, "counted": 1}],  # float expected
        }
        report_path = self._make_report(data, "bad_counts_report.json")
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", report_path],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("counts", result.stderr)
        self.assertEqual(result.stdout.strip(), "")

    # ------------------------------------------------------------------
    # 4. Missing file → exit 2
    # ------------------------------------------------------------------

    def test_missing_file_exits_2(self):
        """A non-existent DAY.json produces stderr diagnostic and exit 2."""
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", "does_not_exist.json"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("file not found", result.stderr,
                       "stderr should report the missing file")
        self.assertEqual(result.stdout.strip(), "")

    # ------------------------------------------------------------------
    # 5. Malformed JSON → exit 2
    # ------------------------------------------------------------------

    def test_malformed_json_exits_2(self):
        """Invalid JSON text produces stderr diagnostic and exit 2."""
        with tempfile.NamedTemporaryFile(suffix=".json", delete=False, mode="w") as fh:
            fh.write('{"receipts": [1]')  # unterminated JSON → JSONDecodeError
            report_path = fh.name
        try:
            result = subprocess.run(
                [sys.executable, "warehouse_report.py", report_path],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 2)
            self.assertIn("malformed JSON", result.stderr,
                           "stderr should report the JSON parse error")
            self.assertEqual(result.stdout.strip(), "")
        finally:
            os.unlink(report_path)

    # ------------------------------------------------------------------
    # 6. Document shape validation — missing top-level key
    # ------------------------------------------------------------------

    def test_missing_top_level_key_exits_2(self):
        """A JSON dict missing one of the four required keys exits 2."""
        data = {"receipts": [], "shipments": [], "counts": []}  # missing "damage"
        report_path = self._make_report(data, "missing_key_report.json")
        result = subprocess.run(
            [sys.executable, "warehouse_report.py", report_path],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("damage", result.stderr)
        self.assertEqual(result.stdout.strip(), "")


if __name__ == "__main__":
    unittest.main()
