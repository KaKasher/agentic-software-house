"""Focused tests for damage.py — unittest coverage."""

import unittest

from damage import summarize


class TestDamageSummarize(unittest.TestCase):
    """Tests for damage.summarize covering valid aggregation and malformed rows."""

    def test_valid_aggregation(self):
        """Multiple rows with same sku/reason should sum correctly."""
        rows = [
            {"sku": "A", "reason": "spoilage", "quantity": 5},
            {"sku": "A", "reason": "spoilage", "quantity": 3},
            {"sku": "B", "reason": "damage", "quantity": 2},
        ]
        result = summarize(rows)
        expected = {
            "A": {"spoilage": 8},
            "B": {"damage": 2},
        }
        self.assertEqual(result, expected)

    def test_empty_list(self):
        """Empty rows list yields empty report dict."""
        self.assertEqual(summarize([]), {})

    def test_missing_sku(self):
        """Missing sku field is malformed."""
        rows = [{"reason": "spoilage", "quantity": 5}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("sku", str(ctx.exception).lower())

    def test_empty_sku(self):
        """Empty sku string is malformed."""
        rows = [{"sku": "", "reason": "spoilage", "quantity": 5}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("sku", str(ctx.exception).lower())

    def test_missing_reason(self):
        """Missing reason field is malformed."""
        rows = [{"sku": "A", "quantity": 5}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("reason", str(ctx.exception).lower())

    def test_empty_reason(self):
        """Empty reason string is malformed."""
        rows = [{"sku": "A", "reason": "", "quantity": 5}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("reason", str(ctx.exception).lower())

    def test_non_integer_quantity(self):
        """Non-integer quantity is malformed."""
        rows = [{"sku": "A", "reason": "spoilage", "quantity": 5.5}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_boolean_quantity(self):
        """Boolean quantity is rejected as not an integer."""
        rows = [{"sku": "A", "reason": "spoilage", "quantity": True}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_zero_quantity(self):
        """Zero quantity is malformed (must be positive)."""
        rows = [{"sku": "A", "reason": "spoilage", "quantity": 0}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_negative_quantity(self):
        """Negative quantity is malformed (must be positive)."""
        rows = [{"sku": "A", "reason": "spoilage", "quantity": -3}]
        with self.assertRaises(ValueError) as ctx:
            summarize(rows)
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_non_dict_row(self):
        """A row that is not a dict is malformed."""
        with self.assertRaises(ValueError):
            summarize([["not a dict"]])


if __name__ == "__main__":
    unittest.main()
