"""Focused unittest tests for counts.summarize."""

import unittest
from counts import summarize


class TestCountsSummarize(unittest.TestCase):
    """Tests for counts.summarize covering all required scenarios."""

    # --- valid aggregation ---
    def test_valid_aggregation(self):
        rows = [
            {"sku": "A", "expected": 10, "counted": 15},
            {"sku": "A", "expected": 5, "counted": 8},
            {"sku": "B", "expected": 20, "counted": 10},
        ]
        result = summarize(rows)
        self.assertEqual(result["A"], 15 + 8 - 10 - 5)  # 18
        self.assertEqual(result["B"], 10 - 20)  # -10
        self.assertIn("A", result)
        self.assertIn("B", result)

    # --- zero-discrepancy omission ---
    def test_zero_discrepancy_omitted(self):
        rows = [
            {"sku": "A", "expected": 10, "counted": 10},
            {"sku": "B", "expected": 5, "counted": 15},
        ]
        result = summarize(rows)
        self.assertNotIn("A", result)  # net = 0, omitted
        self.assertIn("B", result)
        self.assertEqual(result["B"], 10)

    # --- empty list ---
    def test_empty_list(self):
        self.assertEqual(summarize([]), {})

    # --- missing/empty sku ---
    def test_missing_sku(self):
        with self.assertRaises(ValueError):
            summarize([{"expected": 1, "counted": 1}])

    def test_empty_sku(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "", "expected": 1, "counted": 1}])

    # --- non-integer expected/counted ---
    def test_non_integer_expected(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "A", "expected": 1.5, "counted": 1}])

    def test_non_integer_counted(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "A", "expected": 1, "counted": 1.5}])

    # --- boolean expected/counted ---
    def test_boolean_expected(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "A", "expected": True, "counted": 1}])

    def test_boolean_counted(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "A", "expected": 1, "counted": True}])

    # --- negative expected/counted ---
    def test_negative_expected(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "A", "expected": -1, "counted": 1}])

    def test_negative_counted(self):
        with self.assertRaises(ValueError):
            summarize([{"sku": "A", "expected": 1, "counted": -1}])

    # --- malformed row type ---
    def test_malformed_row_type(self):
        with self.assertRaises(ValueError):
            summarize([1])  # not a dict

    # --- rows must be a list (contract fix) ---
    def test_rows_must_be_list(self):
        with self.assertRaises(ValueError):
            summarize(None)

    def test_rows_must_be_list_string(self):
        with self.assertRaises(ValueError):
            summarize("not-a-list")


if __name__ == "__main__":
    unittest.main()
