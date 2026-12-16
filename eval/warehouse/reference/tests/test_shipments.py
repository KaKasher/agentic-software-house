"""Focused tests for shipments.py — unittest."""

import unittest
from shipments import summarize


class TestShipmentsSummarize(unittest.TestCase):
    """Test the shipments module's summarize function."""

    def test_valid_aggregation(self):
        rows = [
            {"sku": "A", "ordered": 10, "shipped": 7},
            {"sku": "A", "ordered": 5, "shipped": 3},
            {"sku": "B", "ordered": 20, "shipped": 20},
        ]
        result = summarize(rows)
        self.assertEqual(result["A"], {"shipped": 10, "backordered": 5})
        self.assertEqual(result["B"], {"shipped": 20, "backordered": 0})
        self.assertEqual(len(result), 2)

    def test_empty_list(self):
        result = summarize([])
        self.assertEqual(result, {})

    def test_missing_sku(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"ordered": 5, "shipped": 3}])
        self.assertIn("sku", str(ctx.exception))

    def test_empty_sku(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "", "ordered": 5, "shipped": 3}])
        self.assertIn("sku", str(ctx.exception))

    def test_non_integer_ordered(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": 5.5, "shipped": 3}])
        self.assertIn("ordered", str(ctx.exception))

    def test_zero_ordered(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": 0, "shipped": 0}])
        self.assertIn("ordered", str(ctx.exception))

    def test_negative_ordered(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": -3, "shipped": 0}])
        self.assertIn("ordered", str(ctx.exception))

    def test_shipped_greater_than_ordered(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": 10, "shipped": 15}])
        self.assertIn("shipped", str(ctx.exception))
        self.assertIn("ordered", str(ctx.exception))

    def test_negative_shipped(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": 10, "shipped": -1}])
        self.assertIn("shipped", str(ctx.exception))

    def test_boolean_ordered(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": True, "shipped": 1}])
        self.assertIn("ordered", str(ctx.exception))

    def test_boolean_shipped(self):
        with self.assertRaises(ValueError) as ctx:
            summarize([{"sku": "A", "ordered": 10, "shipped": True}])
        self.assertIn("shipped", str(ctx.exception))

    def test_duplicate_sku_aggregates(self):
        rows = [
            {"sku": "A", "ordered": 3, "shipped": 1},
            {"sku": "A", "ordered": 4, "shipped": 2},
        ]
        result = summarize(rows)
        self.assertEqual(result["A"], {"shipped": 3, "backordered": 4})

    def test_summarize_none_raises_value_error(self):
        """summarize(None) must raise ValueError, not TypeError."""
        with self.assertRaises(ValueError) as ctx:
            summarize(None)
        self.assertIn("list", str(ctx.exception))
